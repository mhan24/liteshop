import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getTableName } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { createHash } from "node:crypto";
import * as schema from "../../src/db/schema";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "liteshop-backup-"));
  stub("psql", 'cat >/dev/null; echo "${SNAPSHOT_TIME:-20261128-120000_000000}" > snapshot-time; pg_dump -Fc -f archive && touch dump-complete');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function stub(name: string, body: string) {
  writeFileSync(join(dir, name), "#!/bin/sh\n" + body, { mode: 0o700 });
}

function run(script: string, args: string[], env: Record<string, string>) {
  return spawnSync("sh", [`ops/${script}.sh`, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BACKUP_DIR: dir, ...env },
    timeout: 5000,
  });
}

it.each(["backup", "offsite"])("%s 拒绝误拼或多余的参数且不会启动任务", (script) => {
  for (const tool of ["psql", "rclone", "sleep"]) stub(tool, 'touch "$BACKUP_DIR/invoked"; exit 17');
  for (const args of [["--onec"], ["--once", "extra"], [""]]) {
    const result = run(script, args, { RCLONE_CONFIG_OFFSITE_TYPE: "local" });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("[--once]");
    expect(readdirSync(dir)).not.toContain("invoked");
  }
});

it("备份使用与当前应用相同的完整迁移历史", () => {
  const history = readMigrationFiles({ migrationsFolder: "drizzle" }).map(row => row.hash + ":" + row.folderMillis).join(",");
  const digest = createHash("sha256").update(history).digest("hex");
  expect(readFileSync("ops/backup.sh", "utf8")).toContain("journal_sha=" + digest);
});

it("周日恢复失败，跨到周一重试仍需恢复演练", () => {
  stub("pg_dump", 'for file do :; done; echo archive > "$file"');
  stub("pg_restore", 'case "$1" in -d) echo drill >> "$BACKUP_DIR/drills"; exit 1;; esac');
  stub("createdb", "exit 0");
  stub("dropdb", "exit 0");
  stub("date", 'case "$1" in +%u) echo "$DAY";; *) exec /bin/date "$@";; esac');
  for (const DAY of ["7", "1"]) expect(run("backup", ["--once"], { DAY }).status).toBe(1);
  expect(readFileSync(join(dir, "drills"), "utf8")).toBe("drill\ndrill\n");
});

it("恢复失败保留旧备份、清理临时库并报告失败", () => {
  writeFileSync(join(dir, "liteshop-old.dump"), "previous");
  stub("pg_dump", 'for file do :; done; echo archive > "$file"');
  stub("pg_restore", "exit 1");
  stub("createdb", 'for db do :; done; echo "$db" > "$BACKUP_DIR/created"');
  stub("dropdb", 'for db do :; done; echo "$db" > "$BACKUP_DIR/dropped"');
  stub("psql", 'cat >/dev/null; echo 20261128-120000_000000 > snapshot-time; echo archive > archive; touch dump-complete; echo "3|4|2" > counts');
  const result = run("backup", ["--once"], { FORCE_DRILL: "1", BACKUP_KEEP: "1" });
  expect(result.status).toBe(1);
  expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).result).toBe("fail");
  expect(readFileSync(join(dir, "dropped"), "utf8")).toBe(readFileSync(join(dir, "created"), "utf8"));
  expect(readdirSync(dir).filter(name => name.includes(".dump"))).toEqual(["liteshop-old.dump"]);
});

it("日常备份的数据段损坏时保留旧备份", () => {
  writeFileSync(join(dir, "liteshop-old.dump"), "previous");
  stub("date", 'case "$1" in +%u) echo 1;; *) exec /bin/date "$@";; esac');
  stub("pg_dump", 'for file do :; done; echo truncated > "$file"');
  stub("pg_restore", '[ "$1" = -l ]'); // 目录仍可读取，解码数据失败。
  const result = run("backup", ["--once"], { FORCE_DRILL: "0", BACKUP_KEEP: "1" });
  expect(result.status).toBe(1);
  expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8"))).toMatchObject({ result: "fail", message: "备份文件损坏" });
  expect(readdirSync(dir).filter(name => name.endsWith(".dump"))).toEqual(["liteshop-old.dump"]);
});

it("空库归档虽可完整解码，缺少商城表时仍保留旧备份", () => {
  const original = "liteshop-20000101-000000.dump";
  writeFileSync(join(dir, original), "previous");
  stub("date", 'case "$1" in +%u) echo 1;; *) exec /bin/date "$@";; esac');
  stub("pg_dump", 'for file do :; done; echo empty > "$file"');
  stub("pg_restore", '[ "$1" = --file=/dev/null ]');
  expect(run("backup", ["--once"], { BACKUP_KEEP: "1" }).status).toBe(1);
  expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).message).toBe("备份缺少商城业务表");
  expect(readdirSync(dir).filter(name => name.endsWith(".dump"))).toEqual([original]);
});

