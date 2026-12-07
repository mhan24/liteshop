package payment

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"liteshop/internal/domain"
	"liteshop/internal/netguard"
)

// LitePay 收银台适配器（BEpusdt 兼容 JSON 接口）。
//
// 契约要点（与网关源码 internal/server/bepusdt.go 对齐）：
//   - 建单 POST {api_base}/api/v1/order/create-order，MD5 签名。
//     字段：order_id / notify_url / redirect_url / amount（JSON number）/ name /
//     fiat（只接受 USD）/ timeout（120–86400 秒）/ reselect / currencies（可选）。
//   - 业务失败也可能是 HTTP 200，通过 status_code 区分明确拒绝与结果待核实。
//   - 响应 data：trade_id / payment_url / expiration_time（剩余秒数）/ amount（法币）。
//   - 撤单 POST {api_base}/api/v1/order/cancel-transaction {trade_id, order_id, signature}。
//   - 回调只会有 status=2（成功）；商户应答 HTTP 2xx + 正文 success。
type LitePay struct {
	client *http.Client
	now    func() time.Time
}

const (
	litepayCreatePath = "/api/v1/order/create-order"
	litepayCancelPath = "/api/v1/order/cancel-transaction"
	litepayTimeout    = 15 * time.Second
	// MaxBodyBytes 是外部报文（网关响应与回调）的大小上限。
	MaxBodyBytes = 64 << 10
)

// NewLitePay 创建适配器。网关由运营者配置、常与商城部署在同一内网，
// 因此允许内网地址，但云元数据等地址仍被拒绝。
func NewLitePay() *LitePay {
	return &LitePay{client: netguard.NewClient(netguard.AllowPrivate, litepayTimeout), now: time.Now}
}

func (*LitePay) Channel() Channel { return ChannelLitePay }

func (*LitePay) VerifyNotify(token string, body []byte) (Notify, error) {
	return verifyNotify(token, body)
}

// 建单前的请求校验错误：网关确定没有建单，可以释放库存。
// LitePay 也会用业务 400 报告「已建单后通道故障」，那类消息不在此列。
var litepayInvalidRequest = map[string]bool{
	"signature verification failed":        true,
	"request body too large":               true,
	"request error":                        true,
	"request field exceeds maximum length": true,
	"amount must be a JSON number":         true,
	"amount must be a positive exact decimal with at most six significant fractional digits": true,
	"amount outside the upstream mall interoperable range [0.0001, 1000000)":                 true,
	"order_id, notify_url, redirect_url and amount are required":                             true,
	"redirect_url must be an absolute http(s) URL":                                           true,
	"notify_url 必须是有效的商户回调地址":                                                                true,
	"生产回调必须使用 HTTPS 标准端口":                                                                    true,
	"商户回调主机未列入 server.notify_hosts":                                                          true,
	"timeout must be 0 or between 120 and 86400 seconds":                                     true,
}

var litepayInvalidRequestPrefixes = []string{"request error: ", "request json error: ", "unsupported fiat: "}

func isInvalidRequestMessage(message string) bool {
	if litepayInvalidRequest[message] {
		return true
	}
	for _, p := range litepayInvalidRequestPrefixes {
		if strings.HasPrefix(message, p) {
			return true
		}
	}
	return false
}

