package service

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
)

// ---- 视图 ----

// CaseEventView 是售后工单的一条处理记录。
type CaseEventView struct {
	Action    string
	ActorName string // 仅后台视图有值
	Message   string
	// Content 是补发内容（仅 supplement 事件）。
	Content   string
	CreatedAt time.Time
}

// CaseView 是一张售后工单。
type CaseView struct {
	ID         int64
	ItemID     int64
	Reason     string
	Status     string
	Resolution string
	Version    int32
	CreatedAt  time.Time
	ClosedAt   *time.Time
	Events     []CaseEventView
}

// OrderItemView 是订单行。
type OrderItemView struct {
	ID          int64
	ProductName string
	SkuName     string
	SkuCode     string
	Fulfillment domain.FulfillmentType
	InputValues map[string]string
	UnitPrice   domain.Cents
	Quantity    int
	LineTotal   domain.Cents
	Delivered   bool
	DeliveredAt *time.Time
	// Content 是交付内容明文；只对通过了查单校验的买家与后台可见。
	Content string
}

// RefundView 是一笔已登记的退款。
type RefundView struct {
	ID          int64
	ItemID      *int64
	PaymentID   *int64
	CaseID      *int64
	Amount      domain.Cents
	ExternalRef string // 仅后台视图有值
	Reason      string
	RecordedBy  string // 仅后台视图有值
	CreatedAt   time.Time
}

// OrderView 是订单详情（买家与后台共用的部分）。
type OrderView struct {
	OrderNo     string
	Email       string
	Status      domain.OrderStatus
	Total       domain.Cents
	CreatedAt   time.Time
	ExpiresAt   *time.Time
	PaidAt      *time.Time
	CompletedAt *time.Time
	ClosedAt    *time.Time
	CloseReason string
	// PaymentURL 仅在待支付时有值。
	PaymentURL string
	// Claimed 表示订单已归属某个会员账号。
	Claimed bool
	Items   []OrderItemView
	Cases   []CaseView
	Refunds []RefundView
}

// buildOrderView 组装订单详情。admin 为 true 时带上操作人等后台字段。
func (s *Service) buildOrderView(ctx context.Context, q *sqlcgen.Queries, order sqlcgen.Order, admin bool) (OrderView, error) {
	view := OrderView{
		OrderNo: order.OrderNo, Email: order.Email, Status: domain.OrderStatus(order.Status),
		Total: domain.Cents(order.TotalCents), CreatedAt: order.CreatedAt, ExpiresAt: order.ExpiresAt,
		PaidAt: order.PaidAt, CompletedAt: order.CompletedAt, ClosedAt: order.ClosedAt,
		CloseReason: deref(order.CloseReason), Claimed: order.BuyerID != nil,
		Items: []OrderItemView{}, Cases: []CaseView{}, Refunds: []RefundView{},
	}
	if order.Status == sqlcgen.OrderStatusAwaitingPayment {
		if pay, err := q.GetCurrentPayment(ctx, order.ID); err == nil {
			view.PaymentURL = deref(pay.PaymentUrl)
		} else if !isNoRows(err) {
			return OrderView{}, err
		}
	}

	items, err := q.ListOrderItems(ctx, order.ID)
	if err != nil {
		return OrderView{}, err
	}
	for _, r := range items {
		item := OrderItemView{
			ID: r.ID, ProductName: r.ProductName, SkuName: r.SkuName, SkuCode: r.SkuCode,
			Fulfillment: domain.FulfillmentType(r.FulfillmentType), InputValues: map[string]string{},
			UnitPrice: domain.Cents(r.UnitPriceCents), Quantity: int(r.Quantity), LineTotal: domain.Cents(r.LineTotalCents),
			Delivered: r.DeliveryID != nil, DeliveredAt: r.DeliveredAt,
		}
		_ = json.Unmarshal(r.InputValues, &item.InputValues)
		if r.DeliveryContentEnc != nil {
			if item.Content, err = s.Keyring.Decrypt(crypto.FieldDeliveryContent, *r.DeliveryContentEnc); err != nil {
				return OrderView{}, fmt.Errorf("解密订单 %s 的交付内容: %w", order.OrderNo, err)
			}
		}
		view.Items = append(view.Items, item)
	}

	cases, err := q.ListCasesForOrder(ctx, order.ID)
	if err != nil {
		return OrderView{}, err
	}
	if view.Cases, err = s.buildCases(ctx, q, cases, admin); err != nil {
		return OrderView{}, err
	}

	refunds, err := q.ListOrderRefunds(ctx, order.ID)
	if err != nil {
		return OrderView{}, err
	}
	for _, r := range refunds {
		view.Refunds = append(view.Refunds, toRefundView(r, admin))
	}
	return view, nil
}

