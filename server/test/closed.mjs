// An account closed to play at the player's request (self-exclusion, set by an operator): deposits and paid play stop,
// for some days or for good; withdrawals, claims and finishing a run already open go on. Reopening early needs a note.
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, ADM = 'closed-test-admin-' + 'k'.repeat(40);
try {
  const s = await bootServer({ ADMIN_TOKEN: ADM });
  const op = admin(s.url, ADM);
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  check((await c.api('/api/me')).closed === null, 'an account starts open');

  // a run already open when the account closes can still be finished
  const run = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed0' });
  check(run.status === 200 && run.runId, 'a run starts');

  const cl = await op(`/users/${address}/close`, { days: 30, note: 'asked by email' });
  check(cl.ok && cl.closed && cl.closed.until > Date.now() + 29 * 86_400_000, 'the operator closes it for 30 days: ' + JSON.stringify(cl.closed));
  check((await c.api('/api/me')).closed.until === cl.closed.until, 'the player sees until when');
  check((await op(`/users/${address}/close`, { days: 0 })).status === 400, 'zero days is refused');
  check((await op(`/users/${address}/close`, { days: 1.5 })).status === 400, 'part days are refused');

  const lv = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: [0] });
  check(!lv.error && typeof lv.status === 'string', 'the open run can still finish its level: ' + (lv.error || lv.status));
  const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed1' });
  check(st.status === 403 && st.code === 'closed' && /closed to play until \d{4}-\d\d-\d\d\. You can still withdraw/.test(st.error), 'a new bet is refused: ' + st.error);
  check((await c.api('/api/pot/start', {})).code === 'closed', 'a pot attempt is refused');
  check((await c.api('/api/duel/start', { clientSeed: 'closedduel1' })).code === 'closed', 'a duel is refused');
  check((await c.api('/api/special/start', { slot: 0, clientSeed: 'closedsp1' })).code === 'closed', 'a special is refused');
  check((await c.api('/api/deposit/prepare', { lamports: 0.1 * SOL })).code === 'closed', 'a deposit is refused');
  const bal = (await c.api('/api/me')).balance;
  const w = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!!w.signature, 'a withdrawal still goes: ' + w.error);
  check((await c.api('/api/me')).balance === bal - 0.1 * SOL, 'and comes off the balance');

  // reopening before the end needs a note; the audit log keeps who and why
  check((await op(`/users/${address}/reopen`, {})).status === 400, 'reopening early without a note is refused');
  const ro = await op(`/users/${address}/reopen`, { note: 'player showed a mistake in the dates' });
  check(ro.ok && ro.closed === null, 'with a note it reopens');
  check((await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed2' })).status === 200, 'and play starts again');
  check((await op(`/users/${address}/reopen`, {})).status === 400, 'reopening an open account is refused');

  // for good: no end date, and the words say so
  const forGood = apiClient(s.url); const g = await forGood.signIn();
  await forGood.api('/api/dev/faucet', { lamports: 1 * SOL });
  const fg = await op(`/users/${g.address}/close`, {});
  check(fg.ok && fg.closed && fg.closed.until === null, 'no days closes it for good');
  const r2 = await forGood.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed3' });
  check(r2.code === 'closed' && /closed to play\. You can still withdraw/.test(r2.error), 'with no date in the words: ' + r2.error);
  check((await op(`/users/${g.address}/close`, { days: 9999 })).status === 400, 'more than ten years is refused');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`closed: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('closed: all checks passed');
