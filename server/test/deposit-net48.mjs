// Security round 206: the deposit lookup budget (round 183) counted each IPv6 /64 as its own network, and a tunnel
// broker gives anyone a /48 of 65,536 of them free. 12 wallets on 12 /64s of one /48 sending made-up signatures each got
// a whole network's budget, so the Solana node was asked about every one (60 here; without end with more /64s), spending
// the RPC quota real deposits and withdrawals need. Now all of one /48 also shares DEPOSIT_NET48_LOOKUPS a minute.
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
    ADMIN_TOKEN: 'deposit-net48-admin-' + 'x'.repeat(32), DEPOSIT_COMMITMENT: 'finalized', DEPOSIT_WAIT_MS: '1000', WATCH_DEPOSITS: '0',
    IP_HEADER: 'cf-connecting-ip', DEPOSIT_NET_LOOKUPS: '10', DEPOSIT_NET48_LOOKUPS: '20'
  });
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const ws = [];
  for (let i = 0; i < 12; i++) { const c = apiClient(srv.url); await c.signIn(); ws.push(c); }
  const n0 = rpc.calls.getTransaction || 0;
  const rs = await Promise.all(ws.map(async (c, i) => {
    const out = [], h = { 'cf-connecting-ip': `2001:db8:77:${(i + 1).toString(16)}::1` }; // one /48, a /64 each
    for (let k = 0; k < 5; k++) out.push(await c.api('/api/deposit/confirm', { signature: bs58.encode(nacl.randomBytes(64)) }, h));
    return out;
  }));
  const n = (rpc.calls.getTransaction || 0) - n0, all = rs.flat();
  console.log(`  12 wallets on 12 /64s of one /48: ${n} lookups for 60 made-up signatures`);
  check(all.every((r) => r.status === 'pending'), 'each made-up confirmation is told it will be credited: ' + JSON.stringify([...new Set(all.map((r) => r.status))]));
  check(n <= 40, `the Solana node is asked only for the /48's 20 confirmations (each looked at up to twice in the 1 s wait): ${n} lookups (120 before)`);
  // a real deposit from another /48 is looked up and credited at once
  const kp = nacl.sign.keyPair(), wallet = Keypair.fromSecretKey(kp.secretKey), p = apiClient(srv.url), good = { 'cf-connecting-ip': '2001:db8:78:1::5' };
  await rpc.ctl({ airdrop: { address: wallet.publicKey.toBase58(), lamports: 2 * SOL } });
  await p.signIn(kp);
  const prep = await p.api('/api/deposit/prepare', { lamports: 0.5 * SOL }, good);
  const tx = Transaction.populate(Message.from(bs58.decode(prep.message))); tx.sign(wallet);
  const signature = await conn.sendRawTransaction(tx.serialize());
  let cd;
  for (let k = 0; k < 10; k++) { cd = await p.api('/api/deposit/confirm', { signature }, good); if (cd.status === 'credited') break; await new Promise((r) => setTimeout(r, 500)); }
  check(cd.status === 'credited' && cd.credited === 0.5 * SOL, 'a real deposit from another /48 is credited at once: ' + JSON.stringify([cd.status, cd.error, cd.credited]));
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'deposit lookups per /48: FAILED' : 'deposit lookups per /48: all checks passed');
process.exit(failed() ? 1 : 0);
