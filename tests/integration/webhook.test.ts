import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { cards, deliveries, notifyLogs, orderItems, orders, payments } from "@/db/schema";
import { adminCloseOrder, createOrder, getOrderWithItems, handlePaymentWebhook, resumePayment } from "@/server/orders";
import { litepaySign } from "@/lib/litepay-sign";
import { queryOrder } from "@/server/order-query";
import { recoverCheckout } from "@/server/checkout";
import { encryptSecret, revealSecret } from "@/lib/secret-box";
import * as gateways from "@/server/payments";
import { getLitepayConfig, toGatewayRuntime } from "@/server/payments/litepay";
import { updateConfig } from "@/server/settings";
import { buildMockNotifyBody } from "@/server/payments/mock";
import { lipayTestHelpers } from "./litepay-fixture";
import { recordOrderAudit, resetDb, seedAutoProduct } from "../helpers";

/**
 * 支付回调全流程：验签 → 金额核对 → 幂等 → 状态机 → 原子发卡。
 * mock 渠道用于覆盖确认代码路径；LitePay 渠道单独验真（签名、应答语义）。
 */
describe("支付回调（webhook）", () => {
  beforeEach(async () => {
    await resetDb();
  });

  async function createPendingOrder(slug: string, quantity = 1, cardCount = 5) {
    const { skuId } = await seedAutoProduct(slug, cardCount, 100);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity }] });
    const orderRows = await db.select().from(orders).where(eq(orders.orderNo, r.orderNo));
    const payRows = await db.select().from(payments).where(eq(payments.orderId, orderRows[0]!.id));
    return { r, order: orderRows[0]!, payment: payRows[0]! };
  }

  it("完整购买流程：回调确认 → 卡密发放 → 订单完成", async () => {
    const { r, order, payment } = await createPendingOrder("flow1", 2, 5);
    expect(payment.providerRef).toBeTruthy();

    const result = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({
        orderNo: r.orderNo,
        providerRef: payment.providerRef!,
        amountCents: order.totalCents,
        status: 2,
      })
    );
    expect(result.respond).toBe("success");
    expect(result.handled).toBe(true);
    expect(result.message).toContain("已确认支付并发放卡密");

    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("completed");

    const sold = await db.select().from(cards).where(eq(cards.reservedOrderId, order.id));
    expect(sold).toHaveLength(2);
    expect(sold.every((c) => c.status === "sold")).toBe(true);

    const deliveryRows = await db.select().from(deliveries).where(eq(deliveries.orderId, order.id));
    expect(deliveryRows).toHaveLength(1);
    expect(deliveryRows[0]!.content).toContain("【测试商品 flow1 · 默认】");
    for (const c of sold) expect(deliveryRows[0]!.content).toContain(c.content);
  });

  it("重复回调幂等：不重复发卡、不改变状态", async () => {
    const { r, order, payment } = await createPendingOrder("idem1");
    const body = buildMockNotifyBody({
      orderNo: r.orderNo,
      providerRef: payment.providerRef!,
      amountCents: order.totalCents,
      status: 2,
    });
    expect((await handlePaymentWebhook("mock", body)).handled).toBe(true);
    const repeats = await Promise.all([handlePaymentWebhook("mock", body), handlePaymentWebhook("mock", body)]);
    expect(repeats.every((r) => r.respond === "success" && r.handled)).toBe(true);
    const logs = await db.select().from(notifyLogs).where(eq(notifyLogs.orderNo, order.orderNo));
    expect(logs.map((log) => log.handled)).toEqual([true, true, true]);

    const deliveryRows = await db.select().from(deliveries).where(eq(deliveries.orderId, order.id));
    expect(deliveryRows).toHaveLength(1);
    expect(await db.select().from(cards).where(eq(cards.reservedOrderId, order.id))).toHaveLength(1);
  });

  it("签名错误：拒绝处理并回 success（终止无意义重试）", async () => {
    const { r, order, payment } = await createPendingOrder("sig1");
    const body = buildMockNotifyBody({
      orderNo: r.orderNo,
      providerRef: payment.providerRef!,
      amountCents: order.totalCents,
      status: 2,
    });
    const tampered = JSON.stringify({ ...JSON.parse(body), amount: 9999 });
    const result = await handlePaymentWebhook("mock", tampered);
    expect(result.respond).toBe("success");
    expect(result.handled).toBe(false);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("pending");
  });

  it("金额不匹配：拒绝确认（金额必须等于订单总额）", async () => {
    const { r, order, payment } = await createPendingOrder("amt1");
    const result = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({
        orderNo: r.orderNo,
        providerRef: payment.providerRef!,
        amountCents: order.totalCents - 50,
        status: 2,
      })
    );
    expect(result.respond).toBe("success");
    expect(result.message).toContain("金额不匹配");
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("pending");
  });

  it("LitePay 按原始十进制金额验签并精确比对实付快照", async () => {
    const { order, payment } = await lipayTestHelpers.prepareLitepayOrder("exact-decimal");
    await db.update(payments).set({ expectedAmount: "90071992547.000001" }).where(eq(payments.id, payment.id));
    const notify = (actual: string) => {
      const fields = { trade_id: payment.providerRef, order_id: order.orderNo, status: 2, amount: "1.00", actual_amount: actual };
      const body = JSON.stringify({ ...fields, signature: litepaySign(fields, lipayTestHelpers.token) })
        .replace('"amount":"1.00"', '"amount":1.00').replace(`"actual_amount":"${actual}"`, `"actual_amount":${actual}`);
      return handlePaymentWebhook("litepay", body);
    };
    expect((await notify("90071992547.000002")).respond).toBe("fail");
    expect(await db.$count(deliveries)).toBe(0);
    expect((await notify("90071992547.000001")).handled).toBe(true);
    expect(await db.$count(deliveries)).toBe(1);
  });

  it("支付尝试与订单的美元金额不一致时保留交易和库存", async () => {
    const { order, payment, r, checkoutKey } = await lipayTestHelpers.prepareLitepayOrder("attempt-amount");
    const originalRef = payment.providerRef!;
    await db.update(payments).set({ amountCents: 99 }).where(eq(payments.id, payment.id));
    expect((await getOrderWithItems(order.orderNo))?.paymentUrl).toBeNull();
    expect((await queryOrder(order.email, order.orderNo, r.queryPassword))?.paymentUrl).toBeNull();
    expect((await recoverCheckout(checkoutKey, order.email))?.paymentUrl).toBeNull();
    expect((await resumePayment(order.orderNo, order.email, r.queryPassword)).ok).toBe(false);
    await db.update(payments).set({ providerRef: null }).where(eq(payments.id, payment.id));
    const notify = () => handlePaymentWebhook("litepay", lipayTestHelpers.signedNotify({
      orderNo: order.orderNo, providerRef: originalRef, amountCents: order.totalCents, status: 2,
    }));
    expect((await notify()).respond).toBe("fail");
    expect(await db.select({ status: orders.status }).from(orders)).toEqual([{ status: "pending" }]);
    expect(await db.select({ ref: payments.providerRef }).from(payments)).toEqual([{ ref: null }]);
    expect(await db.$count(cards, eq(cards.status, "reserved"))).toBe(1);
    expect(await db.$count(deliveries)).toBe(0);
    await db.update(payments).set({ amountCents: order.totalCents }).where(eq(payments.id, payment.id));
    expect((await notify()).handled).toBe(true);
  });

  it("非成功通知（status≠2）：记录后忽略，订单不变", async () => {
    const { r, order, payment } = await createPendingOrder("wait1");
    const result = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({
        orderNo: r.orderNo,
        providerRef: payment.providerRef!,
        amountCents: order.totalCents,
        status: 1,
      })
    );
    expect(result.respond).toBe("success");
    expect(result.message).toContain("已忽略");
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("pending");
  });

  it("已关闭订单收到成功回调：登记 late 异常，不发卡", async () => {
    const { r, order, payment } = await createPendingOrder("late1");
    await db.update(orders).set({ status: "closed" }).where(eq(orders.id, order.id));

    const result = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({
        orderNo: r.orderNo,
        providerRef: payment.providerRef!,
        amountCents: order.totalCents,
        status: 2,
      })
    );
    expect(result.respond).toBe("success");
    expect(result.message).toContain("延迟到账");

    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("closed");
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(0);
    const payRows = await db.select().from(payments).where(eq(payments.id, payment.id));
    expect(payRows[0]!.status).toBe("late");
    expect(payRows[0]!.anomaly).toBe("late");
  });

  it("未知订单/未知交易的回调被安全忽略", async () => {
    const result = await handlePaymentWebhook(
      "mock",
      buildMockNotifyBody({
        orderNo: "LS99999999999999",
        providerRef: "mock_ghost",
        amountCents: 100,
        status: 2,
      })
    );
    expect(result.respond).toBe("success");
    expect(result.message).toBe("订单不存在");
  });
});

