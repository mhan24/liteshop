"use server";

import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { assertAdminSession } from "@/server/admin-auth";
import { type AdminActionResult, withAdmin, withOwner } from "@/server/admin-form";
import { env } from "@/lib/env";
import { isPositiveInt32 } from "@/lib/form-data";
import { toMinorUnits } from "@/lib/money";
import { manualFulfill } from "@/server/orders";
import { handleSupportCase } from "@/server/support";

export async function processWorkbenchAction(_: AdminActionResult | null, form: FormData) {
  const action = form.get("kind");
  const authorize = action === "refund" ? withOwner : withAdmin;
  return authorize(form, async (session) => {
    const message = String(form.get("message") ?? "").trim();
    if (!message || message.length > 8000) return { ok: false, message: "请填写不超过 8000 字的处理内容。" };
    const id = Number(form.get("id"));
    if (!isPositiveInt32(id)) return { ok: false, message: "记录编号无效。" };
    if (action !== "fulfill" && action !== "reply" && action !== "supplement" && action !== "refund" && action !== "close")
      return { ok: false, message: "处理方式无效。" };
    let refundCents: number | undefined;
    if (action === "refund") {
      try {
        refundCents = toMinorUnits(String(form.get("amount") ?? ""));
      } catch {
        return { ok: false, message: "请输入有效的美元金额，精确至美分。" };
      }
    }
    const result = await db.transaction(async (tx) => {
      const saved = action === "fulfill"
        ? await manualFulfill(tx, String(form.get("orderNo")), id, message, session.username)
        : await handleSupportCase(tx, {
          caseId: id, lastEventId: Number(form.get("lastEventId") ?? NaN),
          actor: session, action, message, refundCents, refundRef: String(form.get("reference") ?? ""),
        });
      if (saved.ok) await assertAdminSession(tx, session);
      return saved;
    });
    if (result.ok) {
      revalidatePath(`${env.ADMIN_PATH}/workbench`);
      revalidatePath("/admin/workbench");
    }
    return result;
  });
}
