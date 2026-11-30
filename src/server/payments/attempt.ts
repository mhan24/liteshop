import { errorCategory } from "@/lib/error-category";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "@/db";
import { orders, payments, notifyLogs } from "@/db/schema";
import { encryptSecret } from "@/lib/secret-box";
import { sha256Hex } from "@/lib/litepay-sign";
import { isUniqueViolation, type RecordOrderAudit, type Tx } from "../db-tx";
import { releaseStock } from "../inventory";
import { assertTransition } from "../order-state";
import { notifyReconciling } from "../notify";
import { type ActiveGateway, getAdapter, getCancellationGateway, webhookPath } from "./index";
import { activePaymentUrl } from "../order-query";
import type { CreateOutcome, GatewayType } from "./types";

export async function markReconcilingInTx(tx: Tx, order: typeof orders.$inferSelect, reason: string): Promise<void> {
  assertTransition(order.status, "reconciling");
  await tx.update(orders)
    .set({ status: "reconciling", expiresAt: null, updatedAt: new Date() })
    .where(eq(orders.id, order.id));
  await notifyReconciling(tx, order.orderNo, order.totalCents, reason);
}

type AttemptOutcome =
  | { kind: "inactive"; status: string; message: string }
  | { kind: "created"; payment: { paymentUrl: string | null; expiresAt: Date | null } };

/**
 * 为订单发起一次支付尝试（新建订单或重新支付共用）。
 *
 * 异常安全：pending 支付记录落库之后的任何异常（网关适配器抛错、回填失败）都按
 * unknown 处理——网关可能已建单，订单必须进入 reconciling，而不是停在
 * 「pending + 无有效期」这种清扫永远扫不到、卡密永久占用的状态。
 */
