package worker_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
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
	"liteshop/internal/worker"
)

func TestMain(m *testing.M) { testutil.Main(m) }

type nopTelegram struct{}

func (nopTelegram) Send(context.Context, string, string, string) error { return nil }

type nopTurnstile struct{}

func (nopTurnstile) Verify(context.Context, string, string, string) (bool, error) { return true, nil }

type env struct {
	t     *testing.T
	ctx   context.Context
	pool  *pgxpool.Pool
	svc   *service.Service
	owner domain.Actor
	sku   int32
	seq   atomic.Int32
}

// newEnv 建一个 mock 收款驱动的服务实例，带一个库存充足的自动发卡规格。
func newEnv(t *testing.T, mailer service.Mailer) *env {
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
	svc, err := service.New(service.Deps{
		Pool: pool, Keyring: keyring, Signer: signer, River: inserter, Limiter: ratelimit.New(pool),
		Driver:   payment.ChannelMock,
		Adapters: map[payment.Channel]payment.Adapter{payment.ChannelMock: payment.NewMock()},
		SiteURL:  "https://shop.example.com",
		Mailer:   mailer, Telegram: nopTelegram{}, Turnstile: nopTurnstile{},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	e := &env{t: t, ctx: ctx, pool: pool, svc: svc}
	if _, err := svc.SeedOwner(ctx, "owner", "owner-password-123"); err != nil {
		t.Fatal(err)
	}
	if _, e.owner, err = svc.LoginAdmin(ctx, "owner", "owner-password-123", "10.0.0.1"); err != nil {
		t.Fatal(err)
	}
	product, err := svc.CreateProduct(ctx, e.owner, service.ProductInput{Slug: "card", Name: "礼品卡", Status: "on"})
	if err != nil {
		t.Fatal(err)
	}
	sku, err := svc.CreateSku(ctx, e.owner, product.ID, service.SkuInput{Code: "CARD", Name: "面值 10", Price: 1000, Status: "on", Fulfillment: domain.FulfillAuto})
	if err != nil {
		t.Fatal(err)
	}
	lines := make([]string, 20)
	for i := range lines {
		lines[i] = fmt.Sprintf("CODE-%03d", i)
	}
	if _, err := svc.ImportCards(ctx, e.owner, sku.ID, "首批", strings.Join(lines, "\n")); err != nil {
		t.Fatal(err)
	}
	e.sku = sku.ID
	return e
}

func (e *env) configureSMTP(host string, port int) {
	e.t.Helper()
	settings, err := e.svc.AdminSettings(e.ctx, e.owner)
	if err != nil {
		e.t.Fatal(err)
	}
	if _, err := e.svc.SaveSMTPSettings(e.ctx, e.owner, settings.SMTPVersion, service.SMTPSettings{
		Enabled: true, Host: host, Port: port, From: "LiteShop <no-reply@shop.example.com>",
	}, service.SecretInput{}); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) order(email string) string {
	e.t.Helper()
	n := e.seq.Add(1)
	result, err := e.svc.Checkout(e.ctx, service.CheckoutInput{
		IdempotencyKey: fmt.Sprintf("worker-test-key-%06d", n), Email: email,
		Items:    []service.CheckoutItem{{SkuID: e.sku, Quantity: 1, UnitPrice: 1000}},
		ClientIP: fmt.Sprintf("203.0.113.%d", n),
	})
	if err != nil {
		e.t.Fatal(err)
	}
	return result.OrderNo
}

// paidOrder 下单并支付，产生一个交付邮件任务。
func (e *env) paidOrder(email string) string {
	e.t.Helper()
	orderNo := e.order(email)
	if err := e.svc.MockPay(e.ctx, orderNo); err != nil {
		e.t.Fatal(err)
	}
	return orderNo
}

func (e *env) start(opts worker.Options) *worker.Runner {
	e.t.Helper()
	opts.FetchPollInterval = 100 * time.Millisecond
	runner, err := worker.New(e.pool, e.svc, slog.New(slog.NewTextHandler(io.Discard, nil)), opts)
	if err != nil {
		e.t.Fatal(err)
	}
	if err := runner.Start(e.ctx); err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { _ = runner.Stop() })
	return runner
}

// jobState 返回某订单交付邮件任务的状态与已尝试次数。
func (e *env) emailJob(orderNo string) (state string, attempt int) {
	e.t.Helper()
	err := e.pool.QueryRow(e.ctx, `
		SELECT j.state::text, j.attempt FROM river_job j
		JOIN deliveries d ON d.id = (j.args->>'delivery_id')::bigint
		JOIN orders o ON o.id = d.order_id
		WHERE j.kind = 'delivery_email' AND o.order_no = $1`, orderNo).Scan(&state, &attempt)
	if err != nil {
		e.t.Fatal(err)
	}
	return state, attempt
}

func eventually(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("等待超时：%s", what)
}

func delivered(srv *testutil.SMTPServer, to string) bool {
	for _, m := range srv.Messages() {
		if m.To == to {
			return true
		}
	}
	return false
}

// 一封邮件被对端 421 临时拒绝时，只有它自己退避重试；排在后面的邮件照常送达。
func TestTransientEmailFailureDoesNotBlockQueue(t *testing.T) {
	srv := testutil.NewSMTPServer(t)
	e := newEnv(t, notify.NewMailer())
	e.configureSMTP(srv.Host(), srv.Port())
	srv.FailRecipientOnce("slow@example.com", "421 4.7.0 Try again later")

	slow := e.paidOrder("slow@example.com")
	fast := e.paidOrder("fast@example.com")
	e.start(worker.Options{})

	eventually(t, 10*time.Second, "后一封邮件应不受影响地送达", func() bool { return delivered(srv, "fast@example.com") })
	if delivered(srv, "slow@example.com") {
		t.Fatal("被 421 拒绝的邮件不应在首次尝试时送达")
	}
	if state, _ := e.emailJob(fast); state != "completed" {
		t.Fatalf("正常邮件任务状态 = %s", state)
	}

	// River 按退避重试：第二次尝试成功。
	eventually(t, 30*time.Second, "被 421 拒绝的邮件应在重试后送达", func() bool { return delivered(srv, "slow@example.com") })
	eventually(t, 5*time.Second, "重试任务应完成", func() bool { state, _ := e.emailJob(slow); return state == "completed" })
	if _, attempt := e.emailJob(slow); attempt != 2 {
		t.Fatalf("重试次数 = %d，期望第 2 次成功", attempt)
	}
	for _, m := range srv.Messages() {
		if m.To == "slow@example.com" && !strings.Contains(m.Data, slow) {
			t.Fatalf("邮件内容应包含订单号: %s", m.Data)
		}
	}
}

// 收件地址被永久拒绝：不再重试。SMTP 未配置：任务等待，配置好后自动送达。
func TestPermanentFailureAndLateConfiguration(t *testing.T) {
	srv := testutil.NewSMTPServer(t)
	e := newEnv(t, notify.NewMailer())

	waiting := e.paidOrder("wait@example.com")
	e.start(worker.Options{SnoozeMisconfigured: 300 * time.Millisecond})
	// River 把短暂的 snooze 直接放回 available（带未来的 scheduled_at），并把 attempt 减回去。
	snoozes := func() (n int) {
		err := e.pool.QueryRow(e.ctx, "SELECT COALESCE((metadata->>'snoozes')::int, 0) FROM river_job WHERE kind = 'delivery_email'").Scan(&n)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	eventually(t, 10*time.Second, "未配置 SMTP 时任务应被推迟", func() bool { return snoozes() >= 2 })
	if state, attempt := e.emailJob(waiting); state == "completed" || state == "cancelled" || state == "discarded" || attempt > 1 {
		t.Fatalf("等待配置不应结束任务或消耗重试次数: %s attempt=%d", state, attempt)
	}

	e.configureSMTP(srv.Host(), srv.Port())
	srv.FailRecipientOnce("gone@example.com", "550 5.1.1 No such user")
	gone := e.paidOrder("gone@example.com")

	eventually(t, 30*time.Second, "配置好 SMTP 后等待中的邮件应送达", func() bool { return delivered(srv, "wait@example.com") })
	eventually(t, 10*time.Second, "永久失败的任务应被取消", func() bool { state, _ := e.emailJob(gone); return state == "cancelled" })
	if _, attempt := e.emailJob(gone); attempt != 1 || delivered(srv, "gone@example.com") {
		t.Fatalf("永久失败不应重试，attempt = %d", attempt)
	}
}

type blockingMailer struct {
	started chan struct{}
	release chan struct{}
	sent    atomic.Int32
}

func (m *blockingMailer) Send(ctx context.Context, _ notify.SMTPConfig, _ notify.Email) error {
	m.started <- struct{}{}
	select {
	case <-m.release:
		m.sent.Add(1)
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// 优雅停机：等待在途任务完成后才返回，任务不丢失也不被打断。
func TestGracefulShutdownWaitsForInFlightJobs(t *testing.T) {
	mailer := &blockingMailer{started: make(chan struct{}, 4), release: make(chan struct{})}
	e := newEnv(t, mailer)
	e.configureSMTP("smtp.example.com", 587)
	orderNo := e.paidOrder("graceful@example.com")

	runner, err := worker.New(e.pool, e.svc, slog.New(slog.NewTextHandler(io.Discard, nil)), worker.Options{FetchPollInterval: 100 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if err := runner.Start(e.ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case <-mailer.started:
	case <-time.After(10 * time.Second):
		t.Fatal("任务没有开始执行")
	}

	stopped := make(chan error, 1)
	go func() { stopped <- runner.Stop() }()
	select {
	case err := <-stopped:
		t.Fatalf("在途任务未完成时 Stop 就返回了: %v", err)
	case <-time.After(500 * time.Millisecond):
	}
	// 停机期间下的新订单不会被这个实例领取。
	later := e.paidOrder("later@example.com")

	close(mailer.release)
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("在途任务完成后 Stop 应当返回")
	}
	if mailer.sent.Load() != 1 {
		t.Fatalf("在途邮件应恰好发送一次，实际 %d", mailer.sent.Load())
	}
	if state, _ := e.emailJob(orderNo); state != "completed" {
		t.Fatalf("在途任务状态 = %s，期望 completed", state)
	}
	if state, _ := e.emailJob(later); state != "available" {
		t.Fatalf("停机后入队的任务状态 = %s，应留给下一个实例", state)
	}
}

// 超过停机期限仍未完成的任务被取消上下文，并按重试策略留待下次执行，而不是丢失。
func TestShutdownDeadlineCancelsAndKeepsJob(t *testing.T) {
	mailer := &blockingMailer{started: make(chan struct{}, 4), release: make(chan struct{})}
	e := newEnv(t, mailer)
	e.configureSMTP("smtp.example.com", 587)
	orderNo := e.paidOrder("stuck@example.com")

	runner, err := worker.New(e.pool, e.svc, slog.New(slog.NewTextHandler(io.Discard, nil)), worker.Options{
		FetchPollInterval: 100 * time.Millisecond, StopTimeout: 300 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := runner.Start(e.ctx); err != nil {
		t.Fatal(err)
	}
	<-mailer.started
	if err := runner.Stop(); err != nil {
		t.Fatal(err)
	}
	state, _ := e.emailJob(orderNo)
	if state != "retryable" && state != "available" {
		t.Fatalf("被打断的任务状态 = %s，应可重试", state)
	}
	if mailer.sent.Load() != 0 {
		t.Fatal("被打断的邮件不应记为已发送")
	}
}

// 周期清扫 + 撤单任务端到端：超时未付的订单被自动关闭并释放库存。
func TestExpiredOrderIsClosedEndToEnd(t *testing.T) {
	e := newEnv(t, notify.NewMailer())
	orderNo := e.order("expire@example.com")
	if _, err := e.pool.Exec(e.ctx, "UPDATE orders SET expires_at = now() - interval '1 second' WHERE order_no = $1", orderNo); err != nil {
		t.Fatal(err)
	}
	e.start(worker.Options{SweepInterval: time.Second})

	eventually(t, 20*time.Second, "超时订单应被关闭", func() bool {
		st, err := e.svc.OrderStatus(e.ctx, orderNo)
		return err == nil && st.Status == domain.OrderClosed
	})
	stock, err := e.svc.ListCardStock(e.ctx)
	if err != nil || stock[0].Available != 20 || stock[0].Reserved != 0 {
		t.Fatalf("关单后库存应全部释放: %+v %v", stock, err)
	}
}
