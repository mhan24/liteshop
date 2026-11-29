import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("切换中断后重试，重启仍运行旧脚本的备份服务，跳过已经替换的实例", () => {
  const dir = mkdtempSync(join(tmpdir(), "liteshop-switch-"));
  try {
    const live = join(dir, "live");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    writeFileSync(join(bin, "docker"), `#!/bin/sh
      case "$*" in
        tag*) ;;
        "compose exec -T db sh "*) echo archive;;
        "compose exec -T db pg_restore "*|"compose exec -T caddy "*) cat >/dev/null;;
        "compose ps -q backup") echo backup-id;;
        "compose ps -q offsite") cat offsite-id;;
        "compose up "*) [ "$FAIL_UP" = no ] || exit 2; echo replacement-id > offsite-id;;
        "compose restart "*) echo "$3" >> restarted;;
        *) exit 99;;
      esac`, { mode: 0o700 });
    const stage = (name: string, version: string) => {
      const path = join(dir, name);
      mkdirSync(join(path, "ops"), { recursive: true });
      for (const service of ["backup", "offsite"]) writeFileSync(join(path, "ops", service + ".sh"), version);
      writeFileSync(join(path, "docker-compose.yml"), version);
      writeFileSync(join(path, "Caddyfile"), version);
      return path;
    };
    stage("live", "old");
    writeFileSync(join(live, ".env"), "test-only");
    writeFileSync(join(live, "DEPLOYED_REVISION"), "previous");
    writeFileSync(join(live, "offsite-id"), "old-id\n");
    const envHash = createHash("sha256").update("test-only").digest("hex");
    const run = (name: string, fail: boolean) => spawnSync("sh", [
      "scripts/switch-release.sh", live, stage(name, "new"), "test-shop", "current", envHash,
    ], { env: { ...process.env, PATH: bin + ":" + process.env.PATH, FAIL_UP: fail ? "yes" : "no" } });
    expect(run("first", true).status).toBe(2);
    expect(readFileSync(join(live, "ops/backup.sh"), "utf8")).toBe("new");
    expect(run("retry", false).status).toBe(0);
    expect(run("again", false).status).toBe(0);
    expect(readFileSync(join(live, "restarted"), "utf8")).toBe("backup\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
