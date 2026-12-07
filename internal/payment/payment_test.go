package payment

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"liteshop/internal/domain"
)

const testToken = "tok_live_abc"

func md5hex(s string) string {
	sum := md5.Sum([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestSignMatchesGatewayAlgorithm(t *testing.T) {
	params := map[string]any{
		"order_id":   "LS20260101000000ABCDEF",
		"amount":     json.Number("12.5"),
		"reselect":   false,
		"enabled":    true,
		"name":       "",                  // 空值不参与
		"extra":      nil,                 // null 不参与
		"list":       []any{"a"},          // 数组不参与
		"nested":     map[string]any{},    // 对象不参与
		"signature":  "should-be-ignored", // 自身不参与
		"notify_url": "https://shop.example.com/api/webhooks/litepay",
	}
	want := md5hex("amount=12.5&enabled=true&notify_url=https://shop.example.com/api/webhooks/litepay&order_id=LS20260101000000ABCDEF&reselect=false" + testToken)
	if got := Sign(params, testToken); got != want {
		t.Fatalf("签名 = %s，期望 %s", got, want)
	}
}

func TestSignPreservesNumberSpelling(t *testing.T) {
	// 网关按 JSON 原文重算签名：10、10.0、10.00 是三个不同的签名。
	seen := map[string]bool{}
	for _, spelling := range []string{"10", "10.0", "10.00"} {
		body := fmt.Sprintf(`{"trade_id":"T1","order_id":"O1","amount":%s,"actual_amount":"10","status":2}`, spelling)
		obj, err := decodeObject([]byte(body))
		if err != nil {
			t.Fatal(err)
		}
		sig := Sign(obj, testToken)
		if sig != md5hex("actual_amount=10&amount="+spelling+"&order_id=O1&status=2&trade_id=T1"+testToken) {
			t.Errorf("amount=%s 的签名没有使用数值原文", spelling)
		}
		seen[sig] = true
	}
	if len(seen) != 3 {
		t.Error("不同写法应得到不同签名")
	}
}

func signedNotify(t *testing.T, token string, fields map[string]any) []byte {
	t.Helper()
	body, err := signedBody(fields, token)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func paidFields() map[string]any {
	return map[string]any{
		"trade_id": "T-100", "order_id": "LS1", "amount": json.Number("19.9"), "actual_amount": "19.900000",
		"token": "USDT", "block_transaction_id": "0xabc", "status": json.Number("2"),
	}
}

func TestVerifyNotifyAcceptsValidCallback(t *testing.T) {
	for _, adapter := range []Adapter{NewLitePay(), NewMock()} {
		n, err := adapter.VerifyNotify(testToken, signedNotify(t, testToken, paidFields()))
		if err != nil {
			t.Fatalf("%s: %v", adapter.Channel(), err)
		}
		if n.ProviderRef != "T-100" || n.OrderNo != "LS1" || !n.HasAmount || n.Amount != 1990 || n.ActualAmount != "19.900000" || !n.Paid() {
			t.Errorf("%s: 解析结果不符: %+v", adapter.Channel(), n)
		}
	}
	// 大写签名、字符串形式的 status 也应接受。
	fields := paidFields()
	fields["status"] = "2"
	body := signedNotify(t, testToken, fields)
	var obj map[string]any
	_ = json.Unmarshal(body, &obj)
	obj["signature"] = strings.ToUpper(obj["signature"].(string))
	upper, _ := json.Marshal(obj)
	if _, err := NewLitePay().VerifyNotify(testToken, upper); err != nil {
		t.Errorf("大写签名应通过: %v", err)
	}
}

func TestVerifyNotifyRejectsForgeryAndReplayAcrossTokens(t *testing.T) {
	lp := NewLitePay()
	body := signedNotify(t, testToken, paidFields())

	if _, err := lp.VerifyNotify("other-token", body); !errors.Is(err, ErrInvalidNotify) {
		t.Error("用别的令牌签名的回调应被拒绝")
	}
	if _, err := lp.VerifyNotify("", body); err == nil {
		t.Error("缺少令牌时应拒绝")
	}
	// 篡改金额但保留原签名。
	tampered := strings.Replace(string(body), `"amount":19.9`, `"amount":0.01`, 1)
	if tampered == string(body) {
		t.Fatal("测试前提不成立：未能改写金额")
	}
	if _, err := lp.VerifyNotify(testToken, []byte(tampered)); err == nil {
		t.Error("篡改金额后应验签失败")
	}
	// 等值但写法不同的金额同样会改变签名。
	respelled := strings.Replace(string(body), `"amount":19.9`, `"amount":19.90`, 1)
	if _, err := lp.VerifyNotify(testToken, []byte(respelled)); err == nil {
		t.Error("改写金额写法后应验签失败")
	}
}

func TestVerifyNotifyRejectsMalformedPayloads(t *testing.T) {
	lp := NewLitePay()
	mutate := func(fn func(map[string]any)) []byte {
		fields := paidFields()
		fn(fields)
		return signedNotify(t, testToken, fields)
	}
	cases := map[string][]byte{
		"非 JSON":       []byte("not json"),
		"数组":           []byte(`[]`),
		"null":         []byte(`null`),
		"尾随内容":         append(signedNotify(t, testToken, paidFields()), []byte(`{"x":1}`)...),
		"缺少签名":         []byte(`{"trade_id":"T","order_id":"O","status":2}`),
		"缺少 order_id":  mutate(func(f map[string]any) { delete(f, "order_id") }),
		"order_id 带空白": mutate(func(f map[string]any) { f["order_id"] = " LS1" }),
		"trade_id 过长":  mutate(func(f map[string]any) { f["trade_id"] = strings.Repeat("x", 129) }),
		"status 非数字":   mutate(func(f map[string]any) { f["status"] = "paid" }),
		"status 为小数":   mutate(func(f map[string]any) { f["status"] = json.Number("2.0") }),
		"成功回调缺少金额":     mutate(func(f map[string]any) { delete(f, "amount") }),
		"成功回调缺少实付":     mutate(func(f map[string]any) { delete(f, "actual_amount") }),
		"金额低于一分":       mutate(func(f map[string]any) { f["amount"] = json.Number("19.901") }),
		"金额为指数":        mutate(func(f map[string]any) { f["amount"] = json.Number("1e2") }),
		"金额为负":         mutate(func(f map[string]any) { f["amount"] = json.Number("-1") }),
		"实付为零":         mutate(func(f map[string]any) { f["actual_amount"] = "0.000" }),
		"实付精度超过 6 位":   mutate(func(f map[string]any) { f["actual_amount"] = "1.0000001" }),
	}
	for name, body := range cases {
		if _, err := lp.VerifyNotify(testToken, body); !errors.Is(err, ErrInvalidNotify) {
			t.Errorf("%s：应被拒绝，得到 %v", name, err)
		}
	}
	// 非成功状态可以不带金额。
	pending := mutate(func(f map[string]any) {
		f["status"] = json.Number("1")
		delete(f, "amount")
		delete(f, "actual_amount")
	})
	if n, err := lp.VerifyNotify(testToken, pending); err != nil || n.Paid() || n.HasAmount {
		t.Errorf("待支付回调应通过验签且不算成功: %+v %v", n, err)
	}
}

// gatewayStub 模拟 LitePay 网关，并校验收到的请求签名。
type gatewayStub struct {
	t        *testing.T
	srv      *httptest.Server
	requests []map[string]any
	respond  func(path string, req map[string]any) (int, string)
}

func newGatewayStub(t *testing.T, respond func(path string, req map[string]any) (int, string)) *gatewayStub {
	g := &gatewayStub{t: t, respond: respond}
	g.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		req, err := decodeObject(raw)
		if err != nil {
			t.Errorf("网关收到无效 JSON: %s", raw)
		}
		if sig, _ := req["signature"].(string); sig != Sign(req, testToken) {
			t.Errorf("请求签名不正确: %s", raw)
		}
		if r.Header.Get("Content-Type") != "application/json" {
			t.Errorf("Content-Type = %s", r.Header.Get("Content-Type"))
		}
		g.requests = append(g.requests, req)
		status, body := g.respond(r.URL.Path, req)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(g.srv.Close)
	return g
}

func (g *gatewayStub) gateway() Gateway {
	return Gateway{Channel: ChannelLitePay, APIBase: g.srv.URL, Token: testToken, Timeout: 15 * time.Minute, Currencies: "USDT,USDC", Reselect: true}
}

var testInput = CreateInput{
	OrderNo: "LS20260101000000ABCDEF", Amount: 1250, Subject: "会员月卡 × 1",
	NotifyURL: "https://shop.example.com/api/webhooks/litepay", RedirectURL: "https://shop.example.com/pay/LS20260101000000ABCDEF",
}

func createdResponse(overrides string) string {
	base := map[string]any{"trade_id": "T-1", "order_id": testInput.OrderNo, "status": 1, "payment_url": "https://pay.example.com/pay/T-1", "expiration_time": 900, "amount": json.Number("12.5")}
	if overrides != "" {
		var o map[string]any
		dec := json.NewDecoder(strings.NewReader(overrides))
		dec.UseNumber()
		if err := dec.Decode(&o); err != nil {
			panic(err)
		}
		for k, v := range o {
			if v == nil {
				delete(base, k)
			} else {
				base[k] = v
			}
		}
	}
	data, _ := json.Marshal(base)
	return `{"status_code":200,"message":"success","data":` + string(data) + `}`
}

func TestLitePayCreateSendsContractFields(t *testing.T) {
	stub := newGatewayStub(t, func(string, map[string]any) (int, string) { return 200, createdResponse("") })
	lp := NewLitePay()
	fixed := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	lp.now = func() time.Time { return fixed }

	out := lp.Create(context.Background(), stub.gateway(), testInput)
	if out.Kind != Created || out.ProviderRef != "T-1" || out.PaymentURL != "https://pay.example.com/pay/T-1" || !out.ExpiresAt.Equal(fixed.Add(900*time.Second)) || len(out.Raw) == 0 {
		t.Fatalf("建单结果不符: %+v", out)
	}
	req := stub.requests[0]
	want := map[string]any{
		"order_id": testInput.OrderNo, "notify_url": testInput.NotifyURL, "redirect_url": testInput.RedirectURL,
		"amount": json.Number("12.5"), "fiat": "USD", "name": "会员月卡 × 1", "timeout": json.Number("900"),
		"reselect": true, "currencies": "USDT,USDC",
	}
	for k, v := range want {
		if req[k] != v {
			t.Errorf("请求字段 %s = %#v，期望 %#v", k, req[k], v)
		}
	}
}

func TestLitePayCreateOutcomeClassification(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   CreateKind
	}{
		{"成功", 200, createdResponse(""), Created},
		{"HTTP 500", 500, `oops`, CreateUnknown},
		{"HTTP 302", 302, ``, CreateUnknown},
		{"响应不是 JSON", 200, `<html>`, CreateUnknown},
		{"缺少 status_code", 200, `{"data":{}}`, CreateUnknown},
		{"建单前校验失败", 200, `{"status_code":400,"message":"signature verification failed"}`, CreateRejected},
		{"建单前校验失败（前缀）", 200, `{"status_code":400,"message":"unsupported fiat: CNY"}`, CreateRejected},
		{"建单后通道故障", 200, `{"status_code":400,"message":"channel unavailable"}`, CreateUnknown},
		{"业务 500", 200, `{"status_code":500,"message":"signature verification failed"}`, CreateUnknown},
		{"订单号不符", 200, createdResponse(`{"order_id":"OTHER"}`), CreateUnknown},
		{"金额不符", 200, createdResponse(`{"amount":12.51}`), CreateUnknown},
		{"金额缺失", 200, createdResponse(`{"amount":null}`), CreateUnknown},
		{"交易号缺失", 200, createdResponse(`{"trade_id":null}`), CreateUnknown},
		{"网关已过期", 200, createdResponse(`{"status":3}`), CreateClosed},
		{"网关已取消", 200, createdResponse(`{"status":4}`), CreateClosed},
		{"网关已支付", 200, createdResponse(`{"status":2}`), CreateUnknown},
		{"收银台指向别的交易", 200, createdResponse(`{"payment_url":"https://pay.example.com/pay/T-2"}`), CreateUnknown},
		{"收银台带查询串", 200, createdResponse(`{"payment_url":"https://pay.example.com/pay/T-1?next=evil"}`), CreateUnknown},
		{"收银台是 javascript", 200, createdResponse(`{"payment_url":"javascript:alert(1)"}`), CreateUnknown},
		{"有效期为零", 200, createdResponse(`{"expiration_time":0}`), CreateUnknown},
		{"有效期过长", 200, createdResponse(`{"expiration_time":90000}`), CreateUnknown},
		{"有效期缺失", 200, createdResponse(`{"expiration_time":null}`), CreateUnknown},
		{"响应超过上限", 200, `{"status_code":200,"pad":"` + strings.Repeat("x", MaxBodyBytes) + `"}`, CreateUnknown},
	}
	for _, c := range cases {
		stub := newGatewayStub(t, func(string, map[string]any) (int, string) { return c.status, c.body })
		out := NewLitePay().Create(context.Background(), stub.gateway(), testInput)
		if out.Kind != c.want {
			t.Errorf("%s：Kind = %d（%s），期望 %d", c.name, out.Kind, out.Message, c.want)
		}
		if c.want == CreateClosed && out.ProviderRef != "T-1" {
			t.Errorf("%s：已关闭的交易应保留交易号", c.name)
		}
	}
}

func TestLitePayCreateWithoutCallingGateway(t *testing.T) {
	stub := newGatewayStub(t, func(string, map[string]any) (int, string) { return 200, createdResponse("") })
	lp := NewLitePay()

	noToken := stub.gateway()
	noToken.Token = " "
	tooBig := testInput
	tooBig.Amount = domain.MaxAmount + 1
	for name, out := range map[string]CreateOutcome{
		"未配置令牌": lp.Create(context.Background(), noToken, testInput),
		"金额超限":  lp.Create(context.Background(), stub.gateway(), tooBig),
	} {
		if out.Kind != CreateRejected {
			t.Errorf("%s：应直接拒绝，得到 %+v", name, out)
		}
	}
	if len(stub.requests) != 0 {
		t.Error("本地可判定的错误不应请求网关")
	}

	// 网关不可达：结果未知，绝不能当作拒绝。
	down := stub.gateway()
	stub.srv.Close()
	if out := lp.Create(context.Background(), down, testInput); out.Kind != CreateUnknown {
		t.Errorf("网关不可达应为未知，得到 %+v", out)
	}
	// 被 SSRF 策略拦截的地址同样只能算未知，且错误信息不泄露内部细节。
	blocked := stub.gateway()
	blocked.APIBase = "http://169.254.169.254"
	if out := lp.Create(context.Background(), blocked, testInput); out.Kind != CreateUnknown || !strings.Contains(out.Message, "不允许访问") {
		t.Errorf("元数据地址应被拦截: %+v", out)
	}
}

func TestLitePayCreateFallsBackToOrderNoForLongSubject(t *testing.T) {
	stub := newGatewayStub(t, func(string, map[string]any) (int, string) { return 200, createdResponse("") })
	in := testInput
	in.Subject = strings.Repeat("商", 100) // 300 字节
	NewLitePay().Create(context.Background(), stub.gateway(), in)
	if stub.requests[0]["name"] != in.OrderNo {
		t.Errorf("超长标题应退回订单号，得到 %v", stub.requests[0]["name"])
	}
}

func TestCashierURL(t *testing.T) {
	ok := []struct{ raw, trade, api string }{
		{"https://pay.example.com/pay/T-1", "T-1", "https://api.internal"},
		{"http://127.0.0.1:8080/pay/T-1", "T-1", "http://127.0.0.1:8080"},
		{"https://pay.example.com/pay/a%20b", "a b", "https://x"},
	}
	for _, c := range ok {
		if _, valid := CashierURL(c.raw, c.trade, c.api); !valid {
			t.Errorf("%s 应当有效", c.raw)
		}
	}
	bad := []struct{ raw, trade, api string }{
		{"http://pay.example.com/pay/T-1", "T-1", "https://api.example.com"}, // 降级到 http
		{"https://pay.example.com/pay/T-1/", "T-1", "https://x"},
		{"https://pay.example.com/pay/T-1#frag", "T-1", "https://x"},
		{"https://pay.example.com/other/T-1", "T-1", "https://x"},
		{"https://u:p@pay.example.com/pay/T-1", "T-1", "https://x"},
		{"https://pay.example.com/pay/", "", "https://x"},
		{"", "T-1", "https://x"},
	}
	for _, c := range bad {
		if _, valid := CashierURL(c.raw, c.trade, c.api); valid {
			t.Errorf("%s 应被拒绝", c.raw)
		}
	}
}

func TestLitePayCancel(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   CancelKind
	}{
		{"成功", 200, `{"status_code":200,"message":"success","data":{"order_id":"LS1","trade_id":"T-1"}}`, Cancelled},
		{"回执指向别的交易", 200, `{"status_code":200,"message":"success","data":{"order_id":"LS1","trade_id":"T-9"}}`, CancelFailed},
		{"回执缺少数据", 200, `{"status_code":200,"message":"success"}`, CancelFailed},
		{"已支付", 200, `{"status_code":400,"message":"已支付订单不能关闭"}`, CancelNeedsReview},
		{"到账证据存疑", 200, `{"status_code":400,"message":"已支付订单缺少唯一到账证据，需人工核对"}`, CancelNeedsReview},
		{"其它业务错误", 200, `{"status_code":400,"message":"not found"}`, CancelFailed},
		{"HTTP 502", 502, ``, CancelFailed},
		{"响应损坏", 200, `{`, CancelFailed},
	}
	for _, c := range cases {
		stub := newGatewayStub(t, func(path string, _ map[string]any) (int, string) {
			if path != litepayCancelPath {
				t.Errorf("撤单路径 = %s", path)
			}
			return c.status, c.body
		})
		got := NewLitePay().Cancel(context.Background(), stub.gateway(), "T-1", "LS1")
		if got.Kind != c.want {
			t.Errorf("%s：Kind = %d（%s），期望 %d", c.name, got.Kind, got.Message, c.want)
		}
		if req := stub.requests[0]; req["trade_id"] != "T-1" || req["order_id"] != "LS1" {
			t.Errorf("%s：撤单请求字段不符: %v", c.name, req)
		}
	}

	// 建单响应丢失、交易号未知时只按商户订单号撤销。
	stub := newGatewayStub(t, func(string, map[string]any) (int, string) {
		return 200, `{"status_code":200,"message":"success","data":{"order_id":"LS1","trade_id":"T-7"}}`
	})
	got := NewLitePay().Cancel(context.Background(), stub.gateway(), "", "LS1")
	if got.Kind != Cancelled || got.ProviderRef != "T-7" {
		t.Errorf("按订单号撤销应返回网关交易号: %+v", got)
	}
	if _, has := stub.requests[0]["trade_id"]; has {
		t.Error("交易号未知时不应发送 trade_id")
	}
	if got := NewLitePay().Cancel(context.Background(), stub.gateway(), "", ""); got.Kind != CancelFailed {
		t.Error("两个编号都缺失时应失败")
	}
}

func TestMockRoundTrip(t *testing.T) {
	m := NewMock()
	gw := MockGateway()
	out := m.Create(context.Background(), gw, testInput)
	if out.Kind != Created || !strings.HasPrefix(out.ProviderRef, "mock_") || !strings.HasPrefix(out.PaymentURL, "/pay/mock?order_no="+testInput.OrderNo+"&ref=mock_") {
		t.Fatalf("模拟建单结果不符: %+v", out)
	}
	other := m.Create(context.Background(), gw, testInput)
	if other.ProviderRef == out.ProviderRef {
		t.Error("每次建单应生成新的交易号")
	}
	body := BuildNotifyBody(gw.Token, testInput.OrderNo, out.ProviderRef, testInput.Amount, StatusPaid)
	n, err := m.VerifyNotify(gw.Token, body)
	if err != nil || !n.Paid() || n.Amount != testInput.Amount || n.ProviderRef != out.ProviderRef {
		t.Fatalf("模拟回调应通过验签: %+v %v", n, err)
	}
	if got := m.Cancel(context.Background(), gw, out.ProviderRef, ""); got.Kind != Cancelled {
		t.Error("模拟撤单应成功")
	}
}

func TestNormalizeTimeout(t *testing.T) {
	cases := map[time.Duration]time.Duration{0: DefaultTimeout, -1: DefaultTimeout, time.Second: MinTimeout, 15 * time.Minute: 15 * time.Minute, 48 * time.Hour: MaxTimeout}
	for in, want := range cases {
		if got := NormalizeTimeout(in); got != want {
			t.Errorf("NormalizeTimeout(%v) = %v，期望 %v", in, got, want)
		}
	}
}
