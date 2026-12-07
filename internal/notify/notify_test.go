package notify

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"liteshop/internal/netguard"
	"liteshop/internal/testutil"
)

func smtpConfig(s *testutil.SMTPServer) SMTPConfig {
	return SMTPConfig{Host: s.Host(), Port: s.Port(), From: "LiteShop <no-reply@shop.example.com>"}
}

func kindOf(t *testing.T, err error) FailureKind {
	t.Helper()
	var f *Failure
	if !errors.As(err, &f) {
		t.Fatalf("期望 *Failure，得到 %v", err)
	}
	return f.Kind
}

func TestMailerDeliversAndReusesConnection(t *testing.T) {
	srv := testutil.NewSMTPServer(t)
	m := NewMailer()
	defer m.Close()
	ctx := context.Background()

	for _, to := range []string{"a@example.com", "b@example.com", "c@example.com"} {
		if err := m.Send(ctx, smtpConfig(srv), Email{To: to, Subject: "【小店】订单有新交付 · LS1", Text: "卡密：ABCD-1234"}); err != nil {
			t.Fatalf("发送给 %s 失败: %v", to, err)
		}
	}
	msgs := srv.Messages()
	if len(msgs) != 3 || msgs[0].From != "no-reply@shop.example.com" || msgs[2].To != "c@example.com" {
		t.Fatalf("收到的邮件不符: %+v", msgs)
	}
	if !strings.Contains(msgs[0].Data, "Subject:") || !strings.Contains(msgs[0].Data, "text/plain") {
		t.Errorf("邮件应为带主题的纯文本: %s", msgs[0].Data)
	}
	if srv.Connections() != 1 {
		t.Errorf("连续三封应复用同一条连接，实际建立了 %d 条", srv.Connections())
	}
}

func TestMailerReconnectsWhenConfigChanges(t *testing.T) {
	a, b := testutil.NewSMTPServer(t), testutil.NewSMTPServer(t)
	m := NewMailer()
	defer m.Close()
	email := Email{To: "a@example.com", Subject: "s", Text: "t"}
	if err := m.Send(context.Background(), smtpConfig(a), email); err != nil {
		t.Fatal(err)
	}
	if err := m.Send(context.Background(), smtpConfig(b), email); err != nil {
		t.Fatal(err)
	}
	if len(a.Messages()) != 1 || len(b.Messages()) != 1 {
		t.Error("修改 SMTP 设置后应连接到新的服务器")
	}
}

// 一封邮件收到 421 不能拖累同批的其它买家：它自己稍后重试，后面的照常送达。
func TestMailer421DoesNotBlockOtherRecipients(t *testing.T) {
	srv := testutil.NewSMTPServer(t)
	srv.FailRecipientOnce("slow@example.com", "421 4.7.0 too many messages, try later")
	m := NewMailer()
	defer m.Close()
	ctx := context.Background()
	send := func(to string) error {
		return m.Send(ctx, smtpConfig(srv), Email{To: to, Subject: "s", Text: "t"})
	}

	if err := send("first@example.com"); err != nil {
		t.Fatal(err)
	}
	err := send("slow@example.com")
	if kindOf(t, err) != Transient {
		t.Fatalf("421 应归为临时故障，得到 %v", err)
	}
	if err := send("next@example.com"); err != nil {
		t.Fatalf("421 之后其它收件人应照常送达: %v", err)
	}
	if err := send("slow@example.com"); err != nil {
		t.Fatalf("重试应成功: %v", err)
	}
	var got []string
	for _, msg := range srv.Messages() {
		got = append(got, msg.To)
	}
	if strings.Join(got, ",") != "first@example.com,next@example.com,slow@example.com" {
		t.Errorf("送达顺序不符: %v", got)
	}
}

