import { and, asc, eq, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { db } from "@/db";
import { orderItems, orders, payments } from "@/db/schema";
import { isPostgresText } from "@/lib/postgres-text";
import type { RecordOrderAudit, Tx } from "./db-tx";
import { activePaymentUrl, paymentLinkFields } from "./order-query";
import { guestOrder } from "./buyers";
import { deliverPaidLines } from "./fulfillment";
import { assertTransition } from "./order-state";
import { getActiveGateway } from "./payments";
import { queueCancellation, syncCancellation, requestClose, closePendingInTx, markReconcilingInTx, lockOrderByNo,
  startPaymentAttempt } from "./payments/attempt";
import { getSiteUrl } from "./settings";
import { notifyPaidUndelivered } from "./notify";

export { createOrder, type CheckoutItemInput, type CreateOrderInput, type CreateOrderResult } from "./checkout";
export { OrderError, assertTransition } from "./order-state";
export type { RecordOrderAudit } from "./db-tx";
export { manualFulfill } from "./fulfillment";
export { handlePaymentWebhook, type WebhookResult } from "./payments/webhook";

/* ================= 过期清扫 ================= */

export interface SweepResult {
  closedOrders: string[];
}

/** 关闭过期 pending 订单并释放卡密；同步作废过期支付记录并通知网关撤销 */
export async function sweepExpired(limit = 200, signal?: AbortSignal): Promise<SweepResult> {
  const closed = await db.transaction(async (tx) => {
    const now = new Date();
    const stalledBefore = new Date(now.getTime() - 2 * 60_000);
    const candidates = await tx.select({ id: orders.id, orderNo: orders.orderNo, status: orders.status,
      expiresAt: orders.expiresAt, totalCents: orders.totalCents }).from(orders).where(and(eq(orders.status, "pending"), or(
      lt(orders.expiresAt, now), and(isNull(orders.expiresAt), lt(orders.updatedAt, stalledBefore)),
    ))).orderBy(asc(orders.id)).limit(limit).for("update", { skipLocked: true });
    signal?.throwIfAborted();
    const expired = candidates.filter(order => order.expiresAt);
    if (expired.length) await queueCancellation(tx, expired.map(order => order.id));
    const stalled = candidates.filter(order => !order.expiresAt);
    // 获取订单锁后再查支付记录，涵盖刚在锁释放前提交的尝试。
    const attempts = stalled.length ? await tx.selectDistinct({ orderId: payments.orderId }).from(payments)
      .where(inArray(payments.orderId, stalled.map(order => order.id))) : [];
    const attemptedIds = new Set(attempts.map(row => row.orderId));
    const closedBeforePayment = [];
    for (const order of stalled) {
      signal?.throwIfAborted();
      if (attemptedIds.has(order.id)) {
        await markReconcilingInTx(tx, order, "支付建单中断，未能确认网关订单状态");
      } else {
        closedBeforePayment.push(order);
      }
    }
    await closePendingInTx(tx, ...closedBeforePayment);
    return closedBeforePayment.map((order) => order.orderNo);
  });
  const pending = await db.select({ orderNo: orders.orderNo }).from(orders)
    .where(and(eq(orders.status, "reconciling"), isNotNull(orders.cancelRequestedAt)))
    .orderBy(asc(orders.updatedAt), asc(orders.id)).limit(limit);
  // Leave time for email and notifications if every gateway call consumes its 15-second timeout.
  const deadline = performance.now() + 15_000;
  for (let offset = 0; offset < pending.length && performance.now() < deadline; offset += 4) {
    signal?.throwIfAborted();
    const batch = await Promise.allSettled(pending.slice(offset, offset + 4).map(async ({ orderNo }) => {
      if (await syncCancellation(orderNo, signal) === "closed") closed.push(orderNo);
    }));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
    }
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
  return requestClose(order.orderNo);
}

/** 待支付订单继续付款；LitePay 复用尚在有效期的原交易。 */
export async function resumePayment(
  orderNo: string,
  email: string,
  password: string
): Promise<{ ok: boolean; message: string; data?: { paymentUrl: string | null } }> {
  const order = await guestOrder(email, orderNo, password);
  if (!order) return { ok: false, message: "订单不存在，或下单邮箱与查单密码不匹配" };
  const items = await db.select({ productName: orderItems.productName }).from(orderItems).where(eq(orderItems.orderId, order.id));
  if (!items.length) return { ok: false, message: "订单缺少商品明细" };
  let current = await db.transaction(async tx => {
    // 等待在途的收款或关单提交，再用新快照读取订单和当前交易。
    await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, order.id)).for("share");
    return getOrderPayment(order.orderNo, tx);
  });
  if (current?.order.status !== "pending") return { ok: false, message: "订单不在待支付状态" };
  if (current.payment && !current.payment.providerRef)
    return { ok: false, message: "正在确认收银台结果，请稍后查看订单" };
  if (current.payment?.channel !== "litepay") {
    const outcome = await startPaymentAttempt({
      gateway: await getActiveGateway(),
      siteUrl: await getSiteUrl(),
      orderId: order.id,
      orderNo: order.orderNo,
      amountCents: current.order.totalCents,
      subject: items.map((i) => i.productName).join(" + "),
    });
    if (outcome.kind === "inactive") return { ok: false, message: outcome.message };
    current = await getOrderPayment(order.orderNo);
  }
  const paymentUrl = current && activePaymentUrl(current.order, current.payment);
  return paymentUrl ? { ok: true, message: "请继续付款", data: { paymentUrl } }
    : { ok: false, message: "付款链接已失效，请查看订单状态" };
}

