-- ============ 分类 ============

-- name: ListCategories :many
SELECT * FROM categories ORDER BY sort_order, id;

-- name: GetCategory :one
SELECT * FROM categories WHERE id = @id;

-- name: InsertCategory :one
INSERT INTO categories (slug, name, description, sort_order)
VALUES (@slug, @name, @description, @sort_order)
RETURNING *;

-- name: UpdateCategory :one
UPDATE categories
SET slug = @slug, name = @name, description = @description, sort_order = @sort_order,
    version = version + 1, updated_at = now()
WHERE id = @id AND version = @version
RETURNING *;

-- name: DeleteCategory :one
DELETE FROM categories WHERE id = @id AND version = @version RETURNING id;

-- name: DetachCategoryProducts :exec
UPDATE products SET category_id = NULL, version = version + 1, updated_at = now() WHERE category_id = @category_id;

-- ============ 商品 ============

-- name: ListStoreSkus :many
-- 前台目录：只含上架商品的上架规格，连同实时可售库存。
SELECT p.id AS product_id, p.slug, p.name AS product_name, p.description, p.image_url,
       c.slug AS category_slug, c.name AS category_name,
       s.id AS sku_id, s.code, s.name AS sku_name, s.price_cents, s.fulfillment_type, s.input_fields,
       (CASE WHEN s.fulfillment_type = 'manual' THEN s.manual_stock
             ELSE (SELECT count(*) FROM cards k WHERE k.sku_id = s.id AND k.status = 'available') END)::int AS stock
FROM products p
JOIN skus s ON s.product_id = p.id AND s.status = 'on'
LEFT JOIN categories c ON c.id = p.category_id
WHERE p.status = 'on'
  AND (sqlc.narg(product_slug)::text IS NULL OR p.slug = sqlc.narg(product_slug))
  AND (sqlc.narg(category_slug)::text IS NULL OR c.slug = sqlc.narg(category_slug))
  AND (sqlc.narg(keyword)::text IS NULL
       OR p.name ILIKE sqlc.narg(keyword) OR p.description ILIKE sqlc.narg(keyword)
       OR EXISTS (SELECT 1 FROM skus m WHERE m.product_id = p.id AND m.status = 'on'
                  AND (m.name ILIKE sqlc.narg(keyword) OR m.code ILIKE sqlc.narg(keyword))))
ORDER BY c.sort_order NULLS LAST, p.sort_order, p.id, s.sort_order, s.id;

-- name: GetQuoteSkus :many
-- 购物车报价：返回仍可购买的规格及其最新价格与库存。
SELECT s.id, s.name AS sku_name, p.name AS product_name, p.slug AS product_slug, s.price_cents,
       s.fulfillment_type, s.input_fields,
       (CASE WHEN s.fulfillment_type = 'manual' THEN s.manual_stock
             ELSE (SELECT count(*) FROM cards k WHERE k.sku_id = s.id AND k.status = 'available') END)::int AS stock
FROM skus s JOIN products p ON p.id = s.product_id
WHERE s.id = ANY(@ids::int[]) AND s.status = 'on' AND p.status = 'on'
ORDER BY s.id;

-- name: ListAdminProducts :many
SELECT p.*, c.name AS category_name,
       (SELECT count(*) FROM skus s WHERE s.product_id = p.id)::int AS sku_count,
       COALESCE((SELECT min(s.price_cents) FROM skus s WHERE s.product_id = p.id), 0)::bigint AS min_price_cents,
       count(*) OVER () AS total
FROM products p LEFT JOIN categories c ON c.id = p.category_id
WHERE (sqlc.narg(category_id)::int IS NULL OR p.category_id = sqlc.narg(category_id))
  AND (sqlc.narg(status)::catalog_status IS NULL OR p.status = sqlc.narg(status))
  AND (sqlc.narg(keyword)::text IS NULL OR p.name ILIKE sqlc.narg(keyword) OR p.slug ILIKE sqlc.narg(keyword)
       OR EXISTS (SELECT 1 FROM skus m WHERE m.product_id = p.id
                  AND (m.name ILIKE sqlc.narg(keyword) OR m.code ILIKE sqlc.narg(keyword))))
