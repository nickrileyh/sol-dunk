// A database restored from a backup onto the live server is behind the chain. A withdrawal still queued in the backup
// but sent after it would be signed and sent again, and a withdrawal asked for after the backup leaves that player's
// balance too high. Before signing anything, the server reads the hot wallet's transactions it has no record of: one
// that matches a waiting withdrawal (same wallet, same amount) marks it sent, so it isn't paid twice; any at all pause
// withdrawals and tell the operator what is left over (admin behind). A plain restart finds nothing and changes nothing.
// On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import pg from 'pg';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const ADM = 'restore-test-admin-' + 'r'.repeat(40);
const servers = [];
let rpc = null;
try {
  check(/BEHIND_SCAN must be/.test(loadConfig({ BEHIND_SCAN: '0' }).errors.join(' ')), 'BEHIND_SCAN of 0 is refused');

  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  rpc = await startSvmRpc();
  const house = Keypair.generate();
  const env = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', DEV_ENDPOINTS: '1', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 10 * SOL } });

  // ---- the live server: a player and a withdrawal that lands
  let srv = await bootServer(env);
  const D = srv.dbUrl, dataDir = srv.dataDir;
  let A = admin(srv.url, ADM);
  const kp = nacl.sign.keyPair();
  let c = apiClient(srv.url); await c.signIn(kp);
  const me = Keypair.fromSecretKey(kp.secretKey).publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: me, lamports: 0.01 * SOL } });
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const wOf = async (cl, id) => (await cl.api('/api/me')).withdrawals.find((x) => x.id === id) || {};
  const waitSent = async (cl, adm, id) => { for (let i = 0; i < 80; i++) { await adm('/reconcile', {}); const x = await wOf(cl, id); if (x.status === 'sent') return x; await sleep(150); } return null; };
  const w1 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  const s1 = await waitSent(c, A, w1.id);
  check(!!s1, 'a withdrawal lands');
  srv.kill(); await sleep(500);

  // ---- the "backup": a copy of the database taken while that withdrawal was still queued
  const base = D.replace(/\/[^/]+$/, '/postgres'), dname = D.split('/').pop(), bname = dname + '_bk';
  const admPg = new pg.Client({ connectionString: base }); await admPg.connect();
  for (let i = 0; ; i++) {
    try { await admPg.query(`create database ${bname} template ${dname}`); break; }
    catch (e) { if (i > 40 || !/being accessed/.test(e.message)) throw e; await sleep(250); }
  }
  await admPg.end();
  const B = D.replace(/\/[^/]+$/, '/' + bname);
  const bk = new pg.Client({ connectionString: B }); await bk.connect();
  await bk.query(`update withdrawals set status = 'queued', signature = null, sent_at = null, landed_slot = null, last_valid = null where id = $1`, [w1.id]);
  await bk.end();

  // ---- a plain restart of the live database finds nothing to say and pauses nothing
  srv = await bootServer(env, { dbUrl: D, dataDir });
  A = admin(srv.url, ADM); c = apiClient(srv.url); await c.signIn(kp);
  await sleep(1500);
  let ov = await A('/overview');
  check(ov.behind === null && !ov.pause.withdrawals, 'a plain restart: the database is up to date, nothing paused: ' + JSON.stringify([ov.behind, ov.pause]));
  // a second withdrawal, after the backup
  const w2 = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  const s2 = await waitSent(c, A, w2.id);
  check(!!s2, 'a second withdrawal lands');
  srv.kill(); await sleep(500);
  const paidBefore = rpc.balance(me);

  // ---- the backup restored: the queued withdrawal is matched, not sent again; the later one is left over
  const n0 = got.length;
  srv = await bootServer(env, { dbUrl: B, dataDir });
  A = admin(srv.url, ADM); c = apiClient(srv.url); await c.signIn(kp);
  check(await until(async () => !!(await A('/overview')).behind), 'the start check finds the database behind the chain');
  ov = await A('/overview');
  check(ov.behind.matched === 1 && ov.behind.unmatched === 1 && ov.pause.withdrawals === true, 'one send matched, one left over, withdrawals paused: ' + JSON.stringify([ov.behind, ov.pause, (await A('/behind')).behind]));
  const bh = (await A('/behind')).behind;
  check(bh.matched[0].signature === s1.signature && bh.matched[0].id === w1.id && bh.matched[0].lamports === 0.1 * SOL, 'the queued withdrawal is matched to the send that paid it: ' + JSON.stringify(bh.matched));
  check(bh.unmatched[0].signature === s2.signature && bh.unmatched[0].to === me && bh.unmatched[0].lamports === 0.2 * SOL && bh.unmatched[0].player === true, 'the later withdrawal is listed, to a player\'s wallet: ' + JSON.stringify(bh.unmatched));
  const r1 = await wOf(c, w1.id);
  check(r1.status === 'sent' && r1.signature === s1.signature, 'the queued withdrawal reads as sent, with the signature that paid it: ' + JSON.stringify([r1.status, r1.signature === s1.signature]));
  check(await until(() => got.slice(n0).some((t) => /The database is behind the chain: the hot wallet sent 2 transfer\(s\) it has no record of\. 1 matched .* Withdrawals are paused\. If you restored a backup, .*1 send\(s\) to players' wallets match nothing/.test(t)), 5000), 'the operator is told: ' + JSON.stringify(got.slice(n0)));
  await sleep(3000);
  await A('/reconcile', {});
  check(rpc.balance(me) === paidBefore, 'nothing was paid twice: ' + (rpc.balance(me) - paidBefore));
  check((await A('/audit')).audit.some((x) => x.action === 'behind.matched' && x.target === w1.id), 'the match is in the audit');

  // ---- the operator accounts for it and clears the note; withdrawals stay paused until resumed
  const dn = await A('/behind/done', {});
  ov = await A('/overview');
  check(dn.ok === true && ov.behind === null && ov.pause.withdrawals === true, 'clearing the note leaves withdrawals paused: ' + JSON.stringify([dn, ov.pause]));
  check((await A('/behind/done', {})).status === 400, 'clearing it twice is refused');
  check((await A('/audit')).audit.some((x) => x.action === 'behind.done'), 'and is in the audit');
  srv.kill();
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `restore: ${failed()} FAILED` : 'restore: all checks passed');
process.exit(failed() ? 1 : 0);
