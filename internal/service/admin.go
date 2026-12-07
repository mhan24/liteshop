package service

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
)

const adminSessionTTL = 8 * time.Hour

var (
	usernamePattern   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$`)
	ruleAdminLoginIP  = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "admin-login-ip", Limit: 10, Window: 10 * time.Minute}
	ruleAdminLoginKey = ratelimit.Rule{Namespace: ratelimit.NamespaceLogin, Name: "admin-login-user", Limit: 10, Window: 10 * time.Minute}
)

func toActor(id int32, username string, role sqlcgen.AdminRole, clientIP string) domain.Actor {
	return domain.Actor{AdminID: id, Username: username, Role: domain.Role(role), ClientIP: clientIP}
}

func (s *Service) newAdminSession(ctx context.Context, q *sqlcgen.Queries, adminID int32) (string, error) {
	token, err := crypto.NewToken()
	if err != nil {
		return "", err
	}
	return token, q.InsertAdminSession(ctx, sqlcgen.InsertAdminSessionParams{
		TokenHash: s.Signer.Hash(crypto.PurposeAdminSession, token), AdminID: adminID, ExpiresAt: s.Now().Add(adminSessionTTL),
	})
}

// LoginAdmin 校验运营账号密码，返回会话令牌。
func (s *Service) LoginAdmin(ctx context.Context, username, password, clientIP string) (string, domain.Actor, error) {
	failed := domain.Errorf(domain.CodeUnauthenticated, "账号或密码不正确")
	username = strings.TrimSpace(username)
	if !usernamePattern.MatchString(username) || password == "" || len(password) > 128 {
		return "", domain.Actor{}, failed
	}
	if err := s.limit(ctx, ruleAdminLoginIP, clientIP); err != nil {
		return "", domain.Actor{}, err
	}
	userKey := strings.ToLower(username)
	if err := s.limit(ctx, ruleAdminLoginKey, userKey); err != nil {
		return "", domain.Actor{}, err
	}
	admin, err := s.queries.GetAdminByUsername(ctx, username)
	if isNoRows(err) {
		burnPasswordCheck(password)
		return "", domain.Actor{}, failed
	}
	if err != nil {
		return "", domain.Actor{}, err
	}
	if !crypto.VerifyPassword(admin.PasswordHash, password) {
		return "", domain.Actor{}, failed
	}
	var token string
	actor := toActor(admin.ID, admin.Username, admin.Role, clientIP)
	err = s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if _, err := q.LockAdminForLogin(ctx, sqlcgen.LockAdminForLoginParams{ID: admin.ID, PasswordHash: admin.PasswordHash}); isNoRows(err) {
			return failed
		} else if err != nil {
			return err
		}
		if token, err = s.newAdminSession(ctx, q, admin.ID); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "admin.login", "")
	})
	if err != nil {
		return "", domain.Actor{}, err
	}
	// 登录成功后清掉该账号的失败计数，正常使用不会被自己之前的输错锁住。
	if err := s.Limiter.Reset(ctx, ruleAdminLoginKey, userKey); err != nil {
		s.Logger.Warn("重置登录限流失败", "error", err)
	}
	return token, actor, nil
}

// AdminBySession 返回会话令牌对应的运营身份；无效或过期时返回 CodeUnauthenticated。
func (s *Service) AdminBySession(ctx context.Context, token, clientIP string) (domain.Actor, error) {
	if token == "" || len(token) > 200 {
		return domain.Actor{}, domain.Errorf(domain.CodeUnauthenticated, "请先登录")
	}
	row, err := s.queries.GetAdminSession(ctx, s.Signer.Hash(crypto.PurposeAdminSession, token))
	if isNoRows(err) {
		return domain.Actor{}, domain.Errorf(domain.CodeUnauthenticated, "登录已失效，请重新登录")
	}
	if err != nil {
		return domain.Actor{}, err
	}
	return toActor(row.ID, row.Username, row.Role, clientIP), nil
}

// LogoutAdmin 使会话令牌失效。
func (s *Service) LogoutAdmin(ctx context.Context, token string) error {
	if token == "" || len(token) > 200 {
		return nil
	}
	return s.queries.DeleteAdminSession(ctx, s.Signer.Hash(crypto.PurposeAdminSession, token))
}

// ChangeAdminCredentials 修改当前运营账号的用户名与密码。
// 该账号的全部旧会话失效（其他账号不受影响），并返回一个新的会话令牌供当前浏览器继续使用。
func (s *Service) ChangeAdminCredentials(ctx context.Context, actor domain.Actor, currentPassword, newUsername, newPassword string) (string, domain.Actor, error) {
	newUsername = strings.TrimSpace(newUsername)
	if !usernamePattern.MatchString(newUsername) {
		return "", domain.Actor{}, domain.FieldError("username", "账号需为 3–32 位字母、数字或 . _ -")
	}
	if err := validateNewPassword(newPassword); err != nil {
		return "", domain.Actor{}, err
	}
	if err := s.limit(ctx, ruleAdminLoginKey, "change:"+fmt.Sprint(actor.AdminID)); err != nil {
		return "", domain.Actor{}, err
	}
	hash, err := crypto.HashPassword(newPassword)
	if err != nil {
		return "", domain.Actor{}, err
	}
	var token string
	next := actor
	err = s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		admin, err := q.LockAdmin(ctx, actor.AdminID)
		if isNoRows(err) {
			return domain.Errorf(domain.CodeUnauthenticated, "登录已失效，请重新登录")
		}
		if err != nil {
			return err
		}
		if !crypto.VerifyPassword(admin.PasswordHash, currentPassword) {
			return domain.FieldError("currentPassword", "当前密码不正确")
		}
		if _, err := q.UpdateAdminCredentials(ctx, sqlcgen.UpdateAdminCredentialsParams{Username: newUsername, PasswordHash: hash, ID: admin.ID}); err != nil {
			return err
		}
		if err := q.DeleteAdminSessions(ctx, admin.ID); err != nil {
			return err
		}
		if token, err = s.newAdminSession(ctx, q, admin.ID); err != nil {
			return err
		}
		next.Username = newUsername
		return s.audit(ctx, q, next, "admin.credentials", "")
	})
	if isUniqueViolation(err, "admins_username_key") {
		return "", domain.Actor{}, domain.FieldError("username", "该账号名已被使用")
	}
	if err != nil {
		return "", domain.Actor{}, err
	}
	return token, next, nil
}

// AdminAccount 是一个运营账号。
type AdminAccount struct {
	ID        int32
	Username  string
	Role      domain.Role
	CreatedAt time.Time
}

// ListAdminAccounts 返回全部运营账号（仅店主）。
func (s *Service) ListAdminAccounts(ctx context.Context, actor domain.Actor) ([]AdminAccount, error) {
	if err := actor.RequireOwner(); err != nil {
		return nil, err
	}
	rows, err := s.queries.ListAdmins(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]AdminAccount, 0, len(rows))
	for _, r := range rows {
		out = append(out, AdminAccount{ID: r.ID, Username: r.Username, Role: domain.Role(r.Role), CreatedAt: r.CreatedAt})
	}
	return out, nil
}

// CreateOperator 新建一个操作员账号（仅店主），返回只显示一次的初始密码。
func (s *Service) CreateOperator(ctx context.Context, actor domain.Actor, username string) (AdminAccount, string, error) {
	if err := actor.RequireOwner(); err != nil {
		return AdminAccount{}, "", err
	}
	username = strings.TrimSpace(username)
	if !usernamePattern.MatchString(username) {
		return AdminAccount{}, "", domain.FieldError("username", "账号需为 3–32 位字母、数字或 . _ -")
	}
	password, err := crypto.NewReadableSecret(16)
	if err != nil {
		return AdminAccount{}, "", err
	}
	hash, err := crypto.HashPassword(password)
	if err != nil {
		return AdminAccount{}, "", err
	}
	var account AdminAccount
	err = s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		id, err := q.InsertAdmin(ctx, sqlcgen.InsertAdminParams{Username: username, Role: sqlcgen.AdminRoleOperator, PasswordHash: hash})
		if isNoRows(err) {
			return domain.FieldError("username", "该账号名已被使用")
		}
		if err != nil {
			return err
		}
		account = AdminAccount{ID: id, Username: username, Role: domain.RoleOperator, CreatedAt: s.Now()}
		return s.audit(ctx, q, actor, "operator.create", username)
	})
	if err != nil {
		return AdminAccount{}, "", err
	}
	return account, password, nil
}

// RevokeOperator 删除一个操作员账号并使其会话立即失效（仅店主）。店主账号不能被删除。
func (s *Service) RevokeOperator(ctx context.Context, actor domain.Actor, id int32) error {
	if err := actor.RequireOwner(); err != nil {
		return err
	}
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		username, err := q.DeleteOperator(ctx, id)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "operator.revoke", username)
	})
}

// SeedOwner 在还没有任何运营账号时创建店主账号，供 `liteshop seed` 使用。
// 已有账号时什么都不做并返回 false，不会覆盖现有密码。
func (s *Service) SeedOwner(ctx context.Context, username, password string) (bool, error) {
	username = strings.TrimSpace(username)
	if !usernamePattern.MatchString(username) {
		return false, domain.FieldError("username", "账号需为 3–32 位字母、数字或 . _ -")
	}
	if err := validateNewPassword(password); err != nil {
		return false, err
	}
	hash, err := crypto.HashPassword(password)
	if err != nil {
		return false, err
	}
	created := false
	err = s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		// 串行化并发的 seed，避免同时创建出两个店主。
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('liteshop.seed_owner', 0))"); err != nil {
			return err
		}
		count, err := q.CountAdmins(ctx)
		if err != nil || count > 0 {
			return err
		}
		if _, err := q.InsertAdmin(ctx, sqlcgen.InsertAdminParams{Username: username, Role: sqlcgen.AdminRoleOwner, PasswordHash: hash}); err != nil {
			return err
		}
		created = true
		return nil
	})
	return created, err
}

// ---- 过期数据清理 ----

const (
	purgeBatchSize     = 1000
	notifyLogRetention = 90 * 24 * time.Hour
	auditLogRetention  = 365 * 24 * time.Hour
	rateLimitRetention = 24 * time.Hour
)

// PurgeExpired 分批清理过期会话、验证码、结账回执、限流计数与陈旧日志，返回删除的总行数。
func (s *Service) PurgeExpired(ctx context.Context) (int64, error) {
	now := s.Now()
	q := s.queries
	steps := []func() (int64, error){
		func() (int64, error) { return q.PurgeAdminSessions(ctx, purgeBatchSize) },
		func() (int64, error) { return q.PurgeBuyerSessions(ctx, purgeBatchSize) },
		func() (int64, error) { return q.PurgeBuyerChallenges(ctx, purgeBatchSize) },
		func() (int64, error) { return q.PurgeCheckoutReceipts(ctx, purgeBatchSize) },
		func() (int64, error) {
			return q.PurgeRateLimits(ctx, sqlcgen.PurgeRateLimitsParams{Before: now.Add(-rateLimitRetention), BatchSize: purgeBatchSize})
		},
		func() (int64, error) {
			return q.PurgeNotifyLogs(ctx, sqlcgen.PurgeNotifyLogsParams{Before: now.Add(-notifyLogRetention), BatchSize: purgeBatchSize})
		},
		func() (int64, error) {
			return q.PurgeAuditLogs(ctx, sqlcgen.PurgeAuditLogsParams{Before: now.Add(-auditLogRetention), BatchSize: purgeBatchSize})
		},
	}
	var total int64
	for _, step := range steps {
		// 每类数据循环到删不满一批为止；设上限防止单次任务长时间占用连接。
		for range 50 {
			n, err := step()
			if err != nil {
				return total, err
			}
			total += n
			if n < purgeBatchSize {
				break
			}
		}
	}
	return total, nil
}

// ---- CSRF ----
//
// CSRF 令牌由会话令牌经带用途域的 HMAC 派生：不需要额外存储，会话失效它也随之失效。

// AdminCSRFToken 返回运营会话对应的 CSRF 令牌。
func (s *Service) AdminCSRFToken(sessionToken string) string {
	return s.Signer.CSRFToken(crypto.PurposeAdminCSRF, sessionToken)
}

// VerifyAdminCSRF 校验运营会话的 CSRF 令牌。
func (s *Service) VerifyAdminCSRF(sessionToken, token string) bool {
	return token != "" && s.Signer.VerifyCSRF(crypto.PurposeAdminCSRF, sessionToken, token)
}

// BuyerCSRFToken 返回买家会话对应的 CSRF 令牌。
func (s *Service) BuyerCSRFToken(sessionToken string) string {
	return s.Signer.CSRFToken(crypto.PurposeBuyerCSRF, sessionToken)
}

// VerifyBuyerCSRF 校验买家会话的 CSRF 令牌。
func (s *Service) VerifyBuyerCSRF(sessionToken, token string) bool {
	return token != "" && s.Signer.VerifyCSRF(crypto.PurposeBuyerCSRF, sessionToken, token)
}

var (
	ruleWebhookIP = ratelimit.Rule{Namespace: ratelimit.NamespaceWebhook, Name: "webhook-ip", Limit: 300, Window: time.Minute}
	rulePublicIP  = ratelimit.Rule{Namespace: ratelimit.NamespacePublic, Name: "public-read-ip", Limit: 600, Window: time.Minute}
)

// AllowWebhook 对支付回调按来源 IP 限流（独立命名空间，不受公开流量挤占）。
func (s *Service) AllowWebhook(ctx context.Context, clientIP string) error {
	return s.limit(ctx, ruleWebhookIP, clientIP)
}

// AllowPublicRead 对公开只读接口按来源 IP 做宽松限流，抑制目录与订单状态的批量抓取。
func (s *Service) AllowPublicRead(ctx context.Context, clientIP string) error {
	return s.limit(ctx, rulePublicIP, clientIP)
}

// PaymentDriver 返回当前收款驱动。
func (s *Service) PaymentDriver() payment.Channel { return s.Driver }
