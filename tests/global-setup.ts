import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import type { TestProject } from "vitest/node";

/** 测试前置：对测试库执行迁移（幂等） */
export async function setup(project: TestProject): Promise<void> {
  const connectionString = project.config.env.DATABASE_URL;
  if (!connectionString) throw new Error("缺少测试库连接配置");
  const pool = new Pool({
    connectionString,
    max: 1,
  });
  try {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: "./drizzle" });
  } finally {
    await pool.end();
  }
}
