package service

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/ratelimit"
)

var ruleOpenCaseIP = ratelimit.Rule{Namespace: ratelimit.NamespacePublic, Name: "open-case-ip", Limit: 5, Window: time.Hour}

func validateMessage(field, text string, limit int) (string, error) {
	text = strings.TrimSpace(text)
	if text == "" || runeLen(text) > limit || !storable(text) {
		return "", domain.FieldError(field, fmt.Sprintf("请填写 1–%d 个字符", limit))
	}
	return text, nil
}

// OpenCase 由买家为一个已付款的订单行发起售后。同一订单行同时只能有一张未结工单。
func (s *Service) OpenCase(ctx context.Context, access OrderAccess, itemID int64, reason string) (CaseView, error) {
	reason, err := validateMessage("reason", reason, 1000)
	if err != nil {
		return CaseView{}, err
	}
	order, err := s.authorizeOrder(ctx, access)
	if err != nil {
		return CaseView{}, err
	}
	if err := s.limit(ctx, ruleOpenCaseIP, access.ClientIP); err != nil {
		return CaseView{}, err
	}
	var view CaseView
	err = s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		locked, err := q.LockOrder(ctx, order.ID)
		if err != nil {
			return err
		}
		if !domain.OrderStatus(locked.Status).Paid() {
			return domain.Errorf(domain.CodeConflict, "只有已付款的订单可以申请售后")
		}
		item, err := q.GetOrderItemForUpdate(ctx, sqlcgen.GetOrderItemForUpdateParams{ID: itemID, OrderID: order.ID})
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if latest, err := q.GetLatestCaseForItem(ctx, itemID); err == nil && latest.Status == sqlcgen.SupportCaseStatusOpen {
			return domain.Errorf(domain.CodeConflict, "该商品已有处理中的售后申请")
		} else if err != nil && !isNoRows(err) {
			return err
		}
		row, err := q.InsertSupportCase(ctx, sqlcgen.InsertSupportCaseParams{OrderItemID: itemID, Reason: reason})
		if err != nil {
			return err
		}
		view = CaseView{
			ID: row.ID, ItemID: row.OrderItemID, Reason: row.Reason, Status: string(row.Status), Version: row.Version,
			CreatedAt: row.CreatedAt, Events: []CaseEventView{},
		}
		text := fmt.Sprintf("🛟 新的售后申请\n订单：%s\n商品：%s · %s\n原因：%s", locked.OrderNo, item.ProductName, item.SkuName, clip(reason, 300))
		return s.enqueueAlert(ctx, tx, jobs.AlertSupportCase, text)
	})
	return view, err
}

// ---- 后台：工作台 ----

// WorkbenchCase 是工作台里的一张售后工单。
type WorkbenchCase struct {
	CaseView
	OrderNo     string
	Email       string
	OrderStatus domain.OrderStatus
	ProductName string
	SkuName     string
	Quantity    int
	LineTotal   domain.Cents
	// Delivered 表示该订单行已有交付内容（补发的前提）。
	Delivered bool
	Refunds   []RefundView
}

// ListCases 分页返回某状态的售后工单（不含处理记录）。
func (s *Service) ListCases(ctx context.Context, status string, page Page) ([]WorkbenchCase, int, error) {
	if status == "" {
		status = string(sqlcgen.SupportCaseStatusOpen)
	}
	if !sqlcgen.SupportCaseStatus(status).Valid() {
		return nil, 0, domain.FieldError("status", "状态无效")
	}
	limit, offset := page.normalize(20, 100)
	rows, err := s.queries.ListWorkbenchCases(ctx, sqlcgen.ListWorkbenchCasesParams{
		Status: sqlcgen.SupportCaseStatus(status), PageSize: limit, PageOffset: offset,
	})
	if err != nil {
		return nil, 0, err
	}
	out := make([]WorkbenchCase, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		out = append(out, WorkbenchCase{
			CaseView: CaseView{
				ID: r.ID, ItemID: r.OrderItemID, Reason: r.Reason, Status: string(r.Status), Resolution: deref(r.Resolution),
				Version: r.Version, CreatedAt: r.CreatedAt, ClosedAt: r.ClosedAt, Events: []CaseEventView{},
			},
			OrderNo: r.OrderNo, Email: r.Email, OrderStatus: domain.OrderStatus(r.OrderStatus),
			ProductName: r.ProductName, SkuName: r.SkuName, Quantity: int(r.Quantity), LineTotal: domain.Cents(r.LineTotalCents),
			Refunds: []RefundView{},
		})
	}
	return out, total, nil
}

