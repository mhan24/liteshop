import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "@/lib/env";
import { errorCategory } from "@/lib/error-category";
import * as schema from "./schema";

/**
 * PostgreSQL 连接（单例 Pool）。
 *
 * - 单实例部署，Pool 上限收敛，避免打满数据库连接
 * - 支付确认/卡密分配等关键路径全部走 db.transaction（读已提交 + 显式行锁）
 */

const globalForDb = globalThis as unknown as { __liteshopPool?: Pool };

export const pool =
  globalForDb.__liteshopPool ??
  new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  }).on("error", (error) => {
    // pg 已移除断开的空闲连接。原始异常还附有连接对象，仅记录分类。
    console.error("[db] 空闲连接断开", errorCategory(error));
  });

if (process.env.NODE_ENV !== "production") globalForDb.__liteshopPool = pool;

export const db = drizzle(pool, { schema });
export { schema };
