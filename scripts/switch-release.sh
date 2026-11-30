#!/bin/sh
# 由 deploy.sh 通过标准输入发送到服务器。
set -eu
export LC_ALL=C
mode=${7-switch}
case "$#:$mode" in
  6:switch|7:switch|7:confirm) ;;
  *) echo "用法：$0 <发布目录> <暂存目录> <镜像归档摘要> <提交> <配置指纹> <站点地址> [switch|confirm]" >&2; exit 2;;
esac
case "$6" in http://*|https://*) ;; *) echo "站点地址无效" >&2; exit 2;; esac
cd "$1"
stage=$2 archive_sha=$3 sha=$4 env_before=$5
image="liteshop:$sha"
exec 9>.deploy.lock
flock -n 9 || { echo "另一项部署正在切换，请稍后重试" >&2; exit 1; }
test "$env_before" = "$(sha256sum .env | cut -d' ' -f1)"
# 先保护现有覆盖文件管理的服务，再让本次发布的所有 Compose 操作使用核对过的文件。
effective=$(docker compose --profile '*' config --no-interpolate --no-env-resolution --format json)
export COMPOSE_FILE="$PWD/docker-compose.yml"
declared=$(docker compose --profile '*' config --no-interpolate --no-env-resolution --format json)
[ "$effective" = "$declared" ] || { echo "当前 Compose 覆盖配置与发布编排不同，请核对后重试" >&2; exit 1; }
unset effective declared
# 经典 Docker 与 containerd 对同一归档可能给出不同的 image ID。传输按原始归档校验，
# 后续切换与验收使用服务器自己的 ID，独立于重新导出时归档元数据的变化。
if [ "$mode" = switch ]; then
  digest=$(sha256sum < "$stage/image.tar.gz")
  [ "${digest%% *}" = "$archive_sha" ] || { echo "镜像归档校验失败" >&2; exit 1; }
  docker image load -i "$stage/image.tar.gz"
fi
identity=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Id}}' "$image")
image_id=${identity##* }
[ -n "$image_id" ] && [ "$identity" = "linux/arm64 $sha $image_id" ] || { echo "镜像的提交或平台不符" >&2; exit 1; }
revision_config="$sha $image_id $env_before $6"
if [ -f .env.offsite ]; then
  offsite=$(sha256sum .env.offsite)
  revision_config="$revision_config ${offsite%% *}"
fi

# 第一行在切换完成后填写，第三行保留首次尝试前的恢复点，后面记录已启动的容器。
anchor=
if [ -f .deploy-attempt ]; then anchor=$(sed -n '3p' .deploy-attempt); fi
record_attempt() {
  printf '%s\n' "$1" "$revision_config" "$anchor" "${2:-}" > .deploy-attempt.tmp
  mv .deploy-attempt.tmp .deploy-attempt
}

complete_backup() {
  for file in "backups/pre-deploy-$1.dump" "backups/docker-compose.yml.pre-$1" "backups/Caddyfile.pre-$1"; do
    [ -f "$file" ] && [ -s "$file" ] && [ ! -L "$file" ] || return 1
  done
}

prune_backups() {
  keep=$(docker compose exec -T backup sh -c 'printf "%s" "${BACKUP_KEEP:-14}"')
  case "$keep" in ''|*[!0-9]*) echo "BACKUP_KEEP 必须为正整数" >&2; return 1;; esac
  [ "$keep" -gt 0 ] || { echo "BACKUP_KEEP 必须为正整数" >&2; return 1; }
  # shell 在 C 区域设置下按时间戳排序。保留首次切换前的恢复点，其余名额留给较新的完整套件。
  set --
  for dump in backups/pre-deploy-*.dump; do
    suffix=${dump#backups/pre-deploy-}
    suffix=${suffix%.dump}
    [ "$suffix" != "$anchor" ] && complete_backup "$suffix" || continue
    case "$suffix" in *[!a-zA-Z0-9_.-]*) continue;; esac
    printf '%s\n' "$suffix" | grep -Eq '^[0-9]{8}-[0-9]{6}(_[0-9]{9})?\.[a-zA-Z0-9]{6}$' || continue
    set -- "$@" "$suffix"
  done
  while [ "$#" -ge "$keep" ]; do
    rm -f "backups/pre-deploy-$1.dump" "backups/docker-compose.yml.pre-$1" "backups/Caddyfile.pre-$1"
    shift
  done
}

