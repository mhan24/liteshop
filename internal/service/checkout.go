package service

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"liteshop/internal/crypto"
	"liteshop/internal/db/sqlcgen"
	"liteshop/internal/domain"
	"liteshop/internal/jobs"
	"liteshop/internal/payment"
	"liteshop/internal/ratelimit"
)

const (
	maxCheckoutItems    = 20
	maxItemQuantity     = 99
	maxInputFields      = 10
	maxInputValueRunes  = 200
	receiptTTL          = 24 * time.Hour
	queryPasswordLength = 8
)

var (
	idempotencyKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)
	ruleCheckoutIP        = ratelimit.Rule{Namespace: ratelimit.NamespacePublic, Name: "checkout-ip", Limit: 20, Window: 10 * time.Minute}
)

// CheckoutItem 是购物车里的一行。
type CheckoutItem struct {
	SkuID    int32
	Quantity int
	// UnitPrice 是买家下单时看到的单价；与当前价格不一致时拒绝下单，由前端提示后重试。
	UnitPrice domain.Cents
	// InputValues 是人工交付规格要求的买家资料（字段名 → 值）。
	InputValues map[string]string
}

// CheckoutInput 是下单请求。
type CheckoutInput struct {
	// IdempotencyKey 由前端为每次结账意图生成；相同的键重放返回同一订单。
	IdempotencyKey string
	Email          string
	Items          []CheckoutItem
	// BuyerID 非零表示会员下单，订单直接归属该会员。
	BuyerID    int32
	HumanToken string
	ClientIP   string
}

// CheckoutResult 是下单结果。
type CheckoutResult struct {
	OrderNo string
	// QueryPassword 是游客查单密码，只在回执有效期内回显。
	QueryPassword string
	Status        domain.OrderStatus
	PaymentURL    string
	ExpiresAt     *time.Time
	Total         domain.Cents
	// Replayed 表示这是同一幂等键的重放，没有创建新订单。
	Replayed bool
}

func (in *CheckoutInput) normalize() error {
	in.IdempotencyKey = strings.TrimSpace(in.IdempotencyKey)
	if !idempotencyKeyPattern.MatchString(in.IdempotencyKey) {
		return domain.Errorf(domain.CodeInvalidInput, "缺少有效的幂等键")
	}
	if in.Email = normalizeEmail(in.Email); in.Email == "" {
		return domain.FieldError("email", "请填写有效的邮箱")
	}
	if len(in.Items) == 0 || len(in.Items) > maxCheckoutItems {
		return domain.Errorf(domain.CodeInvalidInput, "购物车需包含 1–%d 种商品", maxCheckoutItems)
	}
	seen := map[int32]bool{}
	for i := range in.Items {
		item := &in.Items[i]
		if item.SkuID <= 0 || seen[item.SkuID] {
			return domain.Errorf(domain.CodeInvalidInput, "购物车内容无效")
		}
		seen[item.SkuID] = true
		if item.Quantity < 1 || item.Quantity > maxItemQuantity {
			return domain.Errorf(domain.CodeInvalidInput, "单种商品数量需在 1–%d 之间", maxItemQuantity)
		}
		if len(item.InputValues) > maxInputFields {
			return domain.Errorf(domain.CodeInvalidInput, "填写的资料过多")
		}
		values := make(map[string]string, len(item.InputValues))
		for k, v := range item.InputValues {
			k, v = strings.TrimSpace(k), strings.TrimSpace(v)
			if k == "" || runeLen(k) > 30 || runeLen(v) > maxInputValueRunes || !storable(k) || !storable(v) {
				return domain.Errorf(domain.CodeInvalidInput, "填写的资料过长或包含非法字符")
			}
			values[k] = v
		}
		item.InputValues = values
	}
	// 按规格 id 排序：加锁与扣库存的顺序固定，重叠的购物车不会互相死锁。
	slices.SortFunc(in.Items, func(a, b CheckoutItem) int { return int(a.SkuID) - int(b.SkuID) })
	return nil
}

// fingerprint 概括请求内容：同一幂等键配上不同内容视为冲突，而不是悄悄返回旧订单。
func (s *Service) checkoutFingerprint(in CheckoutInput) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s|%d", in.Email, in.BuyerID)
	for _, item := range in.Items {
		keys := make([]string, 0, len(item.InputValues))
		for k := range item.InputValues {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		fmt.Fprintf(&b, "|%d×%d@%d", item.SkuID, item.Quantity, int64(item.UnitPrice))
		for _, k := range keys {
			fmt.Fprintf(&b, ";%s=%s", strconv.Quote(k), strconv.Quote(item.InputValues[k]))
		}
	}
	return s.Signer.Hash(crypto.PurposeCheckoutKey, "fingerprint:"+b.String())
}

