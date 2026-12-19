// Security round 382: the server works with one database connection. A request that needs a second connection while it
// holds one inside a transaction (a pool query or another transaction awaited inside it) waits for good once the pool is
// busy: round 372's pot board froze the whole server that way after 40 reads. With DB_POOL_MAX=1 any such wait hangs at
// once, so every request below must answer.
import { createRequire } from 'node:module';
import { bootServer, clearOfMidnight, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs'), POTS = require('../../src/pots.cjs'), SP = require('../../src/special.cjs');
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADMIN = 'pool-one-admin-' + 'k'.repeat(30);
const fly = (def, s) => { const st = E.createState(def), bot = B.createBot('good', E.makeRng(s)), taps = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
let n = 0;
const must = async (label, p) => {
  const r = await Promise.race([p.then((x) => ({ x }), (e) => ({ x: { error: String(e.message || e) } })), sleep(10_000).then(() => null)]);
  n++;
  check(r !== null, `${label} answers with one database connection`);
  if (r === null) throw new Error('hung: ' + label);
  return r.x;
};
try {
  const s = await bootServer({ DB_POOL_MAX: '1', DB_WAIT_MS: '30000', MIN_REALTIME: '0', RATE_LIMIT: '0', ADMIN_TOKEN: ADMIN, SPECIAL_ENTRY_LAMPORTS: '2000000', SPECIAL_MAX_STAKE_LAMPORTS: '2000000' }); await clearOfMidnight(s.url); // its pot flights stay clear of midnight UTC (round 417)
  const A = adminClient(s.url, ADMIN);
  const a = apiClient(s.url), b = apiClient(s.url), anon = apiClient(s.url);
  await must('sign-in', a.signIn()); await must('a second sign-in', b.signIn());
  for (const c of [a, b]) await must('faucet', c.api('/api/dev/faucet', { lamports: 3 * SOL }));
  for (const p of ['/api/config', '/api/pot', '/api/duel', '/api/special', '/api/missions', '/api/trophies']) { await must('GET ' + p, anon.api(p, null)); await must('GET ' + p + ' signed in', a.api(p, null)); }
  // runs: level, checkpoint, continue, cash-out
  for (let i = 0; i < 4; i++) {
    const st = await must('run start', a.api('/api/run/start', { difficulty: i % 2, lamports: 0.05 * SOL, clientSeed: 'pool1run' + i }));
    if (!st.runId) { check(false, 'run start: ' + st.error); continue; }
    let lvl = 1, seed = st.levelSeed;
    for (;;) {
      const r = await must('run level', a.api('/api/run/level', { runId: st.runId, level: lvl, taps: fly(E.generateLevel(seed, i % 2, lvl), 'l' + i + lvl) }));
      if (r.status !== 'checkpoint') break;
      if (lvl >= 2) { await must('cash-out', a.api('/api/run/cashout', { runId: st.runId })); break; }
      const c = await must('continue', a.api('/api/run/continue', { runId: st.runId })); lvl = c.level; seed = c.levelSeed;
    }
  }
  // pot: start, finish, the board with several readers at once
  for (const c of [a, b]) {
    const st = await must('pot start', c.api('/api/pot/start', {}));
    await must('pot finish', c.api('/api/pot/finish', { runId: st.runId, taps: fly(POTS.course(st.seed, st.theme), 'p' + n) }));
  }
  await sleep(1100); // the board's shared copy runs out
  await must('six pot reads at once', Promise.all([a, b, anon, a, b, anon].map((c) => c.api('/api/pot', null))));
  // duel: a mark, then a rival takes it on
  const d1 = await must('duel start (mark)', a.api('/api/duel/start', { clientSeed: 'pool1duelA' }));
  await must('duel finish (mark)', a.api('/api/duel/finish', { runId: d1.runId, taps: fly(DU.generate(d1.seed), 'd1') }));
  const d2 = await must('duel start (rival)', b.api('/api/duel/start', { clientSeed: 'pool1duelB' }));
  await must('duel finish (rival)', b.api('/api/duel/finish', { runId: d2.runId, taps: fly(DU.generate(d2.seed), 'd2') }));
  // a special, once runs have opened them
  const sp = await must('special start', a.api('/api/special/start', { clientSeed: 'pool1spec', slot: 0 }));
  if (sp.runId) await must('special finish', a.api('/api/special/finish', { runId: sp.runId, taps: fly(SP.generate(sp.seed, sp.recipe, sp.grade, sp.rings), 's1') }));
  // claims and a withdrawal
  await must('rakeback claim', a.api('/api/rakeback/claim', {}));
  await must('missions claim', a.api('/api/missions/claim', {}));
  await must('withdraw', a.api('/api/withdraw', { lamports: 0.1 * SOL }));
  await must('/api/me', a.api('/api/me', null));
  // the operator's side, and midnight: the pot settles, the duel and run sweeps run
  await must('admin overview', A('/overview'));
  await must('admin reviews', A('/reviews'));
  await must('admin reconcile', A('/reconcile', {}));
  await must('the day ends (settle)', fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json()));
  await must('last pot read', a.api('/api/pot', null));
  await must('duel sweep', fetch(s.url + '/api/dev/duel/sweep', { method: 'POST' }).then((r) => r.json()));
  await must('run sweep', fetch(s.url + '/api/dev/runs/sweep', { method: 'POST' }).then((r) => r.json()));
  const errs = s.output().split('\n').filter((l) => /"level":"error"/.test(l) && !/"msg":"ALERT /.test(l)); // alerts (a new admin address) are the operator's, not errors
  check(!errs.length, 'no server errors: ' + errs.slice(0, 2).join(' | ').slice(0, 300));
} catch (e) { console.error(String(e.message || e)); check(false, 'stopped: ' + (e.message || e)); }
await stopAll();
console.log(failed() ? `pool one: ${failed()} check(s) failed (of ${n} requests)` : `pool one: all ${n} requests answered`);
process.exit(failed() ? 1 : 0);
