-- name: ReserveCards :many
-- 为订单行锁定恰好 @quantity 张卡密；可用数量不足时一张也不锁（不会留下部分锁定）。
WITH picked AS (
    SELECT k.id FROM cards k
    WHERE k.sku_id = @sku_id AND k.status = 'available'
    ORDER BY k.id
    LIMIT @quantity::int
    FOR UPDATE SKIP LOCKED
)
UPDATE cards SET status = 'reserved', order_item_id = @order_item_id
WHERE id IN (SELECT id FROM picked) AND (SELECT count(*) FROM picked) = @quantity::int
RETURNING id;

-- name: LockReservedCards :many
SELECT id, content_enc FROM cards
WHERE order_item_id = @order_item_id AND status = 'reserved'
ORDER BY id
FOR UPDATE;

-- name: SellCards :execrows
UPDATE cards SET status = 'sold', sold_at = now()
WHERE id = ANY(@ids::bigint[]) AND status = 'reserved';

-- name: ReleaseOrderCards :execrows
UPDATE cards SET status = 'available', order_item_id = NULL
WHERE status = 'reserved' AND order_item_id IN (SELECT i.id FROM order_items i WHERE i.order_id = @order_id);

-- name: ReserveManualStock :execrows
UPDATE skus SET manual_stock = manual_stock - @quantity::int
WHERE id = @id AND fulfillment_type = 'manual' AND manual_stock >= @quantity::int;

-- name: ListManualQuantitiesForOrder :many
-- 关单归还人工库存：按规格汇总并按 id 升序，多个订单并发关闭时加锁顺序一致。
SELECT i.sku_id, sum(i.quantity)::int AS quantity
FROM order_items i
WHERE i.order_id = @order_id AND i.fulfillment_type = 'manual' AND i.sku_id IS NOT NULL
GROUP BY i.sku_id ORDER BY i.sku_id;

-- name: ReturnManualStock :exec
UPDATE skus SET manual_stock = manual_stock + @quantity::int WHERE id = @id;

-- name: GetSkuStock :one
SELECT s.id, s.code, s.fulfillment_type,
       (CASE WHEN s.fulfillment_type = 'manual' THEN s.manual_stock
             ELSE (SELECT count(*) FROM cards k WHERE k.sku_id = s.id AND k.status = 'available') END)::int AS stock
FROM skus s WHERE s.id = @id;

-- name: ListExistingCardHashes :many
SELECT content_hash FROM cards WHERE sku_id = @sku_id AND content_hash = ANY(@hashes::text[]);

-- name: InsertCardBatch :one
INSERT INTO card_batches (sku_id, label, imported_count, created_by_admin_id)
VALUES (@sku_id, @label, @imported_count, sqlc.narg(created_by_admin_id))
RETURNING id;

-- name: InsertCards :execrows
INSERT INTO cards (sku_id, batch_id, content_hash, content_enc)
SELECT @sku_id::int, @batch_id::int, h.v, c.v
FROM unnest(@hashes::text[]) WITH ORDINALITY AS h(v, ord)
JOIN unnest(@contents::text[]) WITH ORDINALITY AS c(v, ord) USING (ord)
ORDER BY ord;

-- name: ListCardStock :many
-- 库存概览：每个自动发卡规格的可售 / 锁定 / 已售数量。
SELECT s.id AS sku_id, s.code, s.name AS sku_name, s.status AS sku_status,
       p.id AS product_id, p.name AS product_name, p.status AS product_status,
       count(k.id) FILTER (WHERE k.status = 'available')::int AS available,
       count(k.id) FILTER (WHERE k.status = 'reserved')::int AS reserved,
       count(k.id) FILTER (WHERE k.status = 'sold')::int AS sold
FROM skus s
JOIN products p ON p.id = s.product_id
LEFT JOIN cards k ON k.sku_id = s.id
WHERE s.fulfillment_type = 'auto'
GROUP BY p.id, s.id
ORDER BY p.sort_order, p.id, s.sort_order, s.id;

-- name: ListCardBatches :many
SELECT b.id, b.sku_id, b.label, b.imported_count, b.created_at,
       s.code AS sku_code, s.name AS sku_name, p.name AS product_name,
       count(k.id) FILTER (WHERE k.status = 'available')::int AS available,
       count(k.id) FILTER (WHERE k.status = 'reserved')::int AS reserved,
       count(k.id) FILTER (WHERE k.status = 'sold')::int AS sold,
       count(*) OVER () AS total
FROM card_batches b
JOIN skus s ON s.id = b.sku_id
JOIN products p ON p.id = s.product_id
LEFT JOIN cards k ON k.batch_id = b.id
WHERE (sqlc.narg(sku_id)::int IS NULL OR b.sku_id = sqlc.narg(sku_id))
GROUP BY b.id, s.id, p.id
ORDER BY b.id DESC
LIMIT @page_size OFFSET @page_offset;

-- name: ListCards :many
SELECT k.id, k.sku_id, k.batch_id, k.content_enc, k.status, k.sold_at, k.created_at,
       b.label AS batch_label, s.code AS sku_code, s.name AS sku_name,
       o.order_no,
       count(*) OVER () AS total
FROM cards k
JOIN card_batches b ON b.id = k.batch_id
JOIN skus s ON s.id = k.sku_id
LEFT JOIN order_items i ON i.id = k.order_item_id
LEFT JOIN orders o ON o.id = i.order_id
WHERE (sqlc.narg(sku_id)::int IS NULL OR k.sku_id = sqlc.narg(sku_id))
  AND (sqlc.narg(batch_id)::int IS NULL OR k.batch_id = sqlc.narg(batch_id))
  AND (sqlc.narg(status)::card_status IS NULL OR k.status = sqlc.narg(status))
ORDER BY k.id DESC
LIMIT @page_size OFFSET @page_offset;

-- name: DeleteAvailableCards :many
-- 只能删除可售状态的卡密：锁定中的属于待付订单，已售的是交付凭据。
DELETE FROM cards WHERE id = ANY(@ids::bigint[]) AND status = 'available' RETURNING id, sku_id;
