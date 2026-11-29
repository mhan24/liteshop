import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { cards, deliveries, orderItems, orders, payments, skus } from "@/db/schema";
import { createOrder, adminCloseOrder, manualFulfill, sweepExpired } from "@/server/orders";
import { queryOrder } from "@/server/order-query";
import { mockAdapter } from "@/server/payments/mock";
import { litepayAdapter } from "@/server/payments/litepay";
import { lipayTestHelpers } from "./litepay-fixture";
import { payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

describe("SKU 结算与分行履约", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  it("同一请求并发或丢失回执后重试只发起一次支付，且不能跨请求读取回执", async () => {
    const { skuId } = await seedAutoProduct("idempotency", 3);
    const input = { email: "guest@test.dev", checkoutKey: crypto.randomUUID(), items: [{ skuId, unitPriceCents: 100, quantity: 1 }] };
    const createPayment = vi.spyOn(mockAdapter, "createPayment");
    const [first, second] = await Promise.all([createOrder(input), createOrder(input)]);
    expect(first.orderNo).toBe(second.orderNo);
    expect(first.queryPassword).toBe(second.queryPassword);
    expect(await createOrder(input)).toMatchObject({ orderNo: first.orderNo, paymentUrl: expect.any(String) });
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(await db.select().from(payments)).toHaveLength(1);
    expect(await db.select().from(cards).where(eq(cards.status, "reserved"))).toHaveLength(1);
    await expect(createOrder({ ...input, email: "different@test.dev" })).rejects.toMatchObject({ code: "CHECKOUT_CONFLICT" });
    await expect(createOrder(input, 3)).rejects.toMatchObject({ code: "CHECKOUT_CONFLICT" });
  });

  it("同一商品的自动与人工规格独立锁库存、计价和交付，人工交付只执行一次", async () => {
    const { productId, skuId } = await seedAutoProduct("mixed", 1, 149);
    const [manual] = await db.insert(skus).values({ productId, code: "manual", name: "人工开通",
      priceCents: 203, manualStock: 2, inputFields: ["账号"], fulfillmentType: "manual" }).returning();
    const input = { email: "mixed@test.dev", checkoutKey: crypto.randomUUID(),
      items: [{ skuId, unitPriceCents: 149, quantity: 1 }, { skuId: manual!.id, unitPriceCents: 203, quantity: 2 }] };
    await expect(createOrder(input)).rejects.toMatchObject({ code: "FIELDS_CHANGED" });
    const receipt = await createOrder({ ...input, items: [
      { skuId, unitPriceCents: 149, quantity: 1 }, { skuId: manual!.id, unitPriceCents: 203, quantity: 2, inputValues: { "账号": "owner" } },
    ] });
    expect(receipt.totalCents).toBe(555);
    expect((await db.select().from(skus).where(eq(skus.id, manual!.id)))[0]!.manualStock).toBe(0);
    const [manualLine] = await db.select().from(orderItems).where(eq(orderItems.skuId, manual!.id));
    const fulfill = () => manualFulfill(receipt.orderNo, manualLine!.id, "已为 owner 开通", "staff");
    expect((await fulfill()).ok).toBe(false);
    await payOrderWithMock(receipt.orderNo);
    const details = () => queryOrder(input.email, receipt.orderNo, receipt.queryPassword);
    const paid = await details();
    expect(paid?.status).toBe("paid");
    expect(paid?.items.find((line) => line.fulfillmentType === "auto")?.deliveryContent).toContain("CARD-mixed");
    expect(paid?.items.find((line) => line.id === manualLine!.id)).toMatchObject({
      inputValues: { "账号": "owner" }, fulfillmentStatus: "pending", deliveryContent: null,
    });
    expect((await Promise.all([fulfill(), fulfill()])).filter((result) => result.ok)).toHaveLength(1);
    const completed = await details();
    expect(completed?.status).toBe("completed");
    expect(completed?.items.find((line) => line.id === manualLine!.id)?.deliveryContent).toContain("已为 owner 开通");
    expect(await db.select().from(deliveries)).toHaveLength(2);
  });

  it("人工库存并发只卖出可用量，重复关单只释放一次", async () => {
    const { productId } = await seedAutoProduct("manual-stock", 0);
    const [manual] = await db.insert(skus).values({ productId, code: "m", name: "人工",
      priceCents: 100, manualStock: 1, fulfillmentType: "manual" }).returning();
    const place = () => createOrder({ email: "a@test.dev", checkoutKey: crypto.randomUUID(), items: [{ skuId: manual!.id, unitPriceCents: 100, quantity: 1 }] });
    const attempts = await Promise.allSettled([place(), place()]);
    expect(attempts.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const [order] = await db.select().from(orders);
    await Promise.all([adminCloseOrder(order!.orderNo, "staff"), adminCloseOrder(order!.orderNo, "staff")]);
    expect((await db.select().from(skus).where(eq(skus.id, manual!.id)))[0]!.manualStock).toBe(1);
  });

  it("关单外部请求期间先确认的付款优先，随后返回的取消响应不会退回已售库存", async () => {
    const { skuId } = await seedAutoProduct("close-race", 1);
    const { orderNo } = await createOrder({ checkoutKey: crypto.randomUUID(), email: "race@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    vi.spyOn(mockAdapter, "cancelPayment").mockImplementationOnce(async (_gateway, providerRef) => {
      await payOrderWithMock(orderNo);
      return { ok: true, providerRef, message: "success" };
    });
    await adminCloseOrder(orderNo, "staff");
    expect((await db.select().from(orders))[0]).toMatchObject({ status: "completed", cancelRequestedAt: null });
    expect((await db.select().from(cards))[0]!.status).toBe("sold");
    expect(await db.select().from(deliveries)).toHaveLength(1);
  });

  it("一批撤销耗尽时间预算时结束本轮，下轮先处理尚未尝试的订单", async () => {
    const { skuId } = await seedAutoProduct("cancel-backlog", 5);
    const numbers: string[] = [];
    for (let index = 0; index < 5; index++) {
      const order = await createOrder({ email: "a@test.dev", checkoutKey: crypto.randomUUID(), items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
      numbers.push(order.orderNo);
      const requested = new Date(1000 + index);
      await db.update(orders).set({ status: "reconciling", cancelRequestedAt: requested, updatedAt: requested })
        .where(eq(orders.orderNo, order.orderNo));
    }
    let elapsed = 0;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const cancel = vi.spyOn(mockAdapter, "cancelPayment").mockImplementation(async (_gateway, providerRef, orderNo) => {
      elapsed += 15_000;
      return orderNo === numbers[4] ? { ok: true, providerRef, message: "success" } : { ok: false, message: "timeout" };
    });
    expect((await sweepExpired()).closedOrders).toEqual([]);
    expect(cancel).toHaveBeenCalledTimes(4);
    expect((await sweepExpired(1)).closedOrders).toEqual([numbers[4]]);
    expect(cancel).toHaveBeenCalledTimes(5);
  });

  it("建单响应丢失时，以 LitePay 撤销回执补全交易号并关单", async () => {
    const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("cancel-by-number", 1, 1);
    await db.update(payments).set({ providerRef: null }).where(eq(payments.id, payment.id));
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      status_code: 200, message: "success", data: { order_id: order.orderNo, trade_id: payment.providerRef },
    }));
    try {
      expect((await adminCloseOrder(order.orderNo, "staff")).ok).toBe(true);
      expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toMatchObject({ order_id: order.orderNo });
      expect((await db.select().from(payments))[0]).toMatchObject({ providerRef: payment.providerRef, status: "expired" });
      expect((await db.select().from(cards))[0]?.status).toBe("available");
    } finally {
      request.mockRestore();
    }
  });

  it("网关撤销结果不明时继续占卡，worker 恢复后只在网关确认时释放", async () => {
    const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("cancel-retry", 1, 1);
    const cancel = vi.spyOn(litepayAdapter, "cancelPayment").mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ ok: true, providerRef: payment.providerRef, message: "success" });
    await adminCloseOrder(order.orderNo, "staff");
    expect((await db.select().from(orders))[0]).toMatchObject({ status: "reconciling", cancelRequestedAt: expect.any(Date) });
    expect((await db.select().from(cards))[0]!.status).toBe("reserved");
    expect((await sweepExpired()).closedOrders).toContain(order.orderNo);
    expect((await db.select().from(cards))[0]!.status).toBe("available");
    await sweepExpired();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