func TestMailerClassifiesFailures(t *testing.T) {
	srv := testutil.NewSMTPServer(t)
	m := NewMailer()
	defer m.Close()
	ctx := context.Background()
	ok := smtpConfig(srv)

	srv.FailRecipientOnce("gone@example.com", "550 5.1.1 user unknown")
	if err := m.Send(ctx, ok, Email{To: "gone@example.com", Subject: "s", Text: "t"}); kindOf(t, err) != Permanent {
		t.Errorf("收件人不存在应为永久失败: %v", err)
	}
	srv.FailDataOnce("full@example.com", "452 4.2.2 mailbox full")
	if err := m.Send(ctx, ok, Email{To: "full@example.com", Subject: "s", Text: "t"}); kindOf(t, err) != Transient {
		t.Errorf("4xx 应为临时故障: %v", err)
	}

	cases := []struct {
		name  string
		cfg   SMTPConfig
		email Email
		want  FailureKind
	}{
		{"未配置主机", SMTPConfig{Port: 25, From: "a@b.co"}, Email{To: "a@example.com", Text: "t"}, Misconfigured},
		{"发件人无效", SMTPConfig{Host: "h", Port: 25, From: "not-an-address"}, Email{To: "a@example.com", Text: "t"}, Misconfigured},
		{"有账号无密码", SMTPConfig{Host: "h", Port: 25, From: "a@b.co", Username: "u"}, Email{To: "a@example.com", Text: "t"}, Misconfigured},
		{"收件人无效", ok, Email{To: "bad address", Text: "t"}, Permanent},
		{"收件人含换行", ok, Email{To: "a@example.com\r\nBcc: x@y.z", Text: "t"}, Permanent},
		{"正文为空", ok, Email{To: "a@example.com", Text: "  "}, Permanent},
		{"元数据地址", SMTPConfig{Host: "169.254.169.254", Port: 25, From: "a@b.co"}, Email{To: "a@example.com", Text: "t"}, Misconfigured},
	}
	for _, c := range cases {
		if err := m.Send(ctx, c.cfg, c.email); err == nil || kindOf(t, err) != c.want {
			t.Errorf("%s：期望类别 %d，得到 %v", c.name, c.want, err)
		}
	}

	// 服务器不可达是临时故障。
	down := testutil.NewSMTPServer(t)
	cfg := smtpConfig(down)
	cfg.Port = 1 // 没有服务监听
	if err := m.Send(ctx, cfg, Email{To: "a@example.com", Subject: "s", Text: "t"}); kindOf(t, err) != Transient {
		t.Errorf("连接被拒应为临时故障: %v", err)
	}
}

func TestMailerRequiresTLSBeforeSendingCredentials(t *testing.T) {
	srv := testutil.NewSMTPServer(t) // 不支持 STARTTLS
	cfg := smtpConfig(srv)
	cfg.Username, cfg.Password = "user", "hunter2-secret"
	m := NewMailer()
	defer m.Close()
	err := m.Send(context.Background(), cfg, Email{To: "a@example.com", Subject: "s", Text: "t"})
	if err == nil || kindOf(t, err) != Misconfigured {
		t.Fatalf("服务器不支持 TLS 时不应发送凭据: %v", err)
	}
	if strings.Contains(err.Error(), "hunter2") || len(srv.Messages()) != 0 {
		t.Error("失败信息不应包含密码，也不应有邮件送达")
	}
}

func TestMailerIsSafeForConcurrentUse(t *testing.T) {
	srv := testutil.NewSMTPServer(t)
	m := NewMailer()
	defer m.Close()
	var wg sync.WaitGroup
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			to := string(rune('a'+i)) + "@example.com"
			if err := m.Send(context.Background(), smtpConfig(srv), Email{To: to, Subject: "s", Text: "t"}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if len(srv.Messages()) != 8 {
		t.Errorf("应送达 8 封，实际 %d", len(srv.Messages()))
	}
}

func TestValidSender(t *testing.T) {
	for _, s := range []string{"a@b.co", "LiteShop <no-reply@shop.example.com>", `"小店" <a@b.co>`} {
		if !ValidSender(s) {
			t.Errorf("%q 应当有效", s)
		}
	}
	for _, s := range []string{"", "a@b", "a b@c.d", "a@b.co, c@d.co", "a@b.co\r\nBcc: x@y.z", "<>"} {
		if ValidSender(s) {
			t.Errorf("%q 应被拒绝", s)
		}
	}
}

const botToken = "123456:AAsecretTOKENvalue"

func telegramStub(t *testing.T, status int, body string, header http.Header) (*Telegram, *[]map[string]any) {
	t.Helper()
	var requests []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/bot"+botToken+"/sendMessage" {
			t.Errorf("请求路径不符: %s", r.URL.Path)
		}
		raw, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(raw, &req)
		requests = append(requests, req)
		for k, v := range header {
			w.Header()[k] = v
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	return &Telegram{client: netguard.NewClient(netguard.AllowPrivate, 5*time.Second), baseURL: srv.URL}, &requests
}

func TestTelegramSend(t *testing.T) {
	tg, requests := telegramStub(t, 200, `{"ok":true,"result":{}}`, nil)
	if err := tg.Send(context.Background(), botToken, "-100123", "⚠️ 订单待核实"); err != nil {
		t.Fatal(err)
	}
	req := (*requests)[0]
	if req["chat_id"] != "-100123" || req["text"] != "⚠️ 订单待核实" || req["disable_web_page_preview"] != true {
		t.Errorf("请求体不符: %v", req)
	}
}

func TestTelegramFailureClassification(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		header http.Header
		want   FailureKind
		retry  time.Duration
	}{
		{"限流（正文）", 429, `{"ok":false,"error_code":429,"parameters":{"retry_after":17}}`, nil, Transient, 17 * time.Second},
		{"限流（响应头）", 429, `{}`, http.Header{"Retry-After": {"9"}}, Transient, 9 * time.Second},
		{"限流（无提示）", 429, ``, nil, Transient, time.Minute},
		{"服务端故障", 502, `bad gateway`, nil, Transient, 0},
		{"回执损坏", 200, `<html>`, nil, Transient, 0},
		{"令牌无效", 401, `{"ok":false,"error_code":401,"description":"Unauthorized"}`, nil, Misconfigured, 0},
		{"被踢出群", 403, `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked"}`, nil, Misconfigured, 0},
		{"聊天不存在", 400, `{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}`, nil, Misconfigured, 0},
		{"群组已迁移", 400, `{"ok":false,"error_code":400,"description":"migrated","parameters":{"migrate_to_chat_id":-100999}}`, nil, Misconfigured, 0},
		{"消息非法", 400, `{"ok":false,"error_code":400,"description":"Bad Request: message is too long"}`, nil, Permanent, 0},
		{"200 但 ok=false", 200, `{"ok":false,"error_code":400,"description":"Bad Request: message text is empty"}`, nil, Permanent, 0},
	}
	for _, c := range cases {
		tg, _ := telegramStub(t, c.status, c.body, c.header)
		err := tg.Send(context.Background(), botToken, "1", "hi")
		var f *Failure
		if !errors.As(err, &f) || f.Kind != c.want || f.RetryAfter != c.retry {
			t.Errorf("%s：得到 %+v，期望类别 %d、等待 %v", c.name, f, c.want, c.retry)
		}
	}
}

