// The special levels open once a player has bet SP.UNLOCK entries in regular runs, so that by then their runs have
// shown how well they play and raised where their levels start. Security round 306: every bet counted at its start, a
// cash-out at checkpoint 1 too, which pays the bet back. A strong player opened the specials with one top bet on Easy,
// cleared level 1 and took the bet back, and started every special near SP.START: about 146% back over a pro's first
// ten tries at each prize, against about 123% after ten honest 0.05 SOL runs. Now only play at risk counts.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9;
const taps = (seed, L, salt) => {
  const st = E.createState(E.generateLevel(seed, 0, L)), bot = B.createBot('pro', E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
};
try {
  const s = await bootServer({});
  // one top bet, level 1 cleared, the bet taken back at checkpoint 1. The level's seed is the server's, so the bot can
  // miss level 1 now and then; that lost bet was at risk and rightly counts (it opens the specials), so a miss starts
  // over on a fresh account rather than going on with one whose specials are already open.
  let c, need, cashed = false;
  for (let k = 0; k < 12 && !cashed; k++) {
    c = apiClient(s.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2 * SOL });
    const sp0 = await c.api('/api/special'); need = sp0.unlockLamports;
    check(need > 0 && sp0.me.locked === true && sp0.me.playedLamports === 0, 'a new account starts with the specials shut ' + JSON.stringify(sp0.me && [sp0.me.locked, sp0.me.playedLamports]));
    const r = await c.api('/api/run/start', { difficulty: 0, lamports: need, clientSeed: 'unlockfree' + k });
    check(r.status === 200, 'a top Easy bet starts: ' + r.error);
    const l = await c.api('/api/run/level', { runId: r.runId, level: 1, taps: taps(r.levelSeed, 1, 'u' + k) });
    if (l.status === 'checkpoint') { const co = await c.api('/api/run/cashout', { runId: r.runId }); cashed = co.payoutLamports === need; }
  }
  check(cashed, 'the bet came back whole at checkpoint 1');
  const sp1 = await c.api('/api/special');
  check(sp1.me.locked === true && sp1.me.playedLamports === 0, 'a cash-out that only gives the bet back doesn\'t open the specials ' + JSON.stringify([sp1.me.locked, sp1.me.playedLamports]));
  const tryIt = await c.api('/api/special/start', { clientSeed: 'freeentry', slot: 0 });
  check(tryIt.status === 400 && /unlock/.test(tryIt.error || '') && /doesn’t count/.test(tryIt.error || ''), 'and an entry is refused, saying why: ' + tryIt.error);

  // a bet that was at risk counts once the run is over: open while it's in play, it doesn't count yet
  const r2 = await c.api('/api/run/start', { difficulty: 0, lamports: need, clientSeed: 'unlockreal' });
  check((await c.api('/api/special')).me.playedLamports === 0, 'a bet in play doesn\'t count until its run is over');
  await c.api('/api/run/level', { runId: r2.runId, level: 1, taps: [0] }); // down at once: the bet is lost
  const sp2 = await c.api('/api/special');
  check(sp2.me.locked === false && sp2.me.playedLamports === need, 'a lost bet counts and opens the specials ' + JSON.stringify([sp2.me.locked, sp2.me.playedLamports]));
  const ok = await c.api('/api/special/start', { clientSeed: 'realentry', slot: 0 });
  check(ok.status === 200, 'and an entry goes through: ' + ok.error);
  s.kill();
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
if (failed()) { console.log(`special-unlock: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('special-unlock: all checks passed');
