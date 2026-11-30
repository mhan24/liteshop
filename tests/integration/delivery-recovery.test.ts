import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, pool } from "@/db";
import { cards, deliveries, notifications, notifyLogs, orderItems, orders, payments } from "@/db/schema";
import { adminCloseOrder, createOrder, getOrderWithItems, handlePaymentWebhook, resolveReconcilingAsPaid, resumePayment, retryDelivery, sweepExpired } from "@/server/orders";
import { recoverCheckout } from "@/server/checkout";
import { queryOrder } from "@/server/order-query";
import { env } from "@/lib/env";
import { buildMockNotifyBody, mockAdapter } from "@/server/payments/mock";
import { recordOrderAudit, orderWithPayment, payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

/** 审计回归：发卡补货重试、全有或全无、支付尝试异常安全、重新支付并发与认领 */
describe("发卡恢复与支付尝试", () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function orderRow(orderNo: string) {
    return (await db.select().from(orders).where(eq(orders.orderNo, orderNo)))[0]!;
  }

  it("模拟收银台链接只对当前订单和已启用的模拟驱动有效", async () => {
    const { skuId } = await seedAutoProduct("mock-link", 1);
    const email = "buyer@test.dev", checkoutKey = crypto.randomUUID();
    const receipt = await createOrder({ checkoutKey, email, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const { order, payment } = await orderWithPayment(receipt.orderNo);
    const displayed = async () => [
      (await getOrderWithItems(order.orderNo))?.paymentUrl,
      (await queryOrder(email, order.orderNo, receipt.queryPassword))?.paymentUrl,
      (await recoverCheckout(checkoutKey, email))?.paymentUrl,
    ];
    expect(receipt.paymentUrl).toContain("/pay/mock?");
    const driver = env.PAYMENT_DRIVER;
    try {
      env.PAYMENT_DRIVER = "auto";
      expect(await displayed()).toEqual([null, null, null]);
    } finally {
      env.PAYMENT_DRIVER = driver;
    }
    await db.update(payments).set({ paymentUrl: "/pay/mock?order_no=other&ref=other" }).where(eq(payments.id, payment.id));
    expect(await displayed()).toEqual([null, null, null]);
  });

  it.each(["rejected", "unknown"] as const)("网关说明含零字符时仍提交订单状态和诊断记录：%s", async (kind) => {
    vi.spyOn(mockAdapter, "createPayment").mockResolvedValueOnce({ kind, message: "request error: A\0B" });
    const { skuId } = await seedAutoProduct("gateway-text", 1);
    const receipt = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    expect(receipt.status).toBe(kind === "rejected" ? "closed" : "reconciling");
    const [card] = await db.select({ status: cards.status }).from(cards).where(eq(cards.skuId, skuId));
    expect(card!.status).toBe(kind === "rejected" ? "available" : "reserved");
    const [log] = kind === "rejected"
      ? await db.select({ text: notifyLogs.payload }).from(notifyLogs).where(eq(notifyLogs.orderNo, receipt.orderNo))
      : await db.select({ text: notifications.text }).from(notifications).where(eq(notifications.kind, "order_reconciling"));
    expect(log!.text).toContain("A�B");
  });

  it("待支付订单丢失明细时，查单、状态页和恢复回执均停止提供收银台链接", async () => {
    const { skuId } = await seedAutoProduct("no-cashier", 1);
    const email = "buyer@test.dev", checkoutKey = crypto.randomUUID();
    const receipt = await createOrder({ checkoutKey, email, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    expect(receipt.paymentUrl).toBeTruthy();
    const order = await orderRow(receipt.orderNo);
    await db.delete(orderItems).where(eq(orderItems.orderId, order.id));
    const view = (await queryOrder(email, order.orderNo, receipt.queryPassword))!;
    const page = (await getOrderWithItems(order.orderNo))!;
    const recovered = (await recoverCheckout(checkoutKey, email))!;
    expect([view.paymentUrl, page.paymentUrl, recovered.paymentUrl]).toEqual([null, null, null]);
    expect(recovered).toMatchObject({ orderNo: order.orderNo, queryPassword: receipt.queryPassword, status: "pending" });
  });

  it.each(["callback", "admin"])("缺少全部明细时确认收款，保留库存并通知人工核对：%s", async (source) => {
    const { skuId } = await seedAutoProduct("no-lines", 1);
    const { orderNo } = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const { order, payment } = await orderWithPayment(orderNo);
    await db.delete(orderItems).where(eq(orderItems.orderId, order.id));

    if (source === "callback") {
      const body = buildMockNotifyBody({ orderNo, providerRef: payment.providerRef!, amountCents: 100, status: 2 });
      expect(await handlePaymentWebhook("mock", body)).toMatchObject({ respond: "success", message: expect.stringContaining("缺少商品明细") });
      expect((await handlePaymentWebhook("mock", body)).respond).toBe("success");
    } else {
      await db.update(orders).set({ status: "reconciling" }).where(eq(orders.id, order.id));
      expect(await resolveReconcilingAsPaid(orderNo, recordOrderAudit)).toMatchObject({ ok: true, message: expect.stringContaining("缺少商品明细") });
    }
    expect(await retryDelivery(orderNo, recordOrderAudit)).toMatchObject({ ok: false, message: expect.stringContaining("缺少商品明细") });
    expect(await orderWithPayment(orderNo)).toMatchObject({ order: { status: "paid", completedAt: null }, payment: { status: "confirmed" } });
    expect((await db.select().from(cards).where(eq(cards.reservedOrderId, order.id))).map(c => c.status)).toEqual(["reserved"]);
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(0);
    const notices = await db.select().from(notifications).where(eq(notifications.kind, "paid_undelivered"));
    expect(notices.map(n => n.text)).toEqual([expect.stringContaining(orderNo)]);
    expect(notices[0]!.text).toContain("缺少商品明细");
  });

  it("锁定的卡被删 → 支付后停在 paid 且不卖出任何卡；补货后重试发卡成功", async () => {
    const { skuId, batchId } = await seedAutoProduct("rs1", 2);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 2 }] });
    const order = await orderRow(r.orderNo);
    // 后台误删一张已锁定的卡（旧实现允许）
    const held = await db.select().from(cards).where(eq(cards.reservedOrderId, order.id));
    await db.delete(cards).where(eq(cards.id, held[0]!.id));

    await expect(payOrderWithMock(r.orderNo)).rejects.toThrow(/卡密不足/);
    expect((await orderRow(r.orderNo)).status).toBe("paid");
    // 全有或全无：剩下那张仍是 reserved，没有被「卖出却不交付」
    const after = await db.select().from(cards).where(eq(cards.skuId, skuId));
    expect(after.map((c) => c.status)).toEqual(["reserved"]);
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(0);

    // 补货后重试：从 available 补锁并一次性交付两张
    await db.insert(cards).values({ skuId, batchId, content: "CARD-RESTOCK-1" });
    const retry = await retryDelivery(r.orderNo, recordOrderAudit);
    expect(retry.ok).toBe(true);
    expect((await orderRow(r.orderNo)).status).toBe("completed");
    const delivery = (await db.select().from(deliveries).where(eq(deliveries.orderId, order.id)))[0]!;
    expect(delivery.cardIds).toHaveLength(2);
    expect(delivery.content).toContain("CARD-RESTOCK-1");
    expect(delivery.content).toContain(held[1]!.content);
  });

  it("同一 SKU 重复出现会合并为一行明细，交付内容不重复", async () => {
    const { skuId } = await seedAutoProduct("dup1", 3);
    const r = await createOrder({
      checkoutKey: crypto.randomUUID(),
      email: "buyer@test.dev",
      items: [
        { skuId, unitPriceCents: 100, quantity: 1 },
        { skuId, unitPriceCents: 100, quantity: 1 },
      ],
    });
    await payOrderWithMock(r.orderNo);
    const order = await orderRow(r.orderNo);
    const delivery = (await db.select().from(deliveries).where(eq(deliveries.orderId, order.id)))[0]!;
    expect(delivery.cardIds).toHaveLength(2);
    expect(delivery.content.match(/CARD-dup1-/g)).toHaveLength(2);
  });

  it("网关适配器抛异常 → 订单进入 reconciling（不会停在无有效期的 pending）", async () => {
    const { skuId } = await seedAutoProduct("ex1", 1);
    vi.spyOn(mockAdapter, "createPayment").mockRejectedValueOnce(new Error("boom"));
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    expect(r.status).toBe("reconciling");
    const order = await orderRow(r.orderNo);
    expect(order.status).toBe("reconciling");
    // 卡密保留（网关可能已建单）
    const held = await db.select().from(cards).where(eq(cards.reservedOrderId, order.id));
    expect(held.map((c) => c.status)).toEqual(["reserved"]);
    const pay = (await db.select().from(payments).where(eq(payments.orderId, order.id)))[0]!;
    expect(pay.status).toBe("pending");
  });

  it("建单响应返回前管理员关单，回填交易号但不再交给买家付款", async () => {
    const { skuId } = await seedAutoProduct("close-during-create", 1);
    const original = mockAdapter.createPayment.bind(mockAdapter);
    let reportStarted!: (no: string) => void;
    const started = new Promise<string>((resolve) => { reportStarted = resolve; });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (gateway, input) => {
      reportStarted(input.orderNo);
      await gate;
      return original(gateway, input);
    });
    const creating = createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const no = await started;
    try {
      expect((await adminCloseOrder(no, recordOrderAudit)).ok).toBe(true);
    } finally {
      resume();
    }
    expect(await creating).toMatchObject({ orderNo: no, status: "closed", paymentUrl: null });
    const { payment } = await orderWithPayment(no);
    expect(payment.status).toBe("expired");
    expect(payment.providerRef).toBeTruthy();
  });

  it.each(["lost", "conflict", "rejected"])("早到的付款回调优先于后续建单结果：%s", async (response) => {
    const { skuId } = await seedAutoProduct("early", 1);
    vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (gateway, input) => {
      const callback = await handlePaymentWebhook("mock", buildMockNotifyBody({
        orderNo: input.orderNo, providerRef: "early-ref", amountCents: input.amountCents, status: 2,
      }));
      expect(callback.handled).toBe(true);
      if (response === "lost") return { kind: "unknown", message: "响应丢失" };
      if (response === "rejected") return { kind: "rejected", message: "建单被拒绝" };
      return { kind: "created", payment: {
        providerRef: "different-ref", expectedAmount: null, paymentUrl: "/pay/mock",
        expiresAt: new Date(Date.now() + gateway.timeoutSeconds * 1000), raw: {},
      } };
    });
    const result = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    expect(result).toMatchObject({ status: "completed", paymentUrl: null });
    expect(result.queryPassword).toBeTruthy();
    const { payment, order } = await orderWithPayment(result.orderNo);
    expect(payment).toMatchObject({ status: "confirmed", providerRef: "early-ref" });
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(1);
  });

  it("网关明确返回原交易已关闭时退库存并保留交易号", async () => {
    const { skuId } = await seedAutoProduct("closed", 1);
    vi.spyOn(mockAdapter, "createPayment").mockResolvedValueOnce({
      kind: "closed", providerRef: "closed-ref", message: "网关订单已取消",
    });
    const result = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    expect(result).toMatchObject({ status: "closed", paymentUrl: null });
    const { payment } = await orderWithPayment(result.orderNo);
    expect(payment).toMatchObject({ status: "expired", providerRef: "closed-ref" });
    expect((await db.select().from(cards))[0]!.status).toBe("available");
  });

  it("建单和撤销回执的交易号冲突时保留库存，随后按已知交易号重新撤销", async () => {
    const { skuId } = await seedAutoProduct("cancel-ref-race", 1);
    const creating = Promise.withResolvers<string>();
    const cancelled = Promise.withResolvers<void>();
    const finishCreate = Promise.withResolvers<void>();
    const finishCancel = Promise.withResolvers<void>();
    const create = mockAdapter.createPayment.bind(mockAdapter);
    vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (gateway, input) => {
      creating.resolve(input.orderNo);
      await finishCreate.promise;
      return create(gateway, input);
    });
    const cancel = vi.spyOn(mockAdapter, "cancelPayment").mockImplementationOnce(async () => {
      cancelled.resolve();
      await finishCancel.promise;
      return { ok: true, providerRef: "another-trade", message: "success" };
    });
    const placing = createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const orderNo = await creating.promise;
    const closing = adminCloseOrder(orderNo, recordOrderAudit);
    try {
      await cancelled.promise;
      finishCreate.resolve();
      expect(await placing).toMatchObject({ status: "reconciling", paymentUrl: null });
    } finally {
      finishCreate.resolve();
      finishCancel.resolve();
      await closing;
    }
    const { order, payment } = await orderWithPayment(orderNo);
    expect(order.status).toBe("reconciling");
    expect(payment.providerRef).toMatch(/^mock_/);
    expect((await db.select().from(cards))[0]?.status).toBe("reserved");
    expect((await sweepExpired()).closedOrders).toEqual([orderNo]);
    expect(cancel.mock.calls.map((args) => args[1])).toEqual([null, payment.providerRef]);
  });

  it("交易号已属于另一订单时，已关闭回执转入对账并保留库存", async () => {
    const { skuId } = await seedAutoProduct("closed-trade-collision", 2);
    const place = () => createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const first = await place();
    const previous = await orderWithPayment(first.orderNo);
    vi.spyOn(mockAdapter, "createPayment").mockResolvedValueOnce({
      kind: "closed", providerRef: previous.payment.providerRef!, message: "网关报告原交易已关闭",
    });
    const result = await place();
    expect(result).toMatchObject({ status: "reconciling", paymentUrl: null });
    expect((await orderWithPayment(result.orderNo)).payment).toMatchObject({ status: "pending", providerRef: null });
    expect((await orderWithPayment(first.orderNo)).order.status).toBe("pending");
    expect((await db.select().from(cards)).map((card) => card.status)).toEqual(["reserved", "reserved"]);
  });

  it("建单响应丢失（providerRef 为空）时验签回调可认领当前尝试并发卡", async () => {
    const { skuId } = await seedAutoProduct("cl1", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const { order, payment } = await orderWithPayment(r.orderNo);
    await db.update(payments).set({ providerRef: null }).where(eq(payments.id, payment.id));

    const result = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({ orderNo: r.orderNo, providerRef: "lost-ref-1", amountCents: order.totalCents, status: 2 })
    );
    expect(result.handled).toBe(true);
    expect((await orderRow(r.orderNo)).status).toBe("completed");
  });

  it("继续付款等到订单行锁释放时，新收银台链接已经到期", async () => {
    const { skuId } = await seedAutoProduct("expired-cashier", 1);
    const email = "buyer@test.dev";
    const order = await createOrder({ checkoutKey: crypto.randomUUID(), email, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const client = await pool.connect();
    const locked = Promise.withResolvers<void>();
    const create = mockAdapter.createPayment;
    vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (...args) => {
      const result = await create(...args);
      if (result.kind !== "created") throw new Error("测试网关未建单");
      await client.query("SELECT id FROM orders WHERE order_no=$1 FOR UPDATE", [order.orderNo]);
      result.payment.expiresAt = new Date(Date.now() + 200);
      locked.resolve();
      return result;
    });
    try {
      await client.query("BEGIN");
      const resumed = resumePayment(order.orderNo, email, order.queryPassword);
      await Promise.race([locked.promise, resumed.then(() => { throw new Error("未进入网关"); })]);
      await client.query("SELECT pg_sleep(0.25)");
      await client.query("COMMIT");
      const response = await resumed;
      expect(response.ok).toBe(false);
      expect(response.data?.paymentUrl).toBeUndefined();
      expect((await orderRow(order.orderNo)).status).toBe("pending");
      expect((await db.select().from(cards))[0]?.status).toBe("reserved");
    } finally {
      client.release(true);
    }
  });

  it("重新支付：需要查单密码；旧尝试作废，旧交易到账记 late", async () => {
    const cancellation = vi.spyOn(mockAdapter, "cancelPayment");
    const { skuId } = await seedAutoProduct("rp1", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const { order, payment: first } = await orderWithPayment(r.orderNo);

    expect((await resumePayment(r.orderNo, "buyer@test.dev", "")).ok).toBe(false);
    const resumed = await resumePayment(r.orderNo, "buyer@test.dev", r.queryPassword);
    expect(resumed.ok).toBe(true);
    expect(resumed.data?.paymentUrl).toBeTruthy();
    expect(cancellation).not.toHaveBeenCalled();

    const current = await db
      .select()
      .from(payments)
      .where(and(eq(payments.orderId, order.id), eq(payments.isCurrent, true)));
    expect(current).toHaveLength(1);
    expect(current[0]!.id).not.toBe(first.id);

    const late = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({ orderNo: r.orderNo, providerRef: first.providerRef!, amountCents: order.totalCents, status: 2 })
    );
    expect(late.handled).toBe(false);
    expect((await db.select().from(payments).where(eq(payments.id, first.id)))[0]!.status).toBe("late");
    expect((await orderRow(r.orderNo)).status).toBe("pending");
    await payOrderWithMock(r.orderNo);
    expect((await orderRow(r.orderNo)).status).toBe("completed");
    expect(await db.$count(deliveries, eq(deliveries.orderId, order.id))).toBe(1);
  });

  it.each(["rejected", "unknown"] as const)("前一笔网关调用仍在途时继续支付不会创建新尝试：%s", async (kind) => {
    const { skuId } = await seedAutoProduct("unresolved-attempt", 1);
    const buyer = "buyer@test.dev";
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: buyer, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gateway = vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { kind, message: "网关请求未完成" };
    });
    const first = resumePayment(r.orderNo, buyer, r.queryPassword);
    await entered.promise;
    try {
      const concurrent = await resumePayment(r.orderNo, buyer, r.queryPassword);
      expect(concurrent.ok).toBe(false);
      expect(concurrent.message).toContain("正在确认");
      expect(gateway).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await first;
    }
    const order = await orderRow(r.orderNo);
    expect(order.status).toBe(kind === "rejected" ? "closed" : "reconciling");
    expect((await db.select().from(cards))[0]!.status).toBe(kind === "rejected" ? "available" : "reserved");
    expect(await db.select().from(payments).where(eq(payments.orderId, order.id))).toHaveLength(2);
  });

  it.each(["rejected", "closed"] as const)("关单时网关尚未找到交易，建单稍后明确无应付交易时完成关单：%s", async (kind) => {
    const { skuId } = await seedAutoProduct("closing-in-flight", 1);
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(mockAdapter, "createPayment").mockImplementationOnce(async (_gateway, input) => {
      entered.resolve(input.orderNo);
      await release.promise;
      return kind === "closed" ? { kind, providerRef: "closed", message: "原交易已关闭" } : { kind, message: "网关拒绝建单" };
    });
    vi.spyOn(mockAdapter, "cancelPayment").mockResolvedValueOnce({ ok: false, message: "交易尚不存在" });
    const creating = createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const orderNo = await entered.promise;
    try {
      await adminCloseOrder(orderNo, recordOrderAudit);
      expect((await orderRow(orderNo)).status).toBe("reconciling");
      expect((await db.select().from(cards))[0]!.status).toBe("reserved");
    } finally {
      release.resolve();
      await expect(creating).resolves.toMatchObject({ status: "closed", paymentUrl: null, queryPassword: expect.any(String) });
    }
    expect((await orderRow(orderNo)).status).toBe("closed");
    expect((await db.select().from(cards))[0]!.status).toBe("available");
  });

  it("并发重新支付只会留下一条当前尝试", async () => {
    const { skuId } = await seedAutoProduct("rp2", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const order = await orderRow(r.orderNo);
    await Promise.all(
      Array.from({ length: 4 }, () => resumePayment(r.orderNo, "buyer@test.dev", r.queryPassword))
    );
    const current = await db
      .select()
      .from(payments)
      .where(and(eq(payments.orderId, order.id), eq(payments.isCurrent, true)));
    expect(current).toHaveLength(1);
  });
});
