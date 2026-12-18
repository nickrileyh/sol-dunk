// Security round 324: a pot with more copies of its best flight than round 322's 50 passes left the rest tied for
// first (60 copies: the original and 10 copies shared every paid place). Every copy now has no place, and the entries
// are read once. N=20000 COPIES=60 is the load run (about 5 s to settle here, against 10 s before).
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const POTS = require('../../src/pots.cjs'), E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs');
const N = +(process.env.N || 300), COPIES = +(process.env.COPIES || 55);
const s = await bootServer({ POT_ENTRY_LAMPORTS: '50000000', MIN_REALTIME: '0' });
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
try {
  const A = apiClient(s.url); A.address = (await A.signIn()).address;
  const p = await A.api('/api/pot', null), day = p.key, def = POTS.course(p.seed, p.theme ? p.theme.id : undefined);
  const fly = (skill, seed) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(seed)), taps = [0]; let tap = true; while (!st.done && st.tick < def.maxTicks) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
  // honest flights: a pool of 300 real bot flights reused across entrants (each entrant's flight is a real flight)
  const pool = Array.from({ length: 300 }, (_, i) => { const t = fly(['pro', 'good', 'average'][i % 3], 'p' + i), f = DU.fly(def, t); return { taps: t, rings: f.rings, score: f.score }; });
  pool.sort((a, b) => b.score - a.score);
  const top = { taps: fly('perfect', 'top'), }; const tf = DU.fly(def, top.taps); top.rings = tf.rings; top.score = tf.score + 0; // a planned flight scores above every honest one
  // honest entrants get pool flights 50..299 only (so they never copy one another's exact taps in the top 20)
  const rows = [];
  for (let i = 0; i < N; i++) { const t = fly(['pro', 'good', 'average'][i % 3], 'u' + i), ff = DU.fly(def, t), f = { taps: t, rings: ff.rings, score: Math.min(ff.score, top.score - 1) }; rows.push(['h' + String(i).padStart(43, '0'), { at: 1000 + i, attempts: 1, best: { rings: f.rings, score: f.score, at: 1000 + i, taps: f.taps, runId: null } }]); }
  rows.push(['c' + 'orig'.padStart(43, '0'), { at: 1, attempts: 1, best: { rings: top.rings, score: top.score, at: 1, taps: top.taps, runId: null } }]);
  for (let k = 0; k < COPIES; k++) rows.push(['c' + String(k).padStart(43, '0'), { at: 2 + k, attempts: 1, best: { rings: top.rings, score: top.score, at: 2 + k, taps: top.taps, runId: null } }]);
  // honest entrants all share real flights from the pool, so for this load test each pool flight appears many times;
  // to keep honest entrants from matching each other, only the copies share the top flight and honest scores stay below it
  for (let i = 0; i < rows.length; i += 2000) {
    const part = rows.slice(i, i + 2000);
    await db.query(`insert into users (address) select unnest($1::text[])`, [part.map((r) => r[0])]);
    await db.query(`insert into pot_entries (day, address, doc) select $1, a, d::jsonb from unnest($2::text[], $3::text[]) as x(a, d)`, [day, part.map((r) => r[0]), part.map((r) => JSON.stringify(r[1]))]);
  }
  await db.query(`update pots set doc = jsonb_set(doc, '{paidIn}', $2::jsonb) where day = $1`, [day, JSON.stringify(rows.length * 50_000_000)]);
  const t0 = performance.now(); const adv = await A.api('/api/dev/pot/advance', {}); const ms = performance.now() - t0;
  const copied = Number((await db.query(`select count(*) n from pot_entries where day = $1 and doc ? 'copied'`, [day])).rows[0].n);
  const paidC = Number((await db.query(`select count(*) n from pot_entries where day = $1 and address like 'c%' and (doc->>'won')::bigint > 0`, [day])).rows[0].n);
  console.log(JSON.stringify({ entrants: rows.length, copies: COPIES, settleMs: Math.round(ms), advance: adv.error || 'ok', markedCopied: copied, paidAmongOriginalAndCopies: paidC }));
  check(!adv.error, 'the pot settles');
  check(copied === COPIES, 'every copy is marked copied (' + copied + ' of ' + COPIES + ')');
  check(paidC === 1, 'only the original of the copied flight is paid (' + paidC + ')');
  check(ms < 20_000, 'settling takes under 20 s (' + Math.round(ms) + ' ms)');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'pot copies, many: FAILED ' + failed() : 'pot copies, many: all checks passed'); process.exit(failed() ? 1 : 0);
