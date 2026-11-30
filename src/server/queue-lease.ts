import { isNull, lte, or, sql, type SQLWrapper } from "drizzle-orm";

// SMTP 和 Telegram 单次请求最多 15 秒，进程退出后最多一分钟即可重新领取。
// 截成毫秒，使数据库租约可以通过驱动返回的 Date 精确匹配。
export const nextLease = sql`date_trunc('milliseconds', statement_timestamp()) + interval '1 minute'`;

export function leaseAvailable(until: SQLWrapper) {
  return or(isNull(until), lte(until, sql`statement_timestamp()`));
}

// 首次按入队时间排。失败时把租约结束时间置为当前时间，排在当时积压的消息之后。
export function readySince(until: SQLWrapper, createdAt: SQLWrapper) {
  return sql`coalesce(${until}, ${createdAt})`;
}
