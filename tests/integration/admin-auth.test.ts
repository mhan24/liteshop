import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { env } from "@/lib/env";
import { hashPassword, verifyPassword } from "@/lib/admin-password";
import * as adminPassword from "@/lib/admin-password";
import { encryptSecret } from "@/lib/secret-box";
import { resetRateLimit } from "@/lib/rate-limit";
import { getLitepayConfig, isLitepayReady } from "@/server/payments/litepay";
import { closeOrderAction, changeCredentialsAction, createProductAction, deleteCategoryAction, deleteProductAction, importCardsAction, loginAction, resolveReconcilingAction, saveCategoryAction, saveLitepayAction, saveSiteSettingsAction, saveSkuAction, saveSmtpAction, saveTurnstileAction, updateProductAction } from "@/actions/admin";
import { createOrder } from "@/server/orders";
import { listAllProducts, productDeletionVersion } from "@/server/catalog";
import { createOperator, revokeOperator } from "@/actions/operators";
import { processWorkbenchAction } from "@/actions/workbench";
import { reviewLatePayment } from "@/actions/review-payment";
import { configVersion, getConfig, getSmtpConfig, invalidateConfig, updateConfig } from "@/server/settings";
import { admins, adminSessions, auditLogs, cardBatches, cards, categories, orderItems, orders, payments, products, skus } from "@/db/schema";
import {
  changeAdminCredentials,
  endAdminSession,
  getAdminSession,
  loginAdmin,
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

async function deletionVersionFor(id: number) {
  const product = (await listAllProducts()).find(product => product.id === id)!;
  return productDeletionVersion(product.editVersion, product.skus);
}

/** 管理员登录、权限与会话撤销。 */
describe("管理员鉴权", () => {
  beforeEach(async () => {
    cookiesJar.clear();
    resetRateLimit("login-ip:unknown");
    await resetDb();
    await db.insert(admins).values({ username: "admin", role: "owner", passwordHash: await hashPassword("super-secret-1") });
  });

  it("后台登录对非文本凭据及无效用户名给出输入错误", async () => {
    const form = new FormData();
    form.set("username", "admin");
    form.set("password", new File(["口令"], "input.txt"));
    expect(await loginAction(null, form)).toMatchObject({ ok: false, message: "请输入用户名与密码" });
    form.set("password", "super-secret-1");
    form.set("username", "admin\0");
    expect(await loginAction(null, form)).toMatchObject({ ok: false, message: "请输入用户名与密码" });
    expect(await db.$count(adminSessions)).toBe(0);
    form.set("username", " admin ");
    for (const key of ["username", "password"]) {
      const original = form.get(key)!;
      form.append(key, "另一份凭据");
      expect(await loginAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining("重复") });
      form.set(key, original);
    }
    expect(await db.$count(adminSessions)).toBe(0);
    expect(await db.$count(auditLogs)).toBe(0);
    expect(await loginAction(null, form)).toMatchObject({ ok: true });
  });

  it("店铺名超长时保留整组原设置，长度上限仍可保存", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await updateConfig({ siteName: "原店名", lowStockThreshold: 8 });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("editVersion", configVersion(await getConfig(), "site"));
    form.set("threshold", "12");
    for (const name of ["字".repeat(51), "字".repeat(49) + "🌱"]) {
      form.set("siteName", name);
      expect(await saveSiteSettingsAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining("50") });
      expect(await getConfig()).toMatchObject({ siteName: "原店名", lowStockThreshold: 8 });
    }
    form.set("siteName", "字".repeat(50));
    expect((await saveSiteSettingsAction(null, form)).ok).toBe(true);
    expect(await getConfig()).toMatchObject({ siteName: "字".repeat(50), lowStockThreshold: 12 });
  });

  it("导入卡密拒绝文件和无法入库的文本，整批不写入", async () => {
    const { skuId } = await seedAutoProduct("import-text", 0);
    const session = await loginAdmin("admin", "super-secret-1");
    const form = new FormData();
    form.set("csrf", session!.csrf);
    form.set("skuId", String(skuId));
    const file = new File(["卡密"], "cards.txt");
    for (const key of ["content", "label"]) {
      for (const invalid of [file, "有效行\n无效\0行"]) {
        form.set("label", "批次");
        form.set("content", "有效卡");
        form.set(key, invalid);
        const result = await importCardsAction(null, form);
        expect(result.ok).toBe(false);
        expect(result.message).not.toContain("数据库");
      }
    }
    expect(await db.$count(cards)).toBe(0);
    expect(await db.$count(cardBatches)).toBe(1); // fixture 的空批次。
    expect(await db.$count(auditLogs, eq(auditLogs.action, "cards.import"))).toBe(0);
  });

  it("卡密超过去重索引容量时提示整批未导入，可索引的长内容仍能保存", async () => {
    const { skuId } = await seedAutoProduct("card-size", 0);
    const session = await loginAdmin("admin", "super-secret-1");
    const form = new FormData();
    form.set("csrf", session!.csrf);
    form.set("skuId", String(skuId));
    form.set("label", "长度测试");
    for (const bytes of [2400, 6000]) {
      form.set("content", "第一张卡\n" + randomBytes(bytes).toString("hex"));
      expect(await importCardsAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining("单条卡密过长") });
      expect(await db.$count(cards)).toBe(0);
      expect(await db.$count(cardBatches)).toBe(1);
    }
    form.set("content", "L".repeat(12000));
    expect((await importCardsAction(null, form)).ok).toBe(true);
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
    expect(await loginAdmin(env.ADMIN_USER, "no-owner-yet")).toBeNull();
    const rows = await db.select().from(admins);
    expect(rows).toHaveLength(0);
  });

  it("首次引导拒绝损坏的密码哈希，修正配置后仍可创建并登录店主", async () => {
    await resetDb();
    const original = env.ADMIN_PASSWORD_HASH;
    try {
      env.ADMIN_PASSWORD_HASH = "incomplete-scrypt-hash";
      await expect(loginAdmin(env.ADMIN_USER, "first-owner-password")).rejects.toThrow("ADMIN_PASSWORD_HASH");
      expect(await db.$count(admins)).toBe(0);
      env.ADMIN_PASSWORD_HASH = await hashPassword("first-owner-password");
      expect(await loginAdmin(env.ADMIN_USER, "first-owner-password")).toMatchObject({ role: "owner" });
      env.ADMIN_PASSWORD_HASH = "obsolete-bootstrap-setting";
      expect(await loginAdmin(env.ADMIN_USER, "first-owner-password")).toMatchObject({ role: "owner" });
      expect(await db.$count(admins)).toBe(1);
    } finally {
      env.ADMIN_PASSWORD_HASH = original;
    }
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

  it("运营账号被撤销后，已提交但仍在等商品行锁的修改会回滚", async () => {
    const { productId } = await seedAutoProduct("revoked-editor", 1);
    const [staff] = await db.insert(admins).values({ username: "editor", passwordHash: await hashPassword("editor-password") }).returning();
    const session = (await loginAdmin("editor", "editor-password"))!;
    const form = new FormData();
    for (const [key, value] of Object.entries({ csrf: session.csrf, id: String(productId), editVersion: "1",
      name: "旧操作员提交", slug: "revoked-editor", status: "off" })) form.set(key, value);
    let pending!: ReturnType<typeof updateProductAction>;
    await db.transaction(async (tx) => {
      await tx.select({ id: products.id }).from(products).where(eq(products.id, productId)).for("update");
      pending = updateProductAction(null, form);
      await vi.waitFor(async () => {
        const blocked = await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
        expect(blocked.rows[0]?.waiting).toBe(true);
      });
      await db.delete(admins).where(eq(admins.id, staff!.id));
    });
    expect((await pending).ok).toBe(false);
    expect((await db.select().from(products).where(eq(products.id, productId)))[0]).toMatchObject({ status: "on", editVersion: 1 });
    expect(await db.$count(auditLogs, eq(auditLogs.action, "product.update"))).toBe(0);
  });

  it("改密等待哈希时退出，原密码保留", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const oldCookie = cookiesJar.get("ls_admin")!;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hash = adminPassword.hashPassword;
    const paused = vi.spyOn(adminPassword, "hashPassword").mockImplementationOnce(async (password) => {
      entered.resolve();
      await resume.promise;
      return hash(password);
    });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("currentPassword", "super-secret-1");
    form.set("newPassword", "revoked-new-password");
    const change = changeCredentialsAction(null, form);
    try {
      await entered.promise;
      await endAdminSession();
      cookiesJar.set("ls_admin", oldCookie);
    } finally {
      resume.resolve();
      paused.mockRestore();
    }
    expect((await change).ok).toBe(false);
    expect(await db.$count(auditLogs, eq(auditLogs.action, "admin.credentials"))).toBe(0);
    expect(await loginAdmin("admin", "super-secret-1")).toMatchObject({ id: owner.id });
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

  it("同一核款表单含矛盾的结果或订单号时保留订单、付款和预留库存", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { skuId } = await seedAutoProduct("decision", 1);
    const { orderNo } = await createOrder({ email: "buyer@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] });
    await db.update(orders).set({ status: "reconciling" }).where(eq(orders.orderNo, orderNo));
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("orderNo", orderNo);
    for (const decisions of [["1", "0"], ["0", "1"]]) {
      form.delete("asPaid");
      for (const value of decisions) form.append("asPaid", value);
      expect((await resolveReconcilingAction(null, form)).ok).toBe(false);
    }
    form.set("asPaid", "1");
    form.append("orderNo", "另一笔订单");
    expect((await resolveReconcilingAction(null, form)).ok).toBe(false);
    expect(await db.$count(orders, eq(orders.status, "reconciling"))).toBe(1);
    expect(await db.$count(payments, eq(payments.status, "pending"))).toBe(1);
    expect(await db.$count(cards, eq(cards.status, "reserved"))).toBe(1);
    form.set("orderNo", orderNo);
    expect((await resolveReconcilingAction(null, form)).ok).toBe(true);
    expect(await db.$count(cards, eq(cards.status, "sold"))).toBe(1);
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

  it.each(["到账发卡", "登记迟到款"])("运营等待交易锁期间被撤销，%s 不提交", async (operation) => {
    const { skuId } = await seedAutoProduct("review-session", 1);
    const receipt = await createOrder({ email: "buyer@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const [order] = await db.update(orders).set({ status: "reconciling" }).where(eq(orders.orderNo, receipt.orderNo)).returning();
    const [payment] = await db.update(payments).set(operation === "登记迟到款" ? { anomaly: "late" } : { status: "pending" })
      .where(eq(payments.orderId, order!.id)).returning();
    const [staff] = await db.insert(admins).values({ username: "reviewer", passwordHash: await hashPassword("reviewer-password") }).returning();
    const session = (await loginAdmin(staff!.username, "reviewer-password"))!;
    const form = new FormData();
    form.set("csrf", session.csrf);
    form.set("orderNo", receipt.orderNo);
    form.set("asPaid", "1");
    form.set("paymentId", String(payment!.id));
    form.set("resolution", "已线下核对");
    let pending!: Promise<{ ok: boolean }>;
    await db.transaction(async (tx) => {
      if (operation === "到账发卡") {
        await tx.select().from(orders).where(eq(orders.id, order!.id)).for("update");
        pending = resolveReconcilingAction(null, form);
      } else {
        await tx.select().from(payments).where(eq(payments.id, payment!.id)).for("update");
        pending = reviewLatePayment(null, form);
      }
      await vi.waitFor(async () => {
        const waiting = await tx.execute(sql`SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`);
        expect(waiting.rows[0]?.blocked).toBe(true);
      }, { timeout: 3000 });
      await db.delete(admins).where(eq(admins.id, staff!.id));
    });
    expect((await pending).ok).toBe(false);
    expect((await db.select().from(orders))[0]!.status).toBe("reconciling");
    expect((await db.select().from(cards))[0]!.status).toBe("reserved");
    expect((await db.select().from(payments))[0]!.reviewedAt).toBeNull();
    expect(await db.$count(auditLogs, eq(auditLogs.action, operation === "到账发卡" ? "order.reconcile_paid" : "payment.review"))).toBe(0);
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
    const ownerCookie = cookiesJar.get("ls_admin")!;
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
      cookiesJar.set("ls_admin", ownerCookie);
      expect(await changeAdminCredentials(owner, "super-secret-1", "admin", "super-secret-2")).toBe(true);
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
      await expect(changeAdminCredentials(owner, "super-secret-1", "admin", "super-secret-2")).rejects.toThrow();
      expect(await getAdminSession()).toEqual(owner);
      expect(await loginAdmin("admin", "super-secret-1")).toMatchObject({ id: owner.id });
    } finally {
      await db.execute(sql`ALTER TABLE audit_logs DROP CONSTRAINT test_block_credential_log`);
    }
  });

  it("创建运营账号等待哈希期间退出，已提交的撤销会阻止账号和审计落库", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const originalCookie = cookiesJar.get("ls_admin")!;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hash = adminPassword.hashPassword;
    const paused = vi.spyOn(adminPassword, "hashPassword").mockImplementationOnce(async (password) => {
      entered.resolve();
      await resume.promise;
      return hash(password);
    });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("username", "pending-staff");
    form.set("password", "local-staff-password");
    const creation = createOperator(null, form);
    try {
      await entered.promise;
      await endAdminSession();
      // 已出发的请求仍携带旧 cookie，数据库中的会话已撤销。
      cookiesJar.set("ls_admin", originalCookie);
    } finally {
      resume.resolve();
      paused.mockRestore();
    }
    expect((await creation).ok).toBe(false);
    expect(await db.select().from(admins).where(eq(admins.username, "pending-staff"))).toHaveLength(0);
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, "operator.create"))).toHaveLength(0);
    const renewed = (await loginAdmin("admin", "super-secret-1"))!;
    form.set("csrf", renewed.csrf);
    expect((await createOperator(null, form)).ok).toBe(true);
    const [staff] = await db.select({ id: admins.id }).from(admins).where(eq(admins.username, "pending-staff"));
    form.set("id", String(staff!.id));
    expect((await revokeOperator(null, form)).ok).toBe(true);
    expect(await db.select().from(admins).where(eq(admins.username, "pending-staff"))).toHaveLength(0);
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
    form.set("editVersion", configVersion(await getConfig(), "smtp"));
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
    form.set("editVersion", configVersion(await getConfig(), "litepay"));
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

  it("收银台币种按 64 字节校验，超限配置不会截断保存或用于新交易", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const config = await updateConfig({ litepayEnabled: true, litepayApiBase: "https://pay.example.test",
      litepayTokenEnc: encryptSecret("test-token"), litepayCurrencies: "USDT" });
    const form = new FormData();
    for (const [key, value] of Object.entries({ csrf: owner.csrf, editVersion: configVersion(config, "litepay"),
      litepayEnabled: "on", litepayApiBase: config.litepayApiBase })) form.set(key, value);
    for (const value of ["A".repeat(65), "币".repeat(22)]) {
      form.set("litepayCurrencies", value);
      expect((await saveLitepayAction(null, form)).ok).toBe(false);
      expect((await getLitepayConfig()).currencies).toBe("USDT");
    }
    form.set("litepayCurrencies", "A".repeat(64));
    expect((await saveLitepayAction(null, form)).ok).toBe(true);
    expect(isLitepayReady(await getLitepayConfig())).toBe(true);
    await updateConfig({ litepayCurrencies: "币".repeat(22) });
    expect(isLitepayReady(await getLitepayConfig())).toBe(false);
  });

  it("两次保存同一版支付设置只接受一次，并且其他组的更新不妨碍保存", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const version = configVersion(await getConfig(), "litepay");
    await updateConfig({ siteName: "新店名" });
    const configs = ["a", "b"].map((name) => {
      const form = new FormData();
      form.set("csrf", owner.csrf);
      form.set("editVersion", version);
      form.set("litepayApiBase", `https://${name}.example.test`);
      form.set("litepayToken", `test-key-${name}`);
      return form;
    });
    const results = await Promise.all(configs.map((form) => saveLitepayAction(null, form)));
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    const winner = configs[results.findIndex((r) => r.ok)]!;
    const gateway = await getLitepayConfig();
    expect(gateway.apiBase).toBe(winner.get("litepayApiBase"));
    expect(gateway.token).toBe(winner.get("litepayToken"));
    expect((await getConfig()).siteName).toBe("新店名");
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, "settings.litepay"))).toHaveLength(1);
  });

  it("SMTP 密码轮换后的旧表单被拒，重新查看后留空密码保留新密文", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await updateConfig({ smtpHost: "mail.example.test", smtpPassEnc: encryptSecret("previous-password") });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("editVersion", configVersion(await getConfig(), "smtp"));
    await db.execute(sql`UPDATE app_config SET data = jsonb_set(data, '{smtpPassEnc}', to_jsonb(${encryptSecret("new-password")}::text)) WHERE id = 1`);
    expect((await saveSmtpAction(null, form)).ok).toBe(false);
    invalidateConfig();
    expect((await getSmtpConfig()).host).toBe("mail.example.test");
    form.set("smtpHost", "mail.example.test");
    form.set("smtpSecure", "on");
    form.set("editVersion", configVersion(await getConfig(), "smtp"));
    expect((await saveSmtpAction(null, form)).ok).toBe(true);
    expect((await getSmtpConfig()).pass).toBe("new-password");
  });

  it("更换收款地址或邮件账号须重新指定凭据，即使当前已停用", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await updateConfig({ litepayApiBase: "https://first.example.test", litepayTokenEnc: encryptSecret("first-token"),
      smtpHost: "mail.example.test", smtpUser: "old-user", smtpPassEnc: encryptSecret("original-password") });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("editVersion", configVersion(await getConfig(), "litepay"));
    form.set("litepayApiBase", "https://second.example.test");
    expect((await saveLitepayAction(null, form)).ok).toBe(false);
    expect(await getLitepayConfig()).toMatchObject({ apiBase: "https://first.example.test", token: "first-token" });
    form.set("litepayToken", "second-token");
    expect((await saveLitepayAction(null, form)).ok).toBe(true);
    expect(await getLitepayConfig()).toMatchObject({ apiBase: "https://second.example.test", token: "second-token" });
    form.set("editVersion", configVersion(await getConfig(), "smtp"));
    form.set("smtpHost", "mail.example.test");
    form.set("smtpSecure", "on");
    form.set("smtpUser", "new-user");
    expect((await saveSmtpAction(null, form)).ok).toBe(false);
    form.set("smtpUser", "old-user");
    form.set("smtpHost", "new.example.test");
    expect((await saveSmtpAction(null, form)).ok).toBe(false);
    expect(await getSmtpConfig()).toMatchObject({ host: "mail.example.test", user: "old-user", pass: "original-password" });
    form.set("smtpPass", "__CLEAR__");
    expect((await saveSmtpAction(null, form)).ok).toBe(true);
    expect(await getSmtpConfig()).toMatchObject({ host: "new.example.test", pass: "" });
  });

  it("启用渠道时拒绝不可读的密钥，更换人机验证公钥时要求配对密钥", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    await updateConfig({ smtpHost: "mail.test", smtpUser: "sender", smtpPassEnc: "enc:v1:unreadable",
      turnstileSiteKey: "first-site", turnstileSecretEnc: encryptSecret("first-key") });
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("smtpHost", "mail.test");
    form.set("smtpSecure", "on");
    form.set("smtpUser", "sender");
    form.set("smtpFrom", "shop@example.test");
    form.set("smtpEnabled", "on");
    form.set("editVersion", configVersion(await getConfig(), "smtp"));
    expect((await saveSmtpAction(null, form)).ok).toBe(false);
    form.set("smtpPass", "  synthetic-password  ");
    expect((await saveSmtpAction(null, form)).ok).toBe(true);
    expect((await getSmtpConfig()).pass).toBe("  synthetic-password  ");
    form.set("editVersion", configVersion(await getConfig(), "turnstile"));
    form.set("tsSiteKey", "second-site");
    form.set("tsEnabled", "on");
    expect((await saveTurnstileAction(null, form)).ok).toBe(false);
    expect((await getConfig()).turnstileSiteKey).toBe("first-site");
    form.set("tsSecretKey", "second-secret");
    expect((await saveTurnstileAction(null, form)).ok).toBe(true);
  });

  it("邮件设置接受带显示名称的发件人，并拒绝没有邮箱的发件人", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, editVersion: configVersion(await getConfig(), "smtp"),
      smtpEnabled: "on", smtpHost: "mail.example.test", smtpFrom: "Shop<sender>",
    })) form.set(key, value);
    expect(await saveSmtpAction(null, form)).toMatchObject({ ok: false });
    expect((await getSmtpConfig()).enabled).toBe(false);
    form.set("smtpFrom", "商城 订单 <orders@example.test>");
    expect(await saveSmtpAction(null, form)).toMatchObject({ ok: true });
    expect((await getSmtpConfig()).from).toBe("商城 订单 <orders@example.test>");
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
    form.set("inputFields", "服务\0账号");
    expect(await saveSkuAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining("交付字段") });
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
    form.set("editVersion", await deletionVersionFor(auto!.productId));
    expect(await deleteProductAction(null, form)).toMatchObject({ok:false, message: expect.stringContaining("保留批次")});
    expect(await db.select().from(cardBatches)).toHaveLength(1);
  });

  it("并发导入逆序重叠的卡密时，两批各自的新卡都能入库", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { skuId, batchId } = await seedAutoProduct("parallel-import", 0);
    const form = new FormData();
    for (const [key, value] of Object.entries({ csrf: owner.csrf, skuId: String(skuId),
      label: "第二批", content: "B\nA\nSECOND" })) form.set(key, value);

    let second!: ReturnType<typeof importCardsAction>;
    // 在第一批写入 A 与 B 之间启动另一批，使两次导入的重叠可重复。
    try {
      await db.transaction(async (tx) => {
        await tx.select({ id: skus.id }).from(skus).where(eq(skus.id, skuId)).for("no key update");
        await tx.insert(cards).values({ skuId, batchId, content: "A" });
        second = importCardsAction(null, form);
        await vi.waitFor(async () => {
          const blocked = await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
          expect(blocked.rows[0]?.waiting).toBe(true);
        });
        await tx.insert(cards).values(["B", "FIRST"].map(content => ({ skuId, batchId, content }))).onConflictDoNothing();
      });
    } finally {
      await second;
    }
    expect(await second).toMatchObject({ ok: true, message: "已导入 1 条，跳过重复 2 条" });
    expect((await db.select({ content: cards.content }).from(cards).orderBy(cards.id)).map(card => card.content))
      .toEqual(["A", "B", "FIRST", "SECOND"]);
  });

  it("删除会重新核对新增规格和有效导入，重复导入不使确认过期", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId, skuId } = await seedAutoProduct("delete-restock", 0);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, id: String(productId), editVersion: await deletionVersionFor(productId),
      productId: String(productId), skuName: "新增服务", code: "EXTRA", priceUsd: "1",
      skuStatus: "on", fulfillmentType: "manual",
    })) form.set(key, value);
    expect((await saveSkuAction(null, form)).ok).toBe(true);
    expect((await deleteProductAction(null, form)).ok).toBe(false);
    form.set("editVersion", await deletionVersionFor(productId));
    form.set("skuId", String(skuId));
    form.set("label", "新批次");
    form.set("content", "NEW-CARD");
    expect((await importCardsAction(null, form)).ok).toBe(true);
    expect((await deleteProductAction(null, form)).ok).toBe(false);
    expect(await db.$count(cards)).toBe(1);
    form.set("editVersion", await deletionVersionFor(productId));
    expect(await importCardsAction(null, form)).toMatchObject({ ok: true, message: "已导入 0 条，跳过重复 1 条" });
    expect((await deleteProductAction(null, form)).ok).toBe(true);
    expect(await db.$count(products)).toBe(0);
  });

  it("删除等待在途补货时按提交后的规格版本核对，保留新卡", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId, skuId, batchId } = await seedAutoProduct("inflight-restock", 0);
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("id", String(productId));
    form.set("editVersion", await deletionVersionFor(productId));
    let pending!: ReturnType<typeof deleteProductAction>;
    await db.transaction(async tx => {
      await tx.update(skus).set({ editVersion: sql`${skus.editVersion} + 1` }).where(eq(skus.id, skuId));
      await tx.insert(cards).values({ skuId, batchId, content: "RESTOCK" });
      pending = deleteProductAction(null, form);
      await vi.waitFor(async () => {
        const blocked = await tx.execute(sql`SELECT EXISTS (SELECT 1 FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
        expect(blocked.rows[0]?.waiting).toBe(true);
      });
    });
    expect(await pending).toMatchObject({ ok: false, message: expect.stringContaining("已变更") });
    expect(await db.$count(cards)).toBe(1);
    expect(await db.$count(auditLogs, eq(auditLogs.action, "product.delete"))).toBe(0);
  });

  it("已下架商品的部分编辑保留状态，拒绝不认识的上架选项", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId } = await seedAutoProduct("offline", 0);
    const [category] = await db.insert(categories).values({ name: "有分类", slug: "group" }).returning();
    const savedFields = { status: "off" as const, categoryId: category!.id, description: "商品介绍",
      seoDescription: "搜索简介", imageUrl: "https://shop.test/image.png" };
    await db.update(products).set(savedFields).where(eq(products.id, productId));
    const form = new FormData();
    for (const [key, value] of Object.entries({ csrf: owner.csrf, id: String(productId), editVersion: "1",
      name: "更名", slug: "offline", status: "invalid" })) form.set(key, value);
    expect((await updateProductAction(null, form)).ok).toBe(false);
    form.delete("status");
    expect((await updateProductAction(null, form)).ok).toBe(true);
    expect((await db.select().from(products))[0]).toMatchObject({ ...savedFields, name: "更名", editVersion: 2 });
    form.set("editVersion", "2");
    form.set("status", "on");
    for (const key of ["categoryId", "description", "seoDescription", "imageUrl"]) form.set(key, "");
    expect((await updateProductAction(null, form)).ok).toBe(true);
    expect((await db.select().from(products))[0]).toMatchObject({
      status: "on", categoryId: null, description: "", seoDescription: null, imageUrl: null,
    });
  });

  it("卡密导入只为批内的唯一内容分配库存编号", async () => {
    const { skuId } = await seedAutoProduct("batch-unique", 0);
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const form = new FormData();
    for (const [key, value] of Object.entries({ csrf: owner.csrf, skuId: String(skuId),
      label: "导入测试", content: ["FIRST", " FIRST ", "SECOND"].join("\n") })) form.set(key, value);
    expect(await importCardsAction(null, form)).toMatchObject({ ok: true, message: "已导入 2 条，跳过重复 1 条" });
    expect(await db.select({ id: cards.id, content: cards.content }).from(cards).orderBy(cards.id))
      .toEqual([{ id: 1, content: "FIRST" }, { id: 2, content: "SECOND" }]);
  });

  it("重传同一批卡密后，下一批只为真正新增的库存分配编号", async () => {
    const { skuId, batchId } = await seedAutoProduct("repeat-batch", 0);
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const form = new FormData();
    for (const [key, value] of Object.entries({ csrf: owner.csrf, skuId: String(skuId),
      label: "测试批次", content: "FIRST\nSECOND" })) form.set(key, value);
    expect((await importCardsAction(null, form)).message).toBe("已导入 2 条");
    expect((await importCardsAction(null, form)).message).toBe("已导入 0 条，跳过重复 2 条");
    form.set("content", "SECOND\nTHIRD\nFIRST\nFOURTH");
    expect((await importCardsAction(null, form)).message).toBe("已导入 2 条，跳过重复 2 条");
    expect(await db.select({ id: cards.id, content: cards.content, batchId: cards.batchId }).from(cards).orderBy(cards.id))
      .toEqual(["FIRST", "SECOND", "THIRD", "FOURTH"].map((content, i) => ({
        content, id: i + 1, batchId: batchId + (i < 2 ? 1 : 2),
      })));
  });

  it("从旧页面保存介绍或删除商品都不能覆盖其他人的下架操作", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId } = await seedAutoProduct("listed-product", 1);
    const deletionVersion = await deletionVersionFor(productId);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, id: String(productId), editVersion: "1", name: "上架商品", slug: "listed-product", status: "off",
    })) form.set(key, value);
    expect((await updateProductAction(null, form)).ok).toBe(true);
    form.set("description", "新介绍");
    form.set("status", "on");
    expect((await updateProductAction(null, form)).ok).toBe(false);
    form.set("editVersion", deletionVersion);
    expect((await deleteProductAction(null, form)).ok).toBe(false);
    expect(await db.select({ status: products.status }).from(products)).toEqual([{ status: "off" }]);
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, "product.update"))).toHaveLength(1);
    form.set("editVersion", "2");
    expect((await updateProductAction(null, form)).ok).toBe(true);
  });

  it("删除分类后，关联商品的旧表单须刷新，同页其他商品仍可编辑", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const [category] = await db.insert(categories).values({ name: "课程", slug: "courses" }).returning();
    const { productId } = await seedAutoProduct("old-category", 0);
    const other = await seedAutoProduct("other-category", 0);
    await db.update(products).set({ categoryId: category!.id }).where(eq(products.id, productId));
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, id: String(category!.id), editVersion: "1",
    })) form.set(key, value);
    expect((await deleteCategoryAction(null, form)).ok).toBe(true);
    form.set("id", String(productId));
    form.set("name", "原页面操作");
    form.set("slug", "old-category");
    expect((await updateProductAction(null, form)).ok).toBe(false);
    const [changed] = await db.select().from(products).where(eq(products.id, productId));
    expect(changed).toMatchObject({ categoryId: null, editVersion: 2 });
    form.set("id", String(other.productId));
    form.set("slug", "other-category");
    expect((await updateProductAction(null, form)).ok).toBe(true);
  });

  it("分类可以按自动生成的单字符网址再次保存，旧编辑和删除会被拦截", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const form = new FormData();
    form.set("csrf", owner.csrf);
    form.set("name", "A 类");
    expect((await saveCategoryAction(null, form)).ok).toBe(true);
    const [category] = await db.select().from(categories);
    expect(category!.slug).toBe("a");
    form.set("id", String(category!.id));
    form.set("editVersion", "1");
    form.set("slug", category!.slug);
    form.set("name", "已改名");
    expect((await saveCategoryAction(null, form)).ok).toBe(true);
    form.set("name", "过期值");
    expect((await saveCategoryAction(null, form)).ok).toBe(false);
    expect((await deleteCategoryAction(null, form)).ok).toBe(false);
    expect((await db.select().from(categories))[0]!.name).toBe("已改名");
    form.set("editVersion", "2");
    expect((await deleteCategoryAction(null, form)).ok).toBe(true);
  });

  it("分类改名保留未提交的网址、说明及排序，显式留空仍可重新生成网址", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const [category] = await db.insert(categories).values({ name: "旧名", slug: "permalink", description: "说明", sortOrder: 9 }).returning();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, id: String(category!.id), editVersion: "1", name: "New Name",
    })) form.set(key, value);
    expect((await saveCategoryAction(null, form)).ok).toBe(true);
    expect((await db.select().from(categories))[0]).toMatchObject({ name: "New Name", slug: "permalink", description: "说明", sortOrder: 9 });
    expect((await db.select().from(auditLogs).where(eq(auditLogs.action, "category.save")))[0]?.detail).toBe("permalink");
    form.set("editVersion", "2");
    for (const key of ["slug", "description", "sortOrder"]) form.set(key, "");
    expect((await saveCategoryAction(null, form)).ok).toBe(true);
    expect((await db.select().from(categories))[0]).toMatchObject({ slug: "new-name", description: "", sortOrder: 0 });
  });

  it("同一时刻创建两个中文分类会生成各自的网址标识", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const saved = await Promise.all(["课程", "会员"].map((name) => {
        const form = new FormData();
        form.set("csrf", owner.csrf);
        form.set("name", name);
        return saveCategoryAction(null, form);
      }));
      expect(saved.every((result) => result.ok)).toBe(true);
      expect(await db.select({ slug: categories.slug }).from(categories)).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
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

  it("调整人工库存时保留未提交的交付字段，显式提交空值可以清除", async () => {
    const owner = (await loginAdmin("admin", "super-secret-1"))!;
    const { productId } = await seedAutoProduct("manual-fields", 0);
    const [sku] = await db.insert(skus).values({ productId, code: "manual-fields-service", name: "服务",
      priceCents: 100, fulfillmentType: "manual", manualStock: 1, inputFields: ["服务账号"] }).returning();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: owner.csrf, productId: String(productId), skuId: String(sku!.id), editVersion: "1",
      code: sku!.code, skuName: sku!.name, skuStatus: "on", fulfillmentType: "manual", priceUsd: "1.00", stockDelta: "2",
    })) form.set(key, value);
    expect((await saveSkuAction(null, form)).ok).toBe(true);
    const read = () => db.select({ fields: skus.inputFields, stock: skus.manualStock }).from(skus).where(eq(skus.id, sku!.id));
    expect(await read()).toEqual([{ fields: ["服务账号"], stock: 3 }]);
    form.set("editVersion", "2");
    form.set("stockDelta", "0");
    form.set("inputFields", "  ");
    expect((await saveSkuAction(null, form)).ok).toBe(true);
    expect(await read()).toEqual([{ fields: [], stock: 3 }]);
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
    form.set("editVersion", productDeletionVersion(product!.editVersion, []));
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
