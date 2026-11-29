import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { deliveries, orderItems, orders, payments } from "@/db/schema";
import { litepayCashierUrl } from "./payments/litepay";
import { getConfig } from "./settings";
import { guestOrder } from "./buyers";
import { supportHistory } from "./support";

/**
 * 订单查询：邮箱 + 订单号 + 查单密码 三因子。
 *
 * - 查单密码为 Argon2id 哈希存储；验证失败统一返回 null（不区分错在哪一项）
 * - 限流在 action 层按 IP + 邮箱执行；仅凭邮箱永远无法获取订单内容
 */

export type OrderQueryView = NonNullable<Awaited<ReturnType<typeof readOrderView>>>;

export const paymentLinkFields = {
  status: payments.status, expiresAt: payments.expiresAt, paymentUrl: payments.paymentUrl,
  isCurrent: payments.isCurrent, channel: payments.channel, providerRef: payments.providerRef,
};

export async function activePaymentUrl(
  order: Pick<typeof orders.$inferSelect, "status" | "expiresAt">,
  payment:
    | Pick<
        typeof payments.$inferSelect,
        "status" | "expiresAt" | "paymentUrl" | "isCurrent" | "channel" | "providerRef"
      >
    | null
    | undefined
): Promise<string | null> {
  const now = Date.now();
  if (order.status !== "pending" || !payment?.isCurrent || payment.status !== "pending") return null;
  if (
    (order.expiresAt && order.expiresAt.getTime() <= now) ||
    (payment.expiresAt && payment.expiresAt.getTime() <= now)
  )
    return null;
  if (payment.channel === "litepay") {
    const apiBase = /^\s*http:/i.test(payment.paymentUrl ?? "") ? (await getConfig()).litepayApiBase : null;
    return litepayCashierUrl(payment.paymentUrl, payment.providerRef, apiBase);
  }
  return payment.paymentUrl;
}

export async function queryOrder(
  email: string,
  orderNo: string,
  password: string
): Promise<OrderQueryView | null> {
  const order = await guestOrder(email, orderNo, password);
  return order ? readOrderView(order.id) : null;
}

/** Call after guest credentials or account ownership have been verified. */
export async function readOrderView(orderId: string) {
  const snapshot = await db.transaction(async (tx) => {
    const [order] = await tx.select({
      orderNo: orders.orderNo, status: orders.status, totalCents: orders.totalCents, note: orders.note,
      createdAt: orders.createdAt, paidAt: orders.paidAt, completedAt: orders.completedAt, expiresAt: orders.expiresAt,
    }).from(orders).where(eq(orders.id, orderId));
    if (!order) return null;
    const paid = order.status === "paid" || order.status === "completed";
    const lines = await tx.select({
      id: orderItems.id, productName: orderItems.productName, skuName: orderItems.skuName,
      inputValues: orderItems.inputValues, fulfillmentType: orderItems.fulfillmentType,
      fulfillmentStatus: orderItems.fulfillmentStatus, quantity: orderItems.quantity,
      unitPriceCents: orderItems.unitPriceCents, lineTotalCents: orderItems.lineTotalCents,
      deliveryContent: deliveries.content,
    }).from(orderItems).leftJoin(deliveries, eq(deliveries.orderItemId, orderItems.id))
      .where(eq(orderItems.orderId, orderId)).orderBy(orderItems.id);
    const cases = await supportHistory(tx, lines.map((line) => line.id));
    const items = lines.map((line) => ({
      ...line, deliveryContent: paid ? line.deliveryContent : null, cases: cases.filter((c) => c.itemId === line.id),
    }));
    const [payment] = await tx.select(paymentLinkFields).from(payments).where(and(eq(payments.orderId, orderId), eq(payments.isCurrent, true)));
    return { order, items, payment };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });

  if (!snapshot) return null;
  const { order, items, payment } = snapshot;
  return { ...order, items, paymentUrl: await activePaymentUrl(order, payment) };
}
