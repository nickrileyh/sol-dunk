// A player's voided levels share one open review. Round 250: each void (a level handed in faster than the game runs, or
// too late) opened its own review for the cost of a minimum bet, and the operator's list shows the first 500 open
// reviews, so one wallet made 520 voids in 4 s for 0.52 SOL and every review after them was off the list.
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, AT = 'void-reviews-admin-token-0123456789abcdef';

function taps(seed, di, L, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot('pro', E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
async function voids(c, n, tag) {
  let got = 0;
  for (let k = 0; k < n; k++) {
    const r = await c.api('/api/run/start', { difficulty: 0, lamports: 0.001 * SOL, clientSeed: tag + 'seed' + k });
    const l = await c.api('/api/run/level', { runId: r.runId, level: 1, taps: taps(r.levelSeed, 0, 1, tag + k) }); // handed in at once: faster than the game runs
    if (/voided/.test(l.error || '')) got++;
  }
  return got;
}

try {
  const s = await bootServer({ MIN_REALTIME: '1', ADMIN_TOKEN: AT, MOCK_RESERVE_LAMPORTS: String(1000 * SOL) });
  const A = admin(s.url, AT);
  const b = apiClient(s.url); const ba = (await b.signIn()).address; await b.api('/api/dev/faucet', { lamports: 1 * SOL });
  check(await voids(b, 30, 'bury') === 30, 'a level handed in at once is voided, 30 times over');
  const v = apiClient(s.url); const va = (await v.signIn()).address; await v.api('/api/dev/faucet', { lamports: 0.1 * SOL });
  check(await voids(v, 1, 'other') === 1, 'another player has a level voided');
  let list = (await A('/reviews')).reviews;
  const mine = list.filter((x) => x.address === ba);
  check(mine.length === 1, `the 30 voids share one open review (${mine.length})`);
  check(mine[0] && mine[0].details.count === 30 && mine[0].details.recent.length === 10, `it counts all 30 and keeps the last 10 runs (${mine[0] && mine[0].details.count}, ${mine[0] && mine[0].details.recent && mine[0].details.recent.length})`);
  check(list.some((x) => x.address === va && x.kind === 'void'), 'the other player\'s void has its own review on the list');
  check((await A('/overview')).counts.reviews === 2, 'two reviews are open');
  // once the operator has looked at it, the next void opens a new review
  const res = await A('/reviews/' + mine[0].id + '/resolve', { note: 'seen' });
  check(res.status === 200, 'the operator resolves it (' + res.status + ')');
  await voids(b, 1, 'again');
  list = (await A('/reviews')).reviews;
  const next = list.filter((x) => x.address === ba);
  check(next.length === 1 && next[0].id !== mine[0].id && !next[0].details.count, 'a void after that opens a fresh review');
  // holds, flags and withdrawals come ahead of voided levels on the list
  const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
  await db.query(`insert into reviews (kind, address, ref, details) values ('flag', $1, null, '{"reason":"test"}'::jsonb)`, [va]); // as a limit hit would
  await db.end();
  list = (await A('/reviews')).reviews;
  const firstVoid = list.findIndex((x) => x.kind === 'void'), lastOther = list.map((x) => x.kind !== 'void').lastIndexOf(true);
  check(lastOther >= 0 && lastOther < firstVoid, 'reviews other than voids are listed first');
} catch (e) {
  check(false, 'void reviews test threw: ' + (e.stack || e));
} finally {
  await stopAll();
}
console.log(failed() ? `void reviews: ${failed()} FAILED` : 'void reviews: all checks passed');
process.exit(failed() ? 1 : 0);
