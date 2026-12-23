// Security round 341: a hold or a limit stops an account starting duels, because losing a duel on purpose passes its
// money to another player. But duel marks the account made before the hold stayed waiting, and another player could
// still take them on: a mark is already flown (badly, on purpose) and its rival sees the flight, so a partner wallet
// beat all three and took the held account's stakes. A hold or a limit now gives its waiting marks back, and a mark
// from an account under a hold or limit isn't matched.
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs');
const SOL = 1e9, ADMIN = 'r341-admin-token-' + 'm'.repeat(32);
const fly = (seed, salt) => {
  const st = E.createState(DU.generate(seed)), bot = B.createBot('pro', E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
let salt = 0;
async function mark(c, st) { const m = await c.api('/api/duel/start', { clientSeed: 'r341m' + (++salt), stakeLamports: st }); return c.api('/api/duel/finish', { runId: m.runId, taps: [0] }); }
async function take(c, st) {
  const r = await c.api('/api/duel/start', { clientSeed: 'r341r' + (++salt), stakeLamports: st });
  if (!r.runId) return r;
  const f = await c.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'f' + salt) });
  return { matched: !!r.rival, ...f };
}
const s = await bootServer({ ADMIN_TOKEN: ADMIN, RATE_LIMIT: '0', SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000' });
try {
  const A = adminClient(s.url, ADMIN);
  // each case at its own stake, so the partner's own unmatched flights from one case aren't marks the next case meets
  const stakes = (await apiClient(s.url).api('/api/duel')).stakes.map((x) => x.stakeLamports);
  for (const [k, how] of ['hold', 'flag'].entries()) {
    const st = stakes[k];
    const held = apiClient(s.url), partner = apiClient(s.url), h = await held.signIn(); await partner.signIn();
    await held.api('/api/dev/faucet', { lamports: 1 * SOL }); await partner.api('/api/dev/faucet', { lamports: 1 * SOL });
    for (let i = 0; i < 3; i++) await mark(held, st);
    const before = (await held.api('/api/me')).balance;
    await A(`/users/${h.address}/${how}`, { reason: 'checking' });
    await new Promise((r) => setTimeout(r, 500));
    const back = (await held.api('/api/me')).balance;
    let matched = 0; const pBefore = (await partner.api('/api/me')).balance;
    for (let i = 0; i < 3; i++) { const r = await take(partner, st); if (r.matched) matched++; else if (r.runId === undefined && r.status) break; }
    await partner.api('/api/dev/duel/sweep', {});
    const after = (await held.api('/api/me')).balance;
    console.log(how, '| balance with 3 marks out', before / SOL, '| right after the', how, back / SOL, '| marks the partner took', matched, '| held account ends with', after / SOL);
    check((await partner.api('/api/me')).balance <= pBefore, 'the partner gained nothing from them');
    check(matched === 0, `no mark of an account under a ${how} is matched`);
    check(back === 1 * SOL, `a ${how} gives the account's waiting marks back at once`);
    check(after === 1 * SOL, `the account under a ${how} keeps all of its money`);
  }
  // the overview's counts of held and limited accounts counted every account ever saved: a released (or never set) hold
  // is saved as JSON null, which isn't SQL null
  const o = await A('/overview');
  console.log('overview counts', JSON.stringify({ held: o.counts.held, limited: o.counts.limited }));
  check(o.counts.held === 1 && o.counts.limited === 1, 'the overview counts the one held and the one limited account, not every account');
  // round 450: a hold or a limit landing while a partner is already racing the account's mark (or while the account is
  // racing the partner's mark) let the race settle and the partner keep the held account's stake. The winner of a duel
  // against an account under a hold or limit now waits for a person too.
  for (const [k, how] of ['hold', 'flag'].entries()) {
    const st = stakes[2 + k] || stakes[stakes.length - 1];
    const held = apiClient(s.url), partner = apiClient(s.url), h = await held.signIn(); await partner.signIn();
    await held.api('/api/dev/faucet', { lamports: 1 * SOL }); await partner.api('/api/dev/faucet', { lamports: 1 * SOL });
    await mark(held, st);
    const r = await partner.api('/api/duel/start', { clientSeed: 'r450r' + (++salt), stakeLamports: st });
    await A(`/users/${h.address}/${how}`, { reason: 'checking' });
    const f = r.rival ? await partner.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'g' + salt) }) : {};
    const pm = await partner.api('/api/me');
    console.log(how, 'mid-race | partner', f.status, '| partner held', pm.hold);
    check(r.rival && f.status === 'won' && pm.hold === true, `the partner who beats the mark of an account put under a ${how} mid-race waits for a person`);
    // the other way round: the account under review was racing the partner's mark and loses it on purpose
    const held2 = apiClient(s.url), partner2 = apiClient(s.url), h2 = await held2.signIn(); await partner2.signIn();
    await held2.api('/api/dev/faucet', { lamports: 1 * SOL }); await partner2.api('/api/dev/faucet', { lamports: 1 * SOL });
    const st2 = stakes[stakes.length - 1 - k];
    const pmk = await partner2.api('/api/duel/start', { clientSeed: 'r450p' + (++salt), stakeLamports: st2 });
    await partner2.api('/api/duel/finish', { runId: pmk.runId, taps: fly(pmk.seed, 'p' + salt) });
    const r2 = await held2.api('/api/duel/start', { clientSeed: 'r450h' + (++salt), stakeLamports: st2 });
    await A(`/users/${h2.address}/${how}`, { reason: 'checking' });
    const f2 = r2.rival ? await held2.api('/api/duel/finish', { runId: r2.runId, taps: [0] }) : {};
    const p2 = await partner2.api('/api/me');
    console.log(how, 'racing | account', f2.status, '| partner held', p2.hold);
    check(r2.rival && f2.status === 'lost' && p2.hold === true, `the partner whose mark an account under a ${how} lost to on purpose waits for a person`);
  }
  // round 452: only a hold or limit in place before the flight counts. A precise bot (enough rings for a tap-precision
  // score, just short of it) races an honest player's mark, flies its last rings precisely and loses on purpose: its own
  // flight's check holds it, and before the fix the honest owner whose mark it lost to was held too.
  {
    const fly2 = (seed, salt, upto, prof) => { const st = E.createState(DU.generate(seed)), bot = B.createBot(prof, E.makeRng(salt)), taps = [0]; let tap = true;
      while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done && st.tick < upto) taps.push(st.tick); } return taps; };
    const s2 = await bootServer({ ADMIN_TOKEN: ADMIN, RATE_LIMIT: '0', SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000', BOT_SCORE_REVIEW: '0.3' }); // the bot's score varies run to run; any score that holds will do
    // the longest precise flight (cut short) that pred accepts, or with first the shortest
    const cutFor = (seed, salt, pred, first) => { let best = null; for (let cut = 300; cut < 7000; cut += 50) { const tp = fly2(seed, salt, cut, 'perfect'), f = DU.fly(DU.generate(seed), tp); if (pred(f)) { best = tp; if (first) break; } } return best || [0]; };
    const st = stakes[0], st1 = stakes[1];
    const H = apiClient(s2.url), G = apiClient(s2.url), X = apiClient(s2.url); await H.signIn(); const gIn = await G.signIn(); await X.signIn();
    for (const c of [H, G, X]) await c.api('/api/dev/faucet', { lamports: 10 * SOL });
    let n = 0;
    // each prior race against a new helper's well-flown mark: two duels between one pair from one network, or wins over
    // first-ring quitters, are holds of their own on launch
    for (let k = 0; k < 10 && n < 96; k++) {
      const Xk = apiClient(s2.url); await Xk.signIn(); await Xk.api('/api/dev/faucet', { lamports: SOL });
      const m = await Xk.api('/api/duel/start', { clientSeed: 'r452x' + (++salt), stakeLamports: st1 }); await Xk.api('/api/duel/finish', { runId: m.runId, taps: fly(m.seed, 'x' + salt) });
      const r = await G.api('/api/duel/start', { clientSeed: 'r452g' + (++salt), stakeLamports: st1 });
      const f = await G.api('/api/duel/finish', { runId: r.runId, taps: cutFor(r.seed, 'g' + salt, (x) => x.rings <= Math.min(18, 98 - n)) });
      n += (f.you && f.you.rings) || 0;
    }
    await X.api('/api/dev/duel/sweep', {});
    const before = (await G.api('/api/me')).hold;
    const hm = await H.api('/api/duel/start', { clientSeed: 'r452h' + (++salt), stakeLamports: st });
    // the honest mark has to reach past the bot's ten rings, or no flight of the bot can both fly them and lose (it then
    // handed in [0] and flew too few rings to count: CI, Dec 19); the seed is known at the start, so pick a flight that does
    let htaps = null;
    for (let k = 0; k < 30 && !htaps; k++) { const tp = fly(hm.seed, 'h' + salt + ':' + k); if (DU.fly(DU.generate(hm.seed), tp).rings >= 15) htaps = tp; }
    const hf = await H.api('/api/duel/finish', { runId: hm.runId, taps: htaps || fly(hm.seed, 'h' + salt) });
    const r = await G.api('/api/duel/start', { clientSeed: 'r452r' + (++salt), stakeLamports: st });
    // 96 to 98 rings so far leave its score just short of counting; ten more precise rings put it over
    const taps = r.rival ? cutFor(r.seed, 'gr', (x) => x.rings >= 10 && DU.compare(hf.you, x) > 0, true) : null;
    const gf = r.rival && taps ? await G.api('/api/duel/finish', { runId: r.runId, taps }) : {};
    const gme = await G.api('/api/me'), hme = await H.api('/api/me');
    console.log('precise loser | rings before', n, '| bot', gf.status, 'held', gme.hold, '| honest owner held', hme.hold);
    // its tap-precision record, for when this fails: it failed once on CI with nothing to say why (security round 545)
    const gbot = gme.hold === true ? null : ((await adminClient(s2.url, ADMIN)('/users/' + gIn.address)).user || {}).bot;
    check(before === false && gf.status === 'lost' && gme.hold === true, 'the precise bot\'s losing flight trips its own hold: ' + JSON.stringify([before, gf.status, gme.hold, gbot, taps && taps.length]));
    check(hme.hold === false, 'the honest player whose mark it lost to isn\'t held for it');
    s2.kill();
  }
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
s.kill(); await stopAll(); console.log(failed() ? 'held marks: FAILED ' + failed() : 'held marks: all checks passed'); process.exit(failed() ? 1 : 0);