func newOrderNo(now time.Time) (string, error) {
	suffix, err := crypto.NewReadableSecret(10)
	if err != nil {
		return "", err
	}
	return "LS" + now.UTC().Format("060102") + suffix, nil
}

// Checkout 创建订单、锁定库存并向网关发起支付。
//
// 事务内完成订单、库存、回执与待建支付记录的写入；提交后才调用网关，
// 网关结果再在订单行锁下落库。任何一步中断都会留下可被清扫任务识别的中间状态。
func (s *Service) Checkout(ctx context.Context, in CheckoutInput) (CheckoutResult, error) {
	if err := in.normalize(); err != nil {
		return CheckoutResult{}, err
	}
	if err := s.limit(ctx, ruleCheckoutIP, in.ClientIP); err != nil {
		return CheckoutResult{}, err
	}
	keyHash := s.Signer.Hash(crypto.PurposeCheckoutKey, in.IdempotencyKey)
	fingerprint := s.checkoutFingerprint(in)

	// 重放不需要再做人机验证（Turnstile 令牌是一次性的），先查回执。
	if receipt, err := s.queries.GetCheckoutReceipt(ctx, keyHash); err == nil {
		return s.replayCheckout(ctx, receipt, fingerprint)
	} else if !isNoRows(err) {
		return CheckoutResult{}, err
	}

	st, err := s.loadSettings(ctx, s.queries)
	if err != nil {
		return CheckoutResult{}, err
	}
	if err := s.verifyHuman(ctx, st, in.HumanToken, in.ClientIP); err != nil {
		return CheckoutResult{}, err
	}
	gateway, credentialID, err := s.activeGateway(ctx, s.queries, st)
	if err != nil {
		return CheckoutResult{}, err
	}

	// 密码哈希较慢，放在事务之外，不占着行锁做 Argon2。
	password, err := crypto.NewReadableSecret(queryPasswordLength)
	if err != nil {
		return CheckoutResult{}, err
	}
	passwordHash, err := crypto.HashSecret(password)
	if err != nil {
		return CheckoutResult{}, err
	}
	passwordEnc, err := s.Keyring.Encrypt(crypto.FieldReceiptPassword, password)
	if err != nil {
		return CheckoutResult{}, err
	}
	orderNo, err := newOrderNo(s.Now())
	if err != nil {
		return CheckoutResult{}, err
	}

	var (
		replay    *sqlcgen.GetCheckoutReceiptRow
		orderID   uuid.UUID
		paymentID int64
		total     domain.Cents
		names     []string
	)
	err = s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
		if err := q.LockCheckoutKey(ctx, keyHash); err != nil {
			return err
		}
		if receipt, err := q.GetCheckoutReceipt(ctx, keyHash); err == nil {
			replay = &receipt
			return nil
		} else if !isNoRows(err) {
			return err
		}

		skuIDs := make([]int32, len(in.Items))
		for i, item := range in.Items {
			skuIDs[i] = item.SkuID
		}
		productRows, err := q.LockCheckoutProducts(ctx, skuIDs)
		if err != nil {
			return err
		}
		products := make(map[int32]sqlcgen.LockCheckoutProductsRow, len(productRows))
		for _, p := range productRows {
			products[p.ID] = p
		}
		skuRows, err := q.LockCheckoutSkus(ctx, skuIDs)
		if err != nil {
			return err
		}
		skus := make(map[int32]sqlcgen.Sku, len(skuRows))
		for _, sku := range skuRows {
			skus[sku.ID] = sku
		}

		// 先整单校验，再写入：任何一行不满足都不留下半张订单。
		total = 0
		for _, item := range in.Items {
			sku, ok := skus[item.SkuID]
			product := products[sku.ProductID]
			meta := strconv.Itoa(int(item.SkuID))
			if !ok || sku.Status != sqlcgen.CatalogStatusOn || product.Status != sqlcgen.CatalogStatusOn {
				return domain.Errorf(domain.CodeProductUnavailable, "部分商品已下架，请刷新购物车").WithMeta("skuId", meta)
			}
			if domain.Cents(sku.PriceCents) != item.UnitPrice {
				return domain.Errorf(domain.CodePriceChanged, "「%s」的价格已变动，请确认后重新下单", product.Name).WithMeta("skuId", meta)
			}
			required := decodeInputFields(sku.InputFields)
			if len(required) != len(item.InputValues) {
				return domain.Errorf(domain.CodeFieldsChanged, "「%s」需要填写的资料已变动，请重新填写", product.Name).WithMeta("skuId", meta)
			}
			for _, field := range required {
				value, present := item.InputValues[field]
				if !present {
					return domain.Errorf(domain.CodeFieldsChanged, "「%s」需要填写的资料已变动，请重新填写", product.Name).WithMeta("skuId", meta)
				}
				if value == "" {
					return domain.Errorf(domain.CodeInvalidInput, "请填写「%s」的%s", product.Name, field).WithMeta("skuId", meta)
				}
			}
			total += domain.Cents(sku.PriceCents) * domain.Cents(item.Quantity)
		}
		if !total.Settleable() {
			return domain.Errorf(domain.CodeInvalidInput, "订单金额超出可支付范围")
		}

		var buyerID *int32
		if in.BuyerID != 0 {
			buyerID = &in.BuyerID
		}
		orderID, err = q.InsertOrder(ctx, sqlcgen.InsertOrderParams{
			OrderNo: orderNo, Email: in.Email, BuyerID: buyerID, QueryPasswordHash: passwordHash, TotalCents: int64(total),
		})
		if err != nil {
			return err
		}

		for _, item := range in.Items {
			sku := skus[item.SkuID]
			product := products[sku.ProductID]
			values, _ := json.Marshal(item.InputValues)
			itemID, err := q.InsertOrderItem(ctx, sqlcgen.InsertOrderItemParams{
				OrderID: orderID, ProductID: &product.ID, ProductName: product.Name, SkuID: &sku.ID, SkuName: sku.Name,
				SkuCode: sku.Code, FulfillmentType: sku.FulfillmentType, InputValues: values,
				UnitPriceCents: sku.PriceCents, Quantity: int32(item.Quantity),
				LineTotalCents: sku.PriceCents * int64(item.Quantity),
			})
			if err != nil {
				return err
			}
			names = append(names, product.Name)

			reserved := false
			if sku.FulfillmentType == sqlcgen.FulfillmentTypeAuto {
				ids, err := q.ReserveCards(ctx, sqlcgen.ReserveCardsParams{OrderItemID: &itemID, Quantity: int32(item.Quantity), SkuID: sku.ID})
				if err != nil {
					return err
				}
				reserved = len(ids) == item.Quantity
			} else {
				rows, err := q.ReserveManualStock(ctx, sqlcgen.ReserveManualStockParams{Quantity: int32(item.Quantity), ID: sku.ID})
				if err != nil {
					return err
				}
				reserved = rows == 1
			}
			if !reserved {
				return domain.Errorf(domain.CodeOutOfStock, "「%s · %s」库存不足", product.Name, sku.Name).
					WithMeta("skuId", strconv.Itoa(int(sku.ID)))
			}

			// 只在库存「跨过」阈值的那一单告警一次，而不是之后每单都提醒。
			if threshold := int64(st.site.LowStockThreshold); threshold > 0 {
				stock, err := q.GetSkuStock(ctx, sku.ID)
				if err != nil {
					return err
				}
				if remaining := int64(stock.Stock); remaining <= threshold && remaining+int64(item.Quantity) > threshold {
					if err := s.enqueueAlert(ctx, tx, jobs.AlertStockLow, alertStockLow(product.Name, sku.Name, remaining)); err != nil {
						return err
					}
				}
			}
		}

		if err := q.InsertCheckoutReceipt(ctx, sqlcgen.InsertCheckoutReceiptParams{
			CheckoutKeyHash: keyHash, OrderID: orderID, Fingerprint: fingerprint, QueryPasswordEnc: passwordEnc,
			ExpiresAt: s.Now().Add(receiptTTL),
		}); err != nil {
			return err
		}
		paymentID, err = q.InsertPayment(ctx, sqlcgen.InsertPaymentParams{
			OrderID: orderID, Channel: sqlcgen.PaymentChannel(gateway.Channel), GatewayCredentialID: credentialID,
			AmountCents: int64(total),
		})
		return err
	})
	if err != nil {
		return CheckoutResult{}, err
	}
	if replay != nil {
		return s.replayCheckout(ctx, *replay, fingerprint)
	}

	// 事务已提交、库存已锁定，此时才联系网关。
	outcome := s.Adapters[gateway.Channel].Create(ctx, gateway, payment.CreateInput{
		OrderNo:     orderNo,
		Amount:      total,
		Subject:     clip(st.site.SiteName+" · "+strings.Join(names, "、"), 120),
		NotifyURL:   s.notifyURL(gateway.Channel),
		RedirectURL: s.SiteURL + "/pay/" + orderNo,
	})
	// 结果必须落库，即使买家已经断开连接。
	applied, err := s.applyCreateOutcome(context.WithoutCancel(ctx), orderID, paymentID, gateway, outcome)
	if err != nil {
		return CheckoutResult{}, err
	}
	if applied.Status == domain.OrderClosed {
		return CheckoutResult{}, domain.Errorf(domain.CodePaymentUnavailable, "收款通道暂时无法创建支付，请稍后重试").WithMeta("orderNo", orderNo)
	}
	return CheckoutResult{
		OrderNo: orderNo, QueryPassword: password, Status: applied.Status, PaymentURL: applied.PaymentURL,
		ExpiresAt: applied.ExpiresAt, Total: total,
	}, nil
}

