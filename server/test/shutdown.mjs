// A restart (a deploy, docker stop). Before, the server stopped taking connections and then waited for every connection
// to close, but a proxy (Caddy) keeps its connections open between requests, so it sat out its whole 10 s grace each time
// and was then killed with whatever it was doing cut off (a withdrawal being sent, a pot being settled), and still
// exited 0. Now a request already being worked on gets its answer, a request arriving as the restart begins is turned
// away with "busy, nothing was changed", background jobs finish their round, and the server exits 0 as soon as it's done,
// or 1 with an error line naming what was cut off when SHUTDOWN_WAIT_MS ran out.
import net from 'node:net';
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { createJobs } from '../lib/jobs.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exited = (proc) => new Promise((r) => { if (proc.exitCode !== null) r(proc.exitCode); else proc.on('exit', (c) => r(c)); });
// a request sent in two halves over a raw socket: the first half before the restart, the rest after
function halfRequest(port, method, p, token, body) {
  const s = net.connect(port, '127.0.0.1');
  const b = body ? JSON.stringify(body) : '';
  const head = `${method} ${p} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(b)}\r\n` + (token ? `authorization: Bearer ${token}\r\n` : '');
  let got = '';
  const answer = new Promise((r) => { s.on('data', (d) => { got += d; }); s.on('close', () => r(got)); s.on('error', () => r(got)); });
  return { ready: new Promise((r) => s.on('connect', () => { s.write(head); r(); })), finish: () => s.end('\r\n' + b), answer };
}
const statusOf = (raw) => { const m = /^HTTP\/1\.1 (\d+)/.exec(raw); return m ? +m[1] : 0; };
const jsonOf = (raw) => { try { return JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4)); } catch { return {}; } };

