import { randomUUID } from "node:crypto";
import { hash } from "@node-rs/argon2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { accountAction, claimOrderAction, requestCodeAction, requestSupportAction } from "@/actions/buyer";
import { checkoutAction } from "@/actions/shop";
import { processWorkbenchAction } from "@/actions/workbench";
import { buyerChallenges, buyers, buyerSessions, orderOwners } from "@/db/identity";
import { admins, adminSessions, auditLogs, cards, deliveries, orderItems, orders, payments, skus } from "@/db/schema";
import { supportCases, supportEvents } from "@/db/support";
import { hashQueryPassword } from "@/lib/query-password";
import { resetRateLimit } from "@/lib/rate-limit";
import { hashPassword } from "@/lib/admin-password";
import { encryptSecret } from "@/lib/secret-box";
import { getAdminSession, loginAdmin } from "@/server/admin-auth";
import {
  authenticateBuyer,
  claimGuestOrder,
  endBuyerSession,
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
import { mockAdapter } from "@/server/payments/mock";
import { resetDb, seedAutoProduct } from "../helpers";

const cookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (key: string) => ({ value: cookieJar.get(key) }),
    set: (key: string, value: string) => cookieJar.set(key, value),
    delete: (key: string) => cookieJar.delete(key),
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
  resetRateLimit("checkout:unknown");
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

async function loginBuyer(currentPassword = password) {
  const session = await authenticateBuyer(email, currentPassword);
  expect(session).toBeTruthy();
  cookieJar.set("ls_buyer_session", session!.token);
  return session!.token;
}

async function logoutInAnotherRequest(token: string) {
  await endBuyerSession();
  // 正在处理的请求仍携带退出前的 Cookie。
  cookieJar.set("ls_buyer_session", token);
}

async function memberCheckout() {
  const { skuId } = await seedAutoProduct("buyer-checkout", 1);
  const [buyer] = await db.insert(buyers).values({ email, passwordHash: await hash(password) })
    .returning({ id: buyers.id });
  const token = await loginBuyer();
  const form = new FormData();
  form.set("buyerId", String(buyer!.id));
  form.set("email", email);
  form.set("checkoutKey", randomUUID());
  form.set("items", JSON.stringify([{ skuId, unitPriceCents: 100, quantity: 1 }]));
  return { form, skuId, token };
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
  it("注册邮箱与操作均须唯一，拒绝歧义表单时保留有效验证码", async () => {
    const form = new FormData();
    form.set("email", email);
    form.append("email", "other@example.test");
    form.set("purpose", "register");
    expect((await requestCodeAction(null, form)).ok).toBe(false);
    expect(sendMail).not.toHaveBeenCalled();
    form.set("email", email);
    form.set("code", await codeFor("register"));
    form.set("password", password);
    form.append("purpose", "reset");
    expect((await accountAction(null, form)).ok).toBe(false);
    expect(await db.$count(buyers)).toBe(0);
    expect(await finishBuyerChallenge(email, "register", String(form.get("code")), password)).toBe(true);
  });

  it("损坏的账户密码记录返回普通登录失败，经邮箱重置后可重新登录", async () => {
    await db.insert(buyers).values({ email, passwordHash: "incomplete" });
    const form = new FormData();
    for (const [name, value] of Object.entries({ email, password, purpose: "login" })) form.set(name, value);
    expect(await accountAction(null, form)).toMatchObject({ ok: false, message: "邮箱或密码有误。" });
    expect(await db.$count(buyerSessions)).toBe(0);
    expect(await finishBuyerChallenge(email, "reset", await codeFor("reset"), password)).toBe(true);
    expect(await authenticateBuyer(email, password)).toBeTruthy();
  });

  it.each([
    ["claim", "reset"], ["claim", "logout"], ["support", "reset"], ["support", "logout"],
  ])("会员 %s 等待写入期间 %s，旧会话的操作回滚，重新登录可重试", async (kind, revoke) => {
    const { order, first } = await orderFixture();
    expect(await finishBuyerChallenge(email, "register", await codeFor("register"), password)).toBe(true);
    const [buyer] = await db.select({ id: buyers.id }).from(buyers).where(eq(buyers.email, email));
    if (kind === "support") await db.insert(orderOwners).values({ buyerId: buyer!.id, orderId: order.id });
    const token = await loginBuyer();
    const code = revoke === "reset" ? await codeFor("reset") : "";
    const form = new FormData();
    form.set("orderNo", order.orderNo);
    if (kind === "claim") form.set("password", queryPassword);
    else {
      form.set("itemId", String(first.id));
      form.set("reason", "请核实交付内容");
      form.set("lastCaseId", "0");
    }
    const submit = kind === "claim" ? claimOrderAction : requestSupportAction;
    let writing: ReturnType<typeof submit> | undefined;
    await db.transaction(async (tx) => {
      if (kind === "claim") await tx.execute(sql`LOCK TABLE order_owners IN SHARE MODE`);
      else await tx.select().from(orderItems).where(eq(orderItems.id, first.id)).for("update");
      writing = submit(null, form);
      await waitForBlockedReader(tx);
      if (revoke === "reset") {
        expect(await finishBuyerChallenge(email, "reset", code, "UpdatedBuyerPassword")).toBe(true);
      } else {
        await logoutInAnotherRequest(token);
      }
    });
    expect(await writing).toMatchObject({ ok: false, message: expect.stringContaining("登录") });
    expect(await db.$count(orderOwners)).toBe(kind === "claim" ? 0 : 1);
    expect(await db.$count(supportCases)).toBe(0);
    await loginBuyer(revoke === "reset" ? "UpdatedBuyerPassword" : password);
    expect((await submit(null, form)).ok).toBe(true);
  });

  it("会员结算等待规格锁时退出，不建单或预留库存，重新登录可提交原购物车", async () => {
    const { form, skuId, token } = await memberCheckout();
    let placing: ReturnType<typeof checkoutAction> | undefined;
    await db.transaction(async (tx) => {
      await tx.select().from(skus).where(eq(skus.id, skuId)).for("update");
      placing = checkoutAction(form);
      await waitForBlockedReader(tx);
      await logoutInAnotherRequest(token);
    });
    expect(await placing).toMatchObject({ ok: false, message: expect.stringContaining("登录") });
    expect(await db.$count(orders)).toBe(0);
    expect(await db.$count(orderOwners)).toBe(0);
    expect(await db.$count(payments)).toBe(0);
    expect(await db.$count(cards, eq(cards.status, "available"))).toBe(1);
    await loginBuyer();
    expect(await checkoutAction(form)).toMatchObject({ ok: true });
    expect(await db.$count(orders)).toBe(1);
  });

  it.each(["create", "recover"])("会员 %s 等待取回已有订单期间退出，重新登录后才返回回执", async (intent) => {
    const { form, token } = await memberCheckout();
    const original = await checkoutAction(form);
    expect(original.ok).toBe(true);
    form.set("intent", intent);
    let reading: ReturnType<typeof checkoutAction> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE orders IN ACCESS EXCLUSIVE MODE`);
      reading = checkoutAction(form);
      await waitForBlockedReader(tx);
      await logoutInAnotherRequest(token);
    });
    const stale = await reading;
    expect(stale).toMatchObject({ ok: false, message: expect.stringContaining("登录") });
    expect(stale?.data).toBeUndefined();
    expect(stale?.receiptOrderNo).toBeUndefined();
    expect(stale?.releaseCheckoutKey).toBeUndefined();
    expect(stale?.submissionRejected).toBeUndefined();
    await loginBuyer();
    expect(await checkoutAction(form)).toMatchObject({
      ok: true, data: { orderNo: original.data!.orderNo, queryPassword: original.data!.queryPassword },
    });
    expect(await db.$count(orders)).toBe(1);
  });

  it("会员建单后等待网关期间退出，保留已建订单及重取凭据", async () => {
    const { form, token } = await memberCheckout();
    const create = mockAdapter.createPayment.bind(mockAdapter);
    const gateway = vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (runtime, attempt) => {
      await logoutInAnotherRequest(token);
      return create(runtime, attempt);
    });
    try {
      const stale = await checkoutAction(form);
      expect(stale).toMatchObject({ ok: false, message: expect.stringContaining("登录") });
      expect(stale.data).toBeUndefined();
      expect(stale.receiptOrderNo).toBeUndefined();
      expect(stale.releaseCheckoutKey).toBeUndefined();
      expect(stale.submissionRejected).toBeUndefined();
      const [order] = await db.select({ orderNo: orders.orderNo }).from(orders);
      await loginBuyer();
      form.set("intent", "recover");
      expect(await checkoutAction(form)).toMatchObject({
        ok: true, data: { orderNo: order!.orderNo, paymentUrl: expect.any(String), queryPassword: expect.any(String) },
      });
      expect(gateway).toHaveBeenCalledTimes(1);
      expect(await db.$count(orders)).toBe(1);
      expect(await db.$count(payments)).toBe(1);
    } finally {
      gateway.mockRestore();
    }
  });

  it("SMTP 账号缺少密码时不签发验证码，补全后可重新申请", async () => {
    await updateConfig({ smtpEnabled: true, smtpHost: "smtp.example.test", smtpFrom: "store@example.test", smtpUser: "store" });
    expect((await requestBuyerCode(email, "register")).ok).toBe(false);
    expect(await db.$count(buyerChallenges)).toBe(0);
    expect(sendMail).not.toHaveBeenCalled();
    const credential = encryptSecret("test-smtp-password");
    await db.execute(sql`UPDATE app_config SET data = data || jsonb_build_object('smtpPassEnc', ${credential}::text) WHERE id = 1`);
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

  it.each(["register", "reset"] as const)("等待签发 %s 验证码期间更新 SMTP，发信前读取最新开关及服务器", async (purpose) => {
    await codeFor(purpose);
    const sent = vi.mocked(sendMail);
    sent.mockClear();
    const disabling = purpose === "reset";
    if (disabling) {
      await updateConfig({ smtpHost: "127.0.0.1", smtpPort: 1 });
      sent.mockImplementationOnce((await vi.importActual<typeof import("@/server/mail")>("@/server/mail")).sendMail);
    }
    let sending!: ReturnType<typeof requestBuyerCode>;
    await db.transaction(async (tx) => {
      await tx.select().from(buyerChallenges).for("update");
      sending = requestBuyerCode(email, purpose);
      await waitForBlockedReader(tx);
      const patch = disabling ? { smtpEnabled: false } : { smtpHost: "next.example.test" };
      // 与发信请求独立的数据库连接提交，模拟另一个 Web 进程保存配置。
      await tx.execute(sql`UPDATE app_config SET data = data || ${JSON.stringify(patch)}::jsonb WHERE id = 1`);
    });
    expect((await sending).ok).toBe(!disabling);
    expect(sent.mock.calls.map(([cfg]) => [cfg.enabled, cfg.host]))
      .toEqual([disabling ? [false, "127.0.0.1"] : [true, "next.example.test"]]);
    if (disabling) expect(await sent.mock.results[0]!.value).toMatchObject({ error: "SMTP 未启用或配置不完整" });
  });

  it("后台与会员会话在等待行锁期间自然到期，事务复核时均已失效", async () => {
    await db.insert(admins).values({ username: "owner", role: "owner", passwordHash: await hashPassword(password) });
    await loginAdmin("owner", password);
    await db.insert(buyers).values({ email, passwordHash: await hash(password) });
    const token = await loginBuyer();
    const expiry = sql`clock_timestamp() + interval '1 second'`;
    await db.update(adminSessions).set({ expiresAt: expiry });
    await db.update(buyerSessions).set({ expiresAt: expiry });
    let adminRead!: ReturnType<typeof getAdminSession>;
    let buyerRead!: ReturnType<typeof resolveBuyerSession>;
    await db.transaction(async (tx) => {
      await tx.select().from(adminSessions).for("update");
      await tx.select().from(buyerSessions).for("update");
      adminRead = db.transaction((reader) => getAdminSession(reader));
      buyerRead = db.transaction((reader) => resolveBuyerSession(token, reader));
      await vi.waitFor(async () => {
        const waiting = await tx.execute(sql`SELECT count(DISTINCT pid)::int AS count FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
        expect(waiting.rows[0]?.count).toBe(2);
      });
      await tx.execute(sql`SELECT pg_sleep_until(greatest((SELECT expires_at FROM buyer_sessions),
        (SELECT expires_at FROM admin_sessions)))`);
    });
    expect(await Promise.all([adminRead, buyerRead])).toEqual([null, null]);
  });

  it("重发在等待行锁时过期，应发送新验证码并重新计算有效期", async () => {
    const initial = await codeFor("register");
    let sending: ReturnType<typeof requestBuyerCode> | undefined;
    const previousExpiry = await db.transaction(async (tx) => {
      await tx.select().from(buyerChallenges).for("update");
      sending = requestBuyerCode(email, "register");
      await waitForBlockedReader(tx);
      const [previous] = await tx.update(buyerChallenges).set({ expiresAt: sql`clock_timestamp()` })
        .returning({ expiresAt: buyerChallenges.expiresAt });
      return previous!.expiresAt;
    });
    expect(await sending).toMatchObject({ ok: true });
    const renewed = readCode(vi.mocked(sendMail).mock.lastCall![3]);
    expect(renewed).not.toBe(initial);
    const [stored] = await db.select().from(buyerChallenges);
    expect(stored!.expiresAt.getTime()).toBeGreaterThanOrEqual(previousExpiry.getTime() + 15 * 60_000);
    expect(await finishBuyerChallenge(email, "register", initial, password)).toBe(false);
    expect(await finishBuyerChallenge(email, "register", renewed, password)).toBe(true);
  });

  it("在有效期内提交注册，等待验证码锁直到过期时，旧码不能完成注册", async () => {
    const initial = await codeFor("register");
    await db.update(buyerChallenges).set({ expiresAt: sql`clock_timestamp() + interval '2 seconds'` });
    let register: ReturnType<typeof finishBuyerChallenge> | undefined;
    await db.transaction(async (tx) => {
      await tx.select().from(buyerChallenges).for("update");
      register = finishBuyerChallenge(email, "register", initial, password);
      await waitForBlockedReader(tx);
      await tx.execute(sql`SELECT pg_sleep_until(expires_at) FROM buyer_challenges`);
    });
    expect(await register).toBe(false);
    expect(await db.$count(buyers)).toBe(0);
    const next = await codeFor("register");
    expect(await finishBuyerChallenge(email, "register", next, password)).toBe(true);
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
        { email, passwordHash: await hash(password) },
        { email: "bob@example.test", passwordHash: "unused" },
      ])
      .returning();
    const session = await authenticateBuyer(email, password);
    cookieJar.set("ls_buyer_session", session!.token);
    expect(await ownedOrder(alice!.id, order.orderNo)).toBeNull();
    expect(await claimGuestOrder(bob!, order.orderNo, queryPassword)).toBe(false);
    expect(await claimGuestOrder(alice!, order.orderNo, "BAD23456")).toBe(false);
    expect(await claimGuestOrder(alice!, order.orderNo, queryPassword)).toBe(true);
    expect(await ownedOrder(alice!.id, order.orderNo)).toMatchObject({ id: order.id });
    expect(await ownedOrder(bob!.id, order.orderNo)).toBeNull();
  });
});

