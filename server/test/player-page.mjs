// Security round 332: the operator's page for one player lists the newest 20 runs and newest 50 reviews. A player held
// for a big win could keep playing small runs (a hold only stops withdrawals going out unseen, pots and duels) and make
// small withdrawals that wait for review, so 21 runs and 51 withdrawals after the hold put both the run it was held for
// and the hold review off the page. The page now keeps every run a hold, limit or void review points to, and lists
// open holds and limits ahead of other reviews.
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, ADMIN = 'r332-admin-token-' + 'q'.repeat(32);
function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
async function playRun(c, di, bet, skill, salt) {
  const s = await c.api('/api/run/start', { difficulty: di, lamports: bet, clientSeed: 'r3' + salt });
  if (s.status !== 200) return s;
  let L = 1, seed = s.levelSeed;
  for (;;) {
    const r = await c.api('/api/run/level', { runId: s.runId, level: L, taps: taps(seed, di, L, skill, salt + ':' + L) });
    if (r.status !== 'checkpoint') return r;
    const n = await c.api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed;
  }
}
const s = await bootServer({ ADMIN_TOKEN: ADMIN, BIG_WIN_LAMPORTS: '15000000', SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000', RATE_LIMIT: '0', WITHDRAW_REVIEW_OPEN: '0' });
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
try {
  const c = apiClient(s.url), me = await c.signIn(), A = adminClient(s.url, ADMIN);
  await c.api('/api/dev/faucet', { lamports: 5 * SOL });
  let i = 0, hold = null;
  while (i < 40 && !hold) { await playRun(c, 0, 0.01 * SOL, 'perfect', 'p' + i++); hold = (await db.query(`select ref, details from reviews where address = $1 and kind = 'hold'`, [me.address])).rows[0]; }
  console.log('held after', i, 'runs:', JSON.stringify(hold && { ref: hold.ref, reason: hold.details.reason }));
  check(!!hold, 'a big win holds the account');
  for (let j = 0; j < 21; j++) await playRun(c, 0, 0.001 * SOL, 'novice', 'n' + j);
  for (let j = 0; j < 81; j++) await c.api('/api/withdraw', { lamports: 10_000_000 });
  const page = await A(`/users/${me.address}`);
  const runIds = (page.runs || []).map((r) => r.id);
  console.log('user page: runs', runIds.length, 'has held run', runIds.includes(hold && hold.ref), 'reviews', (page.reviews || []).length, 'hold reviews', (page.reviews || []).filter((r) => r.kind === 'hold').length);
  check(hold && runIds.includes(hold.ref), 'the run the account was held for is on its page');
  check((page.reviews || []).some((r) => r.kind === 'hold'), 'the hold review is on the account page');
  // round 338: the ledger lists the newest 100 rows, so the runs and withdrawals above put the paid-in SOL and the held
  // run's payout off it; the page now carries totals by kind over the whole ledger and the rows a hold points to
  const led = page.ledger || [], tot = page.ledgerTotals || [];
  console.log('ledger rows', led.length, 'faucet rows shown', led.filter((r) => r.kind === 'faucet').length, 'rows for held run', led.filter((r) => hold && r.ref === hold.ref).length, 'totals', JSON.stringify(tot));
  const sumAll = tot.reduce((a, r) => a + Number(r.sum), 0);
  check(tot.some((r) => r.kind === 'faucet' && Number(r.sum) === 5 * SOL), 'the page shows the 5 SOL paid in, in totals by kind');
  check(sumAll === Number(page.user.balance), 'the totals by kind add up to the balance');
  check(led.some((r) => hold && r.ref === hold.ref && Number(r.delta) > 0), 'the payout of the run the account was held for is on its ledger');
  const inReview = (await db.query(`select id from withdrawals where address = $1 and status = 'review'`, [me.address])).rows.map((r) => r.id);
  const shownW = new Set((page.withdrawals || []).map((w) => w.id));
  console.log('withdrawals in review', inReview.length, 'shown', inReview.filter((id) => shownW.has(id)).length);
  check(inReview.every((id) => shownW.has(id)), 'every withdrawal waiting for review is on the page');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'player page: FAILED ' + failed() : 'player page: all checks passed'); process.exit(failed() ? 1 : 0);
