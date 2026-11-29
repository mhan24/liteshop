"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { admins, auditLogs } from "@/db/schema";
import { hashPassword } from "@/lib/admin-password";
import { validCsrf, expiredAdminForm, requireOwnerSession } from "@/server/admin-auth";

type Result = { ok: boolean; message: string };

export async function createOperator(_prev: Result | null, form: FormData): Promise<Result> {
  const owner = await requireOwnerSession();
  if (!await validCsrf(owner, form.get("csrf"))) return expiredAdminForm;
  const username = String(form.get("username") ?? "").trim();
  const password = String(form.get("password") ?? "");
  if (!username || username.length > 64 || password.length < 12 || password.length > 128) {
    return { ok: false, message: "用户名限 64 字，密码须为 12–128 字符。" };
  }
  const passwordHash = await hashPassword(password);
  const added = await db.transaction(async (tx) => {
    const rows = await tx.insert(admins).values({ role: "operator", username, passwordHash })
      .onConflictDoNothing().returning({ id: admins.id });
    if (!rows.length) return false;
    await tx.insert(auditLogs).values({ actor: owner.username, action: "operator.create", detail: username });
    return true;
  });
  revalidatePath("/admin/settings");
  return { ok: added, message: added ? "运营账号已创建" : "用户名已被使用" };
}

export async function revokeOperator(_prev: Result | null, form: FormData): Promise<Result> {
  const owner = await requireOwnerSession();
  if (!await validCsrf(owner, form.get("csrf"))) return expiredAdminForm;
  const id = Number(form.get("id"));
  if (!Number.isSafeInteger(id) || id < 1) return { ok: false, message: "请选择运营账号" };
  const removed = await db.transaction(async (tx) => {
    const [row] = await tx.delete(admins).where(and(eq(admins.id, id), eq(admins.role, "operator")))
      .returning({ username: admins.username });
    if (!row) return false;
    await tx.insert(auditLogs).values({ actor: owner.username, action: "operator.revoke", detail: row.username });
    return true;
  });
  revalidatePath("/admin/settings");
  return { ok: removed, message: removed ? "账号权限已撤销" : "运营账号不存在" };
}
