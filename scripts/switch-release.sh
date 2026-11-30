#!/bin/sh
# 由 deploy.sh 通过标准输入发送到服务器。
set -eu
cd "$1"
stage=$2 repo=$3 sha=$4 env_before=$5
exec 9>.deploy.lock
flock -n 9 || { echo "另一项部署正在切换，请稍后重试" >&2; exit 1; }
test "$env_before" = "$(sha256sum .env | cut -d' ' -f1)"
revision_config="$sha $env_before"
if [ -f .env.offsite ]; then
  offsite=$(sha256sum .env.offsite)
  revision_config="$revision_config ${offsite%% *}"
fi

# 第一行标识本次验收，第二行记录完成切换的版本和配置。
mark_switched() {
  printf '%s\n' "$stage" "$revision_config" > .deploy-attempt.tmp
  mv .deploy-attempt.tmp .deploy-attempt
}

running_target() {
  for source in "$stage/docker-compose.yml" "$stage/Caddyfile" "$stage"/ops/*.sh; do
    cmp -s "$source" "${source#"$stage"/}" || return 1
  done
  image=$(docker image inspect --format '{{.Id}}' "$repo:$sha") || return 1
  services=$(docker compose config --services) || return 1
  for service in $services; do
    id=$(docker compose ps --status running -q "$service") || return 1
    [ -n "$id" ] || return 1
    state=$(docker inspect --format '{{.Image}} {{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id") || return 1
    case "${state##* }" in running|healthy) ;; *) return 1;; esac
    case "$service" in app|worker) [ "${state% *}" = "$image" ] || return 1;; esac
  done
}

if [ "${6:-switch}" = confirm ]; then
  if [ ! -f .deploy-attempt ] || [ "$(head -n 1 .deploy-attempt)" != "$stage" ] ||
     [ "$(tail -n 1 .deploy-attempt)" != "$revision_config" ] || ! running_target; then
    echo "部署目标、配置或运行中的服务已变化，请重新执行部署" >&2
    exit 1
  fi
  printf '%s\n' "$sha" > DEPLOYED_REVISION.tmp
  mv DEPLOYED_REVISION.tmp DEPLOYED_REVISION
  rm -f .deploy-attempt
  exit 0
fi

# 先用目标镜像读取自己的迁移清单；回退到不兼容的旧版时，原容器继续接单。
printf 'services:\n  app:\n    image: "%s"\n' "$repo:$sha" > "$stage/check-image.yml"
docker compose --project-directory "$PWD" -f "$stage/docker-compose.yml" -f "$stage/check-image.yml" \
  run --rm --no-deps -T -e PGOPTIONS=-cdefault_transaction_read_only=on \
  --entrypoint node app --input-type=module - --check < "$stage/check-migrations.mjs"

if [ -f .deploy-attempt ] && [ "$(tail -n 1 .deploy-attempt)" = "$revision_config" ] && running_target; then
  mark_switched
  echo "  上次切换已完成，继续公网验收"
  exit 0
fi

# 在发布新 revision 之前始终保留上次验证通过的版本，失败后重试也能回滚。
if [ -s DEPLOYED_REVISION ]; then
  good=$(cat DEPLOYED_REVISION)
  if [ "$good" != "$sha" ]; then docker tag "$repo:$good" liteshop:previous; fi
elif ! docker image inspect liteshop:previous >/dev/null 2>&1; then
  current=$(docker compose ps -q app)
  if [ -n "$current" ] && [ "$(docker inspect -f '{{.State.Health.Status}}' "$current")" = healthy ]; then
    docker tag "$(docker inspect -f '{{.Image}}' "$current")" liteshop:previous
  fi
fi

mkdir -p backups
tmp=$(mktemp "backups/pre-deploy-$(date +%Y%m%d-%H%M%S).XXXXXX")
trap 'rm -f "$tmp"' EXIT
docker compose exec -T db sh -ec 'exec pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -F c' > "$tmp"
docker compose exec -T db pg_restore --file=/dev/null < "$tmp"
ln "$tmp" "$tmp.dump"
echo "  $tmp.dump"
suffix=${tmp#backups/pre-deploy-}
cp docker-compose.yml "backups/docker-compose.yml.pre-$suffix"
cp Caddyfile "backups/Caddyfile.pre-$suffix"

for service in backup offsite; do
  if [ -f "ops/$service.sh" ] && [ -f "$stage/ops/$service.sh" ] && ! cmp -s "ops/$service.sh" "$stage/ops/$service.sh"; then
    current=$(docker compose ps -q "$service")
    if [ -n "$current" ]; then printf '%s\n' "$current" > ".deploy-restart-$service"; fi
  fi
done
rm -f .deploy-attempt
docker tag "$repo:$sha" liteshop:latest
mkdir -p ops
cp -R "$stage/ops/." ops/
cp "$stage/docker-compose.yml" "$stage/Caddyfile" .
docker compose up -d --no-build --remove-orphans --wait --wait-timeout 180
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
mark_switched
