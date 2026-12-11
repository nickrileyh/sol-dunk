// The launch ceilings on players' money. BALANCE_MAX_LAMPORTS caps how far a deposit may take one balance, and
// PLAYER_FUNDS_MAX_LAMPORTS turns deposits away while everything owed to players is at its limit, so a new game holds
// no more of other people's SOL than its operator planned for. Winnings may still take a balance past the cap, and a
// deposit that arrives anyway (sent straight from the wallet) is credited, never kept, with an alert. On LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction, SystemProgram } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
try {
  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/BALANCE_MAX_LAMPORTS must be at least MIN_DEPOSIT_LAMPORTS/.test(cfg({ BALANCE_MAX_LAMPORTS: '1000' }).errors.join(' ')), 'a balance cap under the minimum deposit is refused');
  check(/PLAYER_FUNDS_MAX_LAMPORTS must be at least/.test(cfg({ PLAYER_FUNDS_MAX_LAMPORTS: '5' }).errors.join(' ')), 'so is a total cap under it');
  check(!cfg({}).errors.length && cfg({}).CFG.balanceMax === 0 && cfg({}).CFG.fundsMax === 0, 'by default there is no cap');
  const beta = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ACCESS: 'allowlist' };
  check(/closed beta with no PLAYER_FUNDS_MAX_LAMPORTS/.test(loadConfig(beta).warnings.join(' ')), 'a mainnet closed beta with no ceiling is warned about');
  check(!/closed beta with no PLAYER_FUNDS_MAX_LAMPORTS/.test(loadConfig({ ...beta, PLAYER_FUNDS_MAX_LAMPORTS: String(100 * SOL) }).warnings.join(' ')), 'and not once one is set');

  // ---- on the chain
  const rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const house = Keypair.generate(), cold = Keypair.generate();
  const ADM = 'caps-test-admin-' + 'k'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(), ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(8 * SOL), WITHDRAW_WAIT_MS: '2000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0',
    BALANCE_MAX_LAMPORTS: String(1 * SOL), PLAYER_FUNDS_MAX_LAMPORTS: String(2.5 * SOL), ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  });
  const A = admin(srv.url, ADM);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });

  const player = async () => {
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url);
    const wallet = Keypair.fromSecretKey(kp.secretKey);
    await rpc.ctl({ airdrop: { address: wallet.publicKey.toBase58(), lamports: 5 * SOL } });
    await c.signIn(kp);
    return { c, wallet, address: wallet.publicKey.toBase58() };
  };
  // what the wallet does with the server's deposit message: sign it, send it, and the page confirms it
  const deposit = async (p, lamports) => {
    const prep = await p.c.api('/api/deposit/prepare', { lamports });
    if (!prep.message) return prep;
    const tx = Transaction.populate(Message.from(bs58.decode(prep.message)));
    tx.sign(p.wallet);
    const signature = await conn.sendRawTransaction(tx.serialize());
    await sleep(100);
    return p.c.api('/api/deposit/confirm', { signature });
  };
  // SOL sent straight from the wallet, past the page, then reported
  const direct = async (p, lamports) => {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    const tx = new Transaction({ feePayer: p.wallet.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: p.wallet.publicKey, toPubkey: house.publicKey, lamports }));
    tx.sign(p.wallet);
    const signature = await conn.sendRawTransaction(tx.serialize());
    await sleep(100);
    return p.c.api('/api/deposit/confirm', { signature });
  };
  const bal = async (p) => (await p.c.api('/api/me')).balance;

  const a = await player();
  const d1 = await deposit(a, 0.6 * SOL);
  check(d1.status === 'credited' && d1.balance === 0.6 * SOL, 'under the cap a deposit is credited: ' + JSON.stringify([d1.status, d1.error, d1.balance]));
  const over = await a.c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(over.status === 400 && /topped up to 1 SOL, so you can deposit up to 0\.4 SOL/.test(over.error || ''), 'one that would take the balance past BALANCE_MAX is turned away, saying how much fits: ' + JSON.stringify(over));
  const d2 = await deposit(a, 0.4 * SOL);
  check(d2.status === 'credited' && d2.balance === 1 * SOL, 'and exactly up to the cap is fine');
  const full = await a.c.api('/api/deposit/prepare', { lamports: 0.01 * SOL });
  check(full.status === 400 && /yours is 1 SOL, so deposits are off until it is lower/.test(full.error || ''), 'at the cap, deposits are off: ' + JSON.stringify(full));
  check(!got.some((t) => /BALANCE_MAX/.test(t)), 'nothing to alert about yet');

  const d3 = await direct(a, 0.2 * SOL);
  check(d3.status === 'credited' && d3.balance === 1.2 * SOL, 'SOL sent straight from the wallet past the cap is still credited (it is the player\'s): ' + JSON.stringify([d3.status, d3.error, d3.balance]));
  await sleep(300);
  check(got.some((t) => /over BALANCE_MAX_LAMPORTS/.test(t) && t.includes(a.address)), 'and the operator hears it: ' + JSON.stringify(got));

  const b = await player();
  check((await deposit(b, 1 * SOL)).status === 'credited', 'a second player deposits 1 SOL (2.2 SOL owed in all)');
  const c = await player();
  const tooMuch = await c.c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(tooMuch.status === 400 && /Deposits are full for now/.test(tooMuch.error || '') && !/2\.2|2\.5/.test(tooMuch.error), 'past PLAYER_FUNDS_MAX deposits are full, without saying the house\'s total: ' + JSON.stringify(tooMuch));
  const fits = await deposit(c, 0.3 * SOL);
  check(fits.status === 'credited', 'one that takes the total exactly to the cap is fine: ' + JSON.stringify([fits.status, fits.error]));
  check((await c.c.api('/api/deposit/prepare', { lamports: 0.01 * SOL })).status === 400, 'then even the smallest is turned away');
  const d4 = await direct(c, 0.1 * SOL);
  await sleep(300);
  check(d4.status === 'credited' && got.some((t) => /over PLAYER_FUNDS_MAX_LAMPORTS/.test(t)), 'one that arrives anyway is credited, and the operator hears the total is over: ' + JSON.stringify([d4.status, got.filter((t) => /FUNDS/.test(t))]));

  // a withdrawal makes room again
  const w = await a.c.api('/api/withdraw', { lamports: 0.7 * SOL });
  let sent = null;
  for (let i = 0; i < 60 && !sent; i++) { await A('/reconcile', {}); const x = ((await a.c.api('/api/me')).withdrawals || []).find((y) => y.id === w.id); if (x && x.status === 'sent') sent = x; else await sleep(150); }
  check(!!sent && await bal(a) === 0.5 * SOL, 'the first player withdraws 0.7 SOL: ' + JSON.stringify(w).slice(0, 160));
  const again = await deposit(a, 0.3 * SOL);
  check(again.status === 'credited' && again.balance === 0.8 * SOL, 'after a withdrawal there is room again, under both caps: ' + JSON.stringify([again.status, again.error]));
  srv.kill(); rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`caps: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('caps: all checks passed');
