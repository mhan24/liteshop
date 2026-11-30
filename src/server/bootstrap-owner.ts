import { sql } from "drizzle-orm";
import { admins } from "@/db/schema";
import { parseAdminPasswordHash } from "@/lib/admin-password";
import type { Tx } from "./db-tx";

export async function bootstrapOwner(
  tx: Pick<Tx, "execute" | "select" | "insert">, username: string, getPasswordHash: () => string | Promise<string>,
) {
  // 开发播种与首次登录可能同时启动，空表时还没有可以锁住的店主行。
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('liteshop:bootstrap-owner', 0))`);
  const [existing] = await tx.select({ id: admins.id }).from(admins).limit(1);
  if (existing) return;
  if (!username.trim()) throw new Error("ADMIN_USER 不能为空");
  const passwordHash = await getPasswordHash();
  if (!parseAdminPasswordHash(passwordHash)) throw new Error("ADMIN_PASSWORD_HASH 格式无效，请运行 npm run hash-password 重新生成");
  await tx.insert(admins).values({ username: username.trim(), role: "owner", passwordHash });
}
