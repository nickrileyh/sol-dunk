// Cheats that have been closed, kept as checks so they stay closed (server/SECURITY.md, "What an attacker wants"):
// copying the pot leader's flight from the ghost to tie for first, and dodging the per-player rate limits by signing
// in more than once.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const POTS = require('../../src/pots.cjs');

const flyPot = (seed, skill, salt) => {
  const st = E.createState(POTS.course(seed, 'doors')), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, rings: st.outcomes.length };
};

(async () => {
  // ---- the daily pot: nobody gets another player's taps while the pot is open, so a flight can't be copied
  const fee = 50_000_000;
  const srv = await bootServer({ POT_THEME: 'doors', POT_ENTRY_LAMPORTS: String(fee) });
  const A = apiClient(srv.url), X = apiClient(srv.url), Y = apiClient(srv.url), anon = apiClient(srv.url);
  for (const c of [A, X, Y]) { await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1e9 }); }
  const p0 = await anon.api('/api/pot');
  // an honest player flies the course well, a few times
  let best = null;
  for (let i = 0; i < 4; i++) {
    const s = await A.api('/api/pot/start', {});
    const f = flyPot(p0.seed, 'good', 'honest' + i);
    const r = await A.api('/api/pot/finish', { runId: s.runId, taps: f.taps });
    if (r.improved) best = f;
  }
  const seen = await anon.api('/api/pot');
  check(seen.leader && seen.leader.rings === best.rings, 'pot: the board still shows the leader\'s rings and score');
  check(seen.leader && !seen.leader.taps, 'pot: the leader\'s taps are not handed to anyone who asks for the pot');
  const xs = await X.api('/api/pot/start', {});
  check(!xs.ghost || xs.ghost.name !== 'Leader', 'pot: another player\'s attempt doesn\'t get the leader\'s flight as its ghost');
  check(!xs.pot.leader.taps, 'pot: an attempt\'s view of the pot has no taps of another player');
  // two accounts of one person try to copy whatever flight they were given, to tie the leader and share first place
  const stolen = (seen.leader && seen.leader.taps) || (xs.ghost && xs.ghost.name === 'Leader' && xs.ghost.taps) || null;
  check(!stolen, 'pot: there is no leader\'s flight to copy');
  await X.api('/api/pot/finish', { runId: xs.runId, taps: stolen || [0] });
  const ys = await Y.api('/api/pot/start', {});
  await Y.api('/api/pot/finish', { runId: ys.runId, taps: stolen || [0] });
  const before = await Promise.all([A, X, Y].map(async (c) => (await c.api('/api/me')).balance));
  await A.api('/api/dev/pot/advance', {});
  const after = await Promise.all([A, X, Y].map(async (c) => (await c.api('/api/me')).balance));
  const won = after.map((b, i) => b - before[i]), pool = Math.floor(6 * fee * (1 - POTS.RAKE));
  check(won[0] >= Math.floor(pool * 0.5), 'pot: the honest leader keeps first place\'s share ' + JSON.stringify({ won, pool }));
  check(won[1] < won[0] && won[2] < won[0], 'pot: neither copying account ties the leader for first ' + JSON.stringify({ won, pool }));
  // a player still races their own best
  const a5 = await A.api('/api/pot/start', {});
  check(a5.ghost === null || a5.ghost.name === 'Your best', 'pot: a player\'s ghost is their own best');
  srv.kill();

  // ---- rate limits count per wallet, however many sign-in tokens it holds
  const rl = await bootServer({ RATE_LIMIT: '1' });
  const P = apiClient(rl.url), kp = (await P.signIn()).r && P.kp;
  const t1 = P.token;
  const Q = apiClient(rl.url); await Q.signIn(kp);
  const t2 = Q.token;
  check(t1 && t2 && t1 !== t2, 'two sign-ins give two tokens for one wallet');
  let refused = 0;
  for (let i = 0; i < 40; i++) {
    P.setToken(i % 2 ? t1 : t2);
    const r = await P.api('/api/rakeback/claim', {});
    if (r.status === 429) refused++;
  }
  check(refused >= 10, 'rate limits: one wallet\'s calls are counted together across its tokens (' + refused + ' of 40 refused, limit 30 a minute)');
  rl.kill();

  await stopAll();
  if (failed()) { console.log(`cheats: ${failed()} check(s) failed`); process.exit(1); }
  console.log('cheats: all checks passed');
})().catch(async (e) => { console.error(e); await stopAll(); process.exit(1); });
