// Security round 805: what pausing play stops. A pause refuses new runs, specials, duels and pot attempts, and going
// on from a checkpoint takes the run's whole cover back like a new bet, so it is refused too: a run at a checkpoint can
// only be cashed out while play is paused. A level already in flight when the pause comes can still be finished.
// Round 811: the same for a stake the account can no longer place, after an admin flags it. Round 812: and for a wallet
// taken off the closed beta's list.
import { createRequire } from 'node:module';
import nacl from 'tweetnacl'; import bs58 from 'bs58';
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
  // security round 811: a run started before its account was flagged can't go on at a stake the account can no longer
  // place (a flagged account's bets are capped at 10 times the minimum); it can be cashed out
  const F = apiClient(s.url); const fa = (await F.signIn()).address; await F.api('/api/dev/faucet', { lamports: 2 * SOL });
  const r3 = await F.api('/api/run/start', { difficulty: 0, lamports: 0.2 * SOL, clientSeed: 'flagcp1' });
  const l3 = await F.api('/api/run/level', { runId: r3.runId, level: 1, taps: fly(r3.levelSeed, 0, 1, 'c') });
  check(l3.status === 'checkpoint', 'a 0.2 SOL run reaches checkpoint 1: ' + l3.status);
  check((await op('/users/' + fa + '/flag', { reason: 'suspected bot' })).status === 200, 'an admin flags the account');
  const c3 = await F.api('/api/run/continue', { runId: r3.runId, from: 1 });
  check(c3.status === 400 && /limited to 0\.01 SOL/.test(c3.error) && /only be cashed out/.test(c3.error), 'going on at the old stake is refused: ' + JSON.stringify(c3).slice(0, 160));
  const co3 = await F.api('/api/run/cashout', { runId: r3.runId });
  check(!co3.error && co3.payoutLamports > 0, 'and the run is cashed out at its checkpoint: ' + JSON.stringify(co3).slice(0, 120));
  // a stake inside the cap goes on as before
  const r4 = await F.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'flagsmall' });
  const l4 = await F.api('/api/run/level', { runId: r4.runId, level: 1, taps: fly(r4.levelSeed, 0, 1, 'd') });
  const c4 = l4.status === 'checkpoint' ? await F.api('/api/run/continue', { runId: r4.runId, from: 1 }) : l4;
  check(!c4.error && c4.level === 2, 'a flagged account\'s run at a stake inside its cap goes on: ' + JSON.stringify(c4).slice(0, 120));
  const books = await op('/ledger-check');
  check(books.ok === true, 'the books match');
  // security round 812: the closed beta. A wallet taken off the list mid-run can't go on from its checkpoint either
  await stopAll();
  const kp = nacl.sign.keyPair(), addr = bs58.encode(kp.publicKey);
  const s2 = await bootServer({ RATE_LIMIT: '0', ADMIN_TOKEN: T, ACCESS: 'allowlist', ALLOWLIST: addr });
  const op2 = admin(s2.url, T);
  const L = apiClient(s2.url); await L.signIn(kp); await L.api('/api/dev/faucet', { lamports: 1 * SOL });
  const r5 = await L.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'betacp1' });
  const l5 = await L.api('/api/run/level', { runId: r5.runId, level: 1, taps: fly(r5.levelSeed, 0, 1, 'e') });
  check(l5.status === 'checkpoint', 'a beta player reaches checkpoint 1: ' + l5.status);
  await op2('/allowlist', { remove: [addr] });
  const c5 = await L.api('/api/run/continue', { runId: r5.runId, from: 1 });
  check(c5.status === 403 && /closed beta/.test(c5.error || ''), 'taken off the list, going on is refused: ' + JSON.stringify(c5).slice(0, 160));
  const co5 = await L.api('/api/run/cashout', { runId: r5.runId });
  check(!co5.error && co5.payoutLamports > 0, 'and the run can still be cashed out: ' + JSON.stringify(co5).slice(0, 120));
  const books2 = await op2('/ledger-check');
  check(books2.ok === true, 'the books match there too');
} catch (e) { check(false, 'pause-continue threw: ' + (e && e.stack || e)); } finally { await stopAll(); }
if (failed()) console.log(`pause and continue: ${failed()} check(s) failed`); else console.log('pause and continue: all checks passed');
process.exit(failed() ? 1 : 0);
