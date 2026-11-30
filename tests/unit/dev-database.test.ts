import { afterEach, expect, it, vi } from "vitest";
import { localDatabaseUrl } from "../../scripts/db/local-database.mjs";

afterEach(() => vi.unstubAllEnvs());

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
