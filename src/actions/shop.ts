"use server";

import { errorCategory } from "@/lib/error-category";
import { PasswordVerificationUnavailable } from "@/lib/buyer-password";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { orders } from "@/db/schema";
import { rateLimit, clientIpFromHeaders } from "@/lib/rate-limit";
import { formatMoney } from "@/lib/money";
import { textFormError } from "@/lib/form-data";
import { checkoutKeyPattern } from "@/lib/checkout-request";
import { env } from "@/lib/env";
import {
  createOrder,
  cancelPendingOrder,
  resumePayment,
  handlePaymentWebhook,
  OrderError,
} from "@/server/orders";
import { queryOrder, type OrderQueryView } from "@/server/order-query";
import { ReceiptUnavailable, recoverCheckout, type CreateOrderResult } from "@/server/checkout";
import { buyerActionError } from "@/server/buyer-form";
import { BuyerSessionExpired, currentBuyer } from "@/server/buyers";
import { getCheckoutSkus } from "@/server/catalog";
import { humanVerificationError } from "@/server/human-verify";
import { buildMockNotifyBody } from "@/server/payments/mock";

/**
 * 买家侧 Server Actions。
 * 限流语义：限流命中返回错误让买家重试；绝不用于支付确认决策。
 */

export interface ActionResult<T = undefined> {
  ok: boolean;
  message: string;
  data?: T;
}

const skuIdSchema = z.int32().positive();
const checkoutSchema = z.object({
  email: z.string().trim().email().max(200),
  note: z.string().max(500).optional(),
  checkoutKey: z.string().regex(checkoutKeyPattern),
  items: z
    .array(z.object({ skuId: skuIdSchema, unitPriceCents: z.number().int().nonnegative(), quantity: z.number().int().min(1).max(99),
      cartLineId: z.string().regex(/^[0-9a-f]{32}$/).optional(),
      inputValues: z.record(z.string().min(1).max(50), z.string().trim().min(1).max(500)).optional(),
    }))
    .min(1)
    .max(20),
});

export interface CheckoutSuccess {
  recovered: boolean;
  purchasedItems: { skuId: number; quantity: number; cartLineId?: string }[];
  orderNo: string;
  queryPassword: string;
  totalDisplay: string;
  paymentUrl: string | null;
}

export type CheckoutResult = ActionResult<CheckoutSuccess> & {
  refreshQuote?: boolean;
  submissionRejected?: boolean;
  releaseCheckoutKey?: boolean;
  receiptOrderNo?: string;
};

function rejectedCheckout(message: string, refreshQuote = false): CheckoutResult {
  return { ok: false, message, submissionRejected: true, refreshQuote };
}

async function clientIp(): Promise<string> {
  return clientIpFromHeaders(await headers());
}

export async function quoteCartAction(ids: number[]) {
  const parsed = z.array(skuIdSchema).min(1).max(20).safeParse(ids);
  return parsed.success ? getCheckoutSkus(parsed.data) : [];
}

export async function checkoutAction(formData: FormData): Promise<CheckoutResult> {
  return checkout(formData).catch(buyerActionError);
}

async function checkout(formData: FormData): Promise<CheckoutResult> {
  const formError = textFormError(formData);
  if (formError) return rejectedCheckout(formError);
  const intent = formData.get("intent") ?? "create";
  if (intent !== "create" && intent !== "recover")
    return rejectedCheckout("结算操作无效，请刷新页面后重试。");
  const limited = rateLimit(`checkout:${await clientIp()}`, 10, 10 * 60_000);
  if (!limited.ok) {
    return rejectedCheckout(`操作过于频繁，请 ${limited.retryAfterSeconds} 秒后重试`);
  }

  const buyer = await currentBuyer();
  if (formData.get("buyerId") !== String(buyer?.id ?? "") || (buyer && formData.get("email") !== buyer.email))
    return rejectedCheckout("登录状态已变化，请刷新结算页，确认下单账户后重新提交。");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const checkoutKey = String(formData.get("checkoutKey") ?? "");
  const humanError = await humanVerificationError(formData);
  if (humanError) return rejectedCheckout(humanError);

  try {
    if (intent === "recover") {
      if (!checkoutSchema.shape.email.safeParse(email).success || !checkoutSchema.shape.checkoutKey.safeParse(checkoutKey).success)
        return { ok: false, message: "请填写原下单邮箱，并在提交订单的标签页取回回执。" };
      const result = await recoverCheckout(checkoutKey, email, buyer?.id);
      if (!result) return { ok: false, message: "尚未查到这次提交的订单，请核对邮箱，稍后重试。" };
      return checkoutReceipt(result);
    }

    let parsed: z.infer<typeof checkoutSchema>;
    try {
      parsed = checkoutSchema.parse({ email, checkoutKey, note: formData.get("note") || undefined,
        items: JSON.parse(String(formData.get("items") ?? "[]")) });
    } catch {
      return rejectedCheckout("请检查邮箱、商品数量与交付所需信息");
    }
    const result = await createOrder(parsed, buyer?.id);
    return checkoutReceipt(result, parsed.items);
  } catch (err) {
    if (err instanceof PasswordVerificationUnavailable) return buyerActionError(err);
    if (err instanceof BuyerSessionExpired)
      return { ok: false, message: "登录已失效。请重新登录，在此标签页取回回执或重试本次结算。" };
    if (err instanceof OrderError) {
      if (err instanceof ReceiptUnavailable)
        return { ok: false, message: err.message, releaseCheckoutKey: true, receiptOrderNo: err.orderNo };
      if (err.code === "CHECKOUT_OWNER_CHANGED")
        return { ok: false, message: err.message, releaseCheckoutKey: true };
      if (["PRICE_CHANGED", "FIELDS_CHANGED", "OUT_OF_STOCK", "PRODUCT_NOT_FOUND"].includes(err.code))
        return rejectedCheckout(err.message, true);
      if (["NO_PAYMENT_CHANNEL", "INVALID_INPUT", "ORDER_NO_COLLISION"].includes(err.code))
        return rejectedCheckout(err.message);
      return { ok: false, message: err.message };
    }
    console.error("[checkout]", errorCategory(err));
    return { ok: false, message: "下单失败，请稍后重试" };
  }
}

