// Package ratelimit 基于 PostgreSQL UNLOGGED 表实现跨进程的固定窗口限流。
//
// 计数放在数据库里，serve 与独立 worker 多实例共享同一份配额，
// 不需要 Redis，也不会因为进程重启而清零。
package ratelimit

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"liteshop/internal/db/sqlcgen"
)

// Namespace 把不同来源的流量隔离到各自的配额里。
// 公开接口被扫描打满时，登录、支付回调与后台各走各的计数，互不挤占。
type Namespace string

const (
	NamespacePublic  Namespace = "public"  // 商城公开读写接口
	NamespaceLogin   Namespace = "login"   // 运营与买家登录、验证码
	NamespaceWebhook Namespace = "webhook" // 支付网关回调
	NamespaceAdmin   Namespace = "admin"   // 已登录的后台操作
)

// Rule 是一条限流规则：在 Window 内同一个 key 至多 Limit 次。
// Name 用于区分同一命名空间下的不同规则（如按 IP 与按账号分别计数）。
type Rule struct {
	Namespace Namespace
	Name      string
	Limit     int
	Window    time.Duration
}

// Decision 是一次限流判定。
type Decision struct {
	Allowed bool
	// RetryAfter 是被拒绝时距离当前窗口结束的时间。
	RetryAfter time.Duration
	// Remaining 是本窗口内剩余的可用次数。
	Remaining int
}

// Limiter 是限流器。
type Limiter struct {
	queries *sqlcgen.Queries
	now     func() time.Time
}

// New 创建限流器。
func New(pool *pgxpool.Pool) *Limiter {
	return &Limiter{queries: sqlcgen.New(pool), now: time.Now}
}

// Allow 为 key 记一次访问并返回是否放行。
//
// 数据库故障时返回错误，由调用方按场景决定策略：
// 支付回调必须放行（宁可多处理也不能丢单），登录等安全敏感入口应当拒绝。
func (l *Limiter) Allow(ctx context.Context, rule Rule, key string) (Decision, error) {
	seconds := int32(max(rule.Window/time.Second, 1))
	row, err := l.queries.HitRateLimit(ctx, sqlcgen.HitRateLimitParams{
		Namespace:     string(rule.Namespace),
		BucketKey:     bucketKey(rule, key),
		WindowSeconds: seconds,
	})
	if err != nil {
		return Decision{}, err
	}
	hits := int(row.Hits)
	if hits <= rule.Limit {
		return Decision{Allowed: true, Remaining: rule.Limit - hits}, nil
	}
	retry := row.WindowStart.Add(time.Duration(seconds) * time.Second).Sub(l.now())
	return Decision{RetryAfter: max(retry, time.Second)}, nil
}

// Reset 清除 key 的计数（如登录成功后清除该账号的失败计数）。
func (l *Limiter) Reset(ctx context.Context, rule Rule, key string) error {
	return l.queries.ResetRateLimit(ctx, sqlcgen.ResetRateLimitParams{
		Namespace: string(rule.Namespace),
		BucketKey: bucketKey(rule, key),
	})
}

// bucketKey 对原始 key（IP、邮箱）取摘要：长度固定，且限流表里不留下可读的个人信息。
func bucketKey(rule Rule, key string) string {
	sum := sha256.Sum256([]byte(rule.Name + "\x00" + key))
	return rule.Name + ":" + hex.EncodeToString(sum[:16])
}
