package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/payment"
)

// 回调处理结论，写入 notify_logs.outcome 供对账。
const (
	notifyReceived       = "received"
	notifyMalformed      = "malformed"
	notifyUnknownOrder   = "unknown_order"
	notifyBadSignature   = "bad_signature"
	notifyIgnoredStatus  = "ignored_status"
	notifyRefMismatch    = "ref_mismatch"
	notifyAmountMismatch = "amount_mismatch"
	notifyDuplicate      = "duplicate"
	notifyLate           = "late"
	notifyPaid           = "paid"
	notifyError          = "error"
)

// HandleWebhook 处理支付网关回调。
//
// acknowledged 为 true 时应向网关回 success（已处理或无需处理，不要再重推）；
// 为 false 时回 fail。err 非空表示内部故障，网关稍后重推即可恢复。
func (s *Service) HandleWebhook(ctx context.Context, channel payment.Channel, body []byte) (acknowledged bool, err error) {
	adapter := s.Adapters[channel]
	// 模拟网关的令牌是公开常量：只有当前驱动就是 mock 时才接受它的回调，
	// 否则任何人都能伪造「已支付」。
	if adapter == nil || (channel == payment.ChannelMock && s.Driver != payment.ChannelMock) {
		return false, errNotFound
	}
	if len(body) == 0 || len(body) > payment.MaxBodyBytes {
		return false, nil
	}

	// 签名密钥取决于这笔支付建单时用的凭据，所以先按未验签的订单号定位候选支付；
	// 定位结果只用来选密钥，之后一切判断都基于验签后的字段。
	var hint struct {
		OrderID string `json:"order_id"`
		TradeID string `json:"trade_id"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	hintErr := decoder.Decode(&hint)
	if !payment.ValidReference(hint.OrderID) {
		hint.OrderID = ""
	}
	if !payment.ValidReference(hint.TradeID) {
		hint.TradeID = ""
	}

	logID, err := s.queries.InsertNotifyLog(ctx, sqlcgen.InsertNotifyLogParams{
		Channel: sqlcgen.PaymentChannel(channel), OrderNo: strPtr(hint.OrderID), ProviderRef: strPtr(hint.TradeID),
		Payload: clip(string(body), 8192), Outcome: notifyReceived,
	})
	if err != nil {
		return false, err
	}
	outcome := notifyError
	defer func() {
		// 结论落库用独立的上下文：请求被取消也要留下处理结果。
		logErr := s.queries.SetNotifyLogOutcome(context.WithoutCancel(ctx), sqlcgen.SetNotifyLogOutcomeParams{Outcome: outcome, ID: logID})
		if logErr != nil {
			s.Logger.Warn("写入回调处理结论失败", "error", logErr)
		}
	}()

	if hintErr != nil || hint.OrderID == "" {
		outcome = notifyMalformed
		return false, nil
	}
	candidate, err := s.queries.FindWebhookPayment(ctx, sqlcgen.FindWebhookPaymentParams{
		OrderNo: hint.OrderID, Channel: sqlcgen.PaymentChannel(channel), ProviderRef: strPtr(hint.TradeID),
	})
	if isNoRows(err) {
		outcome = notifyUnknownOrder
		return false, nil
	}
	if err != nil {
		return false, err
	}

	token := payment.MockToken
	if channel != payment.ChannelMock {
		if candidate.GatewayCredentialID == nil {
			outcome = notifyUnknownOrder
			return false, nil
		}
		cred, err := s.queries.GetGatewayCredential(ctx, *candidate.GatewayCredentialID)
		if err != nil {
			return false, err
		}
		if token, err = s.Keyring.Decrypt(crypto.FieldGatewayToken, cred.TokenEnc); err != nil {
			return false, fmt.Errorf("解密网关令牌: %w", err)
		}
	}
	notify, err := adapter.VerifyNotify(token, body)
	if err != nil {
		if !errors.Is(err, payment.ErrInvalidNotify) {
			return false, err
		}
		outcome = notifyBadSignature
		return false, nil
	}
	if !notify.Paid() {
		// 等待中、已过期等状态由本地超时清扫负责，这里只确认收到。
		outcome = notifyIgnoredStatus
		return true, nil
	}

	err = s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		outcome, err = s.applyPaidNotify(ctx, tx, q, channel, notify)
		return err
	})
	if err != nil {
		outcome = notifyError
		return false, err
	}
	return outcome != notifyRefMismatch, nil
}

// applyPaidNotify 在订单行锁下处理一条已验签的「支付成功」回调，返回处理结论。
func (s *Service) applyPaidNotify(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, channel payment.Channel, notify payment.Notify) (string, error) {
	order, err := q.LockOrderByNo(ctx, notify.OrderNo)
	if isNoRows(err) {
		return notifyUnknownOrder, nil
	}
	if err != nil {
		return "", err
	}

	// 交易号是幂等锚点：优先按它找支付记录；找不到说明建单响应丢失，
	// 回调先到，把交易号绑定到这张订单尚无交易号的当前支付上。
	pay, err := q.GetPaymentByRef(ctx, sqlcgen.GetPaymentByRefParams{
		Channel: sqlcgen.PaymentChannel(channel), ProviderRef: &notify.ProviderRef,
	})
	switch {
	case err == nil:
		if pay.OrderID != order.ID {
			return notifyRefMismatch, nil
		}
	case isNoRows(err):
		pay, err = q.GetCurrentPayment(ctx, order.ID)
		if isNoRows(err) || (err == nil && (pay.ProviderRef != nil || pay.Channel != sqlcgen.PaymentChannel(channel))) {
			return notifyRefMismatch, nil
		}
		if err != nil {
			return "", err
		}
		if _, err := q.BindPaymentRef(ctx, sqlcgen.BindPaymentRefParams{ProviderRef: &notify.ProviderRef, ID: pay.ID}); err != nil {
			return "", err
		}
	default:
		return "", err
	}

	switch pay.Status {
	case sqlcgen.PaymentStatusConfirmed:
		return notifyDuplicate, nil
	case sqlcgen.PaymentStatusLate:
		return notifyLate, nil
	}

	if notify.HasAmount && int64(notify.Amount) != pay.AmountCents {
		// 金额对不上时不发货。订单保持原状：超时撤单时网关会报告「已支付」，订单随之转入待核实。
		text := alertNeedsReview(order.OrderNo, fmt.Sprintf("回调金额 $%s 与订单应付 $%s 不一致（交易号 %s）",
			notify.Amount, domain.Cents(pay.AmountCents), notify.ProviderRef))
		return notifyAmountMismatch, s.enqueueAlert(ctx, tx, jobs.AlertOrderNeedsReview, text)
	}

	switch order.Status {
	case sqlcgen.OrderStatusClosed, sqlcgen.OrderStatusPaid, sqlcgen.OrderStatusCompleted:
		// 订单已关闭（库存已释放）或已由别的支付完成：这笔钱是迟到款，只记账并提醒人工核销或退款。
		if err := q.MarkPaymentLate(ctx, pay.ID); err != nil {
			return "", err
		}
		text := alertLatePayment(order.OrderNo, domain.Cents(pay.AmountCents), notify.ProviderRef)
		return notifyLate, s.enqueueAlert(ctx, tx, jobs.AlertPaymentLate, text)
	}
	if !pay.IsCurrent {
		if err := q.MarkPaymentLate(ctx, pay.ID); err != nil {
			return "", err
		}
		text := alertLatePayment(order.OrderNo, domain.Cents(pay.AmountCents), notify.ProviderRef)
		return notifyLate, s.enqueueAlert(ctx, tx, jobs.AlertPaymentLate, text)
	}

	if err := s.markPaid(ctx, tx, q, order, pay.ID); err != nil {
		return "", err
	}
	return notifyPaid, nil
}

// markPaid 把订单置为已支付、确认支付记录并立即交付。调用方须持有订单行锁。
func (s *Service) markPaid(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, order sqlcgen.Order, paymentID int64) error {
	rows, err := q.MarkOrderPaid(ctx, order.ID)
	if err != nil {
		return err
	}
	if rows == 0 {
		return transitionError(order.Status, domain.OrderPaid)
	}
	if err := q.ConfirmPayment(ctx, paymentID); err != nil {
		return err
	}
	return s.fulfillPaid(ctx, tx, q, order, true)
}

// ---- 取消与超时 ----

// requestCancel 把待支付订单转入关单流程。库存此时不释放：
// 买家可能正在付款，必须等网关确认交易已关闭（由 CancelGatewayPayment 任务完成）。
func (s *Service) requestCancel(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, order sqlcgen.Order, reason string) error {
	switch order.Status {
	case sqlcgen.OrderStatusAwaitingPayment:
	case sqlcgen.OrderStatusCancelling:
		return nil // 已在关单中，重复请求视为成功
	case sqlcgen.OrderStatusAwaitingPaymentInit:
		return domain.Errorf(domain.CodeInvalidTransition, "支付正在创建中，请稍后再试")
	default:
		return transitionError(order.Status, domain.OrderCancelling)
	}
	rows, err := q.MarkOrderCancelling(ctx, sqlcgen.MarkOrderCancellingParams{CloseReason: &reason, ID: order.ID})
	if err != nil {
		return err
	}
	if rows == 0 {
		return transitionError(order.Status, domain.OrderCancelling)
	}
	return s.enqueue(ctx, tx, jobs.CancelGatewayPayment{OrderNo: order.OrderNo})
}

// ProcessGatewayCancel 请求网关关闭 cancelling 订单的交易，并按结果关单或转人工。
// 供 worker 调用；返回错误表示应稍后重试。finalAttempt 为 true 时不再重试，转人工核实。
func (s *Service) ProcessGatewayCancel(ctx context.Context, orderNo string, finalAttempt bool) error {
	order, err := s.queries.GetOrderByNo(ctx, orderNo)
	if isNoRows(err) || (err == nil && order.Status != sqlcgen.OrderStatusCancelling) {
		return nil
	}
	if err != nil {
		return err
	}
	pay, err := s.queries.GetCurrentPayment(ctx, order.ID)
	if err != nil && !isNoRows(err) {
		return err
	}
	hasPayment := err == nil

	result := payment.CancelResult{Kind: payment.CancelNeedsReview, Message: "订单没有可撤销的支付记录"}
	if hasPayment {
		gateway, gwErr := s.paymentGateway(ctx, pay)
		adapter := s.Adapters[payment.Channel(pay.Channel)]
		switch {
		case gwErr != nil:
			result = payment.CancelResult{Kind: payment.CancelFailed, Message: gwErr.Error()}
		case adapter == nil:
			result = payment.CancelResult{Kind: payment.CancelNeedsReview, Message: "该支付渠道已停用，无法自动撤单"}
		default:
			// 事务之外调用网关。
			result = adapter.Cancel(ctx, gateway, deref(pay.ProviderRef), order.OrderNo)
		}
	}

	retry := false
	err = s.inTx(context.WithoutCancel(ctx), func(tx pgx.Tx, q *sqlcgen.Queries) error {
		ctx := context.WithoutCancel(ctx)
		locked, err := q.LockOrder(ctx, order.ID)
		if err != nil {
			return err
		}
		if locked.Status != sqlcgen.OrderStatusCancelling {
			return nil // 等待网关期间回调已到（已支付），或已被人工处理
		}
		switch {
		case result.Kind == payment.Cancelled:
			return s.closeOrder(ctx, q, locked, "")
		case result.Kind == payment.CancelNeedsReview:
			return s.markNeedsReview(ctx, tx, q, locked, "撤单时网关报告交易状态存疑："+clip(result.Message, 200))
		case finalAttempt:
			return s.markNeedsReview(ctx, tx, q, locked, "多次撤单均未得到网关确认："+clip(result.Message, 200))
		default:
			retry = true
			return nil
		}
	})
	if err != nil {
		return err
	}
	if retry {
		return fmt.Errorf("网关未确认撤单: %s", clip(result.Message, 200))
	}
	return nil
}

// paymentGateway 返回一笔支付建单时所用的网关参数。
func (s *Service) paymentGateway(ctx context.Context, pay sqlcgen.Payment) (payment.Gateway, error) {
	if pay.Channel == sqlcgen.PaymentChannelMock {
		return payment.MockGateway(), nil
	}
	if pay.GatewayCredentialID == nil {
		return payment.Gateway{}, errors.New("支付记录缺少网关凭据")
	}
	cred, err := s.queries.GetGatewayCredential(ctx, *pay.GatewayCredentialID)
	if err != nil {
		return payment.Gateway{}, err
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return payment.Gateway{}, err
	}
	return s.gatewayFor(st, cred)
}

const (
	sweepBatchSize    = 100
	stalledInitGrace  = 120 // 秒
	reasonPayTimeout  = "支付超时"
	reasonBuyerCancel = "买家取消"
	reasonAdminCancel = "运营取消"
)

// SweepResult 是一轮清扫的结果。
type SweepResult struct {
	Expired int // 转入关单流程的超时订单数
	Stalled int // 转入待核实的建单中断订单数
}

// SweepExpiredOrders 把超时未付的订单转入关单流程，并把停在建单阶段的订单转人工核实。
// 多实例并发执行是安全的（SKIP LOCKED）。
func (s *Service) SweepExpiredOrders(ctx context.Context) (SweepResult, error) {
	var result SweepResult
	for ctx.Err() == nil {
		batch := 0
		err := s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
			rows, err := q.LockExpiredOrders(ctx, sweepBatchSize)
			if err != nil {
				return err
			}
			reason := reasonPayTimeout
			for _, row := range rows {
				n, err := q.MarkOrderCancelling(ctx, sqlcgen.MarkOrderCancellingParams{CloseReason: &reason, ID: row.ID})
				if err != nil {
					return err
				}
				if n == 0 {
					continue
				}
				if err := s.enqueue(ctx, tx, jobs.CancelGatewayPayment{OrderNo: row.OrderNo}); err != nil {
					return err
				}
			}
			batch = len(rows)
			return nil
		})
		if err != nil {
			return result, err
		}
		result.Expired += batch
		if batch < sweepBatchSize {
			break
		}
	}
	for ctx.Err() == nil {
		batch := 0
		err := s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
			rows, err := q.LockStalledInitOrders(ctx, sqlcgen.LockStalledInitOrdersParams{GraceSeconds: stalledInitGrace, BatchSize: sweepBatchSize})
			if err != nil {
				return err
			}
			for _, row := range rows {
				order := sqlcgen.Order{ID: row.ID, OrderNo: row.OrderNo, Status: sqlcgen.OrderStatusAwaitingPaymentInit}
				if err := s.markNeedsReview(ctx, tx, q, order, "建单过程中断，网关是否已创建交易未知"); err != nil {
					return err
				}
			}
			batch = len(rows)
			return nil
		})
		if err != nil {
			return result, err
		}
		result.Stalled += batch
		if batch < sweepBatchSize {
			break
		}
	}
	return result, ctx.Err()
}

// ---- 运营处理 ----

// AdminCancelOrder 由运营取消一张待支付订单。
func (s *Service) AdminCancelOrder(ctx context.Context, actor domain.Actor, orderNo string) error {
	return s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		order, err := q.LockOrderByNo(ctx, orderNo)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if err := s.requestCancel(ctx, tx, q, order, reasonAdminCancel); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "order.cancel", orderNo)
	})
}

// ReviewDecision 是对待核实订单的处理结论。
type ReviewDecision string

const (
	// ReviewConfirmPaid：已在网关侧核实收到款项，按已支付处理并交付。
	ReviewConfirmPaid ReviewDecision = "paid"
	// ReviewClose：已核实未收款（或已原路退回），关单并释放库存。
	ReviewClose ReviewDecision = "close"
)

// ResolveReview 处理一张待核实订单。
func (s *Service) ResolveReview(ctx context.Context, actor domain.Actor, orderNo string, version int32, decision ReviewDecision, note string) error {
	note = strings.TrimSpace(note)
	if note == "" || runeLen(note) > 300 || !storable(note) {
		return domain.FieldError("note", "请填写 1–300 个字符的核实说明")
	}
	if decision != ReviewConfirmPaid && decision != ReviewClose {
		return domain.FieldError("decision", "处理结论无效")
	}
	return s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		order, err := q.LockOrderByNo(ctx, orderNo)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if order.Status != sqlcgen.OrderStatusNeedsReview {
			return transitionError(order.Status, domain.OrderStatus(decision))
		}
		if order.Version != version {
			return errVersionConflict
		}
		if decision == ReviewClose {
			if err := s.closeOrder(ctx, q, order, "人工核实后关闭："+note); err != nil {
				return err
			}
			return s.audit(ctx, q, actor, "order.review.close", orderNo+" "+note)
		}
		pay, err := q.GetCurrentPayment(ctx, order.ID)
		if isNoRows(err) {
			return domain.Errorf(domain.CodeConflict, "订单没有支付记录，无法确认收款")
		}
		if err != nil {
			return err
		}
		if err := s.markPaid(ctx, tx, q, order, pay.ID); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "order.review.paid", orderNo+" "+note)
	})
}

// ReviewLatePayment 核销一笔迟到款（记录处理说明，如「已原路退回」）。
func (s *Service) ReviewLatePayment(ctx context.Context, actor domain.Actor, paymentID int64, note string) error {
	note = strings.TrimSpace(note)
	if note == "" || runeLen(note) > 300 || !storable(note) {
		return domain.FieldError("note", "请填写 1–300 个字符的处理说明")
	}
	return s.inTx(ctx, func(_ pgx.Tx, q *sqlcgen.Queries) error {
		var adminID *int32
		if actor.AdminID != 0 {
			adminID = &actor.AdminID
		}
		if _, err := q.ReviewLatePayment(ctx, sqlcgen.ReviewLatePaymentParams{ReviewedByAdminID: adminID, ReviewNote: &note, ID: paymentID}); isNoRows(err) {
			return domain.Errorf(domain.CodeConflict, "该款项不存在或已核销")
		} else if err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "payment.late.review", fmt.Sprintf("#%d %s", paymentID, note))
	})
}
