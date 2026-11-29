import { and, desc, eq } from "drizzle-orm";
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

export type OrderQueryView = Awaited<ReturnType<typeof readOrderView>>;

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
  return order ? readOrderView(order) : null;
}

export async function readOrderView(order: typeof orders.$inferSelect) {
  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id))
    .orderBy(orderItems.id);
  const paid = order.status === "paid" || order.status === "completed";
  const deliveryRows = paid
    ? await db.select().from(deliveries).where(eq(deliveries.orderId, order.id)).orderBy(deliveries.id)
    : [];
  const cases = await supportHistory(items.map((i) => i.id));
  const paymentRows = await db
    .select()
    .from(payments)
    .where(and(eq(payments.orderId, order.id), eq(payments.isCurrent, true)))
    .orderBy(desc(payments.id))
    .limit(1);

  return {
    orderNo: order.orderNo,
    status: order.status,
    totalCents: order.totalCents,
    createdAt: order.createdAt,
    paidAt: order.paidAt,
    completedAt: order.completedAt,
    expiresAt: order.expiresAt,
    note: order.note,
    items: items.map((i) => ({
      id: i.id,
      productName: i.productName,
      skuName: i.skuName,
      inputValues: i.inputValues,
      fulfillmentType: i.fulfillmentType,
      fulfillmentStatus: i.fulfillmentStatus,
      deliveryContent: deliveryRows.find((row) => row.orderItemId === i.id)?.content ?? null,
      cases: cases.filter((c) => c.itemId === i.id),
      quantity: i.quantity,
      unitPriceCents: i.unitPriceCents,
      lineTotalCents: i.lineTotalCents,
    })),
    deliveryContent: deliveryRows.map((r) => r.content).join("\n") || null,
    paymentUrl: await activePaymentUrl(order, paymentRows[0]),
  };
}
