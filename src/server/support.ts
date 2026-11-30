import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLogs, orderItems, orders } from "@/db/schema";
import { supportCases, supportEvents } from "@/db/support";
import { isPostgresText } from "@/lib/postgres-text";
import type { Tx } from "./db-tx";
import { assertBuyerSession } from "./buyers";

const paidStatuses = ["paid", "completed"] as const;
type CaseAction = (typeof supportEvents.$inferSelect)["action"];
export const supportActionLabels: Record<CaseAction, string> = {
  reply: "客服回复",
  supplement: "补发内容",
  refund: "线下退款已登记",
  close: "工单已关闭",
};

export async function openSupportCase(orderId: string, itemId: number, reason: string, lastCaseId: number, memberId?: number) {
  if (!reason.trim() || reason.length > 1000)
    return { ok: false, message: "请填写 1 至 1000 字的问题说明。" };
  if (!isPostgresText(reason)) return { ok: false, message: "问题说明含有无法保存的字符。" };
  return db.transaction(async (tx) => {
    const [item] = await tx
      .select({ id: orderItems.id })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(
        and(eq(orders.id, orderId), eq(orderItems.id, itemId), inArray(orders.status, [...paidStatuses]))
      ).for("update", { of: orderItems });
    if (!item) return { ok: false, message: "该订单明细无法申请售后。" };
    const [latest] = await tx.select({ id: supportCases.id, status: supportCases.status }).from(supportCases)
      .where(eq(supportCases.itemId, item.id)).orderBy(desc(supportCases.id)).limit(1);
    if (latest?.status === "open") return { ok: false, message: "该明细已有待处理的申请。" };
    if ((latest?.id ?? 0) !== lastCaseId) return { ok: false, message: "售后记录已更新，请重新查看订单后再申请。" };
    const [opened] = await tx
      .insert(supportCases)
      .values({ itemId, reason: reason.trim() }).returning();
    if (memberId !== undefined) await assertBuyerSession(memberId, tx);
    return { ok: true, message: "售后申请已提交，处理进度可在订单详情查看。", data: opened! };
  });
}

export async function supportHistory(tx: Tx, itemIds: number[]) {
  if (!itemIds.length) return [];
  const cases = await tx
    .select()
    .from(supportCases)
    .where(inArray(supportCases.itemId, itemIds))
    .orderBy(asc(supportCases.id));
  if (!cases.length) return [];
  const events = await tx
    .select({
      caseId: supportEvents.caseId,
      id: supportEvents.id,
      action: supportEvents.action,
      message: supportEvents.message,
      refundCents: supportEvents.refundCents,
      createdAt: supportEvents.createdAt,
    })
    .from(supportEvents)
    .innerJoin(supportCases, eq(supportCases.id, supportEvents.caseId))
    .where(inArray(supportCases.itemId, itemIds))
    .orderBy(asc(supportEvents.id));
  const eventsByCase = Map.groupBy(events, (event) => event.caseId);
  return cases.map((c) => ({ ...c, events: eventsByCase.get(c.id) ?? [] }));
}

