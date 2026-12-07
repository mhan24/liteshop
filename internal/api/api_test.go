package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"liteshop/internal/crypto"
	"liteshop/internal/jobs"
	"liteshop/internal/notify"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
	"liteshop/internal/service"
	"liteshop/internal/testutil"
)

func TestMain(m *testing.M) { testutil.Main(m) }

type nopSender struct{}

func (nopSender) Send(context.Context, string, string, string) error           { return nil }
func (nopSender) Verify(context.Context, string, string, string) (bool, error) { return true, nil }

type nopMailer struct{}

func (nopMailer) Send(context.Context, notify.SMTPConfig, notify.Email) error { return nil }

// client 是带 Cookie 罐的测试客户端，自动附带 CSRF 令牌。
type client struct {
	t    *testing.T
	http *http.Client
	base string
	csrf string
}

type response struct {
	status int
	header http.Header
	body   []byte
}

func (r response) json(t *testing.T, into any) {
	t.Helper()
	if err := json.Unmarshal(r.body, into); err != nil {
		t.Fatalf("响应不是合法 JSON: %v\n%s", err, r.body)
	}
}

func (r response) problem(t *testing.T) Problem {
	t.Helper()
	var p Problem
	r.json(t, &p)
	return p
}

func (c *client) do(method, path string, body any, headers ...string) response {
	c.t.Helper()
	var reader io.Reader
	if body != nil {
		switch b := body.(type) {
		case string:
			reader = strings.NewReader(b)
		default:
			raw, err := json.Marshal(b)
			if err != nil {
				c.t.Fatal(err)
			}
			reader = bytes.NewReader(raw)
		}
	}
	req, err := http.NewRequest(method, c.base+path, reader)
	if err != nil {
		c.t.Fatal(err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.csrf != "" {
		req.Header.Set(csrfHeader, c.csrf)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	resp, err := c.http.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return response{status: resp.StatusCode, header: resp.Header, body: raw}
}

func (c *client) ok(method, path string, body any, into any, headers ...string) {
	c.t.Helper()
	r := c.do(method, path, body, headers...)
	if r.status != http.StatusOK {
		c.t.Fatalf("%s %s = %d: %s", method, path, r.status, r.body)
	}
	if into != nil {
		r.json(c.t, into)
	}
}

type apiEnv struct {
	t      *testing.T
	server *httptest.Server
	svc    *service.Service
}

func newAPIEnv(t *testing.T, driver payment.Channel) *apiEnv {
	t.Helper()
	pool := testutil.NewDB(t)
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
		Driver: driver,
		Adapters: map[payment.Channel]payment.Adapter{
			payment.ChannelLitePay: payment.NewLitePay(), payment.ChannelMock: payment.NewMock(),
		},
		SiteURL: "https://shop.example.com", Mailer: nopMailer{}, Telegram: nopSender{}, Turnstile: nopSender{},
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SeedOwner(context.Background(), "owner", "owner-password-123"); err != nil {
		t.Fatal(err)
	}
	spa := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "<html>spa</html>") })
	server := httptest.NewServer(NewRouter(Options{AdminPath: "/admin", SPA: spa, Service: svc}))
	t.Cleanup(server.Close)
	return &apiEnv{t: t, server: server, svc: svc}
}

func (e *apiEnv) client() *client {
	jar, _ := cookiejar.New(nil)
	return &client{t: e.t, http: &http.Client{Jar: jar}, base: e.server.URL}
}

// admin 返回已登录店主的客户端。
func (e *apiEnv) admin() *client {
	e.t.Helper()
	c := e.client()
	var session adminSessionDTO
	c.ok(http.MethodPost, "/api/admin/login", map[string]string{"username": "owner", "password": "owner-password-123"}, &session)
	c.csrf = session.CSRFToken
	return c
}

