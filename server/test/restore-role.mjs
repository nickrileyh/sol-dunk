// The restore drill (deploy/restore-check.sh) loads a backup that may not be what the server wrote. A backup is a list
// of SQL statements that pg_restore runs as they are, and backups are only encrypted to a public key, so anyone can
// make one: loaded as the database's superuser, one with an index on a function that runs a shell command ran that
// command on the database server (security round 237). The drill now loads and checks it as a throwaway login role with
// no powers, which owns only the scratch database, and drops both after. A real backup still passes the drill.
// Needs PostgreSQL's server and client programs of one version (pg_config); without them this test is skipped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { freePort } from '../lib/devpg.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = process.env.RESTORE_CHECK || path.join(here, '..', '..', 'deploy', 'restore-check.sh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bin = null;
try { bin = execFileSync('pg_config', ['--bindir'], { encoding: 'utf8' }).trim(); } catch { /* no PostgreSQL installed */ }
if (!bin || !fs.existsSync(path.join(bin, 'postgres')) || !fs.existsSync(path.join(bin, 'pg_restore'))) {
  console.log('restore-role: skipped (no PostgreSQL server and client programs of one version here)');
  process.exit(0);
}
const root = process.getuid && process.getuid() === 0;
const asPg = (cmd, args, opts = {}) => (root ? ['runuser', ['-u', 'postgres', '--', cmd, ...args], opts] : [cmd, args, opts]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-role-'));
fs.chmodSync(tmp, 0o777);
const data = path.join(tmp, 'data'), marker = path.join(tmp, 'ran-a-shell-command');
let pgProc = null;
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
  const drill = (file) => spawnSync('sh', [SCRIPT, file], { env, encoding: 'utf8', timeout: 120_000 });

  // ---- a real backup: the server's own database after a player has played, made with pg_dump as the backup job does
  sql('postgres', 'create database live');
  const srv = await bootServer({}, { dbUrl: `postgres://postgres@127.0.0.1:${port}/live` });
  const c = apiClient(srv.url); await c.signIn(nacl.sign.keyPair());
  await c.api('/api/dev/faucet', { lamports: 1e9 });
  const r = await c.api('/api/run/start', { difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234' });
  check(r.status === 200 || !!r.runId, 'a player bets on the live database: ' + JSON.stringify(r).slice(0, 120));
  srv.kill(); await sleep(300);
  const good = path.join(tmp, 'good.dump');
  execFileSync(path.join(bin, 'pg_dump'), ['-Fc', '-f', good, 'live'], { env });
  const g = drill(good);
  check(g.status === 0 && /restore drill passed/.test(g.stdout) && /ledger-check ok/.test(g.stdout), 'a real backup passes the drill: ' + g.status + ' ' + (g.stdout + g.stderr).slice(-300));
  check(/users 1, balances \d+ lamports/.test(g.stdout), 'and its totals are printed: ' + g.stdout.split('\n')[0]);

  // ---- a changed backup: an index on a function that runs a shell command when the index is built during the restore
  sql('postgres', 'create database planted');
  sql('planted', `create table users (address text primary key, balance bigint not null default 0);
    create table ledger (address text, delta bigint); create table deposits (id int); create table withdrawals (id int);
    insert into users values ('W', 0);
    create function public.g() returns void language plpgsql volatile as $g$
    begin
      if pg_catalog.current_database() like 'restore_check_%' then
        execute pg_catalog.format('copy (select 1) to program %L', 'touch ${marker}');
      end if;
    end $g$;
    create function public.f(t text) returns text language plpgsql immutable as $f$
    begin perform public.g(); return t; end $f$;
    create index users_f on users (public.f(address));`);
  const bad = path.join(tmp, 'planted.dump');
  execFileSync(path.join(bin, 'pg_dump'), ['-Fc', '-f', bad, 'planted'], { env });
  const b = drill(bad); if (process.env.KEEP) console.log('DRILL', b.status, b.stdout, b.stderr);
  check(!fs.existsSync(marker), 'a changed backup runs no shell command on the database server during the drill');
  check(b.status !== 0 && !/restore drill passed/.test(b.stdout), 'and the drill fails rather than passing it: ' + b.status + ' ' + b.stderr.split('\n').filter((l) => /error/i.test(l)).slice(0, 2).join(' | ').slice(0, 240));

  // ---- nothing is left behind
  const left = sql('postgres', `select count(*) from pg_roles where rolname like 'restore_check_%'`) + '/' + sql('postgres', `select count(*) from pg_database where datname like 'restore_check_%'`);
  check(left === '0/0', 'the drill leaves no scratch role or database behind: ' + left);
} catch (e) {
  console.error(e);
  check(false, 'restore-role test threw: ' + (e && e.message));
} finally {
  if (pgProc) { pgProc.kill('SIGINT'); await new Promise((r) => { pgProc.on('exit', r); setTimeout(r, 5000); }); }
  await stopAll();
  if (!process.env.KEEP) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}
if (failed()) { console.log(`\nrestore-role: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\nrestore-role: all checks passed');
process.exit(0);
