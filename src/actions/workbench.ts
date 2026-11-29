"use server";

import { revalidatePath } from "next/cache";
import { validCsrf, expiredAdminForm, requireAdminSession, requireOwnerSession } from "@/server/admin-auth";
import { env } from "@/lib/env";
import { toMinorUnits } from "@/lib/money";
import { manualFulfill } from "@/server/orders";
import { handleSupportCase } from "@/server/support";
import type { ActionResult } from "./shop";

export async function processWorkbenchAction(_: ActionResult | null, form: FormData) {
  const action = form.get("kind");
  const session = action === "refund" ? await requireOwnerSession() : await requireAdminSession();
  if (!await validCsrf(session, form.get("csrf"))) return expiredAdminForm;
  const message = String(form.get("message") ?? "").trim();
  if (!message || message.length > 8000) return { ok: false, message: "请填写不超过 8000 字的处理内容。" };
  const id = Number(form.get("id"));
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, message: "记录编号无效。" };
  let result: ActionResult;
  if (action === "fulfill") {
    result = await manualFulfill(String(form.get("orderNo")), id, message, session.username);
  } else {
    if (action !== "reply" && action !== "supplement" && action !== "refund" && action !== "close")
      return { ok: false, message: "处理方式无效。" };
    let refundCents: number | undefined;
    if (action === "refund") {
      try {
        refundCents = toMinorUnits(String(form.get("amount") ?? ""));
      } catch {
        return { ok: false, message: "请输入有效的美元金额，精确至美分。" };
      }
    }
    result = await handleSupportCase({
      caseId: id,
      actor: session,
      action,
      message,
      refundCents,
      refundRef: String(form.get("reference") ?? ""),
    });
  }
  if (result.ok) {
    revalidatePath(`${env.ADMIN_PATH}/workbench`);
    revalidatePath("/admin/workbench");
  }
  return result;
}
