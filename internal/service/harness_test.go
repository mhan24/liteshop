package service_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"liteshop/internal/crypto"
	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/notify"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
	"liteshop/internal/service"
	"liteshop/internal/testutil"
)

func TestMain(m *testing.M) { testutil.Main(m) }

const gatewayToken = "test-gateway-token"

// fakeGateway 冒充 LitePay：验签用真实实现，建单与撤单的结果可由测试脚本化。
type fakeGateway struct {
	mu       sync.Mutex
	create   func(in payment.CreateInput) payment.CreateOutcome
	cancel   func(providerRef, orderNo string) payment.CancelResult
	creates  atomic.Int32
	cancels  atomic.Int32
	verifier *payment.LitePay
}

func (g *fakeGateway) Channel() payment.Channel { return payment.ChannelLitePay }

func (g *fakeGateway) Create(_ context.Context, _ payment.Gateway, in payment.CreateInput) payment.CreateOutcome {
	g.creates.Add(1)
	g.mu.Lock()
	fn := g.create
	g.mu.Unlock()
	if fn != nil {
		return fn(in)
	}
	return created(in.OrderNo)
}

func created(orderNo string) payment.CreateOutcome {
	return payment.CreateOutcome{
		Kind: payment.Created, ProviderRef: "T" + orderNo, PaymentURL: "https://pay.example.com/pay/T" + orderNo,
		ExpiresAt: time.Now().Add(10 * time.Minute),
	}
}

func (g *fakeGateway) VerifyNotify(token string, body []byte) (payment.Notify, error) {
	return g.verifier.VerifyNotify(token, body)
}

func (g *fakeGateway) Cancel(_ context.Context, _ payment.Gateway, providerRef, orderNo string) payment.CancelResult {
	g.cancels.Add(1)
	g.mu.Lock()
	fn := g.cancel
	g.mu.Unlock()
	if fn != nil {
		return fn(providerRef, orderNo)
	}
	return payment.CancelResult{Kind: payment.Cancelled, ProviderRef: providerRef}
}

func (g *fakeGateway) onCreate(fn func(in payment.CreateInput) payment.CreateOutcome) {
	g.mu.Lock()
	g.create = fn
	g.mu.Unlock()
}

func (g *fakeGateway) onCancel(fn func(providerRef, orderNo string) payment.CancelResult) {
	g.mu.Lock()
	g.cancel = fn
	g.mu.Unlock()
}

type fakeMailer struct {
	mu   sync.Mutex
	sent []notify.Email
	err  error
}

func (m *fakeMailer) Send(_ context.Context, _ notify.SMTPConfig, email notify.Email) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.err != nil {
		return m.err
	}
	m.sent = append(m.sent, email)
	return nil
}

func (m *fakeMailer) last(t *testing.T, to string) notify.Email {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := len(m.sent) - 1; i >= 0; i-- {
		if m.sent[i].To == to {
			return m.sent[i]
		}
	}
	t.Fatalf("没有发给 %s 的邮件", to)
	return notify.Email{}
}

type fakeTelegram struct {
	mu   sync.Mutex
	sent []string
}

func (f *fakeTelegram) Send(_ context.Context, _, _, text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, text)
	return nil
}

type fakeTurnstile struct{}

func (fakeTurnstile) Verify(_ context.Context, _, token, _ string) (bool, error) {
	return token == "human", nil
}

type env struct {
	t        *testing.T
	ctx      context.Context
	pool     *pgxpool.Pool
	svc      *service.Service
	gateway  *fakeGateway
	mail     *fakeMailer
	telegram *fakeTelegram
	owner    domain.Actor
	ipSeq    atomic.Int32
}

// newEnv 建一个带独立数据库的服务实例：已创建店主、已配置并启用 LitePay 收款。
func newEnv(t *testing.T) *env {
	t.Helper()
	return newEnvWith(t, nil)
}

