// The tables belong to an owner role that only scripts/migrate.mjs connects as (security round 624, launch prep round
// 164). The app connects as a role that reads and writes the game's tables but may only add and read ledger and audit
// rows, and can't switch off, replace or drop their add-only guard (migration 16), since only a table's owner can. A
// server connected as that role runs no migrations: it checks they have all run, and refuses to start if not.
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import pg from 'pg';
import nacl from 'tweetnacl';
import { openDb } from '../lib/db.mjs';
import { testPostgres, bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const quiet = { info() {}, warn() {}, error() {}, debug() {}, alert() {} };
const warned = [];
const watch = { ...quiet, warn(msg) { warned.push(msg); } };
try {
  const pgs = await testPostgres();
  const admin = new URL(await pgs.createDb('postgres'));
  const urlFor = (user, pw, db) => `postgres://${user}:${pw}@${admin.host}/${db}`;
  const su = async (db, q) => { const c = new pg.Client({ connectionString: urlFor(admin.username, admin.password, db) }); await c.connect(); try { return (await c.query(q)).rows; } finally { await c.end(); } };
  const opw = crypto.randomBytes(12).toString('hex'), apw = crypto.randomBytes(12).toString('hex');
  await su('postgres', 'create database r_split');
  await su('postgres', `create role split_owner login nosuperuser nocreatedb nocreaterole password '${opw}'; create role split_app login nosuperuser nocreatedb nocreaterole password '${apw}'`);
  await su('postgres', 'alter database r_split owner to split_owner; revoke all on database r_split from public; grant connect on database r_split to split_app');
  await su('r_split', 'alter schema public owner to split_owner; revoke all on schema public from public');
  const OWNER = urlFor('split_owner', opw, 'r_split'), APP = urlFor('split_app', apw, 'r_split');

  // before the migrations: the app's role can't run them, and says how
  let err = null;
  try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /migrations of this release haven't run/.test(err.message) && /scripts\/migrate\.mjs/.test(err.message), 'the app role refuses to start before the migrations have run: ' + (err ? err.message.slice(0, 140) : 'it started'));

  // scripts/migrate.mjs as the app's role is refused; as the owner, it migrates and sets the grants
  const mig = (env) => spawnSync(process.execPath, [path.join(here, '..', 'scripts', 'migrate.mjs')], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  const bad = mig({ DATABASE_OWNER_URL: APP, APP_ROLE: 'split_app' });
  check(bad.status !== 0, 'migrate.mjs pointed at the app role fails: ' + (bad.stdout + bad.stderr).slice(-160));
  const m = mig({ DATABASE_OWNER_URL: OWNER, APP_ROLE: 'split_app' });
  check(m.status === 0 && /migrations done/.test(m.stdout), 'migrate.mjs as the owner runs them and sets the app role\'s grants: ' + (m.stdout + m.stderr).slice(-200));
  check(mig({ DATABASE_OWNER_URL: OWNER, APP_ROLE: 'split_app' }).status === 0, 'and runs again with nothing left to do');
  const owners = await su('r_split', "select distinct tableowner from pg_tables where schemaname = 'public'");
  check(owners.length === 1 && owners[0].tableowner === 'split_owner', 'every table belongs to the owner: ' + JSON.stringify(owners));

  // the app's role starts, and plays
  let db = null;
  try { db = await openDb(APP, watch, { roleCheck: 'refuse' }); } catch (e) { check(false, 'the app role starts once the migrations have run: ' + e.message); }
  if (db) { check(!warned.some((w) => /connects as the owner of its tables/.test(w)), 'with no warning about owning its tables'); await db.pool.end(); }
  const srv = await bootServer({}, { dbUrl: APP });
  const c = apiClient(srv.url); await c.signIn(nacl.sign.keyPair());
  check((await c.api('/api/dev/faucet', { lamports: 1e9 })).balance === 1e9 || (await c.api('/api/me')).balance === 1e9, 'a player gets test SOL on a server connected as the app role (a ledger line added)');
  const r = await c.api('/api/run/start', { difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234' });
  check(!!r.runId, 'and bets: ' + JSON.stringify(r).slice(0, 120));
  srv.kill();

  // what code running as the app could try on the ledger and the audit log
  const as = async (q) => { const k = new pg.Client({ connectionString: APP }); await k.connect(); try { await k.query(q); return 'ok'; } catch (e) { return e.message; } finally { await k.end(); } };
  check(/permission denied/.test(await as('update ledger set delta = 0 where true')), 'the app role can\'t change a ledger row (refused by the grants, before the guard)');
  check(/permission denied/.test(await as('delete from audit where true')), 'or remove an audit row');
  check(/permission denied/.test(await as('truncate ledger')), 'or empty the ledger');
  check(/must be owner/.test(await as('alter table ledger disable trigger ledger_add_only')), 'or switch the guard off');
  check(/must be owner|permission denied/.test(await as("create or replace function soldunk_add_only() returns trigger language plpgsql as $$ begin return old; end $$")), 'or replace its function');
  check(/must be owner/.test(await as('drop trigger ledger_add_only on ledger')), 'or drop it');
  check(/permission denied/.test(await as('create table sneaky (x int)')), 'or make tables');
  check(await as('select count(*) from ledger') === 'ok' && await as(`insert into audit (actor, action) values ('test', 'test.row')`) === 'ok', 'it still reads the ledger and adds audit rows');

  // a release with a migration that hasn't run: the app role refuses to start
  await su('r_split', `delete from schema_migrations where v = (select max(v) from schema_migrations)`);
  err = null; try { const d = await openDb(APP, quiet, { roleCheck: 'refuse' }); await d.pool.end(); } catch (e) { err = e; }
  check(err && /haven't run/.test(err.message), 'with one migration not run, the app role refuses to start: ' + (err ? err.message.slice(0, 100) : 'it started'));

  // a database from before the split, owned by the app's role (launch prep round 165): docs/LAUNCH.md's SQL, then the
  // migrate service, leaves the tables with the owner and the app with the grants
  const doc = (await import('node:fs')).readFileSync(path.join(here, '..', '..', 'docs', 'LAUNCH.md'), 'utf8');
  check(/reassign owned by soldunk_app to soldunk_owner; grant connect on database soldunk to soldunk_app;/.test(doc), 'docs/LAUNCH.md has the SQL that hands an older database to the owner');
  const cpw = crypto.randomBytes(12).toString('hex'), copw = crypto.randomBytes(12).toString('hex');
  await su('postgres', `create role conv_app login nosuperuser nocreatedb nocreaterole password '${cpw}'`);
  await su('postgres', 'create database r_conv owner conv_app');
  await su('postgres', 'revoke all on database r_conv from public');
  await su('r_conv', 'alter schema public owner to conv_app; revoke all on schema public from public');
  const CAPP = urlFor('conv_app', cpw, 'r_conv');
  { const d = await openDb(CAPP, quiet, {}); await d.pool.end(); }  // as before the split: the app's role runs the migrations
  await su('postgres', `create role conv_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password '${copw}'`);
  await su('r_conv', 'reassign owned by conv_app to conv_owner; grant connect on database r_conv to conv_app');
  const cm = mig({ DATABASE_OWNER_URL: urlFor('conv_owner', copw, 'r_conv'), APP_ROLE: 'conv_app' });
  check(cm.status === 0, 'after the SQL, the migrate service runs on the older database: ' + (cm.stdout + cm.stderr).slice(-160));
  const cown = await su('r_conv', "select distinct tableowner from pg_tables where schemaname = 'public'");
  check(cown.length === 1 && cown[0].tableowner === 'conv_owner', 'its tables now belong to the owner: ' + JSON.stringify(cown));
  warned.length = 0;
  try { const d = await openDb(CAPP, watch, { roleCheck: 'refuse' }); await d.pool.end(); check(!warned.some((w) => /connects as the owner/.test(w)), 'the app\'s role starts on it, no longer the owner'); } catch (e) { check(false, 'the app\'s role starts on the converted database: ' + e.message); }
  const cas = async (q) => { const k = new pg.Client({ connectionString: CAPP }); await k.connect(); try { await k.query(q); return 'ok'; } catch (e) { return e.message; } finally { await k.end(); } };
  check(/permission denied/.test(await cas('delete from ledger')) && /must be owner/.test(await cas('alter table ledger disable trigger ledger_add_only')) && await cas('select count(*) from users') === 'ok', 'and can no longer remove ledger rows or switch their guard off, but still reads');

  // the owner itself on mainnet: a warning to split the roles
  await su('postgres', `create role own_only login nosuperuser password '${opw}'`); await su('postgres', 'create database r_own owner own_only');
  await su('r_own', 'alter schema public owner to own_only');
  warned.length = 0;
  const d3 = await openDb(urlFor('own_only', opw, 'r_own'), watch, { roleCheck: 'refuse' }); await d3.pool.end();
  check(warned.some((w) => /connects as the owner of its tables/.test(w)), 'a mainnet server connected as the owner of its tables warns: ' + JSON.stringify(warned).slice(0, 160));
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed() || process.exitCode) console.log(`owner split: ${failed()} check(s) failed`); else console.log('owner split: all checks passed');
process.exit(failed() || process.exitCode ? 1 : 0);
