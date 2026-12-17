// Security round 194: SOL sent to a retired hot wallet (RETIRED_HOUSE_ADDRESSES) by strangers.
// 1) Every arrival there, even 1,000 lamports from a wallet that never signed in, got its own review and its own alert
//    (no rate limit), so a stranger could bury the operator's queue and alert channel for a network fee apiece, the
//    hole round 149 closed for tokens and the current hot wallet already closes for dust. Now dust from a wallet that
//    never signed in gets no review or alert of its own (one combined alert), as at the current hot wallet; real
//    amounts, and anything from a player who has signed in, are set aside as before.
// 2) The retired watcher read one look's worth of new transactions and moved on, so anything older was never read
//    (no gap, unlike the deposit watcher). It now uses DEPOSIT_SCAN_PAGES / DEPOSIT_SCAN_PAGE and keeps the rest as a
//    gap for later looks.
// On LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import { Keypair, Connection, PublicKey, Transaction, SystemProgram } from '@solana/web3.js';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
let rpc = null;
try {
  rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const ADM = 'retired-flood-admin-' + 'k'.repeat(40);
  const h1 = Keypair.generate(), h2 = Keypair.generate(), H1 = h1.publicKey.toBase58();
  const cold = Keypair.generate().publicKey.toBase58();
  const env = (extra = {}) => ({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(h2.secretKey), COLD_ADDRESS: cold, ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(8 * SOL), WITHDRAW_WAIT_MS: '2000', RESEND_GAP_MS: '300',
    WATCH_DEPOSITS: '0', RETIRED_HOUSE_ADDRESSES: H1, ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`, ...extra
  });
  for (const a of [H1, h2.publicKey.toBase58()]) await rpc.ctl({ airdrop: { address: a, lamports: 2 * SOL } });
  const send = async (fromKp, to, lamports) => {
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: fromKp.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: fromKp.publicKey, toPubkey: new PublicKey(to), lamports }));
    tx.sign(fromKp);
    return rpc.sendRaw(tx.serialize());
  };
  const stranger = Keypair.generate(), spammer = Keypair.generate();
  for (const k of [stranger, spammer]) await rpc.ctl({ airdrop: { address: k.publicKey.toBase58(), lamports: 1 * SOL } });

  // ---- 1) a dust flood from a wallet that never signed in
  let srv = await bootServer(env());
  const dbUrl = srv.dbUrl;
  let A = admin(srv.url, ADM);
  await A('/watch-deposits', {}); // first look: sets the place to start from
  const pg = (await import('pg')).default, pool = new pg.Pool({ connectionString: dbUrl }); pool.on('error', () => {});
  const reviews = async () => Number((await pool.query(`select count(*)::int as n from reviews where kind = 'retired_house_deposit'`)).rows[0].n);
  const setAside = async (sig) => Number((await pool.query(`select count(*)::int as n from unmatched_deposits where signature = $1`, [sig])).rows[0].n) > 0;
  const n0 = got.length, r0 = await reviews();
  for (let i = 0; i < 30; i++) await send(spammer, H1, 1000 + i);
  await sleep(300);
  await A('/watch-deposits', {});
  await sleep(500);
  const al = got.slice(n0).filter((t) => /no longer uses|retired/i.test(String(t))), rv = (await reviews()) - r0;
  console.log('  dust flood: alerts', al.length, 'reviews', rv);
  check(al.length <= 1, '30 dust transfers to the retired wallet send the operator at most one alert: ' + al.length);
  check(rv === 0, 'and add no review each: ' + rv);
  // a stranger's real amount still gets its own review and alert
  const n1 = got.length, r1 = await reviews();
  const real = await send(stranger, H1, 0.2 * SOL);
  await sleep(300);
  await A('/watch-deposits', {});
  await sleep(300);
  check(await setAside(real) && (await reviews()) - r1 === 1 && got.slice(n1).some((t) => String(t).includes(real)), 'a stranger\'s 0.2 SOL to the retired wallet is still set aside with a review and an alert');
  srv.kill(); await sleep(300);

  // ---- 2) a real arrival, then more than one look's worth: read in later looks
  const real2 = await send(stranger, H1, 0.3 * SOL);
  for (let i = 0; i < 25; i++) await send(spammer, H1, 2000 + i);
  srv = await bootServer(env({ DEPOSIT_SCAN_PAGES: '1', DEPOSIT_SCAN_PAGE: '10' }), { dbUrl });
  A = admin(srv.url, ADM);
  for (let i = 0; i < 6; i++) await A('/watch-deposits', {});
  check(await setAside(real2), 'a stranger\'s 0.3 SOL sent just before 25 more transfers (two and a half looks\' worth) is set aside');
  srv.kill();
  await pool.end();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
if (rpc) rpc.close();
for (const s of servers) s.close();
await stopAll();
if (failed() || process.exitCode) { console.log(`retired flood: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('retired flood: all checks passed');