it("日常归档逐表核对所有商城表，周恢复演练同时核对每张表的行数", () => {
  stub("date", 'case "$1" in +%u) echo 1;; *) exec /bin/date "$@";; esac');
  stub("psql", 'cat >/dev/null; printf "%s\\n" "$@" > "$BACKUP_DIR/psql-args"; echo 20261130-120000_000000 > snapshot-time; echo archive > archive; touch dump-complete');
  stub("pg_restore", 'printf "%s\\n" "$*" >> "$BACKUP_DIR/restore-args"');
  expect(run("backup", ["--once"], { FORCE_DRILL: "0" }).status).toBe(0);
  const counts = readFileSync(join(dir, "psql-args"), "utf8");
  const restore = readFileSync(join(dir, "restore-args"), "utf8").split("\n");
  const tables = Object.values(schema).map(getTableName).sort();
  const selected = restore.find(line => line.includes("-n public "))!;
  expect(Array.from(selected.matchAll(/-t (\w+)/g), match => match[1]).sort()).toEqual(tables);
  expect(Array.from(counts.matchAll(/count\(\*\) FROM public\.(\w+)/g), match => match[1]).sort()).toEqual(tables);
  expect(restore.some(line => line.includes("-n drizzle -t __drizzle_migrations "))).toBe(true);
});

it("周日按计划演练，单次运行可显式选择日常归档", () => {
  stub("date", 'case "$1" in +%u) echo 7;; *) exec /bin/date "$@";; esac');
  stub("pg_dump", 'for file do :; done; echo archive > "$file"; echo 1 > counts');
  stub("psql", 'case " $* " in *" -c "*) echo 1;; *) cat >/dev/null; echo 20261129-120000_000000 > snapshot-time; pg_dump -Fc -f archive && touch dump-complete;; esac');
  for (const tool of ["createdb", "dropdb", "pg_restore"]) stub(tool, "exit 0");
  stub("sleep", 'test "$1" = 86400 && exit 17; exit 18');
  function status() { return JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).message; }
  expect(run("backup", ["--once"], { FORCE_DRILL: "" }).status).toBe(0);
  expect(status()).toContain("恢复演练通过");
  expect(run("backup", [], { FORCE_DRILL: "0" }).status).toBe(17);
  expect(status()).toContain("恢复演练通过");
  expect(run("backup", ["--once"], { FORCE_DRILL: "0" }).status).toBe(0);
  expect(status()).not.toContain("恢复演练");
});

it("未配置异地备份时单次同步立即报告失败", () => {
  stub("sleep", "exit 23");
  const result = run("offsite", ["--once"], { RCLONE_CONFIG_OFFSITE_TYPE: "" });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("未配置异地备份");
});

it.each(["backup", "offsite"])("%s 在依赖恢复后重试，成功后恢复每日运行", (script) => {
  stub("date", 'case "$1" in +%u) echo 1;; *) exec /bin/date "$@";; esac');
  // 记录实际等待间隔，首次短重试时让模拟数据库和异地目标恢复。
  stub("sleep", `echo "$1" >> "$BACKUP_DIR/intervals"
    case "$1" in
      600) exit 0;;
      3600) [ ! -f "$BACKUP_DIR/available" ] && touch "$BACKUP_DIR/available";;
      86400) exit 17;;
      *) exit 18;;
    esac`);
  stub("pg_dump", 'for file do :; done; [ -f "$BACKUP_DIR/available" ] && echo archive > "$file"');
  stub("pg_restore", "exit 0");
  writeFileSync(join(dir, "liteshop-20261128-120000.ABC123.dump"), "valid");
  stub("rclone", `case "$1" in
    lsf) echo liteshop-20261128-120000.ABC123.dump;;
    copy) [ -f "$BACKUP_DIR/available" ];;
    hashsum) sha256sum liteshop-20261128-120000.ABC123.dump;;
    delete) exit 0;;
    *) exit 19;;
  esac`);
  const result = run(script, [], { BACKUP_KEEP: "1", RCLONE_CONFIG_OFFSITE_TYPE: "local" });
  expect(result.status).toBe(17);
  const intervals = readFileSync(join(dir, "intervals"), "utf8").trim().split("\n");
  expect(intervals).toEqual(script === "backup" ? ["3600", "86400"] : ["600", "3600", "86400"]);
  expect(result.stdout).toContain(script === "backup" ? "已备份" : "同步完成");
});

