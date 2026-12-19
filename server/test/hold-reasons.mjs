// Security round 327: an account already held for one reason was never held for a second. hold() returned at once, so
// no review row was written and the person releasing the first hold never saw the second. In a pot's settle the big-win
// hold comes first, so a moved copy that tied a paid place ring for ring (rounds 323, 325) and won 3 SOL or more was
// held only as "big win": the reviewer saw a large pot win with nothing to say it tied another wallet's flight.
// Now every distinct reason gets its own review row while the account is held (once per reason), and a withdrawal
// waiting for review names them all (round 329), also after an operator's own hold (round 330).
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, clearOfMidnight, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const POTS = require('../../src/pots.cjs'), E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9;
// a small big-win line stands in for a large pot: the tied places each win more than it
const ADMIN = 'hold-reasons-test-admin-token-' + 'h'.repeat(32);
const s = await bootServer({ ADMIN_TOKEN: ADMIN, POT_ENTRY_LAMPORTS: '50000000', MIN_REALTIME: '0', BIG_WIN_LAMPORTS: '10000000', LOG_LEVEL: 'warn' }); await clearOfMidnight(s.url); // its pot flights stay clear of midnight UTC (round 417)
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
const mk = async () => { const c = apiClient(s.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 5 * SOL }); return c; };
const fly = (def, skill, seed) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(seed)), taps = [0]; let tap = true; while (!st.done && st.tick < def.maxTicks) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
const enter = async (c, taps) => { const st = await c.api('/api/pot/start', {}); const r = await c.api('/api/pot/finish', { runId: st.runId, taps }); return [st.error, r.error, r.you]; };
const reasons = async (c) => (await db.query(`select details->>'reason' r from reviews where address = $1 and kind = 'hold' and status = 'open' order by id`, [c.address])).rows.map((x) => x.r);
try {
  // a 7-ring flight and a copy of it with every tap moved 3+ ticks (scripts/r325-launder-short.cjs, course S108)
  const S = { seed: "S108", theme: "lungs", orig: [0,76,219,298,373,428,472,490,568,681,724,819,860,902,948,1064,1144,1233,1276,1340,1442,1524,1635], laundered: [0,76,219,294,373,428,472,490,565,684,727,819,863,905,945,1061,1147,1230,1273,1337,1445,1527,1638] };
  const A = await mk();
  const day = (await A.api('/api/pot', null)).key;
  await db.query(`update pots set doc = doc || $2::jsonb where day = $1`, [day, JSON.stringify({ seed: S.seed, theme: S.theme })]);
  const S1 = await mk(), S2 = await mk(), S3 = await mk();
  console.log('original', JSON.stringify(await enter(S1, S.orig)));
  console.log('moved copy', JSON.stringify(await enter(S2, S.laundered)));
  console.log('honest', JSON.stringify(await enter(S3, fly(POTS.course(S.seed, S.theme), 'novice', 'h327'))));
  await A.api('/api/dev/pot/advance', {});
  const r1 = await reasons(S1), r2 = await reasons(S2), r3 = await reasons(S3);
  console.log('open hold reviews:', JSON.stringify({ original: r1, copy: r2, honest: r3 }));
  check(r2.includes('big win'), 'the moved copy is held for its big win');
  check(r2.includes('pot places tie ring for ring'), 'the person reviewing the moved copy also sees that it tied another paid place ring for ring');
  check(!r1.includes('pot places tie ring for ring'), 'the first of the tied flights has no tie review');
  check(new Set(r2).size === r2.length, 'each reason appears once among the copy\'s open hold reviews');
  // Round 329: a withdrawal waiting for review names its reasons, and the person approving it reads those. It named the
  // first hold reason only, and approving a withdrawal doesn't need the hold released first.
  const wd = await S2.api('/api/withdraw', { lamports: 20000000 });
  const wr = (await db.query(`select status, reason from withdrawals where address = $1`, [S2.address])).rows[0] || {};
  console.log('withdrawal:', JSON.stringify(wd.error || wd.status), JSON.stringify(wr));
  check(wr.status === 'review', 'the held copy\'s withdrawal waits for review');
  check(/big win/.test(wr.reason || '') && /tie ring for ring/.test(wr.reason || ''), 'the withdrawal under review names both hold reasons (' + wr.reason + ')');
  // Round 330: an operator's own hold ("waiting on ID") replaced the hold, automatic reasons and all, so the next
  // withdrawal named only the operator's note. The earlier reasons now stay.
  const Ad = adminClient(s.url, ADMIN);
  await Ad(`/users/${S2.address}/hold`, { reason: 'waiting on ID' });
  const h2 = ((await Ad(`/users/${S2.address}`)).user || {}).hold || {};
  // This branch allows one withdrawal in review at a time, so a person turns the first down before the next is asked for.
  const first = (await db.query(`select id from withdrawals where address = $1 and status = 'review' order by created_at desc limit 1`, [S2.address])).rows[0];
  if (first) check((await Ad(`/withdrawals/${first.id}/reject`, { note: 'waiting on ID first' })).ok, 'an admin turns the first withdrawal down');
  await S2.api('/api/withdraw', { lamports: 20000000 });
  const wr2 = (await db.query(`select reason from withdrawals where address = $1 order by created_at desc limit 1`, [S2.address])).rows[0] || {};
  console.log('after the operator\'s hold:', JSON.stringify(h2), JSON.stringify(wr2));
  check(/big win/.test(wr2.reason || '') && /tie ring for ring/.test(wr2.reason || '') && /waiting on ID/.test(wr2.reason || ''), 'after an operator\'s own hold the next withdrawal still names the automatic reasons (' + wr2.reason + ')');
  // launch branch: the admin who releases the copy is told every reason it was held for, and the release closes them all
  const rel = await Ad(`/users/${S2.address}/release`, { note: 'checked' });
  check(rel.ok && !rel.pending, 'one admin releases the copy');
  check(/Hold \(big win, pot places tie ring for ring, waiting on ID\) released for /.test(s.output()), 'the release notice names every reason, the operator\'s own too');
  check((await reasons(S2)).length === 0, 'the release closes both of the copy\'s hold reviews');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'hold reasons: FAILED ' + failed() : 'hold reasons: all checks passed'); process.exit(failed() ? 1 : 0);
