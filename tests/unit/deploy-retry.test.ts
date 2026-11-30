import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

function releaseFixture() {
  const dir = mkdtempSync(join(tmpdir(), "liteshop-switch-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const live = join(dir, "live");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(join(bin, "docker"), `#!/bin/sh
    case "$*" in
      tag*) ;;
      "compose --project-directory "*"--entrypoint node app --input-type=module - --check")
        cat >/dev/null; [ "$INCOMPATIBLE" != yes ] || exit 45;;
      "compose exec -T db sh "*) echo archive;;
      "compose exec -T db pg_restore "*|"compose exec -T caddy "*) cat >/dev/null;;
      "compose exec -T backup sh -c "*) echo "$TEST_KEEP";;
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
    writeFileSync(join(path, "check-migrations.mjs"), "process.exit(0)");
    return path;
  };
  stage("live", "old");
  writeFileSync(join(live, ".env"), "test-only");
  writeFileSync(join(live, "DEPLOYED_REVISION"), "previous");
  writeFileSync(join(live, "offsite-id"), "old-id\n");
  const envHash = createHash("sha256").update("test-only").digest("hex");
  const run = (name: string, mode: "switch" | "confirm" | "incompatible" | "fail-up" = "switch", keep = "2") => spawnSync("sh", [
    "scripts/switch-release.sh", live, stage(name, "new"), "test-shop", "current", envHash, mode === "confirm" ? mode : "switch",
  ], { env: {
    ...process.env, PATH: bin + ":" + process.env.PATH, TEST_KEEP: keep,
    FAIL_UP: mode === "fail-up" ? "yes" : "no", INCOMPATIBLE: mode === "incompatible" ? "yes" : "no",
  } });
  return { dir, live, run };
}

it("数据库比目标镜像新时，在替换服务前拒绝发布", () => {
  const { live, run } = releaseFixture();
  expect(run("rollback", "incompatible").status).toBe(45);
  expect(readFileSync(join(live, "Caddyfile"), "utf8")).toBe("old");
  expect(readFileSync(join(live, "DEPLOYED_REVISION"), "utf8")).toBe("previous");
  expect(existsSync(join(live, "switches"))).toBe(false);
});

it("切换中断后重试，重启仍运行旧脚本的备份服务，跳过已经替换的实例", () => {
  const { dir, live, run } = releaseFixture();
  expect(run("first", "fail-up").status).toBe(2);
  expect(readFileSync(join(live, "ops/backup.sh"), "utf8")).toBe("new");
  expect(run("retry").status).toBe(0);
  expect(run("again").status).toBe(0);
  expect(readFileSync(join(live, "restarted"), "utf8")).toBe("backup\n");
  expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\n");
  expect(readdirSync(join(live, "backups")).filter((name) => name.endsWith(".dump"))).toHaveLength(2);
  expect(readFileSync(join(live, ".deploy-attempt"), "utf8").split("\n")[0]).toBe(join(dir, "again"));
  // 验收时旧 Worker 意外恢复，应重新切换到指定镜像。
  writeFileSync(join(live, "worker-image"), "wrong-image");
  expect(run("again", "confirm").status).toBe(1);
  expect(readFileSync(join(live, "DEPLOYED_REVISION"), "utf8")).toBe("previous");
  expect(run("drift").status).toBe(0);
  expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\nswitch\n");
  rmSync(join(live, "ops/backup.sh"));
  expect(run("missing-backup").status).toBe(0);
  expect(readFileSync(join(live, "ops/backup.sh"), "utf8")).toBe("new");
  expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\nswitch\nswitch\n");
});

it("公网验收期间更改异地目标，应用新配置后才登记成功", () => {
  const { live, run } = releaseFixture();
  expect(run("first").status).toBe(0);
  writeFileSync(join(live, ".env.offsite"), "RCLONE_CONFIG_OFFSITE_REMOTE=new-location");
  expect(run("first", "confirm").status).toBe(1);
  expect(readFileSync(join(live, "DEPLOYED_REVISION"), "utf8")).toBe("previous");
  expect(run("new-location").status).toBe(0);
  expect(readFileSync(join(live, "switches"), "utf8").trim().split("\n")).toHaveLength(2);
  expect(run("new-location", "confirm").status).toBe(0);
  expect(readFileSync(join(live, "DEPLOYED_REVISION"), "utf8").trim()).toBe("current");
});

it("公网验收成功后，按份数轮转完整的发布前备份和配套配置", () => {
  const { live, run } = releaseFixture();
  const backups = join(live, "backups");
  mkdirSync(backups);
  const files = (suffix: string) => [
    `pre-deploy-${suffix}.dump`, `docker-compose.yml.pre-${suffix}`, `Caddyfile.pre-${suffix}`,
  ];
  const oldest = files("20200101-120000.AAAAAA");
  const previous = files("20200102-120000.BBBBBB");
  const other = ["liteshop-20191231.dump", "manual.dump", "pre-deploy-20200103-120000.CCCCCC.dump"];
  for (const name of [...oldest, ...previous, ...other]) writeFileSync(join(backups, name), "saved");
  expect(run("current").status).toBe(0);
  expect(run("stale", "confirm").status).toBe(1);
  expect(run("current", "confirm", "0").status).toBe(1);
  for (const name of oldest) expect(existsSync(join(backups, name))).toBe(true);
  expect(run("retry").status).toBe(0);
  expect(run("retry", "confirm").status).toBe(0);
  for (const name of oldest) expect(existsSync(join(backups, name))).toBe(false);
  const [current] = readdirSync(backups).filter(name => ![...previous, ...other].includes(name) && name.endsWith(".dump"));
  expect(current).toMatch(/^pre-deploy-\d{8}-\d{6}_\d{9}\.[a-zA-Z0-9]{6}\.dump$/);
  const newest = files(current!.slice("pre-deploy-".length, -".dump".length));
  expect(readdirSync(backups).sort()).toEqual([...previous, ...newest, ...other].sort());
  expect(readFileSync(join(backups, newest[1]!), "utf8")).toBe("old");
  expect(readFileSync(join(backups, newest[2]!), "utf8")).toBe("old");
});

it("切换中断后多次重试，只保留一份时仍可恢复首次切换前的配置和数据库", () => {
  const { live, run } = releaseFixture();
  const backups = join(live, "backups");
  expect(run("first", "fail-up").status).toBe(2);
  const original = readdirSync(backups).sort();
  expect(original).toHaveLength(3);
  expect(run("second", "fail-up").status).toBe(2);
  expect(run("third").status).toBe(0);
  expect(readdirSync(backups)).toHaveLength(9);
  expect(run("third", "confirm", "1").status).toBe(0);
  expect(readdirSync(backups).sort()).toEqual(original);
});

it("发布前配置复制失败时，清除本次临时文件并保留已有恢复点", () => {
  const { live, run } = releaseFixture();
  const backups = join(live, "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "previous.dump"), "old");
  rmSync(join(live, "Caddyfile"));
  expect(run("current").status).not.toBe(0);
  expect(readdirSync(backups)).toEqual(["previous.dump"]);
  expect(existsSync(join(live, "switches"))).toBe(false);
});
