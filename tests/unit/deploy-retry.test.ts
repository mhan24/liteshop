import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
        "compose up "*) echo switch >> switches; [ "$FAIL_UP" = no ] || exit 2
          echo replacement-id > offsite-id; echo image-id > worker-image;;
        "image inspect --format {{.Id}} test-shop:current") echo image-id;;
        "compose config --services") printf 'app\nworker\nbackup\n';;
        "compose ps --status running -q app") echo app-id;;
        "compose ps --status running -q worker") echo worker-id;;
        "compose ps --status running -q backup") echo backup-id;;
        "inspect --format "*app-id) echo "image-id healthy";;
        "inspect --format "*worker-id) echo "$(cat worker-image) running";;
        "inspect --format "*backup-id) echo "postgres-id running";;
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
    expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\n");
    expect(readdirSync(join(live, "backups")).filter((name) => name.endsWith(".dump"))).toHaveLength(2);
    expect(readFileSync(join(live, ".deploy-attempt"), "utf8").split("\n")[0]).toBe(join(dir, "again"));
    // 验收时旧 Worker 意外恢复，应重新切换到指定镜像。
    writeFileSync(join(live, "worker-image"), "wrong-image");
    expect(run("drift", false).status).toBe(0);
    expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\nswitch\n");
    rmSync(join(live, "ops/backup.sh"));
    expect(run("missing-backup", false).status).toBe(0);
    expect(readFileSync(join(live, "ops/backup.sh"), "utf8")).toBe("new");
    expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\nswitch\nswitch\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