running_target() {
  for source in "$stage/docker-compose.yml" "$stage/Caddyfile" "$stage"/ops/*.sh; do
    cmp -s "$source" "${source#"$stage"/}" || return 1
  done
  latest=$(docker image inspect --format '{{.Id}}' liteshop:latest) || return 1
  [ "$latest" = "$image_id" ] || return 1
  services=$(docker compose config --services) || return 1
  for service in $(printf '%s\n' "$services" | sort); do
    id=$(docker compose ps --status running -q "$service") || return 1
    [ -n "$id" ] || return 1
    state=$(docker inspect --format '{{.Image}} {{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id") || return 1
    case "${state##* }" in running|healthy) ;; *) return 1;; esac
    case "$service" in app|worker) [ "${state% *}" = "$image_id" ] || return 1;; esac
    printf '%s %s\n' "$service" "$id"
  done
}

attempt_matches() {
  [ "$(sed -n '2p' .deploy-attempt)" = "$revision_config" ] && complete_backup "$anchor" || return 1
  instances=$(running_target) || return 1
  [ -n "$instances" ] && [ "$instances" = "$(sed -n '4,$p' .deploy-attempt)" ]
}

if [ "$mode" = confirm ]; then
  if [ ! -f .deploy-attempt ] || [ "$(head -n 1 .deploy-attempt)" != "$stage" ] ||
     ! attempt_matches; then
    echo "部署目标、配置或运行中的服务已变化，请重新执行部署" >&2
    exit 1
  fi
  prune_backups
  printf '%s\n' "$sha" > DEPLOYED_REVISION.tmp
  mv DEPLOYED_REVISION.tmp DEPLOYED_REVISION
  rm -f .deploy-attempt
  exit 0
fi

# 先用目标镜像读取自己的迁移清单；回退到不兼容的旧版时，原容器继续接单。
printf 'services:\n  app:\n    image: "%s"\n' "$image" > "$stage/check-image.yml"
check_app() {
  docker compose --project-directory "$PWD" -f "$stage/docker-compose.yml" -f "$stage/check-image.yml" \
    run --rm --no-deps --pull never -T --entrypoint node app "$@"
}
check_app -e '
  if (URL.parse(process.env.SITE_URL)?.href !== process.argv[1] + "/") {
    console.error("应用 SITE_URL 与本次发布站点不一致");
    process.exit(1);
  }
' -- "$6"
check_app --input-type=module - --check < "$stage/check-migrations.mjs"

if [ -s .deploy-attempt ] && [ -n "$(head -n 1 .deploy-attempt)" ] &&
   attempt_matches; then
  record_attempt "$stage" "$instances"
  echo "  上次切换已完成，继续公网验收"
  exit 0
fi

# 首次从旧发布方式切换时，已登记的镜像可能只有正在运行的容器和旧仓库标签可供定位。
containers=$(docker compose ps --all -q app)
if [ -s DEPLOYED_REVISION ]; then
  good=$(cat DEPLOYED_REVISION)
  saved=
  set --
  for current in $containers; do
    id=$(docker inspect -f '{{.Image}}' "$current")
    set -- "$@" "$id"
  done
  for candidate in "$@" liteshop:previous "liteshop:$good" liteshop:latest "ghcr.io/mhan24/liteshop:$good"; do
    previous=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}} {{.Id}}' "$candidate" 2>/dev/null) || continue
    [ "${previous%% *}" = "$good" ] || continue
    saved=${previous#* }
    break
  done
  [ -n "$saved" ] || { echo "找不到已验收提交 $good 的镜像，已停止切换" >&2; exit 1; }
  if [ "$saved" != "$image_id" ]; then docker tag "$saved" liteshop:previous; fi
elif ! docker image inspect liteshop:previous >/dev/null 2>&1; then
  for current in $containers; do
    if [ "$(docker inspect -f '{{.State.Health.Status}}' "$current")" = healthy ]; then
      docker tag "$(docker inspect -f '{{.Image}}' "$current")" liteshop:previous
      break
    fi
  done
fi

mkdir -p backups
work=$(mktemp -d "backups/.pre-deploy-$(date +%Y%m%d-%H%M%S_%N).XXXXXX")
trap 'rm -rf "$work"' EXIT
suffix=${work#backups/.pre-deploy-}
dump="backups/pre-deploy-$suffix.dump"
compose="backups/docker-compose.yml.pre-$suffix"
caddy="backups/Caddyfile.pre-$suffix"
(
  umask 077
  docker compose exec -T db sh -ec 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -F c' > "$work/archive"
  docker compose exec -T db pg_restore --file=/dev/null < "$work/archive"
  cp docker-compose.yml "$work/compose"
  cp Caddyfile "$work/caddy"
  [ -s "$work/compose" ] && [ -s "$work/caddy" ] || { echo "当前发布配置为空，无法备份" >&2; exit 1; }
  ln "$work/compose" "$compose"
  if ! ln "$work/caddy" "$caddy"; then rm -f "$compose"; exit 1; fi
  if ! ln "$work/archive" "$dump"; then rm -f "$compose" "$caddy"; exit 1; fi
)
echo "  $dump"
if ! complete_backup "$anchor"; then anchor=$suffix; fi

for service in backup offsite; do
  if [ -f "$stage/ops/$service.sh" ] && ! cmp -s "ops/$service.sh" "$stage/ops/$service.sh"; then
    current=$(docker compose ps -q "$service")
    if [ -n "$current" ]; then printf '%s\n' "$current" > ".deploy-restart-$service"; fi
  fi
done
record_attempt ""
docker tag "$image_id" liteshop:latest
mkdir -p ops
cp -R "$stage/ops/." ops/
cp "$stage/docker-compose.yml" "$stage/Caddyfile" .
docker compose up -d --no-build --pull never --remove-orphans --wait --wait-timeout 180
docker compose exec -T caddy caddy reload --config - --adapter caddyfile < Caddyfile
# 保留待重启实例直到成功。中途失败后即使新脚本已经复制，下次发布仍能接着执行。
for service in backup offsite; do
  marker=".deploy-restart-$service"
  if [ -s "$marker" ] && [ -f "$stage/ops/$service.sh" ]; then
    current=$(docker compose ps -q "$service")
    if [ "$current" = "$(cat "$marker")" ]; then docker compose restart "$service"; fi
  fi
  rm -f "$marker"
done
instances=$(running_target) || { echo "运行中的服务未通过切换检查" >&2; exit 1; }
record_attempt "$stage" "$instances"
