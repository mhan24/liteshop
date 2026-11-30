#!/usr/bin/env bash
# 仅在收到当次部署指令后运行。在本机构建指定提交，把成品镜像交给服务器 Docker。
# 用法：scripts/deploy.sh [提交]，默认 HEAD。连接由 .deploy.env 中的 SSH 或 Hatoba 设置决定。
set -euo pipefail
cd "$(dirname "$0")/.."

[ "$#" -le 1 ] && [ -n "${1-HEAD}" ] || { echo "用法：$0 [提交]" >&2; exit 2; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 && typeof fetch === "function" &&
  typeof AbortSignal.timeout === "function" && typeof URL.parse === "function" ? 0 : 1)' 2>/dev/null || {
  echo "部署端健康检查需要 Node.js 24 或更高版本，并启用内置 fetch" >&2
  exit 1
}

SHA=$(git rev-parse --verify --end-of-options "${1-HEAD}^{commit}")
if [ "$#" -eq 0 ] && [ -n "$(git status --porcelain)" ]; then
  echo "工作区有未提交的改动。请先提交要发布的内容，或明确指定要部署的提交。" >&2
  exit 1
fi
local_stage=$(mktemp -d)
STAGE=
cleanup() {
  rm -rf "$local_stage"
  if [ -n "$STAGE" ]; then run_remote "rm -rf $STAGE" >/dev/null || true; fi
}
trap cleanup EXIT
# 在本地按目标提交验证全部服务。无需加载店铺配置或联系 Docker daemon。
git show "$SHA:docker-compose.yml" | docker --host unix:///var/run/docker.sock compose --project-directory "$local_stage" \
  --env-file /dev/null --project-name liteshop --profile '*' -f - config --no-interpolate --no-env-resolution --format json | node -e '
  const { services } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  if (Object.values(services).some(service => service.build !== undefined) ||
      !["app", "worker"].every(name => services[name]?.image === "liteshop:latest" && services[name].pull_policy === "never")) {
    console.error("目标提交须使用纯镜像编排，Web 和 Worker 必须运行本地 liteshop:latest 并禁止拉取");
    process.exit(1);
  }
'

DEPLOY_ENV_FILE=".deploy.env"
[ -f "$DEPLOY_ENV_FILE" ] || { echo "✗ 缺少 ${DEPLOY_ENV_FILE}（参照 .deploy.env.example）"; exit 1; }
# shellcheck disable=SC1090
source "$DEPLOY_ENV_FILE"

SSH_HOST="${SSH_HOST:-}"
[ -n "$SSH_HOST" ] || [ -n "${HATOBA_HOST:-}" ] || { echo "✗ 需配置 SSH_HOST 或 HATOBA_HOST"; exit 1; }
SSH_PORT="${SSH_PORT:-22}"
SSH_USER="${SSH_USER:-root}"
REMOTE_DIR="${REMOTE_DIR:-/opt/liteshop}"
site=$(node --input-type=module -e '
  import { normalizeSiteOrigin } from "./src/lib/http-url.ts";
  const origin = normalizeSiteOrigin(process.argv[1]);
  if (!origin) {
    console.error("SITE_URL 需要填写 HTTP(S) 站点根地址");
    process.exit(2);
  }
  console.log(origin, new URL(origin).hostname);
' -- "${SITE_URL-https://shop.9527.tr}")
read -r SITE_URL SITE_HOST <<< "$site"
SSH_OPTS=(-p "$SSH_PORT" -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15)

# 远程执行通道：默认 SSH 密钥；设置 HATOBA_HOST（Hatoba 里保存的主机名）则改用 hatoba exec，
# 凭据留在 Hatoba 桌面端，不经过本脚本。例：HATOBA_HOST=ORACLE scripts/deploy.sh
if [ -n "${HATOBA_HOST:-}" ]; then
  command -v hatoba >/dev/null || { echo "✗ 找不到 hatoba 命令（需安装 Hatoba 并开启「在终端使用 hatoba 命令」）"; exit 1; }
  run_remote() { hatoba exec "$HATOBA_HOST" -- "$*"; }
  echo "▶ 远程通道：Hatoba（${HATOBA_HOST}）"
else
  run_remote() { ssh "${SSH_OPTS[@]}" "$SSH_USER@$SSH_HOST" "$@"; }
fi

sha256_stdin() {
  if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi
}

# 完整接收并校验后再执行，避免 Compose 等子进程从标准输入读走剩余脚本。
remote_script() {
  local script="$local_stage/remote.sh" digest command arg quoted_apostrophe="'\"'\"'"
  cat > "$script" || return 1
  digest=$(sha256_stdin < "$script") || return 1
  command="set -- '${digest%% *}'"
  for arg do
    command+=" '${arg//\'/$quoted_apostrophe}'"
  done
  command+='
set -eu
script=$(mktemp)
cleanup_script() { rm -f "$script"; }
trap cleanup_script EXIT
trap "exit 1" HUP INT TERM
cat > "$script"
digest=$(sha256sum < "$script")
[ "${digest%% *}" = "$1" ] || { echo "远程脚本校验失败" >&2; exit 1; }
shift
sh "$script" "$@" </dev/null'
  run_remote "$command" < "$script"
}

echo "▶ 准备本机镜像 liteshop:$SHA"
scripts/build-image.sh "$SHA" "$local_stage/image.tar.gz"
digest=$(sha256_stdin < "$local_stage/image.tar.gz")
ARCHIVE_SHA=${digest%% *}

# ---- 2. 服务器前置检查 ----
echo "▶ 校验 Caddy 域名并记录服务器 .env 指纹"
ENV_BEFORE="$(remote_script "$REMOTE_DIR" "$SITE_HOST" <<'REMOTE'
set -eu
cd "$1"
domain=$(docker compose --env-file .env -f docker-compose.yml config --environment |
  sed -n 's/^DOMAIN=//p' | tr '[:upper:]' '[:lower:]')
[ "$domain" = "$2" ] || { echo "服务器 DOMAIN 与 SITE_URL 域名不一致" >&2; exit 1; }
sha256sum .env | cut -d' ' -f1
REMOTE
)"
[[ "$ENV_BEFORE" =~ ^[a-f0-9]{64}$ ]] || { echo "无法读取服务器 .env 指纹" >&2; exit 1; }
echo "  ${ENV_BEFORE:0:16}"

