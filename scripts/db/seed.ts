import { localDatabaseUrl } from "./local-database.mjs";
import { hashPassword } from "../../src/lib/admin-password";
import { errorCategory } from "../../src/lib/error-category";
import { bootstrapOwner } from "../../src/server/bootstrap-owner";
import { drizzle } from "drizzle-orm/node-postgres";
import { DatabaseError, Pool } from "pg";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { cardBatches, cards, categories, products, skus } from "../../src/db/schema";

/**
 * 种子数据（开发/演示）：管理员（env 引导）+ 演示分类/商品/卡密。
 * 支付网关不在这里配置——网关地址与令牌请在后台「设置 · 支付网关」填写。
 * 幂等：存在即跳过。
 */

const demos = [
  {
    slug: "demo-card-basic", name: "演示卡密", description: "选择面额，模拟付款后可在订单中查看测试卡密。",
    variants: [
      { code: "DEMO-BASIC", name: "基础版", price: 100, count: 10, manual: false },
      { code: "DEMO-PRO", name: "专业版", price: 500, count: 5, manual: false },
    ],
  },
  {
    slug: "demo-service", name: "演示人工服务", description: "下单时填写服务账号，管理员收到付款后填写交付结果。",
    variants: [{ code: "DEMO-SERVICE", name: "标准服务", price: 300, count: 10, manual: true }],
  },
];

async function main() {
  if (process.argv.length > 2) {
    console.error("用法：npm run db:seed");
    process.exitCode = 2;
    return;
  }
  const pool = new Pool({ connectionString: localDatabaseUrl(), max: 1 });
  const db = drizzle(pool);

  try {
    await db.transaction(async (tx) => {
      await bootstrapOwner(tx, process.env.ADMIN_USER ?? "admin", () => {
        const password = process.env.ADMIN_PASSWORD;
        if (!password) throw new Error("请设置 ADMIN_PASSWORD 后创建开发管理员");
        return hashPassword(password);
      });

      await tx.insert(categories).values({
        slug: "demo", name: "演示分类", description: "用于本地开发与功能演示的商品分类。", sortOrder: 0,
      }).onConflictDoNothing();
      const [category] = await tx.select({ id: categories.id }).from(categories).where(eq(categories.slug, "demo"));

      for (const demo of demos) {
        await tx.insert(products).values({
          categoryId: category!.id, slug: demo.slug, name: demo.name, description: demo.description,
        }).onConflictDoNothing();
        const [product] = await tx.select({id: products.id}).from(products).where(eq(products.slug, demo.slug));
        for (const variant of demo.variants) {
          const [created] = await tx.insert(skus).values({
            code: variant.code, productId: product!.id, name: variant.name, priceCents: variant.price,
            fulfillmentType: variant.manual ? "manual" : "auto",
            manualStock: variant.manual ? variant.count : 0, inputFields: variant.manual ? ["服务账号"] : [],
          }).onConflictDoNothing().returning({id: skus.id});
          if (!created || variant.manual) continue;
          const [batch] = await tx.insert(cardBatches).values({ skuId: created.id, label: "演示批次" })
            .returning({ id: cardBatches.id });
          await tx.insert(cards).values(Array.from({length: variant.count}, (_, index) => ({
            skuId: created.id, batchId: batch!.id, content: `${variant.code}-${index + 1}`,
          })));
        }
      }
    });
    console.log("[seed] 完成");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  const databaseError = err instanceof DrizzleQueryError || err instanceof DatabaseError;
  console.error("[seed] 失败:", databaseError ? errorCategory(err) : err instanceof Error ? err.message : "未知错误");
  process.exit(1);
});
