package service_test

import (
	"regexp"
	"strings"
	"testing"

	"liteshop/internal/domain"
	"liteshop/internal/service"
)

func TestOperatorPermissionsAndSessions(t *testing.T) {
	e := newEnv(t)
	operator, operatorToken := e.operator("alice")
	if operator.Role != domain.RoleOperator {
		t.Fatalf("角色 = %s", operator.Role)
	}

	// 操作员不能碰店主专属功能。
	_, err := e.svc.AdminSettings(e.ctx, operator)
	wantCode(t, err, domain.CodeForbidden)
	_, err = e.svc.SaveSiteSettings(e.ctx, operator, 1, service.SiteSettings{SiteName: "x"})
	wantCode(t, err, domain.CodeForbidden)
	_, _, err = e.svc.CreateOperator(e.ctx, operator, "mallory")
	wantCode(t, err, domain.CodeForbidden)
	_, err = e.svc.ListAdminAccounts(e.ctx, operator)
	wantCode(t, err, domain.CodeForbidden)
	wantCode(t, e.svc.RevokeOperator(e.ctx, operator, e.owner.AdminID), domain.CodeForbidden)
	wantCode(t, e.svc.SendTestTelegram(e.ctx, operator), domain.CodeForbidden)

	// 店主账号不能被当作操作员删除。
	wantCode(t, e.svc.RevokeOperator(e.ctx, e.owner, e.owner.AdminID), domain.CodeNotFound)
	_, _, err = e.svc.CreateOperator(e.ctx, e.owner, "alice")
	wantCode(t, err, domain.CodeInvalidInput)

	// 操作员改自己的密码：只有自己的旧会话失效，店主与其他操作员不受影响。
	ownerToken, _, err := e.svc.LoginAdmin(e.ctx, "owner", "owner-password-123", "10.0.0.9")
	if err != nil {
		t.Fatal(err)
	}
	_, bobToken := e.operator("bob")
	_, _, err = e.svc.ChangeAdminCredentials(e.ctx, operator, "wrong-password", "alice2", "new-password-12345")
	wantCode(t, err, domain.CodeInvalidInput)
	newToken, renamed, err := e.svc.ChangeAdminCredentials(e.ctx, operator, mustPassword(t, e, "alice"), "alice2", "new-password-12345")
	if err != nil || renamed.Username != "alice2" {
		t.Fatalf("改密失败: %v", err)
	}
	if _, err := e.svc.AdminBySession(e.ctx, operatorToken, ""); err == nil {
		t.Fatal("改密后旧会话应失效")
	}
	for name, token := range map[string]string{"新会话": newToken, "店主": ownerToken, "bob": bobToken} {
		if _, err := e.svc.AdminBySession(e.ctx, token, ""); err != nil {
			t.Fatalf("%s 的会话不应受影响: %v", name, err)
		}
	}
	if _, _, err := e.svc.LoginAdmin(e.ctx, "alice", "anything-at-all", "10.0.0.3"); err == nil {
		t.Fatal("旧用户名不应再能登录")
	}
	if _, _, err := e.svc.LoginAdmin(e.ctx, "alice2", "new-password-12345", "10.0.0.3"); err != nil {
		t.Fatal(err)
	}

	// 撤销操作员：会话立即失效，审计记录保留操作人名字。
	if err := e.svc.RevokeOperator(e.ctx, e.owner, renamed.AdminID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.AdminBySession(e.ctx, newToken, ""); err == nil {
		t.Fatal("撤销后会话应失效")
	}
	var audits int
	if err := e.pool.QueryRow(e.ctx, "SELECT count(*) FROM audit_logs WHERE actor_name = 'alice2' AND actor_admin_id IS NULL").Scan(&audits); err != nil || audits == 0 {
		t.Fatalf("撤销后审计记录应保留操作人名: %d %v", audits, err)
	}

	accounts, err := e.svc.ListAdminAccounts(e.ctx, e.owner)
	if err != nil || len(accounts) != 2 || accounts[0].Role != domain.RoleOwner {
		t.Fatalf("账号列表不符: %+v %v", accounts, err)
	}

	// 已有账号时 seed 不覆盖。
	if created, err := e.svc.SeedOwner(e.ctx, "intruder", "intruder-password-1"); err != nil || created {
		t.Fatalf("seed 不应在已有账号时创建: %v %v", created, err)
	}
}

// mustPassword 把账号密码重置为已知值并返回它（CreateOperator 的一次性初始密码在 e.operator 里已用掉）。
func mustPassword(t *testing.T, e *env, username string) string {
	t.Helper()
	const known = "known-password-123"
	e.exec("UPDATE admins SET password_hash = $1 WHERE username = $2", hashOf(t, known), username)
	return known
}

func TestAdminLoginRateLimit(t *testing.T) {
	e := newEnv(t)
	for range 10 {
		_, _, err := e.svc.LoginAdmin(e.ctx, "owner", "bad-password-xxxx", "198.51.100.7")
		wantCode(t, err, domain.CodeUnauthenticated)
	}
	_, _, err := e.svc.LoginAdmin(e.ctx, "owner", "owner-password-123", "198.51.100.7")
	limited := wantCode(t, err, domain.CodeRateLimited)
	if limited.RetryAfterSeconds <= 0 {
		t.Fatal("限流应给出重试时间")
	}
}

var codePattern = regexp.MustCompile(`验证码是：(\d{6})`)

func (e *env) enableSMTP() {
	e.t.Helper()
	if _, err := e.svc.SaveSMTPSettings(e.ctx, e.owner, 1, service.SMTPSettings{
		Enabled: true, Host: "smtp.example.com", Port: 587, From: "LiteShop <no-reply@example.com>",
	}, service.SecretInput{}); err != nil {
		e.t.Fatal(err)
	}
}

func (e *env) code(email string) string {
	e.t.Helper()
	m := codePattern.FindStringSubmatch(e.mail.last(e.t, email).Text)
	if m == nil {
		e.t.Fatal("邮件里没有验证码")
	}
	return m[1]
}

func TestBuyerRegisterLoginResetAndClaim(t *testing.T) {
	e := newEnv(t)
	const email = "member@example.com"

	// 邮件未配置时不能发验证码。
	wantCode(t, e.svc.RequestCode(e.ctx, service.ChallengeRegister, email, "", e.ip()), domain.CodeUnavailable)
	e.enableSMTP()

	// 找回密码：邮箱未注册时静默成功但不发信（不泄露账号是否存在）。
	if err := e.svc.RequestCode(e.ctx, service.ChallengeReset, email, "", e.ip()); err != nil {
		t.Fatal(err)
	}
	if len(e.mail.sent) != 0 {
		t.Fatal("未注册邮箱不应收到找回密码邮件")
	}

	if err := e.svc.RequestCode(e.ctx, service.ChallengeRegister, " Member@Example.com ", "", e.ip()); err != nil {
		t.Fatal(err)
	}
	code := e.code(email)
	// 冷却期内不能重发。
	wantCode(t, e.svc.RequestCode(e.ctx, service.ChallengeRegister, email, "", e.ip()), domain.CodeRateLimited)
	// 库里只有验证码的 HMAC。
	var stored string
	if err := e.pool.QueryRow(e.ctx, "SELECT code_hash FROM buyer_challenges WHERE email = $1", email).Scan(&stored); err != nil || strings.Contains(stored, code) {
		t.Fatalf("验证码不应明文入库: %q %v", stored, err)
	}

	wrong := "000000"
	if wrong == code {
		wrong = "111111"
	}
	_, _, err := e.svc.RegisterBuyer(e.ctx, email, wrong, "member-password-1", e.ip())
	wantCode(t, err, domain.CodeVerificationFailed)
	_, _, err = e.svc.RegisterBuyer(e.ctx, email, code, "short", e.ip())
	wantCode(t, err, domain.CodeInvalidInput)
	token, buyer, err := e.svc.RegisterBuyer(e.ctx, email, code, "member-password-1", e.ip())
	if err != nil || buyer.Email != email {
		t.Fatalf("注册失败: %v", err)
	}
	// 验证码一次性。
	_, _, err = e.svc.RegisterBuyer(e.ctx, email, code, "member-password-1", e.ip())
	wantCode(t, err, domain.CodeVerificationFailed)
	if got, err := e.svc.BuyerBySession(e.ctx, token); err != nil || got.ID != buyer.ID {
		t.Fatalf("会话无效: %v", err)
	}

	// 会员下单：订单直接归属；别的会员看不到。
	sku := e.autoSku(100, 3)
	in := e.checkoutInput(email, item(sku, 1))
	in.BuyerID = buyer.ID
	owned, err := e.svc.Checkout(e.ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.ViewOrder(e.ctx, service.OrderAccess{OrderNo: owned.OrderNo, BuyerID: buyer.ID}); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.ViewOrder(e.ctx, service.OrderAccess{OrderNo: owned.OrderNo, BuyerID: buyer.ID + 100})
	wantCode(t, err, domain.CodeNotFound)

	// 游客订单：凭查单密码认领后归入账号。
	guestOrder := e.checkout("someone-else@example.com", item(sku, 1))
	err = e.svc.ClaimOrder(e.ctx, buyer.ID, guest(guestOrder.OrderNo, "someone-else@example.com", "WRONGPWD", e.ip()))
	wantCode(t, err, domain.CodeNotFound)
	if err := e.svc.ClaimOrder(e.ctx, buyer.ID, guest(guestOrder.OrderNo, "someone-else@example.com", guestOrder.QueryPassword, e.ip())); err != nil {
		t.Fatal(err)
	}
	err = e.svc.ClaimOrder(e.ctx, buyer.ID+100, guest(guestOrder.OrderNo, "someone-else@example.com", guestOrder.QueryPassword, e.ip()))
	wantCode(t, err, domain.CodeConflict)
	orders, total, err := e.svc.ListBuyerOrders(e.ctx, buyer.ID, service.Page{})
	if err != nil || total != 2 || len(orders) != 2 {
		t.Fatalf("会员订单列表: %+v %v", orders, err)
	}

	// 登录与找回密码。
	_, _, err = e.svc.LoginBuyer(e.ctx, email, "wrong-password-1", e.ip())
	wantCode(t, err, domain.CodeUnauthenticated)
	_, _, err = e.svc.LoginBuyer(e.ctx, "nobody@example.com", "member-password-1", e.ip())
	wantCode(t, err, domain.CodeUnauthenticated)
	if _, _, err := e.svc.LoginBuyer(e.ctx, email, "member-password-1", e.ip()); err != nil {
		t.Fatal(err)
	}

	if err := e.svc.RequestCode(e.ctx, service.ChallengeReset, email, "", e.ip()); err != nil {
		t.Fatal(err)
	}
	// 连续输错 5 次后，正确的验证码也作废。
	resetCode := e.code(email)
	bad := "999999"
	if bad == resetCode {
		bad = "888888"
	}
	for range 5 {
		wantCode(t, e.svc.ResetBuyerPassword(e.ctx, email, bad, "member-password-2", e.ip()), domain.CodeVerificationFailed)
	}
	wantCode(t, e.svc.ResetBuyerPassword(e.ctx, email, resetCode, "member-password-2", e.ip()), domain.CodeVerificationFailed)

	e.exec("UPDATE buyer_challenges SET created_at = now() - interval '2 minutes'")
	if err := e.svc.RequestCode(e.ctx, service.ChallengeReset, email, "", e.ip()); err != nil {
		t.Fatal(err)
	}
	if err := e.svc.ResetBuyerPassword(e.ctx, email, e.code(email), "member-password-2", e.ip()); err != nil {
		t.Fatal(err)
	}
	if _, err := e.svc.BuyerBySession(e.ctx, token); err == nil {
		t.Fatal("重置密码后旧会话应失效")
	}
	if _, _, err := e.svc.LoginBuyer(e.ctx, email, "member-password-2", e.ip()); err != nil {
		t.Fatal(err)
	}
}

func TestGuestQueryIsRateLimitedPerOrder(t *testing.T) {
	e := newEnv(t)
	sku := e.autoSku(100, 1)
	order := e.checkout("guess@example.com", item(sku, 1))
	for range 10 {
		_, err := e.svc.ViewOrder(e.ctx, guest(order.OrderNo, "guess@example.com", "AAAAAAAA", e.ip()))
		wantCode(t, err, domain.CodeNotFound)
	}
	// 换 IP 也无法继续猜同一张订单的密码。
	_, err := e.svc.ViewOrder(e.ctx, guest(order.OrderNo, "guess@example.com", order.QueryPassword, e.ip()))
	wantCode(t, err, domain.CodeRateLimited)
	// 公开状态接口不含交付内容，不受影响。
	e.wantStatus(order.OrderNo, domain.OrderAwaitingPayment)
}

func TestTurnstileGatesCheckout(t *testing.T) {
	e := newEnv(t)
	secret := "ts-secret"
	if _, err := e.svc.SaveTurnstileSettings(e.ctx, e.owner, 1, service.TurnstileSettings{Enabled: true, SiteKey: "site-key"}, service.SecretInput{Value: &secret}); err != nil {
		t.Fatal(err)
	}
	sku := e.autoSku(100, 2)
	in := e.checkoutInput("human@example.com", item(sku, 1))
	_, err := e.svc.Checkout(e.ctx, in)
	wantCode(t, err, domain.CodeVerificationFailed)
	in.HumanToken = "robot"
	_, err = e.svc.Checkout(e.ctx, in)
	wantCode(t, err, domain.CodeVerificationFailed)
	e.wantCards(sku.skuID, 2, 0, 0)

	in.HumanToken = "human"
	first, err := e.svc.Checkout(e.ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	// 重放不需要新的人机验证令牌（令牌是一次性的）。
	in.HumanToken = ""
	again, err := e.svc.Checkout(e.ctx, in)
	if err != nil || again.OrderNo != first.OrderNo {
		t.Fatalf("重放应免验证: %v", err)
	}
	site, err := e.svc.PublicSite(e.ctx)
	if err != nil || site.TurnstileSiteKey != "site-key" || !site.PaymentReady {
		t.Fatalf("前台站点信息不符: %+v %v", site, err)
	}
}
