import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { buyerChallenges, buyers } from "@/db/identity";
import { deliveries, orderItems, orders } from "@/db/schema";
import { supportCases } from "@/db/support";
import { hashQueryPassword } from "@/lib/query-password";
import {
  authenticateBuyer,
  claimGuestOrder,
  finishBuyerChallenge,
  ownedOrder,
  requestBuyerCode,
  resolveBuyerSession,
  type Purpose,
} from "@/server/buyers";
import { handleSupportCase, openSupportCase } from "@/server/support";
import { queryOrder } from "@/server/order-query";
import { updateConfig } from "@/server/settings";
import { sendMail } from "@/server/mail";
import { resetDb } from "../helpers";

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
  await resetDb();
  vi.mocked(sendMail).mockClear();
});

function readCode(text: string) {
  return text.match(/\b[A-F0-9]{12}\b/)![0];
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
  it("混合订单可见已交付行；补发保留首次交付并只处理一次", async () => {
    const { order, first, second } = await orderFixture();
    const other = await orderFixture();
    expect((await openSupportCase(other.order.id, first.id, "wrong item")).ok).toBe(false);
    const concurrent = await Promise.all([1, 2].map(() => openSupportCase(order.id, first.id, "补发")));
    expect(concurrent.filter((r) => r.ok)).toHaveLength(1);
    const [c] = await db.select().from(supportCases).where(eq(supportCases.itemId, first.id));
    const input = { caseId: c!.id, actor: operator, action: "supplement" as const, message: "replacement" };
    expect((await handleSupportCase(input)).ok).toBe(true);
    expect((await handleSupportCase(input)).ok).toBe(false);
    const view = await queryOrder(email, order.orderNo, queryPassword);
    expect(view!.items.find((i) => i.id === first.id)).toMatchObject({
      deliveryContent: "original",
      cases: [{ events: [{ message: "replacement" }] }],
    });
    expect(view!.items.find((i) => i.id === second.id)?.deliveryContent).toBeNull();
  });

  it("退款仅限店主；并发分行登记不超过实付总额，凭证不可重复", async () => {
    const { order, first, second } = await orderFixture();
    await openSupportCase(order.id, first.id, "refund");
    await openSupportCase(order.id, second.id, "refund");
    const cases = await db.select().from(supportCases).orderBy(supportCases.id);
    const base = {
      caseId: cases[0]!.id,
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
