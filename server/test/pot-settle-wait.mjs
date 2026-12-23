// Security round 378 (pot-settle-wait): at midnight the first requests settle yesterday's pot. The pot readers that came
// meanwhile each waited for the pot's lock inside a transaction, so they held the pool for as long as the settle took and
// every other request waited too (1.75 s at 20,000 entrants). They now wait for the one settle with no connection.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9, N = Number(process.argv[2] || 12000), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (ms, p) => Promise.race([p, sleep(ms).then(() => ({ timedOut: true }))]);
const s = await bootServer({ RATE_LIMIT: '0', MIN_REALTIME: '0' });
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
const a = apiClient(s.url); await a.signIn(); await a.api('/api/dev/faucet', { lamports: 1 * SOL });
const p0 = await a.api('/api/pot', null); const day = p0.key;
const taps = Array.from({ length: 150 }, (_, i) => i * 9);
for (let i = 0; i < N; i += 2000) {
  const addrs = [], docs = [];
  for (let j = i; j < Math.min(N, i + 2000); j++) { addrs.push('Fill' + String(j).padStart(36, '0')); docs.push(JSON.stringify({ at: 1, attempts: 1, best: { rings: j % 40, score: j % 997, at: j, taps: (() => { let t = 0; return Array.from({ length: 150 }, () => (t += 5 + Math.floor(Math.random() * 25))); })(), runId: '00000000-0000-0000-0000-000000000000' } })); }
  await db.query(`insert into users (address) select unnest($1::text[]) on conflict do nothing`, [addrs]);
  await db.query(`insert into pot_entries (day, address, doc) select $1, a, d::jsonb from unnest($2::text[], $3::text[]) as x(a, d)`, [day, addrs, docs]);
}
await db.query(`update pots set doc = jsonb_set(doc, '{paidIn}', to_jsonb($2::bigint)) where day = $1`, [day, N * 50_000_000]);
// move the day clock past midnight and the grace without settling (advance settles, so stop 5 s short and wait it out)
await fetch(s.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ms: p0.closesAt - Date.now() + 25_000 }) });
await sleep(6000);
const t0 = performance.now();
const reads = Array.from({ length: 40 }, () => within(30000, fetch(s.url + '/api/pot').then((r) => [r.status, Math.round(performance.now() - t0)], () => ['error'])));
await sleep(30);
const lat = []; for (let i = 0; i < 8; i++) { const t1 = performance.now(); const r = await within(30000, a.api('/api/me', null)); lat.push(r.timedOut ? 'timeout' : Math.round(performance.now() - t1)); await sleep(150); }
const got = await Promise.all(reads);
console.log('entrants', N, '; 40 pot reads at the settle: statuses', JSON.stringify([...new Set(got.map((x) => x[0] || 'timeout'))]), 'slowest', Math.max(...got.map((x) => x[1] || 0)), 'ms; another player\'s /api/me meanwhile', JSON.stringify(lat));
const L = (await a.api('/api/pot', null)).last;
check(got.every((x) => x[0] === 200), 'every pot read at the settle answers');
check(L && L.key === day && L.entrants === N, 'the pot settled with every entrant ' + JSON.stringify(L && { key: L.key, n: L.entrants }));
check(Math.max(...lat.filter((x) => x !== 'timeout')) < Math.max(400, 0.4 * Math.max(...got.map((x) => x[1] || 0))) && !lat.includes('timeout'), 'another player is not held up by the settle: ' + JSON.stringify(lat) + ' (settle ~' + Math.max(...got.map((x) => x[1] || 0)) + ' ms)');
await db.end(); await stopAll();
console.log(failed() ? `pot settle wait: ${failed()} check(s) failed` : 'pot settle wait: all checks passed'); process.exit(failed() ? 1 : 0);
