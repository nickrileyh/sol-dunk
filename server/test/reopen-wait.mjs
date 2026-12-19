// A self-exclusion lifted early (security round 695). Before, one operator with a five-letter note let a player who
// asked to be kept from playing back in at once. Now, with two admins, the first asks and a second confirms, and even
// then the closure ends 24 hours later (a cooling-off period), not at once. A closure that has already ended reopens
// on one operator's word, as before.
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, A1 = 'reopen-alice-' + 'a'.repeat(40), A2 = 'reopen-bob-' + 'b'.repeat(40);
try {
  const s = await bootServer({ ADMIN_TOKENS: `alice=${A1},bob=${A2}` });
  const alice = admin(s.url, A1), bob = admin(s.url, A2);
  const A0 = async (addr) => { const c = (await alice(`/users/${addr}`)).user.closed; return c ? c.until : 'open'; };
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  check((await alice(`/users/${address}/close`, { days: 30, note: 'asked by email' })).ok, 'alice closes the account for 30 days');
  const ask = await alice(`/users/${address}/reopen`, { note: 'player says it was a mistake' });
  check(ask.ok && ask.pending && ask.approval, 'alice asking to lift it early only makes a request: ' + JSON.stringify(ask).slice(0, 160));
  check((await c.api('/api/me')).closed.until > Date.now() + 29 * 86_400_000, 'and the closure stands');
  const self = await alice(`/users/${address}/reopen`, { note: 'player says it was a mistake', approval: ask.approval });
  check(self.status === 403, 'alice can\'t confirm her own request');
  const ok = await bob(`/users/${address}/reopen`, { note: 'checked with the player', approval: ask.approval });
  check(ok.ok && !ok.pending && Math.abs(new Date(ok.closedUntil).getTime() - (Date.now() + 86_400_000)) < 60_000, 'bob confirms it, and it ends in 24 hours: ' + JSON.stringify(ok).slice(0, 200));
  check((await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'reopenwait1' })).code === 'closed', 'play still waits');
  const own = await fetch(s.url + '/api/me/export', { headers: { authorization: 'Bearer ' + c.token } }).then((r) => r.text());
  check(own.length > 100 && !/bob|alice|127\.0\.0\.1|checked with the player/.test(own), 'the player\'s own export names no operator, address or reopening note');
  // security round 706: a request to lift a closure doesn't lift a later one (closed again, for good, in between)
  const e = apiClient(s.url); const ee = await e.signIn();
  check((await alice(`/users/${ee.address}/close`, { days: 30 })).ok, 'another account closed for 30 days');
  const ask2 = await alice(`/users/${ee.address}/reopen`, { note: 'player says it was a mistake' });
  check((await bob(`/users/${ee.address}/close`, { note: 'player asked again: for good' })).ok, 'then closed again for good before anyone confirms');
  const late = await bob(`/users/${ee.address}/reopen`, { note: 'player says it was a mistake', approval: ask2.approval });
  check(late.status === 400 && /closed again/.test(late.error || '') && (await A0(ee.address)) === null, 'the old request can\'t lift the new closure: ' + (late.error || JSON.stringify(late).slice(0, 120)));
  for (let h = 0; h < 25; h++) await fetch(s.url + '/api/dev/clock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shift: 3_600_000 }) });
  const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'reopenwait2' });
  check(!st.error && st.runId, '25 hours later play starts again: ' + (st.error || ''));
  // a closure that has run its course reopens on one word
  const d = apiClient(s.url); const dd = await d.signIn();
  check((await alice(`/users/${dd.address}/close`, { days: 1 })).ok, 'a one-day closure');
  for (let h = 0; h < 25; h++) await fetch(s.url + '/api/dev/clock', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shift: 3_600_000 }) });
  const r2 = await alice(`/users/${dd.address}/reopen`, {});
  check(r2.ok && !r2.pending && r2.closed === null, 'once it has ended, one admin reopens it at once');
} catch (e) { check(false, 'threw: ' + (e && e.stack || e)); }
await stopAll();
if (failed()) console.error(`reopen wait: ${failed()} check(s) failed`); else console.log('reopen wait: all checks passed');
process.exit(failed() ? 1 : 0);
