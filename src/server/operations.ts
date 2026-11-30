import { and, count, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, cardBatches, cards, deliveries, orders, orderItems, payments, supportCases } from "@/db/schema";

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
  const [counts] = await db.select({
    manual: count(), review: db.$count(orders, needsReview), stock: db.$count(orders, missingStock),
    support: db.$count(supportCases, eq(supportCases.status, "open")),
  }).from(orderItems).innerJoin(orders, eq(orders.id, orderItems.orderId))
    .where(and(eq(orderItems.fulfillmentType, "manual"), eq(orderItems.fulfillmentStatus, "pending"), eq(orders.status, "paid")));
  return counts!;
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
    const reviewed = exceptions.filter(payment => payment.reviewedAt).map(payment => `#${payment.id}`);
    const reference = sql<string>`split_part(${auditLogs.detail}, ' ', 1)`;
    const records = reviewed.length ? await tx.select({
      reference, actor: auditLogs.actor, note: sql<string>`substr(${auditLogs.detail}, strpos(${auditLogs.detail}, ' ') + 1)`,
    }).from(auditLogs).where(and(eq(auditLogs.action, "payment.review"), inArray(reference, reviewed))).orderBy(auditLogs.id) : [];
    const reviewByRef = new Map(records.map(record => [record.reference, record]));
    const deliveredOrderIds = [...new Set(lines.filter(line => line.receipt?.cardIds.length).map(line => line.orderId))];
    const soldCards = deliveredOrderIds.length ? await tx.select({ id: cards.id, batchId: cardBatches.id, label: cardBatches.label }).from(cards)
      .innerJoin(cardBatches, eq(cards.batchId, cardBatches.id))
      .where(and(eq(cards.status, "sold"), inArray(cards.reservedOrderId, deliveredOrderIds))) : [];
    const batchesByCard = new Map(soldCards.map((card) => [card.id, `#${card.batchId} ${card.label}`]));
    const linesByOrder = Map.groupBy(lines, line => line.orderId);
    const exceptionsByOrder = Map.groupBy(exceptions, payment => payment.orderId);
    return {
      more: rows.length > 30,
      rows: visible.map((order) => ({
        ...order,
        lines: (linesByOrder.get(order.id) ?? []).map(({ receipt, ...line }) => ({
          ...line,
          receipt: receipt && {
            content: receipt.content,
            batches: [...new Set(receipt.cardIds.map((id) => batchesByCard.get(id)).filter(Boolean))],
          },
        })),
        exceptions: (exceptionsByOrder.get(order.id) ?? []).map(payment => ({
          ...payment, review: reviewByRef.get(`#${payment.id}`),
        })),
      })),
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
