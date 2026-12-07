package domain

import "fmt"

// OrderStatus 与数据库的 order_status 枚举一致。
type OrderStatus string

const (
	// OrderAwaitingPaymentInit：已锁库存，正在向网关建单。
	OrderAwaitingPaymentInit OrderStatus = "awaiting_payment_init"
	// OrderAwaitingPayment：网关已建单，等待买家付款（必有 expires_at）。
	OrderAwaitingPayment OrderStatus = "awaiting_payment"
	// OrderCancelling：已决定关单，等待网关确认交易关闭后才释放库存。
	OrderCancelling OrderStatus = "cancelling"
	// OrderNeedsReview：网关结果未知或拒绝撤销，库存保留，等运营核实。
	OrderNeedsReview OrderStatus = "needs_review"
	// OrderPaid：已确认收款，仍有订单行待交付。
	OrderPaid OrderStatus = "paid"
	// OrderCompleted：全部订单行已交付（终态）。
	OrderCompleted OrderStatus = "completed"
	// OrderClosed：未成交关闭，库存已释放（终态）。
	OrderClosed OrderStatus = "closed"
)

// orderTransitions 是订单状态机的全部合法迁移。
//
// 两条贯穿始终的原则：
//   - 库存只在进入 closed 时释放，而进入 closed 之前必须已确认网关那边收不到钱；
//   - 任何「不确定」都流向 needs_review，由人来裁决，而不是猜。
var orderTransitions = map[OrderStatus][]OrderStatus{
	OrderAwaitingPaymentInit: {OrderAwaitingPayment, OrderNeedsReview, OrderClosed, OrderPaid},
	OrderAwaitingPayment:     {OrderPaid, OrderCancelling},
	OrderCancelling:          {OrderClosed, OrderNeedsReview, OrderPaid},
	OrderNeedsReview:         {OrderPaid, OrderClosed},
	OrderPaid:                {OrderCompleted},
	OrderCompleted:           nil,
	OrderClosed:              nil,
}

// CanTransition 报告 from → to 是否是合法迁移。
func CanTransition(from, to OrderStatus) bool {
	for _, next := range orderTransitions[from] {
		if next == to {
			return true
		}
	}
	return false
}

// CheckTransition 在迁移非法时返回 CodeInvalidTransition 错误。
func CheckTransition(from, to OrderStatus) error {
	if CanTransition(from, to) {
		return nil
	}
	return Errorf(CodeInvalidTransition, "订单状态已变化，无法执行该操作（%s → %s）", from, to)
}

// Terminal 报告是否为终态。
func (s OrderStatus) Terminal() bool { return s == OrderCompleted || s == OrderClosed }

// Paid 报告订单是否已确认收款（买家可以查看交付内容、申请售后）。
func (s OrderStatus) Paid() bool { return s == OrderPaid || s == OrderCompleted }

// HoldsStock 报告该状态下订单是否仍占用库存。
func (s OrderStatus) HoldsStock() bool { return s != OrderClosed }

// Valid 报告是否是已知状态。
func (s OrderStatus) Valid() bool {
	_, ok := orderTransitions[s]
	return ok
}

// Code 是结构化错误码，API 层据此映射 HTTP 状态并原样返回给前端做分支处理。
type Code string

const (
	CodeInvalidInput       Code = "INVALID_INPUT"       // 请求内容不合法（可带字段级错误）
	CodeNotFound           Code = "NOT_FOUND"           // 资源不存在，或凭据不匹配（不区分二者）
	CodeUnauthenticated    Code = "UNAUTHENTICATED"     // 未登录或会话失效
	CodeForbidden          Code = "FORBIDDEN"           // 已登录但无权限
	CodeConflict           Code = "CONFLICT"            // 与当前状态冲突
	CodeVersionConflict    Code = "VERSION_CONFLICT"    // 乐观锁版本不符，需刷新后重试
	CodeInvalidTransition  Code = "INVALID_TRANSITION"  // 订单状态机不允许
	CodeRateLimited        Code = "RATE_LIMITED"        // 触发限流
	CodeOutOfStock         Code = "OUT_OF_STOCK"        // 库存不足
	CodePriceChanged       Code = "PRICE_CHANGED"       // 下单时价格已变动
	CodeFieldsChanged      Code = "FIELDS_CHANGED"      // 下单时规格所需资料已变动
	CodeProductUnavailable Code = "PRODUCT_UNAVAILABLE" // 商品不存在或已下架
	CodePaymentUnavailable Code = "PAYMENT_UNAVAILABLE" // 收款通道未配置或停用
	CodeCheckoutConflict   Code = "CHECKOUT_CONFLICT"   // 幂等键已用于另一笔订单
	CodeReceiptUnavailable Code = "RECEIPT_UNAVAILABLE" // 订单已创建但回执密码已过期
	CodeVerificationFailed Code = "VERIFICATION_FAILED" // 人机验证未通过
	CodeUnavailable        Code = "UNAVAILABLE"         // 依赖的外部服务暂不可用
)

// Error 是领域错误：带错误码、面向用户的说明，以及可选的字段级错误。
type Error struct {
	Code    Code
	Message string
	// Fields 把表单字段名映射到该字段的错误说明。
	Fields map[string]string
	// RetryAfterSeconds 仅用于 CodeRateLimited。
	RetryAfterSeconds int
	// Meta 携带供前端恢复流程的附加信息（如 RECEIPT_UNAVAILABLE 的订单号）。
	Meta map[string]string
}

func (e *Error) Error() string { return string(e.Code) + ": " + e.Message }

// Errorf 构造领域错误。
func Errorf(code Code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// FieldError 构造单字段的输入错误。
func FieldError(field, message string) *Error {
	return &Error{Code: CodeInvalidInput, Message: message, Fields: map[string]string{field: message}}
}

// WithMeta 返回附带一项元信息的副本。
func (e *Error) WithMeta(key, value string) *Error {
	out := *e
	out.Meta = make(map[string]string, len(e.Meta)+1)
	for k, v := range e.Meta {
		out.Meta[k] = v
	}
	out.Meta[key] = value
	return &out
}

// FulfillmentType 与数据库的 fulfillment_type 枚举一致。
type FulfillmentType string

const (
	FulfillAuto   FulfillmentType = "auto"   // 自动发卡密
	FulfillManual FulfillmentType = "manual" // 运营人工交付
)

// Role 与数据库的 admin_role 枚举一致。
type Role string

const (
	RoleOwner    Role = "owner"
	RoleOperator Role = "operator"
)

// Actor 是发起操作的运营账号。service 层只接收这个纯值对象，不接触 HTTP 请求。
type Actor struct {
	AdminID  int32
	Username string
	Role     Role
	// ClientIP 仅用于审计留痕。
	ClientIP string
}

// IsOwner 报告是否为店主。
func (a Actor) IsOwner() bool { return a.Role == RoleOwner }

// RequireOwner 在非店主时返回 CodeForbidden。
func (a Actor) RequireOwner() error {
	if a.IsOwner() {
		return nil
	}
	return Errorf(CodeForbidden, "该操作需要店主权限")
}
