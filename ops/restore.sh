#!/bin/sh
# 从 ops/backup.sh 生成的备份恢复数据库。会覆盖当前数据库里的全部数据。
#
#   ops/restore.sh backups/liteshop-20260101T000000Z.dump
#
# 恢复后运行 docker compose up -d：migrate 会把旧备份的 schema 升级到当前版本。
set -eu

[ $# -eq 1 ] || { echo "用法：$0 <备份文件>" >&2; exit 2; }
backup="$1"
[ -f "$backup" ] || { echo "找不到备份文件 ${backup}" >&2; exit 1; }
backup="$(cd "$(dirname "$backup")" && pwd)/$(basename "$backup")"
cd "$(dirname "$0")/.."

# 先确认备份可读，再动现有数据。
docker compose exec -T postgres pg_restore --list <"$backup" >/dev/null

printf '将用 %s 覆盖当前数据库，输入 yes 继续： ' "$backup"
read -r answer
[ "$answer" = "yes" ] || { echo "已取消"; exit 1; }

# 停掉会写库的服务，避免恢复过程中有新数据写入。
docker compose stop app worker 2>/dev/null || docker compose stop app

docker compose exec -T postgres psql -U liteshop -d postgres -v ON_ERROR_STOP=1 -q \
	-c 'DROP DATABASE IF EXISTS liteshop WITH (FORCE)' -c 'CREATE DATABASE liteshop OWNER liteshop'
docker compose exec -T postgres pg_restore -U liteshop -d liteshop --no-owner --no-acl --exit-on-error <"$backup"

echo "恢复完成。运行 docker compose up -d 启动服务。"