func (l *LitePay) Create(ctx context.Context, gw Gateway, in CreateInput) CreateOutcome {
	unknown := func(format string, args ...any) CreateOutcome {
		return CreateOutcome{Kind: CreateUnknown, Message: fmt.Sprintf(format, args...)}
	}
	rejected := func(message string) CreateOutcome { return CreateOutcome{Kind: CreateRejected, Message: message} }

	if gw.APIBase == "" || strings.TrimSpace(gw.Token) == "" {
		return rejected("LitePay 网关地址或接口令牌未配置")
	}
	if !in.Amount.Settleable() {
		return rejected("订单金额超出 LitePay 受理范围（0.01–999999.99 USD）")
	}
	if !ValidReference(in.OrderNo) {
		return rejected("商户订单号无效")
	}

	// 网关限制 name 不超过 255 字节；明细留在商城，超长时退回订单号。
	name := in.Subject
	if len(name) > 255 || name == "" {
		name = in.OrderNo
	}
	params := map[string]any{
		"order_id":     in.OrderNo,
		"notify_url":   in.NotifyURL,
		"redirect_url": in.RedirectURL,
		"amount":       json.Number(in.Amount.Decimal()),
		"fiat":         domain.Currency,
		"name":         name,
		"timeout":      json.Number(fmt.Sprint(int(NormalizeTimeout(gw.Timeout).Seconds()))),
		"reselect":     gw.Reselect,
	}
	if gw.Currencies != "" {
		params["currencies"] = gw.Currencies
	}

	status, body, err := l.post(ctx, gw, litepayCreatePath, params)
	if err != nil {
		return unknown("创建订单请求失败：%v", err)
	}
	if status < 200 || status > 299 {
		return unknown("创建订单失败（HTTP %d）", status)
	}

	var resp struct {
		StatusCode *int   `json:"status_code"`
		Message    string `json:"message"`
		Data       *struct {
			TradeID        string       `json:"trade_id"`
			OrderID        string       `json:"order_id"`
			Status         *int         `json:"status"`
			PaymentURL     string       `json:"payment_url"`
			ExpirationTime *json.Number `json:"expiration_time"`
			Amount         any          `json:"amount"`
		} `json:"data"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(&resp); err != nil {
		return unknown("创建订单响应无法解析（网关可能已建单）")
	}
	if resp.StatusCode == nil {
		return unknown("网关未确认建单结果")
	}
	if code := *resp.StatusCode; code >= 400 {
		message := strings.TrimSpace(resp.Message)
		if code == 400 && isInvalidRequestMessage(message) {
			return rejected(message)
		}
		return unknown("网关未确认建单结果（业务 %d）", code)
	}
	if *resp.StatusCode != 200 || resp.Data == nil {
		return unknown("网关未确认建单结果")
	}
	data := resp.Data

	amountText, ok := decimalField(data.Amount)
	if !ok || data.OrderID != in.OrderNo {
		return unknown("网关返回的商户订单号或金额不符，订单保留待核实")
	}
	if cents, err := domain.ParseCents(amountText); err != nil || cents != in.Amount {
		return unknown("网关返回的商户订单号或金额不符，订单保留待核实")
	}
	if !ValidReference(data.TradeID) {
		return unknown("网关交易号无效，订单保留待核实")
	}
	if data.Status == nil {
		return unknown("网关未返回交易状态，订单保留待核实")
	}
	switch *data.Status {
	case 3:
		return CreateOutcome{Kind: CreateClosed, ProviderRef: data.TradeID, Message: "网关订单已过期"}
	case 4:
		return CreateOutcome{Kind: CreateClosed, ProviderRef: data.TradeID, Message: "网关订单已取消"}
	case 1:
	default:
		return unknown("网关交易已结束付款，订单保留待核实")
	}

	paymentURL, ok := CashierURL(data.PaymentURL, data.TradeID, gw.APIBase)
	if !ok {
		return unknown("收银台地址与网关交易不符，订单保留待核实")
	}
	// expiration_time 是「剩余秒数」而不是时间戳。
	var seconds int64
	if data.ExpirationTime != nil {
		seconds, err = data.ExpirationTime.Int64()
	}
	if data.ExpirationTime == nil || err != nil || seconds <= 0 || seconds > int64(MaxTimeout/time.Second) {
		return unknown("网关交易已到期或有效期异常，订单保留待核实")
	}

	raw, _ := json.Marshal(data)
	return CreateOutcome{
		Kind:        Created,
		ProviderRef: data.TradeID,
		PaymentURL:  paymentURL,
		ExpiresAt:   l.now().Add(time.Duration(seconds) * time.Second),
		Raw:         raw,
	}
}

// CashierURL 校验网关返回的收银台地址。收银台对外域名可以与内部 API 地址不同，
// 但路径必须正好指向这笔交易；只有 API 本身走 http 时才接受 http 收银台。
func CashierURL(raw, tradeID, apiBase string) (string, bool) {
	if !ValidReference(tradeID) {
		return "", false
	}
	u, err := netguard.NormalizeHTTPURL(raw, netguard.AllowPrivate)
	if err != nil {
		return "", false
	}
	if u.EscapedPath() != "/pay/"+url.PathEscape(tradeID) || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", false
	}
	if u.Scheme == "http" && !strings.HasPrefix(strings.ToLower(apiBase), "http://") {
		return "", false
	}
	return u.String(), true
}

// 网关用这两条业务错误表示交易已支付或到账证据存疑：不能关闭，必须人工核实。
var litepayCancelNeedsReview = map[string]bool{
	"已支付订单不能关闭":           true,
	"已支付订单缺少唯一到账证据，需人工核对": true,
}

func (l *LitePay) Cancel(ctx context.Context, gw Gateway, providerRef, orderNo string) CancelResult {
	failed := func(format string, args ...any) CancelResult {
		return CancelResult{Kind: CancelFailed, Message: fmt.Sprintf(format, args...)}
	}
	if gw.APIBase == "" || strings.TrimSpace(gw.Token) == "" {
		return failed("网关未配置，无法撤销")
	}
	if providerRef == "" && orderNo == "" {
		return failed("缺少关单交易号")
	}
	params := map[string]any{}
	if orderNo != "" {
		params["order_id"] = orderNo
	}
	if providerRef != "" {
		params["trade_id"] = providerRef
	}

	status, body, err := l.post(ctx, gw, litepayCancelPath, params)
	if err != nil {
		return failed("撤销请求失败：%v", err)
	}
	if status < 200 || status > 299 {
		return failed("网关未受理撤销（HTTP %d）", status)
	}
	var resp struct {
		StatusCode int    `json:"status_code"`
		Message    string `json:"message"`
		Data       struct {
			OrderID string `json:"order_id"`
			TradeID string `json:"trade_id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return failed("撤销响应无法解析")
	}
	if resp.StatusCode == 200 && resp.Message == "success" {
		if !ValidReference(resp.Data.TradeID) || !ValidReference(resp.Data.OrderID) ||
			(providerRef != "" && resp.Data.TradeID != providerRef) || (orderNo != "" && resp.Data.OrderID != orderNo) {
			return failed("网关撤销回执与本单不符")
		}
		return CancelResult{Kind: Cancelled, ProviderRef: resp.Data.TradeID, Message: "网关已受理撤销"}
	}
	if resp.StatusCode == 400 && litepayCancelNeedsReview[resp.Message] {
		return CancelResult{Kind: CancelNeedsReview, Message: resp.Message}
	}
	return failed("网关未受理撤销：%s", truncate(resp.Message, 200))
}

