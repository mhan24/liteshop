import { beforeEach, describe, expect, it, vi } from "vitest";
import { revalidatePath } from "next/cache";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { hashPassword, verifyPassword } from "@/lib/admin-password";
import * as adminPassword from "@/lib/admin-password";
import { encryptSecret } from "@/lib/secret-box";
import { getLitepayConfig, isLitepayReady } from "@/server/payments/litepay";
import { closeOrderAction, changeCredentialsAction, createProductAction, deleteCategoryAction, deleteProductAction, importCardsAction, saveLitepayAction, saveSkuAction, saveSmtpAction, updateProductAction } from "@/actions/admin";
import { createOperator, revokeOperator } from "@/actions/operators";
import { processWorkbenchAction } from "@/actions/workbench";
import { reviewLatePayment } from "@/actions/review-payment";
import { getConfig, getSmtpConfig, invalidateConfig, updateConfig } from "@/server/settings";
import { admins, adminSessions, cardBatches, cards, orderItems, orders, payments, products, skus } from "@/db/schema";
import {
  changeAdminCredentials,
  endAdminSession,
  getAdminSession,
  loginAdmin,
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

/** 管理员登录、权限与会话撤销。 */
describe("管理员鉴权", () => {
  beforeEach(async () => {
    cookiesJar.clear();
    await resetDb();
    await db.insert(admins).values({ username: "admin", role: "owner", passwordHash: await hashPassword("super-secret-1") });
  });

  it("scrypt 哈希可验证，错密码拒绝", async () => {
    const hash = await hashPassword("super-secret-1");
    expect(await verifyPassword("super-secret-1", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
    expect(await verifyPassword("super-secret-1", "garbage")).toBe(false);
    expect(await verifyPassword("super-secret-1", hash.slice(0, -1))).toBe(false);
    expect(await verifyPassword("super-secret-1", hash.replace(/:[^:]+$/, ":"))).toBe(false);
  });

  it("表为空且未配置 env 哈希时不引导", async () => {
    await resetDb();
    await ensureAdminBootstrapped();
    const rows = await db.select().from(admins);
    expect(rows).toHaveLength(0);
  });

  it("错误密码连续失败触发限速（锁定中正确密码也拒绝）", async () => {
    const username = "ratelimit-admin";
    await db.insert(admins).values({ username, passwordHash: await hashPassword("right-password") });
    for (let i = 0; i < 5; i++) {
      const r = await loginAdmin(username, "wrong-password");
      expect(r).toBeNull();
    }
    const blocked = await loginAdmin(username, "right-password");
    expect(blocked).toBeNull();
  });

  it("正确密码登录成功并返回会话", async () => {
    const session = await loginAdmin("admin", "super-secret-1");
    expect(session).toMatchObject({ role: "owner", username: "admin" });
  });

  it("运营会话不能变更凭据，撤销运营账号即时终止会话", async () => {
    await db.insert(admins).values({ username: "staff", passwordHash: await hashPassword("staff-test-password") });
    await loginAdmin("staff", "staff-test-password");
    const form = new FormData();
    form.set("csrf", (await getAdminSession())!.csrf);
    expect(await saveSmtpAction(null, form)).toMatchObject({ ok: false });
    await db.delete(admins).where(eq(admins.username, "staff"));
    expect(await getAdminSession()).toBeNull();
  });

  it("后台工作台、核款和运营账号表单在会话失效时返回登录提示", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await endAdminSession();
    const form = new FormData();
    form.set("csrf", owner.csrf);
    for (const action of [processWorkbenchAction, reviewLatePayment, createOperator, revokeOperator]) {
      expect(await action(null, form)).toEqual({ ok: false, message: "请先登录" });
    }

    await db.insert(admins).values({ username: "staff", passwordHash: await hashPassword("staff-test-password") });
    const staff = (await loginAdmin("staff", "staff-test-password"))!;
    form.set("csrf", staff.csrf);
    form.set("kind", "refund");
    for (const action of [processWorkbenchAction, createOperator, revokeOperator]) {
      expect(await action(null, form)).toEqual({ ok: false, message: "此操作仅限店主" });
    }
    form.set("kind", "reply");
    form.set("csrf", owner.csrf);
    for (const action of [processWorkbenchAction, reviewLatePayment]) {
      expect(await action(null, form)).toEqual({ ok: false, message: "会话已过期，请刷新页面后重试" });
    }
  });

  it("关单成功后刷新后台待办和订单列表", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await db.insert(orders).values({ orderNo: "LS-CLOSE", checkoutKeyHash: "close", checkoutFingerprint: "fixture",
      email: "buyer@example.test", queryPasswordHash: "fixture", totalCents: 100 });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("orderNo", "LS-CLOSE");
    vi.mocked(revalidatePath).mockClear();
    expect((await closeOrderAction(null, form)).ok).toBe(true);
    expect(revalidatePath).toHaveBeenCalledWith("/admin", "layout");
  });

  it("核款审计失败会回滚核款标记，日志只记录 SQLSTATE", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const [order] = await db.insert(orders).values({
      orderNo: "late", checkoutKeyHash: "late", checkoutFingerprint: "fixture",
      email: "buyer@example.test", queryPasswordHash: "fixture", totalCents: 100,
    }).returning();
    const [payment] = await db.insert(payments).values({
      orderId: order!.id, channel: "mock", amountCents: 100, anomaly: "late",
    }).returning();
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("paymentId", String(payment!.id));
    form.set("resolution", "private-transfer-reference");
    await db.execute(sql`ALTER TABLE audit_logs ADD CONSTRAINT test_block_review CHECK (action <> 'payment.review')`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reviewLatePayment(null, form)).toEqual({ ok: false, message: "数据库操作失败，请刷新后重试" });
      expect(log.mock.calls).toEqual([["[admin] 数据库操作失败", "SQLSTATE 23514"]]);
      const [saved] = await db.select().from(payments).where(eq(payments.id, payment!.id));
      expect(saved!.reviewedAt).toBeNull();
    } finally {
      log.mockRestore();
      await db.execute(sql`ALTER TABLE audit_logs DROP CONSTRAINT test_block_review`);
    }
    expect((await reviewLatePayment(null, form)).ok).toBe(true);
  });

  it("改密撤销现有会话，先完成密码验证的并发登录也无法签发新会话", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await db.insert(admins).values({ username: "operator", passwordHash: await hashPassword("operator-password") });
    await loginAdmin("operator", "operator-password");
    const checked = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const verify = adminPassword.verifyPassword;
    vi.spyOn(adminPassword, "verifyPassword").mockImplementationOnce(async (...args) => {
      const result = await verify(...args);
      checked.resolve();
      await resume.promise;
      return result;
    });
    const inFlight = loginAdmin("admin", "super-secret-1");
    try {
      await checked.promise;
      expect(await changeAdminCredentials(owner.id, "super-secret-1", "admin", "super-secret-2")).toBe(true);
      expect(await getAdminSession()).toBeNull();
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
    }
    expect(await inFlight).toBeNull();
    expect(await db.select().from(adminSessions)).toHaveLength(0);
    expect(await loginAdmin("admin", "super-secret-2")).toMatchObject({ id: owner.id });
  });

  it("改密的审计写入失败时，密码和会话一起回滚", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await db.execute(sql`ALTER TABLE audit_logs ADD CONSTRAINT test_block_credential_log CHECK (action <> 'admin.credentials')`);
    try {
      await expect(changeAdminCredentials(owner.id, "super-secret-1", "admin", "super-secret-2")).rejects.toThrow();
      expect(await getAdminSession()).toEqual(owner);
      expect(await loginAdmin("admin", "super-secret-1")).toMatchObject({ id: owner.id });
    } finally {
      await db.execute(sql`ALTER TABLE audit_logs DROP CONSTRAINT test_block_credential_log`);
    }
  });

  it("改名与现有账号重名时返回表单错误，保留原凭据与登录", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await db.insert(admins).values({ username: "operator", passwordHash: await hashPassword("operator-password") });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("currentPassword", "super-secret-1");
    form.set("newUsername", "operator");
    expect(await changeCredentialsAction(null, form)).toEqual({ ok: false, message: "用户名已被使用" });
    expect(await getAdminSession()).toEqual(owner);
  });

  it("配置审计写入失败时回滚凭据更新", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("smtpPass", "pending-password");
    await db.execute(sql`ALTER TABLE audit_logs ADD CONSTRAINT test_block_smtp_log CHECK (action <> 'settings.smtp')`);
    try {
      expect((await saveSmtpAction(null, form)).ok).toBe(false);
      expect((await getSmtpConfig()).pass).toBe("");
    } finally {
      await db.execute(sql`ALTER TABLE audit_logs DROP CONSTRAINT test_block_smtp_log`);
    }
  });

  it("LitePay 拒绝带路径或查询串的网关地址，保留原收款配置", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("litepayEnabled", "on");
    form.set("litepayToken", "local-test-token");
    form.set("litepayApiBase", "https://PAY.example.test:8443/");
    expect((await saveLitepayAction(null, form)).ok).toBe(true);
    for (const suffix of ["/pay/checkout", "/?merchant=test", "/#checkout"]) {
      form.set("litepayApiBase", "https://different.example.test" + suffix);
      expect((await saveLitepayAction(null, form)).ok).toBe(false);
    }
    expect((await getLitepayConfig()).apiBase).toBe("https://pay.example.test:8443");
    await db.execute(sql`UPDATE app_config SET data = jsonb_set(data, '{litepayApiBase}', '"https://old.example.test/?shop=1"') WHERE id=1`);
    invalidateConfig();
    expect(isLitepayReady(await getLitepayConfig())).toBe(false);
  });

  it("保存 SMTP 时留空密码保留数据库中刚轮换的密文", async () => {
    await loginAdmin("admin", "super-secret-1");
    await updateConfig({ smtpPassEnc: encryptSecret("previous-password") });
    await getConfig();
    await db.execute(sql`UPDATE app_config SET data = jsonb_set(data, '{smtpPassEnc}', to_jsonb(${encryptSecret("new-password")}::text)) WHERE id = 1`);
    const form = new FormData();
    form.set("csrf", (await getAdminSession())!.csrf);
    expect((await saveSmtpAction(null, form)).ok).toBe(true);
    expect((await getSmtpConfig()).pass).toBe("new-password");
  });

  it("同一商品支持卡密批次去重与独立的人工规格库存", async () => {
    await loginAdmin("admin", "super-secret-1");
    const csrf = (await getAdminSession())!.csrf;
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
    form.set("editVersion", String(manual!.editVersion));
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

  it("库存调整与审计同事务，重试仅扣减一次", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId } = await seedAutoProduct("product", 0);
    const [sku] = await db.insert(skus).values({
      productId, code: "manual", name: "服务", priceCents: 100, fulfillmentType: "manual", manualStock: 8,
    }).returning();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, productId: String(productId), skuId: String(sku!.id), code: "manual", editVersion: String(sku!.editVersion),
      skuName: "服务", skuStatus: "on", fulfillmentType: "manual", priceUsd: "1.00", stockDelta: "-2",
    })) form.set(key, value);
    await db.execute(sql`ALTER TABLE audit_logs ADD CONSTRAINT test_sku_audit CHECK (action <> 'sku.save')`);
    try {
      expect((await saveSkuAction(null, form)).ok).toBe(false);
    } finally {
      await db.execute(sql`ALTER TABLE audit_logs DROP CONSTRAINT test_sku_audit`);
    }
    expect((await saveSkuAction(null, form)).ok).toBe(true);
    const [row] = await db.select().from(skus).where(eq(skus.id, sku!.id));
    expect(row!.manualStock).toBe(6);
  });

  it("两个编辑页提交同一库存调整时只生效一次，实际售出数量仍按增量计算", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId } = await seedAutoProduct("stock-version", 0);
    const [sku] = await db.insert(skus).values({
      productId, code: "manual", name: "服务", priceCents: 100, fulfillmentType: "manual", manualStock: 8,
    }).returning();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, productId: String(productId), skuId: String(sku!.id), editVersion: String(sku!.editVersion),
      code: "manual", skuName: "服务", skuStatus: "on", fulfillmentType: "manual", priceUsd: "2.00", stockDelta: "-2",
    })) form.set(key, value);
    await db.update(skus).set({ manualStock: 7 }).where(eq(skus.id, sku!.id));
    const results = await Promise.all([saveSkuAction(null, form), saveSkuAction(null, form)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    form.set("priceUsd", "1.00");
    expect((await saveSkuAction(null, form)).ok).toBe(false);
    expect(await db.select().from(skus).where(eq(skus.id, sku!.id)))
      .toMatchObject([{ editVersion: 2, manualStock: 5, priceCents: 200 }]);
  });

  it("缺少美元单价或金额无效时拒绝保存规格", async () => {
    await loginAdmin("admin", "super-secret-1");
    const { productId, skuId } = await seedAutoProduct("legacy-price", 0);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: (await getAdminSession())!.csrf, productId: String(productId), skuId: String(skuId),
      code: "legacy-price", editVersion: "1", skuName: "标准", skuStatus: "on", fulfillmentType: "auto", priceMinor: "199",
    })) form.set(key, value);
    const savedPrice = () => db.select({ priceCents: skus.priceCents }).from(skus).where(eq(skus.id, skuId));
    expect((await saveSkuAction(null, form)).ok).toBe(false);
    expect(await savedPrice()).toEqual([{ priceCents: 100 }]);

    form.set("priceMinor", "500");
    for (const price of ["0.001", "1000000", "0", ""]) {
      form.set("priceUsd", price);
      expect((await saveSkuAction(null, form)).ok).toBe(false);
      expect(await savedPrice()).toEqual([{ priceCents: 100 }]);
    }
  });

  it("缺卡的未完成订单保留商品关联，订单关闭后允许删除", async () => {
    await loginAdmin("admin", "super-secret-1");
    const [product] = await db.insert(products).values({ slug: "missing-stock", name: "待补货" }).returning();
    const [order] = await db.insert(orders).values({
      checkoutKeyHash: crypto.randomUUID(), checkoutFingerprint: "fixture", orderNo: "LS-RESTOCK", email: "buyer@example.test", queryPasswordHash: "fixture",
      totalCents: 100,
    }).returning();
    await db.insert(orderItems).values({
      skuName: "标准", skuCode: "fixture", fulfillmentType: "auto",
      orderId: order!.id, productId: product!.id, productName: product!.name,
      unitPriceCents: 100, quantity: 1, lineTotalCents: 100,
    });
    const form = new FormData();
    form.set("csrf", (await getAdminSession())!.csrf);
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

  it("CSRF 绑定单次登录；退出撤销当前令牌，其他登录可继续使用至过期", async () => {
    const first = (await loginAdmin("admin", "super-secret-1"))!;
    const firstCookie = cookiesJar.get("ls_admin")!;
    const second = (await loginAdmin("admin", "super-secret-1"))!;
    const secondCookie = cookiesJar.get("ls_admin")!;
    expect(first.csrf).not.toBe(second.csrf);
    const form = new FormData();
    form.set("csrf", first.csrf);
    expect((await saveSmtpAction(null, form)).ok).toBe(false);
    await endAdminSession();
    cookiesJar.set("ls_admin", secondCookie);
    expect(await getAdminSession()).toBeNull();
    cookiesJar.set("ls_admin", firstCookie);
    expect(await getAdminSession()).toEqual(first);
    await db.update(adminSessions).set({ expiresAt: new Date(0) });
    expect(await getAdminSession()).toBeNull();
  });
});
