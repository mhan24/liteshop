import { timingSafeEqual } from "node:crypto";
import { DrizzleQueryError } from "drizzle-orm";
import { headers } from "next/headers";
import { env } from "@/lib/env";
import { errorCategory } from "@/lib/error-category";
import { audit, getAdminSession, type AdminSession } from "./admin-auth";
import type { Tx } from "./db-tx";

export interface AdminActionResult {
  ok: boolean;
  message: string;
}

export class AdminInputError extends Error {}

/** 创建、撤销运营账号或保存配置时，与退出及改密争用当前会话行直到提交。 */
export async function auditOwnerWrite(tx: Tx, owner: AdminSession, action: string, detail: string) {
  const current = await getAdminSession(tx);
  if (current?.role !== "owner" || current.csrf !== owner.csrf)
    throw new AdminInputError("店主会话已失效，请重新登录后再操作。");
  await audit(action, detail, current.username, tx);
}

type Operation = (session: AdminSession) => Promise<AdminActionResult>;

export function adminFormError(error: unknown): AdminActionResult {
  if (error instanceof AdminInputError) return { ok: false, message: error.message };
  if (error instanceof DrizzleQueryError) {
    console.error("[admin] 数据库操作失败", errorCategory(error));
    return { ok: false, message: "数据库操作失败，请刷新后重试" };
  }
  throw error;
}

export function withOwner(form: FormData, operation: Operation) {
  return withAdmin(form, operation, true);
}

export async function withAdmin(form: FormData, operation: Operation, ownerOnly = false): Promise<AdminActionResult> {
  try {
    const session = await getAdminSession();
    if (!session) return { ok: false, message: "请先登录" };
    if (ownerOnly && session.role !== "owner") return { ok: false, message: "此操作仅限店主" };

    const origin = (await headers()).get("origin");
    const csrf = form.get("csrf");
    if ((origin && origin !== env.SITE_URL) || typeof csrf !== "string" ||
        !/^[a-f0-9]{64}$/.test(csrf) || !timingSafeEqual(Buffer.from(csrf), Buffer.from(session.csrf))) {
      return { ok: false, message: "会话已过期，请刷新页面后重试" };
    }
    return await operation(session);
  } catch (error) {
    return adminFormError(error);
  }
}
