import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

if (!process.env.DATABASE_URL) throw new Error("缺少 DATABASE_URL");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const client = await pool.connect();
try {
  await client.query("SELECT pg_advisory_lock(hashtextextended('liteshop:migrate', 0))");
  const { rows: [tables] } = await client.query(
    "SELECT to_regclass('drizzle.__drizzle_migrations') AS journal, to_regclass('public.orders') AS orders"
  );
  const applied = tables.journal ? (await client.query(
    "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id"
  )).rows : [];
  if (!applied.length && tables.orders) {
    throw new Error("数据库已有其他版本的订单结构。请为 LiteShop 3.0 指定独立空库。");
  }
  const config = { migrationsFolder: "./drizzle" };
  const expected = readMigrationFiles(config);
  // Drizzle 只运行时间戳晚于库中最后一条记录的迁移。
  for (const [index, entry] of expected.entries()) {
    if (!Number.isSafeInteger(entry.folderMillis) || (index > 0 && entry.folderMillis <= expected[index - 1].folderMillis)) {
      throw new Error(`本地第 ${index + 1} 条迁移的时间戳无效或未递增，请修正迁移清单。`);
    }
  }
  for (const [index, row] of applied.entries()) {
    const entry = expected[index];
    if (!entry || row.hash !== entry.hash || row.created_at !== String(entry.folderMillis)) {
      throw new Error(`数据库第 ${index + 1} 条迁移与当前版本不符。请使用与该数据库匹配的镜像。`);
    }
  }
  if (process.argv.includes("--check")) {
    console.info("[migrate] 迁移历史兼容");
  } else {
    await migrate(drizzle(client), config);
    console.info("[migrate] 完成");
  }
} finally {
  client.release(true);
  await pool.end();
}
