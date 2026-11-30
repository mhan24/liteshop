import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import pg from "pg";
import { db, pool } from "@/db";
import { cards, orderItems, orders, payments, skus } from "@/db/schema";
import * as inventory from "@/server/inventory";
import { createOrder, sweepExpired } from "@/server/orders";
import { countCardReads, resetDb, seedAutoProduct } from "../helpers";

/**
 * 并发卡密分配：PostgreSQL 行级锁（FOR UPDATE SKIP LOCKED）保证一卡不两卖。
 * 并发下单数量 = 卡密数量时恰好全部成功；超出时多余订单失败且不产生半占用。
 */
describe("并发卡密分配", () => {
  beforeEach(async () => {
    await resetDb();
  });

  it("并发 N 单抢 N 张卡：全部成功且卡密不重复", async () => {
    const total = 10;
    const { skuId } = await seedAutoProduct("race1", total);
    const results = await Promise.all(
      Array.from({ length: total }, (_, i) =>
        createOrder({ checkoutKey: crypto.randomUUID(), email: `buyer${i}@test.dev`, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] })
      )
    );
    expect(results).toHaveLength(total);

    const allCards = await db.select().from(cards);
    const reserved = allCards.filter((c) => c.status === "reserved");
    expect(reserved).toHaveLength(total);
    expect(new Set(reserved.map((c) => c.reservedOrderId)).size).toBe(total);
  });

  it("并发超卖尝试：库存不足的订单失败，成功订单之间零重复", async () => {
    const { skuId } = await seedAutoProduct("race2", 5);
    const attempts = 12;
    const settled = await Promise.allSettled(
      Array.from({ length: attempts }, (_, i) =>
        createOrder({ checkoutKey: crypto.randomUUID(), email: `racer${i}@test.dev`, items: [{ skuId, unitPriceCents: 100, quantity: 1 }] })
      )
    );
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(5);
    expect(settled.filter((s) => s.status === "rejected")).toHaveLength(7);

    const allOrders = await db.select().from(orders);
    expect(allOrders).toHaveLength(5);
    expect(allOrders.every((o) => o.status === "pending")).toBe(true);
    const allCards = await db.select().from(cards);
    expect(allCards.filter((c) => c.status === "reserved")).toHaveLength(5);
    expect(allCards.filter((c) => c.status === "available")).toHaveLength(0);
  });

  it("同一订单内多商品多数量：占卡数量精确", async () => {
    const { skuId } = await seedAutoProduct("multi-a", 3);
    const { skuId: secondSku } = await seedAutoProduct("multi-b", 4);
    const r = await createOrder({
      checkoutKey: crypto.randomUUID(),
      email: "buyer@test.dev",
      items: [
        { skuId, unitPriceCents: 100, quantity: 2 },
        { skuId: secondSku, unitPriceCents: 100, quantity: 3 },
      ],
    });
    const orderRows = await db.select().from(orders).where(eq(orders.orderNo, r.orderNo));
    const reserved = await db
      .select()
      .from(cards)
      .where(and(eq(cards.reservedOrderId, orderRows[0]!.id), eq(cards.status, "reserved")));
    expect(reserved).toHaveLength(5);
  });

  it("发出大部分卡密后，结算锁定剩余的首张卡只读取需要的索引行", async () => {
    const { skuId, batchId } = await seedAutoProduct("fifo", 0);
    await db.execute(sql`INSERT INTO cards(sku_id,batch_id,content,status)
      SELECT ${skuId}, ${batchId}, 'fifo-' || n, CASE WHEN n <= 6000 THEN 'sold' ELSE 'available' END
      FROM generate_series(1,6500) n`);
    await db.execute(sql`ANALYZE cards`);
    const spy = vi.spyOn(pg.Client.prototype, "query");
    const client = await pool.connect();
    try {
      await createOrder({ email: "fifo@test.dev", checkoutKey: crypto.randomUUID(), items: [{ skuId, unitPriceCents: 100, quantity: 1 }] });
      const claim = spy.mock.calls.find(([q]: readonly unknown[]) => q !== null && typeof q === "object" &&
        "text" in q && typeof q.text === "string" && q.text.includes("WITH picked AS"));
      if (!claim) throw new Error("未捕获实际锁卡查询");
      await client.query("BEGIN");
      // 选出下一张卡，然后按主键更新它。
      expect(await countCardReads(claim, client)).toBe(2);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      spy.mockRestore();
    }
    expect((await db.select().from(cards).where(eq(cards.status, "reserved"))).map((c) => c.content)).toEqual(["fifo-6001"]);
  });

  it("清扫一批中断订单时一次读取支付记录，已发起支付的订单保留待核实", async () => {
    const stalled = await db.insert(orders).values(Array.from({ length: 40 }, (_, i) => ({
      orderNo: "batch-" + i, email: "buyer@test.dev", checkoutKeyHash: "key-" + i,
      checkoutFingerprint: "fingerprint", queryPasswordHash: "unused", totalCents: 100, updatedAt: new Date(0),
    }))).returning({ id: orders.id, orderNo: orders.orderNo });
    await db.insert(payments).values({ orderId: stalled[0]!.id, amountCents: 100, channel: "mock" });
    const queries = vi.spyOn(pg.Client.prototype, "query");
    try {
      expect((await sweepExpired()).closedOrders.sort()).toEqual(stalled.slice(1).map(o => o.orderNo).sort());
      expect(queries.mock.calls.filter(([q]: readonly unknown[]) => q && typeof q === "object" && "text" in q &&
        typeof q.text === "string" && q.text.includes('from "payments"')).length).toBeLessThanOrEqual(1);
    } finally {
      queries.mockRestore();
    }
    expect((await db.select().from(orders).where(eq(orders.id, stalled[0]!.id)))[0]?.status).toBe("reconciling");
  });

  it("清扫多笔未发起支付的订单时，与正常多规格结算按同一顺序锁定人工库存", async () => {
    const { productId } = await seedAutoProduct("sweep-lock-order", 0);
    const specs = await db.insert(skus).values(["low", "high"].map((code) => ({
      productId, code, name: code, priceCents: 100, manualStock: 3, fulfillmentType: "manual" as const,
    }))).returning();
    const [low, high] = specs;
    // 模拟先预留库存、尚未创建支付尝试就退出的两单。订单 ID 顺序与规格 ID 顺序相反。
    const abandoned = await db.insert(orders).values([1, 2].map((i) => ({
      id: `00000000-0000-4000-8000-00000000000${i}`, orderNo: "stalled-" + i, email: "buyer@test.dev",
      checkoutKeyHash: "stalled-" + i, checkoutFingerprint: "fingerprint", queryPasswordHash: "unused",
      totalCents: 100 * i, updatedAt: new Date(0),
    }))).returning();
    await db.insert(orderItems).values([[high!], [low!, high!]].flatMap((lines, i) => lines.map((sku) => ({
      orderId: abandoned[i]!.id, productId, skuId: sku.id, productName: "manual", skuName: sku.name, skuCode: sku.code,
      fulfillmentType: "manual" as const, quantity: 1, unitPriceCents: 100, lineTotalCents: 100,
    }))));
    const released = Promise.withResolvers<number>();
    const proceed = Promise.withResolvers<void>();
    const realRelease = inventory.releaseStock;
    const pause = vi.spyOn(inventory, "releaseStock").mockImplementationOnce(async (tx, ids) => {
      await realRelease(tx, ids);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      released.resolve(rows[0]!.pid);
      await proceed.promise;
    });
    const sweep = sweepExpired();
    const pid = await released.promise;
    const sale = createOrder({ email: "other@test.dev", checkoutKey: crypto.randomUUID(),
      items: specs.map((sku) => ({ skuId: sku.id, unitPriceCents: 100, quantity: 1 })) });
    const done = Promise.allSettled([sweep, sale]);
    try {
      await vi.waitFor(async () => {
        const { rows } = await db.execute<{ blocked: boolean }>(sql`SELECT EXISTS (
          SELECT 1 FROM pg_locks WHERE NOT granted AND ${pid} = ANY(pg_blocking_pids(pid))
        ) AS blocked`);
        expect(rows[0]!.blocked).toBe(true);
      });
    } finally {
      proceed.resolve();
      await done;
      pause.mockRestore();
    }
    expect((await sweep).closedOrders.sort()).toEqual(abandoned.map((order) => order.orderNo).sort());
    expect((await sale).status).toBe("pending");
    const remaining = await db.select().from(skus).where(inArray(skus.id, specs.map((s) => s.id))).orderBy(skus.id);
    expect(remaining.map((s) => s.manualStock)).toEqual([3, 4]);
  });
});
