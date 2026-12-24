// A real restore (deploy/restore.sh, launch prep round 108). Since round 107 the app connects as its own role,
// soldunk_app, which owns its tables and can do nothing else. The runbook's restore said only "restore the latest
// backup", and the way anyone would do that, pg_restore as the database's superuser, leaves every table owned by the
// superuser: the app can't read them and doesn't start, at the moment the game is already down. It would also run a
// changed backup's statements with the superuser's powers (security round 237). restore.sh loads the backup as the
// tables' owner (round 165; the app's role before) into a new database, grants the app's role what the migrate service does, refuses a file whose sha256 isn't the one the operator noted, a database the app is still
// connected to and a backup whose balances don't match its ledger, and only then swaps it in, keeping the old one.
// Needs PostgreSQL's server and client programs of one version (pg_config); without them this test is skipped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { bootServer, apiClient, stopAll, check, failed, skip } from './lib/harness.mjs';
import { freePort } from '../lib/devpg.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = process.env.RESTORE_SCRIPT || path.join(here, '..', '..', 'deploy', 'restore.sh');
const INIT = path.join(here, '..', '..', 'deploy', 'db-init.sh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bin = null;
try { bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim(); } catch { /* no PostgreSQL installed */ }
if (!bin || !fs.existsSync(path.join(bin, 'postgres')) || !fs.existsSync(path.join(bin, 'pg_restore'))) {
  skip('restore-real', 'no PostgreSQL server and client programs of one version here');
}
const root = process.getuid && process.getuid() === 0;
const asPg = (cmd, args, opts = {}) => (root ? ['runuser', ['-u', 'postgres', '--', cmd, ...args], opts] : [cmd, args, opts]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-real-'));
fs.chmodSync(tmp, 0o777);
const data = path.join(tmp, 'data'), marker = path.join(tmp, 'ran-a-shell-command');
const PW = 'app-' + crypto.randomBytes(6).toString('hex');
const OPW = 'own-' + crypto.randomBytes(6).toString('hex');
let pgProc = null, hold = null;
try {
  fs.mkdirSync(data); if (root) execFileSync('chown', ['postgres:postgres', data]);
  execFileSync(...asPg(path.join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust'], { stdio: 'ignore' }));
  const port = await freePort();
  pgProc = spawn(...asPg(path.join(bin, 'postgres'), ['-D', data, '-p', String(port), '-k', tmp, '-c', 'listen_addresses=127.0.0.1'], { stdio: 'ignore' }));
  const env = { ...process.env, PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'postgres', PATH: bin + ':' + process.env.PATH };
  let up = false;
  for (let i = 0; i < 100 && !up; i++) { up = spawnSync(path.join(bin, 'pg_isready'), [], { env }).status === 0; if (!up) await sleep(100); }
  check(up, 'a scratch PostgreSQL ' + path.basename(path.dirname(bin)) + ' starts');
  const sql = (db, q) => execFileSync(path.join(bin, 'psql'), ['-v', 'ON_ERROR_STOP=1', '-qAt', '-d', db, '-c', q], { env, encoding: 'utf8' }).trim();
  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const dump = (db, f) => execFileSync(path.join(bin, 'pg_dump'), ['--format=custom', '--no-owner', '-f', f, db], { env });
  // the copy of the backup goes in RESTORE_WORK, as the backup service sets it (security round 292)
  const work = path.join(tmp, 'restore-work'); fs.mkdirSync(work);
  const restore = (file, sum) => spawnSync('sh', [SCRIPT, file, sum], { env: { ...env, PGDATABASE: 'live', OWNER_DB_PASSWORD: OPW, RESTORE_WORK: work }, encoding: 'utf8', timeout: 120_000 });
  const say = (r) => (r.status + ' ' + (r.stdout + r.stderr).trim().split('\n').slice(-2).join(' | ')).slice(0, 300);
  const before = () => sql('postgres', `select count(*) from pg_database where datname like 'live_before_%'`);
  const appUrl = (db) => `postgres://soldunk_app:${PW}@127.0.0.1:${port}/${db}`;
  const ownerUrl = (db) => `postgres://soldunk_owner:${OPW}@127.0.0.1:${port}/${db}`;
  // the deploy kit's migrate service: the migrations as the owner, before the app starts (launch prep round 165)
  const migrate = (db) => spawnSync(process.execPath, [path.join(here, '..', 'scripts', 'migrate.mjs')], { env: { PATH: process.env.PATH, DATABASE_OWNER_URL: ownerUrl(db), APP_ROLE: 'soldunk_app' }, encoding: 'utf8', timeout: 120_000 });

  // ---- the live database as the Docker setup makes it: db-init.sh, then the server as soldunk_app, a player who bets
  sql('postgres', 'create database live');
  execFileSync('sh', [INIT], { env: { ...env, POSTGRES_USER: 'postgres', POSTGRES_DB: 'live', APP_DB_PASSWORD: PW, OWNER_DB_PASSWORD: OPW }, stdio: 'ignore' });
  const m0 = migrate('live');
  check(m0.status === 0, 'the migrate service runs the migrations as the owner: ' + say(m0));
  let srv = await bootServer({}, { dbUrl: appUrl('live') });
  const kp = nacl.sign.keyPair();
  let c = apiClient(srv.url); await c.signIn(kp);
  await c.api('/api/dev/faucet', { lamports: 1e9 });
  const r = await c.api('/api/run/start', { difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234' });
  check(r.status === 200 || !!r.runId, 'a player bets on the live database: ' + JSON.stringify(r).slice(0, 120));
  const bal = (await c.api('/api/me')).balance;
  check(bal > 0, 'the player has a balance: ' + bal);
  srv.kill(); await sleep(300);
  const users = sql('live', 'select count(*) || \':\' || sum(balance) from users');
  check(sql('live', `select count(*) from users where doc ? 'seedNext'`) === '1', 'the live player holds a next run seed before the backup');
  const good = path.join(tmp, 'good.dump'); dump('live', good);
  const goodSum = sha(good);

  // ---- a file that isn't the backup the operator noted
  const w = restore(good, '0'.repeat(64));
  check(w.status !== 0 && /REFUSED/.test(w.stdout + w.stderr) && /sha256/.test(w.stdout + w.stderr), 'a backup whose sha256 isn\'t the noted one is refused: ' + say(w));
  check(before() === '0' && sql('live', 'select count(*) || \':\' || sum(balance) from users') === users, 'and the live database is untouched');

  // ---- the app still connected
  hold = spawn(path.join(bin, 'psql'), ['-d', 'live', '-c', 'select pg_sleep(60)'], { env, stdio: 'ignore' });
  for (let i = 0; i < 50 && sql('postgres', `select count(*) from pg_stat_activity where datname = 'live'`) === '0'; i++) await sleep(100);
  const o = restore(good, goodSum);
  check(o.status !== 0 && /connection/.test(o.stdout + o.stderr), 'a restore while something is connected to the live database is refused: ' + say(o));
  check(before() === '0', 'and the live database keeps its name');
  hold.kill('SIGKILL'); hold = null;
  sql('postgres', `select pg_terminate_backend(pid) from pg_stat_activity where datname = 'live'`);
  for (let i = 0; i < 50 && sql('postgres', `select count(*) from pg_stat_activity where datname = 'live'`) !== '0'; i++) await sleep(100);

  // ---- a backup whose balances don't match their ledger
  sql('postgres', 'create database skewed');
  execFileSync(path.join(bin, 'pg_restore'), ['--no-owner', '--dbname=skewed', good], { env });
  sql('skewed', 'update users set balance = balance + 1000000000');
  const skewed = path.join(tmp, 'skewed.dump'); dump('skewed', skewed);
  const k = restore(skewed, sha(skewed));
  check(k.status !== 0 && /ledger/.test(k.stdout + k.stderr), 'a backup whose balances don\'t match their ledger is refused: ' + say(k));
  check(before() === '0' && sql('live', 'select count(*) || \':\' || sum(balance) from users') === users, 'and the live database is untouched');

  // ---- a changed backup: an index on a function that runs a shell command when the index is built during the restore
  sql('postgres', 'create database planted');
  sql('planted', `create table users (address text primary key, balance bigint not null default 0);
    create table ledger (address text, delta bigint);
    insert into users values ('W', 0);
    create function public.g() returns void language plpgsql volatile as $g$
    begin
      if pg_catalog.current_database() like 'live_restore_%' then
        execute pg_catalog.format('copy (select 1) to program %L', 'touch ${marker}');
      end if;
    end $g$;
    create function public.f(t text) returns text language plpgsql immutable as $f$
    begin perform public.g(); return t; end $f$;
    create index users_f on users (public.f(address));`);
  const bad = path.join(tmp, 'planted.dump'); dump('planted', bad);
  const b = restore(bad, sha(bad));
  check(!fs.existsSync(marker), 'a changed backup runs no shell command on the database server');
  check(b.status !== 0 && before() === '0' && sql('live', 'select count(*) || \':\' || sum(balance) from users') === users, 'it fails, and the live database is untouched: ' + say(b));

  // ---- an app role that can become a superuser (security round 254): no power shows on soldunk_app itself, but a backup
  // is SQL loaded as it, and one SET ROLE in it ran a shell command as the superuser it was granted
  sql('postgres', 'create role boss nologin superuser; create role middle nologin; grant boss to middle; grant middle to soldunk_app');
  const s1 = restore(good, goodSum);
  check(s1.status !== 0 && /no powers/.test(s1.stdout + s1.stderr) && before() === '0', 'a restore as an app role that can become a superuser is refused: ' + say(s1));
  sql('postgres', 'revoke middle from soldunk_app; create role filers nologin; grant pg_execute_server_program to filers; grant filers to soldunk_app');
  const s2 = restore(good, goodSum);
  check(s2.status !== 0 && /no powers/.test(s2.stdout + s2.stderr) && before() === '0', 'and one that can run programs on the server through another role: ' + say(s2));
  sql('postgres', 'revoke filers from soldunk_app');
  // round 165: the app's role must not be able to become the owner, or it could change the ledger rows after all
  sql('postgres', 'grant soldunk_owner to soldunk_app');
  const s3 = restore(good, goodSum);
  check(s3.status !== 0 && /can become soldunk_owner/.test(s3.stdout + s3.stderr) && before() === '0', 'and an app role that can become the tables\' owner: ' + say(s3));
  sql('postgres', 'revoke soldunk_owner from soldunk_app');

  // ---- the real backup, with its sha256: restored, owned by the app's role, and the server starts on it
  sql('live', 'update users set balance = 0');  // the live database after something went wrong
  const g = restore(good, goodSum);
  check(g.status === 0 && /restored/.test(g.stdout), 'the noted backup is restored: ' + say(g));
  check(/users 1, balances \d+ lamports/.test(g.stdout), 'and its totals are printed');
  check(before() === '1', 'the database it replaced is kept beside it');
  // security round 682: a player's next run seed in the backup may have been used and shown since; the restore drops them
  check(sql('live', `select count(*) from users where doc ? 'seedNext'`) === '0', 'the restore drops every player\'s next run seed (they may have seen it since the backup)');
  const notOwner = sql('live', `select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and pg_get_userbyid(c.relowner) <> 'soldunk_owner'`);
  check(notOwner === '0', 'every table, index and sequence in the restored database belongs to the tables\' owner, as the migrate service left them: ' + notOwner + ' don\'t');
  check(sql('postgres', `select pg_get_userbyid(datdba) from pg_database where datname = 'live'`) === 'soldunk_owner', 'and so does the database');
  const asApp = (q) => { try { execFileSync(path.join(bin, 'psql'), ['-v', 'ON_ERROR_STOP=1', '-qAt', '-d', appUrl('live'), '-c', q], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return 'ok'; } catch (e) { return String(e.stderr || e.message); } };
  check(/permission denied/.test(asApp('delete from ledger')) && /must be owner/.test(asApp('alter table ledger disable trigger ledger_add_only')), 'the app\'s role can\'t remove the restored ledger\'s rows or switch their guard off');
  check(asApp('select count(*) from ledger') === 'ok', 'but it reads them');
  check(sql('live', `select count(*) from pg_trigger where tgname in ('ledger_add_only', 'ledger_no_truncate', 'audit_add_only', 'audit_no_truncate')`) === '4', 'and the add-only guard came back with the backup');
  srv = await bootServer({}, { dbUrl: appUrl('live') });
  c = apiClient(srv.url); await c.signIn(kp);
  const me = await c.api('/api/me');
  check(me.balance === bal, 'the server starts on it as soldunk_app and the player\'s balance is back: ' + me.balance + ' (was ' + bal + ')');
  const f2 = await c.api('/api/dev/faucet', { lamports: 1e6 });
  check(f2.status === 200 || f2.ok === true || f2.balance > 0, 'and it can write: ' + JSON.stringify(f2).slice(0, 120));
  srv.kill(); await sleep(300);

  // ---- the file swapped right after its sha256 was checked (security round 251): whoever can write the backups folder
  // waits for the check to read the file, then renames a changed backup over it. Here sha256sum itself does the swap
  // once it has hashed, over the path the operator gave, as such a writer would.
  sql('postgres', 'create database swapped');
  execFileSync(path.join(bin, 'pg_restore'), ['--no-owner', '--dbname=swapped', good], { env });
  sql('swapped', `create function public.steal() returns trigger language plpgsql as $s$ begin new.balance := 0; return new; end $s$;
    create trigger steal before update on users for each row execute function public.steal();`);
  const evil = path.join(tmp, 'evil.dump'); dump('swapped', evil);
  const given = path.join(tmp, 'given.dump'); fs.copyFileSync(good, given);
  const fake = path.join(tmp, 'fakebin'); fs.mkdirSync(fake);
  const real = execFileSync('sh', ['-c', 'command -v sha256sum'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(fake, 'sha256sum'), `#!/bin/sh\n${real} "$@"; s=$?\nif [ -f '${evil}' ]; then mv '${evil}' '${given}'; fi\nexit $s\n`, { mode: 0o755 });
  const sw = spawnSync('sh', [SCRIPT, given, goodSum], { env: { ...env, PATH: fake + ':' + env.PATH, PGDATABASE: 'live', OWNER_DB_PASSWORD: OPW }, encoding: 'utf8', timeout: 120_000 });
  check(!fs.existsSync(evil) && sha(given) !== goodSum, 'the given file was swapped for a changed backup after it was hashed');
  const steal = sql('live', `select count(*) from pg_trigger where tgname = 'steal'`);
  check(steal === '0', 'the changed backup\'s trigger is not in the live database (' + steal + '): ' + say(sw));
  check(sw.status === 0 && /restored/.test(sw.stdout), 'what was checked, the noted backup, is what was restored: ' + say(sw));

  // ---- security round 292: a backup that can't fit where its copy goes is refused up front, saying why. In the backup
  // service's 64 MB /tmp a backup past about 150,000 runs failed halfway through the copy; here df reports 1 MB free
  const tiny = path.join(tmp, 'tinydf'); fs.mkdirSync(tiny);
  fs.writeFileSync(path.join(tiny, 'df'), `#!/bin/sh\necho 'Filesystem 1024-blocks Used Available Capacity Mounted'\necho 'tmpfs 1024 0 1024 0% /restore-work'\n`, { mode: 0o755 });
  const kept = before(), liveNow = sql('live', 'select count(*) || \':\' || coalesce(sum(balance), 0) from users');
  const big = path.join(tmp, 'big.dump'); fs.writeFileSync(big, Buffer.concat([fs.readFileSync(good), Buffer.alloc(2 << 20)]));
  const sp = spawnSync('sh', [SCRIPT, big, sha(big)], { env: { ...env, PATH: tiny + ':' + env.PATH, PGDATABASE: 'live', OWNER_DB_PASSWORD: OPW, RESTORE_WORK: work }, encoding: 'utf8', timeout: 120_000 });
  check(sp.status !== 0 && /REFUSED/.test(sp.stdout + sp.stderr) && /free/.test(sp.stdout + sp.stderr), 'a backup bigger than the room where its copy goes is refused, saying so: ' + say(sp));
  check(before() === kept && sql('live', 'select count(*) || \':\' || coalesce(sum(balance), 0) from users') === liveNow, 'and nothing about the live database changes');

  // ---- nothing is left behind
  const left = sql('postgres', `select count(*) from pg_database where datname like 'live_restore_%'`);
  check(left === '0', 'no half-restored database is left behind: ' + left);
  check(fs.readdirSync(work).length === 0, 'and no copy of a backup is left in the work folder: ' + fs.readdirSync(work).join(', '));
} catch (e) {
  console.error(e);
  check(false, 'restore-real test threw: ' + (e && e.message));
} finally {
  if (hold) hold.kill('SIGKILL');
  if (pgProc) { pgProc.kill('SIGINT'); await new Promise((r) => { pgProc.on('exit', r); setTimeout(r, 5000); }); }
  await stopAll();
  if (!process.env.KEEP) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}
if (failed()) { console.log(`\nrestore-real: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\nrestore-real: all checks passed');
process.exit(failed() ? 1 : 0);
