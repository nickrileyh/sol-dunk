// A stuck server is ended and told (launch prep round 119). A server whose event loop is stuck answers nothing and
// can't notice it: Docker's health check marks it unhealthy, but Compose only restarts a container that exits, so it
// stayed stuck until a person came. Now a watchdog thread ends it after WATCHDOG_MS with one log line and an alert, and
// Docker's restart policy brings it back. Shown here with /api/dev/stall (test servers only), which holds the loop as a
// request stuck in a loop would.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const stall = (s, ms) => fetch(s.url + '/api/dev/stall', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ms }), signal: AbortSignal.timeout(ms + 20_000) }).then((r) => r.status, () => 'no answer');
const alive = (s) => fetch(s.url + '/healthz', { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
const exited = (s) => s.proc.exitCode !== null || s.proc.signalCode !== null;

const got = [];
const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { got.push(b); res.end('ok'); }); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
const HOOK = `http://127.0.0.1:${hook.address().port}/hook`;

try {
  // ---- 1. stuck for good: ended within WATCHDOG_MS and a little, with one log line and one alert
  {
    const s = await bootServer({ WATCHDOG_MS: '5000', ALERT_WEBHOOK_URL: HOOK, LOG_LEVEL: 'warn' });
    check(await alive(s), 'the server answers before');
    const t0 = Date.now();
    const asked = stall(s, 30_000);
    const ended = await until(() => exited(s), 15_000);
    const ms = Date.now() - t0;
    console.log('stuck server: ended', ended, 'after', ms, 'ms, signal', s.proc.signalCode, 'exit', s.proc.exitCode);
    check(ended, 'a server stuck for good is ended (on the old code it sat there answering nothing)');
    check(ended && s.proc.signalCode === 'SIGKILL', 'it is ended at once (SIGKILL: a SIGTERM would wait for the stuck loop to run its handler), so Docker restarts it');
    check(ended && ms >= 4500 && ms < 12_000, 'not before WATCHDOG_MS, and soon after (' + ms + ' ms)');
    check(/"alert":"stuck-server"/.test(s.output()) && /event loop was stuck for \d+ s/.test(s.output()), 'one log line says the event loop was stuck, written although the loop that writes the logs is the stuck one');
    check(got.length === 1 && /stopped answering: its event loop was stuck for \d+ s/.test(got[0]) && /SOL DUNK \(devnet\)/.test(got[0]), 'the alert channel is told before it ends (' + got.length + ' alerts)');
    check(got.length === 1 && JSON.parse(got[0]).allowed_mentions && JSON.parse(got[0]).allowed_mentions.parse.length === 0, 'the alert pings nobody, like every other alert');
    check(await asked === 'no answer', 'the stuck request gets no answer (the connection closes with the process)');
    s.kill();
  }
  got.length = 0;
  // ---- 2. a slow request under the limit, and a process paused as a whole (a VM paused, a laptop asleep): nothing ended
  {
    const s = await bootServer({ WATCHDOG_MS: '5000', ALERT_WEBHOOK_URL: HOOK, LOG_LEVEL: 'warn' });
    check(await stall(s, 3000) === 200, 'a request that holds the loop for 3 s, under the limit, is answered');
    await sleep(1500);
    s.proc.kill('SIGSTOP');
    await sleep(8000);
    s.proc.kill('SIGCONT');
    await sleep(3000);
    check(!exited(s) && await alive(s), 'a process paused for 8 s as a whole (both threads) is not taken for a stuck one when it wakes');
    check(got.length === 0 && !/stuck-server/.test(s.output()), 'and nothing is alerted');
    // a clean restart still exits 0 with the watchdog running
    s.proc.kill('SIGTERM');
    await until(() => exited(s), 10_000);
    check(s.proc.exitCode === 0, 'a restart still shuts down cleanly with exit 0 (' + s.proc.exitCode + ')');
  }
  // ---- 3. off, and the setting's checks
  {
    const s = await bootServer({ WATCHDOG_MS: '0', LOG_LEVEL: 'warn' });
    await stall(s, 7000);
    check(!exited(s) && await alive(s), 'WATCHDOG_MS=0 turns it off');
    s.kill();
    for (const v of ['1000', '700000', 'x']) {
      const r = await bootServer({ WATCHDOG_MS: v }).then((x) => { x.kill(); return 'started'; }, (e) => e.message);
      check(/WATCHDOG_MS must be (0 \(off\) or from 5000 to 600000|a number)/.test(r), 'WATCHDOG_MS=' + v + ' refuses to start');
    }
  }
  // ---- 4. on by default; mainnet warns when it's off
  {
    const { loadConfig } = await import('../lib/config.mjs');
    check(loadConfig({}).CFG.watchdogMs === 30_000, 'on by default, at 30 s');
    const warn = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env }).warnings.join(' | ');
    check(/WATCHDOG_MS=0: a server whose event loop gets stuck stays up/.test(warn({ WATCHDOG_MS: '0' })), 'mainnet warns when it is turned off');
    check(!/WATCHDOG_MS/.test(warn({})), 'and says nothing when it is on');
  }
  // ---- 5. as process 1 the kernel drops the kill, so the bundled container runs the server under an init
  {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const compose = fs.readFileSync(path.join(here, '..', '..', 'deploy', 'docker-compose.yml'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    const app = compose.slice(compose.search(/^  app:\s*$/m)).split(/\n(?=  [A-Za-z0-9_-]+:\s*$)/)[0];
    check(/^    init: true\s*$/m.test(app), 'the bundled app container runs the server under an init (init: true), so the watchdog\'s kill lands');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-pid1-'));
    const lib = path.join(here, '..', 'lib', 'watchdog.mjs');
    fs.writeFileSync(path.join(dir, 'p1.mjs'), `import { startWatchdog } from ${JSON.stringify(lib)};
const log = { alert: (k, t) => process.stdout.write('ALERT ' + k + ' ' + t + '\\n'), error: () => {} };
process.stdout.write('pid ' + process.pid + '\\n');
startWatchdog({ watchdogMs: 5000, alertWebhook: '', network: 'devnet' }, log);
setTimeout(() => { const end = performance.now() + 60000; while (performance.now() < end) {} }, 200);`);
    if (spawnSync('unshare', ['-Urpf', process.execPath, '-e', 'process.exit(process.pid === 1 ? 0 : 3)']).status !== 0) {
      console.log('note: this machine can\'t start a process as pid 1 without root (unshare refused), so the pid 1 run is left to the compose check above');
    } else {
      const p = spawn('unshare', ['-Urpf', process.execPath, path.join(dir, 'p1.mjs')], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
      await sleep(9000);
      const still = p.exitCode === null && p.signalCode === null;
      p.kill('SIGKILL');
      console.log('as pid 1:', out.trim().split('\n').map((l) => l.slice(0, 90)).join(' | '));
      check(/^pid 1$/m.test(out), 'the run really was process 1');
      check(/ALERT watchdog-pid1 The server is running as process 1/.test(out), 'as process 1 it says at start that a stuck server can\'t be ended, and how to fix it');
      check(/stuck-server/.test(out) && still, 'and shows why: it saw the stuck loop and sent the kill, and the process was still there 4 s later');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally {
  hook.close();
  await stopAll();
}
if (failed()) process.exit(1);
console.log('watchdog: all checks passed');
