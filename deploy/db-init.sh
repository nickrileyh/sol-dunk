#!/bin/sh
# The database's two roles (launch prep rounds 107 and 165). The db service runs this once, when it first makes the
# database (an empty pgdata volume), as the superuser POSTGRES_USER.
#   soldunk_owner owns the database, its schema and (once scripts/migrate.mjs has run) its tables. Only the migrate
#     service connects as it, before the app starts.
#   soldunk_app is the role the app connects as. It owns nothing: migrate.mjs grants it the game's tables to read and
#     write, but on the ledger and the audit log only to add and read rows. So code that gets to run in the app can't
#     change or remove the money record, or switch off, replace or drop its add-only guard (security round 624).
# Neither can run programs on the database server (COPY ... TO PROGRAM), read or write its files, make roles or log in as
# anyone else. Mainnet refuses to start as a role that can. Backups still run as POSTGRES_USER (deploy/backup.sh).
# A database made before this script: docs/LAUNCH.md, "The app's database role", has the SQL to run once.
set -eu
: "${APP_DB_PASSWORD:?set APP_DB_PASSWORD in .env}"
: "${OWNER_DB_PASSWORD:?set OWNER_DB_PASSWORD in .env}"
: "${POSTGRES_DB:?}" "${POSTGRES_USER:?}"
[ "$APP_DB_PASSWORD" != "$OWNER_DB_PASSWORD" ] || { echo "OWNER_DB_PASSWORD must not be APP_DB_PASSWORD: the app would then be able to sign in as the owner"; exit 1; }
psql -v ON_ERROR_STOP=1 -q --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v pw="$APP_DB_PASSWORD" -v opw="$OWNER_DB_PASSWORD" -v db="$POSTGRES_DB" <<'SQL'
create role soldunk_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'opw';
create role soldunk_app login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'pw';
alter database :"db" owner to soldunk_owner;
alter schema public owner to soldunk_owner;
-- nobody else may connect or make tables here (the superuser still can, for backups); the app may connect
revoke all on database :"db" from public;
revoke all on schema public from public;
grant connect on database :"db" to soldunk_app;
SQL
echo "made the database's roles: soldunk_owner (owner of $POSTGRES_DB, for migrations) and soldunk_app (the app's, owns nothing; no other powers)"
