import { and, asc, desc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, deliveries, orderItems, orders, payments } from "@/db/schema";
import { guestOrder } from "./buyers";
import { deliverPaidLines } from "./fulfillment";
import { assertTransition } from "./order-state";
import { getActiveGateway } from "./payments";
import { queueCancellation, syncCancellation, requestClose, closePendingInTx, markReconcilingInTx,
  startPaymentAttempt } from "./payments/attempt";
import { getSiteUrl } from "./settings";
import { notifyPaidUndelivered } from "./notify";

export { createOrder, type CheckoutItemInput, type CreateOrderInput, type CreateOrderResult } from "./checkout";
export { OrderError, assertTransition } from "./order-state";
export { manualFulfill } from "./fulfillment";
export { handlePaymentWebhook, type WebhookResult } from "./payments/webhook";

/* ================= 过期清扫 ================= */

export interface SweepResult {
  closedOrders: string[];
}

/** 关闭过期 pending 订单并释放卡密；同步作废过期支付记录并通知网关撤销 */
export async function sweepExpired(limit = 200): Promise<SweepResult> {
  const closed = await db.transaction(async (tx) => {
    const closedBeforePayment: string[] = [];
    const now = new Date();
    const stalledBefore = new Date(now.getTime() - 2 * 60_000);
    const candidates = await tx.select().from(orders).where(and(eq(orders.status, "pending"), or(
      lt(orders.expiresAt, now), and(isNull(orders.expiresAt), lt(orders.updatedAt, stalledBefore)),
    ))).orderBy(asc(orders.id)).limit(limit).for("update", { skipLocked: true });
    for (const order of candidates) {
      if (order.expiresAt) {
        await queueCancellation(tx, order.id);
        continue;
      }
      // Attempts take this same order lock and commit a payment row before contacting the gateway.
      const [attempt] = await tx.select({ id: payments.id }).from(payments).where(eq(payments.orderId, order.id)).limit(1);
      if (attempt) {
        await markReconcilingInTx(tx, order, "支付建单中断，未能确认网关订单状态");
      } else {
        await closePendingInTx(tx, order);
        closedBeforePayment.push(order.orderNo);
      }
    }
    return closedBeforePayment;
  });
  const pending = await db.select({ orderNo: orders.orderNo }).from(orders)
    .where(and(eq(orders.status, "reconciling"), isNotNull(orders.cancelRequestedAt)))
    .orderBy(asc(orders.updatedAt), asc(orders.id)).limit(limit);
  // Leave time for email and notifications if every gateway call consumes its 15-second timeout.
  const deadline = performance.now() + 15_000;
  for (let offset = 0; offset < pending.length && performance.now() < deadline; offset += 4) {
    await Promise.all(pending.slice(offset, offset + 4).map(async ({ orderNo }) => {
      if (await syncCancellation(orderNo) === "closed") closed.push(orderNo);
    }));
  }
  return { closedOrders: closed };
}

/* ================= 买家操作 ================= */

/** 买家取消 pending 订单；同步通知网关撤销 */
export async function cancelPendingOrder(
  orderNo: string,
  email: string,
  password: string
): Promise<{ ok: boolean; message: string }> {
  const order = await guestOrder(email, orderNo, password);
  if (!order) return { ok: false, message: "订单不存在，或下单邮箱与查单密码不匹配" };
  return requestClose(orderNo);
}

/** 待支付订单继续付款；LitePay 复用尚在有效期的原交易。 */
export async function resumePayment(
  orderNo: string,
  email: string,
  password: string
): Promise<{ ok: boolean; message: string; data?: { paymentUrl: string | null } }> {
  const order = await guestOrder(email, orderNo, password);
  if (!order) return { ok: false, message: "订单不存在，或下单邮箱与查单密码不匹配" };
  if (order.status !== "pending") return { ok: false, message: "订单不在待支付状态" };
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
  if (items.length === 0) return { ok: false, message: "订单缺少商品明细" };
  const outcome = await startPaymentAttempt({
    gateway: await getActiveGateway(),
    siteUrl: await getSiteUrl(),
    orderId: order.id,
    orderNo: order.orderNo,
    amountCents: order.totalCents,
    subject: items.map((i) => i.productName).join(" + "),
  });
  if (outcome.kind === "created") {
    return { ok: true, message: "请继续付款", data: { paymentUrl: outcome.payment.paymentUrl } };
  }
  if (outcome.kind === "inactive") return { ok: false, message: outcome.message };
  return { ok: false, message: `创建支付失败：${outcome.message}` };
}

/* ================= 管理员操作 ================= */

export async function adminCloseOrder(
  orderNo: string,
  actor: string
): Promise<{ ok: boolean; message: string }> {
  return requestClose(orderNo, actor);
}