// seedSku 通过后台接口建一个带卡密的自动发卡规格，返回规格 id。
func (e *apiEnv) seedSku(admin *client, cards int) int32 {
	e.t.Helper()
	var product adminProductDTO
	admin.ok(http.MethodPost, "/api/admin/products", map[string]any{"slug": "gift-card", "name": "礼品卡", "status": "on"}, &product)
	var sku adminSkuDTO
	admin.ok(http.MethodPost, fmt.Sprintf("/api/admin/products/%d/skus", product.ID),
		map[string]any{"code": "GC-10", "name": "面值 10", "priceCents": 1000, "status": "on", "fulfillment": "auto"}, &sku)
	lines := make([]string, cards)
	for i := range lines {
		lines[i] = fmt.Sprintf("CODE-%03d", i)
	}
	var imported struct{ Imported int }
	admin.ok(http.MethodPost, fmt.Sprintf("/api/admin/skus/%d/cards", sku.ID), map[string]any{"label": "首批", "cards": strings.Join(lines, "\n")}, &imported)
	if imported.Imported != cards {
		e.t.Fatalf("导入 %d 张，期望 %d", imported.Imported, cards)
	}
	return sku.ID
}

func TestGuestPurchaseFlow(t *testing.T) {
	e := newAPIEnv(t, payment.ChannelMock)
	skuID := e.seedSku(e.admin(), 3)
	shop := e.client()

	var site siteDTO
	shop.ok(http.MethodGet, "/api/shop/site", nil, &site)
	if !site.PaymentReady || !site.MockPayment || site.SiteName == "" {
		t.Fatalf("站点信息不符: %+v", site)
	}
	var products struct{ Items []storeProductDTO }
	shop.ok(http.MethodGet, "/api/shop/products?q=礼品", nil, &products)
	if len(products.Items) != 1 || products.Items[0].Skus[0].Stock != 3 || products.Items[0].Skus[0].PriceCents != 1000 {
		t.Fatalf("商品列表不符: %+v", products.Items)
	}
	if r := shop.do(http.MethodGet, "/api/shop/products/nope", nil); r.status != 404 || r.problem(t).Code != "NOT_FOUND" {
		t.Fatalf("不存在的商品: %d %s", r.status, r.body)
	}

	checkout := map[string]any{
		"email": "buyer@example.com",
		"items": []map[string]any{{"skuId": skuID, "quantity": 2, "unitPriceCents": 1000}},
	}
	// 缺少幂等键。
	if r := shop.do(http.MethodPost, "/api/shop/checkout", checkout); r.status != 422 || r.problem(t).Code != "INVALID_INPUT" {
		t.Fatalf("缺少幂等键: %d %s", r.status, r.body)
	}
	var order checkoutResultDTO
	shop.ok(http.MethodPost, "/api/shop/checkout", checkout, &order, "Idempotency-Key", "0123456789abcdef-flow")
	if order.Status != "awaiting_payment" || order.TotalCents != 2000 || order.QueryPassword == "" || !strings.Contains(order.PaymentURL, "/pay/mock") {
		t.Fatalf("下单结果不符: %+v", order)
	}
	var replay checkoutResultDTO
	shop.ok(http.MethodPost, "/api/shop/checkout", checkout, &replay, "Idempotency-Key", "0123456789abcdef-flow")
	if !replay.Replayed || replay.OrderNo != order.OrderNo {
		t.Fatalf("重放结果不符: %+v", replay)
	}
	// 价格变动的结构化错误。
	stale := map[string]any{"email": "buyer@example.com", "items": []map[string]any{{"skuId": skuID, "quantity": 1, "unitPriceCents": 900}}}
	r := shop.do(http.MethodPost, "/api/shop/checkout", stale, "Idempotency-Key", "0123456789abcdef-stale")
	if p := r.problem(t); r.status != 409 || p.Code != "PRICE_CHANGED" || p.Meta["skuId"] == "" {
		t.Fatalf("价格变动: %d %s", r.status, r.body)
	}

	shop.ok(http.MethodPost, "/api/shop/mock-pay/"+order.OrderNo, nil, nil)
	var status orderStatusDTO
	shop.ok(http.MethodGet, "/api/shop/orders/"+order.OrderNo+"/status", nil, &status)
	if status.Status != "completed" {
		t.Fatalf("支付后状态 = %s", status.Status)
	}
	// 公开状态接口不含交付内容。
	if bytes.Contains(shop.do(http.MethodGet, "/api/shop/orders/"+order.OrderNo+"/status", nil).body, []byte("CODE-")) {
		t.Fatal("公开状态接口泄露了交付内容")
	}

	// 查单：密码错误与订单不存在不可区分；正确时返回交付内容。
	view := "/api/shop/orders/" + order.OrderNo + "/view"
	if r := shop.do(http.MethodPost, view, map[string]string{"email": "buyer@example.com", "password": "WRONGPWD"}); r.status != 404 {
		t.Fatalf("错误密码: %d %s", r.status, r.body)
	}
	var detail OrderDTO
	shop.ok(http.MethodPost, view, map[string]string{"email": "buyer@example.com", "password": order.QueryPassword}, &detail)
	if len(detail.Items) != 1 || !detail.Items[0].Delivered || strings.Count(detail.Items[0].Content, "CODE-") != 2 {
		t.Fatalf("订单详情不符: %+v", detail.Items)
	}
	if r := shop.do(http.MethodGet, view, nil); r.status == 200 {
		t.Fatal("查单不应支持 GET（密码不能进 URL）")
	}

	// 售后申请。
	var opened CaseDTO
	shop.ok(http.MethodPost, fmt.Sprintf("/api/shop/orders/%s/items/%d/cases", order.OrderNo, detail.Items[0].ID),
		map[string]string{"email": "buyer@example.com", "password": order.QueryPassword, "reason": "卡密无效"}, &opened)
	if opened.Status != "open" {
		t.Fatalf("工单不符: %+v", opened)
	}
}

