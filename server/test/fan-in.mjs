// Launch prep round 128 (from security rounds 398 and 399): many wallets each losing a little to one winner, under the
// pair checks. Duels: five feeders each give a winner two duels of 1 SOL by going out at the first ring (no pair reaches
// DUEL_PAIR_MIN), and the winner was free to withdraw. Pot: four feeders each enter 30 times and fly one flap (each under
// POT_PAIR_SHARE of the pot), and the winner took 2.72 SOL with no hold. Both winners now wait for a person; honest
// winners whose rivals flew are not held.
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import pg from 'pg';
import { bootServer, clearOfMidnight, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs'), POTS = require('../../src/pots.cjs');
const SOL = 1e9;
const flyDef = (def, skill, salt) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
// a flight that passes at least one ring (a weak player's, but one that flew)
// the dodge (security round 421): fly well through the first ring, then stop tapping and fall
const oneRing = (def, salt) => { const st = E.createState(def), bot = B.createBot('pro', E.makeRng(salt)), taps = [0]; let tap = true;
  while (!st.done && st.outcomes.length < 1) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done && st.outcomes.length < 1) taps.push(st.tick); }
  return taps; };
const flew = (def, skill, salt) => { for (let i = 0; i < 40; i++) { const taps = flyDef(def, skill, salt + ':' + i); if (DU.fly(def, taps).rings > 0) return taps; } throw new Error('no flight passed a ring'); };
// the best of several pro flights on a pot course, picked offline (one pro flight can go out early and place lower)
const best = (def, salt) => { let b = null, bs = -1; for (let i = 0; i < 12; i++) { const taps = flyDef(def, 'pro', salt + ':' + i), f = DU.fly(def, taps); if (f.score > bs) { bs = f.score; b = taps; } } return b; };
let salt = 0;
// one duel: `mark` sets it, `rival` races it and wins; the mark either goes out at once (dump) or flies as a weak player
async function duel(mark, rival, stake, dump, strong) { // dump: true goes out at once, 'one' flies one ring and stops; strong: the rival flies its best of 8 pro flights
  const m = await mark.api('/api/duel/start', { clientSeed: 'mark' + (++salt), stakeLamports: stake });
  if (!m.runId) return 'mark ' + m.status + ' ' + m.error;
  const def = DU.generate(m.seed);
  await mark.api('/api/duel/finish', { runId: m.runId, taps: dump === 'one' ? oneRing(def, 'm' + salt) : dump ? [0] : flew(def, 'novice', 'm' + salt) });
  const r = await rival.api('/api/duel/start', { clientSeed: 'rival' + salt, stakeLamports: stake });
  if (!r.runId || !r.rival) return 'rival ' + r.status + ' ' + r.error;
  const rdef = DU.generate(r.seed);
  let rt = flyDef(rdef, 'pro', 'r' + salt);
  if (strong) for (let i = 1; i < 8; i++) { const t2 = flyDef(rdef, 'pro', 'r' + salt + ':' + i); if (DU.fly(rdef, t2).rings > DU.fly(rdef, rt).rings) rt = t2; }
  const f = await rival.api('/api/duel/finish', { runId: r.runId, taps: rt });
  return f.status;
}
const ADM = 'fanin-admin-' + 'k'.repeat(40);
const s = await bootServer({ ADMIN_TOKEN: ADM, NET_COVER_SHARE: '0', NEW_WIN_RESULTS: '0', MIN_REALTIME: '0', RATE_LIMIT: '0' }); await clearOfMidnight(s.url); // its pots stay clear of midnight UTC
const A = admin(s.url, ADM);
const db = new pg.Client({ connectionString: s.dbUrl }); db.on('error', () => {}); await db.connect();
// an honest player plays the game itself too: regular runs it lost this week, put in as rows (only the money matters here)
const playsElsewhere = async (c, sol) => { const a = (await c.api('/api/me')).address;
  const id = crypto.randomUUID();
  await db.query(`insert into runs (id, address, kind, status, bet, doc) values ($1, $2, 'run', 'lost', $3, '{}'::jsonb)`, [id, a, Math.round(sol * SOL)]);
  // and its bet in the ledger, where what an account lost elsewhere is read from (launch prep round 136)
  await db.query(`insert into ledger (address, delta, kind, ref, balance_after) values ($1, $2, 'bet', $3, 0)`, [a, -Math.round(sol * SOL), id]); };
