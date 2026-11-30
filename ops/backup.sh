#!/bin/sh
# 每天备份，保留最近 BACKUP_KEEP 份。周日额外做完整恢复演练。
set -eu
umask 077
export LC_ALL=C

export PGHOST="${DB_HOST:-db}" PGUSER="${DB_USER:-liteshop}" PGDATABASE="${DB_NAME:-liteshop_v3}"
if [ -n "${TZ:-}" ]; then export PGTZ="$TZ"; fi
KEEP="${BACKUP_KEEP:-14}"
cd "${BACKUP_DIR:-/backups}"
case "$KEEP" in ''|*[!0-9]*) echo "BACKUP_KEEP 必须为正整数" >&2; exit 1;; esac
[ "$KEEP" -gt 0 ] || { echo "BACKUP_KEEP 必须为正整数" >&2; exit 1; }

log() { echo "[backup] $(date '+%F %T') $*"; }

status() {
  printf '{"time":"%s","result":"%s","message":"%s"}\n' "$(date -Iseconds)" "$1" "$2" > "$work/status" &&
    mv "$work/status" status.json
}

counts_sql='SELECT (SELECT count(*) FROM public.orders), (SELECT count(*) FROM public.cards), (SELECT count(*) FROM public.deliveries), (SELECT count(*) FROM public.order_items), (SELECT count(*) FROM public.payments), (SELECT count(*) FROM public.skus), (SELECT count(*) FROM public.buyers), (SELECT count(*) FROM public.support_cases), (SELECT count(*) FROM public.support_events), (SELECT count(*) FROM public.app_config), (SELECT count(*) FROM drizzle.__drizzle_migrations)'

dump_snapshot() (
  cd "$work" || exit 1
  # 启动迁移器依赖非空的迁移记录。在 pg_dump 的同一快照中检查，演练时再统计行数。
  psql -XqAt -v ON_ERROR_STOP=1 -v drill="$drill" -v counts_sql="$counts_sql" <<'SQL' || exit 1
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snapshot \gset
\setenv LITESHOP_SNAPSHOT :snapshot
SELECT EXISTS (SELECT 1 FROM drizzle.__drizzle_migrations) AS migrated \gset
\if :migrated
\o snapshot-time
SELECT to_char(transaction_timestamp(), 'YYYYMMDD-HH24MISS_US');
\o
\if :drill
\o counts
:counts_sql;
\o
\endif
\! pg_dump --snapshot="$LITESHOP_SNAPSHOT" -Fc -f archive && touch dump-complete
\else
\warn 迁移记录为空，本次备份已中止
\endif
COMMIT;
SQL
  [ -f dump-complete ]
)

restore_drill() (
  check_db="liteshop_restore_${work##*.}"
  log "恢复演练：$check_db"
  createdb "$check_db" || exit 1
  trap 'rc=$?; dropdb "$check_db" || rc=1; exit "$rc"' EXIT
  pg_restore -d "$check_db" --no-owner --exit-on-error "$work/archive" || exit 1
  counts=$(psql -XqAt -v ON_ERROR_STOP=1 -d "$check_db" -c "$counts_sql") || exit 1
  expected=$(cat "$work/counts") || exit 1
  [ -n "$counts" ] && [ "$counts" = "$expected" ]
)

run_once() (
  work=$(mktemp -d ".liteshop.XXXXXX") || exit 1
  trap 'rm -rf "$work"' EXIT
  drill=0
  if [ "$(date +%u)" = 7 ] || [ "${FORCE_DRILL:-0}" = 1 ]; then drill=1; fi
  dump_snapshot || { status fail "快照备份失败"; exit 1; }
  ts=$(cat "$work/snapshot-time") || exit 1
  file="liteshop-$ts.${work##*.}.dump"
  result="备份 $ts"
  if [ "$drill" = 1 ]; then
    if ! restore_drill; then
      status fail "备份 $ts 恢复演练失败"; exit 1
    fi
    result="${result}，恢复演练通过"
  else
    pg_restore --file=/dev/null "$work/archive" || { status fail "备份文件损坏"; exit 1; }
    # 确认归档包含恢复演练核对的商城表后再参与轮转。
    pg_restore --list --strict-names -n public -n drizzle -t orders -t cards -t deliveries -t order_items \
      -t payments -t skus -t buyers -t support_cases -t support_events -t app_config -t __drizzle_migrations "$work/archive" >/dev/null || {
      status fail "备份缺少商城业务表"; exit 1;
    }
  fi
  if ! ln "$work/archive" "$file"; then
    status fail "无法保存备份 $ts"; exit 1
  fi
  log "已备份 $file"
  # 保留目录中的手工归档。C 区域设置下，三种历史命名按快照时间排序。
  set --
  for archive in liteshop-*.dump; do
    [ -f "$archive" ] && [ ! -L "$archive" ] || continue
    case "$archive" in *[!a-zA-Z0-9_.-]*) continue;; esac
    printf '%s\n' "$archive" | grep -Eq '^liteshop-[0-9]{8}-[0-9]{6}((_[0-9]{6})?\.[a-zA-Z0-9]{6})?\.dump$' || continue
    set -- "$@" "$archive"
  done
  while [ "$#" -gt "$KEEP" ]; do
    rm -f "./$1" || exit 1
    shift
  done
  status ok "$result"
)

if [ "${1:-}" = "--once" ]; then
  run_once
  exit $?
fi
while true; do
  if run_once; then
    sleep 86400
  else
    log "备份失败，1 小时后重试"
    sleep 3600
  fi
done
