import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/db";
import { cards, notifications, skus, telegramCooldowns } from "@/db/schema";
import { formatMoney } from "@/lib/money";
import { diagnosticText } from "@/lib/postgres-text";
import { readBoundedBody } from "@/lib/bounded-body";
import { revealSecret } from "@/lib/secret-box";
import type { Tx } from "./db-tx";
import { leaseAvailable, nextLease, readySince } from "./queue-lease";
import { readConfig, type AppConfig } from "./settings";

/**
 * 运营通知：需要人工关注的事件写入 notifications 发件箱（与业务同一事务），
 * cron 每分钟投递到 Telegram，失败重试至 5 次。未配置 Telegram 时只积压在库里，
 * 配好后会补发最近 24 小时内的积压（更早的直接放弃，避免一次性刷屏陈旧消息）。
 */

type Kind = (typeof notifications.$inferInsert)["kind"];
type Db = Tx | typeof db;

const MAX_ATTEMPTS = 5;
const STALE_MS = 24 * 3600_000;

async function enqueue(executor: Db, kind: Kind, ...messages: string[]): Promise<void> {
  if (messages.length) await executor.insert(notifications).values(messages.map(text => ({ kind, text: diagnosticText(text, 3500) })));
}

export function notifyReconciling(executor: Db, orderNo: string, totalCents: number, reason: string) {
  return enqueue(
    executor,
    "order_reconciling",
    `⚠️ 订单待核实\n订单号：${orderNo}（${formatMoney(totalCents)}）\n原因：${reason}\n请在网关后台核对后，前往后台「订单」页确认到账或关闭。`
  );
}

export function notifyLatePayment(executor: Db, orderNo: string, providerRef: string, amount: string) {
  return enqueue(
    executor,
    "payment_late",
    `⚠️ 订单延迟到账\n订单号：${orderNo}（已关闭或已由其他交易完成）\n新到账交易：${providerRef}（${amount} USD）\n请人工核对后安排退款或补发。`
  );
}

export function notifyPaidUndelivered(executor: Db, orderNo: string, reason: string) {
  return enqueue(
    executor,
    "paid_undelivered",
    `🚨 已付款待交付\n订单号：${orderNo}\n${reason}`
  );
}

/**
 * 低库存：只在可售数「跌破阈值」或「售罄」的那一次通知（对比本次锁卡前后的数量），
 * 不会每卖一单都提醒。须在锁卡的同一事务内、锁卡之后调用。
 *
 * lowStockThreshold 由调用方在**事务开始前**读好传入：事务里再去读配置会额外借一个连接，
 * 并发下单占满连接池时会互相等待直至超时（连接池死锁）。
 */
export async function notifyLowStockCrossings(
  tx: Tx,
  reserved: Array<{ skuId: number; quantity: number }>,
  lowStockThreshold: number
): Promise<void> {
  if (reserved.length === 0) return;
  const quantities = new Map<number, number>();
  for (const line of reserved) quantities.set(line.skuId, (quantities.get(line.skuId) ?? 0) + line.quantity);
  // 达到阈值即无需提醒；关闭低库存提醒时仍需知道是否售罄。
  const available = tx.select({ id: cards.id }).from(cards)
    .where(and(eq(cards.skuId, skus.id), eq(cards.status, "available")))
    .limit(Math.max(1, lowStockThreshold)).as("available");
  const rows = await tx
    .select({ id: skus.id, name: skus.code,
      n: sql<number>`CASE WHEN ${skus.fulfillmentType} = 'manual' THEN ${skus.manualStock} ELSE ${tx.$count(available)} END`,
    })
    .from(skus)
    .where(inArray(skus.id, [...quantities.keys()]));
  const messages: string[] = [];
  for (const r of rows) {
    const after = Number(r.n);
    const before = after + (quantities.get(r.id) ?? 0);
    const soldOut = after === 0 && before > 0;
    const crossed = after < lowStockThreshold && before >= lowStockThreshold;
    if (soldOut || crossed) {
      messages.push(
        soldOut
          ? `📦 商品已售罄：${r.name}\n可售库存为 0，请在后台补货。`
          : `📦 库存偏低：${r.name}\n当前可售仅剩 ${after} 件（预警阈值 ${lowStockThreshold}）。`
      );
    }
  }
  await enqueue(tx, "stock_low", ...messages);
}

/* ===== 投递 ===== */

export interface TelegramResult {
  ok: boolean;
  error?: string;
  rateLimited?: boolean;
  targetUnavailable?: boolean;
  serviceUnavailable?: boolean;
}

function rateLimited(retryAt: Date): TelegramResult {
  const seconds = Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1000));
  return { ok: false, rateLimited: true, error: `Telegram 限流，请在 ${seconds} 秒后重试` };
}

