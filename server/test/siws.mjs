// Sign In With Solana (launch prep round 74): a wallet with the Wallet Standard's solana:signIn writes the sign-in
// text itself from the fields the server hands out and checks its domain against the page that asked. The page uses it
// through its own wallet code (src/wallet.cjs). The server takes the wallet's signed text only when it is this site's
// sign-in, word for word where it counts: our domain, the wallet's own address, this sign-in's one-time code, and our
// URI, version and chain where present. A look-alike site that relays our fields gets a wallet warning, or, naming
// itself, a signature this server refuses (and an operator alert). Throwaway keys only; no network.
import { createRequire } from 'node:module';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const W = require('../../src/wallet.cjs');

// the SIWS text, as wallets build it (the Wallet Standard's createSignInMessageText)
function siwsText(i, address) {
  let m = `${i.domain} wants you to sign in with your Solana account:\n${address}`;
  if (i.statement) m += `\n\n${i.statement}`;
  const f = [];
  if (i.uri) f.push(`URI: ${i.uri}`);
  if (i.version) f.push(`Version: ${i.version}`);
  if (i.chainId) f.push(`Chain ID: ${i.chainId}`);
  if (i.nonce) f.push(`Nonce: ${i.nonce}`);
  if (i.issuedAt) f.push(`Issued At: ${i.issuedAt}`);
  if (i.expirationTime) f.push(`Expiration Time: ${i.expirationTime}`);
  if (f.length) m += `\n\n${f.join('\n')}`;
  return m;
}
// a stand-in Wallet Standard wallet with solana:signIn; `origin` is the host of the page the wallet sees (a real
// wallet puts or checks that domain), `edit` lets a test change the input the way a page might
function siwsWallet(kp, { origin = null, edit = (x) => x, reject = false } = {}) {
  const acct = () => ({ address: kp.publicKey.toBase58(), publicKey: kp.publicKey.toBytes(), chains: ['solana:localnet'], features: [] });
  return W.fromStandard({
    version: '1.0.0', name: 'Siws', icon: '', chains: ['solana:localnet'], get accounts() { return [acct()]; },
    features: {
      'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [acct()] }) },
      'solana:signMessage': { version: '1.0.0', signMessage: async ({ message }) => [{ signedMessage: message, signature: nacl.sign.detached(message, kp.secretKey) }] },
      'solana:signIn': { version: '1.0.0', signIn: async (input) => {
        if (reject) { const e = new Error('User rejected the request.'); e.code = 4001; throw e; }
        const i = edit({ ...input, domain: origin || input.domain });
        const text = new TextEncoder().encode(siwsText(i, i.address || kp.publicKey.toBase58()));
        return [{ account: acct(), signedMessage: text, signature: nacl.sign.detached(text, kp.secretKey) }];
      } }
    }
  });
}

