// An evacuation (the hot wallet's key in someone else's hands) paused withdrawals but not deposits: players went on
// sending new SOL to the very address whose key the thief holds, the server credited it, and the thief could take it.
// And nothing stopped an operator from resuming withdrawals or deposits on that same key, the runbook's "make a new
// key first" being the only guard. Now an evacuation (and an unknown send, which pauses on its own) pauses deposits
// too, and resuming either while the server still runs on an evacuated key is refused unless the operator forces it,
// which the audit and the alert channel record. Under a new key both resume as usual. Launch round 98, on LiteSVM.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ADM = 'evac-pause-test-admin-' + 'p'.repeat(40);
const servers = [];
let rpc = null;
try {
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  rpc = await startSvmRpc();
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  const vault = Keypair.generate(), V = vault.publicKey.toBase58();
  const base = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, ADMIN_TOKEN: ADM, COLD_ADDRESS: V,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0',
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  await rpc.ctl({ airdrop: { address: V, lamports: 1 * SOL } });

  let srv = await bootServer({ ...base, HOUSE_SECRET: bs58.encode(house.secretKey) });
  const { dbUrl, dataDir } = srv;
  let A = admin(srv.url, ADM);
  let c = apiClient(srv.url);
  const kp = nacl.sign.keyPair();
  await c.signIn(kp);
  let d = await c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(d.status === 200 && !!d.message, 'before: a deposit can be started: ' + JSON.stringify(d).slice(0, 160));

  // ---- the evacuation pauses deposits as well as withdrawals
  const ev = await A('/evacuate', { why: 'test: key exposed' });
  check(/^(sent|sending)$/.test(ev.status), 'the evacuation goes out: ' + JSON.stringify(ev).slice(0, 200));
  let ov = await A('/overview');
  check(ov.pause.withdrawals === true, 'withdrawals are paused');
  check(ov.pause.deposits === true, 'deposits are paused too: ' + JSON.stringify(ov.pause));
  check(ov.pause.play !== true, 'play carries on (balances are in the database, not the key)');
  await sleep(2200); // past the server's 2 s pause cache
  d = await c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(d.status === 503 && d.code === 'paused', 'a player can no longer start a deposit to the exposed address: ' + JSON.stringify(d).slice(0, 160));
  const audit = (await A('/audit')).audit || [];
  check(audit.some((x) => x.action === 'pause' && x.details && x.details.deposits === true && x.details.why === 'evacuation'), 'the audit says the evacuation paused them');
  await sleep(300);
  const al = got.find((t) => /Moving everything in the hot wallet to the cold wallet/.test(t)) || '';
  check(/[Dd]eposits (and withdrawals )?are paused/.test(al), 'the alert says deposits are paused too: ' + al.slice(0, 300));

  // ---- resuming on the same key is refused, unless forced
  let r = await A('/pause', { deposits: false });
  check(r.status === 409 && /new hot wallet key/.test(r.error || ''), 'resuming deposits on the evacuated key is refused: ' + JSON.stringify(r).slice(0, 300));
  r = await A('/pause', { withdrawals: false });
  check(r.status === 409, 'and so is resuming withdrawals: ' + JSON.stringify(r).slice(0, 200));
  ov = await A('/overview');
  check(ov.pause.deposits === true && ov.pause.withdrawals === true, 'both stay paused');
  r = await A('/pause', { play: true });
  check(r.status !== 409 && r.pause && r.pause.play === true, 'pausing something else still works');
  r = await A('/pause', { play: false });
  check(r.status !== 409 && r.pause && r.pause.play === false, 'and so does resuming play, which the key has nothing to do with');
  got.length = 0;
  r = await A('/pause', { deposits: false, force: true });
  check(r.status !== 409 && r.pause && r.pause.deposits === false, 'forced, it resumes: ' + JSON.stringify(r).slice(0, 200));
  check(((await A('/audit')).audit || []).some((x) => x.action === 'pause' && x.details && x.details.forced === H), 'the audit records that it was forced on the evacuated key');
  await sleep(300);
  check(got.some((t) => t.includes(H) && /evacuated/.test(t)), 'and the alert channel hears it: ' + JSON.stringify(got).slice(0, 300));
  await A('/pause', { deposits: true });

  // ---- under a new key, both resume as usual
  srv.kill(); await sleep(400);
  const fresh = Keypair.generate();
  await rpc.ctl({ airdrop: { address: fresh.publicKey.toBase58(), lamports: 3 * SOL } });
  srv = await bootServer({ ...base, HOUSE_SECRET: bs58.encode(fresh.secretKey), RETIRED_HOUSE_ADDRESSES: H }, { dbUrl, dataDir });
  A = admin(srv.url, ADM);
  r = await A('/pause', { deposits: false, withdrawals: false });
  check(r.status !== 409 && r.pause && r.pause.deposits === false && r.pause.withdrawals === false, 'with a new hot wallet key, deposits and withdrawals resume: ' + JSON.stringify(r).slice(0, 200));
  c = apiClient(srv.url);
  await c.signIn(kp);
  await sleep(2200);
  d = await c.api('/api/deposit/prepare', { lamports: 0.5 * SOL });
  check(d.status === 200 && d.house === fresh.publicKey.toBase58(), 'and deposits go to the new address: ' + JSON.stringify(d).slice(0, 160));
} catch (e) {
  console.error(e);
  check(false, 'evac-pause test threw: ' + (e && e.message));
} finally {
  for (const s of servers) s.close();
  if (rpc) await rpc.close();
  await stopAll();
}
if (failed()) { console.log(`\nevac-pause: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\nevac-pause: all checks passed');
