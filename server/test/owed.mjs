// The running total of what the house owes its players (db.mjs migration 5) must always equal a full count of every
// account: after inserts, updates and deletes, with fractional rakeback, mission SOL and trophy SOL, while the deltas are folded
// into the base at the same time as players change, and when the server reads it under the bankroll lock.
import pg from 'pg';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { createRequire } from 'module';
import { Tx, syncOwedRate } from '../lib/db.mjs';

const TR = createRequire(import.meta.url)('../../src/trophies.cjs');
const quiet = { info() {}, warn() {}, error() {} };

const same = (a, b) => ['balances', 'rakeback', 'missions', 'trophies'].every((k) => a[k] === b[k]);
try {
  const s = await bootServer();
  const pool = new pg.Pool({ connectionString: s.dbUrl, max: 12 }); pool.on('error', () => {});
  const withTx = async (fn) => { const c = await pool.connect(); try { await c.query('begin'); const out = await fn(new Tx(c)); await c.query('commit'); return out; } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); } };
  const both = () => withTx(async (t) => [await t.owed(), await t.owedScan()]);
  let [a, b] = await both();
  check(same(a, b), 'empty: tracked equals counted ' + JSON.stringify([a, b]));

  // trophy SOL: trOpen earned and unclaimed, owed only as far as TR.RATE of wagered, less what was already paid, covers it
  const doc = (i) => JSON.stringify({ rb: { acc: (i % 7) * 0.3333, ready: i % 3 ? 0.125 * i : 0 }, ms: { ready: (i % 5) * 1.0000001 }, trOpen: (i % 4) * 2500000, wagered: i * 333333, trophyPaid: (i % 6) * 1000, nonce: 0 });
  await pool.query(`insert into users (address, balance, doc) select 'o' || g, g * 1000 + 7, ('{"rb":{"acc":' || (g % 7) * 0.3333 || ',"ready":' || (case when g % 3 > 0 then 0.125 * g else 0 end) || '},"ms":{"ready":' || (g % 5) * 1.0000001 || '},"trOpen":' || (g % 4) * 2500000 || ',"wagered":' || g * 333333 || ',"trophyPaid":' || (g % 6) * 1000 || '}')::jsonb from generate_series(1, 3000) g`);
  [a, b] = await both();
  check(same(a, b), '3,000 new accounts with fractional rakeback: ' + JSON.stringify([a, b]));
  check(b.rakeback > 0 && b.missions > 0, 'the fractions are counted');
  // trophy SOL by hand: each account's unclaimed trophy SOL, cut to what TR.RATE of its bets (less what was paid) covers
  let want = 0;
  for (let g = 1; g <= 3000; g++) want += Math.min((g % 4) * 2500000, Math.max(0, TR.RATE * g * 333333 - (g % 6) * 1000));
  check(Math.abs(b.trophies - want) <= 1 && b.trophies > 0, `unclaimed trophy SOL is counted at TR.RATE of each account's bets (${b.trophies} against ${Math.round(want)})`);
  check(a.total === a.balances + a.runs + a.pots + a.withdrawals + a.rakeback + a.missions + a.trophies + a.sentLately, 'the total includes trophy SOL');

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
  // the trophy rate changes between versions: the next start writes the new rate and counts that part again
  check(await withTx(async (t) => syncOwedRate(t.c, quiet)) === false, 'the same rate at the next start changes nothing');
  const c3 = await pool.connect();
  try { check(await syncOwedRate(c3, quiet, TR.RATE / 2) === true, 'a new rate is written'); } finally { c3.release(); }
  await withTx(async (t) => t.q(`update users set doc = jsonb_set(doc, '{wagered}', to_jsonb(coalesce((doc->>'wagered')::numeric, 0) + 1000)) where address in ('o5', 'o6', 'o7')`));
  [a, b] = await both();
  check(same(a, b), 'at half the rate, tracked still equals counted: ' + JSON.stringify([a.trophies, b.trophies]));
  // count it by hand from the accounts as they stand now (the writers above changed many of them)
  const byHand = async (rate) => (await pool.query(`select doc from users`)).rows.reduce((x, { doc: d }) =>
    x + Math.min(Number(d.trOpen || 0), Math.max(0, rate * Number(d.wagered || 0) - Number(d.trophyPaid || 0))), 0);
  const half = await byHand(TR.RATE / 2), full = await byHand(TR.RATE);
  check(half < full && Math.abs(b.trophies - half) <= 1, `and the trophy part follows the new rate (${b.trophies} against ${Math.round(half)})`);
  const c4 = await pool.connect();
  try { await syncOwedRate(c4, quiet); } finally { c4.release(); }
  [a, b] = await both();
  check(same(a, b) && Math.abs(b.trophies - full) <= 1, 'back at the game\'s rate, both agree again');

  // runs cashed out at checkpoint 1 don't count toward trophy SOL (cp1, from main): the running total leaves them out too
  await withTx(async (t) => t.q(`update users set doc = jsonb_set(doc, '{cp1}', to_jsonb(floor(coalesce((doc->>'wagered')::numeric, 0) * 0.9))) where address in ('o5', 'o6', 'o7')`));
  const byHandCp1 = async () => (await pool.query(`select doc from users`)).rows.reduce((x, { doc: d }) =>
    x + Math.min(Number(d.trOpen || 0), Math.max(0, TR.RATE * (Number(d.wagered || 0) - Number(d.cp1 || 0)) - Number(d.trophyPaid || 0))), 0);
  [a, b] = await both();
  const cp = await byHandCp1();
  check(same(a, b) && Math.abs(b.trophies - cp) <= 1, `checkpoint 1 cash-outs are left out of the trophy part, tracked and counted alike (${b.trophies} against ${Math.round(cp)})`);
  // a database whose owed_tr() is from before that: written again at start, and the trophy part counted afresh
  await pool.query(`create or replace function owed_tr(d jsonb) returns numeric language sql immutable as
    $$ select least(coalesce((d->>'trOpen')::numeric, 0), greatest(0, ${TR.RATE}::numeric * coalesce((d->>'wagered')::numeric, 0) - coalesce((d->>'trophyPaid')::numeric, 0))) $$;
    delete from settings where key = 'owed_tr_form'`);
  const c5 = await pool.connect();
  let redone;
  try { redone = await syncOwedRate(c5, quiet); } finally { c5.release(); }
  [a, b] = await both();
  check(redone === true && same(a, b) && Math.abs(b.trophies - cp) <= 1, 'an owed_tr() from before checkpoint 1 was left out is written again at start: ' + JSON.stringify([redone, a.trophies, b.trophies]));

  // a withdrawal that landed after a reserves reading has left the balances but may still be in that reading
  await pool.query(`insert into withdrawals (id, address, lamports, status, landed_slot) values (gen_random_uuid(), 'o9', 4000000, 'sent', 120), (gen_random_uuid(), 'o9', 3000000, 'sent', 90)`);
  const at = (slot) => withTx((t) => t.owed(slot));
  const [x100, xNone] = [await at(100), await at(null)];
  check(x100.sentLately === 4000000 && x100.total === xNone.total + 4000000, 'owed(slot) still counts a withdrawal that landed after the reading: ' + x100.sentLately);
  check((await at(130)).sentLately === 0, 'and not one the reading already shows');

  // the admin check reports the same
  const res = await fetch(s.url + '/api/admin/ledger-check').catch(() => null);
  check(!res || res.status === 404, 'ledger-check needs the admin token (off in this server)');
  await pool.end();
  s.kill();

  // a server from before the running total, with players in it: the migration starts the total from them
  const old = new pg.Client({ connectionString: s.dbUrl }); old.on('error', () => {}); await old.connect();
  await old.query(`drop trigger users_owed on users; drop function owed_track(); drop table owed_deltas; drop table owed_base;
    drop function owed_rb(jsonb); drop function owed_ms(jsonb); drop function owed_tr(jsonb); delete from schema_migrations where v = 5;
    delete from settings where key = 'owed_tr_rate'`);
  await old.query(`update users set balance = balance + 1, doc = jsonb_set(doc, '{rb,acc}', '0.77'::jsonb) where address like 'o1%'`);
  await old.end();
  const s2 = await bootServer({ DATABASE_URL: s.dbUrl });
  const p2 = new pg.Pool({ connectionString: s.dbUrl, max: 2 }); p2.on('error', () => {});
  const c2 = await p2.connect();
  try { const t = new Tx(c2); [a, b] = [await t.owed(), await t.owedScan()]; } finally { c2.release(); await p2.end(); }
  check(same(a, b) && b.balances > 0 && b.trophies > 0, 'upgrading a database with players starts the total from them: ' + JSON.stringify([a, b]));
  s2.kill();
} catch (e) { check(false, 'error: ' + (e.stack || e)); } finally {
  await stopAll();
}
if (failed()) { console.log(`owed total: ${failed()} check(s) failed`); process.exit(1); }
console.log('owed total: all checks passed');
