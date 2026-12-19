// Launch prep round 101: accepting the terms and signing out shared one count with signing in, 30 a minute per address.
// Players behind one public address (a phone carrier's, a campus's, a café's) share it with strangers: one asking for
// sign-in messages 30 times a minute left every signed-in player there unable to accept the terms (so unable to play)
// or to sign out on a shared computer. Both now count by the signed-in wallet; signing in itself stays counted by address.
import nacl from 'tweetnacl'; import bs58 from 'bs58';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
try {
  const srv = await bootServer({ RATE_LIMIT: '1', TERMS_VERSION: 'v1', TERMS_URL: 'https://example.com/terms' });
  const p = apiClient(srv.url);
  check(!!(await p.signIn()).r.token, 'the player signs in');
  // a stranger on the same address (both are 127.0.0.1 here) asks for sign-in messages for random wallets
  let refused = 0;
  for (let i = 0; i < 40; i++) {
    const r = await fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: bs58.encode(nacl.sign.keyPair().publicKey) }) });
    if (r.status === 429) refused++;
  }
  check(refused >= 10, 'signing in is still limited by address: ' + refused + ' of 40 refused');
  const acc = await p.api('/api/terms/accept', { version: 'v1', age: true, accept: true });
  check(acc.status === 200, 'the signed-in player can still accept the terms: ' + JSON.stringify([acc.status, acc.error]));
  const run = await p.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'sharedip1' });
  check(run.status !== 403, 'and so is no longer asked to accept them before playing: ' + JSON.stringify([run.status, run.error]));
  const out = await p.api('/api/auth/signout', {});
  check(out.status === 200 && out.ok, 'and can sign out: ' + JSON.stringify([out.status, out.error]));
  check((await p.api('/api/me')).status === 401, 'which ends that sign-in');
} finally { await stopAll(); }
if (failed()) { console.log(`auth shared ip: ${failed()} check(s) failed`); process.exit(1); }
console.log('auth shared ip: all checks passed');
