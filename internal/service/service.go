// Package service 实现全部业务规则，并划定数据库事务边界。
//
// 约定：
//   - 这里不出现 HTTP 概念，调用方传入纯值对象（domain.Actor、客户端 IP）。
//   - 事务内只做数据库读写。调用支付网关、SMTP、Telegram 等外部服务一律在事务之外；
//     需要「业务成功则必达」的副作用通过 River 在同一事务里入队。
//   - 面向用户的失败返回 *domain.Error；其它错误视为内部故障，由上层记录日志。
package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/notify"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
)

// Mailer 发送邮件；生产实现是 *notify.Mailer。
type Mailer interface {
	Send(ctx context.Context, cfg notify.SMTPConfig, email notify.Email) error
}

// TelegramSender 发送 Telegram 消息；生产实现是 *notify.Telegram。
type TelegramSender interface {
	Send(ctx context.Context, token, chatID, text string) error
}

// HumanVerifier 校验人机验证令牌；生产实现是 *notify.Turnstile。
type HumanVerifier interface {
	Verify(ctx context.Context, secret, token, remoteIP string) (bool, error)
}

// Deps 是 Service 的依赖。
type Deps struct {
	Pool    *pgxpool.Pool
	Keyring *crypto.Keyring
	Signer  *crypto.Signer
	River   *river.Client[pgx.Tx]
	Limiter *ratelimit.Limiter
	// Driver 是当前收款驱动（PAYMENT_DRIVER）。
	Driver payment.Channel
	// Adapters 按渠道提供网关适配器；历史订单可能属于另一个渠道。
	Adapters map[payment.Channel]payment.Adapter
	// SiteURL 是对外站点根地址，用于拼接回调与回跳地址。
	SiteURL   string
	Mailer    Mailer
	Telegram  TelegramSender
	Turnstile HumanVerifier
	Logger    *slog.Logger
	// Now 可在测试中替换；默认 time.Now。
	Now func() time.Time
}

// Service 是全部领域服务的入口。
type Service struct {
	Deps
	queries *sqlcgen.Queries
}

// New 创建 Service。
func New(deps Deps) (*Service, error) {
	switch {
	case deps.Pool == nil, deps.Keyring == nil, deps.Signer == nil, deps.River == nil, deps.Limiter == nil:
		return nil, errors.New("service: 缺少必要依赖")
	case deps.Adapters[deps.Driver] == nil:
		return nil, fmt.Errorf("service: 收款驱动 %q 没有对应的适配器", deps.Driver)
	}
	deps.SiteURL = strings.TrimRight(deps.SiteURL, "/")
	if deps.SiteURL == "" {
		return nil, errors.New("service: 缺少 SiteURL")
	}
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{Deps: deps, queries: sqlcgen.New(deps.Pool)}, nil
}

// inTx 在一个事务里执行 fn；fn 返回错误或发生 panic 时回滚。
func (s *Service) inTx(ctx context.Context, fn func(tx pgx.Tx, q *sqlcgen.Queries) error) error {
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		return fn(tx, s.queries.WithTx(tx))
	})
}

// enqueue 在事务内入队后台任务。
func (s *Service) enqueue(ctx context.Context, tx pgx.Tx, args river.JobArgs) error {
	if _, err := s.River.InsertTx(ctx, tx, args, nil); err != nil {
		return fmt.Errorf("入队 %s: %w", args.Kind(), err)
	}
	return nil
}

// audit 在事务内写一条运营审计记录。
func (s *Service) audit(ctx context.Context, q *sqlcgen.Queries, actor domain.Actor, action, detail string) error {
	var adminID *int32
	if actor.AdminID != 0 {
		adminID = &actor.AdminID
	}
	return q.InsertAuditLog(ctx, sqlcgen.InsertAuditLogParams{
		ActorAdminID: adminID,
		ActorName:    actor.Username,
		Action:       action,
		Detail:       strPtr(clip(detail, 500)),
		Ip:           strPtr(clip(actor.ClientIP, 64)),
	})
}

// ---- 小工具 ----

func strPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func deref[T any](p *T) T {
	var zero T
	if p == nil {
		return zero
	}
	return *p
}

// storable 报告文本能否存入 PostgreSQL：合法 UTF-8 且不含零字节。
func storable(s string) bool {
	return utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

// clip 把第三方或内部诊断文本整理成可入库的形式，并按字符边界截断到 limit 字节以内。
func clip(s string, limit int) string {
	s = strings.ToValidUTF8(strings.ReplaceAll(s, "\x00", ""), "�")
	if len(s) <= limit {
		return s
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// runeLen 返回字符数（面向用户的长度限制按字符计）。
func runeLen(s string) int { return utf8.RuneCountInString(s) }

// normalizeEmail 规范化并校验邮箱；非法时返回空串。
func normalizeEmail(raw string) string {
	email := strings.ToLower(strings.TrimSpace(raw))
	if len(email) > 200 || !storable(email) || !notify.ValidRecipient(email) {
		return ""
	}
	return email
}

// likePattern 把用户输入的关键词转成 ILIKE 模式，转义其中的通配符。
func likePattern(keyword string) *string {
	keyword = strings.TrimSpace(keyword)
	if keyword == "" || !storable(keyword) {
		return nil
	}
	escaped := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(clip(keyword, 100))
	pattern := "%" + escaped + "%"
	return &pattern
}

// isUniqueViolation 报告 err 是否是指定约束上的唯一性冲突。
func isUniqueViolation(err error, constraint string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && (constraint == "" || pgErr.ConstraintName == constraint)
}

// isNoRows 报告 err 是否表示查询没有结果。
func isNoRows(err error) bool { return errors.Is(err, pgx.ErrNoRows) }

// Page 是分页参数（页码从 1 开始）。
type Page struct {
	Number int
	Size   int
}

func (p Page) normalize(defaultSize, maxSize int) (limit, offset int32) {
	size := p.Size
	if size <= 0 {
		size = defaultSize
	}
	size = min(size, maxSize)
	number := max(p.Number, 1)
	// 限制可翻到的最深位置，避免超大 OFFSET 拖慢数据库。
	number = min(number, 10_000)
	return int32(size), int32((number - 1) * size)
}

var (
	errNotFound        = domain.Errorf(domain.CodeNotFound, "记录不存在")
	errVersionConflict = domain.Errorf(domain.CodeVersionConflict, "内容已被其他人修改，请刷新后核对再保存")
)