func TestAdminSessionAndCSRF(t *testing.T) {
	e := newAPIEnv(t, payment.ChannelMock)

	// 未登录。
	anon := e.client()
	if r := anon.do(http.MethodGet, "/api/admin/dashboard", nil); r.status != 401 || r.problem(t).Code != "UNAUTHENTICATED" {
		t.Fatalf("未登录访问后台: %d %s", r.status, r.body)
	}
	if r := anon.do(http.MethodPost, "/api/admin/login", map[string]string{"username": "owner", "password": "wrong-password-xx"}); r.status != 401 {
		t.Fatalf("错误密码登录: %d", r.status)
	}

	// 登录：Cookie 是 HttpOnly + SameSite=Strict，且只发往后台接口路径。
	c := e.client()
	r := c.do(http.MethodPost, "/api/admin/login", map[string]string{"username": "owner", "password": "owner-password-123"})
	cookie := r.header.Get("Set-Cookie")
	for _, want := range []string{"ls_admin=", "HttpOnly", "SameSite=Strict", "Path=/api/admin"} {
		if !strings.Contains(cookie, want) {
			t.Fatalf("会话 Cookie 缺少 %q: %s", want, cookie)
		}
	}
	var session adminSessionDTO
	r.json(t, &session)
	if session.Role != "owner" || session.CSRFToken == "" {
		t.Fatalf("会话不符: %+v", session)
	}

	// 读操作不需要 CSRF；写操作必须带正确的令牌。
	c.ok(http.MethodGet, "/api/admin/dashboard", nil, nil)
	body := map[string]any{"slug": "games", "name": "游戏"}
	if r := c.do(http.MethodPost, "/api/admin/categories", body); r.status != 403 {
		t.Fatalf("缺少 CSRF 令牌应被拒绝: %d %s", r.status, r.body)
	}
	if r := c.do(http.MethodPost, "/api/admin/categories", body, csrfHeader, "forged"); r.status != 403 {
		t.Fatalf("伪造 CSRF 令牌应被拒绝: %d", r.status)
	}
	c.csrf = session.CSRFToken
	var category categoryDTO
	c.ok(http.MethodPost, "/api/admin/categories", body, &category)

	// 非 JSON 的请求体（跨站表单能发出的那种）被拒绝。
	req, _ := http.NewRequest(http.MethodPost, e.server.URL+"/api/admin/categories", strings.NewReader("slug=x&name=y"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set(csrfHeader, session.CSRFToken)
	resp, err := c.http.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("表单请求体应被拒绝: %d", resp.StatusCode)
	}

	// 字段级校验错误与乐观锁冲突的响应结构。
	r = c.do(http.MethodPost, "/api/admin/categories", map[string]any{"slug": "Bad Slug", "name": "x"})
	if p := r.problem(t); r.status != 422 || p.Fields["slug"] == "" {
		t.Fatalf("字段错误: %d %s", r.status, r.body)
	}
	r = c.do(http.MethodDelete, fmt.Sprintf("/api/admin/categories/%d?version=%d", category.ID, category.Version+7), nil)
	if r.status != 409 || r.problem(t).Code != "VERSION_CONFLICT" {
		t.Fatalf("版本冲突: %d %s", r.status, r.body)
	}
	c.ok(http.MethodDelete, fmt.Sprintf("/api/admin/categories/%d?version=%d", category.ID, category.Version), nil, nil)

	// 操作员：能做日常运营，不能读设置。
	var created struct {
		Account  adminAccountDTO
		Password string
	}
	c.ok(http.MethodPost, "/api/admin/operators", map[string]string{"username": "alice"}, &created)
	op := e.client()
	var opSession adminSessionDTO
	op.ok(http.MethodPost, "/api/admin/login", map[string]string{"username": "alice", "password": created.Password}, &opSession)
	op.csrf = opSession.CSRFToken
	op.ok(http.MethodGet, "/api/admin/orders", nil, nil)
	if r := op.do(http.MethodGet, "/api/admin/settings", nil); r.status != 403 || r.problem(t).Code != "FORBIDDEN" {
		t.Fatalf("操作员读设置: %d %s", r.status, r.body)
	}
	// 撤销后会话立即失效。
	c.ok(http.MethodDelete, fmt.Sprintf("/api/admin/operators/%d", created.Account.ID), nil, nil)
	if r := op.do(http.MethodGet, "/api/admin/orders", nil); r.status != 401 {
		t.Fatalf("撤销后仍可访问: %d", r.status)
	}

	// 设置：密钥只回报是否已设置。
	var settings settingsDTO
	c.ok(http.MethodGet, "/api/admin/settings", nil, &settings)
	var saved struct{ Version int32 }
	c.ok(http.MethodPut, "/api/admin/settings/telegram", map[string]any{
		"enabled": true, "chatId": "-1001", "version": settings.TelegramVersion, "botToken": map[string]any{"value": "123:secret-token"},
	}, &saved)
	raw := c.do(http.MethodGet, "/api/admin/settings", nil)
	raw.json(t, &settings)
	if !settings.TelegramHasToken || settings.TelegramVersion != saved.Version || bytes.Contains(raw.body, []byte("secret-token")) {
		t.Fatalf("设置不符或泄露了密钥: %s", raw.body)
	}

	// 退出登录。
	c.ok(http.MethodPost, "/api/admin/logout", nil, nil)
	if r := c.do(http.MethodGet, "/api/admin/dashboard", nil); r.status != 401 {
		t.Fatalf("退出后仍可访问: %d", r.status)
	}
}

func TestWebhookEndpoint(t *testing.T) {
	e := newAPIEnv(t, payment.ChannelMock)
	skuID := e.seedSku(e.admin(), 1)
	shop := e.client()
	var order checkoutResultDTO
	shop.ok(http.MethodPost, "/api/shop/checkout", map[string]any{
		"email": "hook@example.com", "items": []map[string]any{{"skuId": skuID, "quantity": 1, "unitPriceCents": 1000}},
	}, &order, "Idempotency-Key", "0123456789abcdef-hook")

	post := func(channel string, body []byte) (int, string) {
		resp, err := http.Post(e.server.URL+"/api/webhooks/"+channel, "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(raw)
	}
	ref := strings.TrimPrefix(order.PaymentURL[strings.Index(order.PaymentURL, "ref=")+4:], "")
	forged := payment.BuildNotifyBody("not-the-token", order.OrderNo, ref, 1000, payment.StatusPaid)
	if status, text := post("mock", forged); status != 400 || text != "fail" {
		t.Fatalf("伪造回调: %d %q", status, text)
	}
	if status, text := post("unknown", forged); status != 404 || text != "fail" {
		t.Fatalf("未知渠道: %d %q", status, text)
	}
	if status, _ := post("mock", bytes.Repeat([]byte("x"), payment.MaxBodyBytes+10)); status != http.StatusRequestEntityTooLarge {
		t.Fatalf("超大回调: %d", status)
	}
	good := payment.BuildNotifyBody(payment.MockToken, order.OrderNo, ref, 1000, payment.StatusPaid)
	for range 2 { // 重放同样回 success
		if status, text := post("mock", good); status != 200 || text != "success" {
			t.Fatalf("合法回调: %d %q", status, text)
		}
	}
	var status orderStatusDTO
	shop.ok(http.MethodGet, "/api/shop/orders/"+order.OrderNo+"/status", nil, &status)
	if status.Status != "completed" {
		t.Fatalf("回调后状态 = %s", status.Status)
	}
}

func TestMockPayHiddenUnderLitePayDriver(t *testing.T) {
	e := newAPIEnv(t, payment.ChannelLitePay)
	c := e.client()
	if r := c.do(http.MethodPost, "/api/shop/mock-pay/LS000000ABCDEFGHJK", nil); r.status != 404 {
		t.Fatalf("生产驱动下模拟支付应为 404: %d", r.status)
	}
	// 收款未配置：前台如实报告，下单返回 PAYMENT_UNAVAILABLE。
	var site siteDTO
	c.ok(http.MethodGet, "/api/shop/site", nil, &site)
	if site.PaymentReady || site.MockPayment {
		t.Fatalf("站点信息不符: %+v", site)
	}
	// 未匹配的 API 路径是 JSON 404，而不是 SPA 入口页。
	if r := c.do(http.MethodGet, "/api/shop/nope", nil); r.status != 404 || bytes.Contains(r.body, []byte("<html")) {
		t.Fatalf("未知接口: %d %s", r.status, r.body)
	}
	if r := c.do(http.MethodGet, "/some/page", nil); r.status != 200 || !bytes.Contains(r.body, []byte("spa")) {
		t.Fatalf("页面路由应回退到 SPA: %d", r.status)
	}
}

func TestClientIPTrustsOnlyLocalProxies(t *testing.T) {
	cases := []struct {
		remote, forwarded, want string
	}{
		{"203.0.113.9:1234", "1.2.3.4", "203.0.113.9"},     // 直连公网：忽略伪造的头
		{"127.0.0.1:1234", "1.2.3.4", "1.2.3.4"},           // 本机反代
		{"172.18.0.5:1234", "9.9.9.9, 1.2.3.4", "1.2.3.4"}, // 只取最右一跳
		{"10.0.0.2:1234", "not-an-ip", "10.0.0.2"},         // 头无效时回落到对端
		{"[::1]:1234", "2001:db8::1", "2001:db8::1"},
		{"10.0.0.2:1234", "", "10.0.0.2"},
	}
	for _, tc := range cases {
		r := httptest.NewRequest(http.MethodGet, "/", nil)
		r.RemoteAddr = tc.remote
		if tc.forwarded != "" {
			r.Header.Set("X-Forwarded-For", tc.forwarded)
		}
		if got := resolveClientIP(r); got != tc.want {
			t.Errorf("remote=%s xff=%q → %s，期望 %s", tc.remote, tc.forwarded, got, tc.want)
		}
	}
}

func TestOpenAPIDocumentIsStable(t *testing.T) {
	first, err := OpenAPI()
	if err != nil {
		t.Fatal(err)
	}
	second, _ := OpenAPI()
	if !bytes.Equal(first, second) {
		t.Fatal("OpenAPI 文档两次生成结果不一致，生成的客户端会无故变动")
	}
	var doc struct {
		Paths map[string]map[string]struct {
			OperationID string `json:"operationId"`
		} `json:"paths"`
	}
	if err := json.Unmarshal(first, &doc); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for path, methods := range doc.Paths {
		for method, op := range methods {
			if op.OperationID == "" || seen[op.OperationID] {
				t.Errorf("%s %s 的 operationId 缺失或重复: %q", method, path, op.OperationID)
			}
			seen[op.OperationID] = true
		}
	}
	if len(seen) < 60 {
		t.Fatalf("接口数量异常: %d", len(seen))
	}

	// 仓库里提交的契约必须与代码一致；前端类型由它生成。
	committed, err := os.ReadFile(filepath.Join("..", "..", "api", "openapi.json"))
	if err != nil {
		t.Fatalf("读取 api/openapi.json: %v（运行 make gen 生成）", err)
	}
	if !bytes.Equal(bytes.TrimSpace(committed), bytes.TrimSpace(first)) {
		t.Fatal("api/openapi.json 已过期，请运行 make gen 并提交结果")
	}
}
