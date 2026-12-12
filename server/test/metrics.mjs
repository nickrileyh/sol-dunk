// The operator's graphs (GET /metrics). Alerts fire once something has gone past a line; with no numbers over time
// the operator couldn't see trouble coming (withdrawals waiting longer each hour, the cover over what players are
// owed thinning, answers slowing or failing after a deploy). Now a scraper with METRICS_TOKEN reads, in the
// Prometheus text format:
// 1. answers counted by route pattern (never the path a player asked for, so no run id or address) and status class,
//    with how long they took;
// 2. the reserves, what is owed by part, the cover, the withdrawal queue and its oldest wait, pauses, things waiting
//    on an operator, jobs and the database pool;
// 3. counts of database trouble and alerts;
// 4. nothing without the token (404 when it isn't set, 401 for a wrong one), and no wallet address anywhere.
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const SOL = 1e9, ADM = 'metrics-test-admin-' + 'a'.repeat(40), MT = 'metrics-test-scrape-' + 'm'.repeat(40);
const scrape = async (url, token) => { const r = await fetch(url + '/metrics', { headers: token ? { authorization: 'Bearer ' + token } : {} }); return { status: r.status, type: r.headers.get('content-type') || '', text: await r.text() }; };
// value of one series: name and labels exactly as written
const val = (text, series) => { const l = text.split('\n').find((x) => x.startsWith(series + ' ')); return l == null ? null : Number(l.slice(series.length + 1)); };

