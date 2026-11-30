import { afterEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { localDatabaseUrl } from "../../scripts/db/local-database.mjs";

afterEach(() => vi.unstubAllEnvs());

it.each([
  { script: "scripts/dev-shop.mjs", loader: [] },
  { script: "scripts/db/seed.ts", loader: ["--import", "tsx"] },
])("$script 在初始化前拒绝未支持的参数", ({ script, loader }) => {
  const result = spawnSync(process.execPath, [...loader, script, "--dry-run"], {
    env: { ...process.env, DATABASE_URL: "" }, encoding: "utf8",
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("用法");
});

it.each([
  ["production", "postgres://localhost/dev"],
  ["development", "postgres://database.invalid/dev"],
  ["development", "postgres://localhost/dev?host=database.invalid"],
  ["development", "postgres://localhost:5432/"],
  ["development", "postgres://localhost"],
  ["development", "https://localhost/dev"],
  ["development", ""],
])("演示初始化拒绝无效目标（%s，%s）", (mode, url) => {
  vi.stubEnv("NODE_ENV", mode);
  vi.stubEnv("DATABASE_URL", url);
  expect(localDatabaseUrl).toThrow("本机开发数据库");
});

it.each(["localhost", "127.0.0.1", "[::1]"])("允许本机开发库 %s", (host) => {
  const url = "postgresql://user:pw@" + host + ":5432/dev";
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("DATABASE_URL", url);
  expect(localDatabaseUrl()).toBe(url);
});