describe("逐行交付和售后", () => {
  it("订单付款状态与历史交付记录不一致时，查单同时隐藏首次和补发内容", async () => {
    const { order, first } = await orderFixture();
    const opened = await openSupportCase(order.id, first.id, "申请补发", 0);
    if (!("data" in opened)) throw new Error(opened.message);
    expect((await handleSupportCase({ caseId: opened.data.id, lastEventId: 0, actor: operator,
      action: "supplement", message: "补发内容" })).ok).toBe(true);
    for (const status of ["pending", "reconciling", "closed"] as const) {
      await db.update(orders).set({ status }).where(eq(orders.id, order.id));
      const view = await queryOrder(email, order.orderNo, queryPassword);
      expect(view?.items[0]).toMatchObject({ deliveryContent: null, cases: [] });
    }
    await db.update(orders).set({ status: "paid" }).where(eq(orders.id, order.id));
    expect((await queryOrder(email, order.orderNo, queryPassword))?.items[0]).toMatchObject({
      deliveryContent: "original", cases: [{ events: [{ message: "补发内容" }] }],
    });
  });

  it("工单历史超过 PostgreSQL 绑定参数上限时仍能读取本单的明细、交付和回复", async () => {
    const { order, first, second } = await orderFixture();
    const other = await orderFixture();
    await db.execute(sql`INSERT INTO support_cases (item_id, reason, status)
      SELECT ${first.id}, '历史工单', 'closed' FROM generate_series(1, 65535)`);
    const [last, anotherLine, unrelated] = await db.insert(supportCases).values([
      { itemId: first.id, reason: "最近工单" }, { itemId: second.id, reason: "第二项" },
      { itemId: other.first.id, reason: "另一笔订单" },
    ]).returning();
    await db.insert(supportEvents).values([
      { caseId: last!.id, action: "reply", actor: "staff", message: "第一条回复" },
      { caseId: unrelated!.id, action: "reply", actor: "staff", message: "其他订单的回复" },
      { caseId: last!.id, action: "reply", actor: "staff", message: "第二条回复" },
    ]);
    const view = await queryOrder(email, order.orderNo, queryPassword);
    const [one, two] = view!.items;
    expect(one!.deliveryContent).toBe("original");
    expect(one!.cases).toHaveLength(65_536);
    expect(one!.cases[0]!.events).toEqual([]);
    expect(one!.cases.at(-1)!.events.map((event) => event.message)).toEqual(["第一条回复", "第二条回复"]);
    expect(two!.cases).toMatchObject([{ id: anotherLine!.id, events: [] }]);
  });

  it("买家提交文件或无效文本时不创建工单", async () => {
    const { order, first } = await orderFixture();
    const form = new FormData();
    for (const [key, value] of Object.entries({
      orderNo: order.orderNo, email, password: queryPassword, itemId: String(first.id), lastCaseId: "0",
    })) form.set(key, value);
    for (const reason of [new File(["问题"], "note.txt"), "问题\0"]) {
      form.set("reason", reason);
      expect(await requestSupportAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining("说明") });
    }
    expect(await db.$count(supportCases)).toBe(0);
    form.set("reason", "需要协助🌿");
    form.set("itemId", "2147483648");
    expect(await requestSupportAction(null, form)).toMatchObject({ ok: false, message: "请检查填写的信息后重试。" });
    form.set("itemId", String(first.id));
    expect(await requestSupportAction(null, form)).toMatchObject({ ok: true, data: { reason: "需要协助🌿" } });
  });

  it.each(["fulfill", "refund"])("工作台 %s 拒绝文件或无效文本，保留待处理记录", async (kind) => {
    const { order, second } = await orderFixture();
    const opened = await openSupportCase(order.id, second.id, "等待处理", 0);
    if (!("data" in opened)) throw new Error(opened.message);
    await db.insert(admins).values({ ...owner, passwordHash: await hashPassword(password) });
    const session = await loginAdmin(owner.username, password);
    const form = new FormData();
    for (const [key, value] of Object.entries({
      csrf: session!.csrf, kind, orderNo: order.orderNo, id: String(kind === "fulfill" ? second.id : opened.data.id),
      amount: "0.50", message: "处理完成", reference: "transfer-1", lastEventId: "0",
    })) form.set(key, value);
    const field = kind === "refund" ? "reference" : "message";
    const recordId = form.get("id") as string;
    form.set("id", "2147483648");
    expect(await processWorkbenchAction(null, form)).toMatchObject({ ok: false, message: "记录编号无效。" });
    form.set("id", recordId);
    for (const invalid of [new File(["text"], "receipt.txt"), "内容\0"]) {
      form.set(field, invalid);
      const result = await processWorkbenchAction(null, form);
      expect(result.ok).toBe(false);
      expect(result.message).not.toContain("数据库");
    }
    expect(await db.$count(supportEvents)).toBe(0);
    expect(await db.$count(supportCases, eq(supportCases.status, "open"))).toBe(1);
    expect(await db.$count(deliveries, eq(deliveries.orderItemId, second.id))).toBe(0);
    expect(await db.$count(orders, eq(orders.status, "paid"))).toBe(1);
    form.set(field, "处理凭证🌿");
    expect((await processWorkbenchAction(null, form)).ok).toBe(true);
  });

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
