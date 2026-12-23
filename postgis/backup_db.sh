#!/usr/bin/env bash
# ============================================================================
# backup_db.sh — nightly pg_dump of the KeptCarbon databases, with 7-day
#                retention.
# ============================================================================
# Dumps each database (custom format, -Fc) from the running postgis container
# into ./backups/nightly/ (relative to the repo root), checks that the dump can
# be read back, then deletes nightly dumps older than RETENTION_DAYS.
#
#   ./postgis/backup_db.sh                       # keptcarbon + keptcarbon_dev
#   ./postgis/backup_db.sh --db keptcarbon       # one database only
#
# Cron (server clock is UTC; 19:00 UTC = 02:00 Thailand time):
#   0 19 * * * /root/keptcarbon/postgis/backup_db.sh >> /root/keptcarbon/backups/nightly/backup.log 2>&1
#
# Safety rules
#   * Old dumps are only pruned when EVERY dump in this run succeeded, so a
#     broken job never deletes the last good backups.
#   * The newest MIN_KEEP dumps per database are always kept, whatever their age.
#   * Only files matching <db>_nightly_*.dump inside BACKUP_DIR are pruned:
#     the pre-migration dumps written by run_migrations.sh are never touched.
#
# Environment overrides
#   CONTAINER=keptcarbon-postgis  BACKUP_DIR=./backups/nightly
#   RETENTION_DAYS=7  MIN_KEEP=3
#   REMOTE_DEST="user@host:/path/"   # optional: rsync each new dump off-server
# ============================================================================
set -euo pipefail

CONTAINER="${CONTAINER:-keptcarbon-postgis}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
MIN_KEEP="${MIN_KEEP:-3}"
REMOTE_DEST="${REMOTE_DEST:-}"
DBS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --db) DBS+=("$2"); shift 2 ;;
    -h|--help) sed -n '2,29p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done
[ ${#DBS[@]} -gt 0 ] || DBS=(keptcarbon keptcarbon_dev)

# Run from the repo root so relative paths match run_migrations.sh.
cd "$(dirname "${BASH_SOURCE[0]}")/.."
BACKUP_DIR="${BACKUP_DIR:-./backups/nightly}"
mkdir -p "$BACKUP_DIR"

log() { printf '%s  %s\n' "$(date -u '+%Y-%m-%d %H:%M:%S UTC')" "$*"; }

# One run at a time (a slow dump must not overlap the next night's run).
exec 9>"$BACKUP_DIR/.backup.lock"
flock -n 9 || { log "another backup is still running, exiting"; exit 1; }

docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -q true \
  || { log "ERROR: container $CONTAINER is not running"; exit 1; }

# Run psql/pg_dump as the container's own POSTGRES_USER (set from .env).
in_db() { docker exec -i "$CONTAINER" sh -c "$1"; }

STAMP="$(date -u +%Y%m%d_%H%M%S)"
FAILED=0

for DB in "${DBS[@]}"; do
  EXISTS="$(in_db "psql -U \"\$POSTGRES_USER\" -d postgres -tAc \"select 1 from pg_database where datname = '$DB'\"")"
  if [ "$EXISTS" != "1" ]; then
    log "skip   $DB (database does not exist)"
    continue
  fi

  OUT="$BACKUP_DIR/${DB}_nightly_${STAMP}.dump"
  TMP="$OUT.partial"

  if in_db "pg_dump -U \"\$POSTGRES_USER\" -d '$DB' -Fc" > "$TMP" \
     && [ -s "$TMP" ] \
     && in_db "pg_restore -l" < "$TMP" > /dev/null; then
    mv "$TMP" "$OUT"
    log "ok     $DB -> $OUT ($(du -h "$OUT" | cut -f1))"
    if [ -n "$REMOTE_DEST" ]; then
      if rsync -a "$OUT" "$REMOTE_DEST"; then
        log "copied $OUT -> $REMOTE_DEST"
      else
        log "ERROR: rsync of $OUT to $REMOTE_DEST failed"
        FAILED=1
      fi
    fi
  else
    rm -f "$TMP"
    log "ERROR: dump of $DB failed"
    FAILED=1
  fi
done

if [ "$FAILED" -ne 0 ]; then
  log "not pruning old dumps because this run had errors"
  exit 1
fi

# Retention: delete <db>_nightly_*.dump older than RETENTION_DAYS, but always
# keep the newest MIN_KEEP of each database.
for DB in "${DBS[@]}"; do
  { ls -1t "$BACKUP_DIR/${DB}_nightly_"*.dump 2>/dev/null || true; } | tail -n +"$((MIN_KEEP + 1))" |
  while read -r f; do
    if [ -n "$(find "$f" -maxdepth 0 -mtime +"$((RETENTION_DAYS - 1))")" ]; then
      rm -f "$f"
      log "pruned $f"
    fi
  done
done

log "done"
