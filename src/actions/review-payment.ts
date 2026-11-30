"use server";

import { and, eq, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { isPositiveInt32 } from "@/lib/form-data";
import { payments } from "@/db/schema";
import { auditAdminWrite, type AdminActionResult, withAdmin } from "@/server/admin-form";

export async function reviewLatePayment(_prev: AdminActionResult | null, form: FormData) {
  return withAdmin(form, async (session) => {
    const id = Number(form.get("paymentId"));
    const resolution = String(form.get("resolution") ?? "").trim();
    if (!isPositiveInt32(id)) return { ok: false, message: "支付记录编号无效。" };
    if (!resolution || resolution.length > 400) {
      return { ok: false, message: "请填写核款结果（最多 400 字）" };
    }
    const reviewed = await db.transaction(async (tx) => {
      const [payment] = await tx.update(payments).set({ reviewedAt: new Date() }).where(and(
        eq(payments.id, id), eq(payments.anomaly, "late"), isNull(payments.reviewedAt),
      )).returning({ id: payments.id });
      if (!payment) return false;
      await auditAdminWrite(tx, session, "payment.review", `#${id} ${resolution}`);
      return true;
    });
    revalidatePath("/admin", "layout");
    return { ok: reviewed, message: reviewed ? "已登记核款结果" : "该笔到账已核对" };
  });
}