/* ================= 管理员操作 ================= */

export async function adminCloseOrder(
  orderNo: string,
  recordAudit: RecordOrderAudit
): Promise<{ ok: boolean; message: string }> {
  return requestClose(orderNo, recordAudit);
}

/** 确认网关未建单（reconciling 订单的安全出口之一） */
export async function resolveReconcilingAsNotCreated(
  orderNo: string,
  recordAudit: RecordOrderAudit
): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const order = await lockOrderByNo(tx, orderNo);
    if (!order) return { ok: false, message: "订单不存在" };
    if (order.status !== "reconciling") return { ok: false, message: "当前订单状态无需核实" };
    await closePendingInTx(tx, order);
    await recordAudit(tx, "order.reconcile_close", orderNo);
    return { ok: true, message: "已确认网关无此交易，订单已关闭并退回卡密" };
  });
}

/** 管理员确认 reconciling 订单实际已到账 → 推进 paid 并交付 */
export async function resolveReconcilingAsPaid(
  orderNo: string,
  recordAudit: RecordOrderAudit
): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const order = await lockOrderByNo(tx, orderNo);
    if (!order) return { ok: false, message: "订单不存在" };
    if (order.status !== "reconciling") return { ok: false, message: "当前订单状态无需核实" };
    assertTransition(order.status, "paid");
    await tx
      .update(orders)
      .set({ status: "paid", paidAt: new Date(), cancelRequestedAt: null, expiresAt: null, updatedAt: new Date() })
      .where(eq(orders.id, order.id));
    await tx.update(payments).set({ status: "confirmed", confirmedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(payments.orderId, order.id), eq(payments.isCurrent, true)));
    const { problem } = await deliverPaidLines(tx, order.id);
    if (problem) await notifyPaidUndelivered(tx, orderNo, problem);
    await recordAudit(tx, "order.reconcile_paid", orderNo);
    return { ok: true, message: problem ? `已确认到账，${problem}` : "已确认到账并处理订单行" };
  });
}

/** paid 订单重试发卡（例如补货后） */
export async function retryDelivery(orderNo: string, recordAudit: RecordOrderAudit): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const order = await lockOrderByNo(tx, orderNo);
    if (!order) return { ok: false, message: "订单不存在" };
    if (order.status !== "paid") return { ok: false, message: "当前订单状态无需重试发卡" };
    const { completed, problem } = await deliverPaidLines(tx, order.id);
    await recordAudit(tx, "order.retry_delivery", orderNo);
    if (problem) return { ok: false, message: problem };
    return { ok: true, message: completed ? "订单已全部交付" : "自动交付已完成，余下规格等待人工交付" };
  });
}

async function getOrderPayment(orderNo: string, connection: Tx | typeof db = db) {
  const [row] = await connection.select({
    order: { id: orders.id, orderNo: orders.orderNo, status: orders.status, totalCents: orders.totalCents, expiresAt: orders.expiresAt },
    payment: paymentLinkFields,
  }).from(orders)
    .leftJoin(payments, and(eq(payments.orderId, orders.id), eq(payments.isCurrent, true)))
    .where(eq(orders.orderNo, orderNo)).limit(1);
  return row;
}

/** 公开付款状态页只读取展示所需的订单、商品与当前付款链接。 */
export async function getOrderWithItems(orderNo: string) {
  if (!isPostgresText(orderNo)) return null;
  const row = await getOrderPayment(orderNo);
  if (!row) return null;
  const items = await db.select({
    id: orderItems.id, productName: orderItems.productName, skuName: orderItems.skuName,
    quantity: orderItems.quantity, lineTotalCents: orderItems.lineTotalCents,
  }).from(orderItems).where(eq(orderItems.orderId, row.order.id)).orderBy(asc(orderItems.id));
  return { order: row.order, items, paymentUrl: items.length ? activePaymentUrl(row.order, row.payment) : null };
}
