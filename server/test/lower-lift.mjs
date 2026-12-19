// Taking SOL off a held winner, then lifting the hold alone (security round 132). Lifting a hold, lifting a limit or
// marking an identity verified takes a second admin on an account ahead by TWO_PERSON_LAMPORTS or more, and "ahead"
// counts the balance. One admin could take the balance off first (a negative adjustment needed nobody), lift the hold
// and verify the identity alone with the account no longer ahead, then ask a second admin only for an ordinary-looking
// credit back: the held win went out at once with no review. Now taking SOL off a held, limited or well-ahead account
// is a request a second admin confirms too.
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
  const neg = await alice(`/users/${a}/adjust`, { lamports: -me.balance, note: 'parking it while I look' });
  check(neg.pending === true && /second person/.test(neg.text || ''), 'taking its balance off alone is only a request too: ' + JSON.stringify(neg).slice(0, 160));
  const after = await winner.api('/api/me');
  check(after.balance === me.balance && after.hold === true, 'so its balance and its hold stay');
  check((await alice(`/users/${a}/release`, {})).pending === true, 'and releasing it alone is still only a request');
  check((await alice(`/users/${a}/kyc`, { status: 'verified' })).pending === true, 'and so is marking its identity verified');
  const w = await winner.api('/api/withdraw', { lamports: Math.floor(me.balance * 0.9) });
  check(w.status === 'review', 'its withdrawal still waits for a person: ' + w.status);
  // an account not held and not ahead: taking SOL off it needs nobody, as before
  const lme = await loser.api('/api/me');
  const ln = await alice(`/users/${lme.address}/adjust`, { lamports: -0.1 * SOL, note: 'fee taken back' });
  check(ln.ok && !ln.pending, 'taking SOL off an account behind what it put in needs one admin, as before: ' + JSON.stringify(ln).slice(0, 120));
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'lower then lift: FAILED' : 'lower then lift: all checks passed');
process.exit(failed() ? 1 : 0);
