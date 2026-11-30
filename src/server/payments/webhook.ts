import { errorCategory } from "@/lib/error-category";
import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { orders, payments, notifyLogs } from "@/db/schema";
import { revealSecret } from "@/lib/secret-box";
import { parseJsonObject, parseLitepayJson, sha256Hex } from "@/lib/litepay-sign";
import { toMinorUnits } from "@/lib/money";
import type { Tx } from "../db-tx";
import { deliverPaidLines } from "../fulfillment";
import { assertTransition } from "../order-state";
import { notifyLatePayment, notifyPaidUndelivered } from "../notify";
import { getAdapter } from "./index";
import { litepayReference } from "./litepay";
import { MOCK_TOKEN } from "./mock";
import { lockOrderByNo } from "./attempt";
import type { GatewayType, NotifyPayload } from "./types";

export interface WebhookResult {
  respond: "success" | "fail";
  handled: boolean;
  message: string;
}

export async function handlePaymentWebhook(channel: GatewayType, rawBody: string): Promise<WebhookResult> {
  const rejected = (message: string): WebhookResult => ({
    respond: channel === "litepay" ? "fail" : "success", handled: false, message,
  });
  const parsed = parseJsonObject(rawBody, channel === "litepay" ? parseLitepayJson : JSON.parse);
  if (!parsed.ok) return rejected(parsed.error);

  let token = MOCK_TOKEN;
  let verifiedPaymentId: number | undefined;
  if (channel === "litepay") {
    // Unsigned references only select a candidate key. Limit them before the indexed lookup.
    const { signature } = parsed.value;
    const orderNo = litepayReference(parsed.value.order_id);
    const providerRef = litepayReference(parsed.value.trade_id);
    if (!orderNo || !providerRef ||
        typeof signature !== "string" || !/^[a-f0-9]{32}$/i.test(signature.trim())) return rejected("回调字段无效");
    try {
      const [attempt] = await db.select({ id: payments.id, key: payments.callbackTokenEnc }).from(orders)
        .innerJoin(payments, eq(payments.orderId, orders.id))
        .where(and(eq(orders.orderNo, orderNo), eq(payments.channel, channel),
          or(eq(payments.providerRef, providerRef), and(eq(payments.isCurrent, true), isNull(payments.providerRef)))))
        .orderBy(isNull(payments.providerRef)).limit(1);
      token = revealSecret(attempt?.key);
      if (!attempt || !token) return rejected("无法验证该交易");
      verifiedPaymentId = attempt.id;
    } catch (error) {
      console.error("[webhook] 读取验签凭据失败", errorCategory(error));
      return { respond: "fail", handled: false, message: "internal" };
    }
  }
  const verification = getAdapter(channel).verifyNotify(token, parsed.value);
  if (!verification.ok || !verification.payload) return rejected(verification.error ?? "验签失败");
  const payload = verification.payload;
  let logId: number;

  try {
    const [log] = await db.insert(notifyLogs).values({
      channel,
      orderNo: payload.orderNo,
      providerRef: payload.providerRef,
      payloadHash: sha256Hex(rawBody),
      payload: rawBody.slice(0, 10_000),
      handled: false,
    }).returning({ id: notifyLogs.id });
    logId = log!.id;
  } catch (err) {
    console.error("[webhook] 通知日志写入失败", errorCategory(err));
    return { respond: "fail", handled: false, message: "internal" };
  }

  try {
    return await db.transaction((tx) => processWebhook(tx, channel, payload, logId, verifiedPaymentId));
  } catch (err) {
    console.error("[webhook] 处理异常", errorCategory(err));
    return { respond: "fail", handled: false, message: "internal" };
  }
}