export async function startPaymentAttempt(input: {
  gateway: ActiveGateway | null;
  siteUrl: string;
  orderId: string;
  orderNo: string;
  amountCents: number;
  subject: string;
}): Promise<AttemptOutcome> {
  const { siteUrl: base } = input;
  // 先落一条 pending 支付记录（作废旧尝试），让「unknown」也有归属。
  // 订单行锁 + 状态复核：并发的「重新支付」/回调/关单不会与本次尝试交错。
  const attempt = await db.transaction(async (tx) => {
    const rows = await tx.select().from(orders).where(eq(orders.id, input.orderId)).limit(1).for("update");
    const order = rows[0];
    if (!order || order.status !== "pending" || (order.expiresAt && order.expiresAt.getTime() <= Date.now())) {
      return { kind: "inactive" as const, status: order?.status ?? "closed", message: "订单已结束付款" };
    }
    // LitePay 以商户订单号幂等建单。撤销后再发同一个订单号仍会得到原交易。
    const [existing] = await tx.select().from(payments).where(and(
      eq(payments.orderId, order.id), eq(payments.isCurrent, true),
    )).limit(1);
    // A callback for an attempt without a known trade ID may only be claimed by that attempt.
    if (existing && !existing.providerRef)
      return { kind: "inactive" as const, status: order.status, message: "正在确认收银台结果，请稍后查看订单" };
    if (existing?.channel === "litepay") {
      const paymentUrl = activePaymentUrl(order, existing);
      if (paymentUrl) {
        return { kind: "created" as const, payment: { paymentUrl, expiresAt: existing.expiresAt } };
      }
      return { kind: "inactive" as const, status: order.status, message: "付款链接暂不可用，请查看订单状态" };
    }
    const gateway = input.gateway;
    if (!gateway || !gateway.runtime.token?.trim())
      return { kind: "inactive" as const, status: order.status, message: "支付网关未配置或已停用" };
    const superseded = await tx
      .update(payments)
      .set({ isCurrent: false, status: "expired", updatedAt: new Date() })
      .where(and(eq(payments.orderId, input.orderId), eq(payments.isCurrent, true)))
      .returning({ channel: payments.channel, origin: payments.gatewayOrigin, providerRef: payments.providerRef });
    const inserted = await tx
      .insert(payments)
      .values({
        orderId: input.orderId,
        channel: gateway.type,
        gatewayOrigin: gateway.runtime.apiBase,
        callbackTokenEnc: gateway.type === "litepay" ? encryptSecret(gateway.runtime.token) : null,
        status: "pending",
        isCurrent: true,
        amountCents: input.amountCents,
      })
      .returning({ id: payments.id });
    return { kind: "reserved" as const, gateway, paymentId: inserted[0]!.id, superseded };
  });
  if (attempt.kind !== "reserved") return attempt;
  const { gateway } = attempt;
  const adapter = getAdapter(gateway.type);
  // 旧交易通知网关撤销（best-effort）；若买家仍向旧交易付款，回调会记为 late 人工核对
  for (const o of attempt.superseded) {
    if (o.providerRef) cancelAtGateway(o.channel, o.origin, o.providerRef, input.orderNo, "supersede");
  }

  let outcome: CreateOutcome;
  try {
    outcome = await adapter.createPayment(gateway.runtime, {
      orderNo: input.orderNo,
      amountCents: input.amountCents,
      subject: input.subject,
      notifyUrl: `${base}${webhookPath(gateway.type)}`,
      redirectUrl: `${base}/pay/${input.orderNo}`,
    });
  } catch (err) {
    outcome = { kind: "unknown", message: `网关调用异常: ${errorCategory(err)}` };
  }

  if (outcome.kind === "created") {
    const created = outcome.payment;
    try {
      const state = await db.transaction(async (tx) => {
        // 锁顺序与建尝试时一致：先订单行，再支付行（避免 40P01 死锁）
        const rows = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, input.orderId))
          .limit(1)
          .for("update");
        // 按 id 回填本次尝试：并发「重新支付」可能已把它作废，绝不能写到更新的尝试上
        const updated = await tx
          .update(payments)
          .set({
            providerRef: created.providerRef,
            paymentUrl: created.paymentUrl,
            expectedAmount: created.expectedAmount,
            expiresAt: created.expiresAt,
            raw: (created.raw ?? null) as never,
            updatedAt: new Date(),
          })
          .where(and(eq(payments.id, attempt.paymentId), or(
            isNull(payments.providerRef),
            created.providerRef ? eq(payments.providerRef, created.providerRef) : undefined,
          )))
          .returning({ isCurrent: payments.isCurrent });
        if (!updated.length) throw new Error("建单响应与已绑定的交易号不符");
        if (rows[0]?.status === "pending" && updated[0]?.isCurrent) {
          await tx
            .update(orders)
            .set({ expiresAt: created.expiresAt, updatedAt: new Date() })
            .where(eq(orders.id, input.orderId));
        }
        return { status: rows[0]?.status ?? "closed", current: updated[0]?.isCurrent };
      });
      if (state.status !== "pending" || !state.current) {
        if (created.providerRef && (state.status === "closed" || !state.current)) {
          cancelAtGateway(gateway.type, gateway.runtime.apiBase, created.providerRef, input.orderNo, "closed-during-create");
        }
        return { kind: "inactive", status: state.status, message: "订单状态已更新，请查看订单" };
      }
    } catch (err) {
      console.error("[payment] 网关已建单但回填失败，转对账", errorCategory(err));
      return finishUnsuccessfulAttempt(input.orderNo, attempt.paymentId, { kind: "unknown", message: "网关已建单但本地记录失败" });
    }
    return { kind: "created", payment: { paymentUrl: created.paymentUrl, expiresAt: created.expiresAt } };
  }

  if (outcome.kind === "closed") {
    const status = await db.transaction(async (tx) => {
      const order = await lockOrderByNo(tx, input.orderNo);
      if (!order || (order.status !== "pending" && order.status !== "reconciling")) return order?.status ?? "closed";
      if (!await bindClosingTrade(tx, attempt.paymentId, outcome.providerRef)) {
        if (order.status === "pending") await markReconcilingInTx(tx, order, "网关关单交易号与支付记录不符");
        return "reconciling";
      }
      await closePendingInTx(tx, order);
      return "closed";
    });
    return { kind: "inactive", status, message: status === "reconciling" ? "收银台结果待核实，请勿重复付款" : outcome.message };
  }

  return finishUnsuccessfulAttempt(input.orderNo, attempt.paymentId, outcome);
}

