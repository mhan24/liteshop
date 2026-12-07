package payment

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"time"

	"liteshop/internal/domain"
)

// MockToken 是模拟网关的固定令牌。
const MockToken = "mock-token"

// Mock 是进程内模拟网关，仅在 PAYMENT_DRIVER=mock 时启用（开发与自动化测试）。
// 收银台是商城自己的 /pay/mock 页面，回调报文与 LitePay 协议完全一致，
// 因此「下单 → 回调 → 原子发卡」走的是同一条代码路径。
type Mock struct {
	now func() time.Time
}

// NewMock 创建模拟网关。
func NewMock() *Mock { return &Mock{now: time.Now} }

func (*Mock) Channel() Channel { return ChannelMock }

// MockGateway 返回模拟网关的固定连接参数。
func MockGateway() Gateway {
	return Gateway{Channel: ChannelMock, Token: MockToken, Timeout: 30 * time.Minute}
}

func (m *Mock) Create(_ context.Context, gw Gateway, in CreateInput) CreateOutcome {
	if !in.Amount.Settleable() || !ValidReference(in.OrderNo) {
		return CreateOutcome{Kind: CreateRejected, Message: "订单号或金额无效"}
	}
	suffix := make([]byte, 8)
	if _, err := rand.Read(suffix); err != nil {
		return CreateOutcome{Kind: CreateRejected, Message: "无法生成模拟交易号"}
	}
	ref := "mock_" + hex.EncodeToString(suffix)
	return CreateOutcome{
		Kind:        Created,
		ProviderRef: ref,
		PaymentURL:  "/pay/mock?order_no=" + url.QueryEscape(in.OrderNo) + "&ref=" + url.QueryEscape(ref),
		ExpiresAt:   m.now().Add(NormalizeTimeout(gw.Timeout)),
		Raw:         json.RawMessage(`{"mock":true}`),
	}
}

func (*Mock) VerifyNotify(token string, body []byte) (Notify, error) {
	return verifyNotify(token, body)
}

func (*Mock) Cancel(_ context.Context, _ Gateway, providerRef, _ string) CancelResult {
	return CancelResult{Kind: Cancelled, ProviderRef: providerRef, Message: "模拟交易已关闭"}
}

// BuildNotifyBody 构造一份签名正确的回调报文。模拟收银台与测试用它驱动支付成功流程。
func BuildNotifyBody(token, orderNo, providerRef string, amount domain.Cents, status int) []byte {
	params := map[string]any{
		"trade_id":      providerRef,
		"order_id":      orderNo,
		"amount":        json.Number(amount.Decimal()),
		"actual_amount": amount.Decimal(),
		"token":         "USDT",
		"status":        json.Number(itoa(status)),
	}
	body, err := signedBody(params, token)
	if err != nil {
		panic(err) // 参数全是可序列化的基本类型
	}
	return body
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}
