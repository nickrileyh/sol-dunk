// A balance under the minimum withdrawal can still go home: the whole of it (never part), as long as it's at least
// 0.001 SOL, the most a transfer to an emptied wallet needs to pass Solana's rent check.
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9;
try {
  const s = await bootServer({ MIN_WITHDRAW_LAMPORTS: String(0.01 * SOL) });
  const key = () => 'k' + Math.random().toString(36).slice(2, 12);

  const a = apiClient(s.url); await a.signIn();
  await a.api('/api/dev/faucet', { lamports: 0.004_987_321 * SOL });
  const part = await a.api('/api/withdraw', { lamports: 0.004 * SOL, key: key() });
  check(part.status === 400 && /Minimum withdrawal is 0\.01 SOL, or your whole balance \(0\.004987 SOL\)/.test(part.error), 'part of a small balance is refused, naming the whole: ' + part.error);
  const all = await a.api('/api/withdraw', { lamports: 4_987_321, key: key() });
  check(!all.error && !!all.signature, 'the whole small balance goes: ' + (all.error || all.status));
  check((await a.api('/api/me')).balance === 0, 'leaving nothing behind');

  // with a balance over the minimum, a small amount is just under the minimum
  const b = apiClient(s.url); await b.signIn();
  await b.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  const small = await b.api('/api/withdraw', { lamports: 0.005 * SOL, key: key() });
  check(small.status === 400 && small.error === 'Minimum withdrawal is 0.01 SOL', 'a small part of a big balance is refused as before: ' + small.error);

  // dust under 0.001 SOL stays: sending it could fail the rent check
  const c = apiClient(s.url); await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 500_000 });
  const dust = await c.api('/api/withdraw', { lamports: 500_000, key: key() });
  check(dust.status === 400 && /Minimum withdrawal/.test(dust.error) && !/whole balance/.test(dust.error), 'under 0.001 SOL nothing goes: ' + dust.error);
  check((await c.api('/api/me')).balance === 500_000, 'and the balance is untouched');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`leftover: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('leftover: all checks passed');
