-- name: ListAdminOrders :many
-- 订单列表：按订单号 / 买家邮箱 / 网关交易号搜索，按状态或异常筛选。
SELECT o.id, o.order_no, o.email, o.status, o.total_cents, o.created_at, o.paid_at, o.review_reason,
       (SELECT string_agg(i.product_name || ' × ' || i.quantity, '、' ORDER BY i.id)
        FROM order_items i WHERE i.order_id = o.id)::text AS summary,
       EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status = 'late' AND p.reviewed_at IS NULL) AS has_late_payment,
       (o.status = 'paid' AND EXISTS (
            SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.fulfillment_type = 'auto'
              AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_item_id = i.id)))::boolean AS short_stock,
       count(*) OVER () AS total
FROM orders o
WHERE (sqlc.narg(status)::order_status IS NULL OR o.status = sqlc.narg(status))
  AND (sqlc.narg(keyword)::text IS NULL
       OR o.order_no ILIKE sqlc.narg(keyword) OR o.email ILIKE sqlc.narg(keyword)
       OR EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.provider_ref ILIKE sqlc.narg(keyword)))
  AND (NOT @only_review::boolean OR o.status = 'needs_review'
       OR EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status = 'late' AND p.reviewed_at IS NULL))
  AND (NOT @only_short_stock::boolean OR (o.status = 'paid' AND EXISTS (
            SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.fulfillment_type = 'auto'
              AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_item_id = i.id))))
ORDER BY o.created_at DESC, o.id DESC
LIMIT @page_size OFFSET @page_offset;

-- name: ListRecentOrders :many
SELECT o.order_no, o.email, o.status, o.total_cents, o.created_at
FROM orders o ORDER BY o.created_at DESC, o.id DESC LIMIT @row_limit;

-- name: GetDashboardCounts :one
SELECT
    (SELECT count(*) FROM orders o WHERE o.paid_at >= @since)::int AS paid_orders,
    (SELECT COALESCE(sum(o.total_cents), 0) FROM orders o WHERE o.paid_at >= @since)::bigint AS paid_cents,
    (SELECT count(*) FROM order_items i JOIN orders o ON o.id = i.order_id
       WHERE o.status = 'paid' AND i.fulfillment_type = 'manual'
         AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_item_id = i.id))::int AS manual_pending,
    (SELECT count(*) FROM support_cases c WHERE c.status = 'open')::int AS open_cases,
    (SELECT count(*) FROM orders o WHERE o.status = 'needs_review')::int AS needs_review,
    (SELECT count(*) FROM payments p WHERE p.status = 'late' AND p.reviewed_at IS NULL)::int AS late_payments,
    (SELECT count(*) FROM orders o WHERE o.status = 'paid' AND EXISTS (
        SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.fulfillment_type = 'auto'
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.order_item_id = i.id)))::int AS short_stock;

-- name: ListLowStockSkus :many
SELECT s.id AS sku_id, s.code, s.name AS sku_name, p.name AS product_name, s.fulfillment_type,
       (CASE WHEN s.fulfillment_type = 'manual' THEN s.manual_stock
             ELSE (SELECT count(*) FROM cards k WHERE k.sku_id = s.id AND k.status = 'available') END)::int AS stock
FROM skus s JOIN products p ON p.id = s.product_id
WHERE s.status = 'on' AND p.status = 'on'
  AND (CASE WHEN s.fulfillment_type = 'manual' THEN s.manual_stock
            ELSE (SELECT count(*) FROM cards k WHERE k.sku_id = s.id AND k.status = 'available') END) < @threshold::int
ORDER BY stock, s.id
LIMIT @row_limit;

-- ============ 过期数据清理（每次至多删除一批） ============

-- name: PurgeAdminSessions :execrows
DELETE FROM admin_sessions WHERE token_hash IN (
    SELECT s.token_hash FROM admin_sessions s WHERE s.expires_at < now() LIMIT @batch_size);

-- name: PurgeBuyerSessions :execrows
DELETE FROM buyer_sessions WHERE token_hash IN (
    SELECT s.token_hash FROM buyer_sessions s WHERE s.expires_at < now() LIMIT @batch_size);

-- name: PurgeBuyerChallenges :execrows
DELETE FROM buyer_challenges WHERE (email, purpose) IN (
    SELECT c.email, c.purpose FROM buyer_challenges c WHERE c.expires_at < now() LIMIT @batch_size);

-- name: PurgeCheckoutReceipts :execrows
DELETE FROM checkout_receipts WHERE checkout_key_hash IN (
    SELECT r.checkout_key_hash FROM checkout_receipts r WHERE r.expires_at < now() LIMIT @batch_size);

-- name: PurgeNotifyLogs :execrows
DELETE FROM notify_logs WHERE id IN (
    SELECT n.id FROM notify_logs n WHERE n.created_at < @before ORDER BY n.created_at LIMIT @batch_size);

-- name: PurgeAuditLogs :execrows
DELETE FROM audit_logs WHERE id IN (
    SELECT a.id FROM audit_logs a WHERE a.created_at < @before ORDER BY a.created_at LIMIT @batch_size);
