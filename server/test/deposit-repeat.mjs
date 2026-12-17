// Two deposits of the same amount in a row. Deposit prepares share one blockhash reading for a few seconds (security
// round 184), so a player's second deposit of the same size came out as the very same transaction, with the very same
// signature: the chain takes a signature once, so the second send failed "already processed" and the player couldn't
// make it until the reading ran out (launch prep round 95). Each prepare must give a transaction of its own, and both
// deposits must be credited. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rpc = null;
try {
  rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate();
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: 'repeat-admin-' + 'k'.repeat(40), WATCH_DEPOSITS: '0' });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  await rpc.ctl({ airdrop: { address: bs58.encode(kp.publicKey), lamports: 2 * SOL } });
  const prep = async (lamports) => (await c.api('/api/deposit/prepare', { lamports })).message;
  const sign = (message) => { const bytes = bs58.decode(message); return Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]); };
  const m1 = await prep(0.05 * SOL), m2 = await prep(0.05 * SOL), m3 = await prep(0.05 * SOL), other = await prep(0.07 * SOL);
  check(m1 && m2 && m3 && new Set([m1, m2, m3]).size === 3, 'three prepares of the same amount in a row give three different transactions');
  const t1 = sign(m1), t2 = sign(m2);
  check(Message.from(bs58.decode(m1)).compiledInstructions.length === 1 && Message.from(bs58.decode(other)).compiledInstructions.length === 1, 'the first deposit of an amount is still a plain transfer');
  check(bs58.encode(t1.signature) !== bs58.encode(t2.signature), 'so the player\'s wallet signs two different signatures');
  const sigs = [];
  for (const t of [t1, t2]) {
    let err = null;
    try { sigs.push(await conn.sendRawTransaction(t.serialize())); } catch (e) { err = e; }
    check(!err, 'each is accepted by the network: ' + (err && String(err.message).split('\n')[0]));
  }
  await sleep(200);
  const got = [];
  for (const s of sigs) got.push(await c.api('/api/deposit/confirm', { signature: s }));
  check(got.length === 2 && got.every((g) => g.status === 'credited' && g.credited === 0.05 * SOL), 'both are credited in full: ' + JSON.stringify(got.map((g) => [g.status, g.credited, g.error])));
  check((await c.api('/api/me')).balance === 0.1 * SOL, 'the balance is both deposits');
  srv.kill();
} catch (e) { check(false, 'test crashed: ' + (e && e.stack || e)); }
if (rpc) rpc.close();
await stopAll();
if (failed()) { console.log('deposit repeat: FAILED'); process.exit(1); }
console.log('deposit repeat: all checks passed');
process.exit(0);
