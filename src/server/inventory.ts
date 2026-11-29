import { and, asc, eq, gte, inArray, sql } from "drizzle-orm";
import { cards, orderItems, skus } from "@/db/schema";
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

// The caller holds the order lock and changes the order to closed in this transaction.
export async function releaseStock(tx: Tx, orderId: string) {
  const lines = await tx.select().from(orderItems).where(and(
    eq(orderItems.orderId, orderId), eq(orderItems.fulfillmentType, "manual"),
  )).orderBy(asc(orderItems.skuId));
  for (const line of lines) {
    if (line.skuId) await tx.update(skus)
      .set({ manualStock: sql`${skus.manualStock} + ${line.quantity}` }).where(eq(skus.id, line.skuId));
  }
  await tx.update(cards).set({ status: "available", reservedOrderId: null })
    .where(and(eq(cards.reservedOrderId, orderId), eq(cards.status, "reserved")));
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
