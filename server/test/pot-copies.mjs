// Security round 322: one player's daily pot flight handed in again from more wallets (on other networks, so the
// same-network hold doesn't see them) tied for first and took every paid place. A copy, or a copy cut short, now has
// no place; honest flights keep theirs.
// On the launch branch a copy is already voided when it is handed in (potCopy, "repeats another account's pot
// flight"), so the three live copies are caught there; a fourth best is written into the database past that check
// (as an entry carried over from an older server would be) so the settle-time layer (dropPotCopies) is tested too.
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const POTS = require('../../src/pots.cjs'), E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9;
const s = await bootServer({ POT_ENTRY_LAMPORTS: '50000000', MIN_REALTIME: '0' });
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
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'pot copies: FAILED ' + failed() : 'pot copies: all checks passed'); process.exit(failed() ? 1 : 0);
