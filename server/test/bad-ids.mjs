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
  // Round 186: the admin API had the same kind of hole. A review id that isn't a whole number, or an allowlist change whose
  // add or remove isn't a list, reached the database or a loop and came back as a logged 500 instead of a plain answer.
  const ADM = 'bad-ids-admin-token-' + 'x'.repeat(32);
  const as = await bootServer({ ADMIN_TOKEN: ADM });
  const call = (p, body) => fetch(as.url + '/api/admin' + p, { method: 'POST', headers: { authorization: 'Bearer ' + ADM, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  for (const id of ['abc', '1.5', '1e30', '99999999999999999999', '%00']) {
    const r = await call('/reviews/' + id + '/resolve', {});
    check(r.status === 404, `resolving review ${id}: not found (${r.status})`);
  }
  for (const v of [null, true, 1e308, {}, { a: 1 }]) {
    const r = await call('/allowlist', { add: v });
    check(r.status === 400, `allowlist add=${JSON.stringify(v)}: a plain 400 (${r.status})`);
  }
  const fine = await call('/reviews/123456/resolve', {});
  check(fine.status === 404, 'a whole-number review id that names nothing is still just not found');
  check(!/request failed/.test(as.output()), 'and none of the admin calls is logged as a server error');
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'malformed ids: FAILED' : 'malformed ids: all checks passed');
process.exit(failed() ? 1 : 0);
