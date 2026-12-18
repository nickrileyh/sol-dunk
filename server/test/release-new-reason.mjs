// Security round 339 (launch): with two admins, lifting a hold on an account ahead of what it put in is a request a
// second admin confirms, within a day. The account keeps playing ordinary runs while the request waits, so a new
// reason (a big win) could be added after the first admin looked, and the second admin's confirm lifted that too:
// nobody who asked for the release had seen it.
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
function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
async function playRun(c, di, bet, skill, salt) {
  const s = await c.api('/api/run/start', { difficulty: di, lamports: bet, clientSeed: 'r339' + salt });
  if (s.status !== 200) return s;
  let L = 1, seed = s.levelSeed;
  for (;;) {
    const r = await c.api('/api/run/level', { runId: s.runId, level: L, taps: taps(seed, di, L, skill, salt + ':' + L) });
    if (r.status !== 'checkpoint') return r;
    const n = await c.api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed;
  }
}
let salt = 0;
async function duel(mark, rival, stake) {
  const m = await mark.api('/api/duel/start', { clientSeed: 'r339mark' + (++salt), stakeLamports: stake });
  await mark.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const r = await rival.api('/api/duel/start', { clientSeed: 'r339rival' + salt, stakeLamports: stake });
  if (!r.runId) return r;
  return rival.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'r' + salt) });
}
const reasons = (h) => h ? [h.reason, ...(h.also || [])] : [];
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, TWO_PERSON_LAMPORTS: String(0.2 * SOL), BIG_WIN_LAMPORTS: String(0.5 * SOL), SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000', RATE_LIMIT: '0' });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const loser = apiClient(s.url), winner = apiClient(s.url);
  await loser.signIn(); const me = await winner.signIn();
  await loser.api('/api/dev/faucet', { lamports: 2 * SOL }); await winner.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  for (let i = 0; i < 3 && !(await winner.api('/api/me')).hold; i++) await duel(loser, winner, 0.2 * SOL);
  const page0 = await alice(`/users/${me.address}`);
  console.log('held for', JSON.stringify(reasons(page0.user.hold)));
  check(!!page0.user.hold, 'the duel winner is held');
  const r1 = await alice(`/users/${me.address}/release`, { note: 'the duels look fine' });
  check(r1.pending === true, 'alice\'s release waits for a second admin');
  // while it waits, the held account keeps playing and wins big
  let i = 0, page = page0;
  while (i < 20 && !reasons(page.user.hold).includes('big win')) { await playRun(winner, 0, 0.02 * SOL, 'perfect', 'w' + i++); page = await alice(`/users/${me.address}`); }
  console.log('after', i, 'runs held for', JSON.stringify(reasons(page.user.hold)), 'ahead was', r1.aheadLamports / SOL);
  check(reasons(page.user.hold).includes('big win'), 'a big win while the request waits adds a reason');
  const r2 = await bob(`/users/${me.address}/release`, { note: 'the duels look fine', approval: r1.approval });
  const after = await alice(`/users/${me.address}`);
  console.log('bob confirm:', JSON.stringify(r2).slice(0, 300), '| hold now', JSON.stringify(reasons(after.user.hold)));
  check(!!after.user.hold && reasons(after.user.hold).includes('big win'), 'bob\'s confirm of a release asked before the big win doesn\'t lift the big win nobody asked about');
  check(r2.status === 400 && /big win/.test(r2.error || r2.message || JSON.stringify(r2)), 'and he is told what is new since alice asked');
  const r3 = await alice(`/users/${me.address}/release`, { note: 'looked at the big win too' });
  const r4 = await bob(`/users/${me.address}/release`, { note: 'agreed', approval: r3.approval });
  check(r4.ok && (await alice(`/users/${me.address}`)).user.hold == null, 'asked again after looking, a confirm lifts every reason');
  s.kill();
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await stopAll(); console.log(failed() ? 'release new reason: FAILED ' + failed() : 'release new reason: all checks passed'); process.exit(failed() ? 1 : 0);
