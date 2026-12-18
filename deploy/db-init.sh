#!/bin/sh
# The app's own database role (launch prep round 107). The db service runs this once, when it first makes the database
# (an empty pgdata volume), as the superuser POSTGRES_USER. The app connects as soldunk_app, which owns the database and
# its tables and nothing more: it can't run programs on the database server (COPY ... TO PROGRAM), read or write its
# files, make roles or log in as anyone else. As the superuser, any SQL a bug let through could have done all of that.
# Mainnet refuses to start as a role that can. Backups still run as POSTGRES_USER (deploy/backup.sh).
# A database made before this script: docs/LAUNCH.md, "The app's database role", has the SQL to run once.
set -eu
: "${APP_DB_PASSWORD:?set APP_DB_PASSWORD in .env}"
: "${POSTGRES_DB:?}" "${POSTGRES_USER:?}"
psql -v ON_ERROR_STOP=1 -q --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -v pw="$APP_DB_PASSWORD" -v db="$POSTGRES_DB" <<'SQL'
create role soldunk_app login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password :'pw';
alter database :"db" owner to soldunk_app;
alter schema public owner to soldunk_app;
-- nobody else may connect or make tables here (the superuser still can, for backups)
revoke all on database :"db" from public;
revoke all on schema public from public;
SQL
echo "made the app's database role soldunk_app (owner of $POSTGRES_DB, no other powers)"
