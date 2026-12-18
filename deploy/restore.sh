#!/bin/sh
# Restore the database from a backup, for real (launch prep round 108). Stop the app first:
#   docker compose stop app
#   docker compose exec backup sh /restore.sh /backups/soldunk-<time>.dump <sha256 you noted when the backup was made>
#   docker compose start app
# It loads the backup into a new database as the app's own role (APP_ROLE, soldunk_app), never as the superuser, so a
# changed backup can't run a command on the database server (security round 237), and the tables it makes belong to the
# role the app connects as (loaded as the superuser, the app couldn't read them and wouldn't start). It refuses a file
# whose sha256 isn't the one you give (anyone can write a backup: encrypting to the public key doesn't stop that), and
# a database the app is still connected to. Only once every balance matches its ledger does the restored database take
# the live one's name; the live one is kept beside it as <name>_before_<time>, so nothing is lost if it was a mistake.
# On start the server then reads the hot wallet's history and pauses withdrawals until `admin behind` is accounted for.
set -eu
f=${1:?usage: restore.sh <dump file> <its sha256>}
want=${2:?usage: restore.sh <dump file> <its sha256> (the one noted when the backup was made)}
live=${PGDATABASE:?set PGDATABASE (the live database)}
app=${APP_ROLE:-soldunk_app}
: "${APP_DB_PASSWORD:?set APP_DB_PASSWORD (the app role's password)}"
# The file is read once, into a folder only this script can read, and that copy is both checked and restored: whoever
# can write the backups folder could otherwise swap the file between the check and the restore (security round 251).
[ -f "$f" ] || { echo "REFUSED: no file $f"; exit 1; }
work=$(mktemp -d)
chmod 700 "$work"
cleanup() { rm -f "$work/backup.dump"; rmdir "$work" 2>/dev/null || true; }
trap cleanup EXIT
cp -- "$f" "$work/backup.dump"
got=$(sha256sum "$work/backup.dump" | cut -d' ' -f1)
if [ "$got" != "$want" ]; then echo "REFUSED: $f has sha256 $got, not the $want you gave. Restore only a backup you made and noted."; exit 1; fi
su_sql() { psql -v ON_ERROR_STOP=1 -qAt -d postgres "$@"; }
as_app() { PGUSER="$app" PGPASSWORD="$APP_DB_PASSWORD" "$@"; }
if [ "$(su_sql -c "select count(*) from pg_roles where rolname = '$app' and not rolsuper")" != "1" ]; then echo "REFUSED: no role $app that isn't a superuser (deploy/db-init.sh makes it; docs/LAUNCH.md has the SQL)"; exit 1; fi
busy=$(su_sql -c "select count(*) from pg_stat_activity where datname = '$live' and pid <> pg_backend_pid()")
if [ "$busy" != "0" ]; then echo "REFUSED: $busy connection(s) to $live are open. Stop the app first (docker compose stop app)."; exit 1; fi
t=$(date +%s)
new="${live}_restore_$t"
trap 'su_sql -c "drop database if exists \"$new\"" >/dev/null 2>&1 || true; cleanup' EXIT
createdb --owner="$app" "$new"
# the app's role owns the new database and its schema, as db-init.sh set up the live one; nobody else may connect
psql -v ON_ERROR_STOP=1 -qAt -d "$new" -c "alter schema public owner to \"$app\"" -c "revoke all on schema public from public"
su_sql -c "revoke all on database \"$new\" from public"
as_app pg_restore --no-owner --no-privileges --exit-on-error --dbname="$new" "$work/backup.dump"
bad=$(as_app psql -v ON_ERROR_STOP=1 -d "$new" -At -c "select count(*) from users u left join (select address, sum(delta) s from ledger group by address) l using (address) where u.balance <> coalesce(l.s, 0)")
if [ "$bad" != "0" ]; then echo "REFUSED: $bad account(s) in this backup don't match their ledger. The live database is untouched."; exit 1; fi
as_app psql -v ON_ERROR_STOP=1 -d "$new" -At -c "select 'users ' || count(*) || ', balances ' || coalesce(sum(balance), 0) || ' lamports' from users"
busy=$(su_sql -c "select count(*) from pg_stat_activity where datname = '$live' and pid <> pg_backend_pid()")
if [ "$busy" != "0" ]; then echo "REFUSED: something connected to $live while restoring. Stop the app and run this again."; exit 1; fi
su_sql -c "alter database \"$live\" rename to \"${live}_before_$t\"" -c "alter database \"$new\" rename to \"$live\""
trap cleanup EXIT
echo "restored $f into $live (the database it replaced is kept as ${live}_before_$t). Start the app: it pauses withdrawals until 'admin behind' is accounted for."
