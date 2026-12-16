// SOL that reaches the hot wallet in a way other than a plain transfer, and a stolen key that only co-signs.
// The deposit watcher read only top-level System transfers and took a transaction as the house's own only when the
// hot wallet paid its fee or SOL left it. So:
//   - SOL sent from a smart wallet, a multisig vault or an app that sends in a bundle (a System transfer made inside
//     another program) was never seen: not credited, not set aside, no alert;
//   - a TransferWithSeed (SOL from an account derived from the player's key) was never seen either;
//   - SOL with no transfer at all (an account closed into the hot wallet, a program paying out) was never seen;
//   - someone holding the hot wallet's key who had another wallet pay the fee and had the hot wallet only co-sign
//     (approving a delegate on its token account, handing the account to another program) set off nothing.
// Now transfers inside programs and with seeds are read, the hot wallet's balance change is checked against them (the
// rest is set aside under the fee payer, never credited), and anything the hot wallet signed must be the server's own.
// On LiteSVM with the real System and SPL Token programs, behind test/lib/svm-rpc.mjs; the inner-transfer case also on
// a transaction read the way the RPC returns it.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { RpcChain } from '../lib/chain.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const ADM = 'inner-test-admin-' + 'i'.repeat(40);
const TOKEN = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const servers = [];
let rpc = null;
try {
  // ---- a System transfer made inside another program, read the way getTransaction returns it
  {
    const house = Keypair.generate(), vault = Keypair.generate().publicKey, signer = Keypair.generate();
    const wallet = new PublicKey('SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG'); // stands in for a smart wallet program
    const ix = new TransactionInstruction({ programId: wallet, data: Buffer.from([1, 2, 3]), keys: [
      { pubkey: signer.publicKey, isSigner: true, isWritable: true }, { pubkey: vault, isSigner: false, isWritable: true },
      { pubkey: house.publicKey, isSigner: false, isWritable: true }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }] });
    const tx = new Transaction({ feePayer: signer.publicKey, blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 9 }).add(ix);
    const msg = tx.compileMessage();
    const keys = msg.accountKeys.map((k) => k.toBase58()), at = (k) => keys.indexOf(k.toBase58());
    const t = Buffer.alloc(12); t.writeUInt32LE(2, 0); t.writeBigUInt64LE(700_000_000n, 4);
    const pre = keys.map(() => 5 * SOL), post = pre.slice();
    post[at(vault)] -= 700_000_000; post[at(house.publicKey)] += 700_000_000; post[0] -= 5000;
    const meta = { err: null, fee: 5000, preBalances: pre, postBalances: post, preTokenBalances: [], postTokenBalances: [], loadedAddresses: { writable: [], readonly: [] },
      innerInstructions: [{ index: 0, instructions: [{ programIdIndex: at(SystemProgram.programId), accounts: [at(vault), at(house.publicKey)], data: bs58.encode(t), stackHeight: 2 }] }] };
    const stubFor = (got) => ({ house, decodeTx: RpcChain.prototype.decodeTx, CFG: { depositCrossCheck: 0 }, rpc: { conns: [0], call: async () => got } });
    const stub = stubFor({ slot: 7, blockTime: 1, transaction: { message: msg }, meta });
    const tr = await RpcChain.prototype.readTransfers.call(stub, 'x');
    check(tr.transfers.length === 1 && tr.transfers[0].from === vault.toBase58() && tr.transfers[0].to === house.publicKey.toBase58() && tr.transfers[0].lamports === 700_000_000 && tr.transfers[0].inner,
      'a transfer made inside another program is read, from the account it left: ' + JSON.stringify(tr.transfers));
    check(tr.houseDelta === 700_000_000, 'the hot wallet\'s balance change is read too: ' + tr.houseDelta);
    check(tr.signers.length === 1 && tr.signers[0] === signer.publicKey.toBase58(), 'and who signed');
    const noInner = await RpcChain.prototype.readTransfers.call(stubFor({ slot: 7, transaction: { message: msg }, meta: { ...meta, innerInstructions: [] } }), 'x');
    check(noInner.transfers.length === 0 && noInner.houseDelta === 700_000_000, 'with no inner transfer listed, the balance change still shows SOL arrived');
  }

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
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', TOKEN_SCAN_MS: '0', DEV_ENDPOINTS: '1',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  const srv = await bootServer(env);
  const A = admin(srv.url, ADM);
  const kp = nacl.sign.keyPair();
  const c = apiClient(srv.url); await c.signIn(kp);
  const player = Keypair.fromSecretKey(kp.secretKey), P = player.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: P, lamports: 2 * SOL } });
  const send = async (payers, ...ixs) => {
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: payers[0].publicKey, blockhash, lastValidBlockHeight }).add(...ixs);
    tx.sign(...payers);
    return rpc.sendRaw(tx.serialize());
  };
  const look = async () => { await A('/watch-deposits', {}); await sleep(300); };
  const balance0 = (await c.api('/api/me')).balance;

  // ---- TransferWithSeed: SOL from an account derived from the player's key; the player signed, so it is theirs
  const seed = 'sol-dunk';
  const derived = await PublicKey.createWithSeed(player.publicKey, seed, SystemProgram.programId);
  await rpc.ctl({ airdrop: { address: derived.toBase58(), lamports: 1 * SOL } });
  const sSeed = await send([player], SystemProgram.transfer({ fromPubkey: derived, basePubkey: player.publicKey, toPubkey: house.publicKey, lamports: 0.4 * SOL, seed, programId: SystemProgram.programId }));
  check(rpc.balance(H) === 10.4 * SOL, 'the seed transfer landed: ' + rpc.balance(H));
  await look();
  check(await until(async () => (await c.api('/api/me')).balance === balance0 + 0.4 * SOL), 'the deposit watcher credits it to the player who signed');
  const conf = await c.api('/api/deposit/confirm', { signature: sSeed });
  check((await c.api('/api/me')).balance === balance0 + 0.4 * SOL, 'confirming it from the page too credits nothing twice: ' + JSON.stringify(conf));

  // ---- SOL with no transfer: a token account (empty of tokens, holding 0.5 SOL) closed into the hot wallet
  const mint = Keypair.generate().publicKey;
  const rent = (n) => Number(svm.minimumBalanceForRentExemption(BigInt(n)));
  const md = Buffer.alloc(82); md.writeBigUInt64LE(0n, 36); md[44] = 6; md[45] = 1;
  svm.setAccount(mint, { lamports: rent(82), data: md, owner: TOKEN, executable: false });
  const tokenAccount = (owner, lamports) => {
    const addr = Keypair.generate().publicKey, d = Buffer.alloc(165);
    mint.toBuffer().copy(d, 0); owner.toBuffer().copy(d, 32); d[108] = 1;
    svm.setAccount(addr, { lamports, data: d, owner: TOKEN, executable: false });
    return addr;
  };
  const closeInto = (acct, owner) => new TransactionInstruction({ programId: TOKEN, data: Buffer.from([9]), keys: [
    { pubkey: acct, isSigner: false, isWritable: true }, { pubkey: house.publicKey, isSigner: false, isWritable: true }, { pubkey: owner.publicKey, isSigner: true, isWritable: false }] });
  const acct = tokenAccount(player.publicKey, rent(165) + 0.5 * SOL);
  const n0 = got.length, h0 = rpc.balance(H);
  const sClose = await send([player], closeInto(acct, player));
  const arrived = rpc.balance(H) - h0;
  check(arrived === rent(165) + 0.5 * SOL, 'closing it moved its SOL into the hot wallet with no transfer: ' + arrived);
  await look();
  const um = async () => (await A('/reviews')).unmatched || [];
  check(await until(async () => (await um()).some((u) => u.signature === sClose)), 'it is set aside: ' + JSON.stringify(await um()));
  const row = (await um()).find((u) => u.signature === sClose);
  check(row && row.from_address === 'unexplained:' + P && Number(row.lamports) === arrived && /paid for by/.test(row.note || ''), 'under the fee payer, for the whole amount: ' + JSON.stringify(row));
  check((await c.api('/api/me')).balance === balance0 + 0.4 * SOL, 'and not credited, though the fee payer is a player: nobody can be sure whose it is');
  check((await A('/reviews')).reviews.some((r) => r.kind === 'unexplained_deposit' && r.ref === sClose && r.address === P), 'it waits in the reviews');
  check(await until(() => got.slice(n0).some((t) => /SOL reached the hot wallet in \w+ with no transfer the server can read .* paid for by \w+, most likely the sender\. .*unmatched \w+ unexplained:\w+ refunded\|ignore/.test(t)), 5000), 'the operator is told what to do: ' + JSON.stringify(got.slice(n0)));
  await look(); await look();
  check((await um()).filter((u) => u.signature === sClose).length === 1 && (await A('/reviews')).reviews.filter((r) => r.ref === sClose).length === 1, 'looking again sets nothing aside twice');
  check((await A('/unmatched/resolve', { signature: sClose, from: 'unexplained:' + P, action: 'credit' })).status === 400, 'it can\'t be credited as if it were a transfer from that wallet');
  check((await A('/unmatched/resolve', { signature: sClose, from: 'unexplained:' + P, action: 'refunded', note: 'sent back by hand' })).ok, 'it is marked done once handled');
  check(!(await um()).some((u) => u.signature === sClose), 'and leaves the list');

  // a tiny one (below the minimum deposit) is neither listed nor reviewed, just counted as dust
  const small = tokenAccount(player.publicKey, rent(165) + 1000);
  const sSmall = await send([player], closeInto(small, player));
  await look();
  check(!(await um()).some((u) => u.signature === sSmall) && !(await A('/reviews')).reviews.some((r) => r.ref === sSmall), 'dust from an account closed in isn\'t listed');

  // a plain deposit sets nothing aside
  const sPlain = await send([player], SystemProgram.transfer({ fromPubkey: player.publicKey, toPubkey: house.publicKey, lamports: 0.1 * SOL }));
  await look();
  check(await until(async () => (await c.api('/api/me')).balance === balance0 + 0.5 * SOL), 'a plain deposit is credited as before');
  check(!(await um()).some((u) => u.signature === sPlain), 'and nothing of it is set aside');
  const pausedBefore = (await A('/overview')).pause || {};
  check(!pausedBefore.withdrawals && !(await A('/reviews')).reviews.some((r) => r.kind === 'unknown_send'), 'none of this looks like someone else holding the key');

  // ---- a stolen key that only co-signs: another wallet pays, the hot wallet approves a delegate on its token account
  const thief = Keypair.generate();
  await rpc.ctl({ airdrop: { address: thief.publicKey.toBase58(), lamports: 1 * SOL } });
  const houseTok = tokenAccount(house.publicKey, rent(165));
  const ap = Buffer.alloc(9); ap[0] = 4; ap.writeBigUInt64LE(2n ** 64n - 1n, 1); // Approve: everything
  const n1 = got.length;
  const sApprove = await send([thief, house], new TransactionInstruction({ programId: TOKEN, data: ap, keys: [
    { pubkey: houseTok, isSigner: false, isWritable: true }, { pubkey: thief.publicKey, isSigner: false, isWritable: false }, { pubkey: house.publicKey, isSigner: true, isWritable: false }] }));
  check(Buffer.from(svm.getAccount(houseTok).data).readUInt32LE(72) === 1, 'the delegate is set on the hot wallet\'s token account');
  await look();
  check(await until(async () => !!((await A('/overview')).pause || {}).withdrawals), 'withdrawals pause, though another wallet paid the fee');
  check((await A('/reviews')).reviews.some((r) => r.kind === 'unknown_send' && r.ref === sApprove), 'it waits in the reviews as an unknown send');
  check(await until(() => got.slice(n1).some((t) => new RegExp(`signed a transaction the server didn't make: a transaction that ${thief.publicKey.toBase58()} paid for and the hot wallet co-signed \\(programs: Token\\)`).test(t)), 5000), 'and the operator hears who paid and what it touched: ' + JSON.stringify(got.slice(n1)));
  check(!(await um()).some((u) => u.signature === sApprove), 'nothing of it is set aside as a deposit');

  // the server's own sends still pass quietly: resume, withdraw, look
  await A('/pause', { withdrawals: false });
  const n2 = got.length;
  const w = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  const sent = async () => { await A('/reconcile', {}); return ((await c.api('/api/me')).withdrawals || []).find((x) => x.id === w.id && x.status === 'sent'); };
  check(await until(sent), 'a withdrawal goes out: ' + JSON.stringify(w));
  await look(); await look();
  check(!((await A('/overview')).pause || {}).withdrawals && !got.slice(n2).some((t) => /didn't make/.test(t)), 'and isn\'t taken for someone else\'s send');
  srv.kill();
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `inner: ${failed()} FAILED` : 'inner: all checks passed');
process.exit(failed() ? 1 : 0);