func TestTelegramNeverLeaksToken(t *testing.T) {
	tg, _ := telegramStub(t, 400, `{"ok":false,"error_code":400,"description":"bad token `+botToken+`"}`, nil)
	if err := tg.Send(context.Background(), botToken, "1", "hi"); err == nil || strings.Contains(err.Error(), "secretTOKEN") {
		t.Errorf("错误信息不应包含 Bot Token: %v", err)
	}
	// 连接失败时 net/http 的错误里带完整 URL（含 token）。
	down := &Telegram{client: netguard.NewClient(netguard.AllowPrivate, time.Second), baseURL: "http://127.0.0.1:1"}
	err := down.Send(context.Background(), botToken, "1", "hi")
	if err == nil || strings.Contains(err.Error(), "secretTOKEN") || kindOf(t, err) != Transient {
		t.Errorf("连接失败应为临时故障且不泄露 token: %v", err)
	}
	if err := tg.Send(context.Background(), "", "1", "hi"); kindOf(t, err) != Misconfigured {
		t.Error("未配置 token 应为配置错误")
	}
	// 生产客户端只允许公网地址。
	prod := NewTelegram()
	prod.baseURL = "http://127.0.0.1:1"
	if err := prod.Send(context.Background(), botToken, "1", "hi"); kindOf(t, err) != Misconfigured {
		t.Errorf("生产客户端应拒绝内网地址: %v", err)
	}
}

func TestTurnstileVerify(t *testing.T) {
	var form map[string]string
	reply, status := `{"success":true}`, 200
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		form = map[string]string{"secret": r.Form.Get("secret"), "response": r.Form.Get("response"), "remoteip": r.Form.Get("remoteip")}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, reply)
	}))
	defer srv.Close()
	ts := &Turnstile{client: netguard.NewClient(netguard.AllowPrivate, 5*time.Second), verifyURL: srv.URL}
	ctx := context.Background()

	ok, err := ts.Verify(ctx, "sk", "tok", "203.0.113.5")
	if err != nil || !ok || form["secret"] != "sk" || form["response"] != "tok" || form["remoteip"] != "203.0.113.5" {
		t.Fatalf("有效令牌应通过: %v %v %v", ok, err, form)
	}
	reply = `{"success":false,"error-codes":["invalid-input-response"]}`
	if ok, err := ts.Verify(ctx, "sk", "tok", ""); ok || err != nil {
		t.Errorf("无效令牌应返回 (false, nil): %v %v", ok, err)
	}
	form = nil
	if ok, err := ts.Verify(ctx, "sk", "  ", ""); ok || err != nil || form != nil {
		t.Error("空令牌应直接判定无效且不请求服务")
	}
	for _, c := range []struct {
		status int
		body   string
	}{{500, `{}`}, {200, `not json`}, {200, `{}`}} {
		status, reply = c.status, c.body
		if ok, err := ts.Verify(ctx, "sk", "tok", ""); ok || err == nil {
			t.Errorf("服务异常（%d %s）应返回错误而不是判定结果", c.status, c.body)
		}
	}
}
