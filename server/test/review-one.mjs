// One withdrawal waiting for review per player (launch prep round 86). A held, limited or over-the-limit player's
// withdrawals all go to review, and nothing limited how many: the rate limit let one account ask for 20 small ones a
// minute, each a row a reviewer has to clear and an alert of its own, burying honest players' reviews. Now a second
// one that would wait for a person is refused while the first waits, with the balance untouched; one that goes out by
// itself still does, and once the first is dealt with the player can ask again.
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const T = (c) => c.repeat(40), SOL = 1e9;
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKEN: T('a'), WITHDRAW_REVIEW_LAMPORTS: String(1 * SOL), WITHDRAW_WAIT_MS: '0' });
  const A = admin(s.url, T('a'));
  const p = apiClient(s.url), q = apiClient(s.url);
  await p.signIn(); await q.signIn();
  await p.api('/api/dev/faucet', { lamports: 3 * SOL }); await q.api('/api/dev/faucet', { lamports: 3 * SOL });
  const a = (await p.api('/api/me')).address;
  // a large one waits for review
  const w1 = await p.api('/api/withdraw', { lamports: 1.5 * SOL });
  check(w1.status === 'review', 'a large withdrawal waits for review: ' + JSON.stringify(w1).slice(0, 120));
  // a second large one is refused while the first waits, and the balance is untouched
  const before = (await p.api('/api/me')).balance;
  const w2 = await p.api('/api/withdraw', { lamports: 1.2 * SOL });
  check(w2.status === 409 && /already have a withdrawal waiting/.test(w2.error || ''), 'a second one that would wait is refused: ' + JSON.stringify(w2).slice(0, 160));
  check((await p.api('/api/me')).balance === before, 'and the balance is untouched');
  // held: every withdrawal would wait, so a flood of small ones stops at one
  await A(`/users/${(await q.api('/api/me')).address}/hold`, { reason: 'looking' });
  let waiting = 0;
  for (let i = 0; i < 6; i++) { const w = await q.api('/api/withdraw', { lamports: 0.02 * SOL }); if (w.status === 'review') waiting++; }
  check(waiting === 1, 'a held player asking six times leaves one waiting, not ' + waiting);
  const rv = await A('/reviews');
  check(rv.withdrawals.filter((w) => w.address === a).length === 1 && rv.withdrawals.length === 2, 'the review list has one per player: ' + rv.withdrawals.length);
  // one that goes out by itself still does while the first waits
  const small = await p.api('/api/withdraw', { lamports: 0.05 * SOL });
  check(small.status !== 409 && small.status !== 'review' && !small.error, 'a small one goes out by itself meanwhile: ' + JSON.stringify(small).slice(0, 120));
  // once the first is dealt with, the player can ask again
  await A(`/withdrawals/${w1.id}/reject`, { note: 'test' });
  const w3 = await p.api('/api/withdraw', { lamports: 1.2 * SOL });
  check(w3.status === 'review', 'after the first is rejected a new one can wait: ' + JSON.stringify(w3).slice(0, 120));
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'one withdrawal in review: FAILED' : 'one withdrawal in review: all checks passed');
process.exit(failed() ? 1 : 0);
