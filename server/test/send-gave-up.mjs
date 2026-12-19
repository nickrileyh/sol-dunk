// A withdrawal that keeps failing to go out waits for a person (launch prep round 87). It used to be signed again
// forever: every send that failed on chain cost the hot wallet a fee, and the player saw "sending" with no end, the
// operator hearing only an alert every half hour. Now after SEND_TRIES_REVIEW tries since a person last looked it is
// held for review with an alert; approving it gives it that many tries again, rejecting it returns it to the balance.
// On LiteSVM (test/lib/svm-rpc.mjs), with the network dropping every send.
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Message, Transaction, Connection } from '@solana/web3.js';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  check(loadConfig({}).CFG.sendTriesReview === 8, 'a withdrawal gets 8 tries by default before a person looks');
  check(loadConfig({ SEND_TRIES_REVIEW: '1' }).errors.some((e) => /SEND_TRIES_REVIEW/.test(e)), 'one try is refused: an expiry in a busy minute is normal');

  const rpc = await startSvmRpc(), conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), ADMIN = 'gave-up-admin-' + 'x'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADMIN,
    WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '3000', WITHDRAW_WAIT_MS: '1500', RESEND_GAP_MS: '300', SEND_TRIES_REVIEW: '3', RISK_FRACTION: '1'
  });
  const A = adminClient(srv.url, ADMIN);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const kp = nacl.sign.keyPair(), wallet = Keypair.fromSecretKey(kp.secretKey), c = apiClient(srv.url), address = wallet.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address, lamports: 3 * SOL } });
  await c.signIn(kp);
  const prep = await c.api('/api/deposit/prepare', { lamports: 1 * SOL });
  const tx = Transaction.populate(Message.from(bs58.decode(prep.message))); tx.sign(wallet);
  const dsig = await conn.sendRawTransaction(tx.serialize());
  const dep = await c.api('/api/deposit/confirm', { signature: dsig });
  check(dep.status === 'credited', 'the player has 1 SOL in: ' + JSON.stringify([dep.status, dep.error]));

  const mine = async (id) => ((await c.api('/api/me')).withdrawals || []).find((w) => w.id === id);
  const settle = () => A('/reconcile', {});
  // one try: the network drops the send, its blockhash runs out and two looks agree it's gone
  async function failOnce(id) {
    const before = await mine(id);
    await rpc.ctl({ advance: 400 });
    for (let i = 0; i < 8; i++) { await settle(); await sleep(350); const x = await mine(id); if (!x || x.status !== 'sending' || x.signature !== before.signature) return x; }
    return mine(id);
  }

  await rpc.ctl({ drop: 4 }); // three before the hold, one after the approval
  const w = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  check(w.status === 'sending', 'the withdrawal goes out: ' + JSON.stringify(w).slice(0, 120));
  let x = await failOnce(w.id);
  check(x && x.status === 'sending', 'after one failure it is signed again: ' + (x && x.status));
  x = await failOnce(w.id);
  check(x && x.status === 'sending', 'after two it is signed again: ' + (x && x.status));
  x = await failOnce(w.id);
  check(x && x.status === 'review', 'after three it waits for a person instead of being signed again: ' + (x && x.status));
  const rv = await A('/reviews');
  const held = (rv.withdrawals || []).find((r) => r.id === w.id);
  check(held && /failed to go out 3 times/.test(held.reason || ''), 'the review says why: ' + (held && held.reason));
  check((rv.reviews || []).some((r) => r.ref === w.id), 'it is on the review list');
  const sigs = (await mine(w.id)).signature;
  await rpc.ctl({ advance: 400 }); for (let i = 0; i < 3; i++) { await settle(); await sleep(300); }
  const still = await mine(w.id);
  check(still.status === 'review' && still.signature === sigs, 'nothing more is signed while it waits');

  // a person approves it: it gets three tries again, and once the network takes it, it is paid once
  const bal = rpc.balance(address);
  const ap = await A(`/withdrawals/${w.id}/approve`, { note: 'rpc fixed' });
  check(ap.ok, 'approved: ' + JSON.stringify(ap).slice(0, 160));
  x = await mine(w.id);
  check(x && x.status === 'sending', 'approved: it goes out again: ' + (x && x.status));
  x = await failOnce(w.id);
  check(x && x.status === 'sending', 'approved: a failure after approval is tried again, not held at once: ' + (x && x.status));
  // the network takes the next one
  await rpc.ctl({ advance: 400 });
  let done = null;
  for (let i = 0; i < 20 && !done; i++) { await settle(); await sleep(300); const y = await mine(w.id); if (y && y.status === 'sent') done = y; }
  check(done && rpc.balance(address) === bal + 0.2 * SOL, 'approved: paid exactly once: ' + (done && done.status) + ' ' + (rpc.balance(address) - bal) / SOL);

  // one that a person rejects goes back to the balance
  await rpc.ctl({ drop: 3 });
  const before = (await c.api('/api/me')).balance;
  const w2 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  for (let i = 0; i < 3; i++) x = await failOnce(w2.id);
  check(x && x.status === 'review', 'a second one is held after three failures too: ' + (x && x.status));
  const rj = await A(`/withdrawals/${w2.id}/reject`, { note: 'test' });
  check(rj.ok && (await c.api('/api/me')).balance === before, 'rejected: the 0.1 SOL is back on the balance');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'a withdrawal that keeps failing: FAILED' : 'a withdrawal that keeps failing: all checks passed');
process.exit(failed() ? 1 : 0);
