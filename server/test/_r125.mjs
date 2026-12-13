// round 125 probe (local only): a seed-planning bot on a grown-up account that keeps its edge under the winner check
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin as adminClient, stopAll } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, ADMIN = 'security-test-admin-token-' + 'y'.repeat(32);
const M = Number(process.argv[2] || 43), BET = Number(process.argv[3] || 0.03) * SOL, MAXRUNS = Number(process.argv[4] || 4000);
const fly = (level, skill, salt) => {
  const st = E.createState(level), bot = B.createBot(skill, E.makeRng(salt)), tp = [0]; let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); }
  return { tp, st };
};
const PAY = require('../../src/paytable.cjs');
const CAPX = Number(process.argv[5] || 95), SKILL = process.argv[6] || 'good', TRIES = Number(process.argv[7] || 200);
const planned = (seed, L, salt, total, streak) => { // best of 200 'good' flights: clears, swish share under 0.95, highest total below CAPX
  const level = E.generateLevel(seed, 0, L), pt = PAY.PAYTABLE[0][L - 1]; let best = null, bs = -1;
  for (let j = 0; j < TRIES; j++) {
    const { tp, st } = fly(level, SKILL, salt + ':' + j);
    if (st.result !== 'clear') { if (bs < 0) best = tp; continue; }
    const sw = st.outcomes.filter((o) => o === 'S').length / Math.max(1, st.outcomes.length);
    const a = E.applyLevel(pt, st.outcomes, total, E.DIFFS[0].maxWin, streak);
    const room = CAPX ** (L / E.LEVELS);
    const sc = 1 + (sw <= 0.95 ? 1e4 : 0) + (a.total <= Math.min(room, CAPX) ? 1e6 + a.total : 1e3 - a.total);
    if (sc > bs) { bs = sc; best = tp; }
  }
  return best;
};
const miss = (seed, salt) => { // a human-looking flight that fails level 1
  const level = E.generateLevel(seed, 0, 1);
  for (let j = 0; ; j++) { const { tp, st } = fly(level, 'casual', salt + ':' + j); if (st.result !== 'clear') return tp; }
};
const sv = await bootServer({ ADMIN_TOKEN: ADMIN, YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0',
  WITHDRAW_DAY_USER_LAMPORTS: String(5 * SOL), WITHDRAW_DAY_TOTAL_LAMPORTS: String(20 * SOL) });
const c = apiClient(sv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2 * SOL });
let runs = 0, wins = 0, finals = 0, k = 0, me;
const t0 = Date.now();
while (runs < MAXRUNS) {
  const win = k % (M + 1) === 0; k++;
  const st = await c.api('/api/run/start', { difficulty: 0, lamports: BET, clientSeed: 'rAAA' + runs });
  if (st.status && st.status !== 200) { console.log('start refused', JSON.stringify(st)); break; }
  let L = 1, seed = st.levelSeed, r, tot = 1, stk = 0;
  for (;;) {
    r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: win ? planned(seed, L, 'p' + runs + ':' + L, tot, stk) : miss(seed, 'm' + runs) });
    if (r.status !== 'checkpoint') break;
    tot = r.total; stk = r.streak || 0;
    const n = await c.api('/api/run/continue', { runId: st.runId }); L = n.level; seed = n.levelSeed;
  }
  runs++;
  if (r.status === 'final' || r.status === 'maxwin') wins++;
  if (r.status === 'final') { finals++; if (finals <= 3) console.log('final total', r.total, 'level', L); } if (win && r.status !== 'final' && wins < 3) console.log('planned run ended', r.status, 'at level', L, r.total);
  if (runs % 250 === 0 || runs === MAXRUNS) {
    me = await c.api('/api/me');
    console.log(`runs ${runs} wins ${wins} finals ${finals} balance ${(me.balance / SOL).toFixed(2)} flagged ${me.flagged} hold ${me.hold} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    if (me.flagged || me.hold) break;
  }
}
me = await c.api('/api/me');
const A = adminClient(sv.url, ADMIN);
const before = (await A('/reviews')).reviews.map((x) => x.kind + ':' + (x.details && (x.details.reason || JSON.stringify(x.details.reasons))));
const w1 = await c.api('/api/withdraw', { lamports: 5 * SOL });
const w2 = await c.api('/api/withdraw', { lamports: 5 * SOL });
const rv = (await A('/reviews')).reviews.filter((x) => x.kind === 'withdrawal').map((x) => x.details.reasons);
console.log(JSON.stringify({ runs, wins, finals, balanceSOL: me.balance / SOL, profitSOL: me.balance / SOL - 2, flagged: me.flagged, hold: me.hold, reviewsBefore: before, w1: w1.status, w2: w2.status, withdrawalReasons: rv }));
sv.kill(); stopAll(); process.exit(0);
