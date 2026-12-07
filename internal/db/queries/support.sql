-- name: GetLatestCaseForItem :one
SELECT id, status FROM support_cases WHERE order_item_id = @order_item_id ORDER BY id DESC LIMIT 1;

-- name: InsertSupportCase :one
INSERT INTO support_cases (order_item_id, reason) VALUES (@order_item_id, @reason) RETURNING *;

-- name: LockSupportCase :one
SELECT * FROM support_cases WHERE id = @id FOR UPDATE;

-- name: TouchSupportCase :execrows
UPDATE support_cases SET version = version + 1, updated_at = now() WHERE id = @id AND version = @version;

-- name: CloseSupportCase :execrows
UPDATE support_cases
SET status = 'closed', closed_at = now(), resolution = @resolution, version = version + 1, updated_at = now()
WHERE id = @id AND version = @version AND status = 'open';

-- name: InsertSupportEvent :one
INSERT INTO support_events (case_id, action, actor_admin_id, actor_name, message, content_enc)
VALUES (@case_id, @action, sqlc.narg(actor_admin_id), @actor_name, @message, sqlc.narg(content_enc))
RETURNING id;

-- name: ListCasesForOrder :many
SELECT c.* FROM support_cases c JOIN order_items i ON i.id = c.order_item_id
WHERE i.order_id = @order_id ORDER BY c.id;

-- name: ListEventsForCases :many
SELECT * FROM support_events WHERE case_id = ANY(@case_ids::bigint[]) ORDER BY id;

-- name: ListWorkbenchCases :many
SELECT c.*, i.product_name, i.sku_name, i.quantity, i.line_total_cents, i.order_id,
       o.order_no, o.email, o.status AS order_status,
       count(*) OVER () AS total
FROM support_cases c
JOIN order_items i ON i.id = c.order_item_id
JOIN orders o ON o.id = i.order_id
WHERE c.status = @status
ORDER BY c.id DESC
LIMIT @page_size OFFSET @page_offset;

-- name: GetWorkbenchCase :one
SELECT c.*, i.product_name, i.sku_name, i.quantity, i.line_total_cents, i.order_id,
       o.order_no, o.email, o.status AS order_status
FROM support_cases c
JOIN order_items i ON i.id = c.order_item_id
JOIN orders o ON o.id = i.order_id
WHERE c.id = @id;

-- name: ListManualQueue :many
-- 待人工交付：已付款订单中尚无交付记录的人工规格，按付款时间先后排队。
SELECT i.id AS item_id, i.product_name, i.sku_name, i.quantity, i.input_values, i.line_total_cents,
       o.order_no, o.email, o.paid_at, o.version AS order_version,
       count(*) OVER () AS total
FROM order_items i JOIN orders o ON o.id = i.order_id
WHERE o.status = 'paid' AND i.fulfillment_type = 'manual'
  AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_item_id = i.id)
ORDER BY o.paid_at, i.id
LIMIT @page_size OFFSET @page_offset;

-- ============ 退款 ============

-- name: InsertRefund :one
INSERT INTO refunds (order_id, order_item_id, payment_id, support_case_id, amount_cents, external_ref, reason,
                     recorded_by_admin_id, recorded_by_name)
VALUES (@order_id, sqlc.narg(order_item_id), sqlc.narg(payment_id), sqlc.narg(support_case_id), @amount_cents,
        @external_ref, @reason, sqlc.narg(recorded_by_admin_id), @recorded_by_name)
ON CONFLICT (external_ref) DO NOTHING
RETURNING id;

-- name: SumRefunds :one
-- 订单已退金额分三个口径：整单（不含迟到款退回）、指定订单行、指定支付记录。
SELECT COALESCE(sum(amount_cents) FILTER (WHERE payment_id IS NULL), 0)::bigint AS order_total,
       COALESCE(sum(amount_cents) FILTER (WHERE payment_id IS NULL AND order_item_id = sqlc.narg(order_item_id)), 0)::bigint AS item_total,
       COALESCE(sum(amount_cents) FILTER (WHERE payment_id = sqlc.narg(payment_id)), 0)::bigint AS payment_total
FROM refunds WHERE order_id = @order_id;

-- name: ListOrderRefunds :many
SELECT * FROM refunds WHERE order_id = @order_id ORDER BY id;

-- name: ListRefundsForCases :many
SELECT * FROM refunds WHERE support_case_id = ANY(@case_ids::bigint[]) ORDER BY id;
