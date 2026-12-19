// Security round 322: one player's daily pot flight handed in again from more wallets (on other networks, so the
// same-network hold doesn't see them) tied for first and took every paid place. A copy, or a copy cut short, now has
// no place; honest flights keep theirs. A copy moved past that check but tied ring for ring is held (round 323),
// short flights included (round 325).
// On the launch branch a copy is already voided when it is handed in (potCopy, "repeats another account's pot
// flight"), so the three live copies are caught there; a fourth best is written into the database past that check
// (as an entry carried over from an older server would be) so the settle-time layer (dropPotCopies) is tested too.
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, clearOfMidnight, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const POTS = require('../../src/pots.cjs'), E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9;
const s = await bootServer({ POT_ENTRY_LAMPORTS: '50000000', MIN_REALTIME: '0' }); await clearOfMidnight(s.url); // its pot flights stay clear of midnight UTC (round 417)
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
const mk = async () => { const c = apiClient(s.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 5 * SOL }); return c; };
const fly = (def, skill, seed) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(seed)), taps = [0]; let tap = true; while (!st.done && st.tick < def.maxTicks) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
const won = async (c, day) => Number((await db.query(`select coalesce(sum(delta),0) w from ledger where address = $1 and kind = 'pot_win'`, [c.address])).rows[0].w);
try {
  const A = await mk(), Bw = await mk(), C = await mk(), D = await mk(), H = await mk(), H2 = await mk();
  const p0 = await A.api('/api/pot', null);
  const def = POTS.course(p0.seed, p0.theme ? p0.theme.id : undefined);
  // the cheat's flight and two honest flights, ranked best first
  const fl = []; for (let i = 0; i < 40 && fl.length < 3; i++) { const t = fly(def, 'pro', 'r' + i), f = require('../../src/duel.cjs').fly(def, t); if (f.rings >= 6 && !fl.some((x) => x.f.score === f.score)) fl.push({ t, f }); }
  fl.sort((a, b) => b.f.score - a.f.score);
  const [top, h1, h2] = fl;
  console.log('flights (score/rings):', fl.map((x) => x.f.score + '/' + x.f.rings).join(' '));
  const enter = async (c, taps) => { const st = await c.api('/api/pot/start', {}); const r = await c.api('/api/pot/finish', { runId: st.runId, taps }); return [st.error, r.error, r.you]; };
  console.log('A', JSON.stringify(await enter(A, top.t)));
  console.log('H', JSON.stringify(await enter(H, h1.t)));
  console.log('H2', JSON.stringify(await enter(H2, h2.t)));
  console.log('B (copy of A)', JSON.stringify(await enter(Bw, top.t)));
  console.log('C (copy of A)', JSON.stringify(await enter(C, top.t)));
  // a copy cut short: A's taps up to its last ring but two, so it scores less and would take a lower place
  const cut = (() => { const st = E.createState(def); let ti = 0, k = 0; const want = Math.max(6, top.f.rings - 2), out = []; while (!st.done && st.outcomes.length < want) { const tp = ti < top.t.length && top.t[ti] === st.tick; if (tp) { out.push(st.tick); ti++; } E.step(st, tp); } return out; })();
  console.log('D (cut-short copy of A)', JSON.stringify(await enter(D, cut)));
  // E flies an honest low flight, then its stored best is replaced with A's, as if it had got past the hand-in check
  const E2 = await mk(), low = fly(def, 'novice', 'low');
  console.log('E (low flight)', JSON.stringify(await enter(E2, low)));
  const aDoc = (await db.query(`select doc from pot_entries where address = $1`, [A.address])).rows[0].doc;
  const eRow = (await db.query(`select day, doc from pot_entries where address = $1`, [E2.address])).rows[0];
  await db.query(`update pot_entries set doc = $3::jsonb where day = $1 and address = $2`, [eRow.day, E2.address, JSON.stringify({ ...eRow.doc, best: { ...aDoc.best, at: (aDoc.best.at || 0) + 1, runId: eRow.doc.best && eRow.doc.best.runId } })]);
  await A.api('/api/dev/pot/advance', {});
  const w = { A: await won(A), B: await won(Bw), C: await won(C), D: await won(D), E: await won(E2), H: await won(H), H2: await won(H2) };
  console.log('pot wins (SOL):', JSON.stringify(Object.fromEntries(Object.entries(w).map(([k, v]) => [k, v / SOL]))));
  const pool = 7 * 0.05 * 0.9 * SOL;
  check(w.A + w.B + w.C + w.D + w.E <= pool * 0.5 + 1, 'one flight handed in from five wallets (one cut short, one past the hand-in check) takes no more than first place (' + (w.A + w.B + w.C + w.D + w.E) / SOL + ' SOL of ' + pool / SOL + ')');
  check(w.A >= pool * 0.5 - 1, 'the first hand-in of the flight keeps first place');
  check(w.H >= pool * 0.3 - 1, 'the honest second-best flight is still paid second place (' + w.H / SOL + ')');
  check(w.H2 >= pool * 0.2 - 1, 'the honest third-best flight is still paid third place (' + w.H2 / SOL + ')');
  const es = (await db.query(`select address, doc from pot_entries`)).rows, copied = es.filter((e) => e.doc.copied).map((e) => e.address).sort();
  check(JSON.stringify(copied) === JSON.stringify([E2.address]), 'the copy that got past the hand-in check is marked copied at settling, and only it (' + copied.length + ')');
  const voidedAt = (await db.query(`select address from runs where doc->>'flag' = 'repeats another account''s pot flight'`)).rows.map((r) => r.address).sort();
  check(JSON.stringify(voidedAt) === JSON.stringify([Bw.address, C.address, D.address].sort()), 'the three live copies are voided when handed in (' + voidedAt.length + ')');
  const pv = await H.api('/api/pot', null);
  check(pv.last && pv.last.results.length === 3 && pv.last.results.every((x) => x.place <= 3), 'the closed pot shows three places, with no copy among them');
  const rv = (await db.query(`select kind, details from reviews order by id desc limit 10`)).rows.map((r) => r.kind + ':' + (r.details && (r.details.why || (r.details.recent && r.details.recent.map((x) => x.why).join('|')))));
  console.log('latest reviews:', JSON.stringify(rv));
  check(rv.filter((x) => x.includes('copied another entrant')).length === 1 && rv.filter((x) => x.includes('repeats another account')).length === 3, 'each copy has a review for a person');
  // Round 323: a copy whose taps a script moved 3 ticks or more, keeping every ring's outcome, passes the copy check
  // (it shares 58% of the taps) and still ties ring for ring. The two paid places are paid, and the later one waits
  // for a person. The flights below were found by scripts/r323-launder.cjs on course L13 (lungs).
  const L = { seed: "L13", theme: "lungs", orig: [0,88,182,248,348,370,448,538,552,623,666,745,854,926,1023,1089,1147,1195,1271,1294,1410,1502,1603,1646,1735,1758,1864,1946,2034,2128,2146,2227,2309,2330,2344,2358,2431,2527,2604,2688,2779,2877,2928,3026,3117,3154,3266,3349,3428,3505,3527,3630,3672,3742,3825,3902,3927,4057,4133,4216,4262,4301,4420,4482,4563,4592,4612,4671,4695], laundered: [0,88,182,248,348,370,448,538,552,623,666,745,854,926,1023,1089,1147,1195,1271,1294,1410,1502,1603,1646,1735,1758,1864,1946,2034,2128,2146,2224,2309,2333,2347,2358,2434,2530,2607,2685,2782,2874,2925,3023,3117,3154,3269,3346,3428,3505,3527,3630,3675,3739,3822,3899,3927,4054,4136,4219,4265,4298,4417,4485,4566,4595,4615,4674,4698] };
  const day2 = (await A.api('/api/pot', null)).key;
  await db.query(`update pots set doc = doc || $2::jsonb where day = $1`, [day2, JSON.stringify({ seed: L.seed, theme: L.theme })]);
  const P1 = await mk(), P2 = await mk(), P3 = await mk();
  console.log('round 323 original', JSON.stringify(await enter(P1, L.orig)));
  console.log('round 323 moved copy', JSON.stringify(await enter(P2, L.laundered)));
  console.log('round 323 honest', JSON.stringify(await enter(P3, fly(POTS.course(L.seed, L.theme), 'average', 'h323'))));
  await A.api('/api/dev/pot/advance', {});
  const hd = async (c) => (await db.query(`select hold from users where address = $1`, [c.address])).rows[0].hold;
  const e2 = (await db.query(`select address, doc from pot_entries where day = $1`, [day2])).rows;
  check(e2.every((e) => !e.doc.copied), 'the moved copy passes the copy check (no entry marked copied)');
  const q1 = await hd(P1), q2 = await hd(P2), q3 = await hd(P3);
  console.log('holds:', JSON.stringify([q1 && q1.reason, q2 && q2.reason, q3 && q3.reason]));
  check(!q1, 'the first of the tied flights is not held');
  check(q2 && q2.reason === 'pot places tie ring for ring', 'the later of two paid places tied ring for ring waits for a person');
  check(!q3, 'the honest place is not held');
  // Round 325: a short flight (7 rings) moved the same way. On a quiet day of new players the best flight can be
  // under 10 rings, and round 323's tie check only looked at 10 rings or more. Found by scripts/r325-launder-short.cjs
  // on course S108 (lungs).
  const S = { seed: "S108", theme: "lungs", orig: [0,76,219,298,373,428,472,490,568,681,724,819,860,902,948,1064,1144,1233,1276,1340,1442,1524,1635], laundered: [0,76,219,294,373,428,472,490,565,684,727,819,863,905,945,1061,1147,1230,1273,1337,1445,1527,1638] };
  const day3 = (await A.api('/api/pot', null)).key;
  await db.query(`update pots set doc = doc || $2::jsonb where day = $1`, [day3, JSON.stringify({ seed: S.seed, theme: S.theme })]);
  const S1 = await mk(), S2 = await mk(), S3 = await mk();
  console.log('round 325 original', JSON.stringify(await enter(S1, S.orig)));
  console.log('round 325 moved copy', JSON.stringify(await enter(S2, S.laundered)));
  console.log('round 325 honest', JSON.stringify(await enter(S3, fly(POTS.course(S.seed, S.theme), 'novice', 'h325'))));
  await A.api('/api/dev/pot/advance', {});
  const e3 = (await db.query(`select address, doc from pot_entries where day = $1`, [day3])).rows;
  check(e3.every((e) => !e.doc.copied), 'the short moved copy passes the copy check (no entry marked copied)');
  const r1 = await hd(S1), r2 = await hd(S2), r3 = await hd(S3);
  console.log('holds (round 325):', JSON.stringify([r1 && r1.reason, r2 && r2.reason, r3 && r3.reason]));
  check(!r1, 'the first of the short tied flights is not held');
  check(r2 && r2.reason === 'pot places tie ring for ring', 'the later of two short paid places tied ring for ring waits for a person');
  check(!r3, 'the honest short place is not held');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'pot copies: FAILED ' + failed() : 'pot copies: all checks passed'); process.exit(failed() ? 1 : 0);
