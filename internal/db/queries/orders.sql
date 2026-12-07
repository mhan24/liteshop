-- ============ 结账 ============

-- name: LockCheckoutKey :exec
-- 同一幂等键的并发请求串行化（事务级咨询锁，提交或回滚时自动释放）。
SELECT pg_advisory_xact_lock(hashtextextended(@key_hash::text, 0));

-- name: GetCheckoutReceipt :one
SELECT r.checkout_key_hash, r.order_id, r.fingerprint, r.query_password_enc,
       (r.expires_at > clock_timestamp())::boolean AS active,
       o.order_no, o.email, o.buyer_id
FROM checkout_receipts r JOIN orders o ON o.id = r.order_id
WHERE r.checkout_key_hash = @checkout_key_hash;

-- name: InsertCheckoutReceipt :exec
INSERT INTO checkout_receipts (checkout_key_hash, order_id, fingerprint, query_password_enc, expires_at)
VALUES (@checkout_key_hash, @order_id, @fingerprint, @query_password_enc, @expires_at);

-- name: LockCheckoutProducts :many
-- 先锁商品再锁规格，且各自按 id 升序：多商品购物车以任意顺序重叠也不会死锁。
SELECT p.id, p.name, p.status FROM products p
WHERE p.id IN (SELECT s.product_id FROM skus s WHERE s.id = ANY(@sku_ids::int[]))
ORDER BY p.id
FOR SHARE;

-- name: LockCheckoutSkus :many
SELECT * FROM skus WHERE id = ANY(@sku_ids::int[]) ORDER BY id FOR NO KEY UPDATE;

-- name: InsertOrder :one
INSERT INTO orders (order_no, email, buyer_id, query_password_hash, total_cents)
VALUES (@order_no, @email, sqlc.narg(buyer_id), @query_password_hash, @total_cents)
RETURNING id;

-- name: InsertOrderItem :one
INSERT INTO order_items (order_id, product_id, product_name, sku_id, sku_name, sku_code, fulfillment_type,
                         input_values, unit_price_cents, quantity, line_total_cents)
VALUES (@order_id, @product_id, @product_name, @sku_id, @sku_name, @sku_code, @fulfillment_type,
        @input_values, @unit_price_cents, @quantity, @line_total_cents)
RETURNING id;

-- ============ 订单读取与加锁 ============

-- name: LockOrderByNo :one
SELECT * FROM orders WHERE order_no = @order_no FOR UPDATE;

-- name: LockOrder :one
SELECT * FROM orders WHERE id = @id FOR UPDATE;

-- name: GetOrderByNo :one
SELECT * FROM orders WHERE order_no = @order_no;

-- name: GetOrder :one
SELECT * FROM orders WHERE id = @id;

-- name: GetGuestOrder :one
SELECT id, order_no, query_password_hash FROM orders WHERE order_no = @order_no AND email = @email;

-- name: GetOwnedOrder :one
SELECT id, order_no FROM orders WHERE order_no = @order_no AND buyer_id = @buyer_id;

-- name: ClaimOrder :execrows
-- 认领游客订单：只有尚无归属（或已归属本人）的订单可以认领。
UPDATE orders SET buyer_id = @buyer_id, updated_at = now()
WHERE id = @id AND (buyer_id IS NULL OR buyer_id = @buyer_id);

-- name: ListOrderItems :many
SELECT i.*, d.id AS delivery_id, d.content_enc AS delivery_content_enc, d.created_at AS delivered_at
FROM order_items i LEFT JOIN deliveries d ON d.order_item_id = i.id
WHERE i.order_id = @order_id
ORDER BY i.id;

-- name: ListOrderItemNames :many
SELECT product_name FROM order_items WHERE order_id = @order_id ORDER BY id;

-- name: ListBuyerOrders :many
SELECT o.order_no, o.status, o.total_cents, o.created_at,
       (SELECT string_agg(i.product_name || ' × ' || i.quantity, '、' ORDER BY i.id)
        FROM order_items i WHERE i.order_id = o.id)::text AS summary,
       count(*) OVER () AS total
FROM orders o
WHERE o.buyer_id = @buyer_id
ORDER BY o.created_at DESC, o.id DESC
LIMIT @page_size OFFSET @page_offset;

-- ============ 状态迁移 ============
-- 每条迁移都带上期望的原状态，状态机之外的并发修改会让它影响 0 行。

-- name: MarkOrderAwaitingPayment :execrows
UPDATE orders SET status = 'awaiting_payment', expires_at = @expires_at, version = version + 1, updated_at = now()
WHERE id = @id AND status = 'awaiting_payment_init';

-- name: MarkOrderCancelling :execrows
UPDATE orders SET status = 'cancelling', close_reason = @close_reason, version = version + 1, updated_at = now()
WHERE id = @id AND status = 'awaiting_payment';

-- name: MarkOrderNeedsReview :execrows
UPDATE orders SET status = 'needs_review', review_reason = @review_reason, expires_at = NULL,
                  version = version + 1, updated_at = now()
WHERE id = @id AND status IN ('awaiting_payment_init', 'cancelling');

-- name: MarkOrderPaid :execrows
UPDATE orders SET status = 'paid', paid_at = now(), expires_at = NULL, version = version + 1, updated_at = now()
WHERE id = @id AND status IN ('awaiting_payment_init', 'awaiting_payment', 'cancelling', 'needs_review');

-- name: MarkOrderCompleted :execrows
UPDATE orders SET status = 'completed', completed_at = now(), version = version + 1, updated_at = now()
WHERE id = @id AND status = 'paid';

-- name: MarkOrderClosed :execrows
UPDATE orders SET status = 'closed', closed_at = now(), close_reason = COALESCE(sqlc.narg(close_reason), close_reason),
                  expires_at = NULL, version = version + 1, updated_at = now()
