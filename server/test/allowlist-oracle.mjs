// Security round 216: in the closed beta, asking for a sign-in message answered 200 for a wallet on the list and 403
// for one that isn't, so anyone could check any wallet against the list without its key. The list is now checked
// only once the wallet has signed.
import nacl from 'tweetnacl'; import bs58 from 'bs58';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
try {
  const inKp = nacl.sign.keyPair(), outKp = nacl.sign.keyPair();
  const srv = await bootServer({ ACCESS: 'allowlist', ALLOWLIST: bs58.encode(inKp.publicKey) });
  const ask = async (kp) => (await fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: bs58.encode(kp.publicKey) }) })).status;
  const a = await ask(inKp), b = await ask(outKp);
  check(a === 200 && b === 200, 'a sign-in message is handed out alike for a listed and an unlisted wallet: ' + JSON.stringify([a, b]));
  const ci = apiClient(srv.url), co = apiClient(srv.url);
  const ri = await ci.signIn(inKp), ro = await co.signIn(outKp);
  check(!!ri.r.token, 'the listed wallet still signs in');
  check(!ro.r.token && ro.r.status === 403 && /closed beta/.test(ro.r.error || ''), 'the unlisted wallet is refused once it has signed: ' + JSON.stringify([ro.r.status, ro.r.error]));
} finally { await stopAll(); }
if (failed()) { console.log(`allowlist oracle: ${failed()} check(s) failed`); process.exit(1); }
console.log('allowlist oracle: ok');
