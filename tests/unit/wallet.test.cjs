// The page's wallet code (src/wallet.cjs): finding wallets, the transaction it hands them, phone deep links and
// wallet errors in plain words. The full flows (sign-in, deposits, withdrawals) against the real server on a Solana
// runtime are in server/test/wallet-flow.mjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../../src/wallet.cjs');

test('base58 round-trips, leading zeros included', () => {
  for (const bytes of [[], [0], [0, 0, 1], [255, 254, 3], Array.from({ length: 64 }, (_, i) => (i * 37) & 255)]) {
    const s = W.b58encode(bytes);
    assert.deepEqual(Array.from(W.b58decode(s)), bytes, s);
  }
  assert.equal(W.b58encode(new Uint8Array(32)), '1'.repeat(32));
  assert.equal(W.b58encode([0, 0, 0, 1]), '1112');
  assert.throws(() => W.b58decode('0OIl'));
});

test('the unsigned transaction: one empty signature slot per signer, then the message', () => {
  const msg = Uint8Array.from([1, 0, 1, 3, 9, 9, 9]); // a legacy message needing one signature
  const wire = W.wireTx(msg);
  assert.equal(wire[0], 1);
  assert.equal(wire.length, 1 + 64 + msg.length);
  assert.ok(wire.slice(1, 65).every((b) => b === 0));
  assert.deepEqual(Array.from(wire.slice(65)), Array.from(msg));
  const v0 = Uint8Array.from([0x80, 2, 0, 1, 4]); // a v0 message needing two
  assert.equal(W.wireTx(v0)[0], 2);
  assert.equal(W.wireTx(v0).length, 1 + 128 + v0.length);
  assert.throws(() => W.wireTx(Uint8Array.from([0, 0])));
});

test('networks map to Wallet Standard chains, and explorer links name the cluster', () => {
  assert.equal(W.chainId('mainnet-beta'), 'solana:mainnet');
  assert.equal(W.chainId('devnet'), 'solana:devnet');
  assert.equal(W.chainId('localnet'), 'solana:localnet');
  assert.equal(W.explorerTx('abc', 'mainnet-beta'), 'https://explorer.solana.com/tx/abc');
  assert.equal(W.explorerTx('abc', 'devnet'), 'https://explorer.solana.com/tx/abc?cluster=devnet');
});

test('phones get links that open the page in Phantom or Solflare', () => {
  const [ph, sf] = W.deepLinks('https://play.example.com/?x=1');
  assert.equal(ph.href, 'https://phantom.app/ul/browse/https%3A%2F%2Fplay.example.com%2F%3Fx%3D1?ref=https%3A%2F%2Fplay.example.com');
  assert.equal(sf.href, 'https://solflare.com/ul/v1/browse/https%3A%2F%2Fplay.example.com%2F%3Fx%3D1?ref=https%3A%2F%2Fplay.example.com');
  assert.ok(W.isMobile('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148'));
  assert.ok(W.isMobile('Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile'));
  assert.ok(!W.isMobile('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/140'));
});

test('wallet errors in plain words', () => {
  assert.equal(W.friendly({ code: 4001, message: 'User rejected the request.' }), 'You cancelled in your wallet.');
  assert.equal(W.friendly(new Error('Transaction cancelled')), 'You cancelled in your wallet.');
  assert.match(W.friendly(new Error('insufficient lamports')), /enough SOL/);
  assert.match(W.friendly(new Error('Blockhash not found')), /Try again/);
  assert.equal(W.friendly(new Error('Server says no')), 'Server says no');
});

function stdWallet(name, opts = {}) {
  return {
    name, icon: 'data:image/png;base64,AA', chains: opts.chains || ['solana:mainnet'], accounts: [],
    features: Object.assign({
      'standard:connect': { connect: async () => ({ accounts: [{ address: 'Addr' + name, chains: ['solana:mainnet'] }] }) },
      'solana:signMessage': { signMessage: async () => [{ signature: Uint8Array.from([1, 2, 3]) }] },
      'solana:signAndSendTransaction': { signAndSendTransaction: async (input) => { opts.got = input; return [{ signature: Uint8Array.from([0, 1]) }]; } }
    }, opts.features || {})
  };
}