// replayCheckout 返回同一幂等键此前创建的订单。
func (s *Service) replayCheckout(ctx context.Context, receipt sqlcgen.GetCheckoutReceiptRow, fingerprint string) (CheckoutResult, error) {
	if receipt.Fingerprint != fingerprint {
		return CheckoutResult{}, domain.Errorf(domain.CodeCheckoutConflict, "该结账请求已用于另一笔订单，请刷新后重新下单")
	}
	if !receipt.Active {
		return CheckoutResult{}, domain.Errorf(domain.CodeReceiptUnavailable, "订单已创建，但查单密码已过期，请通过邮件或账号查看订单").
			WithMeta("orderNo", receipt.OrderNo)
	}
	password, err := s.Keyring.Decrypt(crypto.FieldReceiptPassword, receipt.QueryPasswordEnc)
	if err != nil {
		return CheckoutResult{}, fmt.Errorf("解密结账回执: %w", err)
	}
	order, err := s.queries.GetOrder(ctx, receipt.OrderID)
	if err != nil {
		return CheckoutResult{}, err
	}
	result := CheckoutResult{
		OrderNo: order.OrderNo, QueryPassword: password, Status: domain.OrderStatus(order.Status),
		Total: domain.Cents(order.TotalCents), Replayed: true,
	}
	if order.Status == sqlcgen.OrderStatusAwaitingPayment {
		result.ExpiresAt = order.ExpiresAt
		if pay, err := s.queries.GetCurrentPayment(ctx, order.ID); err == nil {
			result.PaymentURL = deref(pay.PaymentUrl)
		} else if !isNoRows(err) {
			return CheckoutResult{}, err
		}
	}
	return result, nil
}