it.each(["upload", "empty", "corrupt", "missing", "ok"])("异地轮转前核对本地最新备份：%s", mode => {
  const newest = "liteshop-20261128-120000_123456.ABC123.dump";
  writeFileSync(join(dir, newest), "verified archive");
  stub("rclone", `echo "$*" >> "$BACKUP_DIR/calls"
    case "$1" in
      lsf)
        if [ "$2" = offsite: ]; then echo liteshop-unrelated.dump
        elif [ "$MODE" != empty ]; then echo "$LATEST"; echo liteshop-20261101-120000.dump
        fi;;
      copy) [ "$MODE" != upload ];;
      hashsum)
        [ "$2" = SHA256 ] && [ "$3" = "offsite:$LATEST" ] && [ "$4" = --download ] || exit 2
        case "$MODE" in
          missing) exit 3;;
          corrupt) echo "0000  $LATEST";;
          *) sha256sum "$LATEST";;
        esac;;
      delete) touch "$BACKUP_DIR/pruned";;
      *) exit 1;;
    esac`);
  const result = run("offsite", ["--once"], { MODE: mode, LATEST: newest, RCLONE_CONFIG_OFFSITE_TYPE: "local" });
  expect(result.status).toBe(mode === "ok" ? 0 : 1);
  expect(readdirSync(dir).includes("pruned")).toBe(mode === "ok");
  if (mode === "ok") {
    const calls = readFileSync(join(dir, "calls"), "utf8");
    const include = calls.match(/lsf \. --files-only --include (\S+)/)?.[1];
    expect(include).toBeDefined();
    expect(calls).toContain(`copy . offsite: --include ${include}`);
    expect(calls).toContain(`delete offsite: --filter - /${newest} --filter + ${include}`);
  }
});

it("每日轮转只计算脚本生成的文件，手工归档和最新备份均保留", () => {
  const manual = ["liteshop-000-before-repair.dump", "liteshop-manual.dump"];
  for (const name of manual) writeFileSync(join(dir, name), "manual");
  writeFileSync(join(dir, "liteshop-20200101-120000.123abc.dump"), "old");
  stub("date", 'case "$1" in +%u) echo 1;; *) exec /bin/date "$@";; esac');
  stub("pg_dump", 'for file do :; done; echo fresh > "$file"');
  stub("pg_restore", "exit 0");
  expect(run("backup", ["--once"], { BACKUP_KEEP: "1", FORCE_DRILL: "0" }).status).toBe(0);
  for (const name of manual) expect(readFileSync(join(dir, name), "utf8")).toBe("manual");
  const current = readdirSync(dir).filter(name => name.endsWith(".dump") && !manual.includes(name));
  expect(current).toHaveLength(1);
  expect(readFileSync(join(dir, current[0]!), "utf8")).toBe("fresh\n");
});

it("同一秒的并行备份分别发布，旧备份按份数清理", async () => {
  writeFileSync(join(dir, "liteshop-20200101-000000.dump"), "old");
  stub("date", 'case "$1" in +%u) echo 1;; +%Y%m%d-%H%M%S) echo 20261128-120000;; *) exec /bin/date "$@";; esac');
  stub("pg_dump", 'for file do :; done; echo "$SAMPLE" > "$file"');
  stub("pg_restore", 'case "$1" in --list|--file=/dev/null) exit 0;; *) exit 1;; esac');
  await Promise.all(["first", "second"].map(SAMPLE =>
    promisify(execFile)("sh", ["ops/backup.sh", "--once"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, BACKUP_DIR: dir, BACKUP_KEEP: "2", FORCE_DRILL: "0", SAMPLE },
    })
  ));
  const backups = readdirSync(dir).filter(name => name.endsWith(".dump"));
  expect(backups.map(name => readFileSync(join(dir, name), "utf8").trim()).sort()).toEqual(["first", "second"]);
  expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).result).toBe("ok");
});

it("同一秒有两次不同快照时，保留事务较晚的一份", () => {
  writeFileSync(join(dir, "liteshop-20261128-120000.zzzzzz.dump"), "旧文件名");
  stub("date", 'case "$1" in +%u) echo 1;; +%Y%m%d-%H%M%S) echo 20261128-120000;; *) exec /bin/date "$@";; esac');
  stub("mktemp", 'directory="${2%XXXXXX}$SUFFIX"; mkdir "$directory" && echo "$directory"');
  stub("pg_dump", 'for file do :; done; echo "$SUFFIX" > "$file"');
  stub("pg_restore", "exit 0");
  for (const [suffix, microseconds] of [["ZZZZZZ", "000001"], ["AAAAAA", "000002"]] as const) {
    expect(run("backup", ["--once"], {
      BACKUP_KEEP: "1", FORCE_DRILL: "0", SUFFIX: suffix, SNAPSHOT_TIME: "20261128-120000_" + microseconds,
    }).status).toBe(0);
  }
  const files = readdirSync(dir).filter((name) => name.endsWith(".dump"));
  expect(files).toHaveLength(1);
  expect(readFileSync(join(dir, files[0]!), "utf8").trim()).toBe("AAAAAA");
});
