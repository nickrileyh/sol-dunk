// Security round 189: migrations were known by their place in the list. This branch keeps main's migrations first, so
// each one main adds pushes this branch's own down a place (launch prep round 93 and after: 5-12 became 8-15). A
// database this branch had already set up then took main's new migration as done (its number was taken) and ran this
// branch's last one a second time: proven with launch round 93's database started on later code, which refused to start
// ("relation token_deposits already exists") with main's 5 to 7 never made. Had that last migration been safe to repeat,
// the server would have carried on without main's new columns, with nothing said. On a live server, the next migration
// main added would have made the next deploy an outage.
// This copies this code, puts a new migration where main's next one would go (after main's, before this branch's), sets
// a database up with this code, plays on it, then starts the copy on the same database: it must start, make the new
// column, run nothing twice and keep the player's balance.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-shift-'));
try {
  for (const d of ['src', 'dist']) if (fs.existsSync(path.join(repo, d))) fs.cpSync(path.join(repo, d), path.join(tmp, d), { recursive: true });
  fs.cpSync(path.join(repo, 'server'), path.join(tmp, 'server'), { recursive: true, filter: (p) => !/node_modules|[/\\]test([/\\]|$)/.test(p.slice(path.join(repo, 'server').length)) });
  fs.symlinkSync(fs.realpathSync(path.join(repo, 'server', 'node_modules')), path.join(tmp, 'server', 'node_modules'));
  const dbFile = path.join(tmp, 'server', 'lib', 'db.mjs');
  const src = fs.readFileSync(dbFile, 'utf8');
  const a = src.indexOf('const MIGRATIONS = ['), b = src.indexOf('\n];', a);
  const list = new Function('return ' + src.slice(a + 'const MIGRATIONS = '.length, b + 3).replace(/;$/, ''))();
  // where main's next migration goes: after main's (the ones before owed_deltas), before this branch's first
  const at = src.indexOf('\n  // ', src.indexOf('create index runs_duel_stakes', a));
  check(at > a && at < b, 'found where main\'s next migration would go');
  fs.writeFileSync(dbFile, src.slice(0, at) + "\n  // main's next migration (a test stand-in)\n  `alter table users add column shift_test int;`," + src.slice(at));

  const S1 = await bootServer({});
  const P = apiClient(S1.url); await P.signIn(); await P.api('/api/dev/faucet', { lamports: 1e9 });
  const before = (await P.api('/api/me')).balance;
  const db = new pg.Client({ connectionString: S1.dbUrl }); await db.connect();
  const n1 = Number((await db.query('select count(*) n from schema_migrations')).rows[0].n);
  check(n1 === list.length, `this code set up all its ${list.length} migrations: ${n1}`);
  S1.kill(); await new Promise((r) => setTimeout(r, 300));

  let S2 = null, err = null;
  try { S2 = await bootServer({}, { server: path.join(tmp, 'server', 'server.mjs'), dbUrl: S1.dbUrl, dataDir: S1.dataDir, quiet: false }); } catch (e) { err = e; }
  check(!!S2, 'with a migration added in the middle, the server still starts' + (err ? ': ' + String(err.message || err).split('\n').find((l) => /exists|Refus|error:/i.test(l)) : ''));
  const col = (await db.query(`select 1 from information_schema.columns where table_name = 'users' and column_name = 'shift_test'`)).rowCount;
  check(col === 1, 'and makes the new migration\'s column, which its number being taken no longer hides');
  const n2 = Number((await db.query('select count(*) n from schema_migrations')).rows[0].n);
  check(n2 === list.length + 1, `one more migration recorded, nothing run twice: ${n2}`);
  if (S2) {
    const me = await (await fetch(S2.url + '/api/me', { headers: { authorization: 'Bearer ' + P.token } })).json();
    check(me.balance === before, 'the player\'s balance is kept: ' + me.balance);
  }
  await db.end();
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed() ? 'migrations shifted by main: FAILED' : 'migrations shifted by main: all checks passed');
process.exit(failed() ? 1 : 0);