func toRefundView(r sqlcgen.Refund, admin bool) RefundView {
	v := RefundView{
		ID: r.ID, ItemID: r.OrderItemID, PaymentID: r.PaymentID, CaseID: r.SupportCaseID,
		Amount: domain.Cents(r.AmountCents), Reason: r.Reason, CreatedAt: r.CreatedAt,
	}
	if admin {
		v.ExternalRef, v.RecordedBy = r.ExternalRef, r.RecordedByName
	}
	return v
}

func (s *Service) buildCases(ctx context.Context, q *sqlcgen.Queries, cases []sqlcgen.SupportCase, admin bool) ([]CaseView, error) {
	out := make([]CaseView, 0, len(cases))
	if len(cases) == 0 {
		return out, nil
	}
	ids := make([]int64, len(cases))
	index := make(map[int64]int, len(cases))
	for i, c := range cases {
		ids[i] = c.ID
		index[c.ID] = i
		out = append(out, CaseView{
			ID: c.ID, ItemID: c.OrderItemID, Reason: c.Reason, Status: string(c.Status), Resolution: deref(c.Resolution),
			Version: c.Version, CreatedAt: c.CreatedAt, ClosedAt: c.ClosedAt, Events: []CaseEventView{},
		})
	}
	events, err := q.ListEventsForCases(ctx, ids)
	if err != nil {
		return nil, err
	}
	for _, e := range events {
		ev := CaseEventView{Action: string(e.Action), Message: e.Message, CreatedAt: e.CreatedAt}
		if admin {
			ev.ActorName = e.ActorName
		}
		if e.ContentEnc != nil {
			if ev.Content, err = s.Keyring.Decrypt(crypto.FieldSupplementContent, *e.ContentEnc); err != nil {
				return nil, fmt.Errorf("解密工单 %d 的补发内容: %w", e.CaseID, err)
			}
		}
		i := index[e.CaseID]
		out[i].Events = append(out[i].Events, ev)
	}
	return out, nil
}

// ---- 买家访问 ----

// OrderAccess 是买家访问一张订单所出示的凭据：会员身份，或游客的邮箱 + 查单密码。
type OrderAccess struct {
	OrderNo  string
	BuyerID  int32
	Email    string
	Password string
	ClientIP string
}

var (
	ruleGuestQueryIP    = ratelimit.Rule{Namespace: ratelimit.NamespacePublic, Name: "guest-query-ip", Limit: 20, Window: 10 * time.Minute}
	ruleGuestQueryOrder = ratelimit.Rule{Namespace: ratelimit.NamespacePublic, Name: "guest-query-order", Limit: 10, Window: 10 * time.Minute}
	ruleBuyerActionIP   = ratelimit.Rule{Namespace: ratelimit.NamespacePublic, Name: "buyer-action-ip", Limit: 30, Window: 10 * time.Minute}

	dummyHashOnce sync.Once
	dummyHash     string
)

// burnPasswordCheck 在账号或订单不存在时做一次等价的哈希校验，
// 让「不存在」与「密码错误」的响应时间无法区分。
func burnPasswordCheck(password string) {
	dummyHashOnce.Do(func() { dummyHash, _ = crypto.HashSecret("liteshop-dummy-secret") })
	crypto.VerifyPassword(dummyHash, password)
}

