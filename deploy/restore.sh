#!/bin/sh
# Restore the database from a backup, for real (launch prep round 108). Stop the app first:
#   docker compose stop app
#   docker compose exec backup sh /restore.sh /backups/soldunk-<time>.dump <sha256 you noted when the backup was made>
#   docker compose start app
# It loads the backup into a new database as the tables' owner (OWNER_ROLE, soldunk_owner), never as the superuser, so a
# changed backup can't run a command on the database server (security round 237), and the tables it makes belong to the
# owner, as the migrate service left the live ones (loaded as the superuser, nobody but the superuser could change them).
# Then it grants the app's role (APP_ROLE, soldunk_app) what scripts/migrate.mjs does: the game's tables to read and
# write, and on the ledger and the audit log only to add and read rows (launch prep round 165). It refuses a file
# whose sha256 isn't the one you give (anyone can write a backup: encrypting to the public key doesn't stop that), and
# a database the app is still connected to. Only once every balance matches its ledger does the restored database take
# the live one's name; the live one is kept beside it as <name>_before_<time>, so nothing is lost if it was a mistake.
# On start the server then reads the hot wallet's history and pauses withdrawals until `admin behind` is accounted for.
set -eu
f=${1:?usage: restore.sh <dump file> <its sha256>}
want=${2:?usage: restore.sh <dump file> <its sha256> (the one noted when the backup was made)}
live=${PGDATABASE:?set PGDATABASE (the live database)}
app=${APP_ROLE:-soldunk_app}
owner=${OWNER_ROLE:-soldunk_owner}
: "${OWNER_DB_PASSWORD:?set OWNER_DB_PASSWORD (the tables' owner's password)}"
# The file is read once, into a folder only this script can read, and that copy is both checked and restored: whoever
# can write the backups folder could otherwise swap the file between the check and the restore (security round 251).
[ -f "$f" ] || { echo "REFUSED: no file $f"; exit 1; }
# the copy goes in RESTORE_WORK (a volume on disk in deploy/docker-compose.yml), not the backup service's /tmp, which is
# 64 MB of memory: a backup past about 150,000 runs didn't fit there and the restore failed (security round 292). And it
# is refused up front, saying why, when the copy can't fit where it goes
base=${RESTORE_WORK:-${TMPDIR:-/tmp}}
need=$(wc -c < "$f")
free=$(df -Pk "$base" | awk 'NR == 2 { print $4 * 1024 }')
if [ "$need" -ge "${free:-0}" ]; then echo "REFUSED: the backup is $need bytes and $base has only ${free:-0} free. Free some space there or set RESTORE_WORK to a folder with room."; exit 1; fi
work=$(mktemp -d -p "$base")
chmod 700 "$work"
cleanup() { rm -f "$work/backup.dump"; rmdir "$work" 2>/dev/null || true; }
trap cleanup EXIT
cp -- "$f" "$work/backup.dump"
got=$(sha256sum "$work/backup.dump" | cut -d' ' -f1)
if [ "$got" != "$want" ]; then echo "REFUSED: $f has sha256 $got, not the $want you gave. Restore only a backup you made and noted."; exit 1; fi
su_sql() { psql -v ON_ERROR_STOP=1 -qAt -d postgres "$@"; }
as_owner() { PGUSER="$owner" PGPASSWORD="$OWNER_DB_PASSWORD" "$@"; }
# the backup is loaded as this role, so it may have no way to the server's shell or files either: not a superuser, and
# no superuser, role-maker, REPLICATION or server-file role it can become with SET ROLE, directly or through another (a
# backup is SQL, and one SET ROLE in it ran a shell command as the superuser it was granted: security round 254)
for role in "$owner" "$app"; do
ok=$(su_sql -c "select count(*) from pg_roles r where r.rolname = '$role' and not r.rolsuper and not r.rolcreaterole and not r.rolreplication
  and not exists (select 1 from pg_roles b where b.oid <> r.oid and pg_has_role(r.oid, b.oid, 'member')
    and (b.rolsuper or b.rolcreaterole or b.rolreplication or b.rolname in ('pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files')))")
if [ "$ok" != "1" ]; then echo "REFUSED: no role $role with no powers: it must not be a superuser, make roles, or be able to become a role that can (deploy/db-init.sh makes it; docs/LAUNCH.md has the SQL)"; exit 1; fi
done
# the app's role must not be able to become the owner either, or it could change the ledger after all
if [ "$(su_sql -c "select pg_has_role('$app', '$owner', 'member')")" != "f" ]; then echo "REFUSED: $app can become $owner, so it could change or remove ledger rows. Revoke that (revoke $owner from $app)."; exit 1; fi
busy=$(su_sql -c "select count(*) from pg_stat_activity where datname = '$live' and pid <> pg_backend_pid()")
if [ "$busy" != "0" ]; then echo "REFUSED: $busy connection(s) to $live are open. Stop the app first (docker compose stop app)."; exit 1; fi
t=$(date +%s)
new="${live}_restore_$t"
trap 'su_sql -c "drop database if exists \"$new\"" >/dev/null 2>&1 || true; cleanup' EXIT
createdb --owner="$owner" "$new"
# the owner owns the new database and its schema, as db-init.sh set up the live one; nobody else may connect but the app
psql -v ON_ERROR_STOP=1 -qAt -d "$new" -c "alter schema public owner to \"$owner\"" -c "revoke all on schema public from public"
su_sql -c "revoke all on database \"$new\" from public" -c "grant connect on database \"$new\" to \"$app\""
as_owner pg_restore --no-owner --no-privileges --exit-on-error --dbname="$new" "$work/backup.dump"
bad=$(as_owner psql -v ON_ERROR_STOP=1 -d "$new" -At -c "select count(*) from users u left join (select address, sum(delta) s from ledger group by address) l using (address) where u.balance <> coalesce(l.s, 0)")
if [ "$bad" != "0" ]; then echo "REFUSED: $bad account(s) in this backup don't match their ledger. The live database is untouched."; exit 1; fi
as_owner psql -v ON_ERROR_STOP=1 -d "$new" -At -c "select 'users ' || count(*) || ', balances ' || coalesce(sum(balance), 0) || ' lamports' from users"
# each player's next run seed (security round 675) may have been used, and shown to them when that run ended, after
# this backup was made: a player who knows the seed of their next run can pick a client seed for an easy course. Drop
# them all; each player gets a fresh one at their next start (security round 682)
as_owner psql -v ON_ERROR_STOP=1 -d "$new" -qAt -c "update users set doc = doc - 'seedNext' where doc ? 'seedNext'"
# what the app's role may do, as scripts/migrate.mjs grants it (grantApp in server/lib/db.mjs)
as_owner psql -v ON_ERROR_STOP=1 -d "$new" -qAt -c "grant usage on schema public to \"$app\"" \
  -c "grant select, insert, update, delete on all tables in schema public to \"$app\"" \
  -c "revoke update, delete, truncate, trigger, references on ledger, audit from \"$app\"" \
  -c "grant usage, select on all sequences in schema public to \"$app\"" \
  -c "grant execute on all functions in schema public to \"$app\""
busy=$(su_sql -c "select count(*) from pg_stat_activity where datname = '$live' and pid <> pg_backend_pid()")
if [ "$busy" != "0" ]; then echo "REFUSED: something connected to $live while restoring. Stop the app and run this again."; exit 1; fi
su_sql -c "alter database \"$live\" rename to \"${live}_before_$t\"" -c "alter database \"$new\" rename to \"$live\""
trap cleanup EXIT
echo "restored $f into $live (the database it replaced is kept as ${live}_before_$t). Start the app: it pauses withdrawals until 'admin behind' is accounted for."