// Apply both state changes under the same order lock. A delayed response has no authority over a newer attempt.
async function finishUnsuccessfulAttempt(orderNo: string, paymentId: number,
  outcome: Extract<CreateOutcome, { kind: "unknown" | "rejected" }>): Promise<AttemptOutcome> {
  return db.transaction(async (tx) => {
    const order = await lockOrderByNo(tx, orderNo);
    const [payment] = await tx.select({ id: payments.id }).from(payments).where(and(
      eq(payments.id, paymentId), eq(payments.isCurrent, true), eq(payments.status, "pending"),
    ));
    if (!order || !payment || (order.status !== "pending" && order.status !== "reconciling")) {
      return { kind: "inactive", status: order?.status ?? "closed", message: "订单状态已更新，请查看订单" };
    }
    if (outcome.kind === "unknown") {
      if (order.status === "pending") await markReconcilingInTx(tx, order, outcome.message);
      return { kind: "inactive", status: "reconciling", message: "收银台结果待核实，请勿重复付款" };
    }
    await tx.update(payments).set({ status: "failed", updatedAt: new Date() }).where(eq(payments.id, paymentId));
    await closePendingInTx(tx, order);
    await tx.insert(notifyLogs).values({
      channel: "internal", orderNo, handled: true,
      payloadHash: sha256Hex(`rejected:${orderNo}:${paymentId}`),
      payload: `网关建单被拒绝，订单已关闭并释放库存：${outcome.message}`.slice(0, 2000),
    });
    return { kind: "inactive", status: "closed", message: "收款通道未受理，订单已关闭" };
  });
}

/** 通知网关撤销未到账交易（best-effort，不阻塞调用方） */
function cancelAtGateway(channel: GatewayType, origin: string | null, providerRef: string, orderNo: string, tag: string): void {
  void getCancellationGateway(channel, origin)
    .then(async (gateway) => {
      if (!gateway) return;
      const receipt = await getAdapter(channel).cancelPayment(gateway, providerRef, orderNo);
      console.log(`[cancel:${tag}] ${channel} ok=${receipt.ok}`);
    })
    .catch((err) => console.warn(`[cancel:${tag}] ${channel} failed`, errorCategory(err)));
}

// A different order may have claimed the same trade while the gateway request was in flight.
async function bindClosingTrade(tx: Tx, paymentId: number, providerRef: string): Promise<boolean> {
  try {
    return await tx.transaction(async (savepoint) => {
      const [record] = await savepoint.update(payments).set({ providerRef, updatedAt: new Date() })
        .where(and(eq(payments.id, paymentId), eq(payments.isCurrent, true), eq(payments.status, "pending"),
          or(isNull(payments.providerRef), eq(payments.providerRef, providerRef))))
        .returning({ id: payments.id });
      return Boolean(record);
    });
  } catch (error) {
    if (isUniqueViolation(error, "payments_channel_ref_uq")) return false;
    throw error;
  }
}

// The caller holds every order lock and has established that these orders can be closed.
export async function closePendingInTx(tx: Tx, ...closing: { id: string; status: string }[]) {
  if (closing.length === 0) return;
  for (const order of closing) assertTransition(order.status, "closed");
  const ids = closing.map((order) => order.id);
  await tx.update(orders).set({ status: "closed", cancelRequestedAt: null, updatedAt: new Date() }).where(inArray(orders.id, ids));
  await tx.update(payments).set({ status: "expired", updatedAt: new Date() })
    .where(and(inArray(payments.orderId, ids), eq(payments.isCurrent, true), eq(payments.status, "pending")));
  await releaseStock(tx, ids);
}