# ---- 3. 校验提交中的编排文件 ----
staging_path=$(run_remote "mktemp -d /tmp/liteshop-deploy-$SHA.XXXXXX")
[[ "$staging_path" =~ ^/tmp/liteshop-deploy-[a-f0-9]+\.[a-zA-Z0-9]+$ ]] || { echo "暂存目录无效" >&2; exit 1; }
STAGE=$staging_path
# 回滚目标可能还没有只读检查参数。使用当前版本的检查程序和目标镜像中的迁移清单。
git show HEAD:scripts/db/migrate.mjs > "$local_stage/check-migrations.mjs"
git archive --format=tar --add-file="$local_stage/check-migrations.mjs" "$SHA" docker-compose.yml Caddyfile ops > "$local_stage/release.tar"
release_digest=$(sha256_stdin < "$local_stage/release.tar")
run_remote "cat > $STAGE/release.tar" < "$local_stage/release.tar"
remote_script "$REMOTE_DIR" "$STAGE" "${release_digest%% *}" <<'REMOTE'
set -eu
digest=$(sha256sum < "$2/release.tar")
[ "${digest%% *}" = "$3" ] || { echo "发布文件校验失败" >&2; exit 1; }
tar -xf "$2/release.tar" -C "$2"
docker compose --project-directory "$1" -f "$2/docker-compose.yml" config -q
docker compose --project-directory "$1" -f "$2/docker-compose.yml" pull --policy missing db backup offsite caddy
docker compose --project-directory "$1" -f "$2/docker-compose.yml" run --rm --no-deps -T caddy \
  caddy adapt --config - --adapter caddyfile < "$2/Caddyfile" > /dev/null
REMOTE

echo "▶ 传输本机生成的镜像"
if [ -n "${HATOBA_HOST:-}" ]; then
  hatoba cp --mode 600 "$local_stage/image.tar.gz" "$HATOBA_HOST:$STAGE/image.tar.gz"
else
  run_remote "cat > $STAGE/image.tar.gz" < "$local_stage/image.tar.gz"
fi

# ---- 4. 备份与切换 ----
echo "▶ 部署前备份并等待新版本健康"
remote_script "$REMOTE_DIR" "$STAGE" "$ARCHIVE_SHA" "$SHA" "$ENV_BEFORE" "$SITE_URL" < scripts/switch-release.sh

# ---- 5. 外部验收和确认 ----
echo "▶ 从部署端验证 $SITE_URL"
NODE_USE_ENV_PROXY=1 node scripts/check-health.mjs "$SITE_URL/api/health" --retry
remote_script "$REMOTE_DIR" "$STAGE" "$ARCHIVE_SHA" "$SHA" "$ENV_BEFORE" "$SITE_URL" confirm < scripts/switch-release.sh
echo "✓ 部署完成：${SHA:0:12}"
