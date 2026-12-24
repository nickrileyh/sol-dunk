// Security round 805: what pausing play stops. A pause refuses new runs, specials, duels and pot attempts, and going
// on from a checkpoint takes the run's whole cover back like a new bet, so it is refused too: a run at a checkpoint can
// only be cashed out while play is paused. A level already in flight when the pause comes can still be finished.
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, T = 'p'.repeat(40);
const fly = (seed, di, L, salt) => {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot('perfect', E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
};
try {
  const s = await bootServer({ RATE_LIMIT: '0', ADMIN_TOKEN: T });
  const op = admin(s.url, T);
  const A = apiClient(s.url); await A.signIn(); await A.api('/api/dev/faucet', { lamports: 1 * SOL });
  // a run at checkpoint 1 when play is paused
  const r1 = await A.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'pausecp1' });
  const l1 = await A.api('/api/run/level', { runId: r1.runId, level: 1, taps: fly(r1.levelSeed, 0, 1, 'a') });
  check(l1.status === 'checkpoint', 'the run reaches checkpoint 1: ' + l1.status);
  check((await op('/pause', { play: true })).status === 200, 'an admin pauses play');
  const c1 = await A.api('/api/run/continue', { runId: r1.runId, from: 1 });
  check(c1.status === 503 && /paused/.test(c1.error) && /Cash out/.test(c1.error), 'going on from the checkpoint is refused while play is paused: ' + JSON.stringify(c1).slice(0, 160));
  const st1 = await A.api('/api/run/' + r1.runId);
  check((st1.run || st1).status === 'checkpoint', 'and the run is still at its checkpoint: ' + JSON.stringify(st1).slice(0, 120));
  const co = await A.api('/api/run/cashout', { runId: r1.runId });
  check(!co.error && co.payoutLamports > 0, 'it can be cashed out: ' + JSON.stringify(co).slice(0, 120));
  check(/paused/.test((await A.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'pausenew' })).error || ''), 'a new run is refused too');
  // a level already in flight when the pause comes is finished as usual
  await op('/pause', { play: false });
  const r2 = await A.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'pausefly' });
  await op('/pause', { play: true });
  const l2 = await A.api('/api/run/level', { runId: r2.runId, level: 1, taps: fly(r2.levelSeed, 0, 1, 'b') });
  check(l2.status === 'checkpoint', 'a level in flight when play is paused is still judged: ' + (l2.status || l2.error));
  // and once play is back on, going on works again
  await op('/pause', { play: false });
  const c2 = await A.api('/api/run/continue', { runId: r2.runId, from: 1 });
  check(!c2.error && c2.level === 2, 'once play is back on, the run goes on: ' + JSON.stringify(c2).slice(0, 120));
  const books = await op('/ledger-check');
  check(books.ok === true, 'the books match');
} catch (e) { check(false, 'pause-continue threw: ' + (e && e.stack || e)); } finally { await stopAll(); }
if (failed()) console.log(`pause and continue: ${failed()} check(s) failed`); else console.log('pause and continue: all checks passed');
process.exit(failed() ? 1 : 0);