func newEnvWith(t *testing.T, mailer service.Mailer) *env {
	t.Helper()
	pool := testutil.NewDB(t)
	ctx := context.Background()

	keyring, err := crypto.NewKeyring([]crypto.Key{{ID: "k1", Secret: []byte(strings.Repeat("k", 32))}})
	if err != nil {
		t.Fatal(err)
	}
	signer, err := crypto.NewSigner([]byte(strings.Repeat("s", 32)))
	if err != nil {
		t.Fatal(err)
	}
	inserter, err := jobs.NewInserter(pool)
	if err != nil {
		t.Fatal(err)
	}
	e := &env{
		t: t, ctx: ctx, pool: pool,
		gateway:  &fakeGateway{verifier: payment.NewLitePay()},
		mail:     &fakeMailer{},
		telegram: &fakeTelegram{},
	}
	if mailer == nil {
		mailer = e.mail
	}
	e.svc, err = service.New(service.Deps{
		Pool: pool, Keyring: keyring, Signer: signer, River: inserter, Limiter: ratelimit.New(pool),
		Driver:   payment.ChannelLitePay,
		Adapters: map[payment.Channel]payment.Adapter{payment.ChannelLitePay: e.gateway, payment.ChannelMock: payment.NewMock()},
		SiteURL:  "https://shop.example.com/",
		Mailer:   mailer, Telegram: e.telegram, Turnstile: fakeTurnstile{},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}

	if created, err := e.svc.SeedOwner(ctx, "owner", "owner-password-123"); err != nil || !created {
		t.Fatalf("创建店主: %v %v", created, err)
	}
	_, e.owner, err = e.svc.LoginAdmin(ctx, "owner", "owner-password-123", "10.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	token := gatewayToken
	if _, err := e.svc.SaveLitePaySettings(ctx, e.owner, 1, service.LitePaySettings{
		Enabled: true, APIBase: "https://pay.example.com", TimeoutSeconds: 600,
	}, service.SecretInput{Value: &token}); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *env) ip() string { return fmt.Sprintf("203.0.113.%d", e.ipSeq.Add(1)%250+1) }

type seeded struct {
	productID int32
	skuID     int32
	price     domain.Cents
}

var seedSeq atomic.Int32

// autoSku 建一个自动发卡规格并导入 cards 张卡密。
func (e *env) autoSku(price domain.Cents, cards int) seeded {
	e.t.Helper()
	n := seedSeq.Add(1)
	product, err := e.svc.CreateProduct(e.ctx, e.owner, service.ProductInput{Slug: fmt.Sprintf("auto-%d", n), Name: fmt.Sprintf("自动商品%d", n), Status: "on"})
	if err != nil {
		e.t.Fatal(err)
	}
	sku, err := e.svc.CreateSku(e.ctx, e.owner, product.ID, service.SkuInput{
		Code: fmt.Sprintf("AUTO-%d", n), Name: "月卡", Price: price, Status: "on", Fulfillment: domain.FulfillAuto,
	})
	if err != nil {
		e.t.Fatal(err)
	}
	if cards > 0 {
		lines := make([]string, cards)
		for i := range lines {
			lines[i] = fmt.Sprintf("CARD-%d-%04d", n, i)
		}
		if _, err := e.svc.ImportCards(e.ctx, e.owner, sku.ID, "首批", strings.Join(lines, "\n")); err != nil {
			e.t.Fatal(err)
		}
	}
	return seeded{productID: product.ID, skuID: sku.ID, price: price}
}

// manualSku 建一个人工交付规格。
func (e *env) manualSku(price domain.Cents, stock int, fields ...string) seeded {
	e.t.Helper()
	n := seedSeq.Add(1)
	product, err := e.svc.CreateProduct(e.ctx, e.owner, service.ProductInput{Slug: fmt.Sprintf("manual-%d", n), Name: fmt.Sprintf("人工商品%d", n), Status: "on"})
	if err != nil {
		e.t.Fatal(err)
	}
	sku, err := e.svc.CreateSku(e.ctx, e.owner, product.ID, service.SkuInput{
		Code: fmt.Sprintf("MAN-%d", n), Name: "代充", Price: price, Status: "on", Fulfillment: domain.FulfillManual,
		ManualStock: stock, InputFields: fields,
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return seeded{productID: product.ID, skuID: sku.ID, price: price}
}

var keySeq atomic.Int64

func newKey() string { return fmt.Sprintf("idem-key-%020d", keySeq.Add(1)) }

func item(s seeded, qty int) service.CheckoutItem {
	return service.CheckoutItem{SkuID: s.skuID, Quantity: qty, UnitPrice: s.price}
}

func (e *env) checkoutInput(email string, items ...service.CheckoutItem) service.CheckoutInput {
	return service.CheckoutInput{IdempotencyKey: newKey(), Email: email, Items: items, ClientIP: e.ip()}
}

// checkout 下单并要求成功。
func (e *env) checkout(email string, items ...service.CheckoutItem) service.CheckoutResult {
	e.t.Helper()
	result, err := e.svc.Checkout(e.ctx, e.checkoutInput(email, items...))
	if err != nil {
		e.t.Fatalf("下单失败: %v", err)
	}
	return result
}

// notify 发送一条签名正确的「支付成功」回调。
func (e *env) notify(orderNo string, amount domain.Cents) (bool, error) {
	return e.notifyRef(orderNo, "T"+orderNo, amount)
}

func (e *env) notifyRef(orderNo, ref string, amount domain.Cents) (bool, error) {
	body := payment.BuildNotifyBody(gatewayToken, orderNo, ref, amount, payment.StatusPaid)
	return e.svc.HandleWebhook(e.ctx, payment.ChannelLitePay, body)
}

// pay 让订单支付成功。
func (e *env) pay(orderNo string, amount domain.Cents) {
	e.t.Helper()
	if ok, err := e.notify(orderNo, amount); err != nil || !ok {
		e.t.Fatalf("支付回调未被受理: %v %v", ok, err)
	}
}

func (e *env) status(orderNo string) domain.OrderStatus {
	e.t.Helper()
	st, err := e.svc.OrderStatus(e.ctx, orderNo)
	if err != nil {
		e.t.Fatal(err)
	}
	return st.Status
}

func (e *env) wantStatus(orderNo string, want domain.OrderStatus) {
	e.t.Helper()
	if got := e.status(orderNo); got != want {
		e.t.Fatalf("订单 %s 状态 = %s，期望 %s", orderNo, got, want)
	}
}

func (e *env) adminOrder(orderNo string) service.AdminOrderView {
	e.t.Helper()
	view, err := e.svc.AdminOrder(e.ctx, orderNo)
	if err != nil {
		e.t.Fatal(err)
	}
	return view
}

// cardStock 返回规格的 可售 / 锁定 / 已售 卡密数。
func (e *env) cardStock(skuID int32) (available, reserved, sold int) {
	e.t.Helper()
	rows, err := e.svc.ListCardStock(e.ctx)
	if err != nil {
		e.t.Fatal(err)
	}
	for _, r := range rows {
		if r.SkuID == skuID {
			return r.Available, r.Reserved, r.Sold
		}
	}
	e.t.Fatalf("规格 %d 不在库存概览里", skuID)
	return
}

func (e *env) wantCards(skuID int32, available, reserved, sold int) {
	e.t.Helper()
	a, r, s := e.cardStock(skuID)
	if a != available || r != reserved || s != sold {
		e.t.Fatalf("卡密库存 可售/锁定/已售 = %d/%d/%d，期望 %d/%d/%d", a, r, s, available, reserved, sold)
	}
}

func (e *env) manualStock(s seeded) int {
	e.t.Helper()
	_, skus, err := e.svc.GetAdminProduct(e.ctx, s.productID)
	if err != nil {
		e.t.Fatal(err)
	}
	for _, sku := range skus {
		if sku.ID == s.skuID {
			return sku.Stock
		}
	}
	e.t.Fatal("规格不存在")
	return 0
}

// jobCount 返回某类后台任务的入队数量。
func (e *env) jobCount(kind string) int {
	e.t.Helper()
	var n int
	if err := e.pool.QueryRow(e.ctx, "SELECT count(*) FROM river_job WHERE kind = $1", kind).Scan(&n); err != nil {
		e.t.Fatal(err)
	}
	return n
}

// alertCount 返回某类运营告警的入队数量。
func (e *env) alertCount(kind jobs.AlertKind) int {
	e.t.Helper()
	var n int
	err := e.pool.QueryRow(e.ctx, "SELECT count(*) FROM river_job WHERE kind = 'telegram_alert' AND args->>'alert_kind' = $1", string(kind)).Scan(&n)
	if err != nil {
		e.t.Fatal(err)
	}
	return n
}

func (e *env) exec(sql string, args ...any) {
	e.t.Helper()
	if _, err := e.pool.Exec(e.ctx, sql, args...); err != nil {
		e.t.Fatal(err)
	}
}

// operator 建一个操作员并登录。
func (e *env) operator(username string) (domain.Actor, string) {
	e.t.Helper()
	_, password, err := e.svc.CreateOperator(e.ctx, e.owner, username)
	if err != nil {
		e.t.Fatal(err)
	}
	token, actor, err := e.svc.LoginAdmin(e.ctx, username, password, "10.0.0.2")
	if err != nil {
		e.t.Fatal(err)
	}
	return actor, token
}

func wantCode(t *testing.T, err error, code domain.Code) *domain.Error {
	t.Helper()
	var de *domain.Error
	if !errors.As(err, &de) || de.Code != code {
		t.Fatalf("错误 = %v，期望错误码 %s", err, code)
	}
	return de
}

func guest(orderNo, email, password, ip string) service.OrderAccess {
	return service.OrderAccess{OrderNo: orderNo, Email: email, Password: password, ClientIP: ip}
}