// GetCase 返回一张售后工单及其处理记录与关联退款。
func (s *Service) GetCase(ctx context.Context, id int64) (WorkbenchCase, error) {
	r, err := s.queries.GetWorkbenchCase(ctx, id)
	if isNoRows(err) {
		return WorkbenchCase{}, errNotFound
	}
	if err != nil {
		return WorkbenchCase{}, err
	}
	cases, err := s.buildCases(ctx, s.queries, []sqlcgen.SupportCase{{
		ID: r.ID, OrderItemID: r.OrderItemID, Reason: r.Reason, Status: r.Status, Resolution: r.Resolution,
		Version: r.Version, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, ClosedAt: r.ClosedAt,
	}}, true)
	if err != nil {
		return WorkbenchCase{}, err
	}
	out := WorkbenchCase{
		CaseView: cases[0], OrderNo: r.OrderNo, Email: r.Email, OrderStatus: domain.OrderStatus(r.OrderStatus),
		ProductName: r.ProductName, SkuName: r.SkuName, Quantity: int(r.Quantity), LineTotal: domain.Cents(r.LineTotalCents),
		Refunds: []RefundView{},
	}
	if out.Delivered, err = s.queries.HasDelivery(ctx, r.OrderItemID); err != nil {
		return WorkbenchCase{}, err
	}
	refunds, err := s.queries.ListRefundsForCases(ctx, []int64{id})
	if err != nil {
		return WorkbenchCase{}, err
	}
	for _, rf := range refunds {
		out.Refunds = append(out.Refunds, toRefundView(rf, true))
	}
	return out, nil
}

// lockOpenCase 锁住工单并校验它未结且版本一致。
func (s *Service) lockOpenCase(ctx context.Context, q *sqlcgen.Queries, id int64, version int32) (sqlcgen.SupportCase, error) {
	c, err := q.LockSupportCase(ctx, id)
	if isNoRows(err) {
		return c, errNotFound
	}
	if err != nil {
		return c, err
	}
	if c.Status != sqlcgen.SupportCaseStatusOpen {
		return c, domain.Errorf(domain.CodeConflict, "该工单已结案")
	}
	if c.Version != version {
		return c, errVersionConflict
	}
	return c, nil
}

func (s *Service) insertCaseEvent(ctx context.Context, q *sqlcgen.Queries, actor domain.Actor, caseID int64, action sqlcgen.SupportEventAction, message string, contentEnc *string) error {
	var adminID *int32
	if actor.AdminID != 0 {
		adminID = &actor.AdminID
	}
	_, err := q.InsertSupportEvent(ctx, sqlcgen.InsertSupportEventParams{
		CaseID: caseID, Action: action, ActorAdminID: adminID, ActorName: actor.Username, Message: message, ContentEnc: contentEnc,
	})
	return err
}

// ReplyCase 回复买家，工单保持未结。
func (s *Service) ReplyCase(ctx context.Context, actor domain.Actor, id int64, version int32, message string) error {
	message, err := validateMessage("message", message, 2000)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if _, err := s.lockOpenCase(ctx, q, id, version); err != nil {
			return err
		}
		if _, err := q.TouchSupportCase(ctx, sqlcgen.TouchSupportCaseParams{ID: id, Version: version}); err != nil {
			return err
		}
		if err := s.insertCaseEvent(ctx, q, actor, id, sqlcgen.SupportEventActionReply, message, nil); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "case.reply", fmt.Sprintf("#%d", id))
	})
}

