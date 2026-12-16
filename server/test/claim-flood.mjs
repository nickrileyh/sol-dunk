// Security round 148: anyone can claim a set-aside deposit (anyone can read the chain), so each claim must not cost the
// operator an alert and a review of its own: fresh wallets are free, and a few dozen networks could send hundreds of
// alerts an hour and bury the real player's claim in the review queue.
// From claim.mjs: SOL a player sends from an exchange or another of their wallets. It reaches the hot wallet from the exchange's
// address, so the server set it aside under that sender, and the player had no way to say it was theirs: the operator
// could only send it back (to an exchange's wallet, where it is usually lost) or credit it by hand with no link to the
// deposit. And an operator who did credit it by hand and marked it "ignore" could see it credited a second time once
// that sending wallet signed in. Now the player names the transaction on the Wallet page (a claim, which credits
// nothing: anyone can read a transaction on chain), the operator credits it to that player with two admins once they
// have seen proof, sending a claimed deposit back needs a reason, and a set-aside deposit that was settled any way is
// never credited to its sender again. On LiteSVM behind test/lib/svm-rpc.mjs.
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import pg from 'pg';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const T = (c) => c.repeat(40);
const servers = [];
let rpc = null;
try {
  const got = [];
  const hook = http.createServer((q, res) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  rpc = await startSvmRpc();
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), DEV_ENDPOINTS: '1',
    ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    TOKEN_SCAN_MS: '0', DEPOSIT_WAIT_MS: '2000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` });
  const alice = admin(srv.url, T('b')), bob = admin(srv.url, T('c'));
  const pool = new pg.Pool({ connectionString: srv.dbUrl }); pool.on('error', () => {});
  const bal = async (a) => Number(((await pool.query(`select balance from users where address = $1`, [a])).rows[0] || {}).balance);
  const status = async (sig, from) => ((await pool.query(`select status from unmatched_deposits where signature = $1 and from_address = $2`, [sig, from])).rows[0] || {}).status;
  const send = async (from, lamports) => {
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: from.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: house.publicKey, lamports }));
    tx.sign(from);
    return rpc.sendRaw(tx.serialize());
  };
  const signedIn = async (kp) => { const c = apiClient(srv.url); const { address } = await c.signIn(kp ? { publicKey: kp.publicKey.toBytes(), secretKey: kp.secretKey } : undefined); return { c, address }; };

  const P = await signedIn(), Q = await signedIn();
  const exchange = Keypair.generate(), X = exchange.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: X, lamports: 5 * SOL } });

  // ---- SOL from an exchange is set aside under the exchange's address
  const sig = await send(exchange, 0.5 * SOL);
  await alice('/watch-deposits', {});
  check(await until(async () => await status(sig, X) === 'open'), 'SOL from a wallet that never signed in is set aside');

  // ---- the real owner claims it, then 24 fresh wallets claim it too
  const n0 = got.length, r0 = Number((await pool.query(`select count(*)::int as n from reviews where kind = 'deposit_claim'`)).rows[0].n);
  const mine = await P.c.api('/api/deposit/claim', { signature: sig });
  check(mine.status === 'claimed', 'the owner\'s claim is taken: ' + JSON.stringify([mine.status, mine.error]));
  await sleep(300);
  check(got.length - n0 === 1 && /is theirs/.test(got[got.length - 1] || ''), 'the operator hears of the owner\'s claim: ' + (got.length - n0));
  const n1 = got.length;
  const res = [];
  for (let i = 0; i < 24; i++) {
    const c = apiClient(srv.url);
    await c.signIn();
    const r = await c.api('/api/deposit/claim', { signature: sig });
    res.push(r.status);
  }
  await sleep(500);
  const reviews = Number((await pool.query(`select count(*)::int as n from reviews where kind = 'deposit_claim'`)).rows[0].n) - r0;
  console.log('  claims', JSON.stringify(res), 'alerts', got.length - n1, 'reviews', reviews);
  check(res.filter((s) => s === 'claimed').length === 24, 'every claim is still recorded (the operator sees who claims what)');
  check(got.length - n1 <= 1, '24 more claims of one deposit send the operator at most one more alert: ' + (got.length - n1));
  check(reviews <= 2, 'and add at most one more review, not one each: ' + reviews);
  const last = got[got.length - 1] || '';
  check(got.length - n1 === 1 && /other player\(s\) claimed it too/.test(last), 'the one more alert says others claim it too: ' + last.slice(0, 200));
  const ad = await alice('/reviews');
  const row = ((ad && ad.unmatched) || []).find((d) => d.signature === sig);
  check(row && row.claims && row.claims.length === 25, 'the operator\'s list names all 25 claimants: ' + (row && row.claims && row.claims.length));
  srv.kill();
  await pool.end();
} finally {
  for (const x of servers) x.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `claim flood: ${failed()} FAILED` : 'claim flood: all checks passed');
process.exit(failed() ? 1 : 0);
