// Security round 328: an account already limited (flagged) was never judged for a second reason. review() skipped the
// swish-rate check once u.flagged was set, and unflag wipes the swish count. So a bot limited first for beating the
// house could swish nearly every ring for as long as it liked while limited, and the person deciding whether to lift
// the limit saw only the first reason; lifting it then erased the evidence. Now a second reason that would limit the
// account gets its own review row, once.
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, ADMIN = 'flag-reasons-test-admin-token-' + 'z'.repeat(32);
function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
async function playRun(c, di, bet, skill, salt) {
  const s = await c.api('/api/run/start', { difficulty: di, lamports: bet, clientSeed: 'fr' + salt });
  if (s.status !== 200) return s;
  let L = 1, seed = s.levelSeed;
  for (;;) {
    const r = await c.api('/api/run/level', { runId: s.runId, level: L, taps: taps(seed, di, L, skill, salt + ':' + L) });
    if (r.status !== 'checkpoint') return r;
    const n = await c.api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed;
  }
}
const s = await bootServer({ ADMIN_TOKEN: ADMIN, SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000', LOG_LEVEL: 'warn' });
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
try {
  const c = apiClient(s.url), me = await c.signIn(), A = adminClient(s.url, ADMIN);
  await c.api('/api/dev/faucet', { lamports: 5 * SOL });
  // limited first for another reason (here by hand, standing in for "keeps beating the house")
  await A(`/users/${me.address}/flag`, { reason: 'keeps beating the house' });
  const reasons = async () => (await db.query(`select details->>'reason' r from reviews where address = $1 and kind = 'flag' and status = 'open' order by id`, [me.address])).rows.map((x) => x.r);
  const rings = async () => { const u = (await A(`/users/${me.address}`)).user || {}; return (u.hoops || 0) - ((u.swishBase && u.swishBase.hoops) || 0); };
  let i = 0;
  // A perfect bot swishes about 97.9% of rings overall, so its first 140 rings fall under the 97% line about one time
  // in six (main's run on 0f4d9d3 stopped at 144 rings with no review yet). Play on until the swish rate review opens.
  while (i < 120 && ((await rings()) < 140 || !(await reasons()).includes('superhuman swish rate'))) await playRun(c, 0, 0.001 * SOL, 'perfect', 'p' + i++);
  const r1 = await reasons(), n1 = r1.length;
  const u0 = (await A(`/users/${me.address}`)).user || {};
  console.log('rings since last unflag', await rings(), 'swishes', (u0.swishes || 0) - ((u0.swishBase && u0.swishBase.swishes) || 0), 'after', i, 'runs; open flag reviews:', JSON.stringify(r1));
  check(r1.includes('superhuman swish rate'), 'a limited account that swishes nearly every ring gets a review for its swish rate too');
  for (let j = 0; j < 5; j++) await playRun(c, 0, 0.001 * SOL, 'perfect', 'q' + j);
  const r2 = await reasons();
  check(r2.length === n1, 'the same second reason is not added again (' + r2.length + ' open reviews)');
  const u = (await A(`/users/${me.address}`)).user || {};
  check(u.flagged && u.flagged.reason === 'keeps beating the house', 'the limit keeps its first reason');
  // round 329: the withdrawal waiting for review names both reasons
  await c.api('/api/withdraw', { lamports: 20000000 });
  const wr = (await db.query(`select status, reason from withdrawals where address = $1`, [me.address])).rows[0] || {};
  console.log('withdrawal:', JSON.stringify(wr));
  check(wr.status === 'review' && /keeps beating the house/.test(wr.reason || '') && /superhuman swish rate/.test(wr.reason || ''), 'the withdrawal under review names both limit reasons (' + wr.reason + ')');
  // launch branch: the admin who lifts the limit is told every reason it stood on
  const lift = await A(`/users/${me.address}/unflag`, { note: 'checked' });
  check(lift.ok && !lift.pending, 'one admin lifts the limit');
  check(/Limit \(keeps beating the house; superhuman swish rate\) lifted for /.test(s.output()), 'the notice of the lifted limit names both reasons');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'flag reasons: FAILED ' + failed() : 'flag reasons: all checks passed'); process.exit(failed() ? 1 : 0);
