// The hot wallet signs only what the server sends: every withdrawal and sweep is recorded before it goes out, and a
// resend keeps the signature it replaced. A transaction the hot wallet signed that the server has no record of means
// someone else has its key: the operator is alerted at once and withdrawals pause. The server's own sends, resends
// included, never raise it. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, SystemProgram, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
try {
  // ---- settings
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1' }).CFG.pauseOnUnknownSend === true, 'withdrawals pause on an unknown send unless told not to');
  check(/PAUSE_ON_UNKNOWN_SEND=0/.test(loadConfig({ ...main, PAUSE_ON_UNKNOWN_SEND: '0' }).warnings.join(' ')), 'on mainnet, turning that off is warned about');
  check(/WATCH_DEPOSITS=0/.test(loadConfig({ ...main, WATCH_DEPOSITS: '0' }).warnings.join(' ')), 'and so is turning off the watcher that sees it');

  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  const rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), cold = Keypair.generate();
  const ADM = 'unknown-send-admin-' + 'k'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADM, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(4 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', DEV_ENDPOINTS: '1',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  });
  const A = admin(srv.url, ADM);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 6 * SOL } });

  // the server's own sends: a withdrawal, one that is lost and sent again, and a sweep to the cold wallet
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  const me = Keypair.fromSecretKey(kp.secretKey).publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: me, lamports: 0.01 * SOL } });
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const wStatus = async (id) => (await c.api('/api/me')).withdrawals.find((x) => x.id === id) || {};
  const waitSent = async (id) => { for (let i = 0; i < 60; i++) { await A('/reconcile', {}); const x = await wStatus(id); if (x.status === 'sent') return x; await sleep(150); } return null; };
  const w1 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!!(await waitSent(w1.id)), 'a withdrawal lands');
  await rpc.ctl({ drop: 1 });
  const w2 = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  await A('/reconcile', {});
  await rpc.ctl({ advance: 400 });
  const s2 = await waitSent(w2.id);
  check(!!s2 && s2.signature !== w2.signature, 'a lost withdrawal is sent again');
  const sw = await A('/sweep', {}).catch((e) => e);
  for (let i = 0; i < 20 && rpc.balance(cold.publicKey.toBase58()) === 0; i++) { await A('/reconcile', {}); await sleep(150); }
  check(rpc.balance(cold.publicKey.toBase58()) > 0, 'a sweep moves the excess to the cold wallet: ' + JSON.stringify(sw).slice(0, 100));
  await A('/watch-deposits', {});
  await sleep(800);
  check(!got.some((t) => /didn't make/.test(t)), 'none of the server\'s own sends is taken for someone else\'s: ' + JSON.stringify(got));
  check(!(await A('/overview')).pause.withdrawals, 'and withdrawals keep going');

  // someone else signs with the hot wallet's key
  const thief = Keypair.generate().publicKey;
  const { blockhash } = await conn.getLatestBlockhash();
  const t1 = new Transaction({ feePayer: house.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: house.publicKey, toPubkey: thief, lamports: 1.5 * SOL }));
  t1.sign(house);
  const sig = await conn.sendRawTransaction(t1.serialize());
  await sleep(200);
  await A('/watch-deposits', {});
  const al = await (async () => { for (let i = 0; i < 30; i++) { const m = got.find((t) => /didn't make/.test(t)); if (m) return m; await sleep(200); } return null; })();
  check(!!al && al.includes('1.5000 SOL to ' + thief.toBase58()) && al.includes(sig) && /Withdrawals are paused/.test(al), 'the operator hears at once, with how much went where: ' + JSON.stringify(al));
  const ov = await A('/overview');
  check(ov.pause.withdrawals === true, 'withdrawals are paused');
  check((await A('/reviews')).reviews.some((r) => r.kind === 'unknown_send' && r.ref === sig), 'and it waits in the reviews');
  const w3 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  await A('/reconcile', {});
  check((await wStatus(w3.id)).status === 'queued', 'a new withdrawal waits instead of going out: ' + (await wStatus(w3.id)).status);
  // seen once: looking again doesn't raise it again
  const n = got.filter((t) => /didn't make/.test(t)).length;
  await A('/watch-deposits', {}); await sleep(500);
  check(got.filter((t) => /didn't make/.test(t)).length === n, 'each one is reported once');
  srv.kill(); rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`unknown send: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('unknown send: all checks passed');
