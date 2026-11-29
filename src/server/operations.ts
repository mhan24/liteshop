import { and, desc, eq, exists, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { cardBatches, cards, deliveries, orders, orderItems, payments, supportCases } from "@/db/schema";

function pendingLines(type: "manual" | "auto") {
  return exists(db.select({ id: orderItems.id }).from(orderItems).where(and(
    eq(orderItems.orderId, orders.id), eq(orderItems.fulfillmentType, type),
    eq(orderItems.fulfillmentStatus, "pending"),
  )));
}

const latePayment = and(eq(payments.anomaly, "late"), isNull(payments.reviewedAt));
const needsReview = or(eq(orders.status, "reconciling"), exists(db.select({ id: payments.id }).from(payments)
  .where(and(eq(payments.orderId, orders.id), latePayment))));
const missingStock = and(eq(orders.status, "paid"), pendingLines("auto"));

export async function operationCounts() {
  const [manual, review, stock, support] = await Promise.all([
    db.$count(orderItems, and(eq(orderItems.fulfillmentType, "manual"), eq(orderItems.fulfillmentStatus, "pending"),
      exists(db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, orderItems.orderId), eq(orders.status, "paid")))))),
    db.$count(orders, needsReview), db.$count(orders, missingStock),
    db.$count(supportCases, eq(supportCases.status, "open")),
  ]);
  return { manual, review, stock, support };
}

export async function listOperations(filter: string, page: number) {
  const where = filter === "review" ? needsReview : filter === "stock" ? missingStock : undefined;
  const rows = await db.select().from(orders).where(where)
    .orderBy(desc(orders.createdAt), desc(orders.id)).limit(31).offset(30 * (page - 1));
  const visible = rows.slice(0, 30);
  const ids = visible.map((order) => order.id);
  if (!ids.length) return { rows: [], more: false };
  const [lines, receipts, exceptions, soldCards] = await Promise.all([
    db.select().from(orderItems).where(inArray(orderItems.orderId, ids)).orderBy(orderItems.id),
    db.select().from(deliveries).where(inArray(deliveries.orderId, ids)),
    db.select({ id: payments.id, orderId: payments.orderId, providerRef: payments.providerRef, reviewedAt: payments.reviewedAt })
      .from(payments).where(and(inArray(payments.orderId, ids), eq(payments.anomaly, "late"))),
    db.select({ id: cards.id, batchId: cardBatches.id, label: cardBatches.label }).from(cards)
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id))
      .where(and(eq(cards.status, "sold"), inArray(cards.reservedOrderId, ids))),
  ]);
  const batchesByCard = new Map(soldCards.map((card) => [card.id, `#${card.batchId} ${card.label}`]));
  const byLine = new Map(receipts.map((r) => [r.orderItemId, { ...r, batches: [...new Set(r.cardIds.map((id) => batchesByCard.get(id)).filter(Boolean))] }]));
  return {
    more: rows.length > 30,
    rows: visible.map((order) => ({
      ...order, lines: lines.filter((l) => l.orderId === order.id).map((line) => ({ ...line, receipt: byLine.get(line.id) })),
      exceptions: exceptions.filter((e) => e.orderId === order.id),
    })),
  };
}
