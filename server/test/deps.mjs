// The server's dependencies with known advisories (launch prep round 71). `npm audit --omit=dev` lists moderate issues
// in @solana/web3.js 1.x's RPC client, jayson: its uuid (fixed in 11.1.1) and its stream-json (no fixed 1.x; 2.x and
// 3.x change its files, and jayson then fails to load). Upgrading web3.js to 3.x would rewrite all the chain code, so:
// package.json overrides jayson's uuid with the one rpc-websockets already uses, and this test checks the server never
// loads stream-json at all. web3.js uses only jayson's browser client, which doesn't: a deposit, a withdrawal and a
// sweep on LiteSVM run with a hook in the server that records every module asked for. If a web3.js update starts
// loading stream-json, this fails, and the advisory matters again.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Transaction, SystemProgram } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const require = createRequire(import.meta.url);
try {
  // ---- what is installed
  const jaysonDir = path.dirname(require.resolve('jayson/package.json'));
  const fromJayson = createRequire(path.join(jaysonDir, 'index.js'));
  const uv = JSON.parse(fs.readFileSync(path.join(path.dirname(fromJayson.resolve('uuid')).split(`${path.sep}dist`)[0], 'package.json'), 'utf8')).version;
  const [maj, min, pat] = uv.split('.').map(Number);
  check(maj > 11 || (maj === 11 && (min > 1 || (min === 1 && pat >= 1))), 'jayson\'s uuid has the bounds fix (11.1.1 or later): ' + uv);
  check(typeof fromJayson('uuid').v4 === 'function' && /^[0-9a-f-]{36}$/.test(fromJayson('uuid').v4()), 'and still gives jayson its request ids');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  check(pkg.overrides && pkg.overrides.jayson && pkg.overrides.jayson.uuid, 'package.json keeps the override');

  // ---- what the running server loads
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deps-')), seen = path.join(dir, 'seen.txt'), hook = path.join(dir, 'hook.cjs');
  fs.writeFileSync(hook, `const M = require('module'), fs = require('fs'), f = ${JSON.stringify(seen)}, o = M._load;
M._load = function (req, ...a) { if (/stream-json|jayson/.test(req)) fs.appendFileSync(f, req + '\\n'); return o.call(this, req, ...a); };\n`);
  const rpc = await startSvmRpc();
  const house = Keypair.generate(), cold = Keypair.generate(), ADM = 'deps-test-admin-' + 'k'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADM, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(3 * SOL),
    WITHDRAW_WAIT_MS: '3000', WATCH_DEPOSITS: '0', DEV_ENDPOINTS: '1', NODE_OPTIONS: `--require ${hook}`
  });
  const A = admin(srv.url, ADM);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 5 * SOL } });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  const k = Keypair.fromSecretKey(kp.secretKey), me = k.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: me, lamports: 2 * SOL } });
  // a deposit, sent on the chain and found by the watcher
  const bh = rpc.blockhash();
  const x = new Transaction({ feePayer: k.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight })
    .add(SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: house.publicKey, lamports: 0.5 * SOL }));
  x.sign(k);
  const sig = await rpc.sendRaw(x.serialize());
  let bal = 0;
  for (let i = 0; i < 60 && bal < 0.5 * SOL; i++) { await A('/watch-deposits', {}); bal = (await c.api('/api/me')).balance; if (bal < 0.5 * SOL) await sleep(200); }
  check(bal === 0.5 * SOL, 'a deposit on the chain is credited: ' + bal + ' ' + sig.slice(0, 8));
  // a withdrawal, signed and sent by the server
  const w = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  let st = w.status;
  for (let i = 0; i < 60 && st !== 'sent'; i++) { await sleep(250); st = ((await A('/withdrawals')).withdrawals || []).find((r) => r.id === w.id)?.status || st; }
  check(st === 'sent', 'a withdrawal is sent: ' + st + ' ' + (w.error || ''));
  // a sweep of the hot wallet down to its target
  const sw = await A('/sweep', {});
  check(!sw.error || /nothing|below/i.test(sw.error), 'a sweep runs: ' + JSON.stringify(sw).slice(0, 120));
  await sleep(500);
  const loaded = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean) : [];
  check(loaded.some((r) => /jayson\/lib\/client\/browser/.test(r)), 'the hook saw the server load jayson\'s browser client (it works): ' + [...new Set(loaded)].join(', '));
  check(!loaded.some((r) => /stream-json/.test(r)), 'and it never loaded stream-json, so its advisories don\'t reach the server: ' + [...new Set(loaded)].join(', '));
  srv.kill(); await rpc.close?.();
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'dependencies: FAILED' : 'dependencies: all checks passed');
process.exit(failed() ? 1 : 0);
