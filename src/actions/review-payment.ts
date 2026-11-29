"use server";

import { and, eq, isNull } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { auditLogs, payments } from "@/db/schema";
import { validCsrf, expiredAdminForm, requireAdminSession } from "@/server/admin-auth";

export async function reviewLatePayment(_prev: { ok: boolean; message: string } | null, form: FormData) {
  const session = await requireAdminSession();
  if (!await validCsrf(session, form.get("csrf"))) return expiredAdminForm;
  const id = Number(form.get("paymentId"));
  const resolution = String(form.get("resolution") ?? "").trim();
  if (!Number.isSafeInteger(id) || id < 1 || !resolution || resolution.length > 400) {
    return { ok: false, message: "请填写核款结果（最多 400 字）" };
  }
  const reviewed = await db.transaction(async (tx) => {
    const [payment] = await tx.update(payments).set({ reviewedAt: new Date() }).where(and(
      eq(payments.id, id), eq(payments.anomaly, "late"), isNull(payments.reviewedAt),
    )).returning({ id: payments.id });
    if (!payment) return false;
    await tx.insert(auditLogs).values({ actor: session.username, action: "payment.review", detail: `#${id} ${resolution}` });
    return true;
  });
  revalidatePath("/admin", "layout");
  return { ok: reviewed, message: reviewed ? "已登记核款结果" : "该笔到账已核对" };
}