ORDER BY p.sort_order, p.id DESC
LIMIT @page_size OFFSET @page_offset;

-- name: GetProduct :one
SELECT * FROM products WHERE id = @id;

-- name: LockProduct :one
SELECT * FROM products WHERE id = @id FOR UPDATE;

-- name: InsertProduct :one
INSERT INTO products (category_id, slug, name, description, status, image_url, sort_order)
VALUES (sqlc.narg(category_id), @slug, @name, @description, @status, sqlc.narg(image_url), @sort_order)
RETURNING *;

-- name: UpdateProduct :one
UPDATE products
SET category_id = sqlc.narg(category_id), slug = @slug, name = @name, description = @description,
    status = @status, image_url = sqlc.narg(image_url), sort_order = @sort_order,
    version = version + 1, updated_at = now()
WHERE id = @id AND version = @version
RETURNING *;

-- name: DeleteProduct :exec
DELETE FROM products WHERE id = @id;

-- ============ 规格 ============

-- name: ListProductSkus :many
SELECT s.*,
       (SELECT count(*) FROM cards k WHERE k.sku_id = s.id AND k.status = 'available')::int AS available_cards
FROM skus s WHERE s.product_id = @product_id ORDER BY s.sort_order, s.id;

-- name: GetSku :one
SELECT * FROM skus WHERE id = @id;

-- name: LockSku :one
SELECT * FROM skus WHERE id = @id FOR NO KEY UPDATE;

-- name: LockProductSkus :many
SELECT id, version FROM skus WHERE product_id = @product_id ORDER BY id FOR NO KEY UPDATE;

-- name: InsertSku :one
INSERT INTO skus (product_id, code, name, price_cents, status, fulfillment_type, manual_stock, input_fields, sort_order)
VALUES (@product_id, @code, @name, @price_cents, @status, @fulfillment_type, @manual_stock, @input_fields, @sort_order)
RETURNING *;

-- name: UpdateSku :one
-- 交付方式创建后不可更改：自动与人工规格的库存来源不同，中途切换会让在途订单失去库存依据。
UPDATE skus
SET code = @code, name = @name, price_cents = @price_cents, status = @status,
    input_fields = @input_fields, sort_order = @sort_order, version = version + 1, updated_at = now()
WHERE id = @id AND version = @version
RETURNING *;

-- name: AdjustManualStock :one
UPDATE skus SET manual_stock = manual_stock + @delta::int, version = version + 1, updated_at = now()
WHERE id = @id AND version = @version AND fulfillment_type = 'manual' AND manual_stock + @delta::int >= 0
RETURNING *;

-- name: BumpSkuVersion :exec
UPDATE skus SET version = version + 1, updated_at = now() WHERE id = @id;

-- name: DeleteSku :exec
DELETE FROM skus WHERE id = @id;

-- name: DeleteProductSkus :exec
DELETE FROM skus WHERE product_id = @product_id;

-- name: CountHeldCardsForSkus :one
-- 已锁定或已售出的卡密是订单的交付依据，所属规格不能删除。
SELECT count(*) FILTER (WHERE status = 'sold')::int AS sold,
       count(*) FILTER (WHERE status = 'reserved')::int AS reserved
FROM cards WHERE sku_id = ANY(@sku_ids::int[]);

-- name: CountOpenOrderItemsForSkus :one
-- 未终结的订单可能仍需要该规格补货发卡或归还人工库存。
SELECT count(*)::int FROM order_items i JOIN orders o ON o.id = i.order_id
WHERE i.sku_id = ANY(@sku_ids::int[]) AND o.status NOT IN ('completed', 'closed');

-- name: DeleteAvailableCardsForSkus :execrows
DELETE FROM cards WHERE sku_id = ANY(@sku_ids::int[]) AND status = 'available';

-- name: DeleteBatchesForSkus :exec
DELETE FROM card_batches WHERE sku_id = ANY(@sku_ids::int[]);
