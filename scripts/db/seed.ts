import { scryptSync, randomBytes } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { eq } from "drizzle-orm";
import { admins, cardBatches, cards, categories, products, skus } from "../../src/db/schema";

/**
 * 种子数据（开发/演示）：管理员（env 引导）+ 演示分类/商品/卡密。
 * 支付网关不在这里配置——网关地址与令牌请在后台「设置 · 支付网关」填写。
 * 幂等：存在即跳过。
 */

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt:16384:8:1:${salt.toString("hex")}:${hash.toString("hex")}`;
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("生产环境禁止写入演示库存和开发账号");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("缺少 DATABASE_URL，请指定开发数据库");
  const pool = new Pool({ connectionString: url, max: 1 });
  const db = drizzle(pool);

  try {
    const adminUser = process.env.ADMIN_USER ?? "admin";
    const adminPass = process.env.ADMIN_PASSWORD ?? "admin12345";
    const existing = await db.select().from(admins).where(eq(admins.username, adminUser)).limit(1);
    if (existing.length === 0) {
      await db.insert(admins).values({ username: adminUser, passwordHash: hashPassword(adminPass), role: "owner" });
      console.log(`[seed] 已创建开发管理员 ${adminUser}`);
    }

    let catRows = await db.select().from(categories).where(eq(categories.slug, "demo")).limit(1);
    if (catRows.length === 0) {
      catRows = await db
        .insert(categories)
        .values({ slug: "demo", name: "演示分类", description: "用于本地开发与功能演示的商品分类。", sortOrder: 0 })
        .returning();
    }
    const category = catRows[0]!;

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
    for (const demo of demos) {
      await db.transaction(async (tx) => {
        await tx.insert(products).values({
          categoryId: category.id, slug: demo.slug, name: demo.name, description: demo.description,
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
      });
    }
    console.log("[seed] 完成");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[seed] 失败:", err);
  process.exit(1);
});