export async function handleSupportCase(tx: Tx, input: {
  caseId: number;
  lastEventId: number;
  actor: { username: string; role: "owner" | "operator" };
  action: CaseAction;
  message: string;
  refundCents?: number;
  refundRef?: string;
}) {
  const { caseId, actor, action } = input;
  const message = input.message.trim();
  if (!message || message.length > 8000)
    return { ok: false, message: "请填写不超过 8000 字的处理说明或补发内容。" };
  if (!isPostgresText(message)) return { ok: false, message: "处理内容含有无法保存的字符。" };
  const refundRef = input.refundRef?.trim();
  if (
    action === "refund" &&
    (actor.role !== "owner" ||
      !Number.isSafeInteger(input.refundCents) ||
      !input.refundCents ||
      input.refundCents <= 0 ||
      !refundRef || refundRef.length > 200 || !isPostgresText(refundRef))
  ) {
    return { ok: false, message: "退款登记需要店主权限、实际退款金额和外部交易凭证。" };
  }
  const [c] = await tx.select({ status: supportCases.status, itemId: supportCases.itemId })
    .from(supportCases).where(eq(supportCases.id, caseId)).for("update");
  if (!c || c.status !== "open") return { ok: false, message: "工单不存在或已关闭。" };
  const [latest] = await tx.select({ id: supportEvents.id }).from(supportEvents)
    .where(eq(supportEvents.caseId, caseId)).orderBy(desc(supportEvents.id)).limit(1);
  if ((latest?.id ?? 0) !== input.lastEventId) return { ok: false, message: "工单已有新的处理记录，请刷新后核对。" };
  const [order] = await tx.select({ id: orders.id, status: orders.status, orderNo: orders.orderNo, totalCents: orders.totalCents })
    .from(orders).innerJoin(orderItems, eq(orderItems.orderId, orders.id))
    .where(eq(orderItems.id, c.itemId)).for("update", { of: orders });
  if (!order || (order.status !== "paid" && order.status !== "completed"))
    return { ok: false, message: "订单尚未确认付款。" };
  if (action === "supplement") {
    // 首次交付同样持有订单锁，取得锁后再读取交付状态。
    const [line] = await tx.select({ status: orderItems.fulfillmentStatus }).from(orderItems).where(eq(orderItems.id, c.itemId));
    if (line?.status !== "delivered") return { ok: false, message: "请先完成本条明细的首次交付。" };
  }
  if (action === "refund") {
    const [line] = await tx.select({ lineTotalCents: orderItems.lineTotalCents }).from(orderItems).where(eq(orderItems.id, c.itemId));
    if (!line) return { ok: false, message: "订单明细不存在。" };
    const [sums] = await tx
      .select({
        orderTotal: sql<number>`coalesce(sum(${supportEvents.refundCents}),0)`.mapWith(Number),
        lineTotal:
          sql<number>`coalesce(sum(${supportEvents.refundCents}) filter (where ${orderItems.id} = ${c.itemId}),0)`.mapWith(
            Number
          ),
      })
      .from(supportEvents)
      .innerJoin(supportCases, eq(supportCases.id, supportEvents.caseId))
      .innerJoin(orderItems, eq(orderItems.id, supportCases.itemId))
      .where(eq(orderItems.orderId, order.id));
    if (
      !sums ||
      sums.orderTotal + input.refundCents! > order.totalCents ||
      sums.lineTotal + input.refundCents! > line.lineTotalCents
    ) {
      return { ok: false, message: "累计退款超过本单实付金额或商品明细金额。" };
    }
  }
  const saved = await tx
    .insert(supportEvents)
    .values({
      caseId,
      action,
      actor: actor.username,
      message,
      refundCents: action === "refund" ? input.refundCents : null,
      refundRef: action === "refund" ? refundRef : null,
    })
    .onConflictDoNothing()
    .returning({ id: supportEvents.id });
  if (!saved.length) return { ok: false, message: "该退款凭证已登记。" };
  if (action !== "reply")
    await tx.update(supportCases).set({ status: "closed" }).where(eq(supportCases.id, caseId));
  await tx
    .insert(auditLogs)
    .values({
      actor: actor.username,
      action: `support.${action}`,
      detail: `${order.orderNo} · #${caseId}`,
    });
  return { ok: true, message: action === "reply" ? "回复已保存。" : "处理结果已保存，工单已关闭。" };
}

export async function workbenchData(closed: boolean, offset: number, manualOffset = 0) {
  return db.transaction(async (tx) => {
    const manual = await tx
      .select({ orderNo: orders.orderNo, item: orderItems })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(
        and(
          eq(orders.status, "paid"),
          eq(orderItems.fulfillmentType, "manual"),
          eq(orderItems.fulfillmentStatus, "pending")
        )
      )
      .orderBy(asc(orders.paidAt), asc(orderItems.id))
      .limit(51)
      .offset(manualOffset);
    const cases = await tx
      .select({
        support: supportCases,
        name: orderItems.productName,
        sku: orderItems.skuName,
        orderNo: orders.orderNo,
      })
      .from(supportCases)
      .innerJoin(orderItems, eq(orderItems.id, supportCases.itemId))
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .where(eq(supportCases.status, closed ? "closed" : "open"))
      .orderBy(desc(supportCases.id))
      .limit(21)
      .offset(offset);
    const ids = cases.slice(0, 20).map(({ support }) => support.id);
    const events = ids.length
      ? await tx
          .select()
          .from(supportEvents)
          .where(inArray(supportEvents.caseId, ids))
          .orderBy(asc(supportEvents.id))
      : [];
    const eventsByCase = Map.groupBy(events, (event) => event.caseId);
    return { manual, cases: cases.map((row) => ({ ...row, events: eventsByCase.get(row.support.id) ?? [] })) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}
