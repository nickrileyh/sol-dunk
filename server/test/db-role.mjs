// The app's own database role (launch prep round 107). The deploy kit's app connected as soldunk, the database's
// superuser, so any SQL a bug let through could run a shell command on the database server (COPY ... TO PROGRAM), read
// its files or make itself new roles. deploy/db-init.sh now makes soldunk_owner, which owns the database and its tables
// and runs the migrations (the migrate service, round 165), and soldunk_app, which owns nothing; the app connects as it,
// and on mainnet the server refuses to start as a role with any such power.
// Checks: the old setup (the superuser) is refused when refusing; the init script's role runs the migrations and a
// player's bet; it can't reach the shell, files or roles; a power granted to it (directly or through another role) is
// refused by name; mainnet's config refuses and other networks warn.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import nacl from 'tweetnacl';
import { openDb } from '../lib/db.mjs';
import { loadConfig } from '../lib/config.mjs';
import { testPostgres, bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const INIT = path.join(here, '..', '..', 'deploy', 'db-init.sh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, alert() {} };
const warned = [];
const watch = { ...quiet, warn(msg, f) { warned.push([msg, f]); } };

try {
  const pgs = await testPostgres();
  const admin = new URL(await pgs.createDb('postgres'));
  const urlFor = (user, pw, db) => `postgres://${user}:${pw}@${admin.host}/${db}`;
  const su = async (db, q) => { const c = new pg.Client({ connectionString: urlFor(admin.username, admin.password, db) }); await c.connect(); try { return (await c.query(q)).rows; } finally { await c.end(); } };

  // ---- the old setup: the app on the superuser
  await su('postgres', 'create database r_super');
  let err = null;
  try { const db = await openDb(urlFor(admin.username, admin.password, 'r_super'), quiet, { roleCheck: 'refuse' }); await db.pool.end(); } catch (e) { err = e; }
  check(err && /Refusing to start: the database role .* can do anything \(it is a superuser/.test(err.message), 'a server that must refuse won\'t start as the database\'s superuser: ' + (err ? err.message.slice(0, 120) : 'it started'));
  try { const db = await openDb(urlFor(admin.username, admin.password, 'r_super'), watch, { roleCheck: 'warn' }); await db.pool.end(); } catch (e) { check(false, 'warn mode starts: ' + e.message); }
  check(warned.some(([m, f]) => /can do more than it needs/.test(m) && f.can.some((x) => /superuser/.test(x))), 'and off mainnet it starts and says so');

  // ---- the deploy kit's init script, as the db service runs it on a new volume
  await su('postgres', 'create database r_app');
  const pw = crypto.randomBytes(16).toString('hex'), opw = crypto.randomBytes(16).toString('hex');
  const initEnv = { PATH: process.env.PATH, PGHOST: admin.hostname, PGPORT: admin.port, PGPASSWORD: admin.password, POSTGRES_USER: admin.username, POSTGRES_DB: 'r_app' };
  check(spawnSync('sh', [INIT], { encoding: 'utf8', env: { ...initEnv, APP_DB_PASSWORD: pw, OWNER_DB_PASSWORD: pw } }).status !== 0, 'deploy/db-init.sh refuses the same password for the owner and the app (round 165)');
  const run = spawnSync('sh', [INIT], { encoding: 'utf8', env: { ...initEnv, APP_DB_PASSWORD: pw, OWNER_DB_PASSWORD: opw } });
  check(run.status === 0 && /soldunk_owner .*soldunk_app/.test(run.stdout), 'deploy/db-init.sh makes the owner\'s and the app\'s roles: ' + run.status + ' ' + (run.stdout + run.stderr).slice(-300));
  check(spawnSync('sh', [INIT], { encoding: 'utf8', env: { PATH: process.env.PATH, POSTGRES_USER: 'x', POSTGRES_DB: 'y' } }).status !== 0, 'and refuses to run without APP_DB_PASSWORD');
  check(spawnSync('sh', [INIT], { encoding: 'utf8', env: { PATH: process.env.PATH, POSTGRES_USER: 'x', POSTGRES_DB: 'y', APP_DB_PASSWORD: pw } }).status !== 0, 'or without OWNER_DB_PASSWORD');
  for (const name of ['soldunk_app', 'soldunk_owner']) {
    const role = (await su('postgres', `select rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls from pg_roles where rolname = '${name}'`))[0];
    check(role && !role.rolsuper && !role.rolcreaterole && !role.rolcreatedb && !role.rolreplication && !role.rolbypassrls, name + ' has no powers: ' + JSON.stringify(role));
  }
  const APP = urlFor('soldunk_app', pw, 'r_app'), OWNER = urlFor('soldunk_owner', opw, 'r_app');

  // the migrate service: scripts/migrate.mjs as the owner, refusing mode included; the owner owns what they make, and the
  // app's role starts a refusing server on them (round 165; before, the app's role owned the tables and ran the migrations)
  const mig = spawnSync(process.execPath, [path.join(here, '..', 'scripts', 'migrate.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, DATABASE_OWNER_URL: OWNER, APP_ROLE: 'soldunk_app', NETWORK: 'mainnet-beta' } });
  check(mig.status === 0 && /migrations done/.test(mig.stdout), 'the migrate service runs every migration as the owner, mainnet\'s checks included: ' + mig.status + ' ' + (mig.stdout + mig.stderr).slice(-300));
  const weak = spawnSync(process.execPath, [path.join(here, '..', 'scripts', 'migrate.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, DATABASE_OWNER_URL: urlFor('soldunk_owner', 'change-me', 'r_app'), NETWORK: 'mainnet-beta' } });
  check(weak.status !== 0 && /example's or guessable/.test(weak.stderr), 'on mainnet it refuses the example owner password: ' + (weak.stdout + weak.stderr).slice(-160));
  let db = null;
  try { db = await openDb(APP, watch, { roleCheck: 'refuse' }); } catch (e) { check(false, 'the app\'s role starts a refusing server: ' + e.message); }
  if (db) {
    check(true, 'the app\'s role starts a server that refuses a superuser');
    await db.pool.end();
  }
  const notOurs = await su('r_app', "select tablename, tableowner from pg_tables where schemaname = 'public' and tableowner <> 'soldunk_owner'");
  check(notOurs.length === 0 && (await su('r_app', "select count(*)::int n from pg_tables where schemaname = 'public'"))[0].n > 20, 'and the owner owns every table they made: ' + JSON.stringify(notOurs.slice(0, 3)));
  const as0 = async (url, q) => { const k = new pg.Client({ connectionString: url }); await k.connect(); try { await k.query(q); return 'ok'; } catch (e) { return e.message; } finally { await k.end(); } };
  check(/permission denied/.test(await as0(APP, 'delete from ledger')) && /must be owner/.test(await as0(APP, 'alter table ledger disable trigger ledger_add_only')), 'the app\'s role can\'t remove ledger rows or switch their guard off');

  // a whole server on it: a player signs in, gets test SOL and bets
  const srv = await bootServer({}, { dbUrl: APP });
  const c = apiClient(srv.url); await c.signIn(nacl.sign.keyPair());
  await c.api('/api/dev/faucet', { lamports: 1e9 });
  const r = await c.api('/api/run/start', { difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234' });
  check(r.status === 200 || !!r.runId, 'a player bets on a server connected as the app\'s role: ' + JSON.stringify(r).slice(0, 120));
  srv.kill(); await sleep(300);

  // what a bug's SQL could try as the app's role, and the superuser's could do
  const mdir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-role-')); fs.chmodSync(mdir, 0o777); // the database runs as its own OS user
  const marker = path.join(mdir, 'ran');
  const as = async (url, q) => { const k = new pg.Client({ connectionString: url }); await k.connect(); try { await k.query(q); return 'ok'; } catch (e) { return e.message; } finally { await k.end(); } };
  check(/permission denied|must be superuser|privilege/.test(await as(APP, `copy (select 1) to program 'touch ${marker}'`)) && !fs.existsSync(marker), 'the app\'s role can\'t run a shell command on the database server');
  check(/permission denied|must be superuser|privilege/.test(await as(APP, "select pg_read_file('PG_VERSION')")), 'or read its files');
  check(/permission denied|must be superuser|privilege/i.test(await as(APP, "create role sneaky login superuser password 'x'")), 'or make a role');
  check(/permission denied|must be superuser|privilege/i.test(await as(APP, 'alter role soldunk_app superuser')), 'or make itself a superuser');
  check(await as(urlFor(admin.username, admin.password, 'r_app'), 'select count(*) from users') === 'ok', 'the superuser still reads the app\'s tables (backups run as it)');
  check(await as(urlFor(admin.username, admin.password, 'r_super'), `copy (select 1) to program 'touch ${marker}'`) === 'ok' && fs.existsSync(marker), 'whereas the superuser the app used to connect as runs it');
  fs.rmSync(mdir, { recursive: true, force: true });

  // a power granted later, directly or through another role, is refused by name
  await su('postgres', 'grant pg_execute_server_program to soldunk_app');
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /run programs on the database server \(pg_execute_server_program\)/.test(err.message), 'a role that may run programs on the server is refused: ' + (err ? err.message.slice(0, 160) : 'it started'));
  await su('postgres', 'revoke pg_execute_server_program from soldunk_app');
  await su('postgres', 'create role filers nologin; grant pg_read_server_files to filers; grant filers to soldunk_app');
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /read the database server's files \(pg_read_server_files\)/.test(err.message), 'and one that reads its files through another role');
  await su('postgres', 'revoke filers from soldunk_app; alter role soldunk_app createrole');
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /make and change roles \(CREATEROLE\)/.test(err.message), 'and one that may make roles');
  await su('postgres', 'alter role soldunk_app nocreaterole');
  // a superuser it may become with SET ROLE (security round 253): no power shows on soldunk_app itself, yet one SET ROLE
  // ran a shell command on the database server
  await su('postgres', 'create role boss nologin superuser; create role middle nologin; grant boss to middle; grant middle to soldunk_app');
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /become boss \(SET ROLE\), which is a superuser/.test(err.message), 'and one that may become a superuser through another role: ' + (err ? err.message.slice(0, 160) : 'it started'));
  await su('postgres', 'revoke middle from soldunk_app; create role keeper nologin createrole; grant keeper to soldunk_app');
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /become keeper \(SET ROLE\), which may make and change roles/.test(err.message), 'or one that may make roles');
  await su('postgres', 'revoke keeper from soldunk_app');
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(!err, 'with the powers taken back it starts again');

  // ---- mainnet refuses, other networks warn; the deploy kit connects the app as soldunk_app with a password of its own
  check(loadConfig({ NETWORK: 'mainnet-beta' }).CFG.dbRoleCheck === 'refuse' && loadConfig({ NETWORK: 'devnet' }).CFG.dbRoleCheck === 'warn', 'mainnet refuses a powerful role, devnet warns');
  check(loadConfig({ NETWORK: 'mainnet-beta', DATABASE_URL: 'postgres://soldunk_app:change-me@db:5432/soldunk' }).errors.some((e) => /example's or guessable/.test(e)), 'the example APP_DB_PASSWORD is refused on mainnet');
  const compose = fs.readFileSync(path.join(here, '..', '..', 'deploy', 'docker-compose.yml'), 'utf8');
  check(/condition: service_completed_successfully/.test(compose) && /DATABASE_OWNER_URL: postgres:\/\/soldunk_owner:/.test(compose) && /scripts\/migrate\.mjs/.test(compose) && /OWNER_DB_PASSWORD: ""/.test(compose), 'docker-compose runs the migrate service as the owner before the app, and blanks the owner\'s password in the app');
  check(/DATABASE_URL: \$\{DATABASE_URL:-postgres:\/\/soldunk_app:\$\{APP_DB_PASSWORD\}@db/.test(compose) && /db-init\.sh:\/docker-entrypoint-initdb\.d\//.test(compose), 'docker-compose runs the init script and connects the app as soldunk_app');
  check(/^APP_DB_PASSWORD=/m.test(fs.readFileSync(path.join(here, '..', '..', 'deploy', '.env.example'), 'utf8')) && /^OWNER_DB_PASSWORD=/m.test(fs.readFileSync(path.join(here, '..', '..', 'deploy', '.env.example'), 'utf8')), 'and .env.example has APP_DB_PASSWORD and OWNER_DB_PASSWORD');
  check((fs.statSync(INIT).mode & 0o111) !== 0, 'the init script is executable (the db image runs it rather than sourcing it)');
} catch (e) {
  check(false, 'db role: ' + (e.stack || e));
} finally {
  await stopAll();
}
if (failed()) { console.log('db role: FAILED'); process.exit(1); }
console.log('db role: all checks passed');
process.exit(failed() ? 1 : 0);
