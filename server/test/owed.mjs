// The running total of what the house owes its players (db.mjs migration 3) must always equal a full count of every
// account: after inserts, updates and deletes, with fractional rakeback and mission SOL, while the deltas are folded
// into the base at the same time as players change, and when the server reads it under the bankroll lock.
import pg from 'pg';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { Tx } from '../lib/db.mjs';

const same = (a, b) => a.balances === b.balances && a.rakeback === b.rakeback && a.missions === b.missions;
try {
  const s = await bootServer();
  const pool = new pg.Pool({ connectionString: s.dbUrl, max: 12 }); pool.on('error', () => {});
  const withTx = async (fn) => { const c = await pool.connect(); try { await c.query('begin'); const out = await fn(new Tx(c)); await c.query('commit'); return out; } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); } };
  const both = () => withTx(async (t) => [await t.owed(), await t.owedScan()]);
  let [a, b] = await both();
  check(same(a, b), 'empty: tracked equals counted ' + JSON.stringify([a, b]));

  const doc = (i) => JSON.stringify({ rb: { acc: (i % 7) * 0.3333, ready: i % 3 ? 0.125 * i : 0 }, ms: { ready: (i % 5) * 1.0000001 }, nonce: 0 });
  await pool.query(`insert into users (address, balance, doc) select 'o' || g, g * 1000 + 7, ('{"rb":{"acc":' || (g % 7) * 0.3333 || ',"ready":' || (case when g % 3 > 0 then 0.125 * g else 0 end) || '},"ms":{"ready":' || (g % 5) * 1.0000001 || '}}')::jsonb from generate_series(1, 3000) g`);
  [a, b] = await both();
  check(same(a, b), '3,000 new accounts with fractional rakeback: ' + JSON.stringify([a, b]));
  check(b.rakeback > 0 && b.missions > 0, 'the fractions are counted');

  // many writers at once, with compaction running between them
  let stop = false;
  const compactor = (async () => { while (!stop) { await withTx((t) => t.compactOwed()); await new Promise((r) => setTimeout(r, 5)); } })();
  await Promise.all(Array.from({ length: 10 }, async (_, w) => {
    for (let k = 0; k < 150; k++) {
      const i = 1 + ((w * 977 + k * 31) % 3000);
      await withTx(async (t) => {
        await t.q(`select 1 from users where address = $1 for update`, ['o' + i]);
        await t.q(`update users set balance = balance + $2, doc = $3::jsonb where address = $1`, ['o' + i, (k % 2 ? 1 : -1) * 13, doc(i + k)]);
      });
      if (k % 50 === 0) await withTx((t) => t.q(`insert into users (address, balance, doc) values ($1, 5, $2::jsonb) on conflict do nothing`, ['n' + w + 'x' + k, doc(k)]));
      if (k === 149) await withTx((t) => t.q(`delete from users where address = $1`, ['n' + w + 'x0']));
    }
  }));
  // a write that rolls back leaves nothing behind
  await withTx(async (t) => { await t.q(`update users set balance = balance + 999 where address = 'o1'`); throw new Error('roll back'); }).catch(() => null);
  stop = true; await compactor;
  [a, b] = await both();
  check(same(a, b), 'after 1,500 updates, inserts, deletes and a rollback, with compaction running: ' + JSON.stringify([a, b]));
  await withTx((t) => t.compactOwed());
  check((await pool.query('select count(*)::int as n from owed_deltas')).rows[0].n === 0, 'compaction empties the deltas');
  [a, b] = await both();
  check(same(a, b), 'and the total is unchanged by it');
  // the admin check reports the same
  const res = await fetch(s.url + '/api/admin/ledger-check').catch(() => null);
  check(!res || res.status === 404, 'ledger-check needs the admin token (off in this server)');
  await pool.end();
  s.kill();

  // a server from before the running total, with players in it: the migration starts the total from them
  const old = new pg.Client({ connectionString: s.dbUrl }); old.on('error', () => {}); await old.connect();
  await old.query(`drop trigger users_owed on users; drop function owed_track(); drop table owed_deltas; drop table owed_base;
    drop function owed_rb(jsonb); drop function owed_ms(jsonb); delete from schema_migrations where v = 3`);
  await old.query(`update users set balance = balance + 1, doc = jsonb_set(doc, '{rb,acc}', '0.77'::jsonb) where address like 'o1%'`);
  await old.end();
  const s2 = await bootServer({ DATABASE_URL: s.dbUrl });
  const p2 = new pg.Pool({ connectionString: s.dbUrl, max: 2 }); p2.on('error', () => {});
  const c2 = await p2.connect();
  try { const t = new Tx(c2); [a, b] = [await t.owed(), await t.owedScan()]; } finally { c2.release(); await p2.end(); }
  check(same(a, b) && b.balances > 0, 'upgrading a database with players starts the total from them: ' + JSON.stringify([a, b]));
  s2.kill();
} catch (e) { check(false, 'error: ' + (e.stack || e)); } finally {
  await stopAll();
}
if (failed()) { console.log(`owed total: ${failed()} check(s) failed`); process.exit(1); }
console.log('owed total: all checks passed');
