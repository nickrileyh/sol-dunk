// The price a house transfer pays per compute unit (its priority fee). With PRIORITY_FEE_MAX_MICROLAMPORTS it follows
// what recent blocks paid, doubles for each send that expired before it landed, and stays between the floor and the max,
// so a busy network can't strand a withdrawal; without it the fixed price is used, as before. On LiteSVM, the real
// Solana runtime behind test/lib/svm-rpc.mjs.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, PublicKey, ComputeBudgetProgram } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { feeFor } from '../lib/chain.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  // ---- the rule
  const C = { priorityFee: 1_000, priorityFeeMax: 64_000 };
  check(feeFor([], 0, C) === 1_000, 'no recent fees: the floor');
  check(feeFor([0, 0, 0, 0], 0, C) === 1_000, 'a quiet network: the floor');
  check(feeFor([100, 5_000, 8_000, 9_000, 50_000], 0, C) === 9_000, 'the 75th percentile of recent fees: ' + feeFor([100, 5_000, 8_000, 9_000, 50_000], 0, C));
  check(feeFor([9_000], 1, C) === 18_000 && feeFor([9_000], 2, C) === 36_000, 'doubled for each send that expired');
  check(feeFor([9_000], 5, C) === 64_000 && feeFor([10_000_000], 0, C) === 64_000, 'never above the max');
  check(feeFor([9_000], 3, { priorityFee: 20_000, priorityFeeMax: 0 }) === 20_000, 'without a max: the fixed price, no doubling');
  check(feeFor(['x', NaN, -5, 4_000], 0, C) === 4_000, 'odd answers are ignored');
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/can't be below/.test(cfg({ PRIORITY_FEE_MICROLAMPORTS: '5000', PRIORITY_FEE_MAX_MICROLAMPORTS: '1000' }).errors.join(' ')), 'a max below the floor is refused');
  check(/can't be above 100000000/.test(cfg({ PRIORITY_FEE_MAX_MICROLAMPORTS: '200000000' }).errors.join(' ')), 'a max over 0.0001 SOL a transfer is refused');
  check(cfg({ PRIORITY_FEE_MAX_MICROLAMPORTS: '64000' }).errors.length === 0, 'a sensible max is accepted');

  // ---- on the chain: a withdrawal pays what the network pays, and more on a resend
  const rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), cold = Keypair.generate();
  const ADM = 'fees-test-admin-' + 'k'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADM, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(4 * SOL),
    WITHDRAW_WAIT_MS: '2000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', DEV_ENDPOINTS: '1',
    PRIORITY_FEE_MICROLAMPORTS: '1000', PRIORITY_FEE_MAX_MICROLAMPORTS: '64000'
  });
  const A = admin(srv.url, ADM);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  await rpc.ctl({ fees: [0, 2_000, 7_000, 7_000, 12_000] });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  const me = Keypair.fromSecretKey(kp.secretKey).publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: me, lamports: 1 * SOL } });
  const fund = await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  check(!fund.error, 'the player has a balance to withdraw: ' + (fund.error || 'ok'));

  // the compute-unit price written into a landed transaction
  const priceOf = async (sig) => {
    const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    const keys = t.transaction.message.staticAccountKeys || t.transaction.message.accountKeys;
    for (const ix of t.transaction.message.compiledInstructions) {
      if (!keys[ix.programIdIndex].equals(ComputeBudgetProgram.programId)) continue;
      const d = Buffer.from(ix.data);
      if (d[0] === 3) return Number(d.readBigUInt64LE(1));
    }
    return 0;
  };
  const wStatus = async (id) => (await c.api('/api/me')).withdrawals.find((x) => x.id === id) || {};
  const waitSent = async (id) => { for (let i = 0; i < 60; i++) { await A('/reconcile', {}); const x = await wStatus(id); if (x.status === 'sent') return x; await sleep(150); } return null; };

  const w1 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  const s1 = await waitSent(w1.id);
  check(!!s1, 'the withdrawal lands: ' + JSON.stringify(w1).slice(0, 120));
  check(s1 && await priceOf(s1.signature) === 7_000, 'it pays the 75th percentile of what recent blocks paid: ' + (s1 && await priceOf(s1.signature)));

  // the network drops the first send: after it expires it goes out again at twice the price, and is paid once
  const before = rpc.balance(me);
  await rpc.ctl({ drop: 1 });
  const w2 = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  await A('/reconcile', {});
  await rpc.ctl({ advance: 400 });
  const s2 = await waitSent(w2.id);
  check(!!s2 && s2.signature !== w2.signature, 'a dropped withdrawal is sent again after it expires');
  check(s2 && await priceOf(s2.signature) === 14_000, 'at twice the price: ' + (s2 && await priceOf(s2.signature)));
  check(rpc.balance(me) === before + 0.2 * SOL, 'and paid exactly once');

  // the RPC can't say: the floor, and nothing stops
  await rpc.ctl({ fees: [] });
  await sleep(10_500); // past the 10 s the last answer is kept
  const w3 = await c.api('/api/withdraw', { lamports: 0.05 * SOL });
  const s3 = await waitSent(w3.id);
  check(s3 && await priceOf(s3.signature) === 1_000, 'with no recent fees it pays the floor: ' + (s3 && await priceOf(s3.signature)));
  srv.kill(); rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`fees: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('fees: all checks passed');
