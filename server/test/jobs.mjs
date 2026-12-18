// Background jobs that fail or stop, and a server that dies, must reach the operator. A job that keeps failing raises
// one alert (and one when it works again), with any key in an address cut out of the error. The heartbeat pings an
// uptime monitor only while every job is finishing: when one sticks (here, a table held locked), the pings stop and an
// alert names the job; once it finishes again, the pings come back.
import http from 'node:http';
import pg from 'pg';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { createJobs, scrub } from '../lib/jobs.mjs';
import { loadConfig } from '../lib/config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const ADM = 'jobs-test-admin-' + 'j'.repeat(40);
try {
  // ---- the runner on its own
  check(scrub('fetch failed: https://rpc.example.com/v1?api-key=SECRET (x)') === 'fetch failed: https://rpc.example.com/v1?… (x)', 'a key in an address is cut out of error text');
  check(scrub('Request cannot be constructed from a URL that includes credentials: https://ping:PWSECRET@hc.example/p') === 'Request cannot be constructed from a URL that includes credentials: https://hc.example/p', 'a password in an address is cut out of error text too');
  {
    const j2 = createJobs({ error() {}, alert() {} }, { redact: (t) => t.split('https://rpc.example/PATHKEY').join('https://rpc.example') });
    j2.every(20, 'pathkey', async () => { throw new Error('failed to get slot: https://rpc.example/PATHKEY/ answered 503'); });
    await sleep(120);
    const e2 = (j2.list().find((x) => x.name === 'pathkey') || {}).lastError || '';
    check(/rpc\.example/.test(e2) && !/PATHKEY/.test(e2), 'the list passes the error through the server\'s redactor (an RPC key in a path): ' + e2);
    j2.stop();
  }
  const alerts = [];
  const log = { error() {}, alert: (key, text, o) => alerts.push({ key, text, level: o && o.level }) };
  const jobs = createJobs(log, { failAlertAfter: 3, stuckMs: 250 });
  let n = 0;
  jobs.every(20, 'flaky', async () => { if (++n <= 5) throw new Error('fetch failed for https://rpc.example/x?api-key=SECRET'); });
  let release;
  const gate = new Promise((r) => { release = r; });
  let hangs = 0;
  jobs.every(20, 'hang', async () => { if (++hangs === 2) await gate; });
  await until(() => alerts.some((a) => a.key === 'job-back-flaky'), 3000);
  const fail = alerts.filter((a) => a.key === 'job-failing-flaky');
  check(fail.length === 1 && fail[0].level === 'error', 'a job that keeps failing raises one alert: ' + alerts.map((a) => a.key).join());
  check(fail.length && /failed 3 times in a row/.test(fail[0].text) && /rpc\.example\/x\?…/.test(fail[0].text) && !/SECRET/.test(fail[0].text), 'it says how often and why, without the key: ' + (fail[0] || {}).text);
  check(alerts.some((a) => a.key === 'job-back-flaky'), 'and one when it works again');
  await sleep(400);
  let h = jobs.health();
  check(!h.ok && h.bad.length === 1 && h.bad[0].name === 'hang' && h.bad[0].why === 'stuck', 'a job stuck on one round is named: ' + JSON.stringify(h.bad));
  check(/hang \(stuck, last finished/.test(h.text), 'in words too: ' + h.text);
  release();
  await sleep(100);
  h = jobs.health();
  check(h.ok, 'once it finishes, all is well again');
  const row = jobs.list().find((x) => x.name === 'flaky');
  check(row && row.failsInARow === 0 && row.runs > 0 && /\?…/.test(row.lastError), 'the list keeps the last error, without the key: ' + JSON.stringify(row));
  jobs.stop();

  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/HEARTBEAT_URL must be an http/.test(cfg({ HEARTBEAT_URL: 'ftp://x' }).errors.join(' ')), 'a heartbeat address that isn\'t http(s) is refused');
  check(/HEARTBEAT_MS must be at least/.test(cfg({ HEARTBEAT_MS: '10' }).errors.join(' ')), 'a heartbeat faster than a second is refused');
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(/HEARTBEAT_URL is not set/.test(loadConfig(main).warnings.join(' ')), 'mainnet warns when there is no heartbeat');
  check(/HEARTBEAT_URL must be https on mainnet/.test(loadConfig({ ...main, HEARTBEAT_URL: 'http://hc.example/p' }).errors.join(' ')), 'mainnet wants https for it');

  // ---- a server with an uptime monitor and an alert hook
  const pings = [], posted = [];
  const mon = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (req.url.startsWith('/ping')) pings.push({ at: Date.now(), url: req.url });
      else posted.push(body);
      res.end('ok');
    });
  });
  await new Promise((r) => mon.listen(0, '127.0.0.1', r));
  const port = mon.address().port;
  const s = await bootServer({ ADMIN_TOKEN: ADM, HEARTBEAT_URL: `http://127.0.0.1:${port}/ping?k=SECRET`, HEARTBEAT_MS: '1000', JOB_STUCK_MS: '2000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/alert` }, { quiet: false });
  const op = admin(s.url, ADM);
  check(await until(() => pings.length >= 2), 'the server pings the monitor while all is well: ' + pings.length);
  check(pings.every((p) => p.url === '/ping?k=SECRET'), 'at the address it was given');
  let j = await op('/jobs');
  check(j.ok && j.heartbeat && ['withdrawal queue', 'reconcile', 'books check', 'pot settlement', 'heartbeat'].every((nm) => j.jobs.some((x) => x.name === nm)), 'the operator sees every job: ' + j.jobs.map((x) => x.name).join(', '));

  // hold the withdrawals table: the withdrawal queue can't finish a round
  const db = new pg.Client({ connectionString: s.dbUrl }); db.on('error', () => {}); await db.connect();
  await db.query('begin'); await db.query('lock table withdrawals in access exclusive mode');
  const held = Date.now();
  check(await until(() => posted.some((b) => /Background work isn.t finishing/.test(b)), 20000), 'an alert says background work has stopped');
  const alert = posted.find((b) => /Background work isn.t finishing/.test(b)) || '';
  check(/(withdrawal queue|reconcile) \(stuck\)/.test(alert), 'and names the stuck job: ' + alert.slice(0, 200));
  check(!/SECRET/.test(posted.join(' ')), 'no alert carries the monitor\'s key');
  const quietFrom = Date.now();
  await sleep(2500);
  check(!pings.some((p) => p.at > quietFrom), 'the heartbeat is held back, so the monitor raises it too');
  j = await op('/jobs');
  check(!j.ok && j.unwell.some((b) => ['withdrawal queue', 'reconcile'].includes(b.name) && b.why === 'stuck'), 'the operator sees which job is stuck: ' + JSON.stringify(j.unwell));
  check(held < quietFrom, 'timing');

  // let it go: the job finishes and the pings come back
  await db.query('rollback'); await db.end();
  const back = Date.now();
  check(await until(() => pings.some((p) => p.at > back), 10000), 'once the job finishes, the heartbeat comes back');
  j = await op('/jobs');
  check(j.ok, 'and every job is well again');
  const o = await op('/overview');
  check(o.jobs && o.jobs.ok === true && o.heartbeat === true, 'the overview says so too');
  s.kill();

  // a monitor that turns the ping away: the heartbeat job fails, and after a few tries an alert says so
  mon.removeAllListeners('request');
  mon.on('request', (req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { if (!req.url.startsWith('/ping')) posted.push(b); res.statusCode = req.url.startsWith('/ping') ? 404 : 200; res.end(); }); });
  posted.length = 0;
  const s2 = await bootServer({ HEARTBEAT_URL: `http://127.0.0.1:${port}/ping?k=SECRET`, HEARTBEAT_MS: '1000', JOB_FAIL_ALERT: '2', ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/alert` });
  check(await until(() => posted.some((b) => /heartbeat.{0,3} has failed 2 times in a row: heartbeat ping answered 404/.test(b)), 15000), 'a ping the monitor refuses raises an alert: ' + posted.join(' ').slice(0, 200));
  check(!/SECRET/.test(posted.join(' ')), 'without the key');
  s2.kill();
  mon.close();
} catch (e) { check(false, 'error: ' + (e.stack || e)); } finally {
  await stopAll();
}
if (failed()) { console.log(`jobs: ${failed()} check(s) failed`); process.exit(1); }
console.log('jobs: all checks passed');
