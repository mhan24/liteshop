import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { and, desc, eq, gt, lt, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { db } from "@/db";
import { buyerChallenges, buyers, buyerSessions, orderOwners } from "@/db/identity";
import { orders } from "@/db/schema";
import { env } from "@/lib/env";
import { isPostgresText } from "@/lib/postgres-text";
import { verifyQueryPassword } from "@/lib/query-password";
import type { Tx } from "./db-tx";
import { getSmtpConfig } from "./settings";
import { sendMail, smtpReady } from "./mail";

export type Purpose = "register" | "reset";
export type Buyer = { id: number; email: string };
const COOKIE = "ls_buyer_session";
const sessionLifetime = 14 * 24 * 3600 * 1000;
const hashOptions = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
let dummyPassword: Promise<string> | undefined;

function dummyPasswordHash() {
  return dummyPassword ??= hash(randomBytes(24).toString("hex"), hashOptions);
}

function challengeCode(email: string, purpose: Purpose, nonce: string) {
  return createHmac("sha256", env.AUTH_SECRET)
    .update(JSON.stringify(["buyer-code", email, purpose, nonce]))
    .digest("hex").slice(0, 12).toUpperCase();
}

export async function requestBuyerCode(email: string, purpose: Purpose) {
  if (!smtpReady(await getSmtpConfig()))
    return { ok: false, message: "商店尚未开启邮箱验证，您仍可使用游客结算。" };
  const fields = { nonce: buyerChallenges.nonce, expiresAt: buyerChallenges.expiresAt };
  const challenge = await db.transaction(async (tx) => {
    // RETURNING 在锁定该邮箱的挑战后才判断有效期，新行与过期行一并签发。
    const [stored] = await tx.insert(buyerChallenges).values({ email, purpose, expiresAt: new Date(0) })
      .onConflictDoUpdate({ target: [buyerChallenges.email, buyerChallenges.purpose], set: { email } })
      .returning({ ...fields, active: gt(buyerChallenges.expiresAt, sql`clock_timestamp()`) });
    if (stored!.active) return stored!;
    const [renewed] = await tx.update(buyerChallenges)
      .set({ nonce: sql`gen_random_uuid()`, expiresAt: sql`clock_timestamp() + interval '15 minutes'` })
      .where(and(eq(buyerChallenges.email, email), eq(buyerChallenges.purpose, purpose))).returning(fields);
    return renewed!;
  });
  const code = challengeCode(email, purpose, challenge.nonce);
  const expires = challenge.expiresAt.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const label = purpose === "register" ? "注册账户" : "重置密码";
  const sent = await sendMail(
    await getSmtpConfig(),
    email,
    `商店${label}验证码`,
    `您的${label}验证码是 ${code}。请在北京时间 ${expires} 前填写。如非本人申请，请忽略此邮件。`
  );
  return sent.ok
    ? { ok: true, message: "验证码已发送，请在邮件注明的有效期内填写。" }
    : { ok: false, message: "验证码邮件发送失败，请稍后重试。" };
}

export async function finishBuyerChallenge(email: string, purpose: Purpose, code: string, password: string) {
  if (password.length < 12 || password.length > 128 || !/^[A-F0-9]{12}$/.test(code)) return false;
  const key = and(eq(buyerChallenges.email, email), eq(buyerChallenges.purpose, purpose));
  const active = gt(buyerChallenges.expiresAt, sql`clock_timestamp()`);
  const [challenge] = await db.select({ nonce: buyerChallenges.nonce }).from(buyerChallenges).where(and(key, active));
  if (!challenge || !timingSafeEqual(Buffer.from(code), Buffer.from(challengeCode(email, purpose, challenge.nonce)))) return false;

  const passwordHash = await hash(password, hashOptions);
  return db.transaction(async (tx) => {
    // DELETE 的 WHERE 可能先于行锁等待执行，RETURNING 才是实际核销时刻。
    const [used] = await tx.delete(buyerChallenges)
      .where(and(key, eq(buyerChallenges.nonce, challenge.nonce))).returning({ active });
    if (!used?.active) return false;
    if (purpose === "register") {
      const inserted = await tx
        .insert(buyers)
        .values({ email, passwordHash })
        .onConflictDoNothing()
        .returning({ id: buyers.id });
      if (inserted.length) await tx.delete(buyerChallenges).where(eq(buyerChallenges.email, email));
      return inserted.length === 1;
    }
    const [buyer] = await tx
      .update(buyers)
      .set({ passwordHash })
      .where(eq(buyers.email, email))
      .returning({ id: buyers.id });
    if (!buyer) return false;
    await tx.delete(buyerSessions).where(eq(buyerSessions.buyerId, buyer.id));
    return true;
  });
}

function sessionDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export async function authenticateBuyer(email: string, password: string) {
  if (password.length > 128) return null;
  const [buyer] = await db.select().from(buyers).where(eq(buyers.email, email));
  const target = buyer?.passwordHash ?? await dummyPasswordHash();
  try {
    if (!(await verify(target, password)) || !buyer) return null;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "InvalidArg")) throw error;
    // 损坏的哈希解析时即失败，仍按一次普通密码验证的开销结束登录。
    await verify(await dummyPasswordHash(), password);
    return null;
  }
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + sessionLifetime);
  return db.transaction(async (tx) => {
    // 与重置密码争用同一账户行，避免旧密码在撤销会话之后签发新会话。
    const [valid] = await tx
      .select({ id: buyers.id })
      .from(buyers)
      .where(and(eq(buyers.id, buyer.id), eq(buyers.passwordHash, target)))
      .for("update");
    if (!valid) return null;
    await tx
      .delete(buyerSessions)
      .where(and(eq(buyerSessions.buyerId, valid.id), lt(buyerSessions.expiresAt, new Date())));
    await tx.insert(buyerSessions).values({ buyerId: valid.id, tokenHash: sessionDigest(token), expiresAt });
    return { token, expiresAt };
  });
}

