import { lt } from "drizzle-orm";
import { db, pool } from "@/db";
import { adminSessions, buyerChallenges, buyerSessions, notifications, notifyLogs } from "@/db/schema";
import { sweepExpired } from "./orders";
import { flushDeliveryEmails } from "./mail";
import { flushNotifications } from "./notify";
import { invalidateConfig } from "./settings";

/** Both the worker and an operator-triggered run claim the same session lock.
 * PostgreSQL releases it on disconnect, including a killed worker. */
export async function runMaintenance() {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ acquired: boolean }>(
      "SELECT pg_try_advisory_lock(hashtextextended('liteshop:maintenance', 0)) AS acquired"
    );
    if (!rows[0]?.acquired) return { ok: true, skipped: true };
    invalidateConfig();
    const sweep = await sweepExpired();
    const mail = await flushDeliveryEmails(50);
    const notified = await flushNotifications(20);
    const now = new Date();
    const cutoff = new Date(now.getTime() - 30 * 86400_000);
    await db.delete(notifyLogs).where(lt(notifyLogs.createdAt, cutoff));
    await db.delete(notifications).where(lt(notifications.createdAt, cutoff));
    await db.delete(buyerChallenges).where(lt(buyerChallenges.expiresAt, now));
    await db.delete(adminSessions).where(lt(adminSessions.expiresAt, now));
    await db.delete(buyerSessions).where(lt(buyerSessions.expiresAt, now));
    return {
      ok: true, closedOrders: sweep.closedOrders, emailSent: mail.sent,
      emailFailed: mail.failed, notifySent: notified.sent, notifyFailed: notified.failed,
    };
  } finally {
    client.release(true);
  }
}