// SupplementCase 向买家补发内容（如替换的卡密）并结案。只有已交付的订单行可以补发。
func (s *Service) SupplementCase(ctx context.Context, actor domain.Actor, id int64, version int32, message, content string) error {
	message, err := validateMessage("message", message, 2000)
	if err != nil {
		return err
	}
	if content, err = validateMessage("content", content, maxDeliveryRunes); err != nil {
		return err
	}
	enc, err := s.Keyring.Encrypt(crypto.FieldSupplementContent, content)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		c, err := s.lockOpenCase(ctx, q, id, version)
		if err != nil {
			return err
		}
		if delivered, err := q.HasDelivery(ctx, c.OrderItemID); err != nil {
			return err
		} else if !delivered {
			return domain.Errorf(domain.CodeConflict, "该商品尚未交付，请先完成交付")
		}
		if err := s.insertCaseEvent(ctx, q, actor, id, sqlcgen.SupportEventActionSupplement, message, &enc); err != nil {
			return err
		}
		resolution := "已补发"
		if _, err := q.CloseSupportCase(ctx, sqlcgen.CloseSupportCaseParams{Resolution: &resolution, ID: id, Version: version}); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "case.supplement", fmt.Sprintf("#%d", id))
	})
}

// CloseCase 结案并记录处理结论。
func (s *Service) CloseCase(ctx context.Context, actor domain.Actor, id int64, version int32, resolution string) error {
	resolution, err := validateMessage("resolution", resolution, 500)
	if err != nil {
		return err
	}
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		if _, err := s.lockOpenCase(ctx, q, id, version); err != nil {
			return err
		}
		if err := s.insertCaseEvent(ctx, q, actor, id, sqlcgen.SupportEventActionClose, resolution, nil); err != nil {
			return err
		}
		if _, err := q.CloseSupportCase(ctx, sqlcgen.CloseSupportCaseParams{Resolution: &resolution, ID: id, Version: version}); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "case.close", fmt.Sprintf("#%d", id))
	})
}

// ManualQueueItem 是一个待人工交付的订单行。
type ManualQueueItem struct {
	ItemID       int64
	OrderNo      string
	Email        string
	ProductName  string
	SkuName      string
	Quantity     int
	LineTotal    domain.Cents
	InputValues  map[string]string
	PaidAt       *time.Time
	OrderVersion int32
}

// ManualQueue 分页返回待人工交付的订单行，按付款先后排队。
func (s *Service) ManualQueue(ctx context.Context, page Page) ([]ManualQueueItem, int, error) {
	limit, offset := page.normalize(20, 100)
	rows, err := s.queries.ListManualQueue(ctx, sqlcgen.ListManualQueueParams{PageSize: limit, PageOffset: offset})
	if err != nil {
		return nil, 0, err
	}
	out := make([]ManualQueueItem, 0, len(rows))
	total := 0
	for _, r := range rows {
		total = int(r.Total)
		item := ManualQueueItem{
			ItemID: r.ItemID, OrderNo: r.OrderNo, Email: r.Email, ProductName: r.ProductName, SkuName: r.SkuName,
			Quantity: int(r.Quantity), LineTotal: domain.Cents(r.LineTotalCents), InputValues: map[string]string{},
			PaidAt: r.PaidAt, OrderVersion: r.OrderVersion,
		}
		_ = json.Unmarshal(r.InputValues, &item.InputValues)
		out = append(out, item)
	}
	return out, total, nil
}

// ---- 退款 ----

// RefundInput 登记一笔已在站外完成的退款。
//
// 三种口径互斥地约束金额上限：
//   - PaymentID 非空：退回一笔迟到款，上限是该笔款项的金额；
//   - ItemID 非空：针对订单行的退款，同时受订单行小计与订单总额约束；
//   - 都为空：整单退款，上限是订单总额。
type RefundInput struct {
	OrderNo   string
	ItemID    *int64
	PaymentID *int64
	CaseID    *int64
	Amount    domain.Cents
	// ExternalRef 是站外退款凭证号（链上哈希、转账流水），全局唯一，防止同一笔退款登记两次。
	ExternalRef string
	Reason      string
}

