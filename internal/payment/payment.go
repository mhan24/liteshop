// Package payment 定义支付网关适配器接口，并提供 LitePay 与 Mock 两种实现。
//
// 适配器只负责与网关对话和验签；订单状态如何推进由 internal/service 决定。
package payment

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"liteshop/internal/domain"
)

// Channel 与数据库的 payment_channel 枚举一致。
type Channel string

const (
	ChannelLitePay Channel = "litepay"
	ChannelMock    Channel = "mock"
)

// Gateway 是一次调用所用的网关连接参数。
type Gateway struct {
	Channel Channel
	// APIBase 是网关根地址（仅 origin）。Mock 为空。
	APIBase string
	// Token 是接口令牌，同时用于请求签名与回调验签。
	Token string
	// Currencies 限制收银台可选币种（如 "USDT,USDC"）；空表示网关默认。
	Currencies string
	// Timeout 是订单支付有效期。
	Timeout time.Duration
	// Reselect 允许买家在收银台重选平台与币种。
	Reselect bool
}

// CreateInput 是建单请求。
type CreateInput struct {
	OrderNo     string
	Amount      domain.Cents
	Subject     string
	NotifyURL   string
	RedirectURL string
}

// CreateKind 是建单结果分类，决定上层能否安全释放库存。
type CreateKind int

const (
	// CreateUnknown：结果未知（超时、5xx、响应损坏或与本单不符）。
	// 网关可能已经建单，必须保留库存并转人工核实。零值即未知，偏向安全。
	CreateUnknown CreateKind = iota
	// Created：网关明确返回了可付款的交易。
	Created
	// CreateClosed：网关明确表示该交易已过期或取消，可保留交易号并释放库存。
	CreateClosed
	// CreateRejected：网关在建单前明确拒绝了请求，可安全关单并释放库存。
	CreateRejected
)

// CreateOutcome 是建单结果。
type CreateOutcome struct {
	Kind        CreateKind
	ProviderRef string
	PaymentURL  string
	ExpiresAt   time.Time
	Raw         json.RawMessage
	Message     string
}

// Notify 是通过验签的支付回调。
type Notify struct {
	ProviderRef string
	OrderNo     string
	// Amount 是网关回报的法币金额；HasAmount 为 false 表示报文未携带。
	Amount    domain.Cents
	HasAmount bool
	// ActualAmount 是加密货币实付数量的原文，仅用于留痕。
	ActualAmount string
	Status       int
}

// StatusPaid 是网关回调中表示支付成功的状态值。
const StatusPaid = 2

// Paid 报告回调是否表示支付成功。
func (n Notify) Paid() bool { return n.Status == StatusPaid }

// ErrInvalidNotify 表示回调未通过验签或报文不合法；具体原因见包装的错误信息。
var ErrInvalidNotify = errors.New("支付回调无效")

// CancelKind 是撤单结果分类。
type CancelKind int

const (
	// CancelFailed：网关未确认关闭（网络故障、未受理），可稍后重试。零值偏向安全。
	CancelFailed CancelKind = iota
	// Cancelled：网关确认交易已关闭，可以释放库存。
	Cancelled
	// CancelNeedsReview：网关表示交易已支付或状态存疑，不能关闭，须人工核实。
	CancelNeedsReview
)

// CancelResult 是撤单结果。
type CancelResult struct {
	Kind        CancelKind
	ProviderRef string
	Message     string
}

// Adapter 是支付网关适配器。实现不得访问数据库。
type Adapter interface {
	Channel() Channel
	// Create 在网关建单。任何无法确认的情况都必须返回 CreateUnknown。
	Create(ctx context.Context, gw Gateway, in CreateInput) CreateOutcome
	// VerifyNotify 用建单时的令牌验证回调原始报文。
	VerifyNotify(token string, body []byte) (Notify, error)
	// Cancel 请求网关关闭交易；providerRef 未知时按商户订单号撤销。
	Cancel(ctx context.Context, gw Gateway, providerRef, orderNo string) CancelResult
}

// 网关支付有效期的受理范围。
const (
	MinTimeout     = 120 * time.Second
	MaxTimeout     = 24 * time.Hour
	DefaultTimeout = 10 * time.Minute
)

// NormalizeTimeout 把配置的有效期收敛到网关受理范围内。
func NormalizeTimeout(d time.Duration) time.Duration {
	if d <= 0 {
		return DefaultTimeout
	}
	return min(max(d.Truncate(time.Second), MinTimeout), MaxTimeout)
}

// ValidReference 报告 s 能否作为订单号或交易号：
// 非空、不超过 128 字节、首尾无空白、可存入 PostgreSQL 文本列。
func ValidReference(s string) bool {
	return s != "" && len(s) <= 128 && s == strings.TrimSpace(s) && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}
