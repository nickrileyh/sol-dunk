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
# With BACKUP_ENCRYPT_KEY (a GnuPG public key file), each dump is also encrypted to that key, and only the encrypted
# copy (<dump>.gpg) is handed to BACKUP_COPY_CMD: a leaked bucket or a stolen copy holds no wallet addresses, balances
# or IPs. Keep the matching private key off the server (it isn't needed to back up, only to restore). If the
# encryption fails, nothing is copied and the copy counts as failed, so the app alerts.
#
# Restore drill (do it before launch, on a throwaway database, never on the live one):
#   docker compose exec backup sh /restore-check.sh /backups/<file>.dump
set -eu
# Dumps hold every wallet address, balance and sign-in IP: only their owner (the backup service's root) reads them.
# The folder can be passed through but not listed, so the app (uid 1000, mounted read-only) still reads status.json by
# name and the free disk space, but neither it nor any other user on the host reads a dump (round 114; before, every
# dump was world-readable on the host and in the app's container).
umask 077
EVERY=$(( ${BACKUP_EVERY_HOURS:-24} * 3600 ))
KEEP=${BACKUP_KEEP:-14}
DIR=${BACKUP_DIR:-/backups}
mkdir -p "$DIR"
chmod 711 "$DIR" 2>/dev/null || echo "{\"level\":\"warn\",\"msg\":\"backup folder permissions can't be set: give it to root (chown root $DIR) so dumps stay private\"}"
# dumps written before this (world-readable) are closed up too
for old in "$DIR"/soldunk-*.dump "$DIR"/soldunk-*.dump.gpg; do [ -f "$old" ] && chmod 600 "$old"; done 2>/dev/null || true
now() { date -u +%s; }
# status.json, written whole and then moved into place, so a reader never sees half of it
LAST_OK=0; LAST_FILE=""; LAST_BYTES=0; PREV_BYTES=0; COPY="none"; LAST_ERR_AT=0; LAST_ERR=""; ENC=false
KEY=${BACKUP_ENCRYPT_KEY:-}
# the longest a copy off the server may take: a copy that never returns (a stalled network, a prompt nobody answers)
# would otherwise stop every later backup and leave status.json saying nothing (security round 316)
COPY_LIMIT=${BACKUP_COPY_TIMEOUT_SECONDS:-3600}
case "$COPY_LIMIT" in ''|*[!0-9]*|0) echo "{\"level\":\"warn\",\"msg\":\"BACKUP_COPY_TIMEOUT_SECONDS must be a whole number of seconds above 0; using 3600\"}"; COPY_LIMIT=3600;; esac
# the dump encrypted to the public key in $KEY, as $1.gpg; fails unless the result really is an encrypted file
encrypt() {
  g=$(mktemp -d); chmod 700 "$g"
  if GNUPGHOME="$g" gpg --batch --yes --quiet --no-tty --trust-model always --recipient-file "$KEY" --output "$1.gpg.part" --encrypt "$1" \
    && GNUPGHOME="$g" gpg --batch --quiet --no-tty --list-packets "$1.gpg.part" 2>/dev/null | grep -q '^:pubkey enc packet'; then
    mv "$1.gpg.part" "$1.gpg"; rm -rf "$g"; return 0
  fi
  rm -f "$1.gpg.part"; rm -rf "$g"; return 1
}
if [ -f "$DIR/status.json" ]; then
  # carry the last good backup over a restart of this service (plain numbers and names only)
  LAST_OK=$(sed -n 's/.*"lastOk":\([0-9]*\).*/\1/p' "$DIR/status.json"); LAST_OK=${LAST_OK:-0}
  LAST_BYTES=$(sed -n 's/.*"bytes":\([0-9]*\).*/\1/p' "$DIR/status.json"); LAST_BYTES=${LAST_BYTES:-0}
  LAST_FILE=$(sed -n 's/.*"file":"\([A-Za-z0-9._/-]*\)".*/\1/p' "$DIR/status.json")
fi
status() {
  printf '{"lastOk":%s,"file":"%s","bytes":%s,"prevBytes":%s,"copy":"%s","lastErrorAt":%s,"lastError":"%s","everyHours":%s,"at":%s,"encrypted":%s}\n' \
    "$LAST_OK" "$LAST_FILE" "$LAST_BYTES" "$PREV_BYTES" "$COPY" "$LAST_ERR_AT" "$LAST_ERR" "${BACKUP_EVERY_HOURS:-24}" "$(now)" "$ENC" > "$DIR/status.json.part"
  chmod 644 "$DIR/status.json.part"   # the one file the app reads (BACKUP_STATUS_FILE): times, sizes and names only
  mv "$DIR/status.json.part" "$DIR/status.json"
}
while true; do
  f="$DIR/soldunk-$(date -u +%Y%m%dT%H%M%SZ).dump"
  if pg_dump --format=custom --compress=6 --no-owner --file="$f.part" && pg_restore --list "$f.part" > /dev/null; then
    mv "$f.part" "$f"
    PREV_BYTES=$LAST_BYTES; LAST_BYTES=$(wc -c < "$f" | tr -d ' '); LAST_OK=$(now); LAST_FILE=$(basename "$f")
    # its sha256, for the operator to note somewhere off this server: restore.sh loads only a backup whose sha256 you give it
    SUM=$(sha256sum "$f" | cut -d' ' -f1)
    echo "{\"t\":\"$(date -u +%FT%TZ)\",\"level\":\"info\",\"msg\":\"backup written\",\"file\":\"$f\",\"bytes\":$LAST_BYTES,\"sha256\":\"$SUM\"}"
    out="$f"; ENC=false
    if [ -n "$KEY" ]; then
      if encrypt "$f"; then out="$f.gpg"; ENC=true
      else out=""; LAST_ERR_AT=$(now); LAST_ERR="encrypting the dump failed (BACKUP_ENCRYPT_KEY)"; echo "{\"level\":\"error\",\"msg\":\"backup encryption failed\",\"file\":\"$f\"}"; fi
    fi
    if [ -n "${BACKUP_COPY_CMD:-}" ]; then
      # never hand over the plain dump when encryption was asked for and failed
      # the new backup is recorded before the copy starts, so the app sees it even while the copy runs
      COPY="copying"; status
      if [ -n "$out" ] && timeout -k 30 "$COPY_LIMIT" sh -c "$BACKUP_COPY_CMD \"$out\""; then COPY="ok"; else COPY="failed"; echo "{\"level\":\"error\",\"msg\":\"backup copy failed or ran past BACKUP_COPY_TIMEOUT_SECONDS\",\"file\":\"$f\"}"; fi
    else COPY="none"; fi
    ls -1t "$DIR"/soldunk-*.dump 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
    ls -1t "$DIR"/soldunk-*.dump.gpg 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
  else
    rm -f "$f.part"
    LAST_ERR_AT=$(now); LAST_ERR="pg_dump or its check failed"
    echo "{\"t\":\"$(date -u +%FT%TZ)\",\"level\":\"error\",\"msg\":\"backup failed\"}"
  fi
  status
  if [ "${BACKUP_ONCE:-0}" = "1" ]; then exit 0; fi
  sleep "$EVERY"
done
