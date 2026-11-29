import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { cards, orders, payments, skus } from "@/db/schema";
import * as buyerSessions from "@/server/buyers";
import * as gateways from "@/server/payments";
import { createOrder, OrderError } from "@/server/orders";
import * as orderNumbers from "@/lib/order-no";
import { cancelOrderAction, checkoutAction, queryOrderAction, resumePaymentAction } from "@/actions/shop";
import { mockAdapter } from "@/server/payments/mock";
import { resetRateLimit } from "@/lib/rate-limit";
import { verifyQueryPassword } from "@/lib/query-password";
import { payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => new Map() }));

/** 游客下单：金额服务端计算、卡密锁定、一次性查单密码 */
describe("游客下单（createOrder）", () => {
  beforeEach(async () => {
    resetRateLimit("checkout:unknown");
    await resetDb();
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
    await expect(verifyQueryPassword(order.queryPasswordHash, result.queryPassword)).resolves.toBe(true);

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
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await db.execute(sql`ALTER TABLE orders RENAME TO temporarily_unavailable_orders`);
    try {
      const results = await Promise.all([
        queryOrderAction(form), cancelOrderAction(null, form), resumePaymentAction(null, form),
      ]);
      expect(results.every((result) => !result.ok)).toBe(true);
      expect(log).toHaveBeenCalledTimes(3);
      for (const args of log.mock.calls) expect(args).toEqual(["[buyer] 数据库操作失败", "SQLSTATE 42P01"]);
    } finally {
      await db.execute(sql`ALTER TABLE temporarily_unavailable_orders RENAME TO orders`);
      log.mockRestore();
    }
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
      expect(await checkoutAction(null, form)).toMatchObject({ ok: false, refreshQuote: true });
      expect(await db.select().from(orders)).toHaveLength(0);
      expect(await db.select().from(cards).where(eq(cards.status, "available"))).toHaveLength(2);
      expect(payment).not.toHaveBeenCalled();

      lines[0]!.unitPriceCents = 110;
      lines[1]!.unitPriceCents = 90;
      form.set("items", JSON.stringify(lines));
      const first = await checkoutAction(null, form);
      expect(first.ok).toBe(true);
      await db.update(skus).set({ priceCents: 205 }).where(eq(skus.id, a.skuId));
      lines[0]!.unitPriceCents = 205;
      form.set("items", JSON.stringify(lines));
      gateway.mockResolvedValue(null);
      expect(await checkoutAction(null, form)).toMatchObject({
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
      const pending = await checkoutAction(null, form);
      expect(pending).toMatchObject({ ok: true, message: expect.stringContaining("待付款"), data: { orderNo, paymentUrl: null } });
      finish.resolve();
      const original = await placing;
      expect(original.paymentUrl).toEqual(expect.any(String));

      // Payment commits just after the replay transaction reads this pending receipt.
      const transaction = db.transaction.bind(db);
      const hook = vi.spyOn(db, "transaction").mockImplementationOnce(async (...args) => {
        const value = await transaction(...args);
        await payOrderWithMock(orderNo);
        return value;
      });
      try {
        expect(await createOrder(input)).toMatchObject({ orderNo, status: "pending", paymentUrl: original.paymentUrl });
      } finally {
        hook.mockRestore();
      }
      expect(await checkoutAction(null, form)).toMatchObject({ ok: true, message: expect.stringContaining("已付款"),
        data: { orderNo, queryPassword: pending.data!.queryPassword, paymentUrl: null } });
      expect(gateway).toHaveBeenCalledTimes(1);
    } finally {
      finish.resolve();
      await placing;
      gateway.mockRestore();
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
        expect(await checkoutAction(null, form)).toMatchObject({ ok: false, message: expect.stringContaining("登录状态已变化") });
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
      const receipt = await checkoutAction(null, form);
      expect(receipt).toMatchObject({
        ok: true, message: expect.stringContaining("已关闭"),
        data: { purchasedItems: [], queryPassword: expect.any(String), paymentUrl: null },
      });
      expect(await checkoutAction(null, form)).toEqual(receipt);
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
