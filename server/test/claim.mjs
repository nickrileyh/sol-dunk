// SOL a player sends from an exchange or another of their wallets. It reaches the hot wallet from the exchange's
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

  // ---- the player claims it
  check(/doesn’t look like a transaction id/.test((await P.c.api('/api/deposit/claim', { signature: 'not-a-signature' })).error), 'a bad id is refused in plain words');
  const n0 = got.length;
  const cl = await P.c.api('/api/deposit/claim', { signature: sig });
  check(cl.status === 'claimed' && cl.lamports === 0.5 * SOL && /team will check/.test(cl.message), 'the player claims it: ' + JSON.stringify(cl));
  check(await bal(P.address) === 0, 'and nothing is credited on the claim alone');
  check(await until(async () => got.slice(n0).some((g) => /says the 0.5 SOL set aside/.test(g) && /credit-to/.test(g) && /ask the player for proof/.test(g))), 'the operator hears it, with how to check and credit it');
  check((await pool.query(`select count(*)::int as n from reviews where kind = 'deposit_claim' and ref = $1`, [sig])).rows[0].n === 1, 'it is listed for review');
  const again = await P.c.api('/api/deposit/claim', { signature: sig });
  check(again.status === 'claimed' && (await pool.query(`select count(*)::int as n from deposit_claims where signature = $1`, [sig])).rows[0].n === 1, 'claiming it twice records it once');
  const n1 = got.length;
  check((await Q.c.api('/api/deposit/claim', { signature: sig })).status === 'claimed', 'another player can claim it too (anyone can see it on chain)');
  check(await until(async () => got.slice(n1).some((g) => /1 other player\(s\) claimed it too/.test(g))), 'and the operator is told two players claim it');
  const rv = await alice('/reviews');
  const row = rv.unmatched.find((u) => u.signature === sig);
  check(row && row.claims.length === 2 && row.claims[0] === P.address, 'the review list shows who claimed it, first first');
  const out = execFileSync('node', [path.join(here, '../scripts/admin.mjs'), 'reviews'], { env: { ...process.env, ADMIN_URL: srv.url, ADMIN_TOKEN: T('b') } }).toString();
  check(new RegExp('claimed by ' + P.address).test(out), 'and so does the command line');

  // ---- sending a claimed deposit back needs a reason
  const back = await alice('/unmatched/resolve', { signature: sig, from: X, action: 'refunded' });
  check(back.status === 400 && /claimed this as theirs/.test(back.error) && await status(sig, X) === 'open', 'sending back a claimed deposit with no reason is refused: ' + back.error);

  // ---- credited to the player, by two admins, after proof
  check(/what proof you saw/.test((await alice('/unmatched/resolve', { signature: sig, from: X, action: 'credit-to', to: P.address, note: 'ok' })).error), 'crediting it to a player needs a note on the proof');
  const req = await alice('/unmatched/resolve', { signature: sig, from: X, action: 'credit-to', to: P.address, note: 'exchange withdrawal record in their name, this transaction id' });
  check(req.pending === true && req.approval > 0 && await bal(P.address) === 0, 'one admin only asks, even under the two-person amount: ' + JSON.stringify(req).slice(0, 120));
  check((await alice('/unmatched/resolve', { signature: sig, from: X, action: 'credit-to', to: P.address, note: 'exchange withdrawal record in their name, this transaction id', approval: req.approval })).status === 403, 'the one who asked can\'t confirm it');
  check(/was for something else/.test((await bob('/unmatched/resolve', { signature: sig, from: X, action: 'credit-to', to: Q.address, note: 'exchange withdrawal record in their name, this transaction id', approval: req.approval })).error), 'a confirmation for another player is refused');
  const ok = await bob('/unmatched/resolve', { signature: sig, from: X, action: 'credit-to', to: P.address, note: 'exchange withdrawal record in their name, this transaction id', approval: req.approval });
  check(ok.ok && await bal(P.address) === 0.5 * SOL && await bal(Q.address) === 0, 'a second admin confirms, and the player is credited: ' + JSON.stringify(ok).slice(0, 120));
  check(await status(sig, X) === 'credited-to', 'the set-aside deposit is settled');
  check((await pool.query(`select count(*)::int as n from reviews where ref = $1 and status = 'open'`, [sig])).rows[0].n === 0, 'and its reviews closed');
  check((await pool.query(`select kind, delta from ledger where address = $1 and ref = $2`, [P.address, sig])).rows.map((r) => r.kind + ':' + Number(r.delta)).join() === 'deposit:' + 0.5 * SOL, 'as a deposit in the ledger');
  check(/already settled/.test((await Q.c.api('/api/deposit/claim', { signature: sig })).error), 'a later claim is told it\'s settled');
  // the sending wallet signs in after all (another of the player's wallets, or anyone holding that key): not paid twice
  const Xs = await signedIn(exchange);
  const xc = await Xs.c.api('/api/deposit/confirm', { signature: sig });
  await alice('/watch-deposits', {}); await sleep(500);
  check(await bal(X) === 0 && /already settled/.test(xc.message), 'the sender signing in and confirming it isn\'t credited again: ' + JSON.stringify(xc).slice(0, 160));

  // ---- handled by hand and marked ignore: the sender signing in later isn't credited a second time (it was before)
  const other = Keypair.generate(), Y = other.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: Y, lamports: 2 * SOL } });
  const sigY = await send(other, 0.3 * SOL);
  await alice('/watch-deposits', {});
  check(await until(async () => await status(sigY, Y) === 'open'), 'another wallet\'s SOL is set aside');
  check((await alice(`/users/${P.address}/adjust`, { lamports: 0.3 * SOL, note: 'their other wallet, by hand' })).ok, 'the operator credits the player by hand');
  check((await alice('/unmatched/resolve', { signature: sigY, from: Y, action: 'ignore', note: 'credited to the player by hand' })).ok, 'and marks it ignore');
  const Ys = await signedIn(other);
  const yc = await Ys.c.api('/api/deposit/confirm', { signature: sigY });
  await alice('/watch-deposits', {}); await sleep(500);
  check(await bal(Y) === 0 && await status(sigY, Y) === 'ignore', 'the sender signing in later isn\'t credited it as well: ' + JSON.stringify(yc).slice(0, 160));

  // ---- a claim for the player's own transfer is credited as usual, and one with nothing for the house is refused
  const me = Keypair.generate(), M = await signedIn(me);
  await rpc.ctl({ airdrop: { address: M.address, lamports: 2 * SOL } });
  const sigM = await send(me, 0.2 * SOL);
  const mc = await M.c.api('/api/deposit/claim', { signature: sigM });
  check(mc.status === 'credited' && await bal(M.address) === 0.2 * SOL, 'naming a deposit from your own wallet just credits it: ' + JSON.stringify(mc).slice(0, 120));
  check(/already credited/.test((await M.c.api('/api/deposit/claim', { signature: sigM })).error), 'once');
  const { blockhash, lastValidBlockHeight } = rpc.blockhash();
  const elsewhere = new Transaction({ feePayer: me.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 0.1 * SOL }));
  elsewhere.sign(me);
  const sigE = await rpc.sendRaw(elsewhere.serialize());
  check(/Nothing in that transaction went to SOL DUNK/.test((await P.c.api('/api/deposit/claim', { signature: sigE })).error), 'a transaction that sent nothing to the house is refused');

  // ---- a few open claims a player at most
  const many = [];
  for (let i = 0; i < 6; i++) { const k = Keypair.generate(); await rpc.ctl({ airdrop: { address: k.publicKey.toBase58(), lamports: 1 * SOL } }); many.push(await send(k, 0.02 * SOL)); }
  await alice('/watch-deposits', {}); await sleep(800);
  const answers = [];
  for (const s of many) answers.push(await Q.c.api('/api/deposit/claim', { signature: s }));
  check(answers.slice(0, 5).every((a) => a.status === 'claimed') && answers[5].status === 429, 'five open claims at most per player (a settled one doesn\'t count): ' + answers.map((a) => a.status).join());

  check((await alice('/ledger-check')).ok, 'the ledger adds up');
  await pool.end();
  srv.kill();
} finally {
  for (const x of servers) x.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `claim: ${failed()} FAILED` : 'claim: all checks passed');
process.exit(failed() ? 1 : 0);
