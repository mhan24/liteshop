import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { appConfig, cards, deliveries, notifications, orderItems, orders, payments, skus } from "@/db/schema";
import { createOrder, adminCloseOrder, handlePaymentWebhook, manualFulfill, resolveReconcilingAsNotCreated, sweepExpired } from "@/server/orders";
import { listOperations } from "@/server/operations";
import { queryOrder } from "@/server/order-query";
import { mockAdapter } from "@/server/payments/mock";
import * as gateways from "@/server/payments";
import { getLitepayConfig, litepayAdapter, toGatewayRuntime } from "@/server/payments/litepay";
import { updateConfig } from "@/server/settings";
import { lipayTestHelpers } from "./litepay-fixture";
import { recordOrderAudit, payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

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
    await expect(createOrder(input, 3)).rejects.toMatchObject({ code: "CHECKOUT_OWNER_CHANGED" });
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
    const fulfill = () => db.transaction((tx) => manualFulfill(tx, receipt.orderNo, manualLine!.id, "已为 owner 开通", "staff"));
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
    await Promise.all([adminCloseOrder(order!.orderNo, recordOrderAudit), adminCloseOrder(order!.orderNo, recordOrderAudit)]);
    expect((await db.select().from(skus).where(eq(skus.id, manual!.id)))[0]!.manualStock).toBe(1);
  });

  it("关单外部请求期间先确认的付款优先，随后返回的取消响应不会退回已售库存", async () => {
    const { skuId } = await seedAutoProduct("close-race", 1);
    const { orderNo } = await createOrder({ checkoutKey: crypto.randomUUID(), email: "race@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    vi.spyOn(mockAdapter, "cancelPayment").mockImplementationOnce(async (_gateway, providerRef) => {
      await payOrderWithMock(orderNo);
      return { ok: true, providerRef, message: "success" };
    });
    await adminCloseOrder(orderNo, recordOrderAudit);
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

  it("网关终态回执的交易号带空格时保留库存，待有效回执后再关单", async () => {
    const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("padded-close", 1, 1);
    await db.update(payments).set({ providerRef: null }).where(eq(payments.id, payment.id));
    const receipt = (ref: string) => Response.json({ status_code: 200, message: "success",
      data: { order_id: order.orderNo, trade_id: ref } });
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(receipt(" T1 "));
    await adminCloseOrder(order.orderNo, recordOrderAudit);
    expect((await db.select().from(orders))[0]?.status).toBe("reconciling");
    expect((await db.select().from(payments))[0]?.providerRef).toBeNull();
    expect((await db.select().from(cards))[0]).toMatchObject({ status: "reserved", reservedOrderId: order.id });
    request.mockResolvedValueOnce(receipt("T1"));
    expect((await sweepExpired()).closedOrders).toEqual([order.orderNo]);
    expect((await db.select().from(payments))[0]).toMatchObject({ status: "expired", providerRef: "T1" });
    expect((await db.select().from(cards))[0]).toMatchObject({ status: "available", reservedOrderId: null });
  });

  it("建单响应丢失时，以 LitePay 撤销回执补全交易号并关单", async () => {
    const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("cancel-by-number", 1, 1);
    await db.update(payments).set({ providerRef: null }).where(eq(payments.id, payment.id));
    const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
      status_code: 200, message: "success", data: { order_id: order.orderNo, trade_id: payment.providerRef },
    }));
    try {
      expect((await adminCloseOrder(order.orderNo, recordOrderAudit)).ok).toBe(true);
      expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toMatchObject({ order_id: order.orderNo });
      expect((await db.select().from(payments))[0]).toMatchObject({ providerRef: payment.providerRef, status: "expired" });
      expect((await db.select().from(cards))[0]?.status).toBe("available");
    } finally {
      request.mockRestore();
    }
  });

  it.each(["此订单的付款方式暂不可用，请稍后重试", "收款扫描尚未就绪或行情不可用，暂停接单"])(
    "LitePay 已登记交易后返回「%s」时保留库存，随后到账可以正常发卡", async (message) => {
      const requests: string[] = [];
      const server = createServer(async (req, res) => {
        const { order_id } = await json(req) as { order_id: string };
        requests.push(order_id);
        res.end(JSON.stringify({ status_code: 400, message }));
      });
      try {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        await lipayTestHelpers.configureGateway();
        await updateConfig({ litepayApiBase: "http://127.0.0.1:" + (server.address() as AddressInfo).port });
        vi.spyOn(gateways, "getActiveGateway").mockResolvedValue(toGatewayRuntime(await getLitepayConfig()));
        const { skuId } = await seedAutoProduct("gateway-method-outage", 1);
        const input = { email: "a@test.dev", checkoutKey: crypto.randomUUID(), items: [{ skuId, unitPriceCents: 100, quantity: 1 }] };
        const receipt = await createOrder(input);
        expect(receipt).toMatchObject({ status: "reconciling", paymentUrl: null });
        expect(await createOrder(input)).toMatchObject({ orderNo: receipt.orderNo, status: "reconciling" });
        expect(requests).toEqual([receipt.orderNo]);
        expect((await db.select().from(cards))[0]?.status).toBe("reserved");
        const callback = lipayTestHelpers.signedNotify({ orderNo: receipt.orderNo, providerRef: "restored-trade", amountCents: 100, status: 2 });
        expect((await handlePaymentWebhook("litepay", callback)).handled).toBe(true);
        expect((await db.select().from(payments))[0]).toMatchObject({ providerRef: "restored-trade", status: "confirmed" });
        expect((await db.select().from(cards))[0]?.status).toBe("sold");
        expect(await db.select().from(deliveries)).toHaveLength(1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

  it.each([128, 129])("交易号长度为 %i 时建单与到账使用同一边界", async (length) => {
    await lipayTestHelpers.configureGateway();
    vi.spyOn(gateways, "getActiveGateway").mockResolvedValue(toGatewayRuntime(await getLitepayConfig()));
    const tradeId = "T".repeat(length);
    const paymentUrl = `https://pay.test.local/pay/${tradeId}`;
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      const { order_id, amount } = JSON.parse(String(init?.body));
      return Response.json({ status_code: 200, data: {
        order_id, amount, trade_id: tradeId, payment_url: paymentUrl, expiration_time: 300, status: 1,
      } });
    });
    const { skuId } = await seedAutoProduct("gateway-ref", 1);
    const receipt = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const valid = length === 128;
    expect(receipt).toMatchObject({ status: valid ? "pending" : "reconciling", paymentUrl: valid ? paymentUrl : null });
    const callback = lipayTestHelpers.signedNotify({ orderNo: receipt.orderNo, providerRef: tradeId, amountCents: 100, status: 2 });
    expect((await handlePaymentWebhook("litepay", callback)).handled).toBe(valid);
    expect(await db.$count(cards, eq(cards.status, valid ? "sold" : "reserved"))).toBe(1);
    expect(await db.$count(deliveries)).toBe(valid ? 1 : 0);
  });

  it.each(["HTTP 502", "业务 500"])("网关返回%s时保留库存，核款通知只记录错误码", async (failure) => {
    await lipayTestHelpers.configureGateway();
    vi.spyOn(gateways, "getActiveGateway").mockResolvedValue(toGatewayRuntime(await getLitepayConfig()));
    const diagnostic = "internal-upstream-diagnostic";
    const response = failure === "HTTP 502"
      ? new Response(diagnostic, { status: 502 })
      : Response.json({ status_code: 500, message: diagnostic });
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);
    const { skuId } = await seedAutoProduct("gateway-diagnostic", 1);
    const receipt = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    expect(receipt).toMatchObject({ status: "reconciling", paymentUrl: null });
    expect(await db.$count(cards, eq(cards.status, "reserved"))).toBe(1);
    const [notice] = await db.select().from(notifications).where(eq(notifications.kind, "order_reconciling"));
    expect(notice?.text).toContain(failure);
    expect(notice?.text).not.toContain(diagnostic);
  });

  it("切换收款网关后，另一网关对陌生交易的撤销回执不能释放原库存", async () => {
    const requests: string[][] = [[], []];
    const servers = requests.map((received) => createServer(async (req, res) => {
      const { order_id, trade_id, amount } = await json(req) as { order_id: string; trade_id?: string; amount?: number };
      received.push(req.url!);
      const trade = trade_id ?? "local-trade";
      // Like LitePay, a new installation can acknowledge a cancellation intent for an unseen order.
      const data = req.url!.endsWith("/cancel-transaction") ? { order_id, trade_id: trade } :
        { order_id, amount, trade_id: trade, status: 1, expiration_time: 120, payment_url: "https://cashier.test/pay/" + trade };
      res.end(JSON.stringify({ status_code: 200, message: "success", data }));
    }));
    try {
      const [first, second] = await Promise.all(servers.map(async (server) => {
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      }));
      await lipayTestHelpers.configureGateway();
      await updateConfig({ litepayApiBase: first });
      vi.spyOn(gateways, "getActiveGateway").mockImplementation(async () => toGatewayRuntime(await getLitepayConfig()));
      const { skuId } = await seedAutoProduct("gateway-change", 1);
      const { orderNo } = await createOrder({ email: "a@test.dev", checkoutKey: crypto.randomUUID(),
        items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
      await updateConfig({ litepayApiBase: second });
      await adminCloseOrder(orderNo, recordOrderAudit);
      expect((await db.select().from(orders))[0]).toMatchObject({ status: "reconciling", cancelRequestedAt: null });
      expect((await db.select().from(cards))[0]!.status).toBe("reserved");
      await updateConfig({ litepayApiBase: first });
      await sweepExpired();
      expect(requests).toEqual([["/api/v1/order/create-order"], []]);
      expect(await db.select().from(notifications).where(eq(notifications.kind, "order_reconciling"))).toHaveLength(1);
      const callback = lipayTestHelpers.signedNotify({ orderNo, providerRef: "local-trade", amountCents: 100, status: 2 });
      expect((await handlePaymentWebhook("litepay", callback)).handled).toBe(true);
      expect((await db.select().from(orders))[0]!.status).toBe("completed");
      expect((await db.select().from(cards))[0]!.status).toBe("sold");
    } finally {
      await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    }
  });

  it("同一轮清扫中运营切换收款网关，尚未发出的撤销保留给运营核款", async () => {
    const received: string[] = [];
    const server = createServer(async (req, res) => {
      const body = await json(req) as { order_id: string; trade_id: string };
      received.push(body.order_id);
      if (received.length === 4) {
        // 独立 Web 进程保存了设置，无法清除当前 Worker 内存里的配置。
        await db.update(appConfig).set({ data: sql`jsonb_set(${appConfig.data}, '{litepayApiBase}', '"http://127.0.0.1:1"')` });
      }
      res.end(JSON.stringify({ status_code: 200, message: "success", data: body }));
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      for (let i = 0; i < 5; i++) await lipayTestHelpers.prepareLitepayOrder(`rotate-while-closing-${i}`, 1, 1);
      const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      await updateConfig({ litepayApiBase: origin });
      await db.update(payments).set({ gatewayOrigin: origin });
      await db.update(orders).set({ expiresAt: new Date(0) });

      const result = await sweepExpired();
      expect(received).toHaveLength(4);
      expect(result.closedOrders.sort()).toEqual(received.sort());
      expect(await db.$count(cards, eq(cards.status, "reserved"))).toBe(1);
      const [held] = await db.select().from(orders).where(eq(orders.status, "reconciling"));
      expect(held?.cancelRequestedAt).toBeNull();
      expect((await listOperations("review", 1)).rows.map(row => row.orderNo)).toEqual([held!.orderNo]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("升级前缺少来源的支付保留 HTTPS 链接，到期后进入后台待核款", async () => {
    const { r, order, payment } = await lipayTestHelpers.prepareLitepayOrder("no-gateway-snapshot", 1, 1);
    await db.update(payments).set({ gatewayOrigin: null }).where(eq(payments.id, payment.id));
    const query = () => queryOrder(order.email, order.orderNo, r.queryPassword);
    expect((await query())?.paymentUrl).toBe(payment.paymentUrl);
    await db.update(orders).set({ expiresAt: new Date(0) }).where(eq(orders.id, order.id));
    expect((await query())?.paymentUrl).toBeNull();
    const cancel = vi.spyOn(litepayAdapter, "cancelPayment");
    await sweepExpired();
    await sweepExpired();
    expect(cancel).not.toHaveBeenCalled();
    expect((await db.select().from(orders))[0]).toMatchObject({ status: "reconciling", cancelRequestedAt: null });
    expect((await listOperations("review", 1)).rows.map((o) => o.orderNo)).toEqual([order.orderNo]);
    expect((await resolveReconcilingAsNotCreated(order.orderNo, recordOrderAudit)).ok).toBe(true);
    expect((await db.select().from(cards))[0]!.status).toBe("available");
  });

  it.each(["已支付订单不能关闭", "已支付订单缺少唯一到账证据，需人工核对"])(
    "清扫已到期订单时网关报告「%s」，仅提示核款一次并等待可信的到账结果", async (message) => {
      const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("paid-while-expiring", 1, 1);
      const cancel = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ status_code: 400, message }));
      await db.update(orders).set({ expiresAt: new Date(0) }).where(eq(orders.id, order.id));
      await sweepExpired();
      await sweepExpired();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect((await db.select().from(orders))[0]).toMatchObject({ status: "reconciling", cancelRequestedAt: null });
      expect((await db.select().from(cards))[0]?.status).toBe("reserved");
      expect(await db.select().from(deliveries)).toHaveLength(0);
      const notices = await db.select().from(notifications).where(eq(notifications.kind, "order_reconciling"));
      expect(notices).toHaveLength(1);
      expect(notices[0]!.text).toContain(message);
      const callback = lipayTestHelpers.signedNotify({ orderNo: order.orderNo, providerRef: payment.providerRef!, amountCents: 100, status: 2 });
      expect((await handlePaymentWebhook("litepay", callback)).handled).toBe(true);
      expect((await db.select().from(cards))[0]?.status).toBe("sold");
      expect(await db.select().from(deliveries)).toHaveLength(1);
    });

  it("网关撤销结果不明时继续占卡，worker 恢复后只在网关确认时释放", async () => {
    const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("cancel-retry", 1, 1);
    const cancel = vi.spyOn(litepayAdapter, "cancelPayment").mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ ok: true, providerRef: payment.providerRef, message: "success" });
    await adminCloseOrder(order.orderNo, recordOrderAudit);
    expect((await db.select().from(orders))[0]).toMatchObject({ status: "reconciling", cancelRequestedAt: expect.any(Date) });
    expect((await db.select().from(cards))[0]!.status).toBe("reserved");
    expect((await sweepExpired()).closedOrders).toContain(order.orderNo);
    expect((await db.select().from(cards))[0]!.status).toBe("available");
    await sweepExpired();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
