// Time limits in the database. Without them, one stuck query or a transaction left open could hold a player's row lock
// for good (every later request of theirs waits forever) and, as requests pile up, take every connection the server has.
// Now a wait for a lock ends after DB_LOCK_MS, a query is cancelled after DB_STATEMENT_MS, a transaction left idle is
// ended after DB_IDLE_TX_MS, and the player gets "busy, try again" (503, which the page retries by itself) instead of a
// request that never answers. Migrations at start run without the limits and leave them in place for the pool.
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { openDb, busyError } from '../lib/db.mjs';

const T = (c) => c.repeat(40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = { info() {}, warn() {}, error() {}, alert() {} };
try {
  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  const d = cfg({}).CFG;
  check(d.dbStatementMs === 30000 && d.dbLockMs === 10000 && d.dbIdleTxMs === 60000 && d.dbBusyAlert === 20, 'the limits have sensible defaults');
  check(/DB_LOCK_MS must be shorter than DB_STATEMENT_MS/.test(cfg({ DB_LOCK_MS: '30000' }).errors.join(' ')), 'a lock wait as long as a whole query is refused');
  check(/DB_STATEMENT_MS must be a whole number/.test(cfg({ DB_STATEMENT_MS: '0' }).errors.join(' ')), 'no time limit at all is refused');
  check(/DB_IDLE_TX_MS must be a whole number/.test(cfg({ DB_IDLE_TX_MS: '500' }).errors.join(' ')), 'a limit under a second is refused');

  const s = await bootServer({ ADMIN_TOKEN: T('a'), DB_LOCK_MS: '1000', DB_STATEMENT_MS: '3000', DB_IDLE_TX_MS: '2000', DB_BUSY_ALERT: '2' });

  // ---- the pool on its own: the migration connection hands its limits back, and each limit does its job
  process.env.DB_POOL_MAX = '1'; // the one connection the pool has is the one the migrations ran on
  const db = await openDb(s.dbUrl, log, { statementMs: 1500, lockMs: 1000, idleTxMs: 1200 });
  delete process.env.DB_POOL_MAX;
  const show = async (k) => (await db.pool.query(`show ${k}`)).rows[0][k];
  check(await show('statement_timeout') === '1500ms' && await show('lock_timeout') === '1s' && await show('idle_in_transaction_session_timeout') === '1200ms',
    'after the migrations the connection has its limits back: ' + [await show('statement_timeout'), await show('lock_timeout'), await show('idle_in_transaction_session_timeout')].join(' '));
  const t0 = Date.now();
  const slow = await db.pool.query('select pg_sleep(10)').catch((e) => e);
  check(slow.code === '57014' && busyError(slow) && Date.now() - t0 < 4000, 'a query that runs too long is cancelled: ' + (slow.code || slow) + ' after ' + (Date.now() - t0) + ' ms');
  const idle = await db.pool.connect(); idle.on('error', () => {});
  await idle.query('begin');
  await sleep(2500);
  const gone = await idle.query('select 1').catch((e) => e);
  check(gone instanceof Error, 'a transaction left open and idle is ended by the database: ' + String(gone.message || gone).slice(0, 80));
  idle.release(true);
  check((await db.pool.query('select 1 as one')).rows[0].one === 1, 'and the pool carries on with a fresh connection');
  await db.close();

  // ---- through the server: a player's row held by something stuck
  const c = apiClient(s.url); const { address } = await c.signIn();
  check((await c.api('/api/dev/faucet', { lamports: 1e9 })).status === 200, 'a player gets test SOL');
  const hold = new pg.Client({ connectionString: s.dbUrl }); await hold.connect(); hold.on('error', () => {});
  await hold.query('begin');
  await hold.query('select * from users where address = $1 for update', [address]);
  const t1 = Date.now();
  const res = await fetch(s.url + '/api/dev/faucet', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.token }, body: JSON.stringify({ lamports: 1e9 }) });
  const j = await res.json();
  const took = Date.now() - t1;
  check(res.status === 503 && j.code === 'busy' && /busy\. Nothing was changed/.test(j.error) && res.headers.get('retry-after') === '2' && took < 2500,
    'a request that waits on the held row answers "busy" in about DB_LOCK_MS, not never: ' + res.status + ' ' + JSON.stringify(j) + ' in ' + took + ' ms');
  const again = await fetch(s.url + '/api/dev/faucet', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.token }, body: JSON.stringify({ lamports: 1e9 }) });
  check(again.status === 503, 'and again while it is held');
  const other = apiClient(s.url); await other.signIn();
  check((await other.api('/api/dev/faucet', { lamports: 1e9 })).status === 200, 'another player is not held up meanwhile');
  await hold.query('rollback'); await hold.end();
  const me = await c.api('/api/me');
  check(me.balance === 1e9, 'the turned-away requests changed nothing: ' + me.balance);
  check((await c.api('/api/dev/faucet', { lamports: 1e9 })).status === 200 && (await c.api('/api/me')).balance === 2e9, 'once the row is free the same request goes through');

  // the operator hears when it keeps happening (DB_BUSY_ALERT is 2 here, and two were turned away)
  const ov = await admin(s.url, T('a'))('/overview');
  check(!!ov.counts, 'the operator API still answers');
  const logText = s.output();
  check(/"alert":"db-busy"/.test(logText) && /turned away 2 requests as busy/.test(logText), 'two busy answers in five minutes raise the db-busy alert');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`db timeouts: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('db timeouts: all checks passed');