const wallet = async (sol) => { const c = apiClient(s.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
// what each account is held for: the open reviews on it, by kind (the player's own page only says it's held)
const kindsOf = async (c) => { const a = (await c.api('/api/me')).address, rv = await A('/reviews'); return (rv.reviews || rv.list || []).filter((r) => r.address === a && r.status !== 'resolved').map((r) => r.kind); };
const holdOf = kindsOf;
const reasons = (h) => JSON.stringify(h || []);

// duels: an honest strong player beats five weak rivals who flew, two duels each: no hold
const H = await wallet(2), weak = []; for (let i = 0; i < 5; i++) { const c = await wallet(3); await playsElsewhere(c, 3); weak.push(c); }
const hres = []; for (const f of weak) for (let k = 0; k < 2; k++) hres.push(await duel(f, H, SOL, false));
console.log('honest duels', JSON.stringify(hres));
// 6 of 10 is past the 3 SOL the check needs (4 wins); a pro flight loses a few to novices by chance (it once won 7)
check(hres.filter((x) => x === 'won').length >= 6, 'the strong player won most of its duels, past the check\'s 3 SOL ' + JSON.stringify(hres));
check(!/duel-fan-in/.test(reasons(await holdOf(H))), 'a strong player beating rivals who flew and play the game too is not held: ' + reasons(await holdOf(H)));

// duels and the pot (security round 486): feeders lose in duels and in the pot. Whichever check came second counted
// the other's losses as play elsewhere and let its winner go; only what they lose to the house counts as playing
// elsewhere now.
{
  const advance = () => fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const feedPot = async (fs, W, tag) => {
    const p0 = await W.api('/api/pot'), pdef = POTS.course(p0.seed, p0.theme ? p0.theme.id : undefined);
    for (const f of fs) for (let j = 0; j < 40; j++) { const st = await f.api('/api/pot/start', {}); if (!st.runId) break; await f.api('/api/pot/finish', { runId: st.runId, taps: oneRing(pdef, tag + (++salt)) }); }
    const sw = await W.api('/api/pot/start', {}); await W.api('/api/pot/finish', { runId: sw.runId, taps: best(pdef, tag + 'w') });
    await advance(); return ((await W.api('/api/pot')).last || {}).me?.place;
  };
  const lost = async (fs) => (await db.query(`select -sum(delta)::bigint as l from ledger where address = any($1::text[]) and kind like 'pot%'`, [await Promise.all(fs.map(async (f) => (await f.api('/api/me')).address))])).rows[0].l / SOL / fs.length;
  // duels first, each feeder to a winner of its own (no duel check trips), then the pot: its check saw their duel losses
  const W2 = await wallet(1), fs = []; for (let i = 0; i < 5; i++) fs.push(await wallet(6));
  const rd = []; for (const f of fs) { const R = await wallet(1); for (let k = 0; k < 2; k++) rd.push(await duel(f, R, SOL, 'one')); }
  const pl = await feedPot(fs, W2, 'pa');
  console.log('duels then pot', JSON.stringify(rd), 'pot lost each', await lost(fs), 'pot winner place', pl);
  check(rd.every((x) => x === 'won') && pl === 1 && /pot-fan-in/.test(reasons(await holdOf(W2))), 'the pot winner of feeders who lost in duels first is held: ' + reasons(await holdOf(W2)));
  // the pot first, two days of it, then duels to one winner: the duels' check saw their settled pot losses
  const W3 = await wallet(1), W4 = await wallet(1), W5 = await wallet(1), gs = []; for (let i = 0; i < 5; i++) gs.push(await wallet(6));
  const pl2 = await feedPot(gs, W4, 'pb'), pl3 = await feedPot(gs, W5, 'pc');
  const rd2 = []; for (const f of gs) for (let k = 0; k < 2; k++) { if (/duel-fan-in/.test(reasons(await holdOf(W3)))) break; rd2.push(await duel(f, W3, SOL / 2, 'one')); }
  console.log('pot then duels', JSON.stringify(rd2), 'pot lost each', await lost(gs), 'pot winner places', pl2, pl3);
  check(pl2 === 1 && pl3 === 1 && /pot-fan-in/.test(reasons(await holdOf(W4))) && /pot-fan-in/.test(reasons(await holdOf(W5))), "both pots' winners are held: " + reasons(await holdOf(W4)) + reasons(await holdOf(W5)));
  check(/duel-fan-in/.test(reasons(await holdOf(W3))), 'the duel winner of feeders who lost in the pot first is held: ' + reasons(await holdOf(W3)));
}

// duels, the dodge: five feeders each fly one ring and stop (security round 421); they only ever duel
const W1 = await wallet(2), f1 = []; for (let i = 0; i < 5; i++) f1.push(await wallet(3));
const r1 = []; for (const f of f1) for (let k = 0; k < 2; k++) r1.push(await duel(f, W1, SOL, 'one'));
console.log('one-ring fed duels', JSON.stringify(r1));
check(r1.filter((x) => x === 'won').length >= 4 && /duel-fan-in/.test(reasons(await holdOf(W1))), 'a winner fed by wallets that fly one ring and stop is held: ' + JSON.stringify(r1) + ' ' + reasons(await holdOf(W1)));

// the one-ring feeders' marks W1 never raced are refunded first (made old, then the sweep), so the next winner races its
// own feeders: those leftover feeders lost most of their duels to W1, not to it (launch prep round 135)
await db.query(`update runs set doc = jsonb_set(doc, '{endedAt}', '1'::jsonb) where kind = 'duel' and status = 'waiting'`);
await fetch(s.url + '/api/dev/duel/sweep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
check((await db.query(`select count(*)::int as n from runs where kind = 'duel' and status = 'waiting'`)).rows[0].n === 0, 'the leftover marks are refunded');
// duels: five feeders each give the winner two duels by going out at once
const W = await wallet(2), feeders = []; for (let i = 0; i < 5; i++) feeders.push(await wallet(3));
const res = []; for (const f of feeders) for (let k = 0; k < 2; k++) res.push(await duel(f, W, SOL, true));
console.log('fed duels', JSON.stringify(res));
// held once it is up DUEL_FANIN_LAMPORTS (3 SOL: after four 1 SOL duels won at 1.8x), and a held account can't duel on
check(res.slice(0, 4).every((x) => x === 'won') && res.slice(4).every((x) => /quick review/.test(x)), 'held after the fourth fed duel (3.2 SOL), and no more duels: ' + JSON.stringify(res));
const wh = await holdOf(W);
check(/duel-fan-in/.test(reasons(wh)), 'the winner fed by many wallets is held: ' + reasons(wh));
check(!/duel-pair/.test(reasons(wh)), 'no single pair reached the pair check (the fan-in check caught it)');
const wd = await W.api('/api/withdraw', { lamports: Math.floor(((await W.api('/api/me')).balance) - 0.1 * SOL) });
check(wd.status !== 'queued' && wd.status !== 'sending' && wd.status !== 'sent', 'its withdrawal waits for a person: ' + JSON.stringify({ status: wd.status, error: wd.error }));

// duels: a small beta's regulars (launch prep round 135, from security round 468). Three weak players who only duel
// race each other as well as the best player, who beats each of them twice. Their losses go mostly to the best player,
// but they spread their duels over the field, so it is not held; under the rule before, it was, after its fourth win.
await db.query(`update runs set doc = jsonb_set(doc, '{endedAt}', '1'::jsonb) where kind = 'duel' and status = 'waiting'`);
await fetch(s.url + '/api/dev/duel/sweep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
{
  const G = await wallet(2), reg = []; for (let i = 0; i < 3; i++) reg.push(await wallet(9));
  const among = []; for (let k = 0; k < 2; k++) for (let i = 0; i < 3; i++) among.push(await duel(reg[i], reg[(i + 1) % 3], SOL, false));
  // the best player flies its best of 8 pro flights, so it wins enough to pass the check's 3 SOL (a single pro flight once won only 4 of 6)
  const gres = []; for (const c of reg) for (let k = 0; k < 2; k++) gres.push(await duel(c, G, SOL, false, true));
  console.log('small beta: among the regulars', JSON.stringify(among), 'the best one', JSON.stringify(gres));
  check(among.every((x) => x === 'won' || x === 'lost' || x === 'draw') && gres.filter((x) => x === 'won').length >= 5, 'the regulars raced each other six times and the best one won most of its six');
  check(!/duel-fan-in/.test(reasons(await holdOf(G))), 'the best of a small field of duel-only regulars is not held: ' + reasons(await holdOf(G)));
}

await db.query(`update runs set doc = jsonb_set(doc, '{endedAt}', '1'::jsonb) where kind = 'duel' and status = 'waiting'`);
await fetch(s.url + '/api/dev/duel/sweep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
// duels, padded (security round 469): five feeders pad their other bets with Easy runs cashed out at checkpoint 1 (the
// stake comes back, so it costs nothing), then fly one ring and stop. Bets that risked nothing don't count.
{
  const lvTaps = (seed, L) => { const st = E.createState(E.generateLevel(seed, 0, L)), bot = B.createBot('perfect', E.makeRng('lv' + (++salt))), t = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) t.push(st.tick); } return t; };
  const W3 = await wallet(2), f3 = []; let padBack = 0, padBet = 0;
  for (let i = 0; i < 5; i++) {
    const c = await wallet(5);
    for (let j = 0; j < 5; j++) {
      const r = await c.api('/api/run/start', { difficulty: 0, lamports: 0.5 * SOL, clientSeed: 'pad' + (++salt) });
      const lv = r.runId ? await c.api('/api/run/level', { runId: r.runId, level: 1, taps: lvTaps(r.levelSeed, 1) }) : {};
      if (lv.status === 'checkpoint') { padBack += (await c.api('/api/run/cashout', { runId: r.runId })).payoutLamports || 0; padBet += 0.5 * SOL; }
    }
    f3.push(c);
  }
  const r3 = []; for (const f of f3) for (let k = 0; k < 2; k++) r3.push(await duel(f, W3, SOL, 'one'));
  console.log('padded one-ring duels', JSON.stringify(r3), 'padding', padBet / SOL, 'back', padBack / SOL);
  check(padBet >= 10 * SOL && padBack === padBet, 'each feeder padded its other bets at no cost: ' + padBet / SOL + ' bet, ' + padBack / SOL + ' back');
  check(/duel-fan-in/.test(reasons(await holdOf(W3))), 'a winner fed by wallets whose other bets risked nothing is still held: ' + reasons(await holdOf(W3)));
}

// duels, split (security round 470): five feeders each lose two duels to one winner and two to another, flying one ring,
// so neither winner gets most of any feeder's losses (4 SOL each past the stakes). Both are held.
{
  const WA = await wallet(2), WB = await wallet(2), fs = []; for (let i = 0; i < 5; i++) fs.push(await wallet(5));
  const ra = [], rb = [];
  for (const f of fs) for (let k = 0; k < 2; k++) { ra.push(await duel(f, WA, SOL / 2, 'one', true)); rb.push(await duel(f, WB, SOL / 2, 'one', true)); } // the winners fly their best of 8: a pro flight out at ring 2 with a rim on ring 1 lost to a feeder's swish once, and that winner stayed under the line // a stake no earlier case left marks at
  console.log('split one-ring duels', JSON.stringify({ a: ra, b: rb }));
  check(/duel-fan-in/.test(reasons(await holdOf(WA))) && /duel-fan-in/.test(reasons(await holdOf(WB))), 'two winners sharing the same feeders are both held: ' + reasons(await holdOf(WA)) + ' ' + reasons(await holdOf(WB)));
}

// duels, padded with real play (security round 471): five feeders play Easy runs well to checkpoint 3 and cash out
// there (at risk, but a good flyer breaks even), then fly one ring and stop. What counts is money lost, not bet.
{
  const lv3 = (seed, L) => { const st = E.createState(E.generateLevel(seed, 0, L)), bot = B.createBot('pro', E.makeRng('p3' + (++salt))), t = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) t.push(st.tick); } return t; };
  const W4 = await wallet(2), f4 = []; let bet = 0, back = 0;
  for (let i = 0; i < 5; i++) {
    const c = await wallet(8);
    for (let j = 0; j < 4; j++) {
      const r = await c.api('/api/run/start', { difficulty: 0, lamports: SOL / 2, clientSeed: 'p3x' + (++salt) });
      if (!r.runId) break;
      bet += SOL / 2; let seed = r.levelSeed, out = null;
      for (let L = 1; L <= 3; L++) {
        const lv = await c.api('/api/run/level', { runId: r.runId, level: L, taps: lv3(seed, L) });
        if (lv.status !== 'checkpoint') { out = lv; break; }
        if (L < 3) seed = (await c.api('/api/run/continue', { runId: r.runId })).levelSeed;
      }
      back += out ? out.payoutLamports || 0 : (await c.api('/api/run/cashout', { runId: r.runId })).payoutLamports || 0;
    }
    f4.push(c);
  }
  const r4 = []; for (const f of f4) for (let k = 0; k < 6; k++) r4.push(await duel(f, W4, SOL / 5, 'one')); // 0.2 SOL: a stake no earlier case left marks at; 30 duels, 4.8 SOL
  console.log('checkpoint-3 padded duels', JSON.stringify(r4), 'padding', bet / SOL, 'back', back / SOL);
  check(bet >= 8 * SOL, 'the feeders padded their other bets with real play: ' + bet / SOL + ' bet, ' + back / SOL + ' back');
  check(/duel-fan-in/.test(reasons(await holdOf(W4))), 'a winner fed by wallets that padded with play they broke even on is still held: ' + reasons(await holdOf(W4)));
}

// pot: four feeders enter 30 times each and fly one flap; one winner flies well
const p0 = await W.api('/api/pot'), def = POTS.course(p0.seed, p0.theme ? p0.theme.id : undefined);
const P = await wallet(1), pf = []; for (let i = 0; i < 4; i++) pf.push(await wallet(3));
let k = 0; for (let j = 0; j < 30; j++) for (const c of pf) { const st = await c.api('/api/pot/start', {}); if (!st.runId) continue; await c.api('/api/pot/finish', { runId: st.runId, taps: [0] }); k++; }
// two honest entrants who flew, so the winner isn't alone
const o1 = await wallet(1), o2 = await wallet(1); await playsElsewhere(o1, 1); await playsElsewhere(o2, 1);
for (const [c, sk] of [[o1, 'novice'], [o2, 'casual']]) { const st = await c.api('/api/pot/start', {}); await c.api('/api/pot/finish', { runId: st.runId, taps: flew(def, sk, 'o' + sk) }); }
const st = await P.api('/api/pot/start', {}); await P.api('/api/pot/finish', { runId: st.runId, taps: best(def, 'p') });
await fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const L = (await P.api('/api/pot')).last, ph = await holdOf(P);
console.log('feeder entries', k, 'winner place', L && L.me && L.me.place, 'won', L && L.me && L.me.wonLamports / SOL, 'hold', reasons(ph));
check(k === 120 && L && L.me && L.me.place === 1, 'the winner took first of a pot fed by 120 empty entries');
check(/pot-fan-in/.test(reasons(ph)), 'the pot winner fed by entries that flew nothing is held: ' + reasons(ph));
// every paid place that won past its entries took its share from the empty entries, so each waits for a person (the
// same person could run the wallets in 2nd and 3rd too); a person releases the ones who just happened to be there
check(/pot-fan-in/.test(reasons(await holdOf(o1))) && /pot-fan-in/.test(reasons(await holdOf(o2))), 'the other paid places of that pot wait for a person too');

// pot: an honest day, the same entrants flying as weak players: the winner is not held
const p1 = await P.api('/api/pot'), def1 = POTS.course(p1.seed, p1.theme ? p1.theme.id : undefined);
const Q = await wallet(1), hf = []; for (let i = 0; i < 4; i++) { const c = await wallet(3); await playsElsewhere(c, 1); hf.push(c); }
for (let j = 0; j < 6; j++) for (const [i, c] of hf.entries()) { const s2 = await c.api('/api/pot/start', {}); if (!s2.runId) continue; await c.api('/api/pot/finish', { runId: s2.runId, taps: flew(def1, 'novice', 'h' + i + ':' + j) }); }
const s3 = await Q.api('/api/pot/start', {}); await Q.api('/api/pot/finish', { runId: s3.runId, taps: best(def1, 'q') });
await fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const L2 = (await Q.api('/api/pot')).last, qh = await holdOf(Q);
console.log('honest pot: winner place', L2 && L2.me && L2.me.place, 'hold', reasons(qh));
check(L2 && L2.me && L2.me.place === 1 && !/pot-fan-in/.test(reasons(qh)), 'an honest pot\'s winner is not held: ' + reasons(qh));

// pot, the dodge: four feeders enter 30 times each and fly one ring (security round 421); they only play the pot
const p2 = await Q.api('/api/pot'), def2 = POTS.course(p2.seed, p2.theme ? p2.theme.id : undefined);
const P2 = await wallet(1), pf2 = []; for (let i = 0; i < 4; i++) pf2.push(await wallet(3));
let k2 = 0; for (let j = 0; j < 30; j++) for (const [i, c] of pf2.entries()) { const s4 = await c.api('/api/pot/start', {}); if (!s4.runId) continue; await c.api('/api/pot/finish', { runId: s4.runId, taps: oneRing(def2, 'f' + i + ':' + j) }); k2++; }
const o3 = await wallet(1); await playsElsewhere(o3, 1);
{ const s5 = await o3.api('/api/pot/start', {}); await o3.api('/api/pot/finish', { runId: s5.runId, taps: flew(def2, 'casual', 'o3') }); }
const s6 = await P2.api('/api/pot/start', {}); await P2.api('/api/pot/finish', { runId: s6.runId, taps: best(def2, 'p2') });
await fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
const L3 = (await P2.api('/api/pot')).last, p2h = await holdOf(P2);
console.log('one-ring pot: feeder entries', k2, 'winner place', L3 && L3.me && L3.me.place, 'hold', reasons(p2h));
check(k2 === 120 && L3 && L3.me && L3.me.place === 1 && /pot-fan-in/.test(reasons(p2h)), 'the winner of a pot fed by 120 one-ring entries is held: ' + reasons(p2h));

// pot: casual pot-only players who retry a lot, scoring in the bottom half but above the bottom third (launch prep
// round 135, from security round 467): they make up most of the pot, but they flew like weak players among weaker
// ones, so the winner is not held. Under the bottom-half rule it was.
{
  const p4 = await Q.api('/api/pot'), def4 = POTS.course(p4.seed, p4.theme ? p4.theme.id : undefined);
  const pool = [];
  for (const sk of ['novice', 'casual', 'average', 'good']) for (let i = 0; i < 30; i++) { const taps = flyDef(def4, sk, 'f467' + sk + i), f = DU.fly(def4, taps); if (f.rings > 0) pool.push({ taps, score: f.score }); }
  const byScore = [...new Map(pool.sort((a, b) => a.score - b.score).map((x) => [x.score, x])).values()]; // one flight a score
  const lows = byScore.slice(0, 4), mids = byScore.slice(4, 6), highs = byScore.slice(6, 11);
  const W4 = await wallet(1), qt = best(def4, 'w4'), qs = DU.fly(def4, qt).score;
  check(byScore.length >= 11 && qs > highs[highs.length - 1].score, 'flights picked: ' + JSON.stringify([byScore.length, lows.map((x) => x.score), mids.map((x) => x.score), highs.map((x) => x.score), qs]));
  const enter = async (c, taps) => { const st = await c.api('/api/pot/start', {}); if (!st.runId) return false; await c.api('/api/pot/finish', { runId: st.runId, taps }); return true; };
  for (const x of [...lows, ...highs]) { const c = await wallet(1); await enter(c, x.taps); }
  let n = 0; for (const x of mids) { const c = await wallet(2); await enter(c, x.taps); for (let j = 0; j < 19; j++) if (await enter(c, [0])) n++; }
  await enter(W4, qt);
  await fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const L4 = (await W4.api('/api/pot')).last, w4h = await holdOf(W4);
  console.log('casual retriers pot: their extra entries', n, 'winner place', L4 && L4.me && L4.me.place, 'won', L4 && L4.me && L4.me.wonLamports / SOL, 'hold', reasons(w4h));
  check(n === 38 && L4 && L4.me && L4.me.place === 1 && L4.me.wonLamports >= 0.55 * SOL, 'the winner took first of a pot mostly paid by two casual players who retried 20 times');
  check(!/pot-fan-in/.test(reasons(w4h)), 'and is not held: they scored above the bottom third: ' + reasons(w4h));
}

// pot, two days (security round 487): four feeders enter 30 times a day with one-ring flights. On the first day a
// winner takes it and is held; on the second another winner takes it, and the feeders' losses in the first day's pot
// counted as play elsewhere, so it went free. Only what they lose to the house counts now, so it is held too.
{
  const fs7 = []; for (let i = 0; i < 4; i++) fs7.push(await wallet(6));
  const day = async (tag) => {
    const p = await Q.api('/api/pot'), def = POTS.course(p.seed, p.theme ? p.theme.id : undefined), W = await wallet(1);
    let k = 0; for (let j = 0; j < 30; j++) for (const [i, c] of fs7.entries()) { const st = await c.api('/api/pot/start', {}); if (!st.runId) continue; await c.api('/api/pot/finish', { runId: st.runId, taps: oneRing(def, tag + i + ':' + j) }); k++; }
    const sw = await W.api('/api/pot/start', {}); await W.api('/api/pot/finish', { runId: sw.runId, taps: best(def, tag + 'w') });
    await fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const L = (await W.api('/api/pot')).last, h = await holdOf(W);
    console.log('pot day', tag, 'feeder entries', k, 'winner place', L && L.me && L.me.place, 'hold', reasons(h));
    return { k, place: L && L.me && L.me.place, h };
  };
  const d1 = await day('d1'), d2 = await day('d2');
  check(d1.k === 120 && d1.place === 1 && /pot-fan-in/.test(reasons(d1.h)), "the first day's winner of 120 one-ring entries is held: " + reasons(d1.h));
  check(d2.k === 120 && d2.place === 1 && /pot-fan-in/.test(reasons(d2.h)), "and so is the second day's, fed by the same wallets: " + reasons(d2.h));
}

await db.end();
await stopAll();
console.log(failed() ? `fan in: ${failed()} check(s) failed` : 'fan in: all checks passed'); process.exit(failed() ? 1 : 0);