// authorizeOrder 校验买家对订单的访问权，返回订单。
// 订单不存在、邮箱不符、密码错误一律返回同一个 NOT_FOUND，不泄露订单是否存在。
func (s *Service) authorizeOrder(ctx context.Context, access OrderAccess) (sqlcgen.Order, error) {
	orderNo := strings.ToUpper(strings.TrimSpace(access.OrderNo))
	if !payment.ValidReference(orderNo) {
		return sqlcgen.Order{}, errNotFound
	}
	if access.BuyerID != 0 {
		if owned, err := s.queries.GetOwnedOrder(ctx, sqlcgen.GetOwnedOrderParams{OrderNo: orderNo, BuyerID: &access.BuyerID}); err == nil {
			return s.queries.GetOrder(ctx, owned.ID)
		} else if !isNoRows(err) {
			return sqlcgen.Order{}, err
		}
		if access.Password == "" {
			return sqlcgen.Order{}, errNotFound
		}
	}

	email := normalizeEmail(access.Email)
	password := strings.ToUpper(strings.TrimSpace(access.Password))
	if email == "" || password == "" || len(password) > 64 {
		return sqlcgen.Order{}, errNotFound
	}
	if err := s.limit(ctx, ruleGuestQueryIP, access.ClientIP); err != nil {
		return sqlcgen.Order{}, err
	}
	if err := s.limit(ctx, ruleGuestQueryOrder, orderNo); err != nil {
		return sqlcgen.Order{}, err
	}
	guest, err := s.queries.GetGuestOrder(ctx, sqlcgen.GetGuestOrderParams{OrderNo: orderNo, Email: email})
	if isNoRows(err) {
		burnPasswordCheck(password)
		return sqlcgen.Order{}, errNotFound
	}
	if err != nil {
		return sqlcgen.Order{}, err
	}
	if !crypto.VerifyPassword(guest.QueryPasswordHash, password) {
		return sqlcgen.Order{}, errNotFound
	}
	return s.queries.GetOrder(ctx, guest.ID)
}

// ViewOrder 返回买家可见的订单详情（含交付内容）。
func (s *Service) ViewOrder(ctx context.Context, access OrderAccess) (OrderView, error) {
	order, err := s.authorizeOrder(ctx, access)
	if err != nil {
		return OrderView{}, err
	}
	return s.buildOrderView(ctx, s.queries, order, false)
}

// PublicOrderStatus 是支付页轮询用的订单状态，不含任何交付内容与买家信息。
type PublicOrderStatus struct {
	OrderNo    string
	Status     domain.OrderStatus
	Total      domain.Cents
	ExpiresAt  *time.Time
	PaymentURL string
	CreatedAt  time.Time
}

// OrderStatus 返回订单的公开状态。订单号本身是不可枚举的随机串。
func (s *Service) OrderStatus(ctx context.Context, orderNo string) (PublicOrderStatus, error) {
	orderNo = strings.ToUpper(strings.TrimSpace(orderNo))
	if !payment.ValidReference(orderNo) {
		return PublicOrderStatus{}, errNotFound
	}
	order, err := s.queries.GetOrderByNo(ctx, orderNo)
	if isNoRows(err) {
		return PublicOrderStatus{}, errNotFound
	}
	if err != nil {
		return PublicOrderStatus{}, err
	}
	out := PublicOrderStatus{
		OrderNo: order.OrderNo, Status: domain.OrderStatus(order.Status), Total: domain.Cents(order.TotalCents),
		ExpiresAt: order.ExpiresAt, CreatedAt: order.CreatedAt,
	}
	if order.Status == sqlcgen.OrderStatusAwaitingPayment {
		if pay, err := s.queries.GetCurrentPayment(ctx, order.ID); err == nil {
			out.PaymentURL = deref(pay.PaymentUrl)
		} else if !isNoRows(err) {
			return PublicOrderStatus{}, err
		}
	}
	return out, nil
}

// BuyerOrderSummary 是会员订单列表的一行。
type BuyerOrderSummary struct {
	OrderNo   string
	Status    domain.OrderStatus
	Total     domain.Cents
	Summary   string
	CreatedAt time.Time
}

// ListBuyerOrders 分页返回会员名下的订单。
func (s *Service) ListBuyerOrders(ctx context.Context, buyerID int32, page Page) ([]BuyerOrderSummary, int, error) {
	limit, offset := page.normalize(10, 50)
	rows, err := s.queries.ListBuyerOrders(ctx, sqlcgen.ListBuyerOrdersParams{BuyerID: &buyerID, PageSize: limit, PageOffset: offset})
	if err != nil {
		return nil, 0, err
	}
	out := make([]BuyerOrderSummary, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		out = append(out, BuyerOrderSummary{
			OrderNo: r.OrderNo, Status: domain.OrderStatus(r.Status), Total: domain.Cents(r.TotalCents),
			Summary: r.Summary, CreatedAt: r.CreatedAt,
		})
	}
	return out, total, nil
}

// CancelOrder 由买家取消待支付订单。
func (s *Service) CancelOrder(ctx context.Context, access OrderAccess) error {
	if err := s.limit(ctx, ruleBuyerActionIP, access.ClientIP); err != nil {
		return err
	}
	order, err := s.authorizeOrder(ctx, access)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		locked, err := q.LockOrder(ctx, order.ID)
		if err != nil {
			return err
		}
		return s.requestCancel(ctx, tx, q, locked, reasonBuyerCancel)
	})
}

