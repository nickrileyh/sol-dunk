// Tokens sent to the hot wallet by mistake. The game only takes SOL, but a player can send USDC (or any token) to the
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
  const tokenAccount = (addr, owner, amount) => {
    const d = Buffer.alloc(165);
    mint.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1; // initialized
    svm.setAccount(addr, { lamports: Number(rent(165)), data: d, owner: TOKEN, executable: false });
  };
  const ataOf = (owner) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), mint.toBuffer()], ATA)[0];
  const houseAta = ataOf(house.publicKey);
  tokenAccount(houseAta, house.publicKey, 0n);
  const amountOf = (addr) => Buffer.from(svm.getAccount(addr).data).readBigUInt64LE(64);
  const sendToken = async (from, fromAcct, amount) => {
    const data = Buffer.alloc(10); data[0] = 12; data.writeBigUInt64LE(amount, 1); data[9] = 6;
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: from.publicKey, blockhash, lastValidBlockHeight }).add(new TransactionInstruction({ programId: TOKEN, data, keys: [
      { pubkey: fromAcct, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: houseAta, isSigner: false, isWritable: true }, { pubkey: from.publicKey, isSigner: true, isWritable: false }] }));
    tx.sign(from);
    return rpc.sendRaw(tx.serialize());
  };

  const srv = await bootServer(env);
  const A = admin(srv.url, ADM);
  const kp = nacl.sign.keyPair();
  const c = apiClient(srv.url); await c.signIn(kp);
  await c.api('/api/dev/faucet', { lamports: 1 * SOL }); // a player: one who has paid SOL in (security round 289)
  const player = Keypair.fromSecretKey(kp.secretKey);
  await rpc.ctl({ airdrop: { address: player.publicKey.toBase58(), lamports: 0.05 * SOL } });
  const playerAta = ataOf(player.publicKey);
  tokenAccount(playerAta, player.publicKey, 1000_000000n);
  const balance0 = (await c.api('/api/me')).balance;
  const ov0 = await A('/overview');
  check(ov0.tokens === 0, 'nothing on record before: ' + ov0.tokens);

  // ---- 25 of the token, sent to the hot wallet by mistake: the transfer doesn't name the hot wallet at all
  const sig = await sendToken(player, playerAta, 25_000000n);
  check(amountOf(houseAta) === 25_000000n, 'the token landed in the hot wallet\'s token account');
  const n0 = got.length;
  check(await until(async () => (await A('/tokens')).tokens.length === 1), 'the server finds it in the hot wallet\'s token account');
  const [row] = (await A('/tokens')).tokens;
  check(row.signature === sig && row.amount === '25000000' && row.decimals === 6 && row.mint === mint.toBase58() && row.from_address === player.publicKey.toBase58() && row.from_account === playerAta.toBase58() && row.status === 'open', 'recorded with its sender and the token account it came from: ' + JSON.stringify(row));
  check((await c.api('/api/me')).balance === balance0, 'nothing is credited: the game only takes SOL');
  check(await until(() => got.slice(n0).some((t) => /25 of a token \(mint \w+\) arrived at the hot wallet from \w+ .*isn't credited\. Send it back with `npm run admin -- tokens return /.test(t)), 5000), 'the operator is told, with the command to send it back: ' + JSON.stringify(got.slice(n0)));
  check((await A('/reviews')).reviews.some((r) => r.kind === 'token_deposit' && r.ref === sig), 'it waits in the reviews');
  check((await A('/overview')).tokens === 1, 'and the overview counts it');
  await A('/watch-deposits', {}); await sleep(1000);
  check((await A('/tokens')).tokens.length === 1, 'reading it again records nothing twice');

  // ---- sent back: the hot wallet signs, and that must never read as someone else holding its key
  const ret = await A('/tokens/return', { signature: sig });
  check(ret.status === 200 && ret.state === 'returned' && typeof ret.signature === 'string', 'the operator sends it back: ' + JSON.stringify(ret));
  check(amountOf(playerAta) === 1000_000000n && amountOf(houseAta) === 0n, 'the player has all 1,000 again and the hot wallet none: ' + [amountOf(playerAta), amountOf(houseAta)]);
  await A('/watch-deposits', {}); await sleep(500); await A('/watch-deposits', {});
  const ov1 = await A('/overview');
  check(!ov1.pause.withdrawals && !got.some((t) => /signed a transaction the server didn't make/.test(t)), 'the return is known as the server\'s own: no unknown-send alert, withdrawals not paused: ' + JSON.stringify(ov1.pause));
  check(!(await A('/reviews')).reviews.some((r) => r.kind === 'unknown_send'), 'and no unknown-send review');
  check((await A('/tokens')).tokens.length === 0 && (await A('/tokens?all=1')).tokens[0].status === 'returned' && ov1.tokens === 0, 'it reads as returned and leaves the open list');
  check(!(await A('/reviews')).reviews.some((r) => r.ref === sig), 'its review is resolved');
  check((await A('/tokens/return', { signature: sig })).status === 400, 'sending it back twice is refused');
  const au = (await A('/audit')).audit;
  check(au.some((x) => x.action === 'token.return' && x.target === sig) && au.some((x) => x.action === 'token.returned' && x.target === sig), 'both steps are in the audit');
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const w = await c.api('/api/withdraw', { lamports: 0.01 * SOL }).catch((e) => ({ error: String(e.message || e) }));
  check(!w.error && w.id, 'withdrawals still work: ' + JSON.stringify(w));

  // ---- a token from a wallet on the blocked wallets list is held, and can't be sent back from the tools
  await rpc.ctl({ airdrop: { address: bad.publicKey.toBase58(), lamports: 0.05 * SOL } });
  const badAta = ataOf(bad.publicKey); tokenAccount(badAta, bad.publicKey, 50_000000n);
  const sig2 = await sendToken(bad, badAta, 5_000000n);
  check(await until(async () => (await A('/tokens')).tokens.some((x) => x.signature === sig2)), 'the blocked wallet\'s token is found');
  const r2 = (await A('/tokens')).tokens.find((x) => x.signature === sig2);
  check(r2.status === 'frozen', 'and held: ' + r2.status);
  check(await until(() => got.some((t) => /5 of a token .*blocked wallets list: don't send it back before taking legal advice/.test(t)), 5000), 'the alert says to take legal advice first');
  const rr = await A('/tokens/return', { signature: sig2 });
  check(rr.status === 400 && /blocked wallets list/.test(rr.error), 'sending it back is refused: ' + JSON.stringify(rr));
  check(amountOf(badAta) === 45_000000n, 'nothing went back');
  const kept = await A('/tokens/resolve', { signature: sig2, action: 'kept', note: 'on legal advice' });
  check(kept.ok === true && (await A('/tokens')).tokens.length === 0, 'the operator can mark it handled');
  check((await A('/tokens/resolve', { signature: sig2, action: 'kept' })).status === 400, 'only once');
  srv.kill();
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `tokens: ${failed()} FAILED` : 'tokens: all checks passed');
process.exit(failed() ? 1 : 0);
