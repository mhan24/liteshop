package service

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/notify"
)

const maxDeliveryRunes = 5000

// fulfillPaid 为已支付订单交付所有能自动交付的订单行，并在全部交付后完结订单。
// 调用方须持有订单行锁，且订单已置为 paid。可重复调用：已交付的行不会重复发货。
//
// alertManual 控制是否为待人工交付的行发告警（只在刚支付时发一次，重试交付时不重复）。
func (s *Service) fulfillPaid(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, order sqlcgen.Order, alertManual bool) error {
	items, err := q.ListUndeliveredItems(ctx, sqlcgen.ListUndeliveredItemsParams{OrderID: order.ID, FulfillmentType: sqlcgen.FulfillmentTypeAuto})
	if err != nil {
		return err
	}
	short := 0
	for _, item := range items {
		cards, err := q.LockReservedCards(ctx, &item.ID)
		if err != nil {
			return err
		}
		// 正常情况下卡密在下单时已锁定。若锁定不足（如迟到的旧数据），尝试从现货补齐；
		// 补不齐就整行不发，等运营补货后重试，绝不部分交付。
		if missing := int(item.Quantity) - len(cards); missing > 0 && item.SkuID != nil {
			extra, err := q.ReserveCards(ctx, sqlcgen.ReserveCardsParams{OrderItemID: &item.ID, Quantity: int32(missing), SkuID: *item.SkuID})
			if err != nil {
				return err
			}
			if len(extra) == missing {
				if cards, err = q.LockReservedCards(ctx, &item.ID); err != nil {
					return err
				}
			}
		}
		if len(cards) != int(item.Quantity) {
			short++
			continue
		}
		ids := make([]int64, len(cards))
		lines := make([]string, len(cards))
		for i, card := range cards {
			ids[i] = card.ID
			if lines[i], err = s.Keyring.Decrypt(crypto.FieldCardContent, card.ContentEnc); err != nil {
				return fmt.Errorf("解密卡密 %d: %w", card.ID, err)
			}
		}
		sold, err := q.SellCards(ctx, ids)
		if err != nil {
			return err
		}
		if int(sold) != len(ids) {
			return fmt.Errorf("订单 %s 的卡密状态异常：应售出 %d 张，实际 %d 张", order.OrderNo, len(ids), sold)
		}
		if err := s.insertDelivery(ctx, tx, q, order.ID, item.ID, item.ProductName, item.SkuName, strings.Join(lines, "\n"), nil); err != nil {
			return err
		}
	}

	progress, err := q.CountDeliveryProgress(ctx, order.ID)
	if err != nil {
		return err
	}
	if progress.Items == progress.Delivered {
		_, err := q.MarkOrderCompleted(ctx, order.ID)
		return err
	}
	if short > 0 {
		text := fmt.Sprintf("📦 订单已支付但卡密不足\n订单：%s\n缺货：%d 项\n请补充卡密后在订单页重试交付。", order.OrderNo, short)
		if err := s.enqueueAlert(ctx, tx, jobs.AlertPaidUndelivered, text); err != nil {
			return err
		}
	}
	if pending := int(progress.Items-progress.Delivered) - short; alertManual && pending > 0 {
		return s.enqueueAlert(ctx, tx, jobs.AlertPaidUndelivered, alertPaidUndelivered(order.OrderNo, pending))
	}
	return nil
}

// insertDelivery 写入一条交付记录（内容加密），并在同一事务里入队交付邮件。
func (s *Service) insertDelivery(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, orderID [16]byte, itemID int64, productName, skuName, content string, adminID *int32) error {
	enc, err := s.Keyring.Encrypt(crypto.FieldDeliveryContent, "【"+productName+" · "+skuName+"】\n"+content)
	if err != nil {
		return err
	}
	deliveryID, err := q.InsertDelivery(ctx, sqlcgen.InsertDeliveryParams{
		OrderItemID: itemID, OrderID: orderID, ContentEnc: enc, DeliveredByAdminID: adminID,
	})
	if err != nil {
		return err
	}
	return s.enqueue(ctx, tx, jobs.DeliveryEmail{DeliveryID: deliveryID})
}

