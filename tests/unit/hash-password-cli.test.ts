import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { verifyPassword } from "@/lib/admin-password";

it("管理员密码从标准输入读取，成功输出只有可登录的哈希", async () => {
  const args = ["--import", "tsx", "scripts/admin/hash-password.ts"];
  const password = "  test-password with spaces  ";
  const run = spawnSync(process.execPath, args, { input: password + "\n", encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(run.stderr).toBe("");
  expect(run.stdout).not.toContain(password);
  expect(await verifyPassword(password, run.stdout.trim())).toBe(true);
  const argv = spawnSync(process.execPath, [...args, password], { input: "", encoding: "utf8" });
  expect(argv.status).toBe(1);
  expect(argv.stdout + argv.stderr).not.toContain(password);
});