// ClaimOrder 把一张游客订单归入会员账号。需要出示该订单的邮箱与查单密码。
func (s *Service) ClaimOrder(ctx context.Context, buyerID int32, access OrderAccess) error {
	if buyerID == 0 {
		return domain.Errorf(domain.CodeUnauthenticated, "请先登录")
	}
	access.BuyerID = 0 // 认领必须凭查单密码，不能凭会员身份
	order, err := s.authorizeOrder(ctx, access)
	if err != nil {
		return err
	}
	rows, err := s.queries.ClaimOrder(ctx, sqlcgen.ClaimOrderParams{BuyerID: &buyerID, ID: order.ID})
	if err != nil {
		return err
	}
	if rows == 0 {
		return domain.Errorf(domain.CodeConflict, "该订单已归属其他账号")
	}
	return nil
}

// MockPay 模拟网关回调「支付成功」，仅在 PAYMENT_DRIVER=mock 时可用（本地开发与测试）。
func (s *Service) MockPay(ctx context.Context, orderNo string) error {
	if s.Driver != payment.ChannelMock {
		return errNotFound
	}
	order, err := s.queries.GetOrderByNo(ctx, strings.ToUpper(strings.TrimSpace(orderNo)))
	if isNoRows(err) {
		return errNotFound
	}
	if err != nil {
		return err
	}
	pay, err := s.queries.GetCurrentPayment(ctx, order.ID)
	if isNoRows(err) || (err == nil && pay.ProviderRef == nil) {
		return domain.Errorf(domain.CodeConflict, "该订单还没有可支付的交易")
	}
	if err != nil {
		return err
	}
	body := payment.BuildNotifyBody(payment.MockToken, order.OrderNo, *pay.ProviderRef, domain.Cents(pay.AmountCents), payment.StatusPaid)
	ok, err := s.HandleWebhook(ctx, payment.ChannelMock, body)
	if err != nil {
		return err
	}
	if !ok {
		return domain.Errorf(domain.CodeConflict, "模拟支付未被受理")
	}
	return nil
}

// ---- 后台视图 ----

// PaymentView 是一条支付记录（后台）。
type PaymentView struct {
	ID          int64
	Channel     string
	ProviderRef string
	Status      string
	IsCurrent   bool
	Amount      domain.Cents
	ExpiresAt   *time.Time
	ConfirmedAt *time.Time
	ReviewedBy  string
	ReviewNote  string
	ReviewedAt  *time.Time
	CreatedAt   time.Time
}

// AdminOrderView 是后台订单详情。
type AdminOrderView struct {
	OrderView
	Version      int32
	ReviewReason string
	BuyerID      *int32
	Payments     []PaymentView
}

// AdminOrder 返回后台订单详情。
func (s *Service) AdminOrder(ctx context.Context, orderNo string) (AdminOrderView, error) {
	order, err := s.queries.GetOrderByNo(ctx, strings.ToUpper(strings.TrimSpace(orderNo)))
	if isNoRows(err) {
		return AdminOrderView{}, errNotFound
	}
	if err != nil {
		return AdminOrderView{}, err
	}
	base, err := s.buildOrderView(ctx, s.queries, order, true)
	if err != nil {
		return AdminOrderView{}, err
	}
	view := AdminOrderView{
		OrderView: base, Version: order.Version, ReviewReason: deref(order.ReviewReason), BuyerID: order.BuyerID,
		Payments: []PaymentView{},
	}
	payments, err := s.queries.ListOrderPayments(ctx, order.ID)
	if err != nil {
		return AdminOrderView{}, err
	}
	for _, p := range payments {
		view.Payments = append(view.Payments, PaymentView{
			ID: p.ID, Channel: string(p.Channel), ProviderRef: deref(p.ProviderRef), Status: string(p.Status),
			IsCurrent: p.IsCurrent, Amount: domain.Cents(p.AmountCents), ExpiresAt: p.ExpiresAt, ConfirmedAt: p.ConfirmedAt,
			ReviewedBy: deref(p.ReviewedBy), ReviewNote: deref(p.ReviewNote), ReviewedAt: p.ReviewedAt, CreatedAt: p.CreatedAt,
		})
	}
	return view, nil
}

