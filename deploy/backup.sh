#!/bin/sh
# Nightly database backups for the bundled Postgres (the `backup` service in docker-compose.yml runs this).
# Writes a compressed pg_dump to /backups every BACKUP_EVERY_HOURS (24), keeps the newest BACKUP_KEEP (14), and
# checks each dump can be read back before counting it. Ship /backups off the server too (BACKUP_COPY_CMD, or your
# host's own snapshots): a backup on the same disk is lost with the disk.
#
# Restore drill (do it before launch, on a throwaway database, never on the live one):
#   docker compose exec backup sh /restore-check.sh /backups/<file>.dump
set -eu
EVERY=$(( ${BACKUP_EVERY_HOURS:-24} * 3600 ))
KEEP=${BACKUP_KEEP:-14}
mkdir -p /backups
while true; do
  f="/backups/soldunk-$(date -u +%Y%m%dT%H%M%SZ).dump"
  if pg_dump --format=custom --compress=6 --no-owner --file="$f.part" && pg_restore --list "$f.part" > /dev/null; then
    mv "$f.part" "$f"
    echo "{\"t\":\"$(date -u +%FT%TZ)\",\"level\":\"info\",\"msg\":\"backup written\",\"file\":\"$f\",\"bytes\":$(wc -c < "$f")}"
    if [ -n "${BACKUP_COPY_CMD:-}" ]; then sh -c "$BACKUP_COPY_CMD \"$f\"" || echo "{\"level\":\"error\",\"msg\":\"backup copy failed\",\"file\":\"$f\"}"; fi
    ls -1t /backups/soldunk-*.dump 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
  else
    rm -f "$f.part"
    echo "{\"t\":\"$(date -u +%FT%TZ)\",\"level\":\"error\",\"msg\":\"backup failed\"}"
  fi
  sleep "$EVERY"
done
