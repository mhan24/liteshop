import { and, asc, eq, exists, inArray, ilike, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { cards, categories, products, skus } from "@/db/schema";

export type SkuView = Pick<typeof skus.$inferSelect, "id" | "code" | "name" | "priceCents" | "status" | "fulfillmentType" | "inputFields"> & { stock: number; editVersion?: number };

export interface ProductView {
  id: number;
  slug: string;
  name: string;
  description: string;
  priceCents: number;
  status: "on" | "off";
  imageUrl: string | null;
  seoDescription: string | null;
  categoryId: number | null;
  categorySlug: string | null;
  categoryName: string | null;
  inStock: boolean;
  stock: number;
  skus: SkuView[];
}

const cardStock = db
  .select({ skuId: cards.skuId, count: sql<number>`count(*)::int`.as("card_count") })
  .from(cards).where(eq(cards.status, "available")).groupBy(cards.skuId).as("card_stock");

async function selectProducts(conditions: SQL[], includeUnlisted = false): Promise<ProductView[]> {
  const rows = await db
    .select({ product: products, category: categories, sku: skus, cardCount: cardStock.count })
    .from(products)
    .leftJoin(categories, eq(categories.id, products.categoryId))
    .leftJoin(skus, eq(skus.productId, products.id))
    .leftJoin(cardStock, eq(cardStock.skuId, skus.id))
    .where(and(...conditions, ...(includeUnlisted ? [] : [eq(products.status, "on"), eq(skus.status, "on")])))
    .orderBy(asc(categories.sortOrder), asc(products.id), asc(skus.id));
  const grouped = new Map<number, ProductView>();
  for (const { product, category, sku, cardCount } of rows) {
    let view = grouped.get(product.id);
    if (!view) {
      view = {
        ...product, categoryName: category?.name ?? null, categorySlug: category?.slug ?? null,
        skus: [], stock: 0, inStock: false, priceCents: 0,
      };
      grouped.set(product.id, view);
    }
    if (!sku) continue;
    const stock = sku.fulfillmentType === "manual" ? sku.manualStock : Number(cardCount ?? 0);
    view.skus.push({ id: sku.id, code: sku.code, name: sku.name, priceCents: sku.priceCents,
      status: sku.status, fulfillmentType: sku.fulfillmentType, inputFields: sku.inputFields, stock, ...(includeUnlisted && { editVersion: sku.editVersion }) });
    view.stock += stock;
    view.inStock ||= stock > 0;
    view.priceCents = view.skus.length === 1 ? sku.priceCents : Math.min(view.priceCents, sku.priceCents);
  }
  return [...grouped.values()];
}

export async function listStoreProducts(filter?: { categorySlug?: string; q?: string }): Promise<ProductView[]> {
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

export async function getCategoryBySlug(slug: string) {
  const [category] = await db.select().from(categories).where(eq(categories.slug, slug)).limit(1);
  return category ?? null;
}

export async function getProductBySlug(slug: string): Promise<ProductView | null> {
  const [product] = await selectProducts([eq(products.slug, slug)]);
  return product ?? null;
}

export async function listAllProducts(): Promise<ProductView[]> {
  return selectProducts([], true);
}

export async function getCheckoutSkus(ids: number[]) {
  const products = await selectProducts([inArray(skus.id, ids)]);
  return products.flatMap((product) => product.skus.map((sku) => ({
    ...sku, slug: product.slug, productName: product.name,
  })));
}
