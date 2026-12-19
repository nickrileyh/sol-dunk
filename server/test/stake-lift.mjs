// A held winner's stake on an open run, hiding it from the second-admin check (security round 151). Lifting a hold or
// marking an identity verified takes a second admin on an account ahead by TWO_PERSON_LAMPORTS or more, and "ahead"
// counted the balance, withdrawals and deposits, but not SOL out on a run still open. A held account may still play
// ordinary runs, so it put most of its balance on one and left it open: for as long as it stayed open the account
// looked no longer ahead, one admin (or one stolen token) lifted the hold and verified the identity alone, and the
// stake came back once the run was cashed out. Now a stake on an open run, or a duel mark waiting, counts too.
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
let salt = 0;
async function duel(mark, rival, stake) {
  const m = await mark.api('/api/duel/start', { clientSeed: 'lowermark' + (++salt), stakeLamports: stake });
  await mark.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const r = await rival.api('/api/duel/start', { clientSeed: 'lowerrival' + salt, stakeLamports: stake });
  if (!r.runId) return r;
  return rival.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'r' + salt) });
}
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, TWO_PERSON_LAMPORTS: String(0.2 * SOL) });
  const alice = admin(s.url, T('b'));
  const loser = apiClient(s.url), winner = apiClient(s.url);
  await loser.signIn(); await winner.signIn();
  await loser.api('/api/dev/faucet', { lamports: 2 * SOL }); await winner.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  for (let i = 0; i < 3 && !(await winner.api('/api/me')).hold; i++) await duel(loser, winner, 0.2 * SOL);
  const me = await winner.api('/api/me'), a = me.address;
  check(me.hold === true && me.balance > 0.7 * SOL, 'the winner of thrown duels is held, ahead of what it put in: ' + JSON.stringify({ hold: me.hold, balance: me.balance }));
  check((await alice(`/users/${a}/release`, {})).pending === true, 'releasing it alone is only a request');
  // the held account puts most of its balance on a run and leaves it open. "Ahead" counts the balance, not a
  // stake out on an open run, so for as long as the run is open the account looks no longer ahead
  const bet = Math.min(Math.floor(me.balance * 0.95), 0.5 * SOL);
  const run = await winner.api('/api/run/start', { difficulty: 0, lamports: bet, clientSeed: 'stakelift1' });
  check(!run.error && (await winner.api('/api/me')).balance === me.balance - bet, 'a held account can still put its balance on an ordinary run: ' + (run.error || 'ok'));
  const rel = await alice(`/users/${a}/release`, {});
  check(rel.pending === true, 'with its stake out on an open run, releasing it alone is still only a request');
  const kyc = await alice(`/users/${a}/kyc`, { status: 'verified' });
  check(kyc.pending === true, 'and so is marking its identity verified: ' + JSON.stringify(kyc).slice(0, 120));
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'stake then lift: FAILED' : 'stake then lift: all checks passed');
process.exit(failed() ? 1 : 0);
