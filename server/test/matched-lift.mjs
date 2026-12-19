// A held winner's duel mark that a rival is flying against, hiding it from the second-admin check (security round
// 156). Round 151 counted a stake on an open run toward how far an account is ahead (stakedTotal), but only runs
// 'playing' or 'checkpoint' and marks 'waiting': a mark becomes 'matched' while a rival flies against it, and a hold
// refunds only the marks still waiting. So a winner whose mark was being flown when the hold came looked that stake
// less ahead, and one admin could lift the hold alone. Now a matched mark counts too, as it does everywhere else.
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs');
const T = (c) => c.repeat(40), SOL = 1e9;
const fly = (seed, salt) => {
  const st = E.createState(DU.generate(seed)), bot = B.createBot('pro', E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, TWO_PERSON_LAMPORTS: String(0.1 * SOL) });
  const alice = admin(s.url, T('b'));
  const loser = apiClient(s.url), winner = apiClient(s.url);
  await loser.signIn(); await winner.signIn();
  await loser.api('/api/dev/faucet', { lamports: 2 * SOL }); await winner.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  // one thrown duel: the winner is ahead of what it put in, under the always-reviewed duel line, so not held
  const m = await loser.api('/api/duel/start', { clientSeed: 'mlmark1', stakeLamports: 0.2 * SOL });
  await loser.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const r = await winner.api('/api/duel/start', { clientSeed: 'mlrival1', stakeLamports: 0.2 * SOL });
  await winner.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'r1') });
  const me = await winner.api('/api/me'), a = me.address, ahead = me.balance - 0.5 * SOL;
  check(!me.hold && ahead >= 0.1 * SOL, 'the winner is ahead by ' + ahead / SOL + ' SOL and not held');
  // it sets a mark of its own, and a rival starts flying against it (the mark is now 'matched')
  const stake = 0.2 * SOL;
  const mk = await winner.api('/api/duel/start', { clientSeed: 'mlmark2', stakeLamports: stake });
  const fin = await winner.api('/api/duel/finish', { runId: mk.runId, taps: fly(mk.seed, 'm2') });
  check(!fin.error, 'its mark is set: ' + (fin.error || 'ok'));
  const fl = await loser.api('/api/duel/start', { clientSeed: 'mlrival2', stakeLamports: stake });
  check(!!fl.runId, 'a rival is flying against it: ' + (fl.error || 'ok'));
  // a hold comes while the rival flies (here an admin's; the winner review's works the same)
  const h = await alice(`/users/${a}/hold`, { reason: 'look at the duels' });
  check(!h.pending && (await winner.api('/api/me')).hold, 'the winner is held');
  const rel = await alice(`/users/${a}/release`, {});
  check(rel.pending === true, 'with its mark being flown against, releasing it alone is still only a request: ' + JSON.stringify(rel).slice(0, 160));
  const kyc = await alice(`/users/${a}/kyc`, { status: 'verified' });
  check(kyc.pending === true, 'and so is marking its identity verified: ' + JSON.stringify(kyc).slice(0, 160));
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'matched mark then lift: FAILED' : 'matched mark then lift: all checks passed');
process.exit(failed() ? 1 : 0);
