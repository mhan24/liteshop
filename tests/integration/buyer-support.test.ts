import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { requestSupportAction } from "@/actions/buyer";
import { processWorkbenchAction } from "@/actions/workbench";
import { buyerChallenges, buyers } from "@/db/identity";
import { admins, adminSessions, auditLogs, deliveries, orderItems, orders } from "@/db/schema";
import { supportCases, supportEvents } from "@/db/support";
import { hashQueryPassword } from "@/lib/query-password";
import { hashPassword } from "@/lib/admin-password";
import { encryptSecret } from "@/lib/secret-box";
import { loginAdmin } from "@/server/admin-auth";
import {
  authenticateBuyer,
  claimGuestOrder,
  finishBuyerChallenge,
  ownedOrder,
  requestBuyerCode,
  resolveBuyerSession,
  type Purpose,
} from "@/server/buyers";
import type { Tx } from "@/server/db-tx";
import { handleSupportCase as handleCaseInTransaction, openSupportCase, workbenchData } from "@/server/support";
import { queryOrder } from "@/server/order-query";
import { updateConfig } from "@/server/settings";
import { sendMail } from "@/server/mail";
import { resetDb } from "../helpers";

const cookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (key: string) => ({ value: cookieJar.get(key) }),
    set: (key: string, value: string) => cookieJar.set(key, value),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/server/mail", async (original) => ({
  ...(await original<typeof import("@/server/mail")>()),
  sendMail: vi.fn(async () => ({ ok: true })),
}));
const email = "alice@example.test";
const password = "OneAccountPassword";
const queryPassword = "ABCD2345";
const owner = { username: "owner", role: "owner" } as const;
const operator = { username: "operator", role: "operator" } as const;

beforeEach(async () => {
  cookieJar.clear();
  await resetDb();
  vi.mocked(sendMail).mockClear();
});

function handleSupportCase(input: Parameters<typeof handleCaseInTransaction>[1]) {
  return db.transaction((tx) => handleCaseInTransaction(tx, input));
}

function readCode(text: string) {
  return text.match(/\b[A-F0-9]{12}\b/)![0];
}

