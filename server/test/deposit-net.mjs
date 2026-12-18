// Security round 183: deposit confirmations ask the Solana node about a signature. Each wallet is limited, but wallets
// are free, so one network with many wallets sending made-up signatures spent the house's RPC quota (60 new wallets on
// one address: 2,412 lookups in 2 minutes, more with every wallet added), the quota real deposits and withdrawals need.
// Now one network gets DEPOSIT_NET_LOOKUPS lookups a minute; past that the answer is the usual "seen, it'll be credited"
// with no lookup, and another network's real deposit is still looked up and credited at once. Round 184: deposit
// prepares share one blockhash reading instead of asking the node each time. Round 274: deposit claims share the budget.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Message, Transaction, Connection } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
const SOL = 1e9;
try {
  const rpc = await startSvmRpc(), conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), cold = Keypair.generate();
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: 'deposit-net-admin-' + 'x'.repeat(32), DEPOSIT_COMMITMENT: 'finalized', DEPOSIT_WAIT_MS: '1000', WATCH_DEPOSITS: '0',
    IP_HEADER: 'cf-connecting-ip', DEPOSIT_NET_LOOKUPS: '10'
  });
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const bad = { 'cf-connecting-ip': '198.51.100.7' }, good = { 'cf-connecting-ip': '203.0.113.5' };
  const ws = [];
  for (let i = 0; i < 12; i++) { const c = apiClient(srv.url); await c.signIn(); ws.push(c); }
  const n0 = rpc.calls.getTransaction || 0;
  const rs = await Promise.all(ws.map(async (c) => {
    const out = [];
    for (let k = 0; k < 5; k++) out.push(await c.api('/api/deposit/confirm', { signature: bs58.encode(nacl.randomBytes(64)) }, bad));
    return out;
  }));
  const n = (rpc.calls.getTransaction || 0) - n0, all = rs.flat();
  check(all.every((r) => r.status === 'pending'), '60 made-up confirmations from 12 wallets on one network are each told it will be credited: ' + JSON.stringify([...new Set(all.map((r) => r.status))]));
  check(n <= 30, `and the Solana node is asked about at most that network's budget, not every one: ${n} lookups (60 or more before)`);
  // round 184: preparing a deposit asked the node for a fresh blockhash every time; now one shared reading serves all
  // asking within 5 s, so free wallets can't spend the quota that way either
  const b0 = rpc.calls.getLatestBlockhash || 0;
  const preps = await Promise.all(ws.slice(0, 8).flatMap((c) => [1, 2, 3, 4, 5].map(() => c.api('/api/deposit/prepare', { lamports: 0.1 * SOL }, bad))));
  const nb = (rpc.calls.getLatestBlockhash || 0) - b0;
  check(preps.every((r) => r.message), '40 deposit prepares from 8 wallets are each answered: ' + JSON.stringify([...new Set(preps.map((r) => r.status + ' ' + (r.error || '')))]));
  check(nb <= 3, `and share the node's blockhash: ${nb} lookups (40 before)`);
  // round 274: naming a deposit sent from another wallet (deposit/claim) looks the signature up too, and wasn't held to
  // the network's budget: the same 60 made-up signatures made 180 lookups there
  const third = { 'cf-connecting-ip': '192.0.2.9' }, cs = [];
  for (let i = 0; i < 12; i++) { const c = apiClient(srv.url); await c.signIn(); cs.push(c); }
  const c0 = rpc.calls.getTransaction || 0;
  const cr = (await Promise.all(cs.map(async (c) => { const out = []; for (let k = 0; k < 5; k++) out.push(await c.api('/api/deposit/claim', { signature: bs58.encode(nacl.randomBytes(64)) }, third)); return out; }))).flat();
  const nc = (rpc.calls.getTransaction || 0) - c0;
  check(cr.every((r) => r.status === 'pending'), '60 made-up deposit claims from 12 wallets on one network are each asked to try again: ' + JSON.stringify([...new Set(cr.map((r) => r.status + ' ' + (r.error || '')))]));
  check(nc <= 30, `and the node is asked within that network's budget: ${nc} lookups (120 or more before)`);
  // a real deposit from another network is looked up and credited at once
  const kp = nacl.sign.keyPair(), wallet = Keypair.fromSecretKey(kp.secretKey), p = apiClient(srv.url);
  await rpc.ctl({ airdrop: { address: wallet.publicKey.toBase58(), lamports: 2 * SOL } });
  await p.signIn(kp);
  const prep = await p.api('/api/deposit/prepare', { lamports: 0.5 * SOL }, good);
  const tx = Transaction.populate(Message.from(bs58.decode(prep.message))); tx.sign(wallet);
  const signature = await conn.sendRawTransaction(tx.serialize());
  let cd;
  for (let k = 0; k < 10; k++) { cd = await p.api('/api/deposit/confirm', { signature }, good); if (cd.status === 'credited') break; await new Promise((r) => setTimeout(r, 500)); }
  check(cd.status === 'credited' && cd.credited === 0.5 * SOL, 'a real deposit from another network is credited at once: ' + JSON.stringify([cd.status, cd.error, cd.credited]));
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'deposit lookups per network: FAILED' : 'deposit lookups per network: all checks passed');
process.exit(failed() ? 1 : 0);