async function sendTelegram(token: string, chatId: string, text: string, signal?: AbortSignal): Promise<TelegramResult> {
  // 正式令牌的数字前缀是 bot ID。轮换该令牌时同一聊天仍受原限流约束。
  const bot = /^\d+(?=:)/.exec(token)?.[0] ?? token;
  const target = createHash("sha256").update(JSON.stringify([bot, chatId.toLowerCase()])).digest("hex");
  const [cooldown] = await db.select().from(telegramCooldowns)
    .where(and(eq(telegramCooldowns.target, target), gt(telegramCooldowns.retryAt, sql`now()`)));
  if (cooldown) return rateLimited(cooldown.retryAt);
  signal?.throwIfAborted();
  let res: Response;
  let json: { ok?: boolean; error_code?: number; description?: string; parameters?: { retry_after?: number; migrate_to_chat_id?: number } } | null;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    json = await readBoundedBody(res.body).then(JSON.parse).catch(() => null);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error ? err.cause : undefined;
    const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
    // 连接未建立时，这一批可原样重试。发送后的超时或断线仍按单条计次。
    const serviceUnavailable = typeof code === "string" &&
      ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code);
    return { ok: false, error: msg.replaceAll(token, "***"), serviceUnavailable };
  }
  if (res.status === 429 || json?.error_code === 429) {
    const header = res.headers.get("Retry-After");
    const seconds = Number(json?.parameters?.retry_after ?? header);
    const now = Date.now();
    const retryAt = new Date(Number.isSafeInteger(seconds) && seconds > 0 ? now + seconds * 1000 : Date.parse(header ?? ""));
    if (!(retryAt.getTime() > now)) retryAt.setTime(now + 60_000);
    const [saved] = await db.insert(telegramCooldowns).values({ target, retryAt })
      .onConflictDoUpdate({ target: telegramCooldowns.target,
        set: { retryAt: sql`greatest(${telegramCooldowns.retryAt}, excluded.retry_at)` } })
      .returning({ retryAt: telegramCooldowns.retryAt });
    return rateLimited(saved!.retryAt);
  }
  if (res.ok && json?.ok === true) return { ok: true };
  const detail = typeof json?.description === "string" ? diagnosticText(json.description.replaceAll(token, "***"), 500) : "";
  const error = res.ok && json === null ? "Telegram 回执无效" : `HTTP ${res.status} ${detail}`.trim();
  const code = res.ok ? json?.error_code : res.status;
  if (typeof code === "number" && code >= 500 && code < 600) return { ok: false, error, serviceUnavailable: true };
  const migratedTo = json?.parameters?.migrate_to_chat_id;
  if (code === 400 && Number.isSafeInteger(migratedTo))
    return { ok: false, error: `Telegram 群组已迁移，请将 Chat ID 更新为 ${migratedTo}`, targetUnavailable: true };
  if (code === 401 || code === 403 || (code === 400 && /^Bad Request: (?:private )?chat not found$/i.test(detail)))
    return { ok: false, error, targetUnavailable: true };
  return { ok: false, error };
}

function telegramTarget(c: AppConfig): { token: string; chatId: string } | null {
  const token = revealSecret(c.telegramBotTokenEnc);
  return c.telegramEnabled && token && c.telegramChatId ? { token, chatId: c.telegramChatId } : null;
}

/** cron 调用：投递待发通知 */
export async function flushNotifications(limit = 20, signal?: AbortSignal): Promise<{ sent: number; failed: number; skipped: boolean }> {
  if (!telegramTarget(await readConfig())) return { sent: 0, failed: 0, skipped: true };
  const ready = and(isNull(notifications.sentAt), lt(notifications.attempts, MAX_ATTEMPTS), leaseAvailable(notifications.leaseUntil));

  // 超过 24 小时未发出的积压直接放弃（标记 attempts 上限，保留记录供排查）
  await db
    .update(notifications)
    .set({ attempts: MAX_ATTEMPTS, lastError: "积压超过 24 小时，已放弃投递" })
    .where(
      and(ready, lt(notifications.createdAt, new Date(Date.now() - STALE_MS)))
    );

  const pending = await db
    .select({ id: notifications.id, leaseUntil: notifications.leaseUntil })
    .from(notifications)
    .where(ready)
    .orderBy(readySince(notifications.leaseUntil, notifications.createdAt), asc(notifications.id))
    .limit(limit);
  let sent = 0;
  let failed = 0;
  const deadline = performance.now() + 15_000;
  for (const n of pending) {
    if (performance.now() >= deadline) break;
    signal?.throwIfAborted();
    const id = eq(notifications.id, n.id);
    const [claim] = await db.update(notifications).set({ leaseUntil: nextLease }).where(and(id, ready))
      .returning({ until: notifications.leaseUntil, text: notifications.text });
    if (!claim) continue;
    const owned = and(id, eq(notifications.leaseUntil, claim.until!));
    const target = telegramTarget(await readConfig());
    const r = target ? await sendTelegram(target.token, target.chatId, claim.text, signal) : null;
    if (!r || r.rateLimited) {
      await db.update(notifications).set({ leaseUntil: n.leaseUntil }).where(owned);
      return { sent, failed, skipped: true };
    }
    if (r.targetUnavailable) {
      // 同一机器人向同一聊天投递，修复设置后整批都可以重试。
      await db.update(notifications).set({ leaseUntil: n.leaseUntil, lastError: r.error }).where(owned);
      failed += 1;
      break;
    }
    if (r.ok) {
      await db.update(notifications).set({ sentAt: new Date(), lastError: null, leaseUntil: null })
        .where(and(id, isNull(notifications.sentAt)));
      sent += 1;
    } else {
      await db
        .update(notifications)
        .set({ attempts: r.serviceUnavailable ? undefined : sql`${notifications.attempts} + 1`, lastError: diagnosticText(r.error ?? "unknown", 500),
          leaseUntil: sql`statement_timestamp()` })
        .where(owned);
      failed += 1;
      if (r.serviceUnavailable) break;
    }
  }
  return { sent, failed, skipped: false };
}

/** 后台「发送测试消息」：直接发送（不入发件箱），返回 Telegram 的结果 */
export async function sendTestNotification(): Promise<TelegramResult> {
  const config = await readConfig();
  const target = telegramTarget(config);
  if (!target) return { ok: false, error: "请先启用并填写 Bot Token 与 Chat ID" };
  const siteName = config.siteName || "liteshop";
  return sendTelegram(target.token, target.chatId, `✅ ${siteName} 运营通知测试\n收到这条消息说明 Telegram 通知配置正常。`);
}
