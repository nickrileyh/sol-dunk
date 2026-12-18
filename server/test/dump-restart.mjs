// The server restarts while a backup is being taken (security round 317). pg_dump holds a share lock on every table
// until it ends, and a schema change waits for every other hold on its table. The start ran
// "alter table schema_migrations add column if not exists sum" every time, so a restart during the nightly backup sat
// there, saying nothing, for as long as the dump took (a crash restart, or a deploy, at backup time kept the game down).
// Now that alter runs only when the column is missing, and a real migration that has to wait says so in the log on
// every try, naming who holds the tables, and goes through once the backup ends.
import pg from 'pg';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { waitForLocks } from '../lib/db.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const A = await bootServer({}); A.kill(); await sleep(1000);
  // a stand-in for pg_dump: one transaction holding ACCESS SHARE on every table, as pg_dump does from its start to its end
  const dump = new pg.Client({ connectionString: A.dbUrl, application_name: 'pg_dump' }); await dump.connect();
  const tabs = (await dump.query(`select tablename from pg_tables where schemaname = 'public'`)).rows.map((r) => r.tablename);
  await dump.query('begin isolation level repeatable read');
  for (const t of tabs) await dump.query(`lock table "${t}" in access share mode`);
  const t0 = Date.now(); let up = null;
  try { up = await bootServer({}, { dbUrl: A.dbUrl, dataDir: A.dataDir, waitMs: 15_000 }); } catch { /* not up */ }
  check(!!up, 'a restart while a backup is being taken starts at once: ' + (up ? (Date.now() - t0) + ' ms' : 'not up after 15 s'));
  if (up) up.kill();
  // a migration that does have to wait: it keeps trying, tells the log who holds the table each time, and goes through
  const c = new pg.Client({ connectionString: A.dbUrl }); await c.connect();
  const said = []; const log = { warn: (m, d) => said.push([m, d]), info() {}, error() {} };
  let done = false;
  const p = waitForLocks(c, log, () => c.query('alter table settings add column if not exists r317 text'), 'test change', { waitMs: 300, pauseMs: 100 }).then(() => { done = true; });
  await sleep(2000);
  check(!done, 'a schema change waits while the backup holds its table');
  check(said.length >= 2 && /waiting for a table lock/.test(said[0][0]) && said[0][1].holders.some((h) => h.who === 'pg_dump'), 'and says so in the log on every try, naming the backup: ' + said.length + ' ' + JSON.stringify(said[0] && said[0][1].holders));
  await dump.query('commit'); await dump.end();
  await p;
  check(done && (await c.query(`select 1 from pg_attribute where attrelid = 'settings'::regclass and attname = 'r317'`)).rows.length === 1, 'it goes through once the backup ends');
  check((await c.query('show lock_timeout')).rows[0].lock_timeout === '0', 'and leaves the connection as it found it');
  await c.query('alter table settings drop column r317'); await c.end();
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'dump restart: ' + failed() + ' FAILED' : 'dump restart: all checks passed');
process.exit(failed() ? 1 : 0);