// 在 PostgreSQL 明确报告另一条连接正等待本事务后才放行。
async function waitForBlockedReader(tx: Tx) {
  await vi.waitFor(async () => {
    const result = await tx.execute(sql`SELECT EXISTS (SELECT FROM pg_locks
      WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
    expect(result.rows[0]!.waiting).toBe(true);
  }, { timeout: 3000 });
}

async function codeFor(purpose: Purpose) {
  await updateConfig({ smtpEnabled: true, smtpHost: "smtp.example.test", smtpFrom: "shop@example.test" });
  expect((await requestBuyerCode(email, purpose)).ok).toBe(true);
  return readCode(vi.mocked(sendMail).mock.lastCall![3]);
}

async function orderFixture() {
  const no = randomUUID();
  const [order] = await db
    .insert(orders)
    .values({
      orderNo: no,
      email,
      checkoutKeyHash: no,
      checkoutFingerprint: no,
      queryPasswordHash: await hashQueryPassword(queryPassword),
      status: "paid",
      totalCents: 150,
      paidAt: new Date(),
    })
    .returning();
  const lines = await db
    .insert(orderItems)
    .values(
      ["auto", "manual"].map((type) => ({
        orderId: order!.id,
        productName: "Test",
        skuName: type,
        skuCode: type,
        fulfillmentType: type as "auto" | "manual",
        fulfillmentStatus: type === "auto" ? ("delivered" as const) : ("pending" as const),
        quantity: 1,
        unitPriceCents: 100,
        lineTotalCents: 100,
      }))
    )
    .returning();
  await db
    .insert(deliveries)
    .values({ orderId: order!.id, orderItemId: lines[0]!.id, content: "original", cardIds: [] });
  return { order: order!, first: lines[0]!, second: lines[1]! };
}

describe("买家身份和订单归属", () => {
  it("SMTP 账号缺少密码时不签发验证码，补全后可重新申请", async () => {
    await updateConfig({ smtpEnabled: true, smtpHost: "smtp.example.test", smtpFrom: "store@example.test", smtpUser: "store" });
    expect((await requestBuyerCode(email, "register")).ok).toBe(false);
    expect(await db.$count(buyerChallenges)).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
    await updateConfig({ smtpPassEnc: encryptSecret("test-smtp-password") });
    expect((await requestBuyerCode(email, "register")).ok).toBe(true);
    expect(await db.$count(buyerChallenges)).toBe(1);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it("并发发送及失败重发均保留原验证码和到期时间", async () => {
    await updateConfig({ smtpEnabled: true, smtpHost: "smtp.example.test", smtpFrom: "shop@example.test" });
    const results = await Promise.all([requestBuyerCode(email, "register"), requestBuyerCode(email, "register")]);
    expect(results.every((r) => r.ok)).toBe(true);
    const sent = vi.mocked(sendMail);
    const [first, second] = sent.mock.calls.map((call) => readCode(call[3]));
    expect(first).toBeDefined();
    expect(second).toBe(first);
    const original = await db.select().from(buyerChallenges);
    sent.mockResolvedValueOnce({ ok: false, error: "SMTP unavailable" });
    expect((await requestBuyerCode(email, "register")).ok).toBe(false);
    expect(await db.select().from(buyerChallenges)).toEqual(original);
    expect(await finishBuyerChallenge(email, "register", first!, password)).toBe(true);
  });

  it("重发邮件尚未送达时可核销，迟到的重发不会恢复已使用的重置码", async () => {
    await db.insert(buyers).values({ email, passwordHash: "unused" });
    const first = await codeFor("reset");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent = vi.mocked(sendMail);
    sent.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return { ok: true };
    });
    const ongoing = requestBuyerCode(email, "reset");
    try {
      await Promise.race([started.promise, ongoing.then(() => { throw new Error("未开始重发"); })]);
      expect(readCode(sent.mock.lastCall![3])).toBe(first);
      expect(await finishBuyerChallenge(email, "reset", first, password)).toBe(true);
    } finally {
      release.resolve();
      await ongoing;
    }
    expect(await db.select().from(buyerChallenges)).toHaveLength(0);
    const next = await codeFor("reset");
    expect(next).not.toBe(first);
    expect(await finishBuyerChallenge(email, "reset", first, "AnotherPassword123")).toBe(false);
    expect(await finishBuyerChallenge(email, "reset", next, "AnotherPassword123")).toBe(true);
  });

  it("验证码限用途、过期和单次使用；修改密码同时撤销所有旧会话", async () => {
    const old = await codeFor("register");
    await db.update(buyerChallenges).set({ expiresAt: new Date(0) });
    expect(await finishBuyerChallenge(email, "register", old, password)).toBe(false);
    const code = await codeFor("register");
    expect(code).not.toBe(old);
    expect(await finishBuyerChallenge(email, "register", old, password)).toBe(false);
    expect(await finishBuyerChallenge(email, "reset", code, password)).toBe(false);
    expect(
      await Promise.all([
        finishBuyerChallenge(email, "register", code, password),
        finishBuyerChallenge(email, "register", code, password),
      ]).then((r) => r.sort())
    ).toEqual([false, true]);
    const session = await authenticateBuyer(email, password);
    expect(await resolveBuyerSession(session!.token)).toMatchObject({ email });
    const reset = await codeFor("reset");
    expect(await finishBuyerChallenge(email, "reset", reset, "AnotherPassword123")).toBe(true);
    expect(await authenticateBuyer(email, password)).toBeNull();
    expect(await resolveBuyerSession(session!.token)).toBeNull();
    expect(await authenticateBuyer(email, "AnotherPassword123")).toBeTruthy();
  });

  it("核验同邮箱和查单密码后认领；按账户归属读取，不泄露其他账户的明细", async () => {
    const { order } = await orderFixture();
    const [alice, bob] = await db
      .insert(buyers)
      .values([
        { email, passwordHash: "unused" },
        { email: "bob@example.test", passwordHash: "unused" },
      ])
      .returning();
    expect(await ownedOrder(alice!.id, order.orderNo)).toBeNull();
    expect(await claimGuestOrder(bob!, order.orderNo, queryPassword)).toBe(false);
    expect(await claimGuestOrder(alice!, order.orderNo, "BAD23456")).toBe(false);
    expect(await claimGuestOrder(alice!, order.orderNo, queryPassword)).toBe(true);
    expect(await ownedOrder(alice!.id, order.orderNo)).toMatchObject({ id: order.id });
    expect(await ownedOrder(bob!.id, order.orderNo)).toBeNull();
  });
});

describe("逐行交付和售后", () => {
  it.each(["fulfill", "reply", "refund"])("工作台 %s 等待订单锁时撤销会话会回滚整笔操作", async (kind) => {
    const { order, second } = await orderFixture();
    await openSupportCase(order.id, second.id, "请联系我", 0);
    const [support] = await db.select().from(supportCases);
    const username = "workbench-" + kind;
    await db.insert(admins).values({ username, role: kind === "refund" ? "owner" : "operator", passwordHash: await hashPassword(password) });
    const session = await loginAdmin(username, password);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: session!.csrf, kind, orderNo: order.orderNo, id: String(kind === "fulfill" ? second.id : support!.id),
      message: "买家可见内容", reference: "external-transfer", amount: "0.50", lastEventId: "0",
    })) form.set(key, value);
    let writing: ReturnType<typeof processWorkbenchAction> | undefined;
    await db.transaction(async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, order.id)).for("update");
      writing = processWorkbenchAction(null, form);
      await waitForBlockedReader(tx);
      await db.delete(adminSessions).where(eq(adminSessions.adminId, session!.id));
    });
    expect(await writing).toMatchObject({ ok: false });
    expect(await db.$count(supportEvents)).toBe(0);
    expect(await db.$count(deliveries, eq(deliveries.orderItemId, second.id))).toBe(0);
    expect(await db.$count(auditLogs, eq(auditLogs.actor, username))).toBe(1); // 仅登录审计。
  });

  it("积压的人工明细可单独翻页，第 51 项仍能在工作台办理", async () => {
    const { order, second } = await orderFixture();
    const pending = await db.insert(orderItems).values(Array.from({ length: 52 }, (_, i) => ({
      orderId: order.id, productName: "服务", skuName: "人工", skuCode: `queue-${i}`,
      fulfillmentType: "manual" as const, unitPriceCents: 1, quantity: 1, lineTotalCents: 1,
    }))).returning({ id: orderItems.id });
    const firstPage = await workbenchData(false, 0, 0);
    expect(firstPage.manual.map(({ item }) => item.id)).toEqual([second.id, ...pending.slice(0, 50).map((i) => i.id)]);
    const nextPage = await workbenchData(true, 20, 50);
    expect(nextPage.manual.map(({ item }) => item.id)).toEqual(pending.slice(49).map((i) => i.id));
  });

  it("混合订单可见已交付行；补发保留首次交付并只处理一次", async () => {
    const { order, first, second } = await orderFixture();
    const other = await orderFixture();
    expect((await openSupportCase(other.order.id, first.id, "wrong item", 0)).ok).toBe(false);
    const concurrent = await Promise.all([1, 2].map(() => openSupportCase(order.id, first.id, "补发", 0)));
    expect(concurrent.filter((r) => r.ok)).toHaveLength(1);
    const [c] = await db.select().from(supportCases).where(eq(supportCases.itemId, first.id));
    const input = { caseId: c!.id, lastEventId: 0, actor: operator, action: "supplement" as const, message: "replacement" };
    expect((await handleSupportCase(input)).ok).toBe(true);
    expect((await handleSupportCase(input)).ok).toBe(false);
    const view = await queryOrder(email, order.orderNo, queryPassword);
    expect(view!.items.find((i) => i.id === first.id)).toMatchObject({
      deliveryContent: "original",
      cases: [{ events: [{ message: "replacement" }] }],
    });
    expect(view!.items.find((i) => i.id === second.id)?.deliveryContent).toBeNull();
  });

  it("旧表单重发不会产生第二次回复或工单，读到新进度后仍能继续处理", async () => {
    const { order, first } = await orderFixture();
    const open = (lastCaseId: number) => openSupportCase(order.id, first.id, "请联系我", lastCaseId);
    expect((await open(0)).ok).toBe(true);
    const [c] = await db.select().from(supportCases);
    const input = { caseId: c!.id, actor: operator, action: "reply" as const, message: "请查收邮件", lastEventId: 0 };
    const replies = await Promise.all([handleSupportCase(input), handleSupportCase(input)]);
    expect(replies.filter((r) => r.ok)).toHaveLength(1);
    expect((await handleSupportCase({ ...input, action: "close" })).ok).toBe(false);
    const [event] = await db.select().from(supportEvents);
    expect((await handleSupportCase({ ...input, action: "close", lastEventId: event!.id })).ok).toBe(true);
    expect((await open(0)).ok).toBe(false);
    expect((await open(c!.id)).ok).toBe(true);
    expect(await db.select().from(supportCases)).toHaveLength(2);
    expect(await db.select().from(supportEvents)).toHaveLength(2);
  });

  it("首次交付正在提交时，补发在订单解锁后按已交付状态处理", async () => {
    const { order, second } = await orderFixture();
    expect((await openSupportCase(order.id, second.id, "请补发", 0)).ok).toBe(true);
    const [c] = await db.select().from(supportCases);
    const input = { caseId: c!.id, actor: operator, action: "supplement" as const, message: "补发内容", lastEventId: 0 };
    expect((await handleSupportCase(input)).ok).toBe(false);
    let supplement: ReturnType<typeof handleSupportCase> | undefined;
    await db.transaction(async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, order.id)).for("update");
      await tx.insert(deliveries).values({ orderId: order.id, orderItemId: second.id, content: "首次交付", cardIds: [] });
      await tx.update(orderItems).set({ fulfillmentStatus: "delivered" }).where(eq(orderItems.id, second.id));
      await tx.update(orders).set({ status: "completed" }).where(eq(orders.id, order.id));
      supplement = handleSupportCase(input);
      await waitForBlockedReader(tx);
    });
    expect(await supplement).toMatchObject({ ok: true });
    const view = await queryOrder(email, order.orderNo, queryPassword);
    expect(view?.items.find((line) => line.id === second.id)).toMatchObject({
      deliveryContent: "首次交付", cases: [{ events: [{ action: "supplement", message: "补发内容" }] }],
    });
  });

  it("工作台读到一半关闭工单，工单状态与处理记录仍属于同一快照", async () => {
    const { order, first } = await orderFixture();
    await openSupportCase(order.id, first.id, "商品咨询", 0);
    const [c] = await db.select().from(supportCases);
    let reading: ReturnType<typeof workbenchData> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE support_events IN ACCESS EXCLUSIVE MODE`);
      reading = workbenchData(false, 0);
      await waitForBlockedReader(tx);
      await tx.insert(supportEvents).values({ caseId: c!.id, actor: operator.username, action: "close", message: "已处理" });
      await tx.update(supportCases).set({ status: "closed" }).where(eq(supportCases.id, c!.id));
    });
    expect((await reading)?.cases).toMatchObject([{ support: { status: "open" }, events: [] }]);
    expect((await workbenchData(true, 0)).cases).toMatchObject([{ support: { status: "closed" }, events: [{ action: "close" }] }]);
  });

  it("售后写入失败时仅记录错误代码，修复后可重试原申请", async () => {
    const { order, first } = await orderFixture();
    const form = new FormData();
    for (const [name, value] of Object.entries({
      orderNo: order.orderNo, email, password: queryPassword, itemId: String(first.id), reason: "私密售后说明", lastCaseId: "0",
    })) form.set(name, value);
    await db.execute(sql`ALTER TABLE support_cases ADD CONSTRAINT test_block_support CHECK (false) NOT VALID`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await requestSupportAction(null, form)).toEqual({ ok: false, message: "服务暂时不可用，请稍后重试。" });
      expect(log.mock.calls).toEqual([["[buyer] 数据库操作失败", "SQLSTATE 23514"]]);
      expect(await db.select().from(supportCases)).toHaveLength(0);
    } finally {
      log.mockRestore();
      await db.execute(sql`ALTER TABLE support_cases DROP CONSTRAINT test_block_support`);
    }
    expect((await requestSupportAction(null, form)).ok).toBe(true);
  });

  it("退款仅限店主；并发分行登记不超过实付总额，凭证不可重复", async () => {
    const { order, first, second } = await orderFixture();
    await openSupportCase(order.id, first.id, "refund", 0);
    await openSupportCase(order.id, second.id, "refund", 0);
    const cases = await db.select().from(supportCases).orderBy(supportCases.id);
    const base = {
      caseId: cases[0]!.id,
      lastEventId: 0,
      actor: operator,
      action: "refund" as const,
      message: "confirmed",
      refundCents: 100,
      refundRef: "transfer-a",
    };
    expect((await handleSupportCase(base)).ok).toBe(false);
    const responses = await Promise.all(
      cases.map((c) => handleSupportCase({ ...base, caseId: c.id, actor: owner, refundRef: String(c.id) }))
    );
    expect(responses.filter((r) => r.ok)).toHaveLength(1);
    const done = responses.findIndex((r) => r.ok);
    const remaining = { ...base, actor: owner, caseId: cases[1 - done]!.id, refundCents: 50 };
    expect((await handleSupportCase({ ...remaining, refundRef: String(cases[done]!.id) })).ok).toBe(false);
    expect((await handleSupportCase({ ...remaining, refundRef: "transfer-b" })).ok).toBe(true);
  });
});
