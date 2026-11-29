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
  return db.transaction(async (tx) => {
    const rows = await tx.select({
      id: orders.id, orderNo: orders.orderNo, email: orders.email, status: orders.status,
      createdAt: orders.createdAt, paidAt: orders.paidAt, totalCents: orders.totalCents, note: orders.note,
    }).from(orders).where(where).orderBy(desc(orders.createdAt), desc(orders.id)).limit(31).offset(30 * (page - 1));
    const visible = rows.slice(0, 30);
    const ids = visible.map((order) => order.id);
    if (!ids.length) return { rows: [], more: false };

    const lines = await tx.select({
      id: orderItems.id, orderId: orderItems.orderId, productName: orderItems.productName, skuName: orderItems.skuName,
      fulfillmentType: orderItems.fulfillmentType, quantity: orderItems.quantity,
      receipt: { content: deliveries.content, cardIds: deliveries.cardIds },
    }).from(orderItems).leftJoin(deliveries, eq(deliveries.orderItemId, orderItems.id))
      .where(inArray(orderItems.orderId, ids)).orderBy(orderItems.id);
    const exceptions = await tx.select({
      id: payments.id, orderId: payments.orderId, providerRef: payments.providerRef, reviewedAt: payments.reviewedAt,
    }).from(payments).where(and(inArray(payments.orderId, ids), eq(payments.anomaly, "late")));
    const soldCards = await tx.select({ id: cards.id, batchId: cardBatches.id, label: cardBatches.label }).from(cards)
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id))
      .where(and(eq(cards.status, "sold"), inArray(cards.reservedOrderId, ids)));
    const batchesByCard = new Map(soldCards.map((card) => [card.id, `#${card.batchId} ${card.label}`]));
    return {
      more: rows.length > 30,
      rows: visible.map((order) => ({
        ...order,
        lines: lines.filter((line) => line.orderId === order.id).map(({ receipt, ...line }) => ({
          ...line,
          receipt: receipt && {
            content: receipt.content,
            batches: [...new Set(receipt.cardIds.map((id) => batchesByCard.get(id)).filter(Boolean))],
          },
        })),
        exceptions: exceptions.filter((e) => e.orderId === order.id),
      })),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
