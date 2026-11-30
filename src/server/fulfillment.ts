import { and, asc, eq, sql } from "drizzle-orm";
import { auditLogs, deliveries, orderItems, orders } from "@/db/schema";
import { isPostgresText } from "@/lib/postgres-text";
import type { Tx } from "./db-tx";
import { sellLineCards } from "./inventory";

const deliveryFields = {
  id: orderItems.id, orderId: orderItems.orderId, productName: orderItems.productName, skuName: orderItems.skuName,
};
type PaidLine = Pick<typeof orderItems.$inferSelect, keyof typeof deliveryFields>;

async function recordDelivery(tx: Tx, line: PaidLine, content: string, cardIds: number[]) {
  await tx.insert(deliveries).values({
    orderId: line.orderId, orderItemId: line.id,
    content: `【${line.productName} · ${line.skuName}】\n${content}`, cardIds,
  });
  await tx.update(orderItems).set({ fulfillmentStatus: "delivered" }).where(eq(orderItems.id, line.id));
}

async function completeIfDelivered(tx: Tx, orderId: string) {
  const [summary] = await tx.select({
    delivered: sql<boolean | null>`bool_and(${orderItems.fulfillmentStatus} = 'delivered')`,
  }).from(orderItems).where(eq(orderItems.orderId, orderId));
  const delivered = summary!.delivered;
  if (delivered === null) return { completed: false, problem: "订单缺少商品明细，请人工核对" };
  if (delivered) {
    await tx.update(orders).set({ status: "completed", completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.status, "paid")));
  }
  return { completed: delivered, problem: null };
}

// Callers hold the paid order's row lock. A manual line never prevents an automatic line from shipping.
export async function deliverPaidLines(tx: Tx, orderId: string) {
  const pending = await tx.select({ ...deliveryFields, skuId: orderItems.skuId, quantity: orderItems.quantity }).from(orderItems).where(and(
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
  if (shortStock) return { completed: false, problem: "可用卡密不足，请补货后点击「重试发卡」" };
  return completeIfDelivered(tx, orderId);
}

export async function manualFulfill(tx: Tx, orderNo: string, itemId: number, content: string, actor: string) {
  const value = content.trim();
  if (!value || value.length > 10000) return { ok: false, message: "交付内容须为 1 至 10000 个字符" };
  if (!isPostgresText(value)) return { ok: false, message: "交付内容含有无法保存的字符。" };
  if (!isPostgresText(orderNo)) return { ok: false, message: "订单号无效。" };
  const [order] = await tx.select({ id: orders.id, status: orders.status }).from(orders).where(eq(orders.orderNo, orderNo)).for("update");
  if (!order || order.status !== "paid") return { ok: false, message: "仅可交付已付款且未完成的订单" };
  const [item] = await tx.select(deliveryFields).from(orderItems).where(and(
    eq(orderItems.orderId, order.id), eq(orderItems.id, itemId),
    eq(orderItems.fulfillmentType, "manual"), eq(orderItems.fulfillmentStatus, "pending"),
  ));
  if (!item) return { ok: false, message: "此订单行无需人工交付" };
  await recordDelivery(tx, item, value, []);
  await completeIfDelivered(tx, order.id);
  await tx.insert(auditLogs).values({ actor, action: "order.manual_fulfill", detail: `${orderNo}/${itemId}` });
  return { ok: true, message: "已交付，买家可以查看交付内容" };
}
