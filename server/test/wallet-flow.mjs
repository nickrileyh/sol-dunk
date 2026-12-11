// Every wallet flow the page uses, through the page's own wallet code (src/wallet.cjs), against the real server on a
// real Solana runtime (LiteSVM behind JSON-RPC, test/lib/svm-rpc.mjs). The wallets are stand-ins that behave like
// Phantom, Solflare and Backpack: a Wallet Standard wallet (registered before and after the page loads) and the older
// injected Phantom object, each holding a throwaway ed25519 key made here. No devnet, no mainnet, no real keys.
//
// Flows: finding wallets, sign-in, a deposit through each kind of wallet, a deposit whose confirm never reaches the
// server (the watcher credits it), cancelling in the wallet, a wallet that signs with the wrong key, a wallet that
// switches account, a withdrawal that lands in the wallet, and the deposit and withdrawal history the page shows.
import { createRequire } from 'node:module';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection } from '@solana/web3.js';
import { bootServer, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const require = createRequire(import.meta.url);
const W = require('../../src/wallet.cjs');
const SOL = 1e9;
const NETWORK = 'localnet', CHAIN = W.chainId(NETWORK);

(async () => {
  const rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate();
  const ADMIN = 'test-admin-token-' + 'w'.repeat(32);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK, RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADMIN,
    DEPOSIT_COMMITMENT: 'confirmed', DEPOSIT_WAIT_MS: '5000', WITHDRAW_WAIT_MS: '3000', WATCH_DEPOSITS: '0', RISK_FRACTION: '1'
  });
  const A = adminClient(srv.url, ADMIN);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 5 * SOL } });

  // ---- stand-in wallets, each with its own throwaway key
  async function funded(lamports = 3 * SOL) {
    const kp = Keypair.generate();
    await rpc.ctl({ airdrop: { address: kp.publicKey.toBase58(), lamports } });
    return kp;
  }
  // sign the message inside an unsigned wire transaction and broadcast it, as a wallet does
  async function signAndBroadcast(wire, kp) {
    const n = wire[0], msg = wire.slice(1 + 64 * n);
    const out = Uint8Array.from(wire);
    out.set(nacl.sign.detached(msg, kp.secretKey), 1);
    return conn.sendRawTransaction(out);
  }
  // a Wallet Standard wallet ("Solflare-like" or "Backpack-like")
  function standardWallet(name, kp, opts = {}) {
    let key = kp;
    const acct = () => ({ address: key.publicKey.toBase58(), publicKey: key.publicKey.toBytes(), chains: [CHAIN], features: [] });
    const listeners = new Set();
    const w = {
      version: '1.0.0', name, icon: 'data:image/svg+xml;base64,PHN2Zy8+', chains: ['solana:mainnet', 'solana:devnet', CHAIN],
      get accounts() { return [acct()]; },
      seen: { chains: [] },
      features: {
        'standard:connect': { version: '1.0.0', connect: async () => ({ accounts: [acct()] }) },
        'standard:events': { version: '1.0.0', on: (ev, f) => { listeners.add(f); return () => listeners.delete(f); } },
        'solana:signMessage': { version: '1.0.0', signMessage: async ({ account, message }) => {
          if (opts.reject) { const e = new Error('User rejected the request.'); e.code = 4001; throw e; }
          const signer = opts.wrongKey ? Keypair.generate() : key;
          if (account.address !== key.publicKey.toBase58()) throw new Error('unknown account');
          return [{ signedMessage: message, signature: nacl.sign.detached(message, signer.secretKey) }];
        } },
        'solana:signAndSendTransaction': { version: '1.0.0', supportedTransactionVersions: ['legacy', 0], signAndSendTransaction: async ({ transaction, chain }) => {
          w.seen.chains.push(chain);
          if (opts.reject) { const e = new Error('User rejected the request.'); e.code = 4001; throw e; }
          const sig = await signAndBroadcast(transaction, key);
          return [{ signature: bs58.decode(sig) }];
        } }
      },
      switchTo(kp2) { key = kp2; listeners.forEach((f) => f({ accounts: [acct()] })); },
      disconnectAll() { listeners.forEach((f) => f({ accounts: [] })); }
    };
    return w;
  }
  // the older injected Phantom object (window.phantom.solana)
  function injectedPhantom(kp) {
    const pk = { toString: () => kp.publicKey.toBase58() }, handlers = {};
    return {
      isPhantom: true, publicKey: pk,
      connect: async () => ({ publicKey: pk }),
      signMessage: async (bytes) => ({ signature: nacl.sign.detached(bytes, kp.secretKey) }),
      request: async ({ method, params }) => {
        if (method !== 'signAndSendTransaction') throw new Error('unsupported');
        const wire = W.wireTx(bs58.decode(params.message));
        return { signature: await signAndBroadcast(wire, kp), publicKey: pk.toString() };
      },
      on: (ev, f) => { handlers[ev] = f; }, off: (ev) => { delete handlers[ev]; },
      fire: (ev, x) => handlers[ev] && handlers[ev](x)
    };
  }

  // ---- the page's own steps (src/game.js ServerBank) against the real server
  function page() {
    let token = null;
    const api = async (p, body) => {
      const res = await fetch(srv.url + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) { const e = new Error(j.error || 'Server error ' + res.status); e.status = res.status; throw e; }
      return j;
    };
    return {
      api, w: null, address: null, get token() { return token; },
      async connect(w) {
        try {
          const address = await w.connect();
          const { message } = await api('/api/auth/nonce', { address });
          const sig = await w.signMessage(new TextEncoder().encode(message));
          const j = await api('/api/auth/verify', { address, signature: W.b58encode(sig) });
          this.w = w; this.address = address; token = j.token;
        } catch (e) { throw new Error(W.friendly(e)); }
      },
      async send(sol) { // prepare + sign and send, without confirming
        const { message } = await api('/api/deposit/prepare', { lamports: Math.round(sol * SOL) });
        try { return await this.w.signAndSend(W.b58decode(message), CHAIN); } catch (e) { throw new Error(W.friendly(e)); }
      },
      async deposit(sol) { const signature = await this.send(sol); return { ...(await api('/api/deposit/confirm', { signature })), signature }; },
      withdraw: (sol) => api('/api/withdraw', { lamports: Math.round(sol * SOL) }),
      me: () => api('/api/me')
    };
  }

  // ---- finding wallets: one registers before the page loads, one after, plus the injected Phantom object
  const win = new EventTarget();
  const kSol = await funded(), kBack = await funded(), kPh = await funded();
  const solflare = standardWallet('Solflare', kSol), backpack = standardWallet('Backpack', kBack);
  // a wallet that loaded first waits for the page's "app-ready" event
  win.addEventListener('wallet-standard:app-ready', (ev) => ev.detail.register(solflare));
  const phantom = injectedPhantom(kPh);
  win.phantom = { solana: phantom };
  const reg = W.createRegistry(win);
  // a wallet that loads after the page announces itself
  win.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: ({ register }) => register(backpack) }));
  // a Phantom that also registers itself shows once, as its standard wallet
  const phStd = standardWallet('Phantom', kPh);
  win.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: ({ register }) => register(phStd) }));
  let list = reg.list();
  check(list.map((w) => w.name).sort().join() === 'Backpack,Phantom,Solflare', 'finds three wallets, each once: ' + list.map((w) => w.id).join(', '));
  check(list.find((w) => w.name === 'Phantom').standard, 'a wallet that registers is used through the Wallet Standard, not its injected object');

  // ---- sign-in and deposit through a Wallet Standard wallet
  const p1 = page();
  await p1.connect(list.find((w) => w.name === 'Solflare'));
  check(p1.token && p1.address === kSol.publicKey.toBase58(), 'signs in with a Wallet Standard wallet');
  const chainBefore = rpc.balance(p1.address);
  const d1 = await p1.deposit(0.5);
  check(d1.status === 'credited' && d1.credited === 0.5 * SOL && d1.balance === 0.5 * SOL, 'deposit through a Wallet Standard wallet is credited: ' + JSON.stringify([d1.status, d1.credited, d1.error]));
  check(solflare.seen.chains[0] === CHAIN, 'the wallet is told which network: ' + solflare.seen.chains[0]);
  check(chainBefore - rpc.balance(p1.address) >= 0.5 * SOL, 'the SOL left the player\'s wallet on chain');

  // ---- the older injected Phantom object
  const reg2 = W.createRegistry(Object.assign(new EventTarget(), { phantom: { solana: phantom } }));
  const inj = reg2.list();
  check(inj.length === 1 && inj[0].id === 'inj:phantom', 'finds the injected Phantom object when nothing registers');
  const p2 = page();
  await p2.connect(inj[0]);
  const d2 = await p2.deposit(0.2);
  check(d2.status === 'credited' && d2.balance === 0.2 * SOL, 'deposit through the injected Phantom API is credited: ' + JSON.stringify([d2.status, d2.error]));

  // ---- the deposit is sent but the page never confirms it (tab closed, network drop): the watcher credits it
  const s3 = await p1.send(0.1);
  check(typeof s3 === 'string' && s3.length > 60, 'the wallet returns the transaction signature');
  await A('/watch-deposits', {});
  const me1 = await p1.me();
  check(me1.balance === 0.6 * SOL, 'a deposit the page never confirmed is credited by the watcher: ' + me1.balance);
  const late = await p1.api('/api/deposit/confirm', { signature: s3 });
  check(late.credited === 0 && late.balance === 0.6 * SOL, 'confirming it afterwards doesn\'t credit it twice');
  check(me1.deposits.length === 2 && me1.deposits.some((d) => d.signature === s3 && d.lamports === 0.1 * SOL), 'the page gets its recent deposits with their signatures');

  // ---- cancelling in the wallet
  const kRej = await funded(), rejecting = W.fromStandard(standardWallet('Glow', kRej, { reject: true }));
  const p3 = page();
  let err = null;
  try { await p3.connect(rejecting); } catch (e) { err = e.message; }
  check(err === 'You cancelled in your wallet.' && !p3.token, 'cancelling the sign-in says so in plain words: ' + err);
  const cancelDep = W.fromStandard(standardWallet('Glow2', kRej));
  await p3.connect(cancelDep);
  const chainR = rpc.balance(p3.address);
  cancelDep.signAndSend = () => { const e = new Error('Transaction cancelled'); e.code = 4001; throw e; };
  err = null;
  try { await p3.deposit(0.1); } catch (e) { err = e.message; }
  check(err === 'You cancelled in your wallet.' && rpc.balance(p3.address) === chainR && (await p3.me()).balance === 0, 'cancelling a deposit sends nothing and credits nothing');

  // ---- a wallet that signs with another key can't sign in
  const p4 = page();
  err = null;
  try { await p4.connect(W.fromStandard(standardWallet('Odd', await funded(), { wrongKey: true }))); } catch (e) { err = e.message; }
  check(/Signature check failed/.test(err || '') && !p4.token, 'a signature from another key is refused: ' + err);

  // ---- a wallet that switches account or disconnects tells the page
  const seen = [];
  const sw = list.find((w) => w.name === 'Backpack');
  await sw.connect();
  const stop = sw.watch((a) => seen.push(a));
  const kNew = Keypair.generate();
  backpack.switchTo(kNew);
  backpack.disconnectAll();
  stop();
  backpack.switchTo(kBack);
  check(seen.length === 2 && seen[0] === kNew.publicKey.toBase58() && seen[1] === null, 'account switches and disconnects reach the page, and stop when it stops listening: ' + JSON.stringify(seen));
  const seenInj = [];
  const stopInj = inj[0].watch((a) => seenInj.push(a));
  phantom.fire('accountChanged', { toString: () => kNew.publicKey.toBase58() });
  phantom.fire('disconnect');
  stopInj();
  check(seenInj[0] === kNew.publicKey.toBase58() && seenInj[1] === null, 'the injected Phantom\'s account change and disconnect reach the page too');

  // ---- withdrawal lands in the signed-in wallet, and shows in the history
  const w0 = rpc.balance(p1.address);
  const wd = await p1.withdraw(0.25);
  check(wd.status === 'sent' && wd.signature && wd.balance === 0.35 * SOL, 'withdrawal sent: ' + JSON.stringify([wd.status, wd.error]));
  check(rpc.balance(p1.address) === w0 + 0.25 * SOL, 'the wallet got exactly 0.25 SOL on chain');
  const me2 = await p1.me();
  check(me2.withdrawals[0] && me2.withdrawals[0].status === 'sent' && me2.withdrawals[0].signature === wd.signature && me2.withdrawals[0].lamports === 0.25 * SOL, 'the page gets the withdrawal\'s status and signature');
  check(/^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]+\?cluster=custom$/.test(W.explorerTx(wd.signature, NETWORK)), 'explorer link for the history');

  // ---- the books balance
  const lc = await A('/ledger-check');
  check(lc.ok, 'every balance equals the sum of its ledger');

  rpc.close();
  await stopAll();
  console.log(failed() ? `${failed()} check(s) failed` : 'wallet flow: all checks passed');
  process.exitCode = failed() ? 1 : 0;
})().catch(async (e) => { console.error(e); await stopAll(); process.exitCode = 1; });
