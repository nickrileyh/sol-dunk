// The stuck-server watchdog (launch prep round 119). A server whose event loop is stuck (a loop that never ends, a regular
// expression that runs for ever on one request, a synchronous call that never returns) stays up and answers nothing:
// every player's request hangs, background jobs stop, and nothing in the process can notice, because everything in it
// runs on that loop. Docker's health check marks the container unhealthy, but Compose never restarts an unhealthy
// container (only one that exits), so it stayed that way until a person came. The heartbeat going quiet told the
// operator, nothing more.
//
// A worker thread runs beside the loop. The loop ticks a shared counter every second; the worker looks every second, and
// once the counter hasn't moved for WATCHDOG_MS it writes one log line straight to stderr (the loop that normally writes
// the logs is the one that's stuck), tells the alert channel, and ends the process with SIGKILL (SIGTERM would wait for
// the stuck loop to run its handler). Docker's restart policy (unless-stopped) brings it back. Nothing is lost by that:
// every change to the books is one database transaction, and one cut off is rolled back by Postgres; a withdrawal in
// flight is matched against the chain on the way back up, as after any crash.
//
// The worker counts its own ticks rather than reading the clock, so a host that pauses the whole process (a laptop
// sleeping, a VM paused) doesn't look like a stuck loop when it wakes, and the test clock (/api/dev/clock) can't move it.
import { Worker } from 'node:worker_threads';

const WORKER = `
const { workerData: d } = require('node:worker_threads');
const fs = require('node:fs');
const beat = new Int32Array(d.sab);
let seen = Atomics.load(beat, 0), still = 0, last = performance.now(), fired = false;
const timer = setInterval(async () => {
  const now = performance.now(), gap = now - last; last = now;
  // this thread itself was held up (the process paused, the host asleep): start counting afresh
  if (gap > 3 * d.tick) { seen = Atomics.load(beat, 0); still = 0; return; }
  const n = Atomics.load(beat, 0);
  if (n !== seen) { seen = n; still = 0; return; }
  still += gap;
  if (still < d.ms || fired) return;
  fired = true; clearInterval(timer);
  const secs = Math.round(still / 1000);
  try { fs.writeSync(2, JSON.stringify({ t: new Date().toISOString(), level: 'error', msg: 'ALERT ' + d.text.replace('{s}', secs), alert: 'stuck-server', stuckMs: Math.round(still) }) + '\\n'); } catch {}
  if (d.webhook) {
    const full = 'SOL DUNK (' + d.network + '): ' + d.text.replace('{s}', secs);
    const body = JSON.stringify({ text: full.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), content: full, allowed_mentions: { parse: [] } });
    try { await fetch(d.webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(3000) }); } catch {}
  }
  if (d.kill) process.kill(process.pid, 'SIGKILL');
}, d.tick);
`;

export const STUCK_TEXT = "The server stopped answering: its event loop was stuck for {s} s. It was ended so Docker starts it again. Look in the server's logs just before this line for the request it was handling.";

// starts the watchdog; returns { stop } (a stop ends the worker, as on a clean shutdown). ms 0 turns it off.
export function startWatchdog(CFG, log, { tick = 1000, kill = true } = {}) {
  const ms = Number(CFG.watchdogMs) || 0;
  if (!(ms > 0)) return { stop() {}, on: false };
  // as process 1 (a container started without an init) the kernel drops the SIGKILL the watchdog sends: it would log and
  // alert, but the stuck server would stay up. Said at every start, so the deploy shows it
  if (process.pid === 1) log.alert('watchdog-pid1', "The server is running as process 1 (its container has no init), so a stuck server can't be ended and restarted. Add init: true to the app service (it's in the bundled docker-compose.yml) or start it with docker run --init.", { level: 'error', everyMs: 24 * 60 * 60 * 1000 });
  const sab = new SharedArrayBuffer(4);
  const beat = new Int32Array(sab);
  const t = setInterval(() => Atomics.add(beat, 0, 1), Math.max(50, Math.floor(tick / 2)));
  t.unref();
  const w = new Worker(WORKER, { eval: true, workerData: { sab, ms, tick, kill, webhook: CFG.alertWebhook || '', network: CFG.network, text: STUCK_TEXT } });
  w.unref();
  w.on('error', (e) => log.error('watchdog stopped working: a stuck server would no longer be restarted', { err: e }));
  return { on: true, stop() { clearInterval(t); w.terminate().catch(() => {}); } };
}
