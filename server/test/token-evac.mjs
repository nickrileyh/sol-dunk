// An evacuation (the hot wallet's key in someone else's hands) moved the SOL to the cold wallet but left behind the
// tokens players had sent by mistake and were waiting to get back: whoever held the key could take them at leisure.
// Now the evacuation hands the hot wallet's token accounts to the cold wallet too (SetAuthority, in a transaction of
// its own, so one that can't move never holds up the SOL), names any it can't move (frozen by the token's issuer), and
// leaves back that transaction's fee so the SOL evacuation still lands at the highest fee allowed. The token's record
// says it went to the cold wallet, and an automatic return is refused. Launch round 97, on LiteSVM with the real SPL
// Token program.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const ADM = 'token-evac-test-admin-' + 't'.repeat(40);
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const servers = [];
let rpc = null;
try {
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  rpc = await startSvmRpc();
  const svm = rpc.svm;
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  const vault = Keypair.generate(), V = vault.publicKey.toBase58();
  const env = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM, COLD_ADDRESS: V,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    // the highest compute-unit price allowed: an evacuation bids it, so the fees are as large as they can be
    PRIORITY_FEE_MICROLAMPORTS: '1000', PRIORITY_FEE_MAX_MICROLAMPORTS: '100000000',
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', TOKEN_SCAN_MS: '300', DEV_ENDPOINTS: '1',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  await rpc.ctl({ airdrop: { address: V, lamports: 1 * SOL } });

  // two tokens: one like USDC, and one whose issuer has frozen the hot wallet's account for it
  const rent = (n) => BigInt(svm.minimumBalanceForRentExemption(BigInt(n)));
  const newMint = () => {
    const m = Keypair.generate().publicKey;
    const d = Buffer.alloc(82); d.writeBigUInt64LE(10n ** 12n, 36); d[44] = 6; d[45] = 1;
    svm.setAccount(m, { lamports: Number(rent(82)), data: d, owner: TOKEN, executable: false });
    return m;
  };
  const mint = newMint(), mint2 = newMint();
  const tokenAccount = (addr, m, owner, amount, state = 1) => {
    const d = Buffer.alloc(165);
    m.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = state;
    svm.setAccount(addr, { lamports: Number(rent(165)), data: d, owner: TOKEN, executable: false });
  };
  const ataOf = (owner, m) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), m.toBuffer()], ATA)[0];
  const houseAta = ataOf(house.publicKey, mint), frozenAta = ataOf(house.publicKey, mint2);
  tokenAccount(houseAta, mint, house.publicKey, 0n);
  tokenAccount(frozenAta, mint2, house.publicKey, 0n);
  const ownerOf = (addr) => new PublicKey(Buffer.from(svm.getAccount(addr).data).subarray(32, 64)).toBase58();
  const amountOf = (addr) => Buffer.from(svm.getAccount(addr).data).readBigUInt64LE(64);

  const srv = await bootServer(env);
  const A = admin(srv.url, ADM);
  const kp = nacl.sign.keyPair();
  const c = apiClient(srv.url); await c.signIn(kp);
  const player = Keypair.fromSecretKey(kp.secretKey);
  await rpc.ctl({ airdrop: { address: player.publicKey.toBase58(), lamports: 0.05 * SOL } });
  const playerAta = ataOf(player.publicKey, mint);
  tokenAccount(playerAta, mint, player.publicKey, 1000_000000n);

  // ---- 25 of the token, sent by mistake, waiting to go back
  const data = Buffer.alloc(10); data[0] = 12; data.writeBigUInt64LE(25_000000n, 1); data[9] = 6;
  const bh0 = rpc.blockhash();
  const tx = new Transaction({ feePayer: player.publicKey, blockhash: bh0.blockhash, lastValidBlockHeight: bh0.lastValidBlockHeight }).add(new TransactionInstruction({ programId: TOKEN, data, keys: [
    { pubkey: playerAta, isSigner: false, isWritable: true }, { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: houseAta, isSigner: false, isWritable: true }, { pubkey: player.publicKey, isSigner: true, isWritable: false }] }));
  tx.sign(player);
  const sig = await rpc.sendRaw(tx.serialize());
  // and 7 of the other token, before its issuer froze the hot wallet's account for it
  const p2 = ataOf(player.publicKey, mint2);
  tokenAccount(p2, mint2, player.publicKey, 100_000000n);
  const d2 = Buffer.alloc(10); d2[0] = 12; d2.writeBigUInt64LE(7_000000n, 1); d2[9] = 6;
  const bh1 = rpc.blockhash();
  const tx2 = new Transaction({ feePayer: player.publicKey, blockhash: bh1.blockhash, lastValidBlockHeight: bh1.lastValidBlockHeight }).add(new TransactionInstruction({ programId: TOKEN, data: d2, keys: [
    { pubkey: p2, isSigner: false, isWritable: true }, { pubkey: mint2, isSigner: false, isWritable: false },
    { pubkey: frozenAta, isSigner: false, isWritable: true }, { pubkey: player.publicKey, isSigner: true, isWritable: false }] }));
  tx2.sign(player);
  await rpc.sendRaw(tx2.serialize());
  check(amountOf(frozenAta) === 7_000000n, 'the other token landed');
  { const a = svm.getAccount(frozenAta); const d = Buffer.from(a.data); d[108] = 2; svm.setAccount(frozenAta, { lamports: Number(a.lamports), data: d, owner: TOKEN, executable: false }); }
  check(await until(async () => (await A('/tokens')).tokens.some((x) => x.signature === sig && x.status === 'open')), 'the token is on record, waiting to go back');
  await until(async () => (await A('/tokens')).tokens.length === 2, 5000);

  // ---- the key is in someone else's hands: evacuate
  const vBefore = rpc.balance(V);
  const n0 = got.length;
  const ev = await A('/evacuate', { why: 'test: key stolen' });
  check(/^(sent|sending)$/.test(ev.status) && ev.lamports > 0, 'the SOL goes: ' + JSON.stringify(ev));
  check(ev.tokens && ev.tokens.moved === 1 && ev.tokens.left === 1 && typeof ev.tokens.signature === 'string', 'and one token account is handed to the cold wallet, one left: ' + JSON.stringify(ev.tokens));
  check(await until(() => ownerOf(houseAta) === V, 10000), 'the token account the player\'s 25 sit in now belongs to the cold wallet: ' + ownerOf(houseAta));
  check(amountOf(houseAta) === 25_000000n, 'with the 25 still in it');
  check(ownerOf(frozenAta) === H, 'the frozen one stays (it can\'t be moved)');
  for (let i = 0; i < 30 && rpc.balance(V) === vBefore; i++) { await A('/reconcile', {}); await sleep(150); }
  check(rpc.balance(V) > vBefore + 9 * SOL, 'the SOL landed in the cold wallet too, at the highest fee: ' + (rpc.balance(V) - vBefore));
  const left = rpc.balance(H);
  check(left >= Number(rent(0)) && left < 0.01 * SOL, 'the hot wallet keeps only its rent minimum and a little: ' + left);
  check(await until(() => got.slice(n0).some((t) => new RegExp(`1 token account\\(s\\) of the hot wallet are being handed to the cold wallet \\(${V}\\)`).test(t)), 5000), 'the operator is told the tokens went: ' + JSON.stringify(got.slice(n0)).slice(0, 600));
  check(got.slice(n0).some((t) => t.includes(frozenAta.toBase58() + ' frozen by its issuer') && /Move what they hold by hand/.test(t)), 'and which one couldn\'t go, and why');

  // ---- the token's record, and the server's own send
  const row = (await A('/tokens')).tokens.find((x) => x.signature === sig);
  check(row && row.status === 'evacuated' && /cold wallet/.test(row.note || ''), 'the record says it went to the cold wallet: ' + JSON.stringify(row));
  const ret = await A('/tokens/return', { signature: sig });
  check(ret.status === 400 && /cold wallet/.test(ret.error || ''), 'an automatic return is refused (the hot wallet no longer holds it): ' + JSON.stringify(ret));
  check((await A('/overview')).tokens >= 1, 'the overview still counts it as waiting');
  await A('/watch-deposits', {}); await sleep(500); await A('/watch-deposits', {});
  if (got.some((t) => /didn't make/.test(t))) console.log(got.filter((t) => /didn't make/.test(t)));
  check(!got.some((t) => /signed a transaction the server didn't make/.test(t)) && !(await A('/reviews')).reviews.some((r) => r.kind === 'unknown_send'), 'handing the tokens over reads as the server\'s own send, not a thief\'s');
  const res = await A('/tokens/resolve', { signature: sig, action: 'returned', note: 'sent back from the vault' });
  check(res.ok === true, 'once sent back from the cold wallet by hand, the operator marks it: ' + JSON.stringify(res));
  check((await A('/audit')).audit.some((x) => x.action === 'evacuate.tokens' && x.target === V), 'the audit records the hand-over');
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `token-evac: ${failed()} FAILED` : 'token-evac: all checks passed');
process.exit(failed() ? 1 : 0);
