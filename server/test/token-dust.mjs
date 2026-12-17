// Security round 195: USDC and USDT dust from strangers. Round 149 stopped a stranger burying the operator with spam
// tokens (no review or alert each), but kept every arrival of a token with real value (USDC, USDT) apart, since it may
// be a player's sent from an exchange. So 0.000001 USDC, sent 30 times by a wallet that never signed in, still made 30
// reviews and 30 alerts, for a network fee apiece. Now a stablecoin arrival under 1 whole token from a stranger is
// recorded with no review or alert of its own, like spam; 1 token or more, or anything from a player, is reported as before.
// (setup from token-gap.mjs) Security round 193: the token watcher read at most 500 new transactions per token account in one look (5 pages of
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
  const srv = await bootServer(env);
  const A = admin(srv.url, ADM);
  const pg = (await import('pg')).default, pool = new pg.Pool({ connectionString: srv.dbUrl }); pool.on('error', () => {});
  const reviews = async () => Number((await pool.query(`select count(*)::int as n from reviews where kind = 'token_deposit'`)).rows[0].n);
  const onRecord = async (sig) => Number((await pool.query(`select count(*)::int as n from token_deposits where signature = $1`, [sig])).rows[0].n) > 0;
  // a stranger sends 30 arrivals of 0.000001 USDC to the hot wallet's USDC account
  const n0 = got.length, r0 = await reviews(), sigs = [];
  for (let i = 0; i < 30; i++) { sigs.push(await sendToken(spammer, sU, 1n)); await sleep(20); }
  check(await until(async () => { for (const s of sigs) if (!(await onRecord(s))) return false; return true; }, 30000), 'every USDC dust arrival is still on record (support can find one)');
  await sleep(1500);
  const al = got.slice(n0).filter((t) => /token/i.test(String(t)) && !/Operator token/.test(String(t))), rv = (await reviews()) - r0;
  console.log('  USDC dust from a stranger: alerts', al.length, 'reviews', rv);
  check(al.length <= 1, '30 arrivals of 0.000001 USDC from a stranger send the operator at most one alert: ' + al.length);
  check(rv === 0, 'and add no review each: ' + rv);
  // a stranger's real USDC still gets its own review and alert (it may be a player's, sent from an exchange)
  const n1 = got.length, r1 = await reviews();
  const real = await sendToken(player, pU, 40_000000n);
  check(await until(() => onRecord(real), 30000), 'a stranger\'s 40 USDC is on record');
  check(await until(() => got.slice(n1).some((t) => /40 of a token/.test(String(t)) && String(t).includes(real)), 5000) && (await reviews()) - r1 === 1, 'and gets its own alert and review');
  srv.kill();
  await pool.end();
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `token dust: ${failed()} FAILED` : 'token dust: all checks passed');
process.exit(failed() ? 1 : 0);