// post 发送签名后的 JSON 请求，返回状态码与限长读取的响应体。
func (l *LitePay) post(ctx context.Context, gw Gateway, path string, params map[string]any) (int, []byte, error) {
	payload, err := signedBody(params, gw.Token)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, gw.APIBase+path, bytes.NewReader(payload))
	if err != nil {
		return 0, nil, errors.New("网关地址无效")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := l.client.Do(req)
	if err != nil {
		return 0, nil, sanitizeTransportError(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxBodyBytes+1))
	if err != nil {
		return 0, nil, errors.New("读取网关响应失败")
	}
	if len(body) > MaxBodyBytes {
		return 0, nil, errors.New("网关响应超过 64 KiB")
	}
	return resp.StatusCode, body, nil
}

// sanitizeTransportError 去掉错误里的完整 URL，只保留对排障有用的原因，
// 这些文本会写入订单的待核实原因并展示给运营。
func sanitizeTransportError(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		if urlErr.Timeout() {
			return errors.New("请求超时")
		}
		err = urlErr.Err
	}
	if errors.Is(err, netguard.ErrBlockedAddress) {
		return errors.New("网关地址不允许访问")
	}
	return errors.New(truncate(err.Error(), 200))
}

func truncate(s string, limit int) string {
	s = strings.ToValidUTF8(strings.ReplaceAll(s, "\x00", ""), "�")
	if len(s) <= limit {
		return s
	}
	cut := limit
	for cut > 0 && !utf8RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

func utf8RuneStart(b byte) bool { return b&0xC0 != 0x80 }