/** 确认网关未建单（reconciling 订单的安全出口之一） */
export async function resolveReconcilingAsNotCreated(
  orderNo: string,
  actor: string
): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1).for("update");
    const order = rows[0];
    if (!order) return { ok: false, message: "订单不存在" };
    if (order.status !== "reconciling") return { ok: false, message: "当前订单状态无需核实" };
    await closePendingInTx(tx, order);
    await tx.insert(auditLogs).values({ actor, action: "order.reconcile_close", detail: orderNo });
    return { ok: true, message: "已确认网关无此交易，订单已关闭并退回卡密" };
  });
}

/** 管理员确认 reconciling 订单实际已到账 → 推进 paid 并交付 */
export async function resolveReconcilingAsPaid(
  orderNo: string,
  actor: string
): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1).for("update");
    const order = rows[0];
    if (!order) return { ok: false, message: "订单不存在" };
    if (order.status !== "reconciling") return { ok: false, message: "当前订单状态无需核实" };
    assertTransition(order.status, "paid");
    await tx
      .update(orders)
      .set({ status: "paid", paidAt: new Date(), cancelRequestedAt: null, expiresAt: null, updatedAt: new Date() })
      .where(eq(orders.id, order.id));
    const current = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.orderId, order.id), eq(payments.isCurrent, true)))
      .limit(1);
    if (current[0]) {
      await tx
        .update(payments)
        .set({ status: "confirmed", confirmedAt: new Date(), updatedAt: new Date() })
        .where(eq(payments.id, current[0].id));
    }
    await tx.insert(auditLogs).values({ actor, action: "order.reconcile_paid", detail: orderNo });
    const { shortStock } = await deliverPaidLines(tx, order.id);
    if (shortStock) await notifyPaidUndelivered(tx, orderNo);
    return !shortStock
      ? { ok: true, message: "已确认到账并处理订单行" }
      : { ok: true, message: "已确认到账，但可用卡密不足，请补货后点击「重试发卡」" };
  });
}

/** paid 订单重试发卡（例如补货后） */
export async function retryDelivery(orderNo: string, actor: string): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1).for("update");
    const order = rows[0];
    if (!order) return { ok: false, message: "订单不存在" };
    if (order.status !== "paid") return { ok: false, message: "当前订单状态无需重试发卡" };
    const { completed, shortStock } = await deliverPaidLines(tx, order.id);
    await tx.insert(auditLogs).values({ actor, action: "order.retry_delivery", detail: orderNo });
    return !shortStock
      ? { ok: true, message: completed ? "订单已全部交付" : "自动交付已完成，余下规格等待人工交付" }
      : { ok: false, message: "可用卡密不足，请先导入卡密再重试" };
  });
}

/** 待发送交付邮件 */
export async function pendingDeliveryEmails(limit = 50) {
  return db
    .select({
      deliveryId: deliveries.id,
      orderNo: orders.orderNo,
      email: orders.email,
      content: deliveries.content,
      attempts: deliveries.emailAttempts,
    })
    .from(deliveries)
    .innerJoin(orders, eq(deliveries.orderId, orders.id))
    .where(
      and(
        sql`${deliveries.emailSentAt} is null`,
        sql`${deliveries.emailAttempts} < 5`
      )
    )
    .orderBy(asc(deliveries.id))
    .limit(limit);
}

export async function markDeliveryEmailSent(deliveryId: number): Promise<void> {
  await db
    .update(deliveries)
    .set({ emailSentAt: new Date(), emailError: null })
    .where(eq(deliveries.id, deliveryId));
}

export async function markDeliveryEmailFailed(deliveryId: number, error: string): Promise<void> {
  await db
    .update(deliveries)
    .set({ emailAttempts: sql`${deliveries.emailAttempts} + 1`, emailError: error.slice(0, 500) })
    .where(eq(deliveries.id, deliveryId));
}

/** 公开付款状态页只读取展示所需的订单、商品与当前付款链接。 */
export async function getOrderWithItems(orderNo: string) {
  const [row] = await db.select({
    order: { id: orders.id, orderNo: orders.orderNo, status: orders.status, totalCents: orders.totalCents, expiresAt: orders.expiresAt },
    payment: { status: payments.status, expiresAt: payments.expiresAt, paymentUrl: payments.paymentUrl, isCurrent: payments.isCurrent, channel: payments.channel, providerRef: payments.providerRef },
  }).from(orders)
    .leftJoin(payments, and(eq(payments.orderId, orders.id), eq(payments.isCurrent, true)))
    .where(eq(orders.orderNo, orderNo)).orderBy(desc(payments.id)).limit(1);
  if (!row) return null;
  const items = await db.select({
    id: orderItems.id, productName: orderItems.productName, skuName: orderItems.skuName,
    quantity: orderItems.quantity, lineTotalCents: orderItems.lineTotalCents,
  }).from(orderItems).where(eq(orderItems.orderId, row.order.id)).orderBy(asc(orderItems.id));
  return { ...row, items };
}