try {
  const s = await bootServer();
  const c = apiClient(s.url);

  // the page's sign-in through a wallet adapter, as game.js connect() does it
  async function pageSignIn(w) {
    const address = await w.connect();
    const n = await c.api('/api/auth/nonce', { address });
    if (!(w.canSignIn && n.signIn)) return { via: 'message', ...(await c.api('/api/auth/verify', { address, signature: W.b58encode(await w.signMessage(new TextEncoder().encode(n.message))) })) };
    const r = await w.signIn(n.signIn);
    return { via: 'signIn', ...(await c.api('/api/auth/verify', { address, signedMessage: W.b58encode(r.signedMessage), signature: W.b58encode(r.signature) })) };
  }

  const kp = Keypair.generate(), address = kp.publicKey.toBase58();
  const n = await c.api('/api/auth/nonce', { address });
  check(n.signIn && typeof n.signIn === 'object', 'the sign-in comes with Sign In With Solana fields');
  if (n.signIn) {
    check(n.signIn.domain === 'localhost' && n.signIn.address === address && /^[0-9a-f]{24}$/.test(n.signIn.nonce), 'naming this site, the wallet and a one-time code');
    check(siwsText(n.signIn, address) === n.message, 'built by a wallet, the text is the very message the plain sign-in signs');
    const n2 = await c.api('/api/auth/nonce', { address });
    check(n2.signIn && n2.signIn.nonce === n.signIn.nonce && n2.message === n.message, 'asked again soon after, the same sign-in (and the same code) comes back');
  }

  const good = await pageSignIn(siwsWallet(kp));
  check(good.via === 'signIn' && good.status === 200 && !!good.token, 'a wallet with solana:signIn signs in through it: ' + (good.error || good.via));
  if (good.token) { c.setToken(good.token); check((await c.api('/api/me')).address === address, 'and the token works'); c.setToken(null); }

  // the signed text can't be used twice
  const kpR = Keypair.generate(), wR = siwsWallet(kpR), aR = await wR.connect();
  const nR = await c.api('/api/auth/nonce', { address: aR });
  const r = await wR.signIn(nR.signIn), proof = { address: aR, signedMessage: W.b58encode(r.signedMessage), signature: W.b58encode(r.signature) };
  check((await c.api('/api/auth/verify', proof)).status === 200, 'signed once, it signs in');
  check((await c.api('/api/auth/verify', proof)).status === 400, 'sent again, it doesn’t');

  // a look-alike site relays our fields; the wallet writes its own domain in: refused, and the code isn't used up
  const kpP = Keypair.generate();
  const phish = await pageSignIn(siwsWallet(kpP, { origin: 'sol-dunk.example' }));
  check(phish.status === 401 && /wasn’t for this site/.test(phish.error || ''), 'signed for a look-alike site’s domain: refused (' + phish.status + ')');
  const after = await pageSignIn(siwsWallet(kpP));
  check(after.status === 200 && !!after.token, 'and the player can still sign in here afterwards');

  const refused = async (label, edit) => {
    const k = Keypair.generate(), res = await pageSignIn(siwsWallet(k, { edit }));
    check(res.status === 401, label + ': refused (' + res.status + ' ' + (res.error || '') + ')');
  };
  await refused('another one-time code', (i) => ({ ...i, nonce: 'abcdefabcdefabcdefabcdef' }));
  await refused('no one-time code', (i) => ({ ...i, nonce: undefined }));
  await refused('another URI', (i) => ({ ...i, uri: 'https://sol-dunk.example' }));
  await refused('another chain', (i) => ({ ...i, chainId: 'mainnet' }));
  await refused('expired', (i) => ({ ...i, expirationTime: new Date(Date.now() - 1000).toISOString() }));
  await refused('naming another wallet', (i) => ({ ...i, address: Keypair.generate().publicKey.toBase58() }));
  // signed by a key that isn't the wallet's
  {
    const k = Keypair.generate(), w = siwsWallet(k), a = await w.connect(), nn = await c.api('/api/auth/nonce', { address: a });
    const text = new TextEncoder().encode(siwsText(nn.signIn, a));
    check((await c.api('/api/auth/verify', { address: a, signedMessage: bs58.encode(text), signature: bs58.encode(nacl.sign.detached(text, Keypair.generate().secretKey)) })).status === 401, 'signed by another key: refused');
    check((await c.api('/api/auth/verify', { address: a, signedMessage: 5, signature: 'x' })).status === 400, 'not text: refused');
    check((await c.api('/api/auth/verify', { address: a, signedMessage: 'x'.repeat(2001), signature: 'x' })).status === 400, 'too long: refused');
  }
  // a wallet without solana:signIn still signs the plain message; the adapters say which can
  const plainW = W.fromStandard({ version: '1.0.0', name: 'Plain', icon: '', chains: ['solana:localnet'], accounts: [],
    features: { 'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [{ address: kpP.publicKey.toBase58(), chains: ['solana:localnet'] }] }) },
      'solana:signMessage': { version: '1.0.0', signMessage: async ({ message }) => [{ signedMessage: message, signature: nacl.sign.detached(message, kpP.secretKey) }] } } });
  const plain = await pageSignIn(plainW);
  check(!plainW.canSignIn && plain.via === 'message' && plain.status === 200, 'a wallet without it signs the plain message as before');
  // Phantom's injected object: its own signIn returns a PublicKey-like address
  const inj = W.fromInjected('phantom', 'Phantom', { publicKey: { toString: () => address }, connect: async () => ({ publicKey: { toString: () => address } }), signMessage: async () => ({}),
    signIn: async (input) => { const t = new TextEncoder().encode(siwsText(input, address)); return { address: { toString: () => address }, signedMessage: t, signature: nacl.sign.detached(t, kp.secretKey) }; } });
  const ij = await pageSignIn(inj);
  check(inj.canSignIn && ij.via === 'signIn' && ij.status === 200, 'Phantom’s injected signIn signs in too: ' + (ij.error || ''));
  // and a wallet that's cancelled in surfaces as a cancel, not a fallback (the page doesn't ask twice)
  let cancelled = null;
  try { await siwsWallet(Keypair.generate(), { reject: true }).signIn({}); } catch (e) { cancelled = W.friendly(e); }
  check(cancelled === 'You cancelled in your wallet.', 'cancelling in the wallet reads as a cancel');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`siws: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('siws: all checks passed');
