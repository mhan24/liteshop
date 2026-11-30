import { createHash } from "node:crypto";
import { and, asc, eq, exists, inArray, ilike, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/db";
import { cards, categories, products, skus } from "@/db/schema";
import { normalizeHttpUrl } from "@/lib/http-url";
import { isPostgresText } from "@/lib/postgres-text";

export type SkuView = Pick<typeof skus.$inferSelect, "id" | "code" | "name" | "priceCents" | "fulfillmentType" | "inputFields"> & { stock: number };

export interface ProductView {
  id: number;
  slug: string;
  name: string;
  description: string;
  priceCents: number;
  imageUrl: string | null;
  seoDescription: string | null;
  categorySlug: string | null;
  categoryName: string | null;
  stock: number;
  skus: SkuView[];
}

/** 删除会级联到所有规格和卡密，两端均按规格 ID 升序读取。 */
export function productDeletionVersion(editVersion: number, variants: Pick<typeof skus.$inferSelect, "id" | "editVersion">[]) {
  const snapshot = [editVersion, variants.map(sku => [sku.id, sku.editVersion])];
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

const cardStock = db
  .select({ skuId: cards.skuId, count: sql<number>`count(*)::int`.as("card_count") })
  .from(cards).where(eq(cards.status, "available")).groupBy(cards.skuId).as("card_stock");

const availableCards = db.$count(cards, and(eq(cards.skuId, skus.id), eq(cards.status, "available")));

function skuStock(cardCount: SQLWrapper) {
  return sql<number>`case when ${skus.fulfillmentType} = 'manual' then ${skus.manualStock} else coalesce(${cardCount}, 0) end`.mapWith(Number);
}

async function selectProducts(conditions: SQL[]): Promise<ProductView[]> {
  // 全目录按规格汇总一次；有条件时按匹配规格查库存，详情无需扫描整张卡密表。
  const fullCatalog = conditions.length === 0;
  const query = db
    .select({
      product: { id: products.id, name: products.name, slug: products.slug, description: products.description,
        imageUrl: products.imageUrl, seoDescription: products.seoDescription },
      category: { name: categories.name, slug: categories.slug },
      sku: { id: skus.id, code: skus.code, name: skus.name, priceCents: skus.priceCents,
        fulfillmentType: skus.fulfillmentType, inputFields: skus.inputFields },
      stock: skuStock(fullCatalog ? cardStock.count : availableCards),
    })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .innerJoin(skus, eq(skus.productId, products.id));
  const rows = await (fullCatalog ? query.leftJoin(cardStock, eq(cardStock.skuId, skus.id)) : query)
    .where(and(...conditions, eq(products.status, "on"), eq(skus.status, "on")))
    .orderBy(asc(categories.sortOrder), asc(products.id), asc(skus.id));
  const grouped = new Map<number, ProductView>();
  for (const { product, category, sku, stock } of rows) {
    let view = grouped.get(product.id);
    if (!view) {
      view = {
        ...product, imageUrl: normalizeHttpUrl(product.imageUrl),
        categoryName: category?.name ?? null, categorySlug: category?.slug ?? null,
        skus: [], stock: 0, priceCents: 0,
      };
      grouped.set(product.id, view);
    }
    view.skus.push({ ...sku, stock });
    view.stock += stock;
    view.priceCents = view.skus.length === 1 ? sku.priceCents : Math.min(view.priceCents, sku.priceCents);
  }
  return [...grouped.values()];
}

export async function listStoreProducts(filter?: { categorySlug?: string; q?: string }): Promise<ProductView[]> {
  if (!isPostgresText(filter?.categorySlug ?? "") || !isPostgresText(filter?.q ?? "")) return [];
  const conditions: SQL[] = [];
  if (filter?.categorySlug) conditions.push(eq(categories.slug, filter.categorySlug));
  if (filter?.q) {
    const kw = `%${filter.q.replace(/[%_\\]/g, "\\$&")}%`;
    const matchingSku = db.select({ id: skus.id }).from(skus)
      .where(and(eq(skus.productId, products.id), eq(skus.status, "on"), or(ilike(skus.name, kw), ilike(skus.code, kw))));
    conditions.push(or(ilike(products.name, kw), ilike(products.description, kw), exists(matchingSku))!);
  }
  return selectProducts(conditions);
}

export async function listCategories() {
  return db.select().from(categories).orderBy(asc(categories.sortOrder), asc(categories.id));
}

export const getCategoryBySlug = cache(async (slug: string) => {
  if (!isPostgresText(slug)) return null;
  const [category] = await db.select().from(categories).where(eq(categories.slug, slug)).limit(1);
  return category ?? null;
});

export const getProductBySlug = cache(async (slug: string): Promise<ProductView | null> => {
  if (!isPostgresText(slug)) return null;
  const [product] = await selectProducts([eq(products.slug, slug)]);
  return product ?? null;
});

export async function listAllProducts() {
  const rows = await db.select({ product: products, sku: skus }).from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .leftJoin(skus, eq(skus.productId, products.id))
    .orderBy(categories.sortOrder, products.id, skus.id);
  return Array.from(Map.groupBy(rows, row => row.product.id).values(), group => ({
    ...group[0]!.product, skus: group.flatMap(({ sku }) => sku ? [sku] : []),
  }));
}

export async function getCheckoutSkus(ids: number[]) {
  return db.select({
    id: skus.id, name: skus.name, productName: products.name, priceCents: skus.priceCents,
    fulfillmentType: skus.fulfillmentType, inputFields: skus.inputFields,
    stock: skuStock(availableCards),
  }).from(skus).innerJoin(products, eq(products.id, skus.productId))
    .where(and(inArray(skus.id, ids), eq(skus.status, "on"), eq(products.status, "on"))).orderBy(skus.id);
}
