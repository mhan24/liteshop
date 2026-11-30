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
      "compose --profile * config --no-interpolate --no-env-resolution --format json")
        if [ -z "$COMPOSE_FILE" ] && [ -f override-drift ]; then echo override; else echo declared; fi;;
      "image load -i "*) case "$(cat "$4")" in valid|repacked) ;; *) exit 44;; esac;;
      "image inspect --format {{.Os}}/"*" liteshop:current") echo "$PLATFORM current image-id";;
      "tag legacy-image liteshop:previous") echo legacy-image > previous-image;;
      "tag image-id liteshop:latest") echo image-id > latest-image;;
      "compose ps --all -q app") if [ -e app-image ]; then echo app-id; fi;;
      "compose ps -q app") if [ ! -e stopped ] && [ -e app-image ]; then echo app-id; fi;;
      "inspect -f {{.Image}} app-id") cat app-image;;
      "image inspect --format {{index "*" legacy-image") echo "previous legacy-image";;
      "image inspect --format {{index "*" image-id") echo "current image-id";;
      "image inspect --format {{index "*" liteshop:previous") test -f previous-image && echo "previous $(cat previous-image)";;
      "image inspect --format {{index "*" ghcr.io/mhan24/liteshop:previous") cat legacy-tag;;
      "image inspect --format {{.Id}} liteshop:latest") cat latest-image;;
      "compose --project-directory "*"--entrypoint node app -e "*)
        while [ "$1" != "-e" ]; do shift; done
        exec node "$@";;
      "compose --project-directory "*"--entrypoint node app --input-type=module - --check")
        cat >/dev/null; [ "$INCOMPATIBLE" != yes ] || exit 45;;
      "compose exec -T db sh "*) echo archive;;
      "compose exec -T db pg_restore "*|"compose exec -T caddy "*) cat >/dev/null;;
      "compose exec -T backup sh -c "*) echo "$TEST_KEEP";;
      "compose ps -q backup") echo backup-id;;
      "compose ps -q offsite") cat offsite-id;;
      "compose up "*) [ "$COMPOSE_FILE" = "$PWD/docker-compose.yml" ] || exit 98
        echo switch >> switches; [ "$FAIL_UP" = no ] || exit 2
        echo replacement-id > offsite-id; echo image-id > worker-image; cp latest-image app-image;;
      "compose config --services") printf 'app\nworker\nbackup\n';;
      "compose ps --status running -q app") echo app-id;;
      "compose ps --status running -q worker") if [ -f worker-id ]; then cat worker-id; else echo worker-id; fi;;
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
    writeFileSync(join(path, "image.tar.gz"), name === "corrupt" ? "truncated" : name === "repacked" ? "repacked" : "valid");
    return path;
  };
  stage("live", "old");
  writeFileSync(join(live, ".env"), "test-only");
  writeFileSync(join(live, "DEPLOYED_REVISION"), "previous");
  writeFileSync(join(live, "app-image"), "legacy-image");
  writeFileSync(join(live, "offsite-id"), "old-id\n");
  const envHash = createHash("sha256").update("test-only").digest("hex");
  const run = (name: string, mode: "switch" | "confirm" | "incompatible" | "fail-up" = "switch", keep = "2") => spawnSync("sh", [
    "scripts/switch-release.sh", live, stage(name, "new"),
    createHash("sha256").update(name === "repacked" ? "repacked" : "valid").digest("hex"), "current", envHash, "https://shop.example.test", mode === "confirm" ? mode : "switch",
  ], { env: {
    ...process.env, PATH: bin + ":" + process.env.PATH, TEST_KEEP: keep,
    PLATFORM: name === "mismatch" ? "linux/amd64" : "linux/arm64",
    SITE_URL: name === "wrong-origin" ? "https://shop.example.test:444" : "https://SHOP.example.test/",
    FAIL_UP: mode === "fail-up" ? "yes" : "no", INCOMPATIBLE: mode === "incompatible" ? "yes" : "no",
  } });
  return { dir, live, run };
}

