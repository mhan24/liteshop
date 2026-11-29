import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Pool } from "pg";
import { expect, it } from "vitest";

it("新基线在空库可重复启动，对旧结构则拒绝迁移", async () => {
  const name = "liteshop_baseline_" + randomBytes(5).toString("hex");
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = "/postgres";
  const admin = new Pool({ connectionString: url.href });
  await admin.query(`CREATE DATABASE ${name}`);
  url.pathname = "/" + name;
  const test = new Pool({ connectionString: url.href });
  const migrate = () => promisify(execFile)(process.execPath, ["scripts/db/migrate.mjs"], {
    env: { ...process.env, DATABASE_URL: url.href },
  });
  const seed = (password: string) => promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/db/seed.ts"], {
    env: { ...process.env, NODE_ENV: "development", DATABASE_URL: url.href, ADMIN_PASSWORD: password },
  });
  try {
    await test.query("CREATE TABLE orders (id serial)");
    await expect(migrate()).rejects.toThrow("独立空库");
    await test.query("DROP TABLE orders");
    await migrate();
    await migrate();
    expect((await test.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations")).rows[0].n).toBe(2);
    await expect(test.query("SELECT count(*) FROM admin_sessions, skus, order_owners, support_cases")).resolves.toBeDefined();
    await expect(seed("")).rejects.toThrow("ADMIN_PASSWORD");
    await Promise.all([seed("dev-only-password"), seed("dev-only-password")]);
    const seeded = await test.query("SELECT (SELECT count(*)::int FROM admins) AS admins, (SELECT count(*)::int FROM skus) AS skus, (SELECT count(*)::int FROM cards) AS cards");
    expect(seeded.rows[0]).toEqual({ admins: 1, skus: 3, cards: 15 });
  } finally {
    await test.end();
    await admin.query(`DROP DATABASE ${name}`);
    await admin.end();
  }
});
