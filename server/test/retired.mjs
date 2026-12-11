// After a hot wallet key change. Players' wallets remember the old address, so SOL keeps arriving there. With the old
// address in RETIRED_HOUSE_ADDRESSES the server finds it (the page's confirm, or the watcher) and sets it aside for the
// operator: never credited by itself, since whoever has a leaked old key could send their own SOL there, take it back
// and withdraw the credit. A database that ran with another hot wallet raises an alert until the old one is listed.
// On LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction, SystemProgram } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
let rpc = null;
try {
  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/is not a Solana address/.test(cfg({ RETIRED_HOUSE_ADDRESSES: 'not-an-address' }).errors.join(' ')), 'a retired address that is not an address is refused');
  const cold = Keypair.generate().publicKey.toBase58();
  check(/must not list COLD_ADDRESS/.test(cfg({ COLD_ADDRESS: cold, RETIRED_HOUSE_ADDRESSES: cold }).errors.join(' ')), 'so is the cold wallet');

  rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const ADM = 'retired-test-admin-' + 'k'.repeat(40);
  const h1 = Keypair.generate(), h2 = Keypair.generate();
  const H1 = h1.publicKey.toBase58(), H2 = h2.publicKey.toBase58();
  const env = (house, extra = {}) => ({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold, ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(8 * SOL), WITHDRAW_WAIT_MS: '2000', RESEND_GAP_MS: '300',
    WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '3000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`, ...extra
  });
  await rpc.ctl({ airdrop: { address: H1, lamports: 2 * SOL } });
  await rpc.ctl({ airdrop: { address: H2, lamports: 2 * SOL } });

  const player = async (base) => {
    const kp = nacl.sign.keyPair(), c = apiClient(base);
    const wallet = Keypair.fromSecretKey(kp.secretKey);
    await rpc.ctl({ airdrop: { address: wallet.publicKey.toBase58(), lamports: 5 * SOL } });
    await c.signIn(kp);
    return { c, kp, wallet, address: wallet.publicKey.toBase58() };
  };
  const send = async (fromKp, to, lamports) => {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    const tx = new Transaction({ feePayer: fromKp.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: fromKp.publicKey, toPubkey: new (await import('@solana/web3.js')).PublicKey(to), lamports }));
    tx.sign(fromKp);
    const sig = await conn.sendRawTransaction(tx.serialize());
    await sleep(150);
    return sig;
  };

  // ---- the first hot wallet: a deposit through the page
  const s1 = await bootServer(env(h1));
  const dbUrl = s1.dbUrl;
  const p = await player(s1.url);
  const prep = await p.c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  const t1 = Transaction.populate(Message.from(bs58.decode(prep.message))); t1.sign(p.wallet);
  const sig1 = await conn.sendRawTransaction(t1.serialize());
  await sleep(150);
  const d1 = await p.c.api('/api/deposit/confirm', { signature: sig1 });
  check(d1.status === 'credited' && d1.balance === 0.5 * SOL, 'with the first hot wallet a deposit is credited: ' + JSON.stringify([d1.status, d1.error]));
  check(!got.some((t) => /house|hot wallet is now/.test(t)), 'no key change yet');
  s1.kill();

  // ---- a new key, old address not listed: the operator is told
  const s2 = await bootServer(env(h2, { DATABASE_URL: dbUrl }));
  await sleep(300);
  check(got.some((t) => t.includes(`The hot wallet is now ${H2}, but this database also ran with ${H1}`) && /RETIRED_HOUSE_ADDRESSES/.test(t)), 'a database that ran with another hot wallet raises an alert naming it: ' + JSON.stringify(got));
  p.c = apiClient(s2.url); await p.c.signIn(p.kp);
  const late = await send(p.wallet, H1, 0.3 * SOL); // from the wallet's recent recipients
  const c2 = await p.c.api('/api/deposit/confirm', { signature: late });
  check(c2.status === 400 && /No transfer/.test(c2.error || ''), 'without the setting, SOL sent to the old address is not found: ' + JSON.stringify(c2));
  s2.kill();

  // ---- RETIRED_HOUSE_ADDRESSES set
  got.length = 0;
  const s3 = await bootServer(env(h2, { DATABASE_URL: dbUrl, RETIRED_HOUSE_ADDRESSES: H1 }));
  const A = admin(s3.url, ADM);
  await sleep(300);
  check(!got.some((t) => /hot wallet is now/.test(t)), 'once the old address is listed, no alert');
  p.c = apiClient(s3.url); await p.c.signIn(p.kp);
  const c3 = await p.c.api('/api/deposit/confirm', { signature: late });
  check(c3.status === 'held' && /old address of the house wallet/.test(c3.message || '') && /no need to send it again/.test(c3.message), 'the page\'s confirm finds it and says it is set aside: ' + JSON.stringify(c3));
  check((await p.c.api('/api/me')).balance === 0.5 * SOL, 'it is not credited by itself');
  let rv = await A('/reviews');
  const um = rv.unmatched.find((x) => x.signature === late);
  check(um && um.from_address === p.address && Number(um.lamports) === 0.3 * SOL && um.note === 'sent to the retired hot wallet ' + H1, 'it waits for the operator, noted as sent to the retired wallet: ' + JSON.stringify(um));
  check(rv.reviews.some((x) => x.kind === 'retired_house_deposit' && x.ref === late), 'with a review');
  await sleep(200);
  check(got.some((t) => t.includes('a hot wallet the server no longer uses') && t.includes(late)), 'and an alert: ' + JSON.stringify(got));
  const again = await p.c.api('/api/deposit/confirm', { signature: late });
  check(again.status === 'held' && (await A('/reviews')).unmatched.filter((x) => x.signature === late).length === 1, 'confirming it twice says the same and sets nothing aside twice');

  // the watcher finds one nobody confirmed, and leaves alone what it already knows
  const q = await player(s3.url);
  const quiet = await send(q.wallet, H1, 0.2 * SOL);
  const before = got.length;
  await A('/watch-deposits', {});
  rv = await A('/reviews');
  check(rv.unmatched.some((x) => x.signature === quiet && x.from_address === q.address), 'the watcher finds SOL sent to the old address that nobody confirmed');
  check(!rv.unmatched.some((x) => x.signature === sig1), 'the deposit credited before the key change is left alone');
  check(rv.unmatched.filter((x) => x.signature === late).length === 1, 'and the one already set aside is not set aside again');
  // the operator moves what's left in the old wallet to the new one: not a deposit
  const move = await send(h1, H2, 1 * SOL);
  await A('/watch-deposits', {});
  rv = await A('/reviews');
  check(!rv.unmatched.some((x) => x.signature === move) && !got.slice(before).some((t) => t.includes(move)), 'moving the old wallet\'s SOL to the new one is no deposit and no alert');
  await A('/watch-deposits', {});
  check((await A('/reviews')).unmatched.filter((x) => x.signature === quiet).length === 1, 'looking again changes nothing');

  // the operator credits it
  const cr = await A('/unmatched/resolve', { signature: late, from: p.address, action: 'credit', note: 'sent to the old hot wallet' });
  check(cr.ok && (await p.c.api('/api/me')).balance === 0.8 * SOL, 'the operator credits it: ' + JSON.stringify(cr));
  s3.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
if (rpc) rpc.close();
for (const s of servers) s.close();
await stopAll();
if (failed() || process.exitCode) { console.log(`retired: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('retired: all checks passed');
