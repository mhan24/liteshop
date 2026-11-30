import { setup } from "../global-setup";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { Pool } from "pg";
import { expect, it } from "vitest";

function readOnlyEnv() {
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("options", "-c default_transaction_read_only=on");
  return { ...process.env, DATABASE_URL: url.href };
}

it("预检与启动均识别商城连接的只读状态", async () => {
  for (const args of [["--check"], []]) {
    await expect(promisify(execFile)(process.execPath, ["scripts/db/migrate.mjs", ...args], { env: readOnlyEnv() }))
      .rejects.toThrow("只读");
  }
});

it("连接只读的实例时健康检查返回 503", async () => {
  const probe = `(async () => {
    const { GET } = require("./src/app/api/health/route.ts");
    const res = await GET();
    console.log(res.status, await res.text());
    await require("./src/db").pool.end();
  })()`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "-e", probe], { env: readOnlyEnv() });
  expect(stdout.trim()).toBe('503 {"ok":false}');
});

it("新基线在空库可重复启动，对旧结构则拒绝迁移", async () => {
  const name = "liteshop_baseline_" + randomBytes(5).toString("hex");
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = "/postgres";
  const admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE ${name}`);
  url.pathname = "/" + name;
  const test = new Pool({ connectionString: url.href });
  const migrate = (cwd?: string, ...args: string[]) => promisify(execFile)(process.execPath, [resolve("scripts/db/migrate.mjs"), ...args], {
    cwd, env: { ...process.env, DATABASE_URL: url.href },
  });
  const seed = (password: string, username = "first-owner") => promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/db/seed.ts"], {
    env: { ...process.env, NODE_ENV: "development", DATABASE_URL: url.href, ADMIN_USER: username, ADMIN_PASSWORD: password },
  });
  try {
    const migrations = readMigrationFiles({ migrationsFolder: "./drizzle" });
    for (const args of [["--chek"], ["--check", "extra"]]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("用法");
    }
    expect((await test.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS journal, to_regclass('public.orders') AS orders")).rows[0])
      .toEqual({ journal: null, orders: null });
    await test.query("CREATE SCHEMA tenant");
    await test.query(`ALTER DATABASE ${name} SET search_path TO tenant, public`);
    for (const args of [["--check"], []]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("search_path");
    }
    expect((await test.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS journal")).rows[0].journal).toBeNull();
    await test.query(`ALTER DATABASE ${name} RESET search_path`);
    await test.query("CREATE TABLE orders (id serial)");
    await expect(migrate()).rejects.toThrow("独立空库");
    await test.query("ALTER TABLE orders RENAME TO unrelated_table");
    await expect(migrate(undefined, "--check")).rejects.toThrow("独立空库");
    await expect(migrate()).rejects.toThrow("独立空库");
    await test.query("DROP TABLE unrelated_table");
    await test.query("CREATE VIEW public.orders AS SELECT 1 AS id");
    for (const args of [["--check"], []]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("独立空库");
    }
    expect((await test.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS journal")).rows[0].journal).toBeNull();
    expect((await test.query("SELECT id FROM public.orders")).rows).toEqual([{ id: 1 }]);
    await test.query("DROP VIEW public.orders");
    await test.query("CREATE TYPE public.orders AS ENUM ('archived')");
    for (const args of [["--check"], []]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("独立空库");
    }
    expect((await test.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS journal")).rows[0].journal).toBeNull();
    await test.query("DROP TYPE public.orders");
    await test.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO PUBLIC");
    await migrate(undefined, "--check");
    await test.query("CREATE FUNCTION public.existing_routine() RETURNS integer LANGUAGE sql AS 'SELECT 1'");
    for (const args of [["--check"], []]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("独立空库");
    }
    expect((await test.query("SELECT public.existing_routine() AS result")).rows[0]).toEqual({ result: 1 });
    await test.query("DROP FUNCTION public.existing_routine()");
    await test.query("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM PUBLIC");
    expect((await test.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS journal")).rows[0].journal).toBeNull();
    const fixture = await mkdtemp(join(tmpdir(), "liteshop-journal-"));
    try {
      await cp("drizzle", join(fixture, "drizzle"), { recursive: true });
      const file = join(fixture, "drizzle/meta/_journal.json");
      const journal = JSON.parse(await readFile(file, "utf8"));
      await writeFile(file, JSON.stringify({ ...journal, entries: [] }));
      for (const args of [["--check"], []]) {
        await expect(migrate(fixture, ...args)).rejects.toThrow("迁移清单为空");
      }
      expect((await test.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS journal")).rows[0].journal).toBeNull();
      await writeFile(file, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }));
      await migrate(fixture);
      await migrate(undefined, "--check");
      await migrate();
      await migrate();
      expect((await test.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n).toBe(migrations.length);
      await expect(test.query("SELECT count(*) FROM admin_sessions, skus, order_owners, support_cases")).resolves.toBeDefined();
      // 在已迁移的库上追加同时间戳的迁移，Drizzle 会直接跳过且返回成功。
      journal.entries.push({ ...journal.entries.at(-1), idx: migrations.length, tag: "clock_collision" });
      await writeFile(file, JSON.stringify(journal));
      await writeFile(join(fixture, "drizzle/clock_collision.sql"), "CREATE TABLE clock_collision (id integer);");
      await expect(migrate(fixture)).rejects.toThrow("时间戳无效或未递增");
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
    await test.query("ALTER TABLE drizzle.__drizzle_migrations RENAME TO saved_journal");
    await test.query("CREATE VIEW drizzle.__drizzle_migrations AS SELECT * FROM drizzle.saved_journal");
    for (const args of [["--check"], []]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("迁移记录必须来自数据表");
    }
    await test.query("DROP VIEW drizzle.__drizzle_migrations");
    await test.query("ALTER TABLE drizzle.saved_journal RENAME TO __drizzle_migrations");
    await test.query("ALTER TABLE public.order_owners RENAME TO temporarily_missing");
    for (const args of [["--check"], []]) {
      await expect(migrate(undefined, ...args)).rejects.toThrow("public.order_owners");
    }
    await test.query("ALTER TABLE public.temporarily_missing RENAME TO order_owners");
    // 用实际迁移出的所有表核对预检清单，将来添加表也要纳入检查。
    const tables = await test.query("SELECT 'public.' || tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY name");
    await test.query("ALTER SCHEMA public RENAME TO restored_tables");
    await test.query("CREATE SCHEMA public");
    await expect(migrate(undefined, "--check")).rejects.toThrow(tables.rows.map(row => row.name).join("、"));
    await test.query("ALTER SCHEMA public RENAME TO empty_fixture");
    await test.query("ALTER SCHEMA restored_tables RENAME TO public");
    await expect(seed("")).rejects.toThrow("ADMIN_PASSWORD");
    await test.query("ALTER TABLE admins ADD CONSTRAINT reject_test_owner CHECK (username <> 'fixture-owner')");
    const refused = await seed("dev-only-password", "fixture-owner").then(() => "", (error: { stderr: string }) => error.stderr);
    expect(refused).toContain("23514");
    expect(refused).not.toMatch(/scrypt:16384:8:1:|fixture-owner/);
    await test.query("ALTER TABLE admins DROP CONSTRAINT reject_test_owner");
    await Promise.all([seed("dev-only-password"), seed("another-password", "another-owner")]);
    const seeded = await test.query("SELECT (SELECT count(*)::int FROM admins) AS admins, (SELECT count(*)::int FROM skus) AS skus, (SELECT count(*)::int FROM cards) AS cards");
    expect(seeded.rows[0]).toEqual({ admins: 1, skus: 3, cards: 15 });
    await test.query("UPDATE admins SET username = 'renamed-owner' WHERE role = 'owner'");
    await seed("", "old-configured-name");
    expect((await test.query("SELECT username FROM admins")).rows).toEqual([{ username: "renamed-owner" }]);

    await test.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ('future', 9999999999999)");
    await expect(migrate(undefined, "--check")).rejects.toThrow(`第 ${migrations.length + 1} 条迁移与当前版本不符`);
    await expect(migrate()).rejects.toThrow(`第 ${migrations.length + 1} 条迁移与当前版本不符`);
    await test.query("DELETE FROM drizzle.__drizzle_migrations WHERE hash = 'future'");
    await test.query("UPDATE drizzle.__drizzle_migrations SET created_at = created_at - 1 WHERE id = 2");
    await expect(migrate()).rejects.toThrow("第 2 条迁移与当前版本不符");
    await test.query("UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 1, hash = 'drifted' WHERE id = 2");
    await expect(migrate()).rejects.toThrow("第 2 条迁移与当前版本不符");
    await expect(setup({ config: { env: { DATABASE_URL: url.href } } })).rejects.toThrow("第 2 条迁移与当前版本不符");
  } finally {
    await test.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
