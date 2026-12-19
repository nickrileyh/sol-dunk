// A request whose body never finishes arriving (launch prep round 94). The restart waits for every request it has
// started on (createServer's drain), and a request counts from its first middleware, before its body is read. A POST
// that sends its headers and then never sends the rest of its body was such a request: its handler never ran, nothing
// was changed, yet the restart sat out SHUTDOWN_WAIT_MS on it, logged "shutdown cut short" and exited 1. Security round
// 176 closed that for an export stuck on its reader; anyone could do the same with half a body, no account needed, so
// every deploy could be made to look failed. Now:
// 1. at a restart, a request still waiting for its body after a short grace (BODY_GRACE_MS, a second) is closed: its
//    handler never ran, so nothing was changed, and the restart ends cleanly (exit 0, "shut down cleanly");
// 2. a body that does finish within that grace is still answered as usual;
// 3. outside a restart nothing changes: a body that arrives late is still read and answered.
import net from 'node:net';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const BODY = JSON.stringify({ hello: 'there, this is a body that will be sent in two halves' });
// headers and the first half of a JSON body; the second half only when asked
async function halfPost(port, token) {
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((ok) => sock.on('connect', ok));
  let got = '', closed = false;
  sock.on('data', (d) => { got += d; });
  sock.on('error', () => {});
  sock.on('close', () => { closed = true; });
  sock.write(`POST /api/me HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(BODY)}\r\n`
    + (token ? `Authorization: Bearer ${token}\r\n` : '') + '\r\n' + BODY.slice(0, 10));
  return { sock, rest: () => sock.write(BODY.slice(10)), got: () => got, closed: () => closed };
}

try {
  const S = await bootServer({ LOG_LEVEL: 'info', SHUTDOWN_WAIT_MS: '4000' });
  const P = apiClient(S.url); P.address = (await P.signIn()).address;

  // 3. outside a restart, a body sent a second late is read and answered
  const late = await halfPost(S.port, P.token);
  await sleep(1200);
  late.rest();
  for (const t0 = Date.now(); !late.got() && Date.now() - t0 < 5000;) await sleep(50);
  check(/^HTTP\/1\.1 \d{3}/.test(late.got()), 'outside a restart a body that comes late is still answered: ' + JSON.stringify(late.got().slice(0, 20)));
  late.sock.destroy();

  // 1 and 2: one request that never finishes its body, one that finishes it soon after the restart begins
  const stuck = await halfPost(S.port, P.token);
  const soon = await halfPost(S.port, P.token);
  await sleep(400);
  const t0 = Date.now();
  S.proc.kill('SIGTERM');
  await sleep(300);
  soon.rest();
  await new Promise((ok) => S.proc.on('exit', ok));
  const ms = Date.now() - t0, out = S.output();
  check(/^HTTP\/1\.1 \d{3}/.test(soon.got()), 'a body that arrives just after the restart begins is still answered: ' + JSON.stringify(soon.got().slice(0, 20)));
  check(!stuck.got(), 'the request still missing its body gets no answer (its handler never ran)');
  check(S.proc.exitCode === 0 && /shut down cleanly/.test(out) && !/shutdown cut short/.test(out), 'a restart with a half-sent body ends cleanly (exit ' + S.proc.exitCode + ')');
  check(ms < 3500, 'without waiting out SHUTDOWN_WAIT_MS on it: ' + ms + ' ms');
  check(/request still waiting for its body closed/.test(out), 'the log says a request was closed for want of its body');
  if (S.proc.exitCode !== 0) console.log(out.split('\n').filter((l) => /shut|cut|error/.test(l)).slice(-6).join('\n'));
  stuck.sock.destroy(); soon.sock.destroy();
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'slow body at a restart: FAILED' : 'slow body at a restart: all checks passed');
process.exit(failed() ? 1 : 0);
