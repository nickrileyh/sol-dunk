// Launch prep round 102: handing in a signed sign-in counted in the same 30 a minute per address as asking for a sign-in
// message. Players behind one public address (a phone carrier's, a campus's, a café's) share it with strangers, so one
// stranger handing in junk signatures left nobody there able to sign in, and each honest sign-in cost two of the 30.
// A hand-in now counts by its address and the wallet it is for; asking for messages still counts by address, which
// also bounds hand-ins, since each needs a message.
import nacl from 'tweetnacl'; import bs58 from 'bs58';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const post = (url, p, body) => fetch(url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
try {
  const srv = await bootServer({ RATE_LIMIT: '1' });
  // a stranger on the same address (both are 127.0.0.1 here) hands in junk signatures for a wallet of its own
  const junk = bs58.encode(nacl.sign.keyPair().publicKey);
  await post(srv.url, '/api/auth/nonce', { address: junk });
  let refused = 0;
  for (let i = 0; i < 40; i++) if ((await post(srv.url, '/api/auth/verify', { address: junk, signature: bs58.encode(nacl.randomBytes(64)) })).status === 429) refused++;
  check(refused >= 5, 'junk hand-ins for one wallet are still limited: ' + refused + ' of 40 refused');
  const p = apiClient(srv.url), r = await p.signIn();
  check(!!r.r.token, 'a player on that address can still sign in: ' + JSON.stringify([r.r.status, r.r.error]));
  // and an honest sign-in costs one of the address's 30 asks, not two: 25 more wallets sign in from it in the minute
  let ok = 0;
  for (let i = 0; i < 25; i++) if ((await apiClient(srv.url).signIn()).r.token) ok++;
  check(ok === 25, 'sign-ins from one address count once each: ' + ok + ' of 25 signed in');
  let more = 0;
  for (let i = 0; i < 10; i++) if ((await post(srv.url, '/api/auth/nonce', { address: bs58.encode(nacl.sign.keyPair().publicKey) })).status === 429) more++;
  check(more >= 5, 'asking for sign-in messages is still limited by address: ' + more + ' of 10 refused');
} finally { stopAll(); }
if (failed()) { console.log(`signin shared ip: ${failed()} check(s) failed`); process.exit(1); }
console.log('signin shared ip: all checks passed');
