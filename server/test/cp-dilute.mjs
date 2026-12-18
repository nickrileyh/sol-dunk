// Security round 355: the winner check's return line (SHARP_RTP) divided what an account got back by everything it bet,
// cash-outs at checkpoint 1 (and any cash-out paying back no more than the bet) included. Those cash-outs are left out
// of everything else since rounds 24 to 26, as they put almost nothing at risk; here they still counted, at about 100%
// back, so a winning account could pull its return under the line by cashing out at checkpoint 1 over and over, for
// next to nothing. Now they're left out of the return line and of its count of runs, as they are elsewhere.
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, ADM = 'cp-dilute-admin-token-0123456789abcdef0';
// a bot that plans each level from its seed (security round 119): the best of many human-like flights
const planned = (seed, L, salt) => {
  const level = E.generateLevel(seed, 0, L); let best = null, bs = -1;
  for (let j = 0; j < 60; j++) {
    const st = E.createState(level), bot = B.createBot('good', E.makeRng(salt + ':' + j)), tp = [0]; let tap = true;
    while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); }
    const sw = st.outcomes.filter((o) => o === 'S').length / Math.max(1, st.outcomes.length);
    const sc = (st.result === 'clear' ? 1000 : 0) + (sw <= 0.8 ? 500 : 0) + st.outcomes.length;
    if (sc > bs) { bs = sc; best = tp; }
  }
  return best;
};
const play = async (pad) => {
  // the return line alone: after 12 results, no steady-winner line, no new-account hold in the way
  const sv = await bootServer({ ADMIN_TOKEN: ADM, SHARP_MIN_RUNS: '12', SHARP_Z_MIN_RUNS: '100000', NEW_WIN_RESULTS: '1' });
  const c = apiClient(sv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 3 * SOL });
  let cashed = 0, cashBet = 0, cashBack = 0;
  for (let i = 0; i < pad; i++) { // cash out at checkpoint 1, again and again
    const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.05 * SOL, clientSeed: 'cashout' + i });
    if (st.error) break;
    const r = await c.api('/api/run/level', { runId: st.runId, level: 1, taps: planned(st.levelSeed, 1, 'c' + i) });
    cashBet += 0.05 * SOL;
    if (r.status === 'checkpoint') { const co = await c.api('/api/run/cashout', { runId: st.runId }); cashed++; cashBack += co.payoutLamports || 0; }
  }
  let flaggedAt = null, runs = 0;
  for (; runs < 14 && flaggedAt == null; runs++) {
    const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'planned' + runs });
    if (st.error) break;
    let L = 1, seed = st.levelSeed;
    for (;;) {
      const r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: planned(seed, L, 'pl' + runs + ':' + L) });
      if (r.status !== 'checkpoint') break;
      const n = await c.api('/api/run/continue', { runId: st.runId }); L = n.level; seed = n.levelSeed;
    }
    if ((await c.api('/api/me')).flagged) flaggedAt = runs + 1;
  }
  const rv = ((await admin(sv.url, ADM)('/reviews')).reviews || []).find((x) => x.kind === 'flag');
  sv.kill();
  return { cashed, back: cashBet ? +(cashBack / cashBet).toFixed(3) : null, runs, flaggedAt, reason: rv && rv.details && rv.details.reason };
};
try {
  const plain = await play(0);
  if (process.env.VERBOSE) console.log('plain', JSON.stringify(plain));
  check(plain.flaggedAt != null && plain.reason === 'high return', 'a planning bot\'s winning runs cross the return line: ' + JSON.stringify(plain));
  const padded = await play(40);
  if (process.env.VERBOSE) console.log('padded', JSON.stringify(padded));
  check(padded.cashed >= 36 && padded.back >= 0.9, 'it cashes out at checkpoint 1 nearly every time, for about its bet back: ' + JSON.stringify(padded));
  check(padded.flaggedAt != null && padded.reason === 'high return', 'those cash-outs don\'t pull its return back under the line: ' + JSON.stringify(padded));
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
process.exit(failed() ? 1 : 0);
