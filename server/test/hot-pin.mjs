// The hot wallet's address, pinned like COLD_ADDRESS (launch prep round 138, from security round 494). A start with a
// different HOUSE_SECRET or key file (a .env copied from devnet or staging, whose key others may hold) used the new key
// at once: players were shown it for deposits and withdrawals were paid from it, with only a daily warning. With
// HOT_PIN (on by default on mainnet) the first hot address a database runs with is recorded, and a different one pauses
// deposits and withdrawals, with an error alert, until an operator confirms it (two admins when there are two). Play
// goes on. On LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADM = 'hot-pin-test-admin-' + 'h'.repeat(40);
const servers = [];
let rpc = null;
try {
  // ---- settings: on by default on mainnet only
  check(loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1' }).CFG.hotPin === false && loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', HOT_PIN: '1' }).CFG.hotPin === true, 'HOT_PIN is off off mainnet unless set');
  check(loadConfig({ NETWORK: 'mainnet-beta' }).CFG.hotPin === true, 'and on by default on mainnet');
  check(loadConfig({ NETWORK: 'mainnet-beta', HOT_PIN: '0' }).warnings.some((w) => /HOT_PIN=0/.test(w)), 'turning it off on mainnet is warned about');

  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const h1 = Keypair.generate(), h2 = Keypair.generate(), H1 = h1.publicKey.toBase58(), H2 = h2.publicKey.toBase58();
  const vault = Keypair.generate().publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: H1, lamports: 10 * SOL } });
  await rpc.ctl({ airdrop: { address: H2, lamports: 10 * SOL } });
  await rpc.ctl({ airdrop: { address: vault, lamports: 1 * SOL } });
  const base = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, ADMIN_TOKEN: ADM, COLD_ADDRESS: vault, HOT_PIN: '1',
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };

  // ---- the first key is pinned, and a deposit works
  let srv = await bootServer({ ...base, HOUSE_SECRET: bs58.encode(h1.secretKey) });
  const { dbUrl, dataDir } = srv;
  await sleep(300);
  check(got.some((t) => t.includes(`The hot wallet is ${H1}`) && /hot-address/.test(t)), 'the first hot wallet is pinned and the operator is told: ' + JSON.stringify(got).slice(0, 300));
  const kp = nacl.sign.keyPair(), wallet = Keypair.fromSecretKey(kp.secretKey), W = wallet.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: W, lamports: 5 * SOL } });
  let c = apiClient(srv.url); await c.signIn(kp);
  const prep = await c.api('/api/deposit/prepare', { lamports: 1 * SOL });
  const t1 = Transaction.populate(Message.from(bs58.decode(prep.message))); t1.sign(wallet);
  const sig = await conn.sendRawTransaction(t1.serialize()); await sleep(150);
  const d1 = await c.api('/api/deposit/confirm', { signature: sig });
  check(d1.status === 'credited' && d1.balance === 1 * SOL, 'a deposit to the pinned wallet is credited: ' + JSON.stringify([d1.status, d1.error]));
  srv.kill(); await sleep(400);

  // ---- the same key again: nothing waits
  got.length = 0;
  srv = await bootServer({ ...base, HOUSE_SECRET: bs58.encode(h1.secretKey) }, { dbUrl, dataDir });
  await sleep(300);
  check(!got.some((t) => /hot wallet key is now/.test(t)) && !(await admin(srv.url, ADM)('/overview')).hotPending, 'a start with the same key changes nothing');
  srv.kill(); await sleep(400);

  // ---- a different key: deposits and withdrawals wait, play goes on
  got.length = 0;
  srv = await bootServer({ ...base, HOUSE_SECRET: bs58.encode(h2.secretKey), RETIRED_HOUSE_ADDRESSES: H1 }, { dbUrl, dataDir });
  let A = admin(srv.url, ADM);
  await sleep(300);
  check(got.some((t) => t.includes(`The hot wallet key is now ${H2}, but this server has been running with ${H1}`) && /Deposits and withdrawals are paused/.test(t)), 'a different key raises an error alert naming both: ' + JSON.stringify(got).slice(0, 300));
  let ov = await A('/overview');
  check(ov.hotPending && ov.hotPending.now === H2 && ov.hotPending.pinned === H1, 'the overview shows the key waiting: ' + JSON.stringify(ov.hotPending));
  c = apiClient(srv.url); await c.signIn(kp);
  let d = await c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(d.status === 503 && /paused/.test(d.error || ''), 'a deposit can\'t be started on the new key: ' + JSON.stringify(d).slice(0, 160));
  const before = await conn.getBalance(wallet.publicKey);
  const w = await c.api('/api/withdraw', { lamports: 0.3 * SOL });
  check(w.status === 'queued', 'a withdrawal is taken but queued: ' + JSON.stringify(w).slice(0, 200));
  await sleep(2500);
  check(await conn.getBalance(wallet.publicKey) === before, 'and nothing is sent from the new key');
  const play = await c.api('/api/run/start', { difficulty: 0, lamports: 0.002 * SOL, clientSeed: 'hotpin' });
  check(!!play.runId, 'play goes on: ' + JSON.stringify(play).slice(0, 160));

  // ---- the operator confirms it: exactly the address the server runs with
  let r = await A('/hot-address', { address: H1 });
  check(r.status === 400 && /isn't the hot wallet the server now runs with/.test(r.error || ''), 'confirming another address is refused: ' + JSON.stringify(r).slice(0, 200));
  got.length = 0;
  r = await A('/hot-address', { address: H2 });
  check(r.ok === true && r.hot === H2 && r.was === H1, 'confirming the new key: ' + JSON.stringify(r).slice(0, 200));
  check(((await A('/audit')).audit || []).some((x) => x.action === 'hot.change' && x.target === H2), 'the audit records it');
  await sleep(300);
  check(got.some((t) => t.includes(`The hot wallet is now ${H2} (was ${H1})`)), 'and the alert channel hears it');
  r = await A('/hot-address', { address: H2 });
  check(r.status === 400 && /No hot wallet key is waiting/.test(r.error || ''), 'confirming again says nothing waits');
  d = await c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(d.status === 200 && d.house === H2, 'deposits go to the new key: ' + JSON.stringify(d).slice(0, 160));
  let paid = false; for (let i = 0; i < 20 && !paid; i++) { await sleep(500); paid = (await conn.getBalance(wallet.publicKey)) > before; }
  check(paid, 'and the queued withdrawal is sent');
  srv.kill(); await sleep(400);

  // ---- it stays confirmed after a restart
  got.length = 0;
  srv = await bootServer({ ...base, HOUSE_SECRET: bs58.encode(h2.secretKey), RETIRED_HOUSE_ADDRESSES: H1 }, { dbUrl, dataDir });
  await sleep(300);
  check(!got.some((t) => /hot wallet key is now/.test(t)) && !(await admin(srv.url, ADM)('/overview')).hotPending, 'after a restart the confirmed key is the pinned one');
  srv.kill(); await sleep(400);

  // ---- without HOT_PIN a key change is used at once (as before; the daily house-changed warning still says so)
  srv = await bootServer({ ...base, HOT_PIN: '0', HOUSE_SECRET: bs58.encode(h1.secretKey) }, { dbUrl, dataDir });
  c = apiClient(srv.url); await c.signIn(kp);
  d = await c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(d.status === 200 && d.house === H1, 'with HOT_PIN=0 a different key is used at once: ' + JSON.stringify(d).slice(0, 160));
} catch (e) {
  console.error(e);
  check(false, 'hot-pin test threw: ' + (e && e.message));
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
if (failed()) { console.log(`\nhot-pin: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\nhot-pin: all checks passed');