export async function queueCancellation(tx: Tx, orderId: string) {
  const now = new Date();
  await tx.update(orders).set({
    status: "reconciling", cancelRequestedAt: now, expiresAt: null, updatedAt: now,
  }).where(eq(orders.id, orderId));
}

// A process exit on either side of the external call leaves a durable, idempotent request for the worker.
export async function syncCancellation(orderNo: string, signal?: AbortSignal) {
  const [pending] = await db.select({
    order: { status: orders.status, cancelRequestedAt: orders.cancelRequestedAt },
    payment: { id: payments.id, channel: payments.channel, origin: payments.gatewayOrigin, status: payments.status, providerRef: payments.providerRef },
  }).from(orders)
    .leftJoin(payments, and(eq(payments.orderId, orders.id), eq(payments.isCurrent, true)))
    .where(eq(orders.orderNo, orderNo));
  if (!pending || !pending.order.cancelRequestedAt || pending.order.status !== "reconciling") return pending?.order.status;
  // No attempt means no process obtained permission to contact the gateway before cancellation took the order lock.
  const payment = pending.payment;
  let closed = true;
  let reviewReason: string | undefined;
  let closedTrade: string | null = null;
  if (payment && payment.status !== "failed") {
    const adapter = getAdapter(payment.channel);
    try {
      const gateway = await getCancellationGateway(payment.channel, payment.origin);
      signal?.throwIfAborted();
      if (gateway) {
        const receipt = await adapter.cancelPayment(gateway, payment.providerRef, orderNo);
        closed = receipt.ok;
        if (receipt.ok) closedTrade = receipt.providerRef;
        else if (receipt.needsReview) reviewReason = receipt.message;
      } else {
        reviewReason = "原收款网关地址未知或已更改，请在原网关核对交易";
      }
    } catch {
      signal?.throwIfAborted();
      closed = false;
    }
  }
  return db.transaction(async (tx) => {
    const order = await lockOrderByNo(tx, orderNo);
    if (!order?.cancelRequestedAt || order.status !== "reconciling") return order?.status;
    if (reviewReason) {
      await tx.update(orders).set({ cancelRequestedAt: null, updatedAt: new Date() }).where(eq(orders.id, order.id));
      await notifyReconciling(tx, orderNo, order.totalCents, reviewReason);
      return order.status;
    }
    if (closedTrade && payment && payment.providerRef !== closedTrade && !await bindClosingTrade(tx, payment.id, closedTrade)) {
      closed = false;
    }
    if (closed) {
      await closePendingInTx(tx, order);
      return "closed" as const;
    }
    // Notify once. Advance updatedAt so older unattempted requests are processed first.
    if (order.updatedAt.getTime() === order.cancelRequestedAt.getTime())
      await notifyReconciling(tx, order.orderNo, order.totalCents, "网关未确认关单，库存已保留");
    await tx.update(orders).set({ updatedAt: new Date(Math.max(Date.now(), order.updatedAt.getTime() + 1)) })
      .where(eq(orders.id, order.id));
    return order.status;
  });
}

export async function requestClose(orderNo: string, recordAudit?: RecordOrderAudit) {
  const accepted = await db.transaction(async (tx) => {
    const order = await lockOrderByNo(tx, orderNo);
    if (order?.status !== "pending") return false;
    await queueCancellation(tx, order.id);
    await recordAudit?.(tx, "order.close", orderNo);
    return true;
  });
  if (!accepted) return { ok: false, message: "当前状态不可直接关单，请核对订单" };
  const status = await syncCancellation(orderNo);
  return { ok: true, message: status === "closed" ? "订单已关闭，库存已退回" :
    status === "reconciling" ? "关单结果待核实，库存暂时保留" : "订单状态已更新，请核对付款记录" };
}

export async function lockOrderByNo(tx: Tx, orderNo: string) {
  const rows = await tx.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1).for("update");
  return rows[0] ?? null;
}
