// Wallet screening. A wallet on the blocked wallets list (BLOCKED_WALLETS_FILE, re-read while the server runs) can't
// sign in or use a session it has, its withdrawals are held instead of sent, and SOL it sends is frozen: neither
// credited nor offered to send back. The operator hears about each, and a file that can't be read keeps the last
// list. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, SystemProgram, Transaction, PublicKey } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { parseList, BLOCKED_TEXT } from '../lib/screen.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-'));
try {
  // ---- the list
  const a1 = Keypair.generate().publicKey.toBase58(), a2 = Keypair.generate().publicKey.toBase58();
  const pl = parseList(`# sanctioned wallets\n${a1}\n\n  ${a2}   # with a note\nnot-an-address\n${a1}\n`);
  check(pl.set.size === 2 && pl.set.has(a1) && pl.set.has(a2) && pl.skipped === 1, 'one address a line, comments and blank lines skipped, junk counted: ' + JSON.stringify([pl.set.size, pl.skipped]));

  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/is not a Solana address/.test(cfg({ BLOCKED_WALLETS: 'nope' }).errors.join(' ')), 'BLOCKED_WALLETS with a bad address is refused');
  check(/can't be read/.test(cfg({ BLOCKED_WALLETS_FILE: path.join(dir, 'missing.txt') }).errors.join(' ')), 'a BLOCKED_WALLETS_FILE that isn\'t there is refused');
  check(/at least 1000/.test(cfg({ BLOCKED_WALLETS_RELOAD_MS: '10' }).errors.join(' ')), 'a reload under a second is refused');
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(/BLOCKED_WALLETS_FILE is not set/.test(loadConfig(main).warnings.join(' ')), 'on mainnet, no screening list is warned about');
  check(!/BLOCKED_WALLETS_FILE is not set/.test(loadConfig({ ...main, BLOCKED_WALLETS: a1 }).warnings.join(' ')), 'and not once one is set');

  // ---- on the chain
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const waitFor = async (re, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) { const m = got.find((x) => re.test(x)); if (m) return m; } return null; };

  const rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), cold = Keypair.generate();
  const bad = nacl.sign.keyPair(), badKp = Keypair.fromSecretKey(bad.secretKey), badAddr = badKp.publicKey.toBase58();
  const file = path.join(dir, 'blocked.txt');
  fs.writeFileSync(file, `# test list\n${badAddr}\n`);
  const ADM = 'blocked-test-admin-' + 'k'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADM, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(4 * SOL),
    WITHDRAW_WAIT_MS: '1000', WATCH_DEPOSITS: '0', DEV_ENDPOINTS: '1',
    BLOCKED_WALLETS_FILE: file, BLOCKED_WALLETS_RELOAD_MS: '1000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  });
  const A = admin(srv.url, ADM);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  await rpc.ctl({ airdrop: { address: badAddr, lamports: 1 * SOL } });

  // a blocked wallet can't sign in
  const b = apiClient(srv.url);
  let err = null; try { await b.signIn(bad); } catch (e) { err = e.message; }
  const nonce = await fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: badAddr }) });
  check(nonce.status === 403 && (await nonce.json()).error === BLOCKED_TEXT, 'a blocked wallet can\'t start a sign-in: ' + nonce.status + ' ' + err);

  // SOL it sends anyway is frozen, not credited and not offered back
  const { blockhash } = await conn.getLatestBlockhash();
  const t1 = new Transaction({ feePayer: badKp.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: badKp.publicKey, toPubkey: house.publicKey, lamports: 0.3 * SOL }));
  t1.sign(badKp);
  const sig = await conn.sendRawTransaction(t1.serialize());
  await sleep(200);
  await A('/watch-deposits', {});
  const rv = await A('/reviews');
  check(rv.frozen.length === 1 && rv.frozen[0].signature === sig && Number(rv.frozen[0].lamports) === 0.3 * SOL && rv.unmatched.length === 0, 'its deposit is frozen, not set aside to credit or send back: ' + JSON.stringify([rv.frozen.length, rv.unmatched.length]));
  check(rv.reviews.some((x) => x.kind === 'blocked_wallet_deposit' && x.ref === sig), 'and waits in the reviews');
  const res = await A('/unmatched/resolve', { signature: sig, from: badAddr, action: 'refunded' }).catch((e) => e);
  check(/Already frozen/.test(JSON.stringify(res)), 'the usual "send it back" can\'t be used on it: ' + JSON.stringify(res).slice(0, 100));
  check((await A('/overview')).counts.frozen === 1, 'the overview counts it');
  check(!!(await waitFor(/a wallet on the blocked wallets list .* It is frozen: not credited\. Don't send it back/)), 'the operator hears it: ' + JSON.stringify(got));

  // a player with SOL and a withdrawal on its way is put on the list
  const p = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(p);
  const pAddr = Keypair.fromSecretKey(p.secretKey).publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: pAddr, lamports: 0.01 * SOL } });
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  await A('/pause', { withdrawals: true });
  const w = await c.api('/api/withdraw', { lamports: 0.4 * SOL });
  check(w.status === 'queued', 'a withdrawal waits while withdrawals are paused: ' + w.status);
  fs.appendFileSync(file, pAddr + '\n');
  const rl = await A('/blocked-wallets/reload', {});
  check(rl.size === 2 && rl.added === 1, 'the operator re-reads the file at once: ' + JSON.stringify(rl));
  const me = await fetch(srv.url + '/api/me', { headers: { authorization: 'Bearer ' + c.token } });
  check(me.status === 403, 'the session it already had stops working: ' + me.status);
  const chainBefore = rpc.balance(pAddr);
  await A('/pause', { withdrawals: false });
  await A('/reconcile', {});
  const u = await A('/users/' + pAddr);
  const held = (await A('/reviews')).withdrawals.find((x) => x.id === w.id);
  check(held && held.status === 'review' && held.error === 'blocked wallet' && rpc.balance(pAddr) === chainBefore, 'its withdrawal is held, not sent: ' + JSON.stringify(held && [held.status, held.error]));
  check(u.blocked === true && u.money.totalLamports === 1 * SOL, 'the player view says it is blocked, with its SOL still on the books');
  const ap = await A(`/withdrawals/${w.id}/approve`, {}).catch((e) => e);
  check(/blocked wallets list, so it can’t be paid out/.test(JSON.stringify(ap)) && rpc.balance(pAddr) === chainBefore, 'and an operator can\'t approve it by mistake');
  check(!!(await waitFor(/was held instead of sent/)), 'the operator hears the withdrawal was held');
  check(!!(await waitFor(/An account on the blocked wallets list holds 0\.6 SOL with 0\.4 SOL of withdrawals waiting/)), 'and that an account on the list holds SOL: ' + JSON.stringify(got.slice(-3)));

  // the file breaks: the last list stays
  fs.unlinkSync(file);
  const br = await A('/blocked-wallets/reload', {}).catch((e) => e);
  check(/still using the last list \(2 addresses\)/.test(JSON.stringify(br)), 'a file that can\'t be read keeps the last list: ' + JSON.stringify(br).slice(0, 120));
  const n2 = await fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: badAddr }) });
  check(n2.status === 403, 'so the wallet stays blocked');
  check(!!(await waitFor(/Couldn't read BLOCKED_WALLETS_FILE/)), 'and the operator hears it');

  // taken off the list (the operator's decision): the account works again
  fs.writeFileSync(file, `${badAddr}\n`);
  await A('/blocked-wallets/reload', {});
  const me2 = await c.api('/api/me');
  check(me2.balance === 0.6 * SOL, 'a wallet taken off the list can use its account again');
  const pool = new (await import('pg')).default.Pool({ connectionString: srv.dbUrl }); pool.on('error', () => {});
  const au = (await pool.query(`select count(*)::int as n from audit where action = 'blocked-wallets.reload'`)).rows[0].n;
  check(au === 3, 'each reload is in the audit log: ' + au);
  await pool.end();
  srv.kill(); rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
fs.rmSync(dir, { recursive: true, force: true });
await stopAll();
if (failed()) { console.log(`blocked wallets: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('blocked wallets: all checks passed');