export async function setBuyerCookie(session: { token: string; expiresAt: Date }) {
  (await cookies()).set(COOKIE, session.token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: session.expiresAt,
  });
}

export async function resolveBuyerSession(token: string, tx?: Tx): Promise<Buyer | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const connection = tx ?? db;
  const query = connection
    .select({ id: buyers.id, email: buyers.email, expiresAt: buyerSessions.expiresAt })
    .from(buyerSessions)
    .innerJoin(buyers, eq(buyers.id, buyerSessions.buyerId))
    .where(eq(buyerSessions.tokenHash, sessionDigest(token)));
  const session = connection.$with("session").as(tx ? query.for("share", { of: buyerSessions }) : query);
  const [buyer] = await connection.with(session).select({ id: session.id, email: session.email })
    .from(session).where(gt(session.expiresAt, sql`clock_timestamp()`));
  return buyer ?? null;
}

export async function currentBuyer(tx?: Tx) {
  return resolveBuyerSession((await cookies()).get(COOKIE)?.value ?? "", tx);
}

export class BuyerSessionExpired extends Error {}

export async function assertBuyerSession(buyerId: number, tx?: Tx) {
  if ((await currentBuyer(tx))?.id !== buyerId)
    throw new BuyerSessionExpired("登录已失效，请重新登录后再操作。");
}

export async function endBuyerSession() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (token) await db.delete(buyerSessions).where(eq(buyerSessions.tokenHash, sessionDigest(token)));
  jar.delete(COOKIE);
}

export async function assignOrderOwner(tx: Tx, orderId: string, buyerId: number) {
  await tx.insert(orderOwners).values({ orderId, buyerId });
}

export async function guestOrder(email: string, orderNo: string, password: string) {
  if (!isPostgresText(email) || !isPostgresText(orderNo)) return null;
  const [order] = await db
    .select({
      id: orders.id, orderNo: orders.orderNo, queryPasswordHash: orders.queryPasswordHash,
    })
    .from(orders)
    .where(and(eq(orders.email, email.trim().toLowerCase()), eq(orders.orderNo, orderNo.trim())));
  const valid = await verifyQueryPassword(order?.queryPasswordHash ?? null, password);
  return valid && order ? { id: order.id, orderNo: order.orderNo } : null;
}

export async function claimGuestOrder(buyer: Buyer, orderNo: string, password: string) {
  const order = await guestOrder(buyer.email, orderNo, password);
  if (!order) return false;
  return db.transaction(async (tx) => {
    await tx.insert(orderOwners).values({ orderId: order.id, buyerId: buyer.id }).onConflictDoNothing();
    const [owner] = await tx.select().from(orderOwners).where(eq(orderOwners.orderId, order.id));
    if (owner?.buyerId !== buyer.id) return false;
    await assertBuyerSession(buyer.id, tx);
    return true;
  });
}

export async function ownedOrder(buyerId: number, orderNo: string) {
  if (!isPostgresText(orderNo)) return null;
  const [row] = await db
    .select({ id: orders.id, orderNo: orders.orderNo })
    .from(orderOwners)
    .innerJoin(orders, eq(orderOwners.orderId, orders.id))
    .where(and(eq(orderOwners.buyerId, buyerId), eq(orders.orderNo, orderNo)));
  return row ?? null;
}

export async function buyerOrders(buyerId: number, offset = 0) {
  return db
    .select({ orderNo: orders.orderNo, status: orders.status, totalCents: orders.totalCents })
    .from(orderOwners)
    .innerJoin(orders, eq(orders.id, orderOwners.orderId))
    .where(eq(orderOwners.buyerId, buyerId))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(21)
    .offset(offset);
}
