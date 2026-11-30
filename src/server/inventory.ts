import { and, asc, desc, eq, gt, gte, lt, inArray, sql, sum } from "drizzle-orm";
import { db } from "@/db";
import { cardBatches, cards, orderItems, products, skus } from "@/db/schema";
import type { Tx } from "./db-tx";

type Line = Pick<typeof orderItems.$inferSelect, "skuId" | "quantity" | "fulfillmentType">;

async function claimCards(tx: Tx, skuId: number, orderId: string, quantity: number) {
  const picked = await tx.execute(sql`
    WITH picked AS (
      SELECT id FROM cards WHERE sku_id = ${skuId} AND status = 'available'
      ORDER BY id LIMIT ${quantity} FOR UPDATE SKIP LOCKED
    )
    UPDATE cards SET status = 'reserved', reserved_order_id = ${orderId}
    WHERE id IN (SELECT id FROM picked) RETURNING id`);
  return picked.rows.length;
}

export async function reserveStock(tx: Tx, orderId: string, lines: Line[]) {
  for (const line of lines) {
    if (!line.skuId) throw new Error("OUT_OF_STOCK");
    if (line.fulfillmentType === "manual") {
      const changed = await tx.update(skus)
        .set({ manualStock: sql`${skus.manualStock} - ${line.quantity}` })
        .where(and(eq(skus.id, line.skuId), gte(skus.manualStock, line.quantity)))
        .returning({ id: skus.id });
      if (!changed.length) throw new Error("OUT_OF_STOCK");
    } else if (await claimCards(tx, line.skuId, orderId, line.quantity) !== line.quantity) {
      throw new Error("OUT_OF_STOCK");
    }
  }
}

// Lock each manual SKU once, in checkout order, even when a sweep closes multiple orders.
export async function releaseStock(tx: Tx, orderIds: string[]) {
  const lines = await tx.select({ skuId: orderItems.skuId, quantity: sum(orderItems.quantity).mapWith(Number) })
    .from(orderItems).where(and(inArray(orderItems.orderId, orderIds), eq(orderItems.fulfillmentType, "manual")))
    .groupBy(orderItems.skuId).orderBy(asc(orderItems.skuId));
  for (const line of lines) {
    if (line.skuId) await tx.update(skus)
      .set({ manualStock: sql`${skus.manualStock} + ${line.quantity}` }).where(eq(skus.id, line.skuId));
  }
  await tx.update(cards).set({ status: "available", reservedOrderId: null })
    .where(and(inArray(cards.reservedOrderId, orderIds), eq(cards.status, "reserved")));
}

export async function sellLineCards(tx: Tx, orderId: string, skuId: number, quantity: number) {
  const held = () => tx.select({ id: cards.id, content: cards.content }).from(cards).where(and(
    eq(cards.skuId, skuId), eq(cards.reservedOrderId, orderId), eq(cards.status, "reserved"),
  )).orderBy(asc(cards.id)).limit(quantity).for("update");
  let picked = await held();
  if (picked.length < quantity) {
    const missing = quantity - picked.length;
    if (await claimCards(tx, skuId, orderId, missing) < missing) return null;
    picked = await held();
  }
  await tx.update(cards).set({ status: "sold", soldAt: new Date() })
    .where(inArray(cards.id, picked.map((card) => card.id)));
  return picked;
}

export const CARD_PAGE_SIZE = 100;
const stockCounts = {
  available: sql<number>`count(*) filter (where ${cards.status} = 'available')::int`,
  reserved: sql<number>`count(*) filter (where ${cards.status} = 'reserved')::int`,
  sold: sql<number>`count(*) filter (where ${cards.status} = 'sold')::int`,
};

export function readCardInventory(before?: number, after?: number) {
  return db.transaction(async (tx) => {
    const skuRows = await tx.select({ id: skus.id, productName: products.name, name: skus.name, status: skus.status, productStatus: products.status, ...stockCounts })
      .from(skus).innerJoin(products, eq(skus.productId, products.id))
      .leftJoin(cards, eq(cards.skuId, skus.id)).where(eq(skus.fulfillmentType, "auto"))
      .groupBy(products.id, skus.id).orderBy(asc(products.id), asc(skus.id));
    const pageRows = await tx.select({ card: cards, label: cardBatches.label }).from(cards)
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id))
      .where(before ? lt(cards.id, before) : after ? gt(cards.id, after) : undefined)
      .orderBy(after ? asc(cards.id) : desc(cards.id)).limit(CARD_PAGE_SIZE + 1);
    const batches = await tx.select({ id: cardBatches.id, label: cardBatches.label, skuId: cardBatches.skuId, createdAt: cardBatches.createdAt, ...stockCounts })
      .from(cardBatches).leftJoin(cards, eq(cards.batchId, cardBatches.id))
      .groupBy(cardBatches.id).orderBy(desc(cardBatches.id)).limit(100);
    return { skuRows, pageRows, batches };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