try {
  // ---- off unless METRICS_TOKEN is set
  const off = await bootServer({ ADMIN_TOKEN: ADM });
  check((await scrape(off.url, MT)).status === 404, 'with no METRICS_TOKEN, /metrics answers 404');
  off.kill();

  // ---- the config refuses a short token or an operator's
  const cfg = (env) => loadConfig({ MOCK_CHAIN: '1', ADMIN_TOKEN: ADM, ...env });
  check(cfg({ METRICS_TOKEN: 'short' }).errors.some((e) => /METRICS_TOKEN must be at least 32/.test(e)), 'a short METRICS_TOKEN is refused');
  check(cfg({ METRICS_TOKEN: ADM }).errors.some((e) => /METRICS_TOKEN must be its own token/.test(e)), 'an operator token as METRICS_TOKEN is refused');
  check(!cfg({ METRICS_TOKEN: MT }).errors.length, 'its own token is fine');
  const main = loadConfig({ NETWORK: 'mainnet-beta', ADMIN_TOKEN: ADM, DATABASE_URL: 'postgres://x@db.example/x?sslmode=require', TOKEN_SECRET: 't'.repeat(40), HOUSE_SECRET: 'x', RPC_URL: 'https://rpc.example' });
  check(main.warnings.some((w) => /METRICS_TOKEN is not set/.test(w)), 'on mainnet, no METRICS_TOKEN is a warning');

  const srv = await bootServer({ ADMIN_TOKEN: ADM, METRICS_TOKEN: MT });
  const A = admin(srv.url, ADM);
  check((await scrape(srv.url)).status === 401, 'without the token, 401');
  check((await scrape(srv.url, 'x' + MT.slice(1))).status === 401, 'with a wrong token, 401');
  check((await scrape(srv.url, ADM)).status === 401, 'an operator token doesn\'t open it');

  // ---- some activity: two players, runs (a bad level makes a 4xx), a withdrawal waiting for review, a hold
  const P = apiClient(srv.url); const { address: pa } = await P.signIn();
  await P.api('/api/dev/faucet', { lamports: 3 * SOL });
  const s = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'metrics' });
  await P.api(`/api/run/${s.runId}`);
  await P.api('/api/run/level', { runId: s.runId, level: 1, taps: [0, 1, 2] });
  await P.api('/api/run/level', { runId: 'nope', level: 1, taps: [0] });
  await A(`/users/${pa}/hold`, { reason: 'metrics test' });
  const Q = apiClient(srv.url); const { address: qa } = await Q.signIn();
  await Q.api('/api/dev/faucet', { lamports: 2 * SOL });
  await A('/pause', { withdrawals: true });
  await fetch(srv.url + '/wp-login.php');

  const m = await scrape(srv.url, MT);
  check(m.status === 200 && /^text\/plain/.test(m.type) && /version=0\.0\.4/.test(m.type), 'with the token, the Prometheus text format (' + m.status + ' ' + m.type + ')');
  const T = m.text;
  check(/^soldunk_info\{network="mock",engine="\d+",rules="[0-9a-f]{12}"\} 1$/m.test(T), 'it names the network, engine and rules');
  check(val(T, 'soldunk_http_requests_total{route="/api/run/start",method="POST",status="2xx"}') >= 1, 'answers are counted by route pattern');
  check(val(T, 'soldunk_http_requests_total{route="/api/run/:id",method="GET",status="2xx"}') >= 1, 'a route with an id is counted under its pattern');
  check(val(T, 'soldunk_http_requests_total{route="/api/admin/users/:address/hold",method="POST",status="2xx"}') === 1, 'operator routes too, under their pattern');
  check(val(T, 'soldunk_http_requests_total{route="other",method="GET",status="4xx"}') >= 1, 'a path the server doesn\'t know is counted as "other"');
  check(!T.includes('wp-login') && !T.includes(s.runId), 'no path a client asked for appears, only patterns');
  check(!T.includes(pa) && !T.includes(qa) && !T.includes(pa.slice(0, 8)), 'no wallet address appears');
  const b = T.match(/^soldunk_http_request_duration_seconds_bucket\{route="\/api\/run\/start",le="\+Inf"\} (\d+)$/m), n = T.match(/^soldunk_http_request_duration_seconds_count\{route="\/api\/run\/start"\} (\d+)$/m);
  check(b && n && b[1] === n[1] && Number(n[1]) >= 1, 'answer times are a histogram per route');
  check(val(T, 'soldunk_totals_ok') === 1, 'the totals were read');
  const owed = val(T, 'soldunk_owed_lamports{part="total"}'), bal = val(T, 'soldunk_owed_lamports{part="balances"}');
  const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
  const sum = Number((await db.query('select coalesce(sum(balance), 0)::bigint as s from users')).rows[0].s);
  check(bal === sum && owed >= sum, 'what is owed matches the players\' balances (' + bal + ' of ' + sum + ')');
  check(val(T, 'soldunk_free_lamports') === val(T, 'soldunk_reserves_lamports{wallet="total"}') - owed, 'free is reserves less owed');
  check(val(T, 'soldunk_accounts{state="all"}') === 2 && val(T, 'soldunk_accounts{state="held"}') === 1, 'accounts, and the one held (' + val(T, 'soldunk_accounts{state="all"}') + ', ' + val(T, 'soldunk_accounts{state="held"}') + ')');
  const ov = await A('/overview');
  check(JSON.stringify(ov).includes('"held":1'), 'the operator overview counts the one held account too (an account never held has a JSON null there, which it used to count)');
  check(val(T, 'soldunk_paused{what="withdrawals"}') === 1 && val(T, 'soldunk_paused{what="play"}') === 0, 'the pause switches');
  check(val(T, 'soldunk_jobs_unwell') === 0 && val(T, 'soldunk_db_connections{state="open"}') >= 1, 'jobs and the database pool');
  check(/^# TYPE soldunk_http_requests_total counter$/m.test(T) && /^# HELP soldunk_cover_ratio /m.test(T), 'each metric has its type and help');

  // ---- a withdrawal waiting: queued while withdrawals are paused, so nothing sends it
  await db.query(`insert into withdrawals (id, address, lamports, status, created_at) values (gen_random_uuid(), $1, 100000000, 'queued', now() - interval '10 minutes')`, [qa]);
  await new Promise((r) => setTimeout(r, 15_500)); // past the totals' 15 s cache
  const m2 = (await scrape(srv.url, MT)).text;
  check(val(m2, 'soldunk_withdrawals{status="queued"}') + val(m2, 'soldunk_withdrawals{status="sending"}') >= 1 && val(m2, 'soldunk_withdrawal_oldest_waiting_seconds') >= 590, 'a withdrawal waiting shows with its wait (' + val(m2, 'soldunk_withdrawal_oldest_waiting_seconds') + ' s)');
  await A('/pause', { withdrawals: false });
  await new Promise((r) => setTimeout(r, 15_500));
  const m2b = (await scrape(srv.url, MT)).text;
  check(val(m2b, 'soldunk_paused{what="withdrawals"}') === 0, 'the totals are read afresh after 15 s');

  // ---- the totals are asked at most every 15 s, however often the scraper comes
  const t0 = Date.now(); for (let i = 0; i < 20; i++) await scrape(srv.url, MT);
  const m3 = (await scrape(srv.url, MT)).text;
  check(val(m3, 'soldunk_withdrawal_oldest_waiting_seconds') === val(m2b, 'soldunk_withdrawal_oldest_waiting_seconds') || Date.now() - t0 > 14_000, 'twenty scrapes in a row read the totals once');

  await db.end();

  // ---- a scraper can't run it hard: 120 a minute
  const lim = await bootServer({ ADMIN_TOKEN: ADM, METRICS_TOKEN: MT, RATE_LIMIT: '1' });
  let last = 0; for (let i = 0; i < 121; i++) last = (await scrape(lim.url, MT)).status;
  check(last === 429, 'more than 120 scrapes a minute are turned away (' + last + ')');
} catch (e) {
  console.error(e);
  check(false, 'threw: ' + e.message);
} finally {
  await stopAll();
}
if (failed()) { console.error('metrics: FAILED'); process.exit(1); }
console.log('metrics: all checks passed');