// RecordRefund 登记退款（仅店主）。退款是独立的账务事实，不改变订单状态。
func (s *Service) RecordRefund(ctx context.Context, actor domain.Actor, in RefundInput) (RefundView, error) {
	if err := actor.RequireOwner(); err != nil {
		return RefundView{}, err
	}
	reason, err := validateMessage("reason", in.Reason, 500)
	if err != nil {
		return RefundView{}, err
	}
	ref := strings.TrimSpace(in.ExternalRef)
	if ref == "" || len(ref) > 200 || !storable(ref) || strings.ContainsAny(ref, " \t\r\n") {
		return RefundView{}, domain.FieldError("externalRef", "请填写退款凭证号（不含空白，最长 200 位）")
	}
	if in.Amount <= 0 {
		return RefundView{}, domain.FieldError("amount", "退款金额需大于 0")
	}
	if in.PaymentID != nil && (in.ItemID != nil || in.CaseID != nil) {
		return RefundView{}, domain.Errorf(domain.CodeInvalidInput, "迟到款退回不能同时关联订单行或工单")
	}

	var view RefundView
	err = s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		// 订单行锁让同一订单的退款登记串行化，累计上限检查与插入之间不会被插队。
		order, err := q.LockOrderByNo(ctx, strings.ToUpper(strings.TrimSpace(in.OrderNo)))
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		itemID := in.ItemID
		if in.CaseID != nil {
			c, err := q.LockSupportCase(ctx, *in.CaseID)
			if isNoRows(err) {
				return domain.FieldError("caseId", "工单不存在")
			}
			if err != nil {
				return err
			}
			if itemID == nil {
				itemID = &c.OrderItemID
			} else if *itemID != c.OrderItemID {
				return domain.FieldError("caseId", "工单与订单行不匹配")
			}
		}

		sums, err := q.SumRefunds(ctx, sqlcgen.SumRefundsParams{OrderItemID: itemID, PaymentID: in.PaymentID, OrderID: order.ID})
		if err != nil {
			return err
		}
		over := func(limit, used int64) error {
			if int64(in.Amount) > limit-used {
				return domain.FieldError("amount", fmt.Sprintf("超出可退金额，最多还可登记 $%s", domain.Cents(max(limit-used, 0))))
			}
			return nil
		}
		if in.PaymentID != nil {
			pay, err := q.GetPayment(ctx, *in.PaymentID)
			if isNoRows(err) || (err == nil && pay.OrderID != order.ID) {
				return domain.FieldError("paymentId", "支付记录不属于该订单")
			}
			if err != nil {
				return err
			}
			if pay.Status != sqlcgen.PaymentStatusLate {
				return domain.Errorf(domain.CodeConflict, "只有迟到款可以按支付记录退回")
			}
			if err := over(pay.AmountCents, sums.PaymentTotal); err != nil {
				return err
			}
		} else {
			if !domain.OrderStatus(order.Status).Paid() {
				return domain.Errorf(domain.CodeConflict, "只有已付款的订单可以登记退款")
			}
			if err := over(order.TotalCents, sums.OrderTotal); err != nil {
				return err
			}
			if itemID != nil {
				item, err := q.GetOrderItem(ctx, *itemID)
				if isNoRows(err) || (err == nil && item.OrderID != order.ID) {
					return domain.FieldError("itemId", "订单行不属于该订单")
				}
				if err != nil {
					return err
				}
				if err := over(item.LineTotalCents, sums.ItemTotal); err != nil {
					return err
				}
			}
		}

		var adminID *int32
		if actor.AdminID != 0 {
			adminID = &actor.AdminID
		}
		id, err := q.InsertRefund(ctx, sqlcgen.InsertRefundParams{
			OrderID: order.ID, OrderItemID: itemID, PaymentID: in.PaymentID, SupportCaseID: in.CaseID,
			AmountCents: int64(in.Amount), ExternalRef: ref, Reason: reason,
			RecordedByAdminID: adminID, RecordedByName: actor.Username,
		})
		if isNoRows(err) {
			return domain.FieldError("externalRef", "该退款凭证号已登记过")
		}
		if err != nil {
			return err
		}
		view = RefundView{
			ID: id, ItemID: itemID, PaymentID: in.PaymentID, CaseID: in.CaseID, Amount: in.Amount,
			ExternalRef: ref, Reason: reason, RecordedBy: actor.Username, CreatedAt: s.Now(),
		}
		return s.audit(ctx, q, actor, "refund.record", fmt.Sprintf("%s $%s %s", order.OrderNo, in.Amount, ref))
	})
	return view, err
}
