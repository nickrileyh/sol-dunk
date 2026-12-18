#!/bin/sh
# Restore drill: loads a backup into a scratch database next to the live one, checks every balance equals the sum
# of its ledger lines, prints the totals, then drops the scratch database. Never touches the live database.
#   docker compose exec backup sh /restore-check.sh /backups/soldunk-<time>.dump
set -eu
f=${1:?usage: restore-check.sh <dump file>}
db="restore_check_$(date +%s)"
# A backup file is a list of SQL statements that pg_restore runs as they are, so one that someone changed (a copy
# off the server, or a file put in ./backups) could run a shell command on the database server if it were loaded as
# the database's superuser (security round 237). Encrypting to the public key doesn't stop that: anyone can make one.
# So the drill makes a throwaway role that can only own the scratch database, logs in as it (a SET ROLE alone is no
# wall: the file could just RESET it) and loads and checks the backup as it. The role and the database go at the end.
role="$db"
pw=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
as_role() { PGUSER="$role" PGPASSWORD="$pw" "$@"; }
trap 'dropdb --if-exists "$db"; psql -q -d postgres -c "drop role if exists \"$role\""' EXIT
psql -q -v ON_ERROR_STOP=1 -d postgres <<SQL
create role "$role" login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password '$pw';
SQL
createdb --owner="$role" "$db"
as_role pg_restore --no-owner --no-privileges --dbname="$db" "$f"
as_role psql -v ON_ERROR_STOP=1 -d "$db" -At <<'SQL'
select 'users ' || count(*) || ', balances ' || coalesce(sum(balance), 0) || ' lamports' from users;
select 'deposits ' || count(*) || ', withdrawals ' || (select count(*) from withdrawals) from deposits;
SQL
bad=$(as_role psql -v ON_ERROR_STOP=1 -d "$db" -At -c "select count(*) from users u left join (select address, sum(delta) s from ledger group by address) l using (address) where u.balance <> coalesce(l.s, 0)")
if [ "$bad" != "0" ]; then echo "LEDGER MISMATCH for $bad account(s): this backup's balances don't match its ledger. Restore drill FAILED"; exit 1; fi
echo "ledger-check ok: every balance equals its ledger"
# the running total of what's owed (server migration 4), when the backup has one, must equal a full count
has=$(as_role psql -v ON_ERROR_STOP=1 -d "$db" -At -c "select count(*) from pg_tables where tablename = 'owed_base'")
if [ "$has" = "1" ]; then
  off=$(as_role psql -v ON_ERROR_STOP=1 -d "$db" -At -c "select count(*) from (select (select balances from owed_base) + coalesce((select sum(balances) from owed_deltas), 0) as t) x where t <> (select coalesce(sum(balance), 0) from users)")
  if [ "$off" != "0" ]; then echo "OWED TOTAL MISMATCH: the running total of balances doesn't match the accounts. Restore drill FAILED"; exit 1; fi
  echo "owed total ok: the running total matches the accounts"
fi
echo "restore drill passed for $f"
