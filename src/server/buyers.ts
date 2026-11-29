import { createHash, createHmac, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { and, desc, eq, gt, lt } from "drizzle-orm";
import { cookies } from "next/headers";
import { db } from "@/db";
import { buyerChallenges, buyers, buyerSessions, orderOwners } from "@/db/identity";
import { orders } from "@/db/schema";
import { env } from "@/lib/env";
import { verifyQueryPassword } from "@/lib/query-password";
import type { Tx } from "./db-tx";
import { getSmtpConfig } from "./settings";
import { sendMail } from "./mail";

export type Purpose = "register" | "reset";
export type Buyer = { id: number; email: string };
const COOKIE = "ls_buyer_session";
const sessionLifetime = 14 * 24 * 3600 * 1000;
const hashOptions = { memoryCost: 19456, timeCost: 2, parallelism: 1 };
let dummyPassword: Promise<string> | undefined;

function codeDigest(email: string, purpose: Purpose, code: string) {
  return createHmac("sha256", env.AUTH_SECRET)
    .update(JSON.stringify(["buyer-code", email, purpose, code]))
    .digest("hex");
}

export async function requestBuyerCode(email: string, purpose: Purpose) {
  const cfg = await getSmtpConfig();
  if (!cfg.enabled || !cfg.host || !cfg.from)
    return { ok: false, message: "商店尚未开启邮箱验证，您仍可使用游客结算。" };
  // 两类地址收到相同格式的回复。验证码仅授权对应邮箱和用途。
  const code = randomBytes(6).toString("hex").toUpperCase();
  const challenge = {
    email,
    purpose,
    codeHash: codeDigest(email, purpose, code),
    expiresAt: new Date(Date.now() + 15 * 60_000),
  };
  await db.delete(buyerChallenges).where(lt(buyerChallenges.expiresAt, new Date()));
  await db
    .insert(buyerChallenges)
    .values(challenge)
    .onConflictDoUpdate({
      target: [buyerChallenges.email, buyerChallenges.purpose],
      set: challenge,
    });
  const label = purpose === "register" ? "注册账户" : "重置密码";
  const sent = await sendMail(
    cfg,
    email,
    `商店${label}验证码`,
    `您的${label}验证码是 ${code}。15 分钟内有效。如非本人申请，请忽略此邮件。`
  );
  return sent.ok
    ? { ok: true, message: "验证码已发送，请在 15 分钟内填写。" }
    : { ok: false, message: "验证码邮件发送失败，请稍后重试。" };
}

export async function finishBuyerChallenge(email: string, purpose: Purpose, code: string, password: string) {
  if (password.length < 12 || password.length > 128 || !/^[A-F0-9]{12}$/.test(code)) return false;
  return db.transaction(async (tx) => {
    const [used] = await tx
      .delete(buyerChallenges)
      .where(
        and(
          eq(buyerChallenges.email, email),
          eq(buyerChallenges.purpose, purpose),
          eq(buyerChallenges.codeHash, codeDigest(email, purpose, code)),
          gt(buyerChallenges.expiresAt, new Date())
        )
      )
      .returning({ email: buyerChallenges.email });
    if (!used) return false;
    const passwordHash = await hash(password, hashOptions);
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
  const target =
    buyer?.passwordHash ?? (await (dummyPassword ??= hash(randomBytes(24).toString("hex"), hashOptions)));
  if (!(await verify(target, password)) || !buyer) return null;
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

export async function resolveBuyerSession(token: string): Promise<Buyer | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const [buyer] = await db
    .select({ id: buyers.id, email: buyers.email })
    .from(buyerSessions)
    .innerJoin(buyers, eq(buyers.id, buyerSessions.buyerId))
    .where(and(eq(buyerSessions.tokenHash, sessionDigest(token)), gt(buyerSessions.expiresAt, new Date())));
  return buyer ?? null;
}

export async function currentBuyer() {
  return resolveBuyerSession((await cookies()).get(COOKIE)?.value ?? "");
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
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.email, email.trim().toLowerCase()), eq(orders.orderNo, orderNo.trim())));
  const valid = await verifyQueryPassword(order?.queryPasswordHash ?? null, password);
  return valid ? order : null;
}

export async function claimGuestOrder(buyer: Buyer, orderNo: string, password: string) {
  const order = await guestOrder(buyer.email, orderNo, password);
  if (!order) return false;
  await db.insert(orderOwners).values({ orderId: order.id, buyerId: buyer.id }).onConflictDoNothing();
  const [owner] = await db.select().from(orderOwners).where(eq(orderOwners.orderId, order.id));
  return owner?.buyerId === buyer.id;
}

export async function ownedOrder(buyerId: number, orderNo: string) {
  const [row] = await db
    .select({ order: orders })
    .from(orderOwners)
    .innerJoin(orders, eq(orderOwners.orderId, orders.id))
    .where(and(eq(orderOwners.buyerId, buyerId), eq(orders.orderNo, orderNo)));
  return row?.order ?? null;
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