// AdminOrderSummary 是后台订单列表的一行。
type AdminOrderSummary struct {
	OrderNo        string
	Email          string
	Status         domain.OrderStatus
	Total          domain.Cents
	Summary        string
	ReviewReason   string
	HasLatePayment bool
	ShortStock     bool
	CreatedAt      time.Time
	PaidAt         *time.Time
}

// OrderFilter 是后台订单列表的筛选条件。
type OrderFilter struct {
	Status  string
	Keyword string
	// OnlyReview 只看需要人工核实的订单（待核实，或有未核销的迟到款）。
	OnlyReview bool
	// OnlyShortStock 只看已支付但卡密不足、尚未发完的订单。
	OnlyShortStock bool
}

// ListAdminOrders 分页返回后台订单。
func (s *Service) ListAdminOrders(ctx context.Context, filter OrderFilter, page Page) ([]AdminOrderSummary, int, error) {
	limit, offset := page.normalize(20, 100)
	params := sqlcgen.ListAdminOrdersParams{
		Keyword: likePattern(filter.Keyword), OnlyReview: filter.OnlyReview, OnlyShortStock: filter.OnlyShortStock,
		PageSize: limit, PageOffset: offset,
	}
	if filter.Status != "" {
		if !domain.OrderStatus(filter.Status).Valid() {
			return nil, 0, domain.FieldError("status", "状态无效")
		}
		status := sqlcgen.OrderStatus(filter.Status)
		params.Status = &status
	}
	rows, err := s.queries.ListAdminOrders(ctx, params)
	if err != nil {
		return nil, 0, err
	}
	out := make([]AdminOrderSummary, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		out = append(out, AdminOrderSummary{
			OrderNo: r.OrderNo, Email: r.Email, Status: domain.OrderStatus(r.Status), Total: domain.Cents(r.TotalCents),
			Summary: r.Summary, ReviewReason: deref(r.ReviewReason), HasLatePayment: r.HasLatePayment,
			ShortStock: r.ShortStock, CreatedAt: r.CreatedAt, PaidAt: r.PaidAt,
		})
	}
	return out, total, nil
}

// LowStockSku 是一条低库存提醒。
type LowStockSku struct {
	SkuID       int32
	SkuCode     string
	SkuName     string
	ProductName string
	Fulfillment domain.FulfillmentType
	Stock       int
}

// Dashboard 是后台首页的概览数据。
type Dashboard struct {
	// 最近 24 小时的成交。
	PaidOrders int
	PaidAmount domain.Cents
	// 待办计数。
	ManualPending int
	OpenCases     int
	NeedsReview   int
	LatePayments  int
	ShortStock    int
	RecentOrders  []AdminOrderSummary
	LowStock      []LowStockSku
}

// Dashboard 返回后台首页概览。
func (s *Service) Dashboard(ctx context.Context) (Dashboard, error) {
	since := s.Now().Add(-24 * time.Hour)
	counts, err := s.queries.GetDashboardCounts(ctx, &since)
	if err != nil {
		return Dashboard{}, err
	}
	out := Dashboard{
		PaidOrders: int(counts.PaidOrders), PaidAmount: domain.Cents(counts.PaidCents),
		ManualPending: int(counts.ManualPending), OpenCases: int(counts.OpenCases), NeedsReview: int(counts.NeedsReview),
		LatePayments: int(counts.LatePayments), ShortStock: int(counts.ShortStock),
		RecentOrders: []AdminOrderSummary{}, LowStock: []LowStockSku{},
	}
	recent, err := s.queries.ListRecentOrders(ctx, 8)
	if err != nil {
		return Dashboard{}, err
	}
	for _, r := range recent {
		out.RecentOrders = append(out.RecentOrders, AdminOrderSummary{
			OrderNo: r.OrderNo, Email: r.Email, Status: domain.OrderStatus(r.Status), Total: domain.Cents(r.TotalCents), CreatedAt: r.CreatedAt,
		})
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return Dashboard{}, err
	}
	if st.site.LowStockThreshold > 0 {
		low, err := s.queries.ListLowStockSkus(ctx, sqlcgen.ListLowStockSkusParams{Threshold: int32(st.site.LowStockThreshold) + 1, RowLimit: 10})
		if err != nil {
			return Dashboard{}, err
		}
		for _, r := range low {
			out.LowStock = append(out.LowStock, LowStockSku{
				SkuID: r.SkuID, SkuCode: r.Code, SkuName: r.SkuName, ProductName: r.ProductName,
				Fulfillment: domain.FulfillmentType(r.FulfillmentType), Stock: int(r.Stock),
			})
		}
	}
	return out, nil
}
