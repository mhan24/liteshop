import type { MetadataRoute } from "next";
import { and, eq, exists } from "drizzle-orm";
import { db } from "@/db";
import { categories, products, skus } from "@/db/schema";
import { getSiteUrl } from "@/server/settings";

export const dynamic = "force-dynamic";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const listedSku = db.select({ id: skus.id }).from(skus)
    .where(and(eq(skus.productId, products.id), eq(skus.status, "on")));
  const [base, categoryRows, productRows] = await Promise.all([
    getSiteUrl(),
    db.select({ slug: categories.slug }).from(categories).orderBy(categories.sortOrder, categories.id),
    db.select({ slug: products.slug }).from(products)
      .where(and(eq(products.status, "on"), exists(listedSku))).orderBy(products.id),
  ]);
  return [
    { url: `${base}/`, changeFrequency: "daily", priority: 1 },
    ...categoryRows.map((c) => ({
      url: `${base}/category/${c.slug}`,
      changeFrequency: "weekly" as const,
      priority: 0.6,
    })),
    ...productRows.map((p) => ({
      url: `${base}/products/${p.slug}`,
      changeFrequency: "weekly" as const,
      priority: 0.8,
    })),
  ];
}
