package service

import (
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/notify"
	"liteshop/internal/ratelimit"
)

const (
	buyerSessionTTL     = 14 * 24 * time.Hour
	challengeTTL        = 15 * time.Minute
	challengeCooldown   = 60 // 秒
	challengeMaxAttempt = 5
	challengeCodeLength = 6
)

var (
	ruleCodeIP        = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "buyer-code-ip", Limit: 6, Window: 10 * time.Minute}
	ruleCodeEmail     = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "buyer-code-email", Limit: 5, Window: time.Hour}
	ruleBuyerLoginIP  = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "buyer-login-ip", Limit: 20, Window: 10 * time.Minute}
	ruleBuyerLoginKey = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "buyer-login-email", Limit: 10, Window: 10 * time.Minute}
	ruleCodeVerifyIP  = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "buyer-verify-ip", Limit: 20, Window: 10 * time.Minute}
)

// ChallengePurpose 是邮箱验证码的用途。
type ChallengePurpose string

const (
	ChallengeRegister ChallengePurpose = "register"
	ChallengeReset    ChallengePurpose = "reset"
)

func (p ChallengePurpose) valid() bool { return p == ChallengeRegister || p == ChallengeReset }

// Buyer 是已登录的买家。
type Buyer struct {
	ID    int32
	Email string
}

func (s *Service) challengeHash(purpose ChallengePurpose, email, code string) string {
	return s.Signer.Hash(crypto.PurposeChallengeCode, string(purpose)+"|"+email+"|"+code)
}

// RequestCode 向邮箱发送注册或找回密码的验证码。
//
// 无论邮箱是否已注册，对外表现一致（不泄露账号是否存在）：
// 注册用途下邮箱已注册、或找回用途下邮箱未注册时，静默成功但不发信。
func (s *Service) RequestCode(ctx context.Context, purpose ChallengePurpose, email, humanToken, clientIP string) error {
	if !purpose.valid() {
		return domain.Errorf(domain.CodeInvalidInput, "验证码用途无效")
	}
	if email = normalizeEmail(email); email == "" {
		return domain.FieldError("email", "请填写有效的邮箱")
	}
	if err := s.limit(ctx, ruleCodeIP, clientIP); err != nil {
		return err
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return err
	}
	if err := s.verifyHuman(ctx, st, humanToken, clientIP); err != nil {
		return err
	}
	cfg, ready, err := s.smtpConfig(st)
	if err != nil {
		return err
	}
	if !ready {
		return domain.Errorf(domain.CodeUnavailable, "邮件服务暂未开放，无法发送验证码")
	}
	if err := s.limit(ctx, ruleCodeEmail, email); err != nil {
		return err
	}

	_, err = s.queries.GetBuyerByEmail(ctx, email)
	if err != nil && !isNoRows(err) {
		return err
	}
	exists := err == nil
	if exists == (purpose == ChallengeRegister) {
		return nil
	}

	code, err := crypto.NewNumericCode(challengeCodeLength)
	if err != nil {
		return err
	}
	_, err = s.queries.UpsertBuyerChallenge(ctx, sqlcgen.UpsertBuyerChallengeParams{
		Email: email, Purpose: sqlcgen.BuyerChallengePurpose(purpose), CodeHash: s.challengeHash(purpose, email, code),
		ExpiresAt: s.Now().Add(challengeTTL), CooldownSeconds: challengeCooldown,
	})
	if isNoRows(err) {
		e := domain.Errorf(domain.CodeRateLimited, "验证码发送过于频繁，请稍后再试")
		e.RetryAfterSeconds = challengeCooldown
		return e
	}
	if err != nil {
		return err
	}

	action := "注册账号"
	if purpose == ChallengeReset {
		action = "重置密码"
	}
	err = s.Mailer.Send(ctx, cfg, notify.Email{
		To:      email,
		Subject: "【" + st.site.SiteName + "】验证码 " + code,
		Text: "您好，\n\n您正在" + action + "，验证码是：" + code + "\n\n验证码 15 分钟内有效。如果不是您本人操作，请忽略这封邮件。\n\n" +
			st.site.SiteName,
	})
	if err != nil {
		// 发不出去就撤销验证码，买家可以立刻重试而不必等冷却。
		_ = s.queries.DeleteBuyerChallenge(context.WithoutCancel(ctx), sqlcgen.DeleteBuyerChallengeParams{
			Email: email, Purpose: sqlcgen.BuyerChallengePurpose(purpose),
		})
		s.Logger.Warn("验证码邮件发送失败", "error", err)
		return domain.Errorf(domain.CodeUnavailable, "验证码发送失败，请稍后再试")
	}
	return nil
}

