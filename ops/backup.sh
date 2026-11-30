#!/bin/sh
# 每天备份，保留最近 BACKUP_KEEP 份。周日额外做完整恢复演练。
set -eu
if [ "$#" -gt 0 ] && { [ "$#" -ne 1 ] || [ "$1" != "--once" ]; }; then
  echo "用法：$0 [--once]" >&2
  exit 2
fi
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

public_tables='admin_sessions admins app_config audit_logs buyer_challenges buyer_sessions buyers card_batches cards categories
deliveries notifications notify_logs order_items order_owners orders payments products skus support_cases support_events telegram_cooldowns'
counts_sql='SELECT (SELECT count(*) FROM drizzle.__drizzle_migrations)'
required_tables='drizzle.__drizzle_migrations'
# 当前版本按迁移顺序拼接 hash:created_at 后的摘要，由迁移清单回归测试核对。
journal_sha=b2c7128b56ae0fb6d9d0026f54369064e4dc0ab39ff5cb35281914eed2275322
for table in $public_tables; do
  counts_sql="$counts_sql, (SELECT count(*) FROM public.$table)"
  required_tables="$required_tables public.$table"
done

dump_snapshot() (
  cd "$work" || exit 1
  psql -XqAt -v ON_ERROR_STOP=1 -v drill="$drill" -v counts_sql="$counts_sql" -v required_tables="$required_tables" -v journal_sha="$journal_sha" <<'SQL' || exit 1
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT pg_export_snapshot() AS snapshot \gset
\setenv LITESHOP_SNAPSHOT :snapshot
SELECT COALESCE((SELECT encode(sha256(convert_to(string_agg(concat(hash, ':', created_at), ',' ORDER BY id), 'UTF8')), 'hex')
  FROM drizzle.__drizzle_migrations) = :'journal_sha', false) AND NOT EXISTS (
  SELECT FROM unnest(string_to_array(:'required_tables', ' ')) AS expected(name)
  WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_class WHERE oid = to_regclass(name) AND relkind IN ('r', 'p'))
) AS valid_schema \gset
\if :valid_schema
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
\warn 迁移记录与当前版本不符或所需对象不是数据表，本次备份已中止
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
  if [ "${1:-}" != 0 ]; then
    now=$(date +%s) || exit 1
    weekday=$(date +%u) || exit 1
    due=$((now + (7 - weekday) * 86400))
    if [ -f .next-restore ]; then
      due=$(cat .next-restore) || exit 1
      case "$due" in ''|*[!0-9]*) due=0;; esac
    fi
    if [ "${FORCE_DRILL:-}" = 1 ] || [ "$weekday" = 7 ] || [ "$now" -ge "$due" ]; then
      drill=1
      due=0
    fi
    # 恢复成功前保留到期状态，跨过周日或容器重启也会接着演练。
    printf '%s\n' "$due" > "$work/due" && mv "$work/due" .next-restore || exit 1
  fi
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
    set --
    for table in $public_tables; do set -- "$@" -t "$table"; done
    pg_restore --list --strict-names -n public "$@" "$work/archive" >/dev/null &&
      pg_restore --list --strict-names -n drizzle -t __drizzle_migrations "$work/archive" >/dev/null || {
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
  if [ "$drill" = 1 ]; then
    printf '%s\n' "$((now + (7 - weekday % 7) * 86400))" > "$work/due" && mv "$work/due" .next-restore || exit 1
  fi
  status ok "$result"
)

if [ "${1:-}" = "--once" ]; then
  # 单次运行可显式选 0 跳过演练，常驻调度仍在周日做完整恢复。
  run_once "${FORCE_DRILL:-}"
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
