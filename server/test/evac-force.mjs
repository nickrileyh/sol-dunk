// Round 98 made an evacuated hot wallet's key stay paused for deposits and withdrawals unless an admin forces a
// resume. With two or more admins, that force was still one person's: one stolen admin token could turn deposits back
// on into a wallet whose key someone else holds. Now, with two admins, a forced resume on an evacuated key is only a
// request until a different admin confirms it, like a big credit by hand. Launch round 99, on LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9;
const servers = [];
let rpc = null;
try {
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  rpc = await startSvmRpc();
  const vault = Keypair.generate(), V = vault.publicKey.toBase58();
  const base = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, COLD_ADDRESS: V,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: V, lamports: 1 * SOL } });
  let r;
  // ---- with two admins, forcing a resume on the evacuated key takes both
  const T = (x) => 'evac-pause-two-' + x.repeat(40);
  const house2 = Keypair.generate(), H2 = house2.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: H2, lamports: 3 * SOL } });
  const two = await bootServer({ ...base, ADMIN_TOKENS: `alice=${T('a')},bob=${T('b')}`, HOUSE_SECRET: bs58.encode(house2.secretKey) });
  const alice = admin(two.url, T('a')), bob = admin(two.url, T('b'));
  const ev2 = await alice('/evacuate', { why: 'test: two admins' });
  check(/^(queued|sent|sending)$/.test(ev2.status), 'the evacuation is under way: ' + JSON.stringify(ev2).slice(0, 160));
  r = await alice('/pause', { deposits: false, withdrawals: false, force: true });
  check(r.pending === true && r.approval > 0, 'forced by one admin, it is only a request: ' + JSON.stringify(r).slice(0, 200));
  let p2 = (await bob('/overview')).pause;
  check(p2.deposits === true && p2.withdrawals === true, 'deposits and withdrawals stay paused meanwhile: ' + JSON.stringify(p2));
  const self = await alice('/pause', { deposits: false, withdrawals: false, force: true, approval: r.approval });
  check(self.status === 403, 'the admin who asked can\'t confirm it: ' + JSON.stringify(self).slice(0, 160));
  const ok = await bob('/pause', { deposits: false, withdrawals: false, force: true, approval: r.approval });
  check(ok.pause && ok.pause.deposits === false && ok.pause.withdrawals === false, 'a second admin confirms it, and both resume: ' + JSON.stringify(ok).slice(0, 200));
  r = await alice('/pause', { play: true });
  check(r.pause && r.pause.play === true, 'other switches still take one admin');
  await new Promise((res) => setTimeout(res, 300));
  check(got.some((t) => /alice asks to pause force/.test(t)), 'the alert channel hears the request: ' + JSON.stringify(got.filter((t) => /asks/.test(t))).slice(0, 200));
} catch (e) {
  console.error(e);
  check(false, 'evac-force test threw: ' + (e && e.message));
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
if (failed()) { console.log(`\nevac-force: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\nevac-force: all checks passed');
