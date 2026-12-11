#!/bin/sh
# Nightly database backups for the bundled Postgres (the `backup` service in docker-compose.yml runs this).
# Writes a compressed pg_dump to /backups every BACKUP_EVERY_HOURS (24), keeps the newest BACKUP_KEEP (14), and
# checks each dump can be read back before counting it. Ship /backups off the server too (BACKUP_COPY_CMD, or your
# host's own snapshots): a backup on the same disk is lost with the disk.
#
# After every try it writes /backups/status.json (when the last good backup was, its size, whether the copy off the
# server worked, the last failure). The app reads it (BACKUP_STATUS_FILE) and alerts when backups stop, a copy fails or
# a dump comes out much smaller than the one before.
#
# Restore drill (do it before launch, on a throwaway database, never on the live one):
#   docker compose exec backup sh /restore-check.sh /backups/<file>.dump
set -eu
EVERY=$(( ${BACKUP_EVERY_HOURS:-24} * 3600 ))
KEEP=${BACKUP_KEEP:-14}
DIR=${BACKUP_DIR:-/backups}
mkdir -p "$DIR"
now() { date -u +%s; }
# status.json, written whole and then moved into place, so a reader never sees half of it
LAST_OK=0; LAST_FILE=""; LAST_BYTES=0; PREV_BYTES=0; COPY="none"; LAST_ERR_AT=0; LAST_ERR=""
if [ -f "$DIR/status.json" ]; then
  # carry the last good backup over a restart of this service (plain numbers and names only)
  LAST_OK=$(sed -n 's/.*"lastOk":\([0-9]*\).*/\1/p' "$DIR/status.json"); LAST_OK=${LAST_OK:-0}
  LAST_BYTES=$(sed -n 's/.*"bytes":\([0-9]*\).*/\1/p' "$DIR/status.json"); LAST_BYTES=${LAST_BYTES:-0}
  LAST_FILE=$(sed -n 's/.*"file":"\([A-Za-z0-9._/-]*\)".*/\1/p' "$DIR/status.json")
fi
status() {
  printf '{"lastOk":%s,"file":"%s","bytes":%s,"prevBytes":%s,"copy":"%s","lastErrorAt":%s,"lastError":"%s","everyHours":%s,"at":%s}\n' \
    "$LAST_OK" "$LAST_FILE" "$LAST_BYTES" "$PREV_BYTES" "$COPY" "$LAST_ERR_AT" "$LAST_ERR" "${BACKUP_EVERY_HOURS:-24}" "$(now)" > "$DIR/status.json.part"
  mv "$DIR/status.json.part" "$DIR/status.json"
}
while true; do
  f="$DIR/soldunk-$(date -u +%Y%m%dT%H%M%SZ).dump"
  if pg_dump --format=custom --compress=6 --no-owner --file="$f.part" && pg_restore --list "$f.part" > /dev/null; then
    mv "$f.part" "$f"
    PREV_BYTES=$LAST_BYTES; LAST_BYTES=$(wc -c < "$f" | tr -d ' '); LAST_OK=$(now); LAST_FILE=$(basename "$f")
    echo "{\"t\":\"$(date -u +%FT%TZ)\",\"level\":\"info\",\"msg\":\"backup written\",\"file\":\"$f\",\"bytes\":$LAST_BYTES}"
    if [ -n "${BACKUP_COPY_CMD:-}" ]; then
      if sh -c "$BACKUP_COPY_CMD \"$f\""; then COPY="ok"; else COPY="failed"; echo "{\"level\":\"error\",\"msg\":\"backup copy failed\",\"file\":\"$f\"}"; fi
    else COPY="none"; fi
    ls -1t "$DIR"/soldunk-*.dump 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
  else
    rm -f "$f.part"
    LAST_ERR_AT=$(now); LAST_ERR="pg_dump or its check failed"
    echo "{\"t\":\"$(date -u +%FT%TZ)\",\"level\":\"error\",\"msg\":\"backup failed\"}"
  fi
  status
  if [ "${BACKUP_ONCE:-0}" = "1" ]; then exit 0; fi
  sleep "$EVERY"
done
