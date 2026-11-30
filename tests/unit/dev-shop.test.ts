import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

function launch(holdMigration = false) {
  const dir = mkdtempSync(join(tmpdir(), "liteshop-dev-shop-"));
  const write = (name: string, content: string) => {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const service = (name: string, delay = 0) => `
    import { writeFileSync } from "node:fs";
    process.once("SIGTERM", () => setTimeout(() => {
      writeFileSync("${name}.stopped", "ok");
      process.exit(0);
    }, ${delay}));
    writeFileSync("${name}.pid", String(process.pid));
    setTimeout(() => process.exit(2), 5000);
  `;
  write("node_modules/tsx/package.json", JSON.stringify({ type: "module", exports: "./index.js" }));
  write("node_modules/tsx/index.js", "");
  write("scripts/db/migrate.mjs", holdMigration ? service("migration") : "");
  write("scripts/db/seed.ts", 'import { writeFileSync } from "node:fs"; writeFileSync("seeded", "ok");');
  write("node_modules/next/dist/bin/next", service("web"));
  write("scripts/worker.ts", service("worker", 200));
  const supervisor = spawn(process.execPath, [resolve("scripts/dev-shop.mjs")], {
    cwd: dir, env: { ...process.env, NODE_ENV: "development", DATABASE_URL: "postgres://localhost/test" },
    stdio: "ignore",
  });
  const exit = once(supervisor, "exit");
  onTestFinished(() => {
    supervisor.kill("SIGKILL");
    for (const name of ["migration", "web", "worker"]) {
      const file = join(dir, name + ".pid");
      if (existsSync(file) && !existsSync(join(dir, name + ".stopped"))) {
        try { process.kill(Number(readFileSync(file, "utf8")), "SIGKILL"); } catch { /* 已退出 */ }
      }
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const ready = (name: string) => vi.waitFor(() => expect(existsSync(join(dir, name + ".pid"))).toBe(true), { timeout: 4000 });
  return { supervisor, dir, ready, exit };
}

it("中断初始化时等待迁移子进程退出，跳过播种和启动", async () => {
  const { supervisor, dir, ready, exit } = launch(true);
  await ready("migration");
  supervisor.kill("SIGTERM");
  await exit;
  expect(existsSync(join(dir, "migration.stopped"))).toBe(true);
  expect(existsSync(join(dir, "seeded"))).toBe(false);
});

it("Web 退出后让在途 Worker 完成停机", async () => {
  const { supervisor, dir, ready, exit } = launch();
  await Promise.all([ready("web"), ready("worker")]);
  supervisor.kill("SIGTERM");
  await vi.waitFor(() => expect(existsSync(join(dir, "web.stopped"))).toBe(true));
  supervisor.kill("SIGTERM");
  expect((await exit)[0]).toBe(0);
  expect(existsSync(join(dir, "worker.stopped"))).toBe(true);
});

it("Worker 被意外终止时中止 Web 并返回失败", async () => {
  const { dir, ready, exit } = launch();
  await Promise.all([ready("web"), ready("worker")]);
  process.kill(Number(readFileSync(join(dir, "worker.pid"), "utf8")), "SIGKILL");
  expect((await exit)[0]).toBeGreaterThan(0);
  expect(existsSync(join(dir, "web.stopped"))).toBe(true);
});