test('finds Wallet Standard wallets registered before and after the page, skips ones it can\'t use, dedupes injected ones', async () => {
  const win = new EventTarget();
  const early = stdWallet('Solflare'), late = stdWallet('Backpack');
  const eth = stdWallet('EthOnly', { chains: ['eip155:1'] });
  win.addEventListener('wallet-standard:app-ready', (ev) => ev.detail.register(early, eth));
  win.solflare = { isSolflare: true, connect: async () => ({}), signMessage: async () => ({}) };
  const reg = W.createRegistry(win);
  let changed = 0;
  reg.onChange(() => changed++);
  win.dispatchEvent(new CustomEvent('wallet-standard:register-wallet', { detail: ({ register }) => register(late) }));
  assert.equal(changed, 1);
  const names = reg.list().map((w) => w.id);
  assert.deepEqual(names, ['std:Solflare', 'std:Backpack']);
  // the transaction goes to the wallet whole, with the chain named
  const a = reg.list()[1];
  assert.equal(await a.connect(), 'AddrBackpack');
  assert.deepEqual(Array.from(await a.signMessage(new Uint8Array([9]))), [1, 2, 3]);
  const late2 = stdWallet('X'), w2 = W.fromStandard(late2);
  await w2.connect();
  const sig = await w2.signAndSend(Uint8Array.from([1, 0, 1, 1, 5]), 'solana:devnet');
  assert.equal(sig, W.b58encode([0, 1]));
});

test('a wallet that can only sign transactions (a Ledger) is listed, says it can\'t sign a message, and signs a transaction without sending it', async () => {
  const opts = { features: { 'solana:signMessage': undefined, 'solana:signTransaction': { signTransaction: async (input) => { opts.gotTx = input; return [{ signedTransaction: Uint8Array.from([1, 9, 9]) }]; } } } };
  const win = new EventTarget();
  win.addEventListener('wallet-standard:app-ready', (ev) => ev.detail.register(stdWallet('LedgerOnly', opts), stdWallet('Neither', { features: { 'solana:signMessage': undefined } })));
  const reg = W.createRegistry(win);
  assert.deepEqual(reg.list().map((w) => w.id), ['std:LedgerOnly']);
  const w = reg.list()[0];
  assert.equal(w.canSignTx, true);
  await w.connect();
  await assert.rejects(w.signMessage(new Uint8Array([1])), (e) => e.noSignMessage === true);
  assert.deepEqual(Array.from(await w.signTx(Uint8Array.from([1, 0, 1, 1, 5]), 'solana:devnet')), [1, 9, 9]);
  assert.equal(opts.gotTx.chain, 'solana:devnet');
  assert.equal(opts.gotTx.transaction[0], 1); // one empty signature slot in front of the message
});

test('a wallet without a send feature can sign in but says plainly that it can\'t deposit', async () => {
  const w = W.fromStandard(stdWallet('NoSend', { features: { 'solana:signAndSendTransaction': undefined } }));
  assert.equal(w.canSend, false);
  await w.connect();
  await assert.rejects(w.signAndSend(Uint8Array.from([1, 0, 1, 1]), 'solana:devnet'), /can’t send transactions/);
});

test('the older injected Phantom object signs in and sends by its request API', async () => {
  let req = null;
  const p = { isPhantom: true, publicKey: { toString: () => 'PhantomAddr' }, connect: async () => ({}), signMessage: async () => ({ signature: Uint8Array.from([7]) }),
    request: async (r) => { req = r; return { signature: 'SigB58' }; } };
  const reg = W.createRegistry(Object.assign(new EventTarget(), { phantom: { solana: p } }));
  const [w] = reg.list();
  assert.equal(w.id, 'inj:phantom');
  assert.equal(await w.connect(), 'PhantomAddr');
  assert.deepEqual(Array.from(await w.signMessage(new Uint8Array([1]))), [7]);
  assert.equal(await w.signAndSend(Uint8Array.from([3, 4]), 'solana:devnet'), 'SigB58');
  assert.deepEqual(req, { method: 'signAndSendTransaction', params: { message: W.b58encode([3, 4]) } });
});