describe("LitePay 渠道回调", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("签名正确的成功回调：确认支付并发放卡密", async () => {
    const { r, order, payment } = await lipayTestHelpers.prepareLitepayOrder("lp1");
    const body = lipayTestHelpers.signedNotify({
      orderNo: r.orderNo,
      providerRef: payment.providerRef!,
      amountCents: order.totalCents,
      status: 2,
    });

    const result = await handlePaymentWebhook("litepay", body);
    expect(result.respond).toBe("success");
    expect(result.handled).toBe(true);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("completed");
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(1);
  });

  it("建单回执的扩展字段无法存为 JSONB 时仍保留回执、付款链接并正常交付", async () => {
    await lipayTestHelpers.configureGateway();
    const { skuId } = await seedAutoProduct("gateway-archive", 1);
    const extension = { ["标记\0"]: ["\ud800", "普通备注"] };
    const gateway = vi.spyOn(gateways, "getActiveGateway").mockResolvedValue(toGatewayRuntime(await getLitepayConfig()));
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { order_id, amount } = JSON.parse(String(init!.body));
      return Response.json({ status_code: 200, data: { order_id, amount, trade_id: "archive", status: 1,
        payment_url: "https://pay.test.local/pay/archive", expiration_time: 180, extension } });
    });
    try {
      const order = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
        items: [{ skuId, quantity: 1, unitPriceCents: 100 }] });
      expect(order).toMatchObject({ status: "pending", paymentUrl: "https://pay.test.local/pay/archive" });
      const [payment] = await db.select({ kind: sql<string>`jsonb_typeof(${payments.raw})`,
        archive: sql<string>`${payments.raw} #>> '{}'` }).from(payments);
      expect(payment!.kind).toBe("string");
      expect(JSON.parse(payment!.archive)).toMatchObject({ trade_id: "archive", extension });
      const result = await handlePaymentWebhook("litepay", lipayTestHelpers.signedNotify({
        orderNo: order.orderNo, providerRef: "archive", amountCents: 100, status: 2,
      }));
      expect(result.handled).toBe(true);
      expect(await db.$count(deliveries)).toBe(1);
    } finally {
      request.mockRestore();
      gateway.mockRestore();
    }
  });

  it("轮换令牌后按每笔交易的建单密钥验签，两代订单和未知交易互不借用密钥", async () => {
    await lipayTestHelpers.configureGateway();
    const { skuId } = await seedAutoProduct("token-rotation", 3);
    const nextKey = "test-rotated-gateway-token";
    const active = vi.spyOn(gateways, "getActiveGateway").mockImplementation(async () => toGatewayRuntime(await getLitepayConfig()));
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init!.body));
      const { order_id, amount } = body;
      const trade = "T-" + order_id;
      if (String(url).endsWith("/cancel-transaction")) {
        expect(body.signature).toBe(litepaySign(body, nextKey));
        return Response.json({ status_code: 200, message: "success", data: { order_id, trade_id: trade } });
      }
      return Response.json({ status_code: 200, data: { order_id, trade_id: trade, status: 1, amount,
        payment_url: `https://pay.test.local/pay/${trade}`, expiration_time: 180 } });
    });
    const place = () => createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    try {
      const first = await place();
      const expired = await place();
      await updateConfig({ litepayTokenEnc: encryptSecret(nextKey) });
      const second = await place();
      const saved = await db.select().from(payments).orderBy(payments.id);
      expect(saved[0]!.raw).toMatchObject({ order_id: first.orderNo, status: 1 });
      expect(saved.map((p) => revealSecret(p.callbackTokenEnc))).toEqual([lipayTestHelpers.token, lipayTestHelpers.token, nextKey]);
      expect(saved.every((p) => p.callbackTokenEnc?.startsWith("enc:"))).toBe(true);
      const notify = (orderNo: string, key: string) => handlePaymentWebhook("litepay", lipayTestHelpers.signedNotify({
        orderNo, providerRef: "T-" + orderNo, amountCents: 100, status: 2,
      }, key));
      expect((await notify(first.orderNo, nextKey)).respond).toBe("fail");
      expect((await notify(second.orderNo, lipayTestHelpers.token)).respond).toBe("fail");
      expect((await notify("LS20260101000000AAAAAA", nextKey)).respond).toBe("fail");
      expect(await db.select().from(notifyLogs)).toHaveLength(0);
      expect(await db.select().from(deliveries)).toHaveLength(0);
      // The callback may arrive before the trade reference is recorded, even after a key rotation.
      await db.update(payments).set({ providerRef: null }).where(eq(payments.id, saved[0]!.id));
      expect((await notify(first.orderNo, lipayTestHelpers.token)).handled).toBe(true);
      expect((await notify(second.orderNo, nextKey)).handled).toBe(true);
      expect(await db.select().from(deliveries)).toHaveLength(2);
      // LitePay authenticates a new cancellation request with its current API token.
      expect(await adminCloseOrder(expired.orderNo, recordOrderAudit)).toMatchObject({ ok: true, message: expect.stringContaining("已关闭") });
    } finally {
      active.mockRestore();
      request.mockRestore();
    }
  });

  it("继续付款沿用网关交易和付款期限，过期后不再展示链接", async () => {
    const { r, order, payment } = await lipayTestHelpers.prepareLitepayOrder("lp-resume");
    const resume = () => resumePayment(r.orderNo, order.email, r.queryPassword);
    for (const result of await Promise.all([resume(), resume()])) {
      expect(result.ok).toBe(true);
      expect(result.data?.paymentUrl).toBe(payment.paymentUrl);
    }
    await db.update(payments).set({ paymentUrl: "https://pay.test.local/pay/stale-trade" }).where(eq(payments.id, payment.id));
    const stale = (await getOrderWithItems(r.orderNo))!;
    expect(stale.paymentUrl).toBeNull();
    expect((await resume()).ok).toBe(false);
    await db.update(payments).set({ paymentUrl: payment.paymentUrl }).where(eq(payments.id, payment.id));
    await db.update(payments).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(payments.id, payment.id));
    expect((await resume()).ok).toBe(false);
    const attempts = await db.select().from(payments).where(eq(payments.orderId, order.id));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ id: payment.id, providerRef: payment.providerRef, isCurrent: true });
  });

  it("继续使用已签发的 LitePay 收银台无需再读取新交易配置", async () => {
    const { r, order, payment } = await lipayTestHelpers.prepareLitepayOrder("resume-config");
    const gateway = vi.spyOn(gateways, "getActiveGateway").mockRejectedValue(new Error("新交易配置暂不可读"));
    try {
      expect(await resumePayment(r.orderNo, order.email, r.queryPassword)).toMatchObject({
        ok: true, data: { paymentUrl: payment.paymentUrl },
      });
      expect(gateway).not.toHaveBeenCalled();
      expect(await db.$count(payments)).toBe(1);
      await db.delete(orderItems).where(eq(orderItems.orderId, order.id));
      expect(await resumePayment(r.orderNo, order.email, r.queryPassword)).toMatchObject({ ok: false, message: "订单缺少商品明细" });
    } finally {
      gateway.mockRestore();
    }
  });

  it("复用收银台前等待正在提交的关单，返回最新状态", async () => {
    const { r, order } = await lipayTestHelpers.prepareLitepayOrder("resume-closing");
    let resumed: ReturnType<typeof resumePayment>;
    await db.transaction(async (tx) => {
      await tx.update(orders).set({ status: "closed" }).where(eq(orders.id, order.id));
      resumed = resumePayment(r.orderNo, order.email, r.queryPassword);
      await vi.waitFor(async () => {
        const result = await tx.execute(sql`SELECT EXISTS (SELECT FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`);
        expect(result.rows[0]?.waiting).toBe(true);
      });
    });
    expect(await resumed!).toEqual({ ok: false, message: "订单不在待支付状态" });
  });

  it("回调认领丢失响应时同时核对渠道和金额，关闭后到账留作人工核对", async () => {
    const { r, order, payment } = await lipayTestHelpers.prepareLitepayOrder("lp-lost-ref");
    await db.update(payments).set({ providerRef: null }).where(eq(payments.id, payment.id));
    const body = (amountCents: number) => lipayTestHelpers.signedNotify({
      orderNo: r.orderNo, providerRef: payment.providerRef!, amountCents, status: 2,
    });
    expect((await handlePaymentWebhook("litepay", body(order.totalCents + 1))).respond).toBe("fail");
    expect((await db.select().from(payments).where(eq(payments.id, payment.id)))[0]!.providerRef).toBeNull();
    await db.update(payments).set({ channel: "mock" }).where(eq(payments.id, payment.id));
    expect((await handlePaymentWebhook("litepay", body(order.totalCents))).respond).toBe("fail");
    await db.update(payments).set({ channel: "litepay", status: "expired" }).where(eq(payments.id, payment.id));
    await db.update(orders).set({ status: "closed" }).where(eq(orders.id, order.id));
    expect((await handlePaymentWebhook("litepay", body(order.totalCents))).respond).toBe("success");
    const [first] = await db.select().from(payments).where(eq(payments.id, payment.id));
    expect(first?.confirmedAt).toBeInstanceOf(Date);
    expect((await handlePaymentWebhook("litepay", body(order.totalCents))).respond).toBe("success");
    expect((await db.select().from(payments).where(eq(payments.id, payment.id)))[0]).toMatchObject({
      providerRef: payment.providerRef, status: "late", anomaly: "late", confirmedAt: first!.confirmedAt,
    });
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(0);
  });

  it("签名不符：拒绝处理，订单保持待支付", async () => {
    const { r, order, payment } = await lipayTestHelpers.prepareLitepayOrder("lp2");
    const body = lipayTestHelpers.signedNotify({
      orderNo: r.orderNo,
      providerRef: payment.providerRef!,
      amountCents: order.totalCents,
      status: 2,
    });
    const tampered = JSON.stringify({ ...JSON.parse(body), amount: 0.01 });

    const result = await handlePaymentWebhook("litepay", tampered);
    expect(result.respond).toBe("fail");
    expect(result.handled).toBe(false);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("pending");
  });
});