function checkoutReceipt(result: CreateOrderResult, items?: CheckoutSuccess["purchasedItems"]): CheckoutResult {
  const closed = result.status === "closed";
  let message = items ? "订单已创建，请先保存查单密码" : "已取回订单回执，请保存查单密码";
  if (closed) message = "订单已关闭，请保存查单密码以便核对";
  else if (result.status === "reconciling") message = "订单正在核实，请勿重复付款";
  else if (result.status === "pending" && !result.paymentUrl) message = "订单待付款，请查看订单状态以获取付款链接";
  else if (result.status === "paid" || result.status === "completed") message = "订单已付款，请保存查单密码";
  return { ok: true, message, data: {
    recovered: !items,
    purchasedItems: closed || !items ? [] : items.map(({ skuId, quantity, cartLineId }) => ({ skuId, quantity, cartLineId })),
    orderNo: result.orderNo, queryPassword: result.queryPassword,
    totalDisplay: formatMoney(result.totalCents), paymentUrl: result.paymentUrl,
  } };
}

export interface QuerySuccess {
  order: OrderQueryView;
  totalDisplay: string;
}

export async function queryOrderAction(formData: FormData): Promise<ActionResult<QuerySuccess>> {
  const formError = textFormError(formData);
  if (formError) return { ok: false, message: formError };
  const ip = await clientIp();
  const ipLimit = rateLimit(`query-ip:${ip}`, 60, 10 * 60_000);
  if (!ipLimit.ok) return { ok: false, message: `查询过于频繁，请 ${ipLimit.retryAfterSeconds} 秒后重试` };
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  if (!email || email.length > 200) return { ok: false, message: "请填写下单时使用的邮箱" };
  const limited = rateLimit(`query:${ip}:${email}`, 10, 10 * 60_000);
  if (!limited.ok) {
    return { ok: false, message: `查询过于频繁，请 ${limited.retryAfterSeconds} 秒后重试` };
  }
  const orderNo = String(formData.get("orderNo") ?? "");
  const password = String(formData.get("password") ?? "");
  if (!orderNo.trim() || !password.trim()) {
    return { ok: false, message: "请完整填写订单号、下单邮箱和查单密码" };
  }

  // 人机验证（后台开启后生效）：查询入口可被撞库枚举，与下单同样设防
  try {
    const humanError = await humanVerificationError(formData);
    if (humanError) return { ok: false, message: humanError };

    const view = await queryOrder(email, orderNo, password);
    if (!view) return { ok: false, message: "订单不存在，或下单邮箱与查单密码不匹配" };
    return {
      ok: true,
      message: "查询成功",
      data: { order: view, totalDisplay: formatMoney(view.totalCents) },
    };
  } catch (error) {
    return buyerActionError(error);
  }
}

export async function cancelOrderAction(
  _prev: ActionResult | null,
  formData: FormData
): Promise<ActionResult> {
  const formError = textFormError(formData);
  if (formError) return { ok: false, message: formError };
  const limited = rateLimit(`cancel:${await clientIp()}`, 10, 10 * 60_000);
  if (!limited.ok) return { ok: false, message: "操作过于频繁，请稍后重试" };
  return cancelPendingOrder(...buyerCredentials(formData)).catch(buyerActionError);
}

export async function resumePaymentAction(
  _prev: ActionResult<{ paymentUrl: string | null }> | null,
  formData: FormData
): Promise<ActionResult<{ paymentUrl: string | null }>> {
  const formError = textFormError(formData);
  if (formError) return { ok: false, message: formError };
  const limited = rateLimit(`resume:${await clientIp()}`, 6, 10 * 60_000);
  if (!limited.ok) return { ok: false, message: "操作过于频繁，请稍后重试" };
  return resumePayment(...buyerCredentials(formData)).catch(buyerActionError);
}

/** 订单号 + 邮箱 + 查单密码（取消 / 重新支付与查询同为三因子） */
function buyerCredentials(formData: FormData): [string, string, string] {
  return [
    String(formData.get("orderNo") ?? ""),
    String(formData.get("email") ?? ""),
    String(formData.get("password") ?? ""),
  ];
}

/** mock 收银台确认支付（仅 PAYMENT_DRIVER=mock；生产环境直接返回） */
export async function mockPayAction(formData: FormData): Promise<void> {
  if (env.PAYMENT_DRIVER !== "mock") return;
  const orderNo = String(formData.get("orderNo") ?? "");
  const ref = String(formData.get("ref") ?? "");
  const status = Number(formData.get("status") ?? 2) as 1 | 2 | 3;
  const rows = await db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
  const order = rows[0];
  if (!order) return;
  const body = buildMockNotifyBody({
    orderNo,
    providerRef: ref,
    amountCents: order.totalCents,
    status,
  });
  const result = await handlePaymentWebhook("mock", body);
  if (result.respond === "success") redirect(`/pay/${encodeURIComponent(order.orderNo)}`);
}
