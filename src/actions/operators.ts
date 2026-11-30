"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { admins } from "@/db/schema";
import { hashPassword } from "@/lib/admin-password";
import { isPositiveInt32 } from "@/lib/form-data";
import { auditAdminWrite, type AdminActionResult, withOwner } from "@/server/admin-form";

export async function createOperator(_prev: AdminActionResult | null, form: FormData): Promise<AdminActionResult> {
  return withOwner(form, async (owner) => {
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
      await auditAdminWrite(tx, owner, "operator.create", username);
      return true;
    });
    revalidatePath("/admin/settings");
    return { ok: added, message: added ? "运营账号已创建" : "用户名已被使用" };
  });
}

export async function revokeOperator(_prev: AdminActionResult | null, form: FormData): Promise<AdminActionResult> {
  return withOwner(form, async (owner) => {
    const id = Number(form.get("id"));
    if (!isPositiveInt32(id)) return { ok: false, message: "请选择运营账号" };
    const removed = await db.transaction(async (tx) => {
      const [row] = await tx.delete(admins).where(and(eq(admins.id, id), eq(admins.role, "operator")))
        .returning({ username: admins.username });
      if (!row) return false;
      await auditAdminWrite(tx, owner, "operator.revoke", row.username);
      return true;
    });
    revalidatePath("/admin/settings");
    return { ok: removed, message: removed ? "账号权限已撤销" : "运营账号不存在" };
  });
}
