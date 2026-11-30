import { beforeEach, describe, expect, it, vi } from "vitest";
import { hash, verify } from "@node-rs/argon2";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { buyers } from "@/db/identity";
import { cards, orders, payments, skus } from "@/db/schema";
import * as buyerSessions from "@/server/buyers";
import { recoverCheckout } from "@/server/checkout";
import * as gateways from "@/server/payments";
import { createOrder, OrderError } from "@/server/orders";
import * as orderNumbers from "@/lib/order-no";
import { cancelOrderAction, checkoutAction, queryOrderAction, resumePaymentAction } from "@/actions/shop";
import { mockAdapter } from "@/server/payments/mock";
import { resetRateLimit } from "@/lib/rate-limit";
import * as queryPasswords from "@/lib/query-password";
import { GET as health } from "@/app/api/health/route";
import { env } from "@/lib/env";
import { payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

const cookieJar = vi.hoisted(() => new Map<string, { value: string }>());
vi.mock("@node-rs/argon2", { spy: true });
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => cookieJar }));

/** 游客下单：金额服务端计算、卡密锁定、一次性查单密码 */
describe("游客下单（createOrder）", () => {
  beforeEach(async () => {
    cookieJar.clear();
    resetRateLimit("checkout:unknown");
    await resetDb();
  });

  it.each([
    [2_147_483_647, "PRODUCT_NOT_FOUND"], [2_147_483_648, "INVALID_INPUT"],
  ])("规格号 %i 在结算入口返回确定的拒单结果", async (skuId, code) => {
    const input = { checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] };
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", input.email);
    form.set("checkoutKey", input.checkoutKey);
    form.set("items", JSON.stringify(input.items));
    expect(await checkoutAction(form)).toMatchObject({ ok: false, submissionRejected: true });
    await expect(createOrder(input)).rejects.toMatchObject({ code });
    expect(await db.$count(orders)).toBe(0);
  });

  it("结算操作拼错或重复时保留库存，且不会建立订单或支付交易", async () => {
    const { skuId } = await seedAutoProduct("intent", 1);
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", "intent@example.test");
    form.set("checkoutKey", crypto.randomUUID());
    form.set("items", JSON.stringify([{ skuId, quantity: 1, unitPriceCents: 100 }]));
    for (const intents of [["recvoer"], [""], ["create", "recover"], ["recover", "create"]]) {
      form.delete("intent");
      for (const intent of intents) form.append("intent", intent);
      expect(await checkoutAction(form)).toMatchObject({ ok: false, submissionRejected: true });
    }
    expect(await db.$count(orders)).toBe(0);
    expect(await db.$count(payments)).toBe(0);
    expect((await db.select({ status: cards.status }).from(cards))).toEqual([{ status: "available" }]);
  });

  it("收件邮箱、购物车或结算凭据不唯一时拒单，修正后只按确认的内容下单", async () => {
    const { skuId } = await seedAutoProduct("ambiguous-cart", 2);
    const items = (quantity: number) => JSON.stringify([{ skuId, unitPriceCents: 100, quantity }]);
    const fields = { buyerId: "", email: "buyer@test.dev", items: items(1), checkoutKey: crypto.randomUUID() };
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    for (const [key, extra] of [["email", "other@test.dev"], ["items", items(2)], ["checkoutKey", crypto.randomUUID()]] as const) {
      form.append(key, extra);
      expect(await checkoutAction(form)).toMatchObject({ ok: false, submissionRejected: true });
      form.set(key, fields[key]);
    }
    expect(await db.$count(orders)).toBe(0);
    expect(await db.$count(payments)).toBe(0);
    expect(await db.$count(cards, eq(cards.status, "available"))).toBe(2);
    expect(await checkoutAction(form)).toMatchObject({ ok: true, data: { totalDisplay: "$1.00" } });
  });

  it("订单凭据有歧义时拒绝查询、续付与取消，保留原单和库存", async () => {
    const { skuId } = await seedAutoProduct("ambiguous-order", 1);
    const email = "credentials@example.test";
    const order = await createOrder({ checkoutKey: crypto.randomUUID(), email, items: [{ skuId, quantity: 1, unitPriceCents: 100 }] });
    const form = new FormData();
    form.set("orderNo", order.orderNo);
    form.set("email", email);
    form.set("password", order.queryPassword);
    form.append("orderNo", "other-order");
    for (const result of [await queryOrderAction(form), await resumePaymentAction(null, form), await cancelOrderAction(null, form)]) {
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("重复") });
    }
    expect(await db.$count(cards, eq(cards.status, "reserved"))).toBe(1);
    form.set("orderNo", order.orderNo);
    expect((await cancelOrderAction(null, form)).ok).toBe(true);
    expect(await db.$count(cards, eq(cards.status, "available"))).toBe(1);
  });

  it("成功下单：锁定卡密、金额按服务端价格计算、返回一次性查单密码", async () => {
    const { skuId } = await seedAutoProduct("p1", 5, 990);
    const result = await createOrder({
      checkoutKey: crypto.randomUUID(),
      email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 990, quantity: 2 }],
    });

    expect(result.orderNo).toMatch(/^LS\d{14}[A-F0-9]{6}$/);
    expect(result.totalCents).toBe(1980); // 990 × 2（服务端计算，与买家输入无关）
    expect(result.paymentUrl).toContain("/pay/mock?");
    expect(result.status).toBe("pending");

    const reserved = await db.select().from(cards).where(eq(cards.skuId, skuId));
    expect(reserved.filter((c) => c.status === "reserved")).toHaveLength(2);

    const orderRows = await db.select().from(orders).where(eq(orders.orderNo, result.orderNo));
    const order = orderRows[0]!;
    expect(order.status).toBe("pending");
    expect(order.queryPasswordHash).not.toContain(result.queryPassword);
    await expect(queryPasswords.verifyQueryPassword(order.queryPasswordHash, result.queryPassword)).resolves.toBe(true);

    const payRows = await db.select().from(payments).where(eq(payments.orderId, order.id));
    expect(payRows).toHaveLength(1);
    expect(payRows[0]!.status).toBe("pending");
    expect(payRows[0]!.channel).toBe("mock");
    expect(payRows[0]!.isCurrent).toBe(true);
  });

  it("查单、取消与继续付款遇到数据库错误时只记录错误分类", async () => {
    const form = new FormData();
    form.set("orderNo", "LS-unavailable");
    form.set("email", "private-lookup@example.test");
    form.set("password", "TEST2345");
    expect((await health()).status).toBe(200);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.execute(sql`ALTER TABLE orders RENAME TO temporarily_unavailable_orders`);
    try {
      const results = await Promise.all([
        queryOrderAction(form), cancelOrderAction(null, form), resumePaymentAction(null, form),
      ]);
      expect(results.every((result) => !result.ok)).toBe(true);
      expect(log).toHaveBeenCalledTimes(3);
      for (const args of log.mock.calls) expect(args).toEqual(["[buyer] 数据库操作失败", "SQLSTATE 42P01"]);
      expect((await health()).status).toBe(503);
    } finally {
      await db.execute(sql`ALTER TABLE temporarily_unavailable_orders RENAME TO orders`);
      log.mockRestore();
    }
  });

  it("收款通道停用时拒单，且不计算查单密码哈希", async () => {
    const { skuId } = await seedAutoProduct("gateway-off", 1);
    const gateway = vi.spyOn(gateways, "getActiveGateway").mockResolvedValue(null);
    const hash = vi.spyOn(queryPasswords, "hashQueryPassword");
    try {
      await expect(createOrder({ email: "new@example.test", checkoutKey: crypto.randomUUID(),
        items: [{ skuId, quantity: 1, unitPriceCents: 100 }] })).rejects.toMatchObject({ code: "NO_PAYMENT_CHANNEL" });
      expect(hash).not.toHaveBeenCalled();
      expect(await db.$count(orders)).toBe(0);
    } finally {
      gateway.mockRestore();
      hash.mockRestore();
    }
  });

  it("原单重试不再读取收款配置或生成新密码哈希", async () => {
    const { skuId } = await seedAutoProduct("checkout-replay", 2);
    const input = { email: "retry@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] };
    const original = await createOrder(input);
    const gateway = vi.spyOn(gateways, "getActiveGateway").mockRejectedValue(new Error("配置读取失败"));
    const hash = vi.spyOn(queryPasswords, "hashQueryPassword");
    try {
      await expect(createOrder(input)).resolves.toEqual(original);
      await expect(createOrder({ ...input, note: "另一笔订单" })).rejects.toMatchObject({ code: "CHECKOUT_CONFLICT" });
      expect(hash).not.toHaveBeenCalled();
      expect(gateway).not.toHaveBeenCalled();
      expect(await db.$count(orders)).toBe(1);
      expect(await db.$count(payments)).toBe(1);
    } finally {
      gateway.mockRestore();
      hash.mockRestore();
    }
  });

  it("备注或交付资料含无法入库的字符时明确拒单，修正后可以正常提交", async () => {
    const { productId } = await seedAutoProduct("checkout-text", 0);
    const [manual] = await db.insert(skus).values({ productId, code: "text-manual", name: "开通",
      fulfillmentType: "manual", manualStock: 1, priceCents: 100, inputFields: ["账号"] }).returning({ id: skus.id });
    const line = { skuId: manual!.id, quantity: 1, unitPriceCents: 100, inputValues: { 账号: "用户🌿" } };
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", "text@example.test");
    form.set("checkoutKey", crypto.randomUUID());
    form.set("items", JSON.stringify([line]));
    form.set("note", "复制的备注\0");
    expect(await checkoutAction(form)).toMatchObject({ ok: false, submissionRejected: true });
    form.delete("note");
    for (const value of ["复制的账号\0", "\uD800"]) {
      form.set("items", JSON.stringify([{ ...line, inputValues: { 账号: value } }]));
      expect(await checkoutAction(form)).toMatchObject({ ok: false, submissionRejected: true });
    }
    expect(await db.$count(orders)).toBe(0);
    form.set("items", JSON.stringify([line]));
    expect(await checkoutAction(form)).toMatchObject({ ok: true });
  });

  it("库存不足：整体失败且不留任何订单/占用", async () => {
    const { skuId } = await seedAutoProduct("p2", 1);
    await expect(
      createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 3 }] })
    ).rejects.toMatchObject({ code: "OUT_OF_STOCK", message: expect.stringContaining("库存不足") });
    const allOrders = await db.select().from(orders);
    expect(allOrders).toHaveLength(0);
    const allCards = await db.select().from(cards);
    expect(allCards.every((c) => c.status === "available")).toBe(true);
  });

  it("回执恢复只读取原邮箱和账户的既有订单，独立于当前购物车和网关", async () => {
    const { skuId } = await seedAutoProduct("receipt-restore", 3, 125);
    const input = { email: "receipt@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, quantity: 2, unitPriceCents: 125 }] };
    const order = await createOrder(input);
    const form = new FormData();
    form.set("intent", "recover");
    form.set("buyerId", "");
    form.set("checkoutKey", input.checkoutKey);
    const gateway = vi.spyOn(gateways, "getActiveGateway").mockResolvedValue(null);
    const session = vi.spyOn(buyerSessions, "currentBuyer");
    try {
      form.set("email", "other@example.test");
      const wrongEmail = await checkoutAction(form);
      expect(wrongEmail.ok).toBe(false);
      expect(wrongEmail.releaseCheckoutKey).toBeUndefined();
      form.set("email", input.email);
      session.mockResolvedValue({ id: 123, email: input.email });
      form.set("buyerId", "123");
      expect(await checkoutAction(form)).toMatchObject({ ok: false });
      session.mockResolvedValue(null);
      form.set("buyerId", "");
      expect(await checkoutAction(form)).toMatchObject({ ok: true, data: {
        orderNo: order.orderNo, queryPassword: order.queryPassword, totalDisplay: "$2.50",
        recovered: true, purchasedItems: [],
      } });
      form.set("checkoutKey", crypto.randomUUID());
      const missing = await checkoutAction(form);
      expect(missing.ok).toBe(false);
      expect(missing.releaseCheckoutKey).toBeUndefined();
      expect(gateway).not.toHaveBeenCalled();
      expect(await db.$count(orders)).toBe(1);
      expect(await db.$count(payments)).toBe(1);
    } finally {
      gateway.mockRestore();
      session.mockRestore();
    }
  });

  it("游客单认领后，只有所属会员能重放下单或找回原回执", async () => {
    const { skuId } = await seedAutoProduct("claimed-receipt", 2);
    const input = { email: "claim@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] };
    const original = await createOrder(input);
    const password = "ClaimedOrderPassword";
    const [owner] = await db.insert(buyers).values({ email: input.email, passwordHash: await hash(password) })
      .returning({ id: buyers.id, email: buyers.email });
    const session = await buyerSessions.authenticateBuyer(input.email, password);
    cookieJar.set("ls_buyer_session", { value: session!.token });
    expect(await buyerSessions.claimGuestOrder(owner!, original.orderNo, original.queryPassword)).toBe(true);
    cookieJar.clear();

    const wrongOwner = { code: "CHECKOUT_OWNER_CHANGED", message: expect.not.stringContaining(original.orderNo) };
    for (const buyerId of [undefined, owner!.id + 1]) {
      const replies = await Promise.allSettled([
        createOrder(input, buyerId), recoverCheckout(input.checkoutKey, input.email, buyerId),
      ]);
      for (const reply of replies) {
        expect(reply).toMatchObject({ status: "rejected", reason: wrongOwner });
        expect(reply).not.toHaveProperty("reason.orderNo");
      }
    }
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", input.email);
    form.set("checkoutKey", input.checkoutKey);
    form.set("items", JSON.stringify(input.items));
    for (const intent of ["create", "recover"]) {
      form.set("intent", intent);
      const denied = await checkoutAction(form);
      expect(denied).toMatchObject({
        ok: false, releaseCheckoutKey: true, message: expect.not.stringContaining(original.orderNo),
      });
      expect(denied).not.toHaveProperty("receiptOrderNo");
    }
    cookieJar.set("ls_buyer_session", { value: session!.token });
    await expect(createOrder({ ...input, note: "另一笔订单" }, owner!.id))
      .rejects.toMatchObject({ code: "CHECKOUT_CONFLICT" });
    expect(await createOrder(input, owner!.id)).toEqual(original);
    expect(await recoverCheckout(input.checkoutKey, input.email, owner!.id)).toEqual(original);
    expect(await db.$count(orders)).toBe(1);
    expect(await db.$count(payments)).toBe(1);
  });

  it.each(["recover", "replay"] as const)("校验游客回执期间订单被认领，%s 在返回前复核当前归属", async (intent) => {
    const { skuId } = await seedAutoProduct("claim-in-flight", 1);
    const input = { email: "claim-in-flight@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] };
    const original = await createOrder(input);
    const password = "MemberForInFlightClaim";
    const [buyer] = await db.insert(buyers).values({ email: input.email, passwordHash: await hash(password) }).returning();
    const session = await buyerSessions.authenticateBuyer(input.email, password);
    const verify = queryPasswords.verifyQueryPassword;
    const check = vi.spyOn(queryPasswords, "verifyQueryPassword").mockImplementationOnce(async (...args) => {
      const valid = await verify(...args);
      cookieJar.set("ls_buyer_session", { value: session!.token });
      expect(await buyerSessions.claimGuestOrder(buyer!, original.orderNo, original.queryPassword)).toBe(true);
      cookieJar.clear();
      return valid;
    });
    try {
      const result = intent === "recover" ? recoverCheckout(input.checkoutKey, input.email) : createOrder(input);
      await expect(result).rejects.toMatchObject({ code: "CHECKOUT_OWNER_CHANGED" });
    } finally {
      check.mockRestore();
    }
    expect(await db.$count(orders)).toBe(1);
    expect(await db.$count(payments)).toBe(1);
  });

  it("首次下单等待收银台时，认领成功的订单回执只能由会员取回", async () => {
    const { skuId } = await seedAutoProduct("claim-before-cashier", 1);
    const input = { email: "waiting@example.test", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] };
    const password = "MemberForCashierWait";
    const [buyer] = await db.insert(buyers).values({ email: input.email, passwordHash: await hash(password) }).returning();
    const session = await buyerSessions.authenticateBuyer(input.email, password);
    const create = mockAdapter.createPayment.bind(mockAdapter);
    const gateway = vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (...args) => {
      const receipt = await recoverCheckout(input.checkoutKey, input.email);
      cookieJar.set("ls_buyer_session", { value: session!.token });
      expect(await buyerSessions.claimGuestOrder(buyer!, receipt!.orderNo, receipt!.queryPassword)).toBe(true);
      cookieJar.clear();
      return create(...args);
    });
    try {
      await expect(createOrder(input)).rejects.toMatchObject({ code: "CHECKOUT_OWNER_CHANGED" });
      cookieJar.set("ls_buyer_session", { value: session!.token });
      expect(await recoverCheckout(input.checkoutKey, input.email, buyer!.id)).toMatchObject({ status: "pending", paymentUrl: expect.any(String) });
      expect(await db.$count(payments)).toBe(1);
    } finally {
      gateway.mockRestore();
    }
  });

  it("清空后重加完全相同的规格，须先取回原订单", async () => {
    const { skuId } = await seedAutoProduct("replaced-cart", 2);
    const item = { skuId, unitPriceCents: 100, quantity: 1, cartLineId: "a".repeat(32) };
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", "cart@example.test");
    form.set("checkoutKey", crypto.randomUUID());
    form.set("items", JSON.stringify([item]));
    const original = await checkoutAction(form);
    expect(original.data?.purchasedItems[0]).toMatchObject({ skuId, cartLineId: item.cartLineId });
    form.set("items", JSON.stringify([{ ...item, cartLineId: "b".repeat(32) }]));
    expect(await checkoutAction(form)).toMatchObject({ ok: false, message: expect.stringContaining("取回") });
    form.set("intent", "recover");
    expect(await checkoutAction(form)).toMatchObject({ ok: true, data: { orderNo: original.data!.orderNo, purchasedItems: [] } });
    expect(await db.$count(orders)).toBe(1);
    expect(await db.$count(cards, eq(cards.status, "available"))).toBe(1);
  });

  it("同总价的规格改价也需逐项重新确认，之后改价或停用网关仍能取回原回执", async () => {
    const a = await seedAutoProduct("quote-a", 1, 110);
    const b = await seedAutoProduct("quote-b", 1, 90);
    const lines = [
      { skuId: a.skuId, unitPriceCents: 100, quantity: 1 },
      { skuId: b.skuId, unitPriceCents: 100, quantity: 1 },
    ];
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", "buyer@test.dev");
    form.set("checkoutKey", crypto.randomUUID());
    form.set("items", JSON.stringify(lines));
    const payment = vi.spyOn(mockAdapter, "createPayment");
    const gateway = vi.spyOn(gateways, "getActiveGateway");
    try {
      expect(await checkoutAction(form)).toMatchObject({ ok: false, refreshQuote: true });
      expect(await db.select().from(orders)).toHaveLength(0);
      expect(await db.select().from(cards).where(eq(cards.status, "available"))).toHaveLength(2);
      expect(payment).not.toHaveBeenCalled();

      lines[0]!.unitPriceCents = 110;
      lines[1]!.unitPriceCents = 90;
      form.set("items", JSON.stringify(lines));
      const first = await checkoutAction(form);
      expect(first.ok).toBe(true);
      await db.update(skus).set({ priceCents: 205 }).where(eq(skus.id, a.skuId));
      lines[0]!.unitPriceCents = 205;
      form.set("items", JSON.stringify(lines));
      gateway.mockResolvedValue(null);
      expect(await checkoutAction(form)).toMatchObject({
        ok: true,
        data: { orderNo: first.data!.orderNo, queryPassword: first.data!.queryPassword, totalDisplay: first.data!.totalDisplay },
      });
      expect(payment).toHaveBeenCalledTimes(1);
      expect(await db.select().from(orders)).toHaveLength(1);
    } finally {
      payment.mockRestore();
      gateway.mockRestore();
    }
  });

  it("建单在途时重放回执提示等待付款链接，到账后重放显示已付款", async () => {
    const { skuId } = await seedAutoProduct("pending-receipt", 1);
    const input = { checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] };
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", input.email);
    form.set("checkoutKey", input.checkoutKey);
    form.set("items", JSON.stringify(input.items));
    const started = Promise.withResolvers<string>();
    const finish = Promise.withResolvers<void>();
    const create = mockAdapter.createPayment.bind(mockAdapter);
    const gateway = vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (runtime, attempt) => {
      started.resolve(attempt.orderNo);
      await finish.promise;
      return create(runtime, attempt);
    });
    const placing = createOrder(input);
    try {
      const orderNo = await started.promise;
      const pending = await checkoutAction(form);
      expect(pending).toMatchObject({ ok: true, message: expect.stringContaining("待付款"), data: { orderNo, paymentUrl: null } });
      finish.resolve();
      const original = await placing;
      expect(original.paymentUrl).toEqual(expect.any(String));

      // 在读取原单与返回回执之间到账，买家应当看到已付款的最新状态。
      const verify = queryPasswords.verifyQueryPassword;
      const hook = vi.spyOn(queryPasswords, "verifyQueryPassword").mockImplementationOnce(async (...args) => {
        const valid = await verify(...args);
        await payOrderWithMock(orderNo);
        return valid;
      });
      try {
        expect(await createOrder(input)).toMatchObject({ orderNo, status: "completed", paymentUrl: null });
      } finally {
        hook.mockRestore();
      }
      expect(await checkoutAction(form)).toMatchObject({ ok: true, message: expect.stringContaining("已付款"),
        data: { orderNo, queryPassword: pending.data!.queryPassword, paymentUrl: null } });
      expect(gateway).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await placing;
      gateway.mockRestore();
    }
  });

  it("查单密码验证暂时失败时保留凭据，再次提交仍取回同一笔订单", async () => {
    const { skuId } = await seedAutoProduct("receipt-retry", 1);
    const input = { checkoutKey: crypto.randomUUID(), email: "retry@example.test",
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] };
    const { orderNo, queryPassword } = await createOrder(input);
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", input.email);
    form.set("checkoutKey", input.checkoutKey);
    form.set("items", JSON.stringify(input.items));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const intent of ["recover", "create"]) {
        form.set("intent", intent);
        vi.mocked(verify).mockRejectedValueOnce(Object.assign(new Error("native worker unavailable"), { code: "GenericFailure" }));
        const failed = await checkoutAction(form);
        expect(failed).toEqual({ ok: false, message: expect.stringContaining("重试") });
        expect(await checkoutAction(form)).toMatchObject({ ok: true, data: { orderNo, queryPassword } });
      }
      expect(await db.$count(orders)).toBe(1);
      expect(await db.$count(payments)).toBe(1);
    } finally {
      log.mockRestore();
    }
  });

  it("更换站点密钥后不向买家返回无法查单的密码", async () => {
    const { skuId } = await seedAutoProduct("receipt-key", 2);
    const input = { checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, quantity: 1, unitPriceCents: 100 }] };
    const first = await createOrder(input);
    const original = env.AUTH_SECRET;
    const form = new FormData();
    form.set("intent", "recover");
    form.set("buyerId", "");
    form.set("checkoutKey", input.checkoutKey);
    form.set("email", input.email);
    try {
      env.AUTH_SECRET = "test-rotated-local-only-secret-0123456789";
      const unavailable = { code: "RECEIPT_UNAVAILABLE", orderNo: first.orderNo };
      await expect(createOrder(input)).rejects.toMatchObject(unavailable);
      await expect(recoverCheckout(input.checkoutKey, input.email)).rejects.toMatchObject(unavailable);
      form.set("items", JSON.stringify(input.items));
      for (const intent of ["create", "recover"]) {
        form.set("intent", intent);
        expect(await checkoutAction(form)).toMatchObject({ ok: false, releaseCheckoutKey: true,
          receiptOrderNo: first.orderNo, message: expect.stringContaining("原查单密码无法恢复") });
      }
      expect((await buyerSessions.guestOrder(input.email, first.orderNo, first.queryPassword))?.orderNo).toBe(first.orderNo);
      expect(await db.$count(orders)).toBe(1);
    } finally {
      env.AUTH_SECRET = original;
    }
  });

  it("登录、登出或切换会员后，旧结算页不能创建订单", async () => {
    const { skuId } = await seedAutoProduct("buyer-session", 1);
    const form = new FormData();
    form.set("email", "buyer@test.dev");
    form.set("checkoutKey", crypto.randomUUID());
    form.set("items", JSON.stringify([{ skuId, unitPriceCents: 100, quantity: 1 }]));
    const session = vi.spyOn(buyerSessions, "currentBuyer");
    try {
      const member = { id: 7, email: "buyer@test.dev" };
      for (const [displayed, current] of [["", member], ["7", null], ["8", member]] as const) {
        form.set("buyerId", displayed);
        session.mockResolvedValue(current);
        expect(await checkoutAction(form)).toMatchObject({ ok: false, message: expect.stringContaining("登录状态已变化") });
      }
      expect(await db.select().from(orders)).toHaveLength(0);
      expect(await db.select().from(cards).where(eq(cards.status, "available"))).toHaveLength(1);
    } finally {
      session.mockRestore();
    }
  });

  it("订单号冲突后重试，库存仅按成功的订单占用", async () => {
    const { skuId } = await seedAutoProduct("retry", 2);
    const input = { checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] };
    const first = await createOrder(input);
    const generate = vi.spyOn(orderNumbers, "generateOrderNo").mockReturnValueOnce(first.orderNo);
    try {
      const second = await createOrder({ ...input, checkoutKey: crypto.randomUUID() });
      expect(second.orderNo).not.toBe(first.orderNo);
      expect(generate).toHaveBeenCalledTimes(2);
      expect(await db.select().from(orders)).toHaveLength(2);
    } finally {
      generate.mockRestore();
    }
  });

  it("部分数量非法时拒绝整单", async () => {
    const { skuId } = await seedAutoProduct("invalid-lines", 3);
    for (const quantity of [0, 1.5]) {
      await expect(createOrder({
      checkoutKey: crypto.randomUUID(),
        email: "buyer@test.dev",
        items: [{ skuId, unitPriceCents: 100, quantity: 1 }, { skuId, unitPriceCents: 100, quantity }],
      })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(await db.select().from(orders)).toHaveLength(0);
  });

  it.each(["closed", "rejected"] as const)("建单时网关明确关单或拒单，回执保留查单密码和购物车：%s", async (kind) => {
    const { skuId } = await seedAutoProduct("already-closed", 1);
    const adapter = vi.spyOn(mockAdapter, "createPayment").mockResolvedValueOnce(kind === "closed"
      ? { kind, providerRef: "closed-transaction", message: "网关已关闭" } : { kind, message: "网关拒单" });
    const form = new FormData();
    form.set("buyerId", "");
    form.set("email", "buyer@test.dev");
    form.set("checkoutKey", crypto.randomUUID());
    form.set("items", JSON.stringify([{ skuId, unitPriceCents: 100, quantity: 1 }]));
    try {
      const receipt = await checkoutAction(form);
      expect(receipt).toMatchObject({
        ok: true, message: expect.stringContaining("已关闭"),
        data: { purchasedItems: [], queryPassword: expect.any(String), paymentUrl: null },
      });
      expect(await checkoutAction(form)).toEqual(receipt);
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(await db.$count(cards, eq(cards.status, "available"))).toBe(1);
    } finally {
      adapter.mockRestore();
    }
  });

  it("下架商品不可下单", async () => {
    const { products } = await import("@/db/schema");
    const { skuId } = await seedAutoProduct("off1", 3);
    await db.update(products).set({ status: "off" }).where(eq(products.slug, "off1"));
    await expect(
      createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] })
    ).rejects.toThrow(/商品不存在或已下架/);
  });

  it("输入校验：邮箱 / 数量 / 空购物车", async () => {
    const { skuId } = await seedAutoProduct("p3", 3);
    await expect(createOrder({ checkoutKey: crypto.randomUUID(), email: "bad", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] })).rejects.toThrow(
      OrderError
    );
    await expect(
      createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 0 }] })
    ).rejects.toThrow(OrderError);
    await expect(createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [] })).rejects.toThrow(OrderError);
  });

  it("查单密码哈希为 Argon2id 且可校验", async () => {
    const { skuId } = await seedAutoProduct("p4", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const orderRows = await db.select().from(orders).where(eq(orders.orderNo, r.orderNo));
    expect(orderRows[0]!.queryPasswordHash.startsWith("$argon2id$")).toBe(true);
    expect(r.queryPassword).toMatch(/^[2-9A-Z]{8}$/);
  });
});
