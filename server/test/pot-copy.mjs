// The daily pot's course is the same for everyone, so one person with several accounts could hand the same good
// flight in on each: the copies tie and share their places (two accounts in the lead would take four fifths of the
// pot, three all of it). A flight that would become a best but repeats another entrant's best counts for nothing
// (potCopy in server.mjs). These checks: an exact copy, a copy cut short, two copies handed in at the same moment (one
// counts), honest flights of many skills all count, the copies win nothing at midnight, and the operator hears of it.
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const POTS = require('../../src/pots.cjs');
const DU = require('../../src/duel.cjs');

const fly = (seed, skill, salt) => {
  const st = E.createState(POTS.course(seed, 'doors')), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, rings: st.outcomes.length };
};
// a flight long enough to judge (DU.COPY_MIN taps and then some)
const longFlight = (seed, skill, tag) => {
  for (let i = 0; i < 200; i++) { const f = fly(seed, skill, tag + i); if (f.taps.length >= 40 && f.rings >= 6) return f; }
  throw new Error('no long flight for ' + skill);
};

(async () => {
  const fee = 50_000_000, ADM = 'pot-copy-test-admin-' + 'k'.repeat(40);
  const s = await bootServer({ POT_THEME: 'doors', POT_ENTRY_LAMPORTS: String(fee), ADMIN_TOKEN: ADM, LOG_LEVEL: 'warn' });
  const AD = admin(s.url, ADM);
  const mk = async () => { const c = apiClient(s.url); const { address } = await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1e9 }); c.address = address; return c; };
  const [A, A2, A3, C, P, Q] = await Promise.all([mk(), mk(), mk(), mk(), mk(), mk()]);
  const seed = (await A.api('/api/pot')).seed;
  const go = async (c, taps) => { const st = await c.api('/api/pot/start', {}); return c.api('/api/pot/finish', { runId: st.runId, taps }); };

  // A flies the course well; it counts
  const fa = longFlight(seed, 'good', 'a');
  const ra = await go(A, fa.taps);
  check(ra.improved === true && !ra.voided && ra.you.rings === fa.rings, `A's own flight counts ${JSON.stringify({ improved: ra.improved, voided: ra.voided, rings: ra.you && ra.you.rings, want: fa.rings })}`);

  // a second account hands in the same taps: it would tie A, so it counts for nothing
  const r2 = await go(A2, fa.taps);
  check(r2.improved === false && r2.voided === 'copy' && r2.you.rings === 0, `the same flight from a second account counts for nothing ${JSON.stringify({ improved: r2.improved, voided: r2.voided, you: r2.you })}`);
  check(r2.place == null, `and puts that account on no place ${JSON.stringify({ place: r2.place })}`);

  // a third account hands in A's flight cut short: fewer rings, still a copy (it would take a lower place for free)
  const cut = fa.taps.slice(0, Math.ceil(fa.taps.length * 0.5));
  const short = DU.fly(POTS.course(seed, 'doors'), cut);
  const r3 = await go(A3, cut);
  check(short.rings > 0 && r3.voided === 'copy' && r3.improved === false, `A's flight cut short is still a copy ${JSON.stringify({ rings: short.rings, voided: r3.voided, improved: r3.improved })}`);

  // honest players of every skill fly the same course their own way: none is taken for a copy
  let honest = 0, wrongly = [];
  const skills = ['novice', 'casual', 'average', 'good', 'pro'];
  for (let i = 0; i < 10; i++) {
    const c = await mk(), f = fly(seed, skills[i % skills.length], 'h' + i);
    const r = await go(c, f.taps);
    if (r.voided) wrongly.push({ skill: skills[i % skills.length], taps: f.taps.length }); else if (r.improved) honest++;
  }
  check(!wrongly.length && honest === 10, `ten honest flights of five skills all count ${JSON.stringify({ honest, wrongly })}`);
  const rc = await go(C, longFlight(seed, 'pro', 'c').taps);
  check(rc.improved === true && !rc.voided, `another good flight of the same course counts ${JSON.stringify({ improved: rc.improved, voided: rc.voided })}`);

  // two accounts hand in one new flight at the same moment: one of them counts, never both
  const g = longFlight(seed, 'good', 'g');
  const [sp, sq] = await Promise.all([P.api('/api/pot/start', {}), Q.api('/api/pot/start', {})]);
  const [rp, rq] = await Promise.all([P.api('/api/pot/finish', { runId: sp.runId, taps: g.taps }), Q.api('/api/pot/finish', { runId: sq.runId, taps: g.taps })]);
  const counted = [rp, rq].filter((r) => r.improved && !r.voided).length, copies = [rp, rq].filter((r) => r.voided === 'copy').length;
  check(counted === 1 && copies === 1, `the same flight handed in at once from two accounts counts once ${JSON.stringify([rp, rq].map((r) => ({ improved: r.improved, voided: r.voided, error: r.error })))}`);

  // the operator sees which accounts, and hears of it
  const rv = await AD('/reviews');
  const mine = (rv.reviews || []).filter((x) => x.kind === 'void' && x.details && /another account/.test(x.details.why || ''));
  check(mine.some((x) => x.address === A2.address && x.details.other === A.address), `the copy is on the review list with the account it repeats ${JSON.stringify(mine.map((x) => ({ a: x.address && x.address.slice(0, 6), other: x.details.other && x.details.other.slice(0, 6) })))}`);
  check(mine.length === 3, `one review for each copy ${mine.length}`);
  check(/repeats the best flight of account/.test(s.output()), 'and an alert names both accounts');

  // a player who repeats their own best still just doesn't improve (no copy of anyone)
  const ra2 = await go(A, fa.taps);
  check(!ra2.voided && ra2.improved === false, `A handing in their own flight again isn't a copy ${JSON.stringify({ improved: ra2.improved, voided: ra2.voided })}`);

  // at midnight the copies win nothing
  const before = {}, after = {};
  for (const c of [A, A2, A3, C, P, Q]) before[c.address] = (await c.api('/api/me')).balance;
  await A.api('/api/dev/pot/advance', {});
  for (const c of [A, A2, A3, C, P, Q]) after[c.address] = (await c.api('/api/me')).balance;
  const won = (c) => after[c.address] - before[c.address];
  check(won(A2) === 0 && won(A3) === 0, `the copying accounts win nothing ${JSON.stringify({ A2: won(A2), A3: won(A3) })}`);
  check(won(P) === 0 || won(Q) === 0, `of the two handed in at once, at most one wins ${JSON.stringify({ P: won(P), Q: won(Q) })}`);
  const L = (await A.api('/api/pot')).last;
  check(L && L.me && L.me.place >= 1, `A, who flew it first, keeps a place ${JSON.stringify(L && L.me)}`);

  await stopAll();
  console.log(failed() ? `${failed()} check(s) failed` : 'pot copies: all checks passed');
  process.exitCode = failed() ? 1 : 0;
})().catch(async (e) => { console.error(e); await stopAll(); process.exitCode = 1; });