try {
  // ---- 1. jobs.idle: waits for a round already running, names one still running when the wait runs out
  {
    const log = { error() {}, alert() {}, info() {}, warn() {} };
    const jobs = createJobs(log);
    let done = 0;
    const tick = jobs.every(60_000, 'slow', async () => { await sleep(300); done++; });
    tick(); await sleep(20); jobs.stop();
    const busy = await jobs.idle(2000);
    check(busy.length === 0 && done === 1, 'a job round running at stop finishes before idle answers (' + busy + ', done ' + done + ')');
    const t2 = jobs.every(60_000, 'stuck', () => sleep(1500));
    t2(); await sleep(20); jobs.stop();
    const left = await jobs.idle(100);
    check(left.length === 1 && left[0] === 'stuck', 'idle names a job still running when the wait runs out (' + left + ')');
    await sleep(1500);
  }

  // ---- 2. a clean restart: the request in flight is answered, one arriving is turned away, exit 0 soon after
  const srv = await bootServer({ LOG_LEVEL: 'info', DB_LOCK_MS: '8000', DB_STATEMENT_MS: '20000' });
  const c = apiClient(srv.url); const { address } = await c.signIn(); await c.api('/api/dev/faucet', { lamports: SOL });
  const c2 = apiClient(srv.url); await c2.signIn(); await c2.api('/api/dev/faucet', { lamports: SOL });
  const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
  // hold the player's row so their run start is still being worked on when the restart comes
  await db.query('begin'); await db.query('select 1 from users where address = $1 for update', [address]);
  const inflight = c.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'shutA1' });
  const late = halfRequest(srv.port, 'POST', '/api/run/start', c2.token, { difficulty: 0, lamports: 10_000_000, clientSeed: 'shutB1' });
  const lateReady = halfRequest(srv.port, 'GET', '/readyz');
  await late.ready; await lateReady.ready;
  await sleep(500);
  const t0 = Date.now();
  srv.proc.kill('SIGTERM');
  await sleep(300);
  late.finish(); lateReady.finish();
  const [lr, rr] = await Promise.all([late.answer, lateReady.answer]);
  check(statusOf(lr) === 503 && jsonOf(lr).code === 'busy' && /restarting/.test(jsonOf(lr).error), 'a request arriving as the restart begins is turned away as busy, nothing changed (' + statusOf(lr) + ' ' + JSON.stringify(jsonOf(lr)) + ')');
  check(/connection: close/i.test(lr), 'its answer closes the connection');
  check(statusOf(rr) === 503, 'readyz answers 503 while draining, so a load balancer stops sending (' + statusOf(rr) + ')');
  const refused = await fetch(srv.url + '/healthz').then(() => false, () => true);
  check(refused, 'a new connection is refused while draining (the proxy holds the request for the new server)');
  setTimeout(() => db.query('commit').catch(() => {}), 1500);
  const r = await inflight;
  check(r.status === 200 && r.runId, 'the request in flight at the restart gets its answer (' + r.status + ' ' + (r.error || '') + ')');
  const code = await exited(srv.proc);
  const ms = Date.now() - t0;
  check(code === 0, 'a clean restart exits 0 (' + code + ')');
  check(ms < 4000, 'it exits as soon as the work is done, not after the whole grace period (' + ms + ' ms)');
  check(/shut down cleanly/.test(srv.output()) && !/cut short/.test(srv.output()), 'the log says it shut down cleanly');
  await db.end();

  // the server comes back on the same database: the turned-away request changed nothing, the answered one stuck
  const back = await bootServer({}, { dbUrl: srv.dbUrl, dataDir: srv.dataDir });
  const c3 = apiClient(back.url); c3.setToken(c2.token);
  const me2 = await c3.api('/api/me');
  check(me2.balance === SOL, 'the turned-away player\'s balance is untouched (' + me2.balance + ')');
  const c4 = apiClient(back.url); c4.setToken(c.token);
  const me = await c4.api('/api/me');
  check(me.balance === SOL - 10_000_000, 'the answered run start was kept (' + me.balance + ')');
  back.kill();

  // ---- 3. cut short: work still running when SHUTDOWN_WAIT_MS runs out is logged and the exit code is 1
  const s2 = await bootServer({ LOG_LEVEL: 'info', DB_LOCK_MS: '20000', DB_STATEMENT_MS: '30000', SHUTDOWN_WAIT_MS: '1000' });
  const d = apiClient(s2.url); const { address: a2 } = await d.signIn(); await d.api('/api/dev/faucet', { lamports: SOL });
  const db2 = new pg.Client({ connectionString: s2.dbUrl }); db2.on('error', () => {}); await db2.connect();
  await db2.query('begin'); await db2.query('select 1 from users where address = $1 for update', [a2]);
  const stuck = d.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'shutC1' }).catch(() => ({ status: 0 }));
  await sleep(500);
  const t1 = Date.now();
  s2.proc.kill('SIGTERM');
  const code2 = await exited(s2.proc);
  const ms2 = Date.now() - t1;
  await stuck;
  check(code2 === 1, 'a restart that had to cut work off exits 1 (' + code2 + ')');
  check(ms2 < 6000, 'it doesn\'t wait past SHUTDOWN_WAIT_MS and the close (' + ms2 + ' ms)');
  check(/shutdown cut short/.test(s2.output()) && /"requests":1/.test(s2.output()), 'the log names what was cut off');
  await db2.query('rollback').catch(() => {}); await db2.end();

  // ---- 4. the setting is checked
  const bad = await bootServer({ SHUTDOWN_WAIT_MS: '100' }).then((x) => { x.kill(); return 'started'; }, (e) => e.message);
  check(/SHUTDOWN_WAIT_MS must be from 1000 to 60000/.test(bad), 'SHUTDOWN_WAIT_MS out of range refuses to start');
} catch (e) {
  check(false, 'threw: ' + (e && e.stack || e));
} finally { await stopAll(); }
if (failed()) { console.log(failed() + ' check(s) failed'); process.exit(1); }
console.log('shutdown: all checks passed');
