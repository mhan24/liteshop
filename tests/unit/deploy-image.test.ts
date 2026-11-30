import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it, onTestFinished } from "vitest";

function imageFixture() {
  const dir = mkdtempSync(join(tmpdir(), "liteshop-image-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "repo");
  const bin = join(dir, "bin");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  mkdirSync(bin);
  for (const file of ["build-image.sh", "deploy.sh"]) copyFileSync(resolve("scripts", file), join(repo, "scripts", file));
  const source = join(repo, "Dockerfile");
  writeFileSync(source, "FROM scratch\n");
  writeFileSync(join(repo, ".dockerignore"), "private\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=test@example.test",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "fixture");
  const sha = git("rev-parse", "HEAD");
  writeFileSync(source, "uncommitted");
  writeFileSync(join(repo, "private"), "untracked");
  const stub = (name: string, body: string) => {
    const path = join(bin, name);
    writeFileSync(path, "#!/bin/sh\nset -eu\n" + body);
    chmodSync(path, 0o700);
  };
  const id = "sha256:" + "1".repeat(64);
  stub("docker", `echo "$*" >> "$FIXTURE/docker.log"
    case "$*" in
      "context show") echo audit;;
      "context inspect audit --format "*) echo "$ENDPOINT";;
      "image inspect --format "*) cat "$FIXTURE/metadata";;
      "buildx build --builder default --platform linux/arm64 --provenance=false --load "*)
        [ "$DOCKER_HOST" = "$ENDPOINT" ] && [ -z "\${BUILDKIT_HOST:-}\${BUILDX_BUILDER:-}\${DOCKER_CONTEXT:-}" ] || exit 41
        for arg do context=$arg; done
        [ "$(cat "$context/Dockerfile")" = 'FROM scratch' ] && [ -f "$context/.dockerignore" ] && [ ! -e "$context/private" ] || exit 42
        echo "$context" > "$FIXTURE/context"
        echo "linux/arm64 $REV $IMAGE_ID" > "$FIXTURE/metadata";;
      "image save liteshop:$REV") echo archive; [ "\${BAD_SAVE:-}" != 1 ];;
      *) exit 40;;
    esac`);
  const env = { ...process.env, FIXTURE: dir, REV: sha, IMAGE_ID: id, PATH: bin + ":" + process.env.PATH,
    ENDPOINT: "unix:///tmp/local.sock", DOCKER_CONTEXT: "audit", BUILDKIT_HOST: "tcp://unused.invalid", BUILDX_BUILDER: "remote" };
  const run = (args: string[], extra: Record<string, string> = {}) => spawnSync("bash", [join(repo, "scripts/build-image.sh"), ...args],
    { cwd: dir, encoding: "utf8", env: { ...env, ...extra } });
  return { dir, repo, sha, id, env, run, stub, git };
}

it("只构建选定提交并清理临时目录，离线导出失败时保留原归档", () => {
  const { dir, sha, id, run } = imageFixture();
  const built = run([sha, "release.tar.gz"]);
  expect(built.stderr).toContain(sha);
  expect(built.status).toBe(0);
  expect(built.stdout.trim()).toBe(id);
  expect(existsSync(readFileSync(join(dir, "context"), "utf8").trim())).toBe(false);
  const archive = join(dir, "release.tar.gz");
  expect(gunzipSync(readFileSync(archive)).toString()).toBe("archive\n");
  writeFileSync(archive, "existing");
  expect(run([sha, "release.tar.gz"], { BAD_SAVE: "1" }).status).not.toBe(0);
  expect(readFileSync(archive, "utf8")).toBe("existing");
  expect(readFileSync(join(dir, "docker.log"), "utf8").match(/^buildx build /gm)).toHaveLength(1);
});

it("显式空提交在构建和部署前报用法错误", () => {
  const { dir, repo, env, run } = imageFixture();
  expect(run([""]).status).toBe(2);
  expect(spawnSync("bash", ["scripts/deploy.sh", ""], { cwd: repo, env }).status).toBe(2);
  expect(existsSync(join(dir, "docker.log"))).toBe(false);
});

it("部署端的 Node 版本不受支持时在预检前退出", () => {
  const { dir, repo, env } = imageFixture();
  const preload = join(dir, "version.cjs");
  writeFileSync(preload, 'Object.defineProperty(process.versions, "node", {value:"18.20.0"}); URL.parse = undefined;');
  const result = spawnSync("bash", ["scripts/deploy.sh", "HEAD"], {
    cwd: repo, encoding: "utf8", env: { ...env, NODE_OPTIONS: "--require=" + preload },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Node.js 24");
  expect(existsSync(join(dir, "docker.log"))).toBe(false);
});

it("部署站点地址有路径、查询或片段时在构建和远程操作前退出", () => {
  const { dir, repo, env, git, stub } = imageFixture();
  const service = { image: "liteshop:latest", pull_policy: "never" };
  writeFileSync(join(repo, "docker-compose.yml"), JSON.stringify({ services: { app: service, worker: service } }));
  git("add", "docker-compose.yml");
  git("commit", "-qm", "compose");
  mkdirSync(join(repo, "src/lib"), { recursive: true });
  copyFileSync(resolve("src/lib/http-url.ts"), join(repo, "src/lib/http-url.ts"));
  stub("docker", "cat");
  stub("ssh", 'touch "$FIXTURE/remote"; exit 65');
  writeFileSync(join(repo, "scripts/build-image.sh"), '#!/bin/sh\ntouch "$FIXTURE/build"\nexit 64\n');
  const deploy = (url: string) => {
    writeFileSync(join(repo, ".deploy.env"), "SSH_HOST=fixture.invalid\nHATOBA_HOST=\nSITE_URL='" + url + "'\n");
    return spawnSync("bash", ["scripts/deploy.sh", "HEAD"], { cwd: repo, env, encoding: "utf8" });
  };
  for (const address of ["https://shop.example.test/path", "https://shop.example.test/?preview", "https://shop.example.test/#home", ""]) {
    const result = deploy(address);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("SITE_URL");
    expect(existsSync(join(dir, "build"))).toBe(false);
    expect(existsSync(join(dir, "remote"))).toBe(false);
  }
  expect(deploy("https://SHOP.example.test:8443/").status).toBe(64);
  expect(existsSync(join(dir, "build"))).toBe(true);
});

it("拒绝将构建或 Docker 导出发送到远程 daemon", () => {
  const { dir, run } = imageFixture();
  const result = run([], { ENDPOINT: "ssh://server.invalid" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("本机 Docker Unix socket");
  expect(readFileSync(join(dir, "docker.log"), "utf8").split("\n").filter(Boolean)).toHaveLength(2);
});

it.each(["ssh", "hatoba"])("%s 先完整接收发布脚本，再隔离子进程的标准输入", (transport) => {
  const { dir, repo, env, stub, git } = imageFixture();
  const live = join(dir, "shop's live dir");
  mkdirSync(live);
  writeFileSync(join(live, ".env"), 'DOMAIN="shop.example.test" # Caddy\n');
  writeFileSync(join(repo, ".deploy.env"), `REMOTE_DIR="$FIXTURE/shop's live dir"
SITE_URL=https://shop.example.test
SSH_HOST=fixture
HATOBA_HOST=${transport === "hatoba" ? "fixture" : ""}
`);
  for (const folder of ["src/lib", "ops", "scripts/db"]) mkdirSync(join(repo, folder), { recursive: true });
  copyFileSync(resolve("src/lib/http-url.ts"), join(repo, "src/lib/http-url.ts"));
  const app = { image: "liteshop:latest", pull_policy: "never" };
  writeFileSync(join(repo, "docker-compose.yml"), JSON.stringify({ services: { app, worker: app } }));
  for (const file of ["Caddyfile", "ops/backup.sh", "ops/offsite.sh", "scripts/check-health.mjs"]) {
    writeFileSync(join(repo, file), "");
  }
  writeFileSync(join(repo, "scripts/db/migrate.mjs"), "// migration probe\n");
  git("add", "docker-compose.yml", "Caddyfile", "ops", "scripts/db/migrate.mjs");
  git("commit", "-qm", "release fixture");
  writeFileSync(join(repo, "scripts/build-image.sh"), '#!/bin/sh\necho archive > "$2"\n');
  writeFileSync(join(repo, "scripts/switch-release.sh"), `# switch probe
set -eu
grep -q '^// migration probe' "$2/check-migrations.mjs"
test -f "$2/ops/offsite.sh"
echo started >> "$1/started"
cat >> "$1/stdin"
# ${"x".repeat(16_384)}
test "$6" = "https://shop.example.test"
echo "\${7-switch}" >> "$1/completed"
`);
  stub("docker", `case "$*" in
    --host*) cat;;
    "compose --env-file .env -f docker-compose.yml config --environment") echo "DOMAIN=shop.example.test";;
  esac`);
  stub(transport, `if [ "$1" = cp ]; then cp "$4" "\${5#*:}"; exit; fi
    for command do :; done
    cat > "$FIXTURE/wire"
    if [ "$TRUNCATE" = bundle ] && tar -tf "$FIXTURE/wire" 2>/dev/null | grep -qx 'ops/offsite.sh'; then
      tar -cf "$FIXTURE/partial.tar" -C "$FIXTURE/repo" docker-compose.yml Caddyfile ops/backup.sh
      sh -c "$command" < "$FIXTURE/partial.tar"
    elif [ "$TRUNCATE" = switch ] && grep -q '^# switch probe' "$FIXTURE/wire"; then
      head -c 8192 "$FIXTURE/wire" | sh -c "$command"
    else
      cat "$FIXTURE/wire" | sh -c "$command"
    fi`);
  const run = (truncate: string) => spawnSync("bash", ["scripts/deploy.sh", "HEAD"], {
    cwd: repo, env: { ...env, TRUNCATE: truncate }, encoding: "utf8",
  });
  const partial = run("bundle");
  expect(partial.status).not.toBe(0);
  expect(partial.stderr).toContain("发布文件校验失败");
  expect(existsSync(join(live, "started"))).toBe(false);
  const interrupted = run("switch");
  expect(interrupted.status).not.toBe(0);
  expect(interrupted.stderr).toContain("远程脚本校验失败");
  expect(existsSync(join(live, "started"))).toBe(false);
  const complete = run("");
  expect(complete.status, complete.stderr).toBe(0);
  expect(readFileSync(join(live, "stdin"), "utf8")).toBe("");
  expect(readFileSync(join(live, "completed"), "utf8")).toBe("switch\nconfirm\n");
});

it("部署前在本地核对目标提交的所有服务，旧构建配置在读取部署凭证前即被拒绝", () => {
  const { repo, env, stub, git } = imageFixture();
  // Compose 已解析的 JSON 也是合法的 Compose 输入，替身只负责将其读出。
  stub("docker", `case "$*" in
    *" --env-file /dev/null "*" --profile * -f - config --no-interpolate --no-env-resolution --format json") cat;;
    *) exit 33;;
  esac`);
  const app = { image: "liteshop:latest", pull_policy: "never" };
  const check = (services: object) => {
    writeFileSync(join(repo, "docker-compose.yml"), JSON.stringify({ services }));
    git("add", "docker-compose.yml");
    git("commit", "-qm", "compose");
    return spawnSync("bash", ["scripts/deploy.sh", "HEAD"], { cwd: repo, env, encoding: "utf8" });
  };
  for (const services of [
    { app, worker: app, unrelated: { build: "." } },
    { app, worker: { ...app, image: "other:latest" } },
    { app: { ...app, pull_policy: "always" }, worker: app },
  ]) {
    const rejected = check(services);
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("纯镜像编排");
  }
  const valid = check({ app, worker: app });
  expect(valid.status).toBe(1);
  expect(valid.stdout).toContain("缺少 .deploy.env");
});
