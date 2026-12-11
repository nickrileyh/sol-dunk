#!/bin/sh
# Restore drill: loads a backup into a scratch database next to the live one, checks every balance equals the sum
# of its ledger lines, prints the totals, then drops the scratch database. Never touches the live database.
#   docker compose exec backup sh /restore-check.sh /backups/soldunk-<time>.dump
set -eu
f=${1:?usage: restore-check.sh <dump file>}
db="restore_check_$(date +%s)"
createdb "$db"
trap 'dropdb --if-exists "$db"' EXIT
pg_restore --no-owner --dbname="$db" "$f"
psql -v ON_ERROR_STOP=1 -d "$db" -At <<'SQL'
select 'users ' || count(*) || ', balances ' || coalesce(sum(balance), 0) || ' lamports' from users;
select 'deposits ' || count(*) || ', withdrawals ' || (select count(*) from withdrawals) from deposits;
SQL
bad=$(psql -v ON_ERROR_STOP=1 -d "$db" -At -c "select count(*) from users u left join (select address, sum(delta) s from ledger group by address) l using (address) where u.balance <> coalesce(l.s, 0)")
if [ "$bad" != "0" ]; then echo "LEDGER MISMATCH for $bad account(s): this backup's balances don't match its ledger. Restore drill FAILED"; exit 1; fi
echo "ledger-check ok: every balance equals its ledger"
# the running total of what's owed (server migration 3), when the backup has one, must equal a full count
has=$(psql -v ON_ERROR_STOP=1 -d "$db" -At -c "select count(*) from pg_tables where tablename = 'owed_base'")
if [ "$has" = "1" ]; then
  off=$(psql -v ON_ERROR_STOP=1 -d "$db" -At -c "select count(*) from (select (select balances from owed_base) + coalesce((select sum(balances) from owed_deltas), 0) as t) x where t <> (select coalesce(sum(balance), 0) from users)")
  if [ "$off" != "0" ]; then echo "OWED TOTAL MISMATCH: the running total of balances doesn't match the accounts. Restore drill FAILED"; exit 1; fi
  echo "owed total ok: the running total matches the accounts"
fi
echo "restore drill passed for $f"
