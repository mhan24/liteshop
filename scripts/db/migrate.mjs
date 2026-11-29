import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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
  const first = tables.journal && (await client.query(
    "SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 1"
  )).rows[0];
  const baseline = createHash("sha256").update(await readFile("drizzle/0000_liteshop_v3.sql")).digest("hex");
  if ((first && first.hash !== baseline) || (!first && tables.orders)) {
    throw new Error("数据库已有其他版本的订单结构。请为 LiteShop 3.0 指定独立空库。");
  }
  await migrate(drizzle(client), { migrationsFolder: "./drizzle" });
  console.info("[migrate] 完成");
} finally {
  client.release(true);
  await pool.end();
}
