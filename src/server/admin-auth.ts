import { createHash, createHmac, randomBytes } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Tx } from "./db-tx";
import { db } from "@/db";
import { admins, adminSessions, auditLogs } from "@/db/schema";
import { hashPassword, verifyPassword } from "@/lib/admin-password";
import { env } from "@/lib/env";
import { rateLimit, resetRateLimit, clientIpFromHeaders } from "@/lib/rate-limit";

const COOKIE_NAME = "ls_admin";
const SESSION_TTL_SECONDS = 8 * 3600;

/* ===== 管理员账号 ===== */

export async function ensureAdminBootstrapped(): Promise<void> {
  if (!env.ADMIN_PASSWORD_HASH) return;
  const rows = await db.select({ id: admins.id }).from(admins).limit(1);
  if (rows.length > 0) return;
  await db
    .insert(admins)
    .values({ username: env.ADMIN_USER, role: "owner", passwordHash: env.ADMIN_PASSWORD_HASH })
    .onConflictDoNothing();
}

export interface AdminSession {
  id: number;
  role: "owner" | "operator";
  username: string;
  csrf: string;
}

/** 校验用户名密码；成功返回会话信息，失败返回 null（含限速） */
export async function loginAdmin(username: string, password: string): Promise<AdminSession | null> {
  const ip = clientIpFromHeaders(await headers());
  if (!rateLimit(`login-ip:${ip}`, 60, 15 * 60_000).ok) return null;
  const key = `login:${ip}:${createHash("sha256").update(username).digest("hex")}`;
  const limited = rateLimit(key, 5, 15 * 60_000);
  if (!limited.ok) return null;

  await ensureAdminBootstrapped();
  const rows = await db.select().from(admins).where(eq(admins.username, username)).limit(1);
  const admin = rows[0];
  if (!admin) {
    // 抹平「用户不存在」与「密码错误」的时间差
    await verifyPassword(password, `scrypt:16384:8:1:${"00".repeat(16)}:${"00".repeat(64)}`);
    return null;
  }
  if (!(await verifyPassword(password, admin.passwordHash))) return null;
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);
  const session = await db.transaction(async (tx) => {
    // 改密或撤销账号与签发争用同一行，验证过的旧密码不能在改密提交后签发会话。
    const [current] = await tx.select({ id: admins.id, role: admins.role, username: admins.username })
      .from(admins).where(and(eq(admins.id, admin.id), eq(admins.passwordHash, admin.passwordHash),
        eq(admins.username, username))).for("share");
    if (!current) return null;
    await tx.insert(adminSessions).values({ adminId: current.id, tokenHash: tokenDigest(token), expiresAt });
    await tx.insert(auditLogs).values({ actor: username, action: "admin.login", detail: username, ip });
    return { ...current, csrf: csrfFor(token) };
  });
  if (!session) return null;
  resetRateLimit(key);
  (await cookies()).set(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: expiresAt,
  });
  return session;
}

function tokenDigest(token: string): string {
  return createHmac("sha256", env.AUTH_SECRET).update(`admin-session:${token}`).digest("hex");
}

function csrfFor(token: string): string {
  return createHmac("sha256", env.AUTH_SECRET).update(`admin-csrf:${token}`).digest("hex");
}

export async function endAdminSession(): Promise<void> {
  const store = await cookies();
  const token = store.get(COOKIE_NAME)?.value;
  if (token) await db.delete(adminSessions).where(eq(adminSessions.tokenHash, tokenDigest(token)));
  store.delete(COOKIE_NAME);
}

/** 每次请求按当前数据库中的权限与有效期验证会话。 */
export async function getAdminSession(tx?: Tx): Promise<AdminSession | null> {
  const token = (await cookies()).get(COOKIE_NAME)?.value;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const connection = tx ?? db;
  const query = connection.select({ id: admins.id, username: admins.username, role: admins.role, expiresAt: adminSessions.expiresAt })
    .from(adminSessions).innerJoin(admins, eq(admins.id, adminSessions.adminId))
    .where(eq(adminSessions.tokenHash, tokenDigest(token)));
  // 有锁的 CTE 先取得会话行；在外层按实际取得锁后的数据库时间判断到期。
  const session = connection.$with("session").as(tx ? query.for("share", { of: adminSessions }) : query);
  const [admin] = await connection.with(session).select({ id: session.id, username: session.username, role: session.role })
    .from(session).where(gt(session.expiresAt, sql`clock_timestamp()`));
  return admin ? { ...admin, csrf: csrfFor(token) } : null;
}

export class AdminSessionExpired extends Error {}

/** 与退出、改密及撤销账号争用同一会话行，直到本次写入提交。 */
export async function assertAdminSession(tx: Tx, expected: AdminSession) {
  const current = await getAdminSession(tx);
  if (!current || current.csrf !== expected.csrf || current.role !== expected.role || current.id !== expected.id)
    throw new AdminSessionExpired("后台会话已失效，请重新登录后再操作。");
}

/** RSC 布局与页面各自验证；同一次服务端渲染共用查询。 */
export const requireAdminPageSession = cache(async () => {
  const session = await getAdminSession();
  if (!session) redirect(`${env.ADMIN_PATH}/login`);
  return session;
});

export async function changeAdminCredentials(session: AdminSession, password: string, newUsername: string, newPassword: string): Promise<boolean> {
  const ip = clientIpFromHeaders(await headers());
  return db.transaction(async (tx) => {
    const [admin] = await tx.select().from(admins)
      .where(and(eq(admins.id, session.id), eq(admins.role, "owner"))).for("update");
    if (!admin || !await verifyPassword(password, admin.passwordHash)) return false;
    await tx.update(admins).set({
      username: newUsername || admin.username,
      passwordHash: newPassword ? await hashPassword(newPassword) : admin.passwordHash,
      updatedAt: new Date(),
    }).where(eq(admins.id, admin.id));
    // 等待其他账号正在提交的登录，让改密前签发的所有会话同时失效。
    await tx.execute(sql`LOCK TABLE admin_sessions IN SHARE ROW EXCLUSIVE MODE`);
    await assertAdminSession(tx, session);
    await tx.delete(adminSessions);
    await tx.insert(auditLogs).values({
      actor: admin.username, action: "admin.credentials", detail: newUsername || admin.username, ip,
    });
    return true;
  });
}

/* ===== 审计 ===== */

export async function audit(action: string, detail: string, actor: string, tx?: Tx): Promise<void> {
  const ip = clientIpFromHeaders(await headers());
  await (tx ?? db).insert(auditLogs).values({ actor, action, detail: detail.slice(0, 500), ip });
}
