// Security round 149: spam tokens. Anyone can send the hot wallet a token they made up, for a network fee apiece once
// its token account exists, and scam-token airdrops to busy wallets are common. Each arrival used to cost the operator
// an alert and a review, so a stranger could bury the real ones. Now a token from a wallet that never signed in is
// recorded with no review, and the operator hears of them together (at most once an hour), unless it's a token with
// real value (USDC, USDT) or from a blocked wallet. A player's own token is reported as before (tokens.mjs).
// From tokens.mjs: Tokens sent to the hot wallet by mistake. The game only takes SOL, but a player can send USDC (or any token) to the
// house's address from their wallet app: it lands in a token account the hot wallet owns, and the transfer doesn't
// even name the hot wallet, so the deposit watcher never saw it and a support request found nothing on record. The
// server now reads the hot wallet's token accounts: each arrival is recorded (never credited) with a review and an
// alert, and the operator sends it back to the token account it came from (admin tokens return). The return is the
// hot wallet signing, so it must never read as someone else holding the key. A blocked wallet's token is held.
// On LiteSVM with the real SPL Token program, behind test/lib/svm-rpc.mjs.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const ADM = 'tokens-test-admin-' + 't'.repeat(40);
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const servers = [];
let rpc = null;
try {
  check(/TOKEN_SCAN_MS must be/.test(loadConfig({ TOKEN_SCAN_MS: '50' }).errors.join(' ')), 'a token scan every 50 ms is refused');
  check(!loadConfig({ TOKEN_SCAN_MS: '0' }).errors.some((e) => /TOKEN_SCAN_MS/.test(e)), 'and 0 (off) is allowed');

  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  rpc = await startSvmRpc();
  const svm = rpc.svm;
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  const bad = Keypair.generate(); // on the blocked wallets list
  const env = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', TOKEN_SCAN_MS: '300', DEV_ENDPOINTS: '1', BLOCKED_WALLETS: bad.publicKey.toBase58(),
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });

  // a token like USDC (6 decimals), a player's token account holding 1,000 of it, and the hot wallet's associated
  // token account for it, as a wallet app makes when it sends a token to an address for the first time
  const mint = Keypair.generate().publicKey;
  const rent = (n) => BigInt(svm.minimumBalanceForRentExemption(BigInt(n)));
  const mintData = Buffer.alloc(82); mintData.writeUInt32LE(0, 0); mintData.writeBigUInt64LE(10n ** 12n, 36); mintData[44] = 6; mintData[45] = 1;
  svm.setAccount(mint, { lamports: Number(rent(82)), data: mintData, owner: TOKEN, executable: false });
  const tokenAccount = (addr, owner, amount, m = mint) => {
    const d = Buffer.alloc(165);
    m.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1; // initialized
    svm.setAccount(addr, { lamports: Number(rent(165)), data: d, owner: TOKEN, executable: false });
  };
  const ataOf = (owner, m = mint) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), m.toBuffer()], ATA)[0];
  const houseAta = ataOf(house.publicKey);
  tokenAccount(houseAta, house.publicKey, 0n);
  const amountOf = (addr) => Buffer.from(svm.getAccount(addr).data).readBigUInt64LE(64);
  const sendToken = async (from, fromAcct, amount, m = mint, to = houseAta) => {
    const data = Buffer.alloc(10); data[0] = 12; data.writeBigUInt64LE(amount, 1); data[9] = 6;
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: from.publicKey, blockhash, lastValidBlockHeight }).add(new TransactionInstruction({ programId: TOKEN, data, keys: [
      { pubkey: fromAcct, isSigner: false, isWritable: true }, { pubkey: m, isSigner: false, isWritable: false },
      { pubkey: to, isSigner: false, isWritable: true }, { pubkey: from.publicKey, isSigner: true, isWritable: false }] }));
    tx.sign(from);
    return rpc.sendRaw(tx.serialize());
  };

  const srv = await bootServer(env);
  const A = admin(srv.url, ADM);
  const pg = (await import('pg')).default, pool = new pg.Pool({ connectionString: srv.dbUrl }); pool.on('error', () => {});
  const reviews = async () => Number((await pool.query(`select count(*)::int as n from reviews where kind = 'token_deposit'`)).rows[0].n);

  // ---- a stranger (never signed in) sends 30 arrivals of a token it made up, one unit each
  const spammer = Keypair.generate();
  await rpc.ctl({ airdrop: { address: spammer.publicKey.toBase58(), lamports: 0.05 * SOL } });
  const spamAta = ataOf(spammer.publicKey); tokenAccount(spamAta, spammer.publicKey, 1000_000000n);
  const n0 = got.length, r0 = await reviews(), sigs = [];
  for (let i = 0; i < 30; i++) { sigs.push(await sendToken(spammer, spamAta, 1n)); await sleep(20); }
  check(await until(async () => (await A('/tokens')).tokens.filter((x) => sigs.includes(x.signature)).length === 30, 30000), 'every arrival is still on record (support can find one)');
  await sleep(1500);
  const al = got.slice(n0).filter((t) => /token/i.test(String(t)) && !/Operator token/.test(String(t))), rv = (await reviews()) - r0;
  console.log('  stranger spam: alerts', al.length, 'reviews', rv, JSON.stringify(al.map((t) => String(t).slice(0, 90))));
  check(al.length <= 1, '30 spam arrivals send the operator at most one alert: ' + al.length);
  check(rv === 0, 'and add no review each: ' + rv);
  check(al.length === 1 && /never signed in/.test(al[0]) && /npm run admin -- tokens/.test(al[0]), 'the one alert says they came from wallets that never signed in, and where to see them: ' + String(al[0]).slice(0, 220));

  // ---- security round 296: the operator's token list holds 200, newest first, and 210 more spam arrivals (0.001 SOL in
  // fees) pushed an earlier arrival out of it, with no other way for support to find it. 200 more from another wallet
  // (written straight in, as its arrivals would be): the spammer's first one is off the plain list but found by its
  // sender or its signature, and the list says how many are on record
  const filler = Keypair.generate().publicKey.toBase58();
  await pool.query(`insert into token_deposits (signature, account, mint, program, amount, decimals, from_address, status)
    select 'r296fill' || g, $1, $2, $3, 1, 6, $4, 'open' from generate_series(1, 200) g`, [houseAta.toBase58(), mint.toBase58(), TOKEN.toBase58(), filler]);
  const plain = await A('/tokens');
  check(!plain.tokens.some((x) => x.signature === sigs[0]) && plain.total >= 230, 'the first spam arrival is off the 200 listed, and the total says ' + plain.total + ' are on record');
  const bySender = await A('/tokens?from=' + spammer.publicKey.toBase58());
  check(bySender.tokens.length === 30 && bySender.tokens.some((x) => x.signature === sigs[0]), 'support finds it by its sender: ' + bySender.tokens.length);
  const bySig = await A('/tokens?signature=' + sigs[0]);
  check(bySig.tokens.length === 1 && bySig.tokens[0].signature === sigs[0], 'and by its signature');
  check((await A('/tokens?from=x%27%20or%201%3D1')).status === 400, 'a sender that is not a wallet address is refused');
  await pool.query(`delete from token_deposits where signature like 'r296fill%'`);

  // ---- security round 289: a wallet that signed in (free) but never paid SOL in is a stranger too. It sent 100 arrivals
  // and got 100 reviews, and its alerts used up the budget so a real USDC alert behind them was held
  const signedIn = Keypair.generate();
  { const c = apiClient(srv.url); await c.signIn(nacl.sign.keyPair.fromSecretKey(signedIn.secretKey)); check(!!c.token, 'the second spammer signs in'); }
  await rpc.ctl({ airdrop: { address: signedIn.publicKey.toBase58(), lamports: 0.05 * SOL } });
  const siAta = ataOf(signedIn.publicKey); tokenAccount(siAta, signedIn.publicKey, 1000_000000n);
  const nS = got.length, rS = await reviews(), sigS = [];
  for (let i = 0; i < 30; i++) { sigS.push(await sendToken(signedIn, siAta, 1n)); await sleep(20); }
  check(await until(async () => (await A('/tokens')).tokens.filter((x) => sigS.includes(x.signature)).length === 30, 30000), 'its arrivals are on record');
  await sleep(1500);
  const alS = got.slice(nS).filter((t) => /token/i.test(String(t)) && !/Operator token/.test(String(t)));
  check((await reviews()) - rS === 0 && alS.length === 0, 'signed in without paying SOL in: no review and no alert each (' + ((await reviews()) - rS) + ' reviews, ' + alS.length + ' alerts)');
  // a player who has paid SOL in still gets a review, but one open review per wallet however many arrive
  const payer = Keypair.generate();
  { const c = apiClient(srv.url); await c.signIn(nacl.sign.keyPair.fromSecretKey(payer.secretKey)); await c.api('/api/dev/faucet', { lamports: 1 * SOL }); }
  await rpc.ctl({ airdrop: { address: payer.publicKey.toBase58(), lamports: 0.05 * SOL } });
  const pAta = ataOf(payer.publicKey); tokenAccount(pAta, payer.publicKey, 1000_000000n);
  const rP = await reviews(), sigP = [];
  for (let i = 0; i < 10; i++) { sigP.push(await sendToken(payer, pAta, 1n)); await sleep(20); }
  check(await until(async () => (await A('/tokens')).tokens.filter((x) => sigP.includes(x.signature)).length === 10, 30000), 'a player\'s arrivals are on record');
  await sleep(1000);
  check((await reviews()) - rP === 1, 'and make one open review for that wallet: ' + ((await reviews()) - rP));

  // ---- security round 295: the operator's list holds 500 reviews. By age alone, 510 wallets that each paid in a little
  // and sent one made-up token filled it, and a later hold on a cheating account wasn't listed. 500 more such reviews
  // (written straight in, as those wallets' arrivals write them), then a hold: the hold is listed first, and counts tell
  await pool.query(`insert into reviews (kind, address, ref, details) select 'token_deposit', $1, 'r295-' || g, '{}'::jsonb from generate_series(1, 500) g`, [payer.publicKey.toBase58()]);
  const holdId = String((await pool.query(`insert into reviews (kind, address, ref, details) values ('hold', $1, null, '{"reason":"r295"}'::jsonb) returning id`, [payer.publicKey.toBase58()])).rows[0].id);
  const rl = await A('/reviews');
  check(rl.reviews.length === 500 && String(rl.reviews[0].id) === holdId, 'a hold made after 500 token reviews is listed first: ' + rl.reviews.length + ' listed, first ' + (rl.reviews[0] && rl.reviews[0].kind));
  check(rl.counts && rl.counts.hold === 1 && rl.counts.token_deposit >= 500, 'and counts say how many of each kind are open: ' + JSON.stringify(rl.counts));
  await pool.query(`update reviews set status = 'resolved' where ref like 'r295-%' or id = $1`, [holdId]);

  // ---- a stranger's USDC still gets a review and an alert of its own: it has real value, and may be a player's from
  // an exchange
  const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  const md = Buffer.alloc(82); md.writeUInt32LE(0, 0); md.writeBigUInt64LE(10n ** 12n, 36); md[44] = 6; md[45] = 1;
  svm.setAccount(USDC, { lamports: Number(rent(82)), data: md, owner: TOKEN, executable: false });
  const hU = ataOf(house.publicKey, USDC), sU = ataOf(spammer.publicKey, USDC);
  tokenAccount(hU, house.publicKey, 0n, USDC); tokenAccount(sU, spammer.publicKey, 100_000000n, USDC);
  const n1 = got.length, r1 = await reviews();
  const su = await sendToken(spammer, sU, 40_000000n, USDC, hU);
  check(await until(async () => (await A('/tokens')).tokens.some((x) => x.signature === su), 30000), 'a stranger\'s USDC is found');
  check(await until(() => got.slice(n1).some((t) => /40 of a token/.test(t) && t.includes(su)), 5000) && (await reviews()) - r1 === 1, 'and gets its own alert and review');
  srv.kill();
  await pool.end();
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `token spam: ${failed()} FAILED` : 'token spam: all checks passed');
process.exit(failed() ? 1 : 0);