// FulfillItem 由运营人工交付一个订单行。
func (s *Service) FulfillItem(ctx context.Context, actor domain.Actor, orderNo string, itemID int64, content string) error {
	content = strings.TrimSpace(content)
	if content == "" || runeLen(content) > maxDeliveryRunes || !storable(content) {
		return domain.FieldError("content", fmt.Sprintf("交付内容需为 1–%d 个字符", maxDeliveryRunes))
	}
	return s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		order, err := q.LockOrderByNo(ctx, orderNo)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if order.Status != sqlcgen.OrderStatusPaid {
			return domain.Errorf(domain.CodeInvalidTransition, "只有已支付、未完结的订单可以交付")
		}
		item, err := q.GetOrderItemForUpdate(ctx, sqlcgen.GetOrderItemForUpdateParams{ID: itemID, OrderID: order.ID})
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if item.FulfillmentType != sqlcgen.FulfillmentTypeManual {
			return domain.Errorf(domain.CodeConflict, "自动发卡的订单行请补充卡密后使用「重试交付」")
		}
		if delivered, err := q.HasDelivery(ctx, itemID); err != nil {
			return err
		} else if delivered {
			return domain.Errorf(domain.CodeConflict, "该订单行已交付")
		}
		var adminID *int32
		if actor.AdminID != 0 {
			adminID = &actor.AdminID
		}
		if err := s.insertDelivery(ctx, tx, q, order.ID, itemID, item.ProductName, item.SkuName, content, adminID); err != nil {
			return err
		}
		progress, err := q.CountDeliveryProgress(ctx, order.ID)
		if err != nil {
			return err
		}
		if progress.Items == progress.Delivered {
			if _, err := q.MarkOrderCompleted(ctx, order.ID); err != nil {
				return err
			}
		}
		return s.audit(ctx, q, actor, "order.fulfill", fmt.Sprintf("%s #%d", orderNo, itemID))
	})
}

// RetryDelivery 为已支付订单重新尝试自动交付（用于卡密补货之后）。
func (s *Service) RetryDelivery(ctx context.Context, actor domain.Actor, orderNo string) error {
	return s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		order, err := q.LockOrderByNo(ctx, orderNo)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		if order.Status != sqlcgen.OrderStatusPaid {
			return domain.Errorf(domain.CodeInvalidTransition, "只有已支付、未完结的订单可以重试交付")
		}
		if err := s.fulfillPaid(ctx, tx, q, order, false); err != nil {
			return err
		}
		return s.audit(ctx, q, actor, "order.retry_delivery", orderNo)
	})
}

// ResendDeliveryEmails 重新发送订单的全部交付邮件。
func (s *Service) ResendDeliveryEmails(ctx context.Context, actor domain.Actor, orderNo string) (int, error) {
	count := 0
	err := s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		order, err := q.GetOrderByNo(ctx, orderNo)
		if isNoRows(err) {
			return errNotFound
		}
		if err != nil {
			return err
		}
		ids, err := q.ListOrderDeliveryIDs(ctx, order.ID)
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			return domain.Errorf(domain.CodeConflict, "该订单还没有交付内容")
		}
		for _, id := range ids {
			if err := s.enqueue(ctx, tx, jobs.DeliveryEmail{DeliveryID: id}); err != nil {
				return err
			}
		}
		count = len(ids)
		return s.audit(ctx, q, actor, "order.resend_email", orderNo)
	})
	return count, err
}

// SendDeliveryEmail 把一条交付记录发给买家，供 worker 调用。
// 返回的错误可用 notify.AsFailure 分类：配置缺失时稍后再试，永久失败不再重试。
func (s *Service) SendDeliveryEmail(ctx context.Context, deliveryID int64) error {
	row, err := s.queries.GetDeliveryForEmail(ctx, deliveryID)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return err
	}
	cfg, ready, err := s.smtpConfig(st)
	if err != nil {
		return err
	}
	if !ready {
		return &notify.Failure{Kind: notify.Misconfigured, Message: "邮件发送未配置或未启用"}
	}
	content, err := s.Keyring.Decrypt(crypto.FieldDeliveryContent, row.ContentEnc)
	if err != nil {
		return fmt.Errorf("解密交付内容 %d: %w", deliveryID, err)
	}
	text := "您好，\n\n您的订单 " + row.OrderNo + " 有内容已交付：\n\n" + content +
		"\n\n您也可以随时凭订单号、下单邮箱与查单密码在此查看：\n" + s.SiteURL + "/orders/query\n\n" + st.site.SiteName
	return s.Mailer.Send(ctx, cfg, notify.Email{
		To:      row.Email,
		Subject: "【" + st.site.SiteName + "】订单 " + row.OrderNo + " 已交付",
		Text:    text,
	})
}