it("切换入口在加锁前拒绝未知、空或多余的操作参数", () => {
  const { live } = releaseFixture();
  for (const args of [["confrim"], [""], ["confirm", "extra"]]) {
    const result = spawnSync("sh", ["scripts/switch-release.sh", live, "unused", "digest", "revision", "fingerprint", "https://shop.example.test", ...args]);
    expect(result.status).toBe(2);
    expect(existsSync(join(live, ".deploy.lock"))).toBe(false);
  }
});

it("服务器应用的站点地址与发布地址不一致时在备份和切换前停止", () => {
  const { live, run } = releaseFixture();
  const result = run("wrong-origin");
  expect(result.status).toBe(1);
  expect(result.stderr.toString()).toContain("应用 SITE_URL");
  expect(existsSync(join(live, "backups"))).toBe(false);
});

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
  expect(readFileSync(join(live, "restarted"), "utf8")).toBe("backup\nbackup\n");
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

it("公网验收期间用同一镜像重建的 Worker 必须重新应用发布配置", () => {
  const { live, run } = releaseFixture();
  expect(run("first").status).toBe(0);
  writeFileSync(join(live, "worker-id"), "another-worker-id");
  expect(run("first", "confirm").status).toBe(1);
  expect(readFileSync(join(live, "DEPLOYED_REVISION"), "utf8")).toBe("previous");
  expect(run("repair").status).toBe(0);
  expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\nswitch\n");
  expect(run("repair", "confirm").status).toBe(0);
});

it("服务器的生效覆盖编排与发布编排不符时保留现有服务及恢复点", () => {
  const { live, run } = releaseFixture();
  writeFileSync(join(live, "override-drift"), "自定义服务");
  expect(run("first").status).toBe(1);
  expect(existsSync(join(live, "switches"))).toBe(false);
  expect(existsSync(join(live, "backups"))).toBe(false);
  rmSync(join(live, "override-drift"));
  expect(run("retry").status).toBe(0);
  writeFileSync(join(live, "override-drift"), "新增覆盖");
  expect(run("retry", "confirm").status).toBe(1);
  expect(readFileSync(join(live, "DEPLOYED_REVISION"), "utf8")).toBe("previous");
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

it("本地镜像传输不完整或平台不符时保留线上运行中的版本", () => {
  const { live, run } = releaseFixture();
  expect(run("corrupt").status).toBe(1);
  expect(run("mismatch").status).toBe(1);
  expect(existsSync(join(live, "backups"))).toBe(false);
  expect(existsSync(join(live, "latest-image"))).toBe(false);
  expect(existsSync(join(live, "switches"))).toBe(false);
});

it("首次导入本地镜像从已停止的旧容器留存回退镜像，重试时保留它", () => {
  const { live, run } = releaseFixture();
  writeFileSync(join(live, "stopped"), "yes");
  expect(run("first").status).toBe(0);
  expect(readFileSync(join(live, "previous-image"), "utf8").trim()).toBe("legacy-image");
  writeFileSync(join(live, "worker-image"), "unrelated");
  expect(run("retry").status).toBe(0);
  expect(readFileSync(join(live, "previous-image"), "utf8").trim()).toBe("legacy-image");
  expect(run("retry", "confirm").status).toBe(0);
});

it("同一镜像重新导出的包字节变化时继续验收，避免重复切换和备份", () => {
  const { live, run } = releaseFixture();
  expect(run("first").status).toBe(0);
  expect(run("repacked").status).toBe(0);
  expect(run("repacked", "confirm").status).toBe(0);
  expect(readFileSync(join(live, "switches"), "utf8")).toBe("switch\n");
  expect(readdirSync(join(live, "backups"))).toHaveLength(3);
});

it("旧容器已被删除时从本地缓存识别原发布镜像，并拒绝标签指向其他提交", () => {
  const { live, run } = releaseFixture();
  rmSync(join(live, "app-image"));
  writeFileSync(join(live, "legacy-tag"), "another legacy-image");
  expect(run("wrong-legacy").status).toBe(1);
  expect(existsSync(join(live, "switches"))).toBe(false);
  writeFileSync(join(live, "legacy-tag"), "previous legacy-image");
  expect(run("correct-legacy").status).toBe(0);
  expect(readFileSync(join(live, "previous-image"), "utf8").trim()).toBe("legacy-image");
});