WHERE id = @id AND status IN ('awaiting_payment_init', 'cancelling', 'needs_review');

-- name: UpdateReviewReason :exec
UPDATE orders SET review_reason = @review_reason, updated_at = now() WHERE id = @id AND status = 'needs_review';

-- ============ 定时清扫 ============

-- name: LockExpiredOrders :many
SELECT id, order_no FROM orders
WHERE status = 'awaiting_payment' AND expires_at <= now()
ORDER BY expires_at, id
LIMIT @batch_size
FOR UPDATE SKIP LOCKED;

-- name: LockStalledInitOrders :many
-- 停在建单阶段超过宽限期：进程在调用网关前后中断，网关是否已建单未知。
SELECT id, order_no, total_cents FROM orders
WHERE status = 'awaiting_payment_init' AND created_at < now() - make_interval(secs => @grace_seconds::int)
ORDER BY created_at, id
LIMIT @batch_size
FOR UPDATE SKIP LOCKED;

-- ============ 支付 ============

-- name: InsertPayment :one
INSERT INTO payments (order_id, channel, gateway_credential_id, amount_cents)
VALUES (@order_id, @channel, sqlc.narg(gateway_credential_id), @amount_cents)
RETURNING id;

-- name: GetCurrentPayment :one
SELECT * FROM payments WHERE order_id = @order_id AND is_current;

-- name: GetPayment :one
SELECT * FROM payments WHERE id = @id;

-- name: GetPaymentByRef :one
SELECT * FROM payments WHERE channel = @channel AND provider_ref = @provider_ref;

-- name: FindWebhookPayment :one
-- 回调验签前的候选支付记录：优先匹配交易号，其次是该订单尚未拿到交易号的当前尝试。
SELECT p.id, p.gateway_credential_id
FROM orders o JOIN payments p ON p.order_id = o.id
WHERE o.order_no = @order_no AND p.channel = @channel
  AND (p.provider_ref = @provider_ref OR (p.is_current AND p.provider_ref IS NULL))
ORDER BY (p.provider_ref IS NULL)
LIMIT 1;

-- name: SetPaymentCreated :execrows
-- 回填建单结果。只写入尚未绑定交易号、或已绑定同一交易号的记录。
UPDATE payments
SET provider_ref = @provider_ref, payment_url = @payment_url, expires_at = @expires_at, raw = @raw, updated_at = now()
WHERE id = @id AND (provider_ref IS NULL OR provider_ref = @provider_ref);

-- name: BindPaymentRef :execrows
UPDATE payments SET provider_ref = @provider_ref, updated_at = now()
WHERE id = @id AND (provider_ref IS NULL OR provider_ref = @provider_ref);

-- name: SetPaymentStatus :exec
UPDATE payments SET status = @status, updated_at = now() WHERE id = @id;

-- name: ConfirmPayment :exec
UPDATE payments SET status = 'confirmed', confirmed_at = now(), updated_at = now() WHERE id = @id;

-- name: MarkPaymentLate :exec
UPDATE payments SET status = 'late', confirmed_at = now(), updated_at = now() WHERE id = @id;

-- name: ExpireCurrentPayment :exec
UPDATE payments SET status = 'expired', updated_at = now()
WHERE order_id = @order_id AND is_current AND status = 'pending';

-- name: ReviewLatePayment :one
UPDATE payments
SET reviewed_at = now(), reviewed_by_admin_id = sqlc.narg(reviewed_by_admin_id), review_note = @review_note, updated_at = now()
WHERE id = @id AND status = 'late' AND reviewed_at IS NULL
RETURNING order_id;

-- name: ListOrderPayments :many
SELECT p.*, a.username AS reviewed_by
FROM payments p LEFT JOIN admins a ON a.id = p.reviewed_by_admin_id
WHERE p.order_id = @order_id ORDER BY p.id;

-- ============ 交付 ============

-- name: ListUndeliveredItems :many
SELECT i.id, i.order_id, i.product_name, i.sku_name, i.sku_id, i.quantity, i.fulfillment_type
FROM order_items i
WHERE i.order_id = @order_id AND i.fulfillment_type = @fulfillment_type
  AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_item_id = i.id)
ORDER BY i.sku_id, i.id;

-- name: InsertDelivery :one
INSERT INTO deliveries (order_item_id, order_id, content_enc, delivered_by_admin_id)
VALUES (@order_item_id, @order_id, @content_enc, sqlc.narg(delivered_by_admin_id))
RETURNING id;

-- name: CountDeliveryProgress :one
SELECT count(*)::int AS items,
       count(d.id)::int AS delivered
FROM order_items i LEFT JOIN deliveries d ON d.order_item_id = i.id
WHERE i.order_id = @order_id;

-- name: GetDeliveryForEmail :one
SELECT d.id, d.content_enc, o.order_no, o.email, o.status
FROM deliveries d JOIN orders o ON o.id = d.order_id
WHERE d.id = @id;

-- name: ListOrderDeliveryIDs :many
SELECT id FROM deliveries WHERE order_id = @order_id ORDER BY id;

-- name: GetOrderItemForUpdate :one
SELECT i.* FROM order_items i WHERE i.id = @id AND i.order_id = @order_id FOR UPDATE;

-- name: GetOrderItem :one
SELECT * FROM order_items WHERE id = @id;

-- name: HasDelivery :one
SELECT EXISTS (SELECT 1 FROM deliveries WHERE order_item_id = @order_item_id);

-- name: DeleteCheckoutReceiptForOrder :exec
-- 网关明确拒绝建单后删除回执：买家用同一幂等键重试时会创建新订单，而不是重放这张已关闭的订单。
DELETE FROM checkout_receipts WHERE order_id = @order_id;
