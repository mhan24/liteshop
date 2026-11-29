import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { encryptSecret } from "@/lib/secret-box";
import { createProductAction, deleteCategoryAction, deleteProductAction, importCardsAction, saveSkuAction, saveSmtpAction, updateProductAction } from "@/actions/admin";
import { getConfig, getSmtpConfig, updateConfig } from "@/server/settings";
import { admins, cardBatches, cards, orderItems, orders, products, skus } from "@/db/schema";
import {
  changeAdminCredentials,
  createSessionCookie,
  getAdminSession,
  hashPassword,
  loginAdmin,
  verifyPassword,
  csrfToken,
  ensureAdminBootstrapped,
} from "@/server/admin-auth";
import { resetDb, seedAutoProduct } from "../helpers";

// loginAdmin 内部读取请求头（限速 IP）；测试环境模拟空请求头
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
const cookiesJar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => ({ value: cookiesJar.get(name) }),
    set: (name: string, value: string) => cookiesJar.set(name, value),
    delete: (name: string) => cookiesJar.delete(name),
  }),
}));

/** 管理员鉴权：scrypt 密码、引导、限速、无状态 CSRF 令牌 */
describe("管理员鉴权", () => {
  beforeEach(async () => {
    cookiesJar.clear();
    await resetDb();
    await db.insert(admins).values({ username: "admin", role: "owner", passwordHash: hashPassword("super-secret-1") });
  });

  it("scrypt 哈希可验证，错密码拒绝", () => {
    const hash = hashPassword("super-secret-1");
    expect(verifyPassword("super-secret-1", hash)).toBe(true);
    expect(verifyPassword("wrong-password", hash)).toBe(false);
    expect(verifyPassword("super-secret-1", "garbage")).toBe(false);
    expect(verifyPassword("super-secret-1", hash.slice(0, -1))).toBe(false);
    expect(verifyPassword("super-secret-1", hash.replace(/:[^:]+$/, ":"))).toBe(false);
  });

  it("表为空且未配置 env 哈希时不引导", async () => {
    await resetDb();
    await ensureAdminBootstrapped();
    const rows = await db.select().from(admins);
    expect(rows).toHaveLength(0);
  });

  it("错误密码连续失败触发限速（锁定中正确密码也拒绝）", async () => {
    const username = "ratelimit-admin";
    await db.insert(admins).values({ username, passwordHash: hashPassword("right-password") });
    for (let i = 0; i < 5; i++) {
      const r = await loginAdmin(username, "wrong-password");
      expect(r).toBeNull();
    }
    const blocked = await loginAdmin(username, "right-password");
    expect(blocked).toBeNull();
  });

  it("正确密码登录成功并返回会话", async () => {
    const session = await loginAdmin("admin", "super-secret-1");
    expect(session).toMatchObject({ role: "owner", username: "admin", version: 1 });
  });

  it("运营会话不能变更凭据，撤销运营账号即时终止会话", async () => {
    await db.insert(admins).values({ username: "staff", passwordHash: hashPassword("staff-test-password") });
    await createSessionCookie((await loginAdmin("staff", "staff-test-password"))!);
    const form = new FormData();
    form.set("csrf", await csrfToken());
    expect(await saveSmtpAction(null, form)).toMatchObject({ ok: false });
    await db.delete(admins).where(eq(admins.username, "staff"));
    expect(await getAdminSession()).toBeNull();
  });

  it("改密撤销已有会话，也撤销在改密之前完成密码校验的登录", async () => {
    const previous = await loginAdmin("admin", "super-secret-1");
    expect(previous).not.toBeNull();
    await createSessionCookie(previous!);
    expect(await getAdminSession()).toEqual(previous);
    expect(await changeAdminCredentials("admin", "super-secret-1", "admin", "super-secret-2")).toBe(true);
    expect(await getAdminSession()).toBeNull();
    await createSessionCookie(previous!);
    expect(await getAdminSession()).toBeNull();
    expect(await changeAdminCredentials("admin", "super-secret-1", "admin", "other-password")).toBe(false);
    const current = await loginAdmin("admin", "super-secret-2");
    expect(current?.version).toBe(2);
    await createSessionCookie(current!);
    expect(await getAdminSession()).toEqual(current);
  });

  it("会话版本写入失败时回滚密码修改", async () => {
    await updateConfig({ adminSessionVersion: 1 });
    await db.execute(sql`ALTER TABLE app_config ADD CONSTRAINT test_hold_version CHECK ((data->>'adminSessionVersion')::bigint = 1)`);
    try {
      await expect(changeAdminCredentials("admin", "super-secret-1", "admin", "super-secret-2")).rejects.toThrow();
      expect(await loginAdmin("admin", "super-secret-1")).toMatchObject({ role: "owner", username: "admin", version: 1 });
    } finally {
      await db.execute(sql`ALTER TABLE app_config DROP CONSTRAINT test_hold_version`);
    }
  });

  it("保存 SMTP 时留空密码保留数据库中刚轮换的密文", async () => {
    const session = await loginAdmin("admin", "super-secret-1");
    await createSessionCookie(session!);
    await updateConfig({ smtpPassEnc: encryptSecret("previous-password") });
    await getConfig();
    await db.execute(sql`UPDATE app_config SET data = jsonb_set(data, '{smtpPassEnc}', to_jsonb(${encryptSecret("new-password")}::text)) WHERE id = 1`);
    const form = new FormData();
    form.set("csrf", await csrfToken());
    expect((await saveSmtpAction(null, form)).ok).toBe(true);
    expect((await getSmtpConfig()).pass).toBe("new-password");
  });

  it("同一商品支持卡密批次去重与独立的人工规格库存", async () => {
    await createSessionCookie((await loginAdmin("admin", "super-secret-1"))!);
    const csrf = await csrfToken();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf, name: "测试服务", slug: "service", skuName: "激活码", code: "CODE", priceUsd: "19.99", skuStatus: "on", fulfillmentType: "auto",
    })) form.set(key, value);
    expect(await createProductAction(null, form)).toMatchObject({ok: true});
    const [auto] = await db.select().from(skus);
    expect(auto?.priceCents).toBe(1999);
    form.set("productId", String(auto!.productId));
    form.set("skuName", "开通服务");
    form.set("code", "SERVICE");
    form.set("priceUsd", "0.01");
    form.set("fulfillmentType", "manual");
    form.set("manualStock", "3");
    form.set("inputFields", "服务账号");
    expect(await saveSkuAction(null, form)).toMatchObject({ok: true});
    const [manual] = await db.select().from(skus).where(eq(skus.code, "SERVICE"));
    expect(manual).toMatchObject({manualStock: 3, priceCents: 1, inputFields: ["服务账号"]});
    form.set("skuId", String(manual!.id));
    form.set("stockDelta", "-4");
    expect(await saveSkuAction(null, form)).toMatchObject({ok: false});
    form.set("stockDelta", "-2");
    form.set("priceUsd", "12");
    expect(await saveSkuAction(null, form)).toMatchObject({ok: true});
    const [updated] = await db.select().from(skus).where(eq(skus.id, manual!.id));
    expect(updated).toMatchObject({ manualStock: 1, priceCents: 1200 });
    form.set("label", "首次入库");
    form.set("content", "ONE\nONE\nTWO");
    expect(await importCardsAction(null, form)).toMatchObject({ok: false});
    form.set("skuId", String(auto!.id));
    expect(await importCardsAction(null, form)).toMatchObject({ok: true, message: "已导入 2 条，跳过重复 1 条"});
    expect(await importCardsAction(null, form)).toMatchObject({ok: true});
    expect(await db.select().from(cards)).toHaveLength(2);
    expect(await db.select().from(cardBatches)).toHaveLength(1);
    await db.update(cards).set({status:"sold", soldAt:new Date()}).where(eq(cards.content, "ONE"));
    form.set("id", String(auto!.productId));
    expect(await deleteProductAction(null, form)).toMatchObject({ok:false, message: expect.stringContaining("保留批次")});
    expect(await db.select().from(cardBatches)).toHaveLength(1);
  });

  it("旧规格表单仍按美分保存，同时提交的旧值不能覆盖无效美元单价", async () => {
    await createSessionCookie((await loginAdmin("admin", "super-secret-1"))!);
    const { productId, skuId } = await seedAutoProduct("legacy-price", 0);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: await csrfToken(), productId: String(productId), skuId: String(skuId),
      code: "legacy-price", skuName: "标准", skuStatus: "on", fulfillmentType: "auto", priceMinor: "199",
    })) form.set(key, value);
    const savedPrice = () => db.select({ priceCents: skus.priceCents }).from(skus).where(eq(skus.id, skuId));
    expect((await saveSkuAction(null, form)).ok).toBe(true);
    expect(await savedPrice()).toEqual([{ priceCents: 199 }]);

    form.set("priceMinor", "500");
    for (const price of ["0.001", "1000000", "0", ""]) {
      form.set("priceUsd", price);
      expect((await saveSkuAction(null, form)).ok).toBe(false);
      expect(await savedPrice()).toEqual([{ priceCents: 199 }]);
    }
  });

  it("缺卡的未完成订单保留商品关联，订单关闭后允许删除", async () => {
    await createSessionCookie((await loginAdmin("admin", "super-secret-1"))!);
    const [product] = await db.insert(products).values({ slug: "missing-stock", name: "待补货" }).returning();
    const [order] = await db.insert(orders).values({
      checkoutKeyHash: crypto.randomUUID(), checkoutFingerprint: "fixture", orderNo: "LS-RESTOCK", email: "buyer@example.test", queryPasswordHash: "fixture",
      subtotalCents: 100, totalCents: 100,
    }).returning();
    await db.insert(orderItems).values({
      skuName: "标准", skuCode: "fixture", fulfillmentType: "auto",
      orderId: order!.id, productId: product!.id, productName: product!.name,
      unitPriceCents: 100, quantity: 1, lineTotalCents: 100,
    });
    const form = new FormData();
    form.set("csrf", await csrfToken());
    form.set("id", String(product!.id));
    for (const status of ["pending", "reconciling", "paid"] as const) {
      await db.update(orders).set({ status }).where(eq(orders.id, order!.id));
      expect((await deleteProductAction(null, form)).ok).toBe(false);
      const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, order!.id));
      expect(item?.productId).toBe(product!.id);
    }
    await db.update(orders).set({ status: "closed" }).where(eq(orders.id, order!.id));
    expect((await deleteProductAction(null, form)).ok).toBe(true);
    expect((await deleteProductAction(null, form)).ok).toBe(false);
    form.set("name", "已删除的商品");
    form.set("slug", product!.slug);
    expect((await updateProductAction(null, form)).ok).toBe(false);
    expect((await deleteCategoryAction(null, form)).ok).toBe(false);
  });

  it("CSRF 令牌与会话版本绑定（同版本稳定、换版本失效）", async () => {
    const t1 = await csrfToken();
    const t2 = await csrfToken();
    expect(t1).toBe(t2);
    const { revokeAllSessions } = await import("@/server/admin-auth");
    await revokeAllSessions();
    const t3 = await csrfToken();
    expect(t3).not.toBe(t1);
  });
});
