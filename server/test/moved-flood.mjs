// Security round 196: SOL from a wallet whose balance was moved, or is waiting to be moved, because it was reported
// stolen. Every arrival, even 1,000 lamports, was set aside with its own review and its own alert (keyed by the
// signature, so never rate limited). Whoever holds the stolen key could bury the operator's review queue and alert
// channel for a network fee apiece, the hole rounds 149, 194 and 195 closed for strangers. Now a transfer below
// MIN_DEPOSIT_LAMPORTS from such a wallet is still set aside (with its note, so nothing is lost), but gets no review
// of its own and shares one alert per wallet. Real amounts are set aside with a review and their own alert as before.
// On LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import pg from 'pg';
import { Keypair, PublicKey, Transaction, SystemProgram } from '@solana/web3.js';
import { bootServer, admin, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const servers = [];
let rpc = null;
try {
  const got = [];
  const hook = http.createServer((q, res) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  rpc = await startSvmRpc();
  const house = Keypair.generate();
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 10 * SOL } });
  const ADM = 'moved-flood-admin-' + 'k'.repeat(40);
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM, DEV_ENDPOINTS: '1',
    WATCH_DEPOSITS: '0', HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL), TOKEN_SCAN_MS: '0',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` });
  const A = admin(srv.url, ADM);
  const pool = new pg.Pool({ connectionString: srv.dbUrl }); pool.on('error', () => {});
  await A('/watch-deposits', {}); // first look sets the place to start from
  const reviews = async (from) => Number((await pool.query(`select count(*)::int as n from reviews where kind = 'moved_wallet_deposit' and address = $1`, [from])).rows[0].n);
  const kept = async (from) => Number((await pool.query(`select count(*)::int as n from unmatched_deposits where from_address = $1`, [from])).rows[0].n);
  const bal = async (a) => Number((await pool.query(`select balance from users where address = $1`, [a])).rows[0].balance);
  const send = async (k, lamports) => {
    const bh = rpc.blockhash();
    const x = new Transaction({ feePayer: k.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: house.publicKey, lamports }));
    x.sign(k);
    return rpc.sendRaw(x.serialize());
  };
  const victim = async () => {
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url); const { address } = await c.signIn(kp);
    const { address: to } = await apiClient(srv.url).signIn();
    const k = Keypair.fromSecretKey(kp.secretKey);
    await rpc.ctl({ airdrop: { address, lamports: 2 * SOL } });
    return { address, to, k };
  };
  const flood = async (v, re) => {
    const n0 = got.length, r0 = await reviews(v.address);
    for (let i = 0; i < 30; i++) await send(v.k, 1000 + i);
    await sleep(300);
    await A('/watch-deposits', {});
    await until(async () => await kept(v.address) >= 30, 8000);
    await sleep(500);
    const al = got.slice(n0).filter((t) => re.test(String(t))).length, rv = (await reviews(v.address)) - r0, kp = await kept(v.address);
    return { al, rv, kp };
  };

  // ---- 1) a wallet whose balance was moved (reported stolen, move finished)
  const m = await victim();
  const mv = await A(`/users/${m.address}/move`, { to: m.to, mode: 'stolen', note: 'passport and old deposits checked' });
  await pool.query(`update wallet_moves set not_before = now() - interval '1 minute' where id = $1`, [mv.move.id]);
  check((await A(`/moves/${mv.move.id}/finish`, {})).ok, 'the move finishes');
  const f1 = await flood(m, /balance was moved to|reported stolen/);
  console.log('  moved wallet, 30 dust transfers: alerts', f1.al, 'reviews', f1.rv, 'kept', f1.kp);
  check(f1.kp === 30, 'every dust transfer is still kept aside, so nothing is lost: ' + f1.kp);
  check(f1.rv === 0, 'none of them gets a review of its own: ' + f1.rv);
  check(f1.al === 1, 'and the operator gets one alert for them all: ' + f1.al);
  check(await bal(m.address) === 0 && await bal(m.to) === 0, 'credited to no one');
  // a real amount from it still gets a review and its own alert
  const n1 = got.length, big = await send(m.k, 0.3 * SOL);
  await A('/watch-deposits', {});
  check(await until(async () => (await pool.query(`select 1 from reviews where kind = 'moved_wallet_deposit' and ref = $1`, [big])).rows[0]), 'a real amount from it is listed for review');
  check(await until(async () => got.slice(n1).some((g) => g.includes(big))), 'with its own alert');

  // ---- 2) a wallet reported stolen whose move is still waiting
  const w = await victim();
  await A(`/users/${w.address}/move`, { to: w.to, mode: 'stolen', note: 'passport and old deposits checked' });
  const f2 = await flood(w, /reported stolen/);
  console.log('  waiting stolen move, 30 dust transfers: alerts', f2.al, 'reviews', f2.rv, 'kept', f2.kp);
  check(f2.kp === 30, 'every dust transfer is kept aside: ' + f2.kp);
  check(f2.rv === 0, 'none gets a review of its own: ' + f2.rv);
  check(f2.al === 1, 'and one alert: ' + f2.al);
  check(await bal(w.address) === 0, 'credited to no one');
  const n2 = got.length, big2 = await send(w.k, 0.3 * SOL);
  await A('/watch-deposits', {});
  check(await until(async () => (await pool.query(`select 1 from reviews where kind = 'moved_wallet_deposit' and ref = $1`, [big2])).rows[0]), 'a real amount is listed for review');
  check(await until(async () => got.slice(n2).some((g) => g.includes(big2))), 'with its own alert');
  await pool.end();
  srv.kill();
} finally {
  for (const x of servers) x.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `moved-flood: ${failed()} FAILED` : 'moved-flood: all checks passed');
process.exit(failed() ? 1 : 0);
