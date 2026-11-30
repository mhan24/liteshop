"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  authenticateBuyer,
  claimGuestOrder,
  currentBuyer,
  endBuyerSession,
  finishBuyerChallenge,
  guestOrder,
  ownedOrder,
  requestBuyerCode,
  setBuyerCookie,
} from "@/server/buyers";
import { buyerActionError } from "@/server/buyer-form";
import { openSupportCase } from "@/server/support";
import type { supportCases } from "@/db/support";
import { clientIpFromHeaders, rateLimit } from "@/lib/rate-limit";
import { isPositiveInt32, textFormError } from "@/lib/form-data";
import type { ActionResult } from "./shop";

const emailInput = z.email().max(200);
const invalid = { ok: false, message: "请检查填写的信息后重试。" };
const busy = { ok: false, message: "尝试过于频繁，请稍后重试。" };
type Previous = ActionResult | null;
function value(form: FormData, key: string) {
  const entry = form.get(key);
  return typeof entry === "string" ? entry : "";
}
function emailOf(form: FormData) {
  return value(form, "email").trim().toLowerCase();
}
async function limited(kind: string, email: string, max: number) {
  const ip = clientIpFromHeaders(await headers());
  return (
    !rateLimit(`buyer:${kind}:ip:${ip}`, max * 4, 15 * 60_000).ok ||
    !rateLimit(`buyer:${kind}:mail:${email}`, max, 15 * 60_000).ok
  );
}

export async function requestCodeAction(_: Previous, form: FormData) {
  if (textFormError(form)) return invalid;
  const email = emailOf(form);
  const purpose = value(form, "purpose");
  if (!emailInput.safeParse(email).success || (purpose !== "register" && purpose !== "reset")) return invalid;
  if (await limited("send", email, 3)) return busy;
  return requestBuyerCode(email, purpose).catch(buyerActionError);
}

export async function accountAction(_: Previous, form: FormData) {
  if (textFormError(form)) return invalid;
  const email = emailOf(form);
  const purpose = value(form, "purpose");
  const password = value(form, "password");
  if (!emailInput.safeParse(email).success || !password || password.length > 128) return invalid;
  if (await limited("auth", email, 10)) return busy;
  try {
    if (purpose === "register" || purpose === "reset") {
      if (password.length < 12) return { ok: false, message: "请设置至少 12 个字符的密码。" };
      const code = value(form, "code").trim().toUpperCase();
      if (!(await finishBuyerChallenge(email, purpose, code, password)))
        return { ok: false, message: "验证码无效、已过期，或账户状态与操作不符。" };
    } else if (purpose !== "login") return invalid;
    const session = await authenticateBuyer(email, password);
    if (!session) return { ok: false, message: "邮箱或密码有误。" };
    await setBuyerCookie(session);
  } catch (error) {
    return buyerActionError(error);
  }
  redirect("/account");
}

export async function logoutBuyerAction() {
  try {
    await endBuyerSession();
  } catch (error) {
    throw new Error(buyerActionError(error).message);
  }
  redirect("/account");
}

export async function claimOrderAction(_: Previous, form: FormData) {
  if (textFormError(form)) return invalid;
  try {
    const buyer = await currentBuyer();
    if (!buyer) return { ok: false, message: "请先登录。" };
    if (await limited("claim", buyer.email, 10)) return busy;
    const ok = await claimGuestOrder(buyer, value(form, "orderNo"), value(form, "password"));
    if (!ok) return { ok: false, message: "订单号、账户邮箱或查单密码不匹配。" };
    revalidatePath("/account");
    return { ok: true, message: "订单已添加到我的订单。" };
  } catch (error) {
    return buyerActionError(error);
  }
}

export async function requestSupportAction(_: Previous, form: FormData): Promise<ActionResult<typeof supportCases.$inferSelect>> {
  const formError = textFormError(form);
  if (formError) return { ok: false, message: typeof form.get("reason") === "string" ? formError : "请用文本填写问题说明。" };
  try {
    const no = value(form, "orderNo");
    const buyer = await currentBuyer();
    const email = emailOf(form) || buyer?.email || "";
    if (await limited("support", email.slice(0, 200), 12)) return busy;
    const itemId = Number(value(form, "itemId"));
    if (!isPositiveInt32(itemId) || no.length > 100) return invalid;
    const memberOrder = buyer ? await ownedOrder(buyer.id, no) : null;
    const order = memberOrder ?? (await guestOrder(email, no, value(form, "password")));
    if (!order) return { ok: false, message: "订单凭证不匹配，请重新查询。" };
    const result = await openSupportCase(order.id, itemId, value(form, "reason"),
      Number(form.get("lastCaseId") ?? NaN), memberOrder ? buyer?.id : undefined);
    if (result.ok) revalidatePath(`/account/orders/${order.orderNo}`);
    return result;
  } catch (error) {
    return buyerActionError(error);
  }
}
