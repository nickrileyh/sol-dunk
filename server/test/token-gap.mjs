// Security round 193: the token watcher read at most 500 new transactions per token account in one look (5 pages of
// 100), then moved its cursor to the newest. If more than that reached one of the hot wallet's token accounts between
// two looks, the older ones were never read: a player's USDC sent by mistake had no record, no review and no alert,
// so support found nothing. A stranger could do it on purpose with 501 tiny transfers of the same token (about 0.003
// SOL in fees), or it could happen in a busy hour. Now the older ones are kept as a gap and read in later looks, as the
// deposit watcher does, with an alert that the account was flooded.
// On LiteSVM with the real SPL Token program, behind test/lib/svm-rpc.mjs.
import http from 'node:http';
import bs58 from 'bs58';
import { Keypair, PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const ADM = 'token-gap-test-admin-' + 't'.repeat(40);
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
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
  const env = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', TOKEN_SCAN_MS: '300', DEV_ENDPOINTS: '1',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  const rent = (n) => BigInt(svm.minimumBalanceForRentExemption(BigInt(n)));
  const md = Buffer.alloc(82); md.writeUInt32LE(0, 0); md.writeBigUInt64LE(10n ** 12n, 36); md[44] = 6; md[45] = 1;
  svm.setAccount(USDC, { lamports: Number(rent(82)), data: md, owner: TOKEN, executable: false });
  const tokenAccount = (addr, owner, amount) => {
    const d = Buffer.alloc(165);
    USDC.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d.writeBigUInt64LE(amount, 64); d[108] = 1;
    svm.setAccount(addr, { lamports: Number(rent(165)), data: d, owner: TOKEN, executable: false });
  };
  const ataOf = (owner) => PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN.toBuffer(), USDC.toBuffer()], ATA)[0];
  const hU = ataOf(house.publicKey); tokenAccount(hU, house.publicKey, 0n);
  const sendToken = async (from, fromAcct, amount) => {
    const data = Buffer.alloc(10); data[0] = 12; data.writeBigUInt64LE(amount, 1); data[9] = 6;
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: from.publicKey, blockhash, lastValidBlockHeight }).add(new TransactionInstruction({ programId: TOKEN, data, keys: [
      { pubkey: fromAcct, isSigner: false, isWritable: true }, { pubkey: USDC, isSigner: false, isWritable: false },
      { pubkey: hU, isSigner: false, isWritable: true }, { pubkey: from.publicKey, isSigner: true, isWritable: false }] }));
    tx.sign(from);
    return rpc.sendRaw(tx.serialize());
  };
  const player = Keypair.generate(), spammer = Keypair.generate();
  for (const k of [player, spammer]) await rpc.ctl({ airdrop: { address: k.publicKey.toBase58(), lamports: 1 * SOL } });
  const pU = ataOf(player.publicKey), sU = ataOf(spammer.publicKey);
  tokenAccount(pU, player.publicKey, 100_000000n); tokenAccount(sU, spammer.publicKey, 100_000000n);

  // a first arrival, read by the watcher, so it has a place to start from
  let srv = await bootServer(env);
  let A = admin(srv.url, ADM);
  const first = await sendToken(spammer, sU, 1_000000n);
  check(await until(async () => (await A('/tokens')).tokens.some((x) => x.signature === first), 30000), 'the first arrival is on record');
  const dbUrl = srv.dbUrl;
  srv.kill(); await sleep(500);

  // while the server is down (or between two looks): a player's 25 USDC, then 510 tiny transfers from a stranger
  const real = await sendToken(player, pU, 25_000000n);
  for (let i = 0; i < 510; i++) await sendToken(spammer, sU, BigInt(1 + i));
  const n0 = got.length;
  srv = await bootServer(env, { dbUrl });
  A = admin(srv.url, ADM);
  const pg = (await import('pg')).default, pool = new pg.Pool({ connectionString: dbUrl }); pool.on('error', () => {});
  const onRecord = async (sig) => Number((await pool.query(`select count(*)::int as n from token_deposits where signature = $1`, [sig])).rows[0].n) > 0;
  const rows = async () => Number((await pool.query(`select count(*)::int as n from token_deposits`)).rows[0].n);
  // the admin list shows the newest 200, so the record itself is looked up
  const found = await until(() => onRecord(real), 30000);
  check(found, 'the player\'s 25 USDC, sent before a flood of 510 tiny transfers, is on record (support can find it)');
  check(got.slice(n0).some((t) => /25 of a token/.test(String(t)) && String(t).includes(real)), 'and the operator was told about it');
  check(got.slice(n0).some((t) => /token account/.test(String(t)) && /spamming|flood/i.test(String(t))), 'and that the token account was flooded');
  console.log('  arrivals on record after the flood:', await rows(), 'of 512; player found:', found);
  srv.kill();
  await pool.end();
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `token gap: ${failed()} FAILED` : 'token gap: all checks passed');
process.exit(failed() ? 1 : 0);
