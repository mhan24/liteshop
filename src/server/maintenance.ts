import { lt } from "drizzle-orm";
import { db, pool } from "@/db";
import { adminSessions, buyerChallenges, buyerSessions, notifications, notifyLogs, telegramCooldowns } from "@/db/schema";
import { sweepExpired } from "./orders";
import { flushDeliveryEmails } from "./mail";
import { flushNotifications } from "./notify";
import { invalidateConfig } from "./settings";

async function purgeExpiredRecords() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - 30 * 86400_000);
  await db.delete(notifyLogs).where(lt(notifyLogs.createdAt, cutoff));
  await db.delete(notifications).where(lt(notifications.createdAt, cutoff));
  await db.delete(telegramCooldowns).where(lt(telegramCooldowns.retryAt, now));
  await db.delete(buyerChallenges).where(lt(buyerChallenges.expiresAt, now));
  await db.delete(adminSessions).where(lt(adminSessions.expiresAt, now));
  await db.delete(buyerSessions).where(lt(buyerSessions.expiresAt, now));
}

/** Both the worker and an operator-triggered run claim the same session lock.
 * PostgreSQL releases it on disconnect, including a killed worker. */
export async function runMaintenance() {
  const client = await pool.connect();
  const lock = new AbortController();
  client.on("error", (error) => lock.abort(error));
  try {
    const { rows } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended('liteshop:maintenance', 0)) AS acquired"
    );
    if (!rows[0]?.acquired) return { ok: true, skipped: true };
    invalidateConfig();
    // The sweep can enqueue notices. Run both queues even if it failed,
    // and finish every in-flight task before releasing the session lock.
    const [sweep] = await Promise.allSettled([sweepExpired(undefined, lock.signal)]);
    lock.signal.throwIfAborted();
    const [mail, notified, cleanup] = await Promise.allSettled([
      flushDeliveryEmails(undefined, lock.signal), flushNotifications(undefined, lock.signal), purgeExpiredRecords(),
    ]);
    lock.signal.throwIfAborted();
    if (sweep.status === "rejected") throw sweep.reason;
    if (mail.status === "rejected") throw mail.reason;
    if (notified.status === "rejected") throw notified.reason;
    if (cleanup.status === "rejected") throw cleanup.reason;
    return {
      ok: true, closedOrders: sweep.value.closedOrders, emailSent: mail.value.sent,
      emailFailed: mail.value.failed, notifySent: notified.value.sent, notifyFailed: notified.value.failed,
    };
  } finally {
    client.release(true);
  }
}
