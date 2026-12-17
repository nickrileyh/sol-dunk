// Lifting a hold or a limit alone. A hold (a big win, a new account far ahead, a duel or pot paid for by another
// account) sends the player's withdrawals to review, and a limit does the same. One admin could lift either, and from
// then on the player's withdrawals under WITHDRAW_REVIEW_LAMPORTS went out by themselves, so one person (or one stolen
// admin token) could let a held win leave with nobody else looking. Now, with two or more admins, lifting a hold or a
// limit on an account ahead by TWO_PERSON_LAMPORTS or more is a request a different admin confirms, and so is approving
// a withdrawal that a hold, a limit or the new-winner review sent to review (round 60: it took the same SOL out alone),
// and marking such an account's identity verified, which opens withdrawals past KYC_WITHDRAW_LAMPORTS (round 63).
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const T = (c) => c.repeat(40);
const SOL = 1e9;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fly = (seed, salt) => {
  const st = E.createState(DU.generate(seed)), bot = B.createBot('pro', E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
let salt = 0;
// one duel the mark throws (one flap and down): the rival wins it
async function duel(mark, rival, stake) {
  const m = await mark.api('/api/duel/start', { clientSeed: 'relmark' + (++salt), stakeLamports: stake });
  await mark.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const r = await rival.api('/api/duel/start', { clientSeed: 'relrival' + salt, stakeLamports: stake });
  if (!r.runId) return r;
  return rival.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'r' + salt) });
}
// two players from one network: after two thrown duels the winner is held (the duel-pair check), ahead of what it put in
async function heldWinner(url) {
  const loser = apiClient(url), winner = apiClient(url);
  await loser.signIn(); await winner.signIn();
  await loser.api('/api/dev/faucet', { lamports: 2 * SOL }); await winner.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  for (let i = 0; i < 3 && !(await winner.api('/api/me')).hold; i++) { const d = await duel(loser, winner, 0.2 * SOL); if (process.env.DBG) console.log('DUEL', JSON.stringify(d).slice(0, 200)); }
  return { loser, winner };
}
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, TWO_PERSON_LAMPORTS: String(0.2 * SOL) });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const { loser, winner } = await heldWinner(s.url);
  const me = await winner.api('/api/me'), addr = me.address;
  check(me.hold && me.balance > 0.8 * SOL, 'the winner of two thrown duels is held, 0.3 SOL or more ahead: ' + JSON.stringify({ hold: me.hold, balance: me.balance }));

  // ---- a hold
  const r1 = await alice(`/users/${addr}/release`, { note: 'looked fine to me' });
  check(r1.pending === true && r1.aheadLamports >= 0.3 * SOL && /SOL ahead of what it put in/.test(r1.text) && /second person/.test(r1.text), 'releasing it alone is only a request: ' + JSON.stringify(r1).slice(0, 220));
  check((await winner.api('/api/me')).hold === true, 'and it stays held');
  check((await alice('/reviews')).reviews.some((x) => x.kind === 'duel-pair' && x.status === 'open'), 'its review stays open');
  const w = await winner.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(w.status === 'review', 'so its withdrawals still wait for a person: ' + w.status);
  await sleep(300);
  check(/alice asks to user release/.test(s.output()), 'an alert says a release is waiting');
  check((await alice(`/users/${addr}/release`, { note: 'looked fine to me', approval: r1.approval })).status === 403, 'she can\'t confirm her own request');
  const r2 = await bob(`/users/${addr}/release`, { note: 'looked fine to me', approval: r1.approval });
  check(r2.ok && !r2.pending && r2.hold === false, 'a second admin confirms it, and the hold is lifted');
  check(!(await alice('/reviews')).reviews.some((x) => x.kind === 'duel-pair' && x.status === 'open'), 'and its review is closed');
  const trail = (await pool.query(`select actor, action from audit where target = $1 or action like 'approval.%' order by id`, [addr])).rows.map((r) => r.actor.split('@')[0] + ':' + r.action).filter((x) => /release|approval/.test(x));
  check(trail.join() === 'alice:approval.request,bob:approval.confirm,bob:user.release', 'the audit log has who asked and who lifted it: ' + trail.join());

  // ---- an account not ahead: one admin, as before
  const lme = await loser.api('/api/me');
  await alice(`/users/${lme.address}/hold`, { reason: 'checking' });
  const lr = await alice(`/users/${lme.address}/release`, {});
  check(lr.ok && !lr.pending && lr.hold === false, 'an account behind what it put in is released by one admin at once');
  check((await alice(`/users/${addr}/hold`, { reason: 'again' })).hold === true, 'putting a hold on is never held up');

  // ---- approving a withdrawal the hold sent to review: the same SOL out with the hold still on, so the same rule
  // the first one is dealt with (one withdrawal waits for review at a time: launch prep round 86)
  check((await alice(`/withdrawals/${w.id}/reject`, { note: 'asked again later' })).ok, 'its first withdrawal is rejected, back to the balance');
  const wh = await winner.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(wh.status === 'review', 'held again, its withdrawal waits for review: ' + wh.status);
  const wstat = async (id) => (await pool.query('select status from withdrawals where id = $1', [id])).rows[0].status;
  const a1 = await alice(`/withdrawals/${wh.id}/approve`, { note: 'small, let it go' });
  check(a1.pending === true && a1.aheadLamports >= 0.3 * SOL && /was held/.test(a1.text) && await wstat(wh.id) === 'review',
    'approving it alone, though it is far under the two-person line for withdrawals, is only a request: ' + JSON.stringify(a1).slice(0, 220));
  check((await alice(`/withdrawals/${wh.id}/approve`, { approval: a1.approval })).status === 403, 'she can\'t confirm it herself');
  const a2 = await bob(`/withdrawals/${wh.id}/approve`, { approval: a1.approval });
  check(a2.ok && !a2.pending && ['queued', 'sending', 'sent'].includes(await wstat(wh.id)), 'a second admin confirms it, and it goes out');
  await alice(`/users/${lme.address}/hold`, { reason: 'checking' });
  const lw = await loser.api('/api/withdraw', { lamports: 0.1 * SOL });
  const la = await alice(`/withdrawals/${lw.id}/approve`, {});
  check(lw.status === 'review' && la.ok && !la.pending && ['queued', 'sending', 'sent'].includes(await wstat(lw.id)), 'a held account behind what it put in: one admin approves its withdrawal, as before');

  // ---- a limit
  await alice(`/users/${addr}/flag`, { reason: 'checking' });
  const u1 = await alice(`/users/${addr}/unflag`, {});
  check(u1.pending === true && (await winner.api('/api/me')).flagged === true, 'lifting a limit on an account ahead is a request too');
  const u2 = await bob(`/users/${addr}/unflag`, { approval: u1.approval });
  check(u2.ok && u2.flagged === false, 'and a second admin lifts it');
  const mix = await bob(`/users/${addr}/release`, { approval: u1.approval });
  check(mix.status === 400, 'a confirmation for one thing can\'t lift another: ' + JSON.stringify(mix).slice(0, 120));
  const none = await alice(`/users/${addr}/unflag`, {});
  check(none.ok && !none.pending, 'lifting a limit that isn\'t there needs nobody');

  // ---- marking an identity verified opens withdrawals past KYC_WITHDRAW_LAMPORTS: on an account ahead, a second admin (round 63)
  const k1 = await alice(`/users/${addr}/kyc`, { status: 'verified' });
  check(k1.pending === true && k1.aheadLamports >= 0.3 * SOL && (await winner.api('/api/me')).kyc !== 'verified', 'marking the winner verified alone is only a request: ' + JSON.stringify(k1).slice(0, 200));
  check((await alice(`/users/${addr}/kyc`, { status: 'verified', approval: k1.approval })).status === 403, 'she can\'t confirm it herself');
  const k2 = await bob(`/users/${addr}/kyc`, { status: 'verified', approval: k1.approval });
  check(k2.ok && !k2.pending && k2.kyc === 'verified', 'a second admin confirms it: ' + JSON.stringify(k2).slice(0, 160));
  const k3 = await alice(`/users/${addr}/kyc`, { status: 'rejected' });
  check(k3.ok && !k3.pending && k3.kyc === 'rejected', 'taking it back needs nobody');
  const lAddr = (await loser.api('/api/me')).address;
  const k4 = await alice(`/users/${lAddr}/kyc`, { status: 'verified' });
  check(k4.ok && !k4.pending && k4.kyc === 'verified', 'an account behind what it put in is verified by one admin');
  await pool.end();
  s.kill();

  // ---- one admin: nobody to ask
  const s2 = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKEN: T('a'), TWO_PERSON_LAMPORTS: String(0.2 * SOL) });
  const root = admin(s2.url, T('a'));
  const { winner: w2 } = await heldWinner(s2.url);
  const m2 = await w2.api('/api/me');
  const one = await root(`/users/${m2.address}/release`, {});
  check(m2.hold && one.ok && !one.pending && one.hold === false, 'with one admin a release happens at once');
  s2.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`lifting holds: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('lifting holds: all checks passed');