// consumeCode 校验并消费验证码。错误次数单独提交，校验失败也会被记住。
func (s *Service) consumeCode(ctx context.Context, purpose ChallengePurpose, email, code string) error {
	failed := domain.Errorf(domain.CodeVerificationFailed, "验证码错误或已失效，请重新获取")
	code = strings.TrimSpace(code)
	if len(code) != challengeCodeLength {
		return failed
	}
	ok := false
	err := s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		key := sqlcgen.LockBuyerChallengeParams{Email: email, Purpose: sqlcgen.BuyerChallengePurpose(purpose)}
		row, err := q.LockBuyerChallenge(ctx, key)
		if isNoRows(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if !row.Active || row.Attempts >= challengeMaxAttempt {
			return nil
		}
		if s.Signer.Verify(crypto.PurposeChallengeCode, string(purpose)+"|"+email+"|"+code, row.CodeHash) {
			ok = true
			return q.DeleteBuyerChallenge(ctx, sqlcgen.DeleteBuyerChallengeParams(key))
		}
		return q.BumpBuyerChallengeAttempts(ctx, sqlcgen.BumpBuyerChallengeAttemptsParams(key))
	})
	if err != nil {
		return err
	}
	if !ok {
		return failed
	}
	return nil
}

func validateNewPassword(password string) error {
	if err := crypto.ValidatePassword(password); err != nil {
		return domain.FieldError("password", "密码长度需在 12–128 个字符之间")
	}
	return nil
}

func (s *Service) newBuyerSession(ctx context.Context, q *sqlcgen.Queries, buyerID int32) (string, error) {
	token, err := crypto.NewToken()
	if err != nil {
		return "", err
	}
	return token, q.InsertBuyerSession(ctx, sqlcgen.InsertBuyerSessionParams{
		TokenHash: s.Signer.Hash(crypto.PurposeBuyerSession, token), BuyerID: buyerID, ExpiresAt: s.Now().Add(buyerSessionTTL),
	})
}

// RegisterBuyer 用邮箱验证码注册账号，返回会话令牌。
func (s *Service) RegisterBuyer(ctx context.Context, email, code, password, clientIP string) (string, Buyer, error) {
	if email = normalizeEmail(email); email == "" {
		return "", Buyer{}, domain.FieldError("email", "请填写有效的邮箱")
	}
	if err := validateNewPassword(password); err != nil {
		return "", Buyer{}, err
	}
	if err := s.limit(ctx, ruleCodeVerifyIP, clientIP); err != nil {
		return "", Buyer{}, err
	}
	hash, err := crypto.HashPassword(password)
	if err != nil {
		return "", Buyer{}, err
	}
	if err := s.consumeCode(ctx, ChallengeRegister, email, code); err != nil {
		return "", Buyer{}, err
	}
	var token string
	var buyer Buyer
	err = s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		id, err := q.InsertBuyer(ctx, sqlcgen.InsertBuyerParams{Email: email, PasswordHash: hash})
		if isNoRows(err) {
			return domain.Errorf(domain.CodeConflict, "该邮箱已注册，请直接登录")
		}
		if err != nil {
			return err
		}
		buyer = Buyer{ID: id, Email: email}
		token, err = s.newBuyerSession(ctx, q, id)
		return err
	})
	return token, buyer, err
}

