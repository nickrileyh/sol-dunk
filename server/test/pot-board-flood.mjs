// Security round 372: many reads of the live pot board at once must not tie up the database. The shared board read ran
// on its own pool connection while each reader held one inside its transaction, so 20 readers at once (the pool's size)
// waited on it for good, and so did every later request that needed the database, after the flood stopped too.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (ms, p) => Promise.race([p, sleep(ms).then(() => ({ timedOut: true }))]);
try {
  const s = await bootServer({ RATE_LIMIT: '0', MIN_REALTIME: '0' });
  const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
  const a = apiClient(s.url); await a.signIn(); await a.api('/api/dev/faucet', { lamports: 1 * SOL });
  const day = (await a.api('/api/pot', null)).key;
  // 3,000 entrants, so the board read takes long enough for readers to pile up behind it
  const addrs = [], docs = [];
  for (let j = 0; j < 3000; j++) { addrs.push('Fill' + String(j).padStart(36, '0')); docs.push(JSON.stringify({ at: 1, attempts: 1, best: { rings: j % 40, score: j % 997, at: j, taps: [0], runId: '00000000-0000-0000-0000-000000000000' } })); }
  await db.query(`insert into users (address) select unnest($1::text[]) on conflict do nothing`, [addrs]);
  await db.query(`insert into pot_entries (day, address, doc) select $1, a, d::jsonb from unnest($2::text[], $3::text[]) as x(a, d)`, [day, addrs, docs]);
  await db.end();
  let worst = 'none';
  for (let round = 0; round < 3; round++) {
    await sleep(1100); // the shared copy has run out
    const reads = Array.from({ length: 60 }, () => within(15000, fetch(s.url + '/api/pot').then((r) => r.status, () => 'error')));
    const got = await Promise.all(reads);
    const bad = got.filter((x) => x !== 200);
    if (bad.length) worst = JSON.stringify(bad.slice(0, 3)) + ' x' + bad.length;
    check(!bad.length, `round ${round}: 60 pot reads at once all answer ${worst}`);
  }
  const me = await within(5000, a.api('/api/me', null));
  check(!me.timedOut && me.address, 'after the reads, a signed-in request still answers');
  const st = await within(5000, a.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'afterflood' }));
  check(!st.timedOut && st.runId, 'and a run can still start ' + JSON.stringify(st.error || ''));
  const list = await within(5000, a.api('/api/pot', null));
  check(!list.timedOut && list.board && list.board.length === 10 && list.entrants >= 3000, 'and the board still reads ' + JSON.stringify({ n: list.board && list.board.length, e: list.entrants }));
} catch (e) { console.error(e); check(false, 'crashed: ' + e.message); }
await stopAll();
console.log(failed() ? `pot board flood: ${failed()} check(s) failed` : 'pot board flood: all checks passed');
process.exit(failed() ? 1 : 0);
