// Security round 188: a request whose body a client stops sending part-way (it hangs up, or a restart closes it) makes
// the JSON parser fail with "request aborted", code ECONNABORTED. The error handler asked the database check first, and
// that code is on its list of lost connections, so each such request was logged as "database connection lost", counted
// as db_lost, and after DB_LOST_ALERT of them (10) the operator got an error alert that the database was failing over.
// Anyone could do it with no account: send headers and half a body, hang up, ten times. A false outage alert is noise at
// best; at worst it sends the operator after a database that's fine, and holds back the real alert for 15 minutes.
// Now a parser error is the client's: it never counts as a database loss.
import net from 'node:net';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
try {
  const S = await bootServer({ LOG_LEVEL: 'info' });
  for (let i = 0; i < 12; i++) {
    const s = net.connect(S.port, '127.0.0.1');
    await new Promise((ok) => s.on('connect', ok)); s.on('error', () => {});
    s.write('POST /api/auth/nonce HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"a":');
    await sleep(30); s.destroy();
  }
  await sleep(600);
  const out = S.output();
  check(!/database connection lost/.test(out), 'a client hanging up mid-body is not logged as a lost database connection: ' + (out.match(/database connection lost/g) || []).length);
  check(!/lost its connection to the database/.test(out), 'and raises no database alert');
  const bad = await fetch(S.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  check(bad.status === 400, 'malformed JSON is still a plain 400: ' + bad.status);
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'aborted body: FAILED' : 'aborted body: all checks passed');
process.exit(failed() ? 1 : 0);