async function processWebhook(
  tx: Tx,
  channel: GatewayType,
  payload: NotifyPayload,
  logId: number,
  verifiedPaymentId: number | undefined
): Promise<WebhookResult> {
  const unaccepted = channel === "litepay" ? "fail" : "success";
  const markHandled = () => tx.update(notifyLogs).set({ handled: true }).where(eq(notifyLogs.id, logId));

  // LitePay 只会发成功通知；其它 status 属于别的 BEpusdt 网关语义，记录后忽略
  if (payload.status !== 2) {
    await markHandled();
    return { respond: "success", handled: true, message: `非成功通知（status=${payload.status}），已忽略` };
  }

  const order = await lockOrderByNo(tx, payload.orderNo);
  if (!order) {
    return { respond: unaccepted, handled: false, message: "订单不存在" };
  }

  // 定位支付记录：优先 (channel, providerRef)
  const fields = {
    id: payments.id, orderId: payments.orderId, status: payments.status, providerRef: payments.providerRef,
    isCurrent: payments.isCurrent, amountCents: payments.amountCents, expectedAmount: payments.expectedAmount,
  };
  let [payment] = await tx
    .select(fields)
    .from(payments)
    .where(and(eq(payments.channel, channel), eq(payments.providerRef, payload.providerRef)))
    .limit(1);

  // 响应丢失时先核对渠道与金额，再把已验签的交易号绑定到当前尝试。
  // 已关闭的订单也保留晚到账的证据，交给下方的人工核对分支。
  if (!payment) {
    const [current] = await tx.select(fields).from(payments).where(and(
      eq(payments.orderId, order.id), eq(payments.channel, channel), eq(payments.isCurrent, true),
      isNull(payments.providerRef),
    )).limit(1);
    payment = current;
  }

  if (!payment || payment.orderId !== order.id || (verifiedPaymentId !== undefined && payment.id !== verifiedPaymentId)) {
    return { respond: unaccepted, handled: false, message: "交易不属于当前订单" };
  }

  if (payload.amount == null) {
    return { respond: unaccepted, handled: false, message: "回调缺少金额字段" };
  }
  let amountMinor: number;
  try {
    amountMinor = toMinorUnits(payload.amount);
  } catch {
    return { respond: unaccepted, handled: false, message: "回调金额非法" };
  }
  if (amountMinor !== order.totalCents || amountMinor !== payment.amountCents) {
    return { respond: unaccepted, handled: false, message: `金额不匹配: ${String(payload.amount)}` };
  }
  if (payment.expectedAmount !== null) {
    const expected = normalizeAmount(payment.expectedAmount);
    if (expected === null || !payload.actualAmount || normalizeAmount(payload.actualAmount) !== expected)
      return { respond: unaccepted, handled: false, message: "actual_amount 与快照不匹配" };
  }

  if (payment.providerRef === null) {
    await tx.update(payments).set({ providerRef: payload.providerRef, updatedAt: new Date() })
      .where(eq(payments.id, payment.id));
  }

  if (payment.status === "confirmed") {
    await markHandled();
    return { respond: "success", handled: true, message: "该交易已确认（幂等）" };
  }

  // 订单已终结/已由其它交易完成/非当前尝试 → 延迟到账，登记对账特例
  if (order.status === "closed" || order.status === "completed" || !payment.isCurrent) {
    // 网关重复推送同一笔延迟到账时只通知一次
    if (payment.status !== "late") {
      await notifyLatePayment(tx, order.orderNo, payment.providerRef ?? payload.providerRef, String(payload.amount));
      await tx.update(payments)
        .set({ status: "late", anomaly: "late", confirmedAt: new Date(), updatedAt: new Date() })
        .where(eq(payments.id, payment.id));
    }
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

  const { completed, problem } = await deliverPaidLines(tx, order.id);
  if (problem) await notifyPaidUndelivered(tx, order.orderNo, problem);
  await markHandled();
  if (problem) return { respond: "success", handled: false, message: `已确认支付，${problem}` };
  return { respond: "success", handled: true, message: completed ? "已确认支付并发放卡密" : "已确认支付，人工规格等待交付" };
}

function normalizeAmount(value: string): string | null {
  const decimal = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!decimal) return null;
  const whole = decimal[1]!.replace(/^0+(?=\d)/, "");
  const fraction = (decimal[2] ?? "").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole;
}
