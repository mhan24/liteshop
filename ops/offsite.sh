#!/bin/sh
# 异地备份（offsite 容器内运行，rclone/rclone 官方镜像）：
# 每天把 /backups 下的数据库备份上传到 rclone 远端 offsite:，远端保留 OFFSITE_KEEP_DAYS 天。
#
# 远端完全由 .env.offsite 里的 RCLONE_CONFIG_OFFSITE_* 环境变量定义（模板见 .env.offsite.example），
# 推荐用 crypt 远端包一层：文件在本机加密后才上传，存储服务商只看到密文。
# 未配置时只打印提醒，不做任何事。
set -eu
if [ "$#" -gt 0 ] && { [ "$#" -ne 1 ] || [ "$1" != "--once" ]; }; then
  echo "用法：$0 [--once]" >&2
  exit 2
fi

KEEP_DAYS="${OFFSITE_KEEP_DAYS:-30}"
log() { echo "[offsite] $(date '+%F %T') $*"; }

if [ -z "${RCLONE_CONFIG_OFFSITE_TYPE:-}" ]; then
  log "未配置异地备份（缺少 .env.offsite），备份只在本机，硬盘故障会一起丢失"
  if [ "${1:-}" = "--once" ]; then exit 1; fi
  exec sleep infinity
fi

case "$KEEP_DAYS" in ''|*[!0-9]*) echo "OFFSITE_KEEP_DAYS 必须为正整数" >&2; exit 1;; esac
[ "$KEEP_DAYS" -gt 0 ] || { echo "OFFSITE_KEEP_DAYS 必须为正整数" >&2; exit 1; }

sync_once() (
  cd "${BACKUP_DIR:-/backups}" || return 1
  # 仅同步及轮转 backup.sh 的日常归档，手工恢复点可能存放在同一目录。
  archives='/{{liteshop-[0-9]{8}-[0-9]{6}((_[0-9]{6})?\.[a-zA-Z0-9]{6})?\.dump}}'
  recent=$(rclone lsf . --files-only --include "$archives" --max-age "${KEEP_DAYS}d") || return 1
  newest=$(printf '%s\n' "$recent" | LC_ALL=C sort | tail -n 1)
  if [ -z "$newest" ] || [ ! -s "$newest" ]; then
    log "本地没有保留期内的有效备份，保留远端现有文件"
    return 1
  fi
  expected=$(sha256sum "$newest") || return 1
  rclone copy . offsite: --include "$archives" --max-age "${KEEP_DAYS}d" --immutable --stats-one-line -v || return 1
  actual=$(rclone hashsum SHA256 "offsite:$newest" --download) || return 1
  if [ "$actual" != "$expected" ]; then
    log "远端备份 $newest 校验失败，保留现有文件"
    return 1
  fi
  # 传输跨过保留期限时，也保留刚核验的这一份。
  rclone delete offsite: --filter "- /$newest" --filter "+ $archives" --filter "- **" --min-age "${KEEP_DAYS}d" || return 1
  log "同步完成，已核验：$newest"
)

if [ "${1:-}" = "--once" ]; then
  sync_once
  exit $?
fi
# 错开本地备份时间（本地备份在容器启动时立即执行一次）
sleep 600
while true; do
  if sync_once; then
    sleep 86400
  else
    log "同步失败，1 小时后重试"
    sleep 3600
  fi
done
