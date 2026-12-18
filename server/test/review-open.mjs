// Security round 334: a player could keep any number of withdrawals waiting for review. A limited account put 510 of
// 0.01 SOL in review, its own money handed back on reject, to bury later holds on the operator's review page (round 331)
// and use up the alerts (round 333). Now a player has at most WITHDRAW_REVIEW_OPEN (3) waiting at once, and a refused
// one takes nothing from the balance.
// On the launch branch one is the limit already (launch prep round 86: a second gets a 409 until the first is dealt
// with), which is stricter, so this file checks the same attack against that rule.
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9, ADMIN = 'review-open-test-admin-token-' + 'r'.repeat(32);
const s = await bootServer({ ADMIN_TOKEN: ADMIN });
try {
  const A = adminClient(s.url, ADMIN);
  const c = apiClient(s.url), me = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  await A(`/users/${me.address}/flag`, { reason: 'manual' }); // stands in for a limit the account earned
  const got = [];
  for (let i = 0; i < 6; i++) got.push(await c.api('/api/withdraw', { lamports: 10_000_000 }));
  console.log(JSON.stringify(got.map((r) => r.status === 200 || r.status === undefined ? r.status : r.error).map(String)));
  check(got[0].status === 'review', 'the first withdrawal waits for review');
  check(got.slice(1).every((r) => r.error && /already have a withdrawal waiting/.test(r.error)), 'the rest are refused while it waits: ' + (got[1] && got[1].error));
  const bal = ((await c.api('/api/me', null)).balance);
  check(bal === 1 * SOL - 1 * 10_000_000, 'only the one in review left the balance (' + bal + ')');
  const page = await A('/reviews', null);
  const mine = (page.withdrawals || []).filter((w) => w.address === me.address);
  const rej = await A(`/withdrawals/${mine[0].id}/reject`, { note: 'no' });
  check(rej.status === 200 || rej.ok, 'the operator rejects one');
  const again = await c.api('/api/withdraw', { lamports: 10_000_000 });
  check(again.status === 'review', 'once it was dealt with, another may wait for review (' + (again.status || again.error) + ')');
  const page2 = await A('/reviews', null);
  check((page2.withdrawals || []).filter((w) => w.address === me.address).length === 1, 'the review page shows one of its withdrawals, not six');
  // a player whose withdrawals don't need review isn't affected
  const d = apiClient(s.url); await d.signIn(); await d.api('/api/dev/faucet', { lamports: 1 * SOL });
  const q = []; for (let i = 0; i < 5; i++) q.push((await d.api('/api/withdraw', { lamports: 10_000_000 })).status);
  check(q.every((x) => x === 'queued' || x === 'sent'), 'withdrawals that need no review go out as before (' + q.join(',') + ')');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
s.kill(); await stopAll(); console.log(failed() ? 'review open: FAILED ' + failed() : 'review open: all checks passed'); process.exit(failed() ? 1 : 0);