// createApplied 是建单结果落库后的订单状态。
type createApplied struct {
	Status     domain.OrderStatus
	PaymentURL string
	ExpiresAt  *time.Time
}

// applyCreateOutcome 把网关建单结果写回订单。
//
// 订单此时可能已不在 awaiting_payment_init：回调可能先于建单响应到达（已支付），
// 清扫任务也可能已把它转入待核实。这些情况下只补记网关数据，不改变状态。
func (s *Service) applyCreateOutcome(ctx context.Context, orderID uuid.UUID, paymentID int64, gw payment.Gateway, outcome payment.CreateOutcome) (createApplied, error) {
	var applied createApplied
	apply := func(outcome payment.CreateOutcome) error {
		return s.inTx(ctx, func(tx pgx.Tx, q *sqlcgen.Queries) error {
			order, err := q.LockOrder(ctx, orderID)
			if err != nil {
				return err
			}
			initial := order.Status == sqlcgen.OrderStatusAwaitingPaymentInit
			applied = createApplied{Status: domain.OrderStatus(order.Status)}

			review := func(reason string) error {
				if !initial {
					return nil
				}
				applied.Status = domain.OrderNeedsReview
				return s.markNeedsReview(ctx, tx, q, order, reason)
			}

			switch outcome.Kind {
			case payment.Created:
				expiresAt := outcome.ExpiresAt
				if expiresAt.IsZero() {
					expiresAt = s.Now().Add(payment.NormalizeTimeout(gw.Timeout))
				}
				rows, err := q.SetPaymentCreated(ctx, sqlcgen.SetPaymentCreatedParams{
					ProviderRef: strPtr(outcome.ProviderRef), PaymentUrl: strPtr(outcome.PaymentURL),
					ExpiresAt: &expiresAt, Raw: jsonOrNil(outcome.Raw), ID: paymentID,
				})
				if err != nil {
					return err
				}
				if rows == 0 {
					// 回调已为这笔支付绑定了另一个交易号：两边对不上，交给人工。
					return review("网关返回的交易号与回调不一致")
				}
				if !initial {
					return nil
				}
				if _, err := q.MarkOrderAwaitingPayment(ctx, sqlcgen.MarkOrderAwaitingPaymentParams{ExpiresAt: &expiresAt, ID: orderID}); err != nil {
					return err
				}
				applied = createApplied{Status: domain.OrderAwaitingPayment, PaymentURL: outcome.PaymentURL, ExpiresAt: &expiresAt}
				return nil

			case payment.CreateRejected, payment.CreateClosed:
				if !initial {
					return nil
				}
				if outcome.Kind == payment.CreateClosed && outcome.ProviderRef != "" {
					if _, err := q.BindPaymentRef(ctx, sqlcgen.BindPaymentRefParams{ProviderRef: &outcome.ProviderRef, ID: paymentID}); err != nil {
						return err
					}
				}
				status := sqlcgen.PaymentStatusFailed
				if outcome.Kind == payment.CreateClosed {
					status = sqlcgen.PaymentStatusExpired
				}
				if err := q.SetPaymentStatus(ctx, sqlcgen.SetPaymentStatusParams{Status: status, ID: paymentID}); err != nil {
					return err
				}
				if err := s.closeOrder(ctx, q, order, "收款通道未能创建支付："+clip(outcome.Message, 200)); err != nil {
					return err
				}
				applied.Status = domain.OrderClosed
				return q.DeleteCheckoutReceiptForOrder(ctx, orderID)

			default:
				return review("网关建单结果未知：" + clip(outcome.Message, 200))
			}
		})
	}

	err := apply(outcome)
	if isUniqueViolation(err, "payments_channel_ref_uq") {
		// 网关返回了已属于另一笔支付的交易号，当作结果未知处理。
		err = apply(payment.CreateOutcome{Kind: payment.CreateUnknown, Message: "网关返回了重复的交易号 " + outcome.ProviderRef})
	}
	return applied, err
}

