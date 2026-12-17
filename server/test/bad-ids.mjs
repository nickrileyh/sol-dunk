// Security round 185: a run or withdrawal id that only looks like a UUID (36 hex digits and dashes in any order) got
// past the server's check and reached Postgres, which refused it. Anyone, with no sign-in, could ask /api/run/<id> and
// get a 500 that the server logs as an error with its stack, and sends to Sentry when SENTRY_DSN is set: a free way to
// fill the error log and spend the error-tracker quota that should show real faults. Now such ids are just not found.
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
try {
  const srv = await bootServer({});
  const ids = ['a'.repeat(36), '-'.repeat(36), '0123456789abcdef0123456789abcdef----', '00000000-0000-0000-0000-00000000000g'];
  for (const id of ids) {
    const r = await fetch(srv.url + '/api/run/' + id);
    check(r.status === 404, `GET /api/run/${id}: not found, not a server error (${r.status})`);
  }
  const c = apiClient(srv.url); await c.signIn();
  for (const p of ['/api/run/level', '/api/run/continue', '/api/run/cashout']) {
    const r = await c.api(p, { runId: 'a'.repeat(36), level: 1, taps: [0] });
    check(r.status >= 400 && r.status < 500, `${p} with such an id is a player error (${r.status} ${r.error})`);
  }
  check(!/request failed/.test(srv.output()), 'and none of it is logged as a server error');
  const ok = await fetch(srv.url + '/api/run/00000000-0000-0000-0000-000000000000');
  check(ok.status === 404, 'a well-formed id that names no run is still just not found');
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'malformed ids: FAILED' : 'malformed ids: all checks passed');
process.exit(failed() ? 1 : 0);
