import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { orders, payments, notifyLogs } from "@/db/schema";
import { sha256Hex } from "@/lib/litepay-sign";
import { toMinorUnits } from "@/lib/money";
import type { Tx } from "../db-tx";
import { deliverPaidLines } from "../fulfillment";
import { assertTransition } from "../order-state";
import { notifyLatePayment, notifyPaidUndelivered } from "../notify";
import { getAdapter, getGatewayByType } from "./index";
import type { GatewayType, NotifyPayload } from "./types";

export interface WebhookResult {
  respond: "success" | "fail";
  handled: boolean;
  message: string;
}

export async function handlePaymentWebhook(channel: GatewayType, rawBody: string): Promise<WebhookResult> {
  const gateway = await getGatewayByType(channel);
  const adapter = getAdapter(channel);
  const verification = adapter.verifyNotify(gateway, rawBody);

  if (!verification.ok || !verification.payload) {
    // 未认证请求不落库（防写满磁盘），只留一行日志
    console.warn(`[webhook] ${channel} 拒绝: ${verification.error ?? "验签失败"}`);
    return { respond: channel === "litepay" ? "fail" : "success", handled: false, message: verification.error ?? "验签失败" };
  }
  const payload = verification.payload;
  const payloadHash = sha256Hex(rawBody);

  try {
    await db.insert(notifyLogs).values({
      channel,
      orderNo: payload.orderNo,
      providerRef: payload.providerRef,
      payloadHash,
      payload: rawBody.slice(0, 10_000),
      handled: false,
    });
  } catch (err) {
    console.error("[webhook] 通知日志写入失败", err);
    return { respond: "fail", handled: false, message: "internal" };
  }

  try {
    return await db.transaction(async (tx) => {
      const seen = await tx
        .select({ id: notifyLogs.id })
        .from(notifyLogs)
        .where(and(eq(notifyLogs.payloadHash, payloadHash), eq(notifyLogs.handled, true)))
        .limit(1);
      if (seen[0]) {
        return { respond: "success" as const, handled: true, message: "重复通知" };
      }
      return processWebhook(tx, channel, payload, payloadHash);
    });
  } catch (err) {
    console.error("[webhook] 处理异常", err);
    return { respond: "fail", handled: false, message: "internal" };
  }
}

async function processWebhook(
  tx: Tx,
  channel: GatewayType,
  payload: NotifyPayload,
  payloadHash: string
): Promise<WebhookResult> {
  const unaccepted = channel === "litepay" ? "fail" : "success";
  const markHandled = async (handled: boolean) => {
    await tx.update(notifyLogs).set({ handled }).where(eq(notifyLogs.payloadHash, payloadHash));
  };

  // LitePay 只会发成功通知；其它 status 属于别的 BEpusdt 网关语义，记录后忽略
  if (payload.status !== 2) {
    await markHandled(true);
    return { respond: "success", handled: true, message: `非成功通知（status=${payload.status}），已忽略` };
  }

  const orderRows = await tx
    .select()
    .from(orders)
    .where(eq(orders.orderNo, payload.orderNo))
    .limit(1)
    .for("update");
  const order = orderRows[0];
  if (!order) {
    await markHandled(false);
    return { respond: unaccepted, handled: false, message: "订单不存在" };
  }

  // 定位支付记录：优先 (channel, providerRef)
  const paymentRows = await tx
    .select()
    .from(payments)
    .where(and(eq(payments.channel, channel), eq(payments.providerRef, payload.providerRef)))
    .limit(1);
  let payment = paymentRows[0];

  // 响应丢失时先核对渠道与金额，再把已验签的交易号绑定到当前尝试。
  // 已关闭的订单也保留晚到账的证据，交给下方的人工核对分支。
  if (!payment) {
    const [current] = await tx.select().from(payments).where(and(
      eq(payments.orderId, order.id), eq(payments.channel, channel), eq(payments.isCurrent, true),
      sql`provider_ref is null`,
    )).limit(1);
    payment = current;
  }

  if (!payment || payment.orderId !== order.id) {
    await markHandled(false);
    return { respond: unaccepted, handled: false, message: "交易不属于当前订单" };
  }

  if (payload.amount == null) {
    await markHandled(false);
    return { respond: unaccepted, handled: false, message: "回调缺少金额字段" };
  }
  let amountMinor: number;
  try {
    amountMinor = toMinorUnits(payload.amount);
  } catch {
    await markHandled(false);
    return { respond: unaccepted, handled: false, message: "回调金额非法" };
  }
  if (amountMinor !== order.totalCents) {
    await markHandled(false);
    return { respond: unaccepted, handled: false, message: `金额不匹配: ${String(payload.amount)}` };
  }
  if (
    payment.expectedAmount &&
    (!payload.actualAmount || normalizeAmount(payload.actualAmount) !== normalizeAmount(payment.expectedAmount))
  ) {
    await markHandled(false);
    return { respond: unaccepted, handled: false, message: "actual_amount 与快照不匹配" };
  }

  if (payment.providerRef === null) {
    await tx.update(payments).set({ providerRef: payload.providerRef, updatedAt: new Date() })
      .where(eq(payments.id, payment.id));
  }

  if (payment.status === "confirmed") {
    await markHandled(true);
    return { respond: "success", handled: true, message: "该交易已确认（幂等）" };
  }

  // 订单已终结/已由其它交易完成/非当前尝试 → 延迟到账，登记对账特例
  if (order.status === "closed" || order.status === "completed" || !payment.isCurrent) {
    // 网关重复推送同一笔延迟到账时只通知一次
    if (payment.status !== "late") {
      await notifyLatePayment(tx, order.orderNo, payment.providerRef ?? payload.providerRef, String(payload.amount));
    }
    await tx
      .update(payments)
      .set({ status: "late", anomaly: "late", confirmedAt: new Date(), updatedAt: new Date() })
      .where(eq(payments.id, payment.id));
    await markHandled(false);
    return { respond: "success", handled: false, message: "延迟到账，已登记待人工核对" };
  }

  // pending / reconciling → paid
  if (order.status === "pending" || order.status === "reconciling") {
    assertTransition(order.status, "paid");
    await tx
      .update(orders)
      .set({ status: "paid", paidAt: new Date(), cancelRequestedAt: null, expiresAt: null, updatedAt: new Date() })
      .where(eq(orders.id, order.id));
  }

  await tx
    .update(payments)
    .set({ status: "confirmed", confirmedAt: new Date(), updatedAt: new Date() })
    .where(eq(payments.id, payment.id));

  const { completed, shortStock } = await deliverPaidLines(tx, order.id);
  if (shortStock) await notifyPaidUndelivered(tx, order.orderNo);
  await markHandled(true);
  return !shortStock
    ? { respond: "success", handled: true, message: completed ? "已确认支付并发放卡密" : "已确认支付，人工规格等待交付" }
    : { respond: "success", handled: false, message: "已确认支付，但卡密不足，待人工处理" };
}

function normalizeAmount(v: string): string {
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : v.trim();
}
