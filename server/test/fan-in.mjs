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
async function duel(mark, rival, stake, dump) { // dump: true goes out at once, 'one' flies one ring and stops
  const m = await mark.api('/api/duel/start', { clientSeed: 'mark' + (++salt), stakeLamports: stake });
  if (!m.runId) return 'mark ' + m.status + ' ' + m.error;
  const def = DU.generate(m.seed);
  await mark.api('/api/duel/finish', { runId: m.runId, taps: dump === 'one' ? oneRing(def, 'm' + salt) : dump ? [0] : flew(def, 'novice', 'm' + salt) });
  const r = await rival.api('/api/duel/start', { clientSeed: 'rival' + salt, stakeLamports: stake });
  if (!r.runId || !r.rival) return 'rival ' + r.status + ' ' + r.error;
  const f = await rival.api('/api/duel/finish', { runId: r.runId, taps: flyDef(DU.generate(r.seed), 'pro', 'r' + salt) });
  return f.status;
}
const ADM = 'fanin-admin-' + 'k'.repeat(40);
const s = await bootServer({ ADMIN_TOKEN: ADM, NET_COVER_SHARE: '0', NEW_WIN_RESULTS: '0', MIN_REALTIME: '0', RATE_LIMIT: '0' }); await clearOfMidnight(s.url); // its pots stay clear of midnight UTC
const A = admin(s.url, ADM);
const db = new pg.Client({ connectionString: s.dbUrl }); db.on('error', () => {}); await db.connect();
// an honest player plays the game itself too: regular runs it lost this week, put in as rows (only the money matters here)
const playsElsewhere = async (c, sol) => { const a = (await c.api('/api/me')).address;
  await db.query(`insert into runs (id, address, kind, status, bet, doc) values ($1, $2, 'run', 'lost', $3, '{}'::jsonb)`, [crypto.randomUUID(), a, Math.round(sol * SOL)]); };
const wallet = async (sol) => { const c = apiClient(s.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
// what each account is held for: the open reviews on it, by kind (the player's own page only says it's held)
const kindsOf = async (c) => { const a = (await c.api('/api/me')).address, rv = await A('/reviews'); return (rv.reviews || rv.list || []).filter((r) => r.address === a && r.status !== 'resolved').map((r) => r.kind); };
const holdOf = kindsOf;
const reasons = (h) => JSON.stringify(h || []);

// duels: an honest strong player beats five weak rivals who flew, two duels each: no hold
const H = await wallet(2), weak = []; for (let i = 0; i < 5; i++) { const c = await wallet(3); await playsElsewhere(c, 3); weak.push(c); }
const hres = []; for (const f of weak) for (let k = 0; k < 2; k++) hres.push(await duel(f, H, SOL, false));
console.log('honest duels', JSON.stringify(hres));
check(hres.filter((x) => x === 'won').length >= 8, 'the strong player won most of its duels ' + JSON.stringify(hres));
check(!/duel-fan-in/.test(reasons(await holdOf(H))), 'a strong player beating rivals who flew and play the game too is not held: ' + reasons(await holdOf(H)));

// duels, the dodge: five feeders each fly one ring and stop (security round 421); they only ever duel
const W1 = await wallet(2), f1 = []; for (let i = 0; i < 5; i++) f1.push(await wallet(3));
const r1 = []; for (const f of f1) for (let k = 0; k < 2; k++) r1.push(await duel(f, W1, SOL, 'one'));
console.log('one-ring fed duels', JSON.stringify(r1));
check(r1.filter((x) => x === 'won').length >= 4 && /duel-fan-in/.test(reasons(await holdOf(W1))), 'a winner fed by wallets that fly one ring and stop is held: ' + JSON.stringify(r1) + ' ' + reasons(await holdOf(W1)));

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

await db.end();
await stopAll();
console.log(failed() ? `fan in: ${failed()} check(s) failed` : 'fan in: all checks passed'); process.exit(failed() ? 1 : 0);