// ResetBuyerPassword 用邮箱验证码重置密码，并使该账号的全部会话失效。
func (s *Service) ResetBuyerPassword(ctx context.Context, email, code, password, clientIP string) error {
	if email = normalizeEmail(email); email == "" {
		return domain.FieldError("email", "请填写有效的邮箱")
	}
	if err := validateNewPassword(password); err != nil {
		return err
	}
	if err := s.limit(ctx, ruleCodeVerifyIP, clientIP); err != nil {
		return err
	}
	hash, err := crypto.HashPassword(password)
	if err != nil {
		return err
	}
	if err := s.consumeCode(ctx, ChallengeReset, email, code); err != nil {
		return err
	}
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		id, err := q.UpdateBuyerPassword(ctx, sqlcgen.UpdateBuyerPasswordParams{PasswordHash: hash, Email: email})
		if isNoRows(err) {
			return domain.Errorf(domain.CodeVerificationFailed, "验证码错误或已失效，请重新获取")
		}
		if err != nil {
			return err
		}
		return q.DeleteBuyerSessions(ctx, id)
	})
}

// LoginBuyer 校验邮箱与密码，返回会话令牌。
func (s *Service) LoginBuyer(ctx context.Context, email, password, clientIP string) (string, Buyer, error) {
	failed := domain.Errorf(domain.CodeUnauthenticated, "邮箱或密码不正确")
	email = normalizeEmail(email)
	if email == "" || password == "" || len(password) > 128 {
		return "", Buyer{}, failed
	}
	if err := s.limit(ctx, ruleBuyerLoginIP, clientIP); err != nil {
		return "", Buyer{}, err
	}
	if err := s.limit(ctx, ruleBuyerLoginKey, email); err != nil {
		return "", Buyer{}, err
	}
	row, err := s.queries.GetBuyerByEmail(ctx, email)
	if isNoRows(err) {
		burnPasswordCheck(password)
		return "", Buyer{}, failed
	}
	if err != nil {
		return "", Buyer{}, err
	}
	if !crypto.VerifyPassword(row.PasswordHash, password) {
		return "", Buyer{}, failed
	}
	var token string
	err = s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		// 以「密码哈希未变」为条件加锁：刚验证过的旧密码不能在改密提交之后换到会话。
		if _, err := q.LockBuyerForLogin(ctx, sqlcgen.LockBuyerForLoginParams{ID: row.ID, PasswordHash: row.PasswordHash}); isNoRows(err) {
			return failed
		} else if err != nil {
			return err
		}
		token, err = s.newBuyerSession(ctx, q, row.ID)
		return err
	})
	if err != nil {
		return "", Buyer{}, err
	}
	return token, Buyer{ID: row.ID, Email: row.Email}, nil
}

// BuyerBySession 返回会话令牌对应的买家；无效或过期时返回 CodeUnauthenticated。
func (s *Service) BuyerBySession(ctx context.Context, token string) (Buyer, error) {
	if token == "" || len(token) > 200 {
		return Buyer{}, domain.Errorf(domain.CodeUnauthenticated, "请先登录")
	}
	row, err := s.queries.GetBuyerSession(ctx, s.Signer.Hash(crypto.PurposeBuyerSession, token))
	if isNoRows(err) {
		return Buyer{}, domain.Errorf(domain.CodeUnauthenticated, "登录已失效，请重新登录")
	}
	if err != nil {
		return Buyer{}, err
	}
	return Buyer{ID: row.ID, Email: row.Email}, nil
}

// LogoutBuyer 使会话令牌失效。
func (s *Service) LogoutBuyer(ctx context.Context, token string) error {
	if token == "" || len(token) > 200 {
		return nil
	}
	return s.queries.DeleteBuyerSession(ctx, s.Signer.Hash(crypto.PurposeBuyerSession, token))
}
