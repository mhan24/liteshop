import { readMigrationFiles } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

const args = process.argv.slice(2);
const checkOnly = args.length === 1 && args[0] === "--check";
if (args.length && !checkOnly) {
  console.error("用法：node scripts/db/migrate.mjs [--check]");
  process.exit(2);
}
if (!process.env.DATABASE_URL) throw new Error("缺少 DATABASE_URL");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
const client = await pool.connect();
try {
  const { rows: [mode] } = await client.query("SHOW transaction_read_only");
  if (mode.transaction_read_only === "on") throw new Error("商城数据库连接为只读，请核对主库地址和连接选项。");
  if (checkOnly) await client.query("SET default_transaction_read_only = on");
  await client.query("SELECT pg_advisory_lock(hashtextextended('liteshop:migrate', 0))");
  const { rows: [tables] } = await client.query(
    `SELECT current_schema() AS schema,
            (SELECT relkind FROM pg_class WHERE oid = to_regclass('drizzle.__drizzle_migrations')) AS journal_kind,
            EXISTS (SELECT FROM pg_catalog.pg_depend
                    WHERE refclassid = 'pg_catalog.pg_namespace'::regclass AND refobjid = to_regnamespace('public')
                      AND classid <> 'pg_catalog.pg_default_acl'::regclass) AS populated`
  );
  if (tables.schema !== "public") throw new Error("迁移与应用需要 public 作为默认 schema。请核对数据库连接的 search_path。");
  if (tables.journal_kind && !["r", "p"].includes(tables.journal_kind))
    throw new Error("迁移记录必须来自数据表 drizzle.__drizzle_migrations，请核对数据库恢复状态。");
  const applied = tables.journal_kind ? (await client.query(
    "SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id"
  )).rows : [];
  if (!applied.length && tables.populated) {
    throw new Error("public 中已有数据库对象，却没有已应用的迁移记录。请为 LiteShop 3.0 指定独立空库。");
  }
  const config = { migrationsFolder: "./drizzle" };
  const expected = readMigrationFiles(config);
  if (!expected.length) throw new Error("镜像的迁移清单为空，请检查 drizzle 目录。");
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
  if (applied.length) {
    // 预检先检查库里已经应用的迁移。仅有 0000 的库仍可正常升级。
    const tables = [
      "admins", "app_config", "audit_logs", "buyer_challenges", "buyer_sessions", "buyers",
      "card_batches", "cards", "categories", "deliveries", "notifications", "notify_logs",
      "order_items", "order_owners", "orders", "payments", "products", "skus", "support_cases", "support_events",
    ];
    if (applied.length >= 2) tables.push("admin_sessions"); // 0001
    if (applied.length >= 5) tables.push("telegram_cooldowns"); // 0004
    const { rows: missing } = await client.query(
      `SELECT name FROM unnest($1::text[]) AS expected(name)
       WHERE NOT EXISTS (SELECT FROM pg_class WHERE oid = to_regclass(name) AND relkind IN ('r', 'p'))
       ORDER BY name`,
      [tables.map(name => "public." + name)],
    );
    if (missing.length) throw new Error(`迁移记录对应的业务表缺失，请核对数据库恢复状态：${missing.map(row => row.name).join("、")}`);
  }
  if (checkOnly) {
    console.info("[migrate] 迁移历史兼容");
  } else {
    await migrate(drizzle(client), config);
    console.info("[migrate] 完成");
  }
} finally {
  client.release(true);
  await pool.end();
}
