#!/bin/sh
# 备份 LiteShop 的 PostgreSQL 数据库（唯一有状态的组件）。
#
#   ops/backup.sh                 备份到 ./backups，保留最近 14 份
#   BACKUP_DIR=/mnt/b KEEP=30 ops/backup.sh
#
# 建议每天由 cron 执行，并把 BACKUP_DIR 同步到异地。
# 备份里的卡密与密钥字段是密文；恢复后必须使用同一份 DATA_ENCRYPTION_KEYS 才能解密，
# 请把 .env 与备份分开、同样妥善地保存。
set -eu

cd "$(dirname "$0")/.."
BACKUP_DIR="${BACKUP_DIR:-./backups}"
KEEP="${KEEP:-14}"
case "$KEEP" in '' | *[!0-9]*) echo "KEEP 必须是正整数" >&2; exit 2 ;; esac
[ "$KEEP" -ge 1 ] || { echo "KEEP 必须是正整数" >&2; exit 2; }

umask 077
mkdir -p "$BACKUP_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
target="$BACKUP_DIR/liteshop-$stamp.dump"
tmp="$target.partial"
trap 'rm -f "$tmp"' EXIT

# 自定义格式（-Fc）自带压缩，并且可以用 pg_restore 选择性恢复。
docker compose exec -T postgres pg_dump -U liteshop -d liteshop -Fc --no-owner --no-acl >"$tmp"

# 只有能被 pg_restore 完整读出目录的文件才算有效备份。
docker compose exec -T postgres pg_restore --list <"$tmp" >/dev/null
mv "$tmp" "$target"
trap - EXIT
size="$(wc -c <"$target" | tr -d ' ')"
echo "已备份到 ${target}，${size} 字节"

# 轮转：只保留最近 KEEP 份。文件名里的时间戳保证字典序即时间序。
find "$BACKUP_DIR" -maxdepth 1 -type f -name 'liteshop-*.dump' | sort -r | tail -n +"$((KEEP + 1))" | while IFS= read -r old; do
	rm -f -- "$old"
	echo "已删除旧备份 ${old}"
done