func jsonOrNil(raw json.RawMessage) []byte {
	if len(raw) == 0 || !json.Valid(raw) {
		return nil
	}
	return raw
}

// markNeedsReview 把订单转入待人工核实并告警。调用方须持有订单行锁，
// 且订单处于 awaiting_payment_init 或 cancelling。
func (s *Service) markNeedsReview(ctx context.Context, tx pgx.Tx, q *sqlcgen.Queries, order sqlcgen.Order, reason string) error {
	reason = clip(reason, 300)
	rows, err := q.MarkOrderNeedsReview(ctx, sqlcgen.MarkOrderNeedsReviewParams{ReviewReason: &reason, ID: order.ID})
	if err != nil {
		return err
	}
	if rows == 0 {
		return transitionError(order.Status, domain.OrderNeedsReview)
	}
	return s.enqueueAlert(ctx, tx, jobs.AlertOrderNeedsReview, alertNeedsReview(order.OrderNo, reason))
}

// closeOrder 关闭订单并释放它占用的全部库存。调用方须持有订单行锁，
// 且订单处于 awaiting_payment_init、cancelling 或 needs_review。
func (s *Service) closeOrder(ctx context.Context, q *sqlcgen.Queries, order sqlcgen.Order, reason string) error {
	rows, err := q.MarkOrderClosed(ctx, sqlcgen.MarkOrderClosedParams{CloseReason: strPtr(clip(reason, 300)), ID: order.ID})
	if err != nil {
		return err
	}
	if rows == 0 {
		return transitionError(order.Status, domain.OrderClosed)
	}
	if _, err := q.ReleaseOrderCards(ctx, order.ID); err != nil {
		return err
	}
	manual, err := q.ListManualQuantitiesForOrder(ctx, order.ID)
	if err != nil {
		return err
	}
	for _, m := range manual {
		if m.SkuID == nil {
			continue
		}
		if err := q.ReturnManualStock(ctx, sqlcgen.ReturnManualStockParams{Quantity: m.Quantity, ID: *m.SkuID}); err != nil {
			return err
		}
	}
	return q.ExpireCurrentPayment(ctx, order.ID)
}

// transitionError 在带状态条件的迁移没有命中时给出统一的错误。
func transitionError(from sqlcgen.OrderStatus, to domain.OrderStatus) error {
	return domain.Errorf(domain.CodeInvalidTransition, "订单状态已变化，无法执行该操作（%s → %s）", from, to)
}
