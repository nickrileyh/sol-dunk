// An evacuation goes out at once, even while the start check is still running. Nothing is signed after a restart
// until the start check has read the hot wallet's transactions the database has no record of (so a restored backup
// can't pay a withdrawal twice), and evacuate went through the same gate: the operator's "move everything to the cold
// wallet now" sat queued until the check finished. The check can take a while, or keep failing, at exactly the moment
// an evacuation matters: a key in someone else's hands means transactions the database doesn't know, and a node that
// lists one it can't serve yet holds the check back. An evacuation only goes to COLD_ADDRESS, the operator's own
// wallet, so it can't pay anyone twice; it goes without waiting (launch prep round 106).
// On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, SystemProgram, Transaction, PublicKey } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const ADM = 'evac-early-test-admin-' + 'e'.repeat(40);
let rpc = null;
try {
  rpc = await startSvmRpc();
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  const vault = Keypair.generate(), V = vault.publicKey.toBase58();
  const env = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM, COLD_ADDRESS: V,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', DEV_ENDPOINTS: '1'
  };
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  await rpc.ctl({ airdrop: { address: V, lamports: 1 * SOL } });

  // ---- the live server pays a withdrawal, so the database has history the next start has to check
  let srv = await bootServer(env);
  const { dbUrl, dataDir } = srv;
  let A = admin(srv.url, ADM);
  const kp = nacl.sign.keyPair();
  const c = apiClient(srv.url); await c.signIn(kp);
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const w = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  let sent = false;
  for (let i = 0; i < 80 && !sent; i++) { await A('/reconcile', {}); sent = ((await c.api('/api/me')).withdrawals.find((x) => x.id === w.id) || {}).status === 'sent'; if (!sent) await sleep(150); }
  check(sent, 'a withdrawal lands before the restart');
  srv.kill(); await sleep(500);

  // ---- someone else holds the hot wallet key: a transfer the database has never heard of, which the node lists but
  // can't serve yet, so the start check after the restart can't finish
  const thief = Keypair.generate().publicKey;
  const { blockhash } = rpc.blockhash();
  const tx = new Transaction({ feePayer: house.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: house.publicKey, toPubkey: thief, lamports: 0.5 * SOL }));
  tx.sign(house);
  const sig = rpc.sendRaw(tx.serialize());
  await rpc.ctl({ hide: [sig] });
  check(rpc.balance(thief.toBase58()) === 0.5 * SOL, 'the unknown transfer landed on chain');

  srv = await bootServer(env, { dbUrl, dataDir });
  A = admin(srv.url, ADM);
  await sleep(1500);
  const ov = await A('/overview');
  check(!ov.behind, 'the start check hasn\'t finished (the node can\'t serve the unknown transfer yet): ' + JSON.stringify(ov.behind));

  // ---- the operator evacuates: it goes now, not when the check is done
  const hot0 = rpc.balance(H), cold0 = rpc.balance(V);
  const ev = await A('/evacuate', { why: 'test: key exposed, start check still running' });
  check(/^(sent|sending)$/.test(ev.status), 'the evacuation goes out while the start check is still running: ' + JSON.stringify(ev).slice(0, 200));
  const moved = await until(async () => rpc.balance(V) > cold0 + 8 * SOL);
  check(moved && rpc.balance(H) < hot0 - 8 * SOL, 'the hot wallet\'s SOL reaches the cold wallet: hot ' + (rpc.balance(H) / SOL).toFixed(4) + ', cold ' + ((rpc.balance(V) - cold0) / SOL).toFixed(4) + ' more');

  // ---- nothing else is signed before the check: withdrawals and deposits are paused by the evacuation, and once the
  // node serves the transfer the check finishes and reports it
  const ov2 = await A('/overview');
  check(ov2.pause.withdrawals === true && ov2.pause.deposits === true, 'withdrawals and deposits are paused: ' + JSON.stringify(ov2.pause));
  await rpc.ctl({ hide: [] });
  check(await until(async () => !!(await A('/overview')).behind, 30000), 'once the node serves the transfer, the start check finishes and reports what the database didn\'t know');
  const bh = (await A('/behind')).behind;
  check(bh && bh.unmatched.some((u) => u.signature === sig && u.to === thief.toBase58()), 'the unknown transfer is listed: ' + JSON.stringify(bh && bh.unmatched).slice(0, 300));
  check(!bh.matched.length, 'the evacuation itself isn\'t taken for something the database didn\'t know: ' + JSON.stringify(bh.matched).slice(0, 200));
  srv.kill();
} catch (e) {
  console.error(e);
  check(false, 'test crashed: ' + e.message);
} finally {
  if (rpc) await rpc.close();
  await stopAll();
}
if (failed()) { console.log(`\nevac-early: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\nevac-early: all checks passed');
