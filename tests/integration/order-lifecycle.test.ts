import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { db, pool } from "@/db";
import { cards, deliveries, orderItems, orders, payments, skus } from "@/db/schema";
import {
  cancelPendingOrder,
  createOrder,
  getOrderWithItems,
  resolveReconcilingAsNotCreated,
  resolveReconcilingAsPaid,
  retryDelivery,
  sweepExpired,
} from "@/server/orders";
import * as support from "@/server/support";
import { guestOrder, ownedOrder } from "@/server/buyers";
import { queryOrder, readOrderView } from "@/server/order-query";
import { listOperations, operationCounts } from "@/server/operations";
import { deliverPaidLines } from "@/server/fulfillment";
import { recordOrderAudit, payOrderWithMock, resetDb, seedAutoProduct } from "../helpers";

/** 查单密码验证、过期清扫、取消、对账与重试发卡 */
describe("订单查询与生命周期", () => {
  it("付款页、会员详情和游客查单将无法存储的查询文本视为无匹配", async () => {
    for (const text of ["复制\0内容", "\ud800"]) {
      await expect(getOrderWithItems(text)).resolves.toBeNull();
      await expect(ownedOrder(1, text)).resolves.toBeNull();
      await expect(guestOrder("buyer@test.dev", text, "2AAAAAAA")).resolves.toBeNull();
      await expect(guestOrder(text, "LS0001", "2AAAAAAA")).resolves.toBeNull();
    }
  });
  beforeEach(async () => {
    await resetDb();
  });

  async function setupCompletedOrder(slug: string) {
    const { skuId } = await seedAutoProduct(slug, 3, 100);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    await payOrderWithMock(r.orderNo);
    const order = (await db.select().from(orders).where(eq(orders.orderNo, r.orderNo)))[0]!;
    return { r, order };
  }

  it("待办计数在同一条查询中统计明细、订单与工单，空库也返回零", async () => {
    expect(await operationCounts()).toEqual({ manual: 0, review: 0, stock: 0, support: 0 });
    const { productId, skuId } = await seedAutoProduct("dashboard", 1);
    const [manual] = await db.insert(skus).values({ productId, name: "人工服务", code: "work", priceCents: 100,
      fulfillmentType: "manual", manualStock: 2 }).returning({ id: skus.id });
    const input = { email: "ops@test.dev", checkoutKey: crypto.randomUUID(), items: [
      { skuId, unitPriceCents: 100, quantity: 1 }, { skuId: manual!.id, unitPriceCents: 100, quantity: 2 },
    ] };
    const receipt = await createOrder(input);
    const [order] = await db.update(orders).set({ status: "paid" }).where(eq(orders.orderNo, receipt.orderNo)).returning();
    await db.update(payments).set({ anomaly: "late" }).where(eq(payments.orderId, order!.id));
    const lines = await db.select().from(orderItems).where(eq(orderItems.orderId, order!.id));
    for (const line of lines) expect((await support.openSupportCase(order!.id, line.id, "进度", 0)).ok).toBe(true);
    const reads = vi.spyOn(pool, "query");
    try {
      expect(await operationCounts()).toEqual({ manual: 1, review: 1, stock: 1, support: 2 });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  it("查询：三因子正确返回交付内容；任一因子错误返回 null", async () => {
    const { r } = await setupCompletedOrder("q1");
    const good = await queryOrder("buyer@test.dev", r.orderNo, r.queryPassword);
    expect(good).not.toBeNull();
    expect(good!.status).toBe("completed");
    expect(good!.items[0]!.deliveryContent).toContain("CARD-");

    expect(await queryOrder("wrong@test.dev", r.orderNo, r.queryPassword)).toBeNull();
    expect(await queryOrder("buyer@test.dev", r.orderNo, "2AAAAAAA")).toBeNull();
    expect(await queryOrder("buyer@test.dev", "LS00000000000000", r.queryPassword)).toBeNull();
  });

  async function payDuringRead<T>(orderNo: string, table: "order_items" | "deliveries", read: () => Promise<T>) {
    let reading!: Promise<T>;
    await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE ${sql.identifier(table)} IN ACCESS EXCLUSIVE MODE`);
      reading = read();
      await vi.waitFor(async () => {
        const waiting = await tx.execute(sql`SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted
          AND relation = ${table}::regclass AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked`);
        expect(waiting.rows[0]?.blocked).toBe(true);
      }, { timeout: 3000 });
      const [order] = await tx.update(orders).set({ status: "paid", paidAt: new Date() })
        .where(eq(orders.orderNo, orderNo)).returning({ id: orders.id });
      await tx.update(payments).set({ status: "confirmed" }).where(eq(payments.orderId, order!.id));
      expect(await deliverPaidLines(tx, order!.id)).toMatchObject({ completed: true });
    });
    return reading;
  }

  it("付款与查询并发时，订单、交付和支付链接来自同一快照", async () => {
    const { skuId } = await seedAutoProduct("view-snapshot", 1);
    const result = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const authorized = (await guestOrder("buyer@test.dev", result.orderNo, result.queryPassword))!;
    const first = await payDuringRead(result.orderNo, "order_items", () => readOrderView(authorized.id));
    expect(first).toMatchObject({
      status: "pending", paymentUrl: expect.any(String),
      items: [{ fulfillmentStatus: "pending", deliveryContent: null }],
    });
    expect(await readOrderView(authorized.id)).toMatchObject({
      status: "completed", paymentUrl: null,
      items: [{ fulfillmentStatus: "delivered", deliveryContent: expect.stringContaining("CARD-view-snapshot") }],
    });
  });

  it("邮箱无法单独获取订单（不允许仅凭邮箱访问）", async () => {
    const { r } = await setupCompletedOrder("q2");
    expect(await queryOrder("buyer@test.dev", "", r.queryPassword)).toBeNull();
    expect(await queryOrder("buyer@test.dev", r.orderNo, "")).toBeNull();
  });

  it("后台列表读取明细期间到账，订单状态和卡密批次仍属同一快照", async () => {
    const { skuId, batchId, contents } = await seedAutoProduct("admin-snapshot", 1);
    const { orderNo } = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev",
      items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const reads = vi.spyOn(pg.Client.prototype, "query");
    try {
      await listOperations("", 1);
      const statements = reads.mock.calls.map(([query]) => typeof query === "string" ? query : (query as { text: string }).text).join("\n");
      expect(statements).toContain('"deliveries"');
      expect(statements).not.toContain('"card_batches"');
    } finally {
      reads.mockRestore();
    }
    const page = await payDuringRead(orderNo, "deliveries", () => listOperations("", 1));
    const first = page.rows[0];
    expect(first?.status).toBe("pending");
    expect(first?.lines[0]?.receipt).toBeFalsy();
    expect((await listOperations("", 1)).rows[0]).toMatchObject({
      status: "completed", lines: [{ receipt: { content: expect.stringContaining(contents[0]!), batches: [`#${batchId} 测试批次`] } }],
    });
  });

  it("过期清扫：关闭订单、释放卡密、支付记录作废", async () => {
    const { skuId } = await seedAutoProduct("sw1", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const order = (await db.select().from(orders).where(eq(orders.orderNo, r.orderNo)))[0]!;
    await db.update(orders).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(orders.id, order.id));

    expect((await queryOrder("buyer@test.dev", r.orderNo, r.queryPassword))?.paymentUrl).toBeNull();
    const result = await sweepExpired();
    expect(result.closedOrders).toContain(r.orderNo);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("closed");
    expect(await db.select().from(cards).where(eq(cards.skuId, skuId)))
      .toMatchObject([{ status: "available", reservedOrderId: null }]);
    const payRows = await db.select().from(payments).where(eq(payments.orderId, order.id));
    expect(payRows[0]!.status).toBe("expired");
  });

  it("建单中断后无有效期的订单转入对账，保留卡密，刚创建的订单继续等待", async () => {
    const { skuId } = await seedAutoProduct("stalled", 2);
    const create = () => createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const stalled = await create();
    const active = await create();
    await db.update(orders).set({ expiresAt: null, updatedAt: new Date(Date.now() - 180_000) }).where(eq(orders.orderNo, stalled.orderNo));
    await db.update(orders).set({ expiresAt: null, updatedAt: new Date() }).where(eq(orders.orderNo, active.orderNo));
    expect((await sweepExpired()).closedOrders).toEqual([]);
    const [held] = await db.select().from(orders).where(eq(orders.orderNo, stalled.orderNo));
    expect(held!.status).toBe("reconciling");
    expect((await db.select().from(cards).where(eq(cards.reservedOrderId, held!.id)))[0]!.status).toBe("reserved");
    expect((await db.select().from(orders).where(eq(orders.orderNo, active.orderNo)))[0]!.status).toBe("pending");
  });

  it("库存预留后、支付尝试落库前进程退出，清扫直接关单并释放卡密", async () => {
    const { skuId } = await seedAutoProduct("stalled-before-payment", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const [order] = await db.update(orders).set({ expiresAt: null, updatedAt: new Date(Date.now() - 180_000) })
      .where(eq(orders.orderNo, r.orderNo)).returning({ id: orders.id });
    await db.delete(payments).where(eq(payments.orderId, order!.id));

    expect((await sweepExpired()).closedOrders).toEqual([r.orderNo]);
    expect((await db.select().from(orders).where(eq(orders.id, order!.id)))[0]?.status).toBe("closed");
    expect(await db.select().from(cards).where(eq(cards.skuId, skuId))).toMatchObject([
      { status: "available", reservedOrderId: null },
    ]);
  });

  it("买家取消：三因子校验 + 卡密退回库存", async () => {
    const { skuId } = await seedAutoProduct("c1", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const order = (await db.select().from(orders).where(eq(orders.orderNo, r.orderNo)))[0]!;

    expect((await cancelPendingOrder(r.orderNo, "wrong@test.dev", r.queryPassword)).ok).toBe(false);
    // 回归：仅凭订单号 + 邮箱（没有查单密码）不能取消他人订单
    expect((await cancelPendingOrder(r.orderNo, "buyer@test.dev", "")).ok).toBe(false);
    expect((await cancelPendingOrder(r.orderNo, "buyer@test.dev", "2AAAAAAA")).ok).toBe(false);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("pending");

    expect((await cancelPendingOrder(`  ${r.orderNo}\n`, "Buyer@Test.dev", r.queryPassword.toLowerCase())).ok).toBe(true);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("closed");
    expect(await db.select().from(cards).where(eq(cards.skuId, skuId)))
      .toMatchObject([{ status: "available", reservedOrderId: null }]);

    // 二次取消：状态机拒绝
    expect((await cancelPendingOrder(r.orderNo, "buyer@test.dev", r.queryPassword)).ok).toBe(false);
  });

  it("reconciling 订单：确认未建单 → 关闭并释放卡密", async () => {
    const { skuId } = await seedAutoProduct("rc1", 1);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const order = (await db.select().from(orders).where(eq(orders.orderNo, r.orderNo)))[0]!;
    await db.update(orders).set({ status: "reconciling", expiresAt: null }).where(eq(orders.id, order.id));

    const closed = await resolveReconcilingAsNotCreated(r.orderNo, recordOrderAudit);
    expect(closed.ok).toBe(true);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("closed");
    expect(await db.select().from(cards).where(eq(cards.skuId, skuId)))
      .toMatchObject([{ status: "available", reservedOrderId: null }]);
  });

  it("reconciling 订单：人工确认到账 → paid → 发卡完成", async () => {
    const { skuId } = await seedAutoProduct("rc2", 2);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const order = (await db.select().from(orders).where(eq(orders.orderNo, r.orderNo)))[0]!;
    await db.update(orders).set({ status: "reconciling", expiresAt: null }).where(eq(orders.id, order.id));

    const paid = await resolveReconcilingAsPaid(r.orderNo, recordOrderAudit);
    expect(paid.ok).toBe(true);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("completed");
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(1);
  });

  it("paid 订单重试发卡：卡密齐备时补发并完成", async () => {
    const { skuId } = await seedAutoProduct("rd1", 2);
    const r = await createOrder({ checkoutKey: crypto.randomUUID(), email: "buyer@test.dev", items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
    const order = (await db.select().from(orders).where(eq(orders.orderNo, r.orderNo)))[0]!;
    const payment = (await db.select().from(payments).where(eq(payments.orderId, order.id)))[0]!;
    // 只推进到 paid（模拟确认时发卡中断）
    await db.transaction(async (tx) => {
      await tx.update(orders).set({ status: "paid", paidAt: new Date() }).where(eq(orders.id, order.id));
      await tx
        .update(payments)
        .set({ status: "confirmed", confirmedAt: new Date() })
        .where(eq(payments.id, payment.id));
    });

    const retry = await retryDelivery(r.orderNo, recordOrderAudit);
    expect(retry.ok).toBe(true);
    expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0]!.status).toBe("completed");
    expect(await db.select().from(deliveries).where(eq(deliveries.orderId, order.id))).toHaveLength(1);
  });
});
