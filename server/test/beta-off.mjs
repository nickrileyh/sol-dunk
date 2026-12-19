// Launch prep round 100: a wallet taken off the closed-beta list kept its balance on the books but couldn't sign in or
// reach /api/withdraw, so its own SOL was stuck until an operator put it back. Now an account the list no longer names
// is treated like a closed account: no new play and no new deposits, but it can still sign in, see its balance, claim
// what it's owed and withdraw. A wallet that never had an account is still refused at sign-in.
import nacl from 'tweetnacl'; import bs58 from 'bs58';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9, ADMIN = 'admin-token-for-beta-off-test-0123456789';
try {
  const kp = nacl.sign.keyPair(), addr = bs58.encode(kp.publicKey);
  const srv = await bootServer({ ACCESS: 'allowlist', ALLOWLIST: addr, ADMIN_TOKEN: ADMIN });
  const A = admin(srv.url, ADMIN);
  const c = apiClient(srv.url);
  check(!!(await c.signIn(kp)).r.token, 'a listed wallet signs in');
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  await A('/allowlist', { remove: [addr] });

  const me = await c.api('/api/me');
  check(me.status === 200 && me.balance === 1 * SOL, 'off the list, the account still sees its balance: ' + JSON.stringify([me.status, me.balance, me.error]));
  const run = await c.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'betaoff1' });
  check(run.status === 403 && /closed beta/.test(run.error || '') && /withdraw/.test(run.error || ''), 'but it can start no new run, and is told it can still withdraw: ' + JSON.stringify([run.status, run.error]));
  const dep = await c.api('/api/deposit/prepare', { lamports: 0.1 * SOL });
  check(dep.status === 403 && /closed beta/.test(dep.error || ''), 'and it can make no new deposit: ' + JSON.stringify([dep.status, dep.error]));
  const w = await c.api('/api/withdraw', { lamports: 0.5 * SOL });
  check(w.status !== 403 && w.status !== 401 && !!w.id, 'it can withdraw its own SOL: ' + JSON.stringify([w.status, w.error]));

  const c2 = apiClient(srv.url);
  const again = await c2.signIn(kp);
  check(!!again.r.token, 'it can sign in again from another device to take its SOL out: ' + JSON.stringify([again.r.status, again.r.error]));
  const stranger = await apiClient(srv.url).signIn(nacl.sign.keyPair());
  check(!stranger.r.token && stranger.r.status === 403 && /closed beta/.test(stranger.r.error || ''), 'a wallet that never had an account is still refused: ' + JSON.stringify([stranger.r.status, stranger.r.error]));

  await A('/allowlist', { add: [addr] });
  const back = await c2.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'betaoff2' });
  check(!!back.runId, 'put back on the list, it plays again: ' + JSON.stringify([back.status, back.error]));
} finally { await stopAll(); }
if (failed()) { console.log(`beta off: ${failed()} check(s) failed`); process.exit(1); }
console.log('beta off: all checks passed');
