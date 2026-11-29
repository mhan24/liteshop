import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, deliveries, orderItems, orders } from "@/db/schema";
import type { Tx } from "./db-tx";
import { sellLineCards } from "./inventory";

type PaidLine = typeof orderItems.$inferSelect;

async function recordDelivery(tx: Tx, line: PaidLine, content: string, cardIds: number[]) {
  await tx.insert(deliveries).values({
    orderId: line.orderId, orderItemId: line.id,
    content: `【${line.productName} · ${line.skuName}】\n${content}`, cardIds,
  });
  await tx.update(orderItems).set({ fulfillmentStatus: "delivered" }).where(eq(orderItems.id, line.id));
}

async function completeIfDelivered(tx: Tx, orderId: string) {
  const [pending] = await tx.select({ id: orderItems.id }).from(orderItems)
    .where(and(eq(orderItems.orderId, orderId), eq(orderItems.fulfillmentStatus, "pending"))).limit(1);
  if (pending) return false;
  await tx.update(orders).set({ status: "completed", completedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(orders.id, orderId), eq(orders.status, "paid")));
  return true;
}

// Callers hold the paid order's row lock. A manual line never prevents an automatic line from shipping.
export async function deliverPaidLines(tx: Tx, orderId: string) {
  const pending = await tx.select().from(orderItems).where(and(
    eq(orderItems.orderId, orderId), eq(orderItems.fulfillmentStatus, "pending"),
    eq(orderItems.fulfillmentType, "auto"),
  )).orderBy(asc(orderItems.skuId), asc(orderItems.id));
  let shortStock = false;
  for (const line of pending) {
    const picked = line.skuId && await sellLineCards(tx, orderId, line.skuId, line.quantity);
    if (!picked) {
      shortStock = true;
      continue;
    }
    await recordDelivery(tx, line, picked.map((card) => card.content).join("\n"), picked.map((card) => card.id));
  }
  return { completed: await completeIfDelivered(tx, orderId), shortStock };
}

export async function manualFulfill(orderNo: string, itemId: number, content: string, actor: string) {
  const value = content.trim();
  if (!value || value.length > 10000) return { ok: false, message: "交付内容须为 1 至 10000 个字符" };
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.orderNo, orderNo)).for("update");
    if (!order || order.status !== "paid") return { ok: false, message: "仅可交付已付款且未完成的订单" };
    const [item] = await tx.select().from(orderItems).where(and(
      eq(orderItems.orderId, order.id), eq(orderItems.id, itemId),
      eq(orderItems.fulfillmentType, "manual"), eq(orderItems.fulfillmentStatus, "pending"),
    ));
    if (!item) return { ok: false, message: "此订单行无需人工交付" };
    await recordDelivery(tx, item, value, []);
    await completeIfDelivered(tx, order.id);
    await tx.insert(auditLogs).values({ actor, action: "order.manual_fulfill", detail: `${orderNo}/${itemId}` });
    return { ok: true, message: "已交付，买家可以查看交付内容" };
  });
}
