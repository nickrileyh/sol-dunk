// Every run, special attempt, pot attempt and duel flight keeps its taps (run_taps, migration 12), and the operator can
// look any of them up and replay it (admin /runs/:id, `run <id>` in the CLI): its record, the money it moved, its
// reviews, and whether the replay from the seeds and the taps matches what was recorded and paid. Before, a run kept
// only how many taps there were, so a complaint about a payout or a void couldn't be checked, and a licence's game
// records couldn't be reproduced.
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const SP = require('../../src/special.cjs');
const POTS = require('../../src/pots.cjs');

const SOL = 1e9, ADM = 'replay-test-admin-' + 'r'.repeat(40);
const fly = (def, skill, salt) => {
  const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < 120 * 140) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, result: st.result };
};
const ok = (x) => x && x.status === 200 && x.replay;

try {
  const srv = await bootServer({ ADMIN_TOKEN: ADM, POT_ENTRY_LAMPORTS: '50000000', SPECIAL_UNLOCK_LAMPORTS: '10000000', LOG_LEVEL: 'warn' });
  const A = admin(srv.url, ADM);
  const mk = async (sol) => { const c = apiClient(srv.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
  const P = await mk(3), Q = await mk(2), O = await mk(1);
  const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();

  // a regular run cashed out at checkpoint 2, and one that busts
  let cashed = null, busted = null, open = null;
  for (let i = 0; i < 20 && !(cashed && busted && open); i++) {
    const want = !cashed ? 'cash' : !busted ? 'bust' : 'open';
    const W = want === 'open' ? O : P;
    const s = await W.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'rp' + i + 'run' });
    let L = 1, seed = s.levelSeed, last;
    for (;;) {
      last = await W.api('/api/run/level', { runId: s.runId, level: L, taps: fly(E.generateLevel(seed, 0, L), want === 'bust' ? 'novice' : 'perfect', 'p' + i + L).taps });
      if (last.status !== 'checkpoint') break;
      if (want === 'open') { open = s.runId; break; }
      if (L >= 2) { last = await P.api('/api/run/cashout', { runId: s.runId }); break; }
      const n = await P.api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed;
    }
    if (want === 'cash' && last.payoutLamports > 0 && last.status !== 'bust') cashed = s.runId;
    else if (want === 'bust' && last.status === 'bust') busted = s.runId;
    else if (want === 'open' && !open) await O.api('/api/run/cashout', { runId: s.runId }).catch(() => {});
  }
  check(cashed && busted && open, 'runs played: a cash-out, a bust and one left at a checkpoint');

  const c1 = await A('/runs/' + cashed);
  check(ok(c1) && c1.replay.consistent === true && c1.replay.levels.length === 2 && c1.replay.levels.every((l) => l.match), 'a cashed-out run replays level for level: ' + JSON.stringify(c1.replay && c1.replay.problems));
  check(c1.replay.payout && c1.replay.payout.recorded === c1.replay.payout.replayed && c1.replay.payout.recorded > 0, 'and pays what the replay says: ' + JSON.stringify(c1.replay.payout));
  check(c1.replay.engine === E.VERSION && c1.run.serverSeed && c1.ledger.some((l) => l.kind === 'bet' && l.delta == -20_000_000) && c1.ledger.some((l) => l.kind === 'payout'), 'with its engine, its revealed seed and its bet and payout lines: ' + JSON.stringify(c1.ledger && c1.ledger.map((l) => l.kind)));
  const b1 = await A('/runs/' + busted);
  check(ok(b1) && b1.replay.consistent === true && b1.replay.payout.replayed === 0 && b1.replay.payout.recorded === 0, 'a bust replays as a bust that paid nothing');
  const o1 = await A('/runs/' + open);
  check(ok(o1) && o1.run.serverSeed === undefined && !!o1.run.serverSeedHash && o1.replay.consistent === true && o1.replay.payout === undefined, 'a run still open keeps its server seed hidden, and its levels so far replay');

  // a special attempt
  // (a stake opens after ten times it in regular runs: one big run that goes out at once)
  const big = await P.api('/api/run/start', { difficulty: 0, lamports: 500_000_000, clientSeed: 'rpbig' });
  await P.api('/api/run/level', { runId: big.runId, level: 1, taps: [0] });
  const sp = await P.api('/api/special/start', { clientSeed: 'rpspec', slot: 0 });
  if (sp.status !== 200) throw new Error('special did not start: ' + sp.error);
  check(sp.status === 200, 'a special starts: ' + JSON.stringify([sp.status, sp.error]));
  const spf = await P.api('/api/special/finish', { runId: sp.runId, taps: fly(SP.generate(sp.seed, sp.recipe, sp.grade, sp.rings), 'pro', 'sp').taps });
  const s1 = await A('/runs/' + sp.runId);
  check(ok(s1) && s1.replay.consistent === true && s1.replay.kind === 'special' && s1.replay.payout.recorded === (spf.payoutLamports || 0), 'a special attempt replays, and its prize matches: ' + JSON.stringify([s1.replay && s1.replay.problems, spf.status]));

  // a pot attempt
  const pa = await Q.api('/api/pot/start', {});
  const pot = (await db.query('select doc from pots where day = $1', [pa.day || new Date().toISOString().slice(0, 10)])).rows[0];
  const pf = await Q.api('/api/pot/finish', { runId: pa.runId, taps: pot ? fly(POTS.course(pot.doc.seed, pot.doc.theme), 'good', 'pot').taps : [0] });
  check(pf.status === 200 || pf.best != null, 'a pot attempt is handed in: ' + JSON.stringify([pf.status, pf.error]));
  const p1 = await A('/runs/' + pa.runId);
  check(ok(p1) && p1.replay.kind === 'pot' && p1.replay.consistent === true && p1.replay.levels.length === 1, 'a pot attempt replays: ' + JSON.stringify(p1.replay && p1.replay.problems));

  // a duel: the mark and the rival's flight, each pointing at the other
  const m = await P.api('/api/duel/start', { clientSeed: 'rpmark', stakeLamports: 100_000_000 });
  await P.api('/api/duel/finish', { runId: m.runId, taps: fly(DU.generate(m.seed), 'average', 'm').taps });
  const d = await Q.api('/api/duel/start', { clientSeed: 'rprival', stakeLamports: 100_000_000 });
  const df = await Q.api('/api/duel/finish', { runId: d.runId, taps: fly(DU.generate(d.seed), 'good', 'd').taps });
  check(['won', 'lost', 'tie'].includes(df.status), 'the duel settles: ' + df.status);
  const dm = await A('/runs/' + m.runId), dr = await A('/runs/' + d.runId);
  check(ok(dm) && ok(dr) && dm.replay.consistent === true && dr.replay.consistent === true && dm.other === d.runId && dr.other === m.runId, 'both duel flights replay, each pointing at the other');

  // the taps are kept compactly
  const sz = (await db.query('select avg(length(taps))::int as a, max(length(taps)) as m from run_taps')).rows[0];
  check(sz.m < 2000, 'a level\'s taps take a few hundred bytes at most: ' + JSON.stringify(sz));

  // tampering shows: a tap taken out of a kept level, then a payout changed in the record
  await db.query(`update run_taps set taps = regexp_replace(taps, '\\.[^.]+$', '') where run_id = $1 and level = 1`, [cashed]);
  const t1 = await A('/runs/' + cashed);
  check(t1.replay.consistent === false && t1.replay.levels[0].match === false && t1.replay.problems.some((x) => /Level 1/.test(x)), 'a changed tap record no longer matches, and the level is named');
  await db.query(`update runs set doc = jsonb_set(doc, '{payout}', to_jsonb(1)) where id = $1`, [busted]);
  const t2 = await A('/runs/' + busted);
  check(t2.replay.consistent === false && t2.replay.problems.some((x) => /paid/.test(x)), 'a payout that differs from the replay is named: ' + JSON.stringify(t2.replay.problems));
  // a run from another engine isn't replayed here
  await db.query(`update runs set doc = jsonb_set(doc, '{ev}', to_jsonb($2::int)) where id = $1`, [busted, E.VERSION - 1]);
  const t3 = await A('/runs/' + busted);
  check(t3.replay.consistent === null && /engine v/.test(t3.replay.problems[0]), 'a run from another engine says which release to replay it on');

  // asking wrong
  check((await A('/runs/not-a-run')).status === 400 && (await A('/runs/00000000-0000-4000-8000-000000000000')).status === 404, 'a bad id and an unknown run are refused');
  check((await (await fetch(srv.url + '/api/admin/runs/' + cashed)).status) === 401, 'no token, no look');
  await db.end();

  // a level handed in faster than the game runs is voided, and its taps are kept so the void can be checked
  const fast = await bootServer({ ADMIN_TOKEN: ADM, MIN_REALTIME: '1', LOG_LEVEL: 'error' });
  const V = apiClient(fast.url); await V.signIn(); await V.api('/api/dev/faucet', { lamports: SOL });
  const vs = await V.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'rpvoid' });
  const vl = await V.api('/api/run/level', { runId: vs.runId, level: 1, taps: fly(E.generateLevel(vs.levelSeed, 0, 1), 'perfect', 'v').taps });
  check(vl.status >= 400 && /void/i.test(vl.error || ''), 'a level handed in at once is voided: ' + JSON.stringify([vl.status, vl.error]));
  const v1 = await admin(fast.url, ADM)('/runs/' + vs.runId);
  check(ok(v1) && v1.run.status === 'void' && v1.replay.levels.length === 1 && /voided/.test(v1.replay.levels[0].note || '') && v1.replay.levels[0].replayed.ticks > 0 && v1.reviews.some((r) => r.kind === 'void'),
    'the voided level\'s taps are kept: the replay shows how long the flight was, beside the void review: ' + JSON.stringify(v1.replay && v1.replay.levels));
} catch (e) { console.error(e); check(false, 'threw: ' + e.message); }
await stopAll();
if (failed()) { console.log('replay: FAILED'); process.exit(1); }
console.log('replay: all checks passed');
process.exit(failed() ? 1 : 0);
