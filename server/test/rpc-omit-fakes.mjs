// Security round 153: the deposit watcher reads every transaction a second provider lists that RPC_URL left off its own
// list (launch prep round 82). That list is the second provider's word alone: one that is hacked or lies could list made-up
// transactions of the hot wallet, and each was asked about on every look (200 calls every 20 s), or answer slowly about
// them, so one look ran 100 times RPC_TIMEOUT_MS (25 minutes at the default) with the watcher stopped meanwhile. Now one look
// reads at most 10 of them within 20 s, one found is read once, and one RPC_URL says doesn't exist waits longer each time.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  check(loadConfig({}).CFG.omitScan === 100, 'a second provider lists the newest 100 by default');

  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: leaves the signatures in `drop` off every list, and with `hide` also says it
  // has never seen them
  function provider() {
    const p = { drop: new Set(), hide: false, fake: [], gt: 0 };
    p.server = http.createServer((req, res) => {
      const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
        const body = Buffer.concat(b), q = JSON.parse(body.toString());
        const up = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
          const out = []; r.on('data', (d) => out.push(d)); r.on('end', () => {
            let txt = Buffer.concat(out).toString();
            if (q && q.method === 'getSignaturesForAddress' && p.drop.size) {
              const j = JSON.parse(txt);
              if (Array.isArray(j.result)) j.result = j.result.filter((x) => !p.drop.has(x.signature));
              txt = JSON.stringify(j);
            }
            if (q && q.method === 'getTransaction') p.gt++;
            if (q && q.method === 'getTransaction' && p.slow && p.fake.some((f) => f.signature === q.params[0])) return setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(txt); }, p.slow);
            if (q && q.method === 'getSignaturesForAddress' && p.fake.length) { const j = JSON.parse(txt); if (Array.isArray(j.result)) j.result = [...p.fake, ...j.result]; txt = JSON.stringify(j); }
            if (q && q.method === 'getTransaction' && p.hide && p.drop.has(q.params[0])) { const j = JSON.parse(txt); j.result = null; txt = JSON.stringify(j); }
            res.writeHead(r.statusCode, { 'content-type': 'application/json' }); res.end(txt);
          });
        });
        up.on('error', () => { res.writeHead(502); res.end(); });
        up.end(body);
      });
    });
    return p;
  }
  const A = provider(), B = provider();
  for (const p of [A, B]) await listen(p.server);
  const url = (p) => `http://127.0.0.1:${p.server.address().port}/`;
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).content); } catch { got.push(b); } res.end('ok'); }); });
  await listen(hook);

  const conn = new Connection(rpc.url, 'confirmed');
  const ADM = 'omit-admin-' + 'x'.repeat(40);
  async function game(env) {
    const house = Keypair.generate();
    const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
      RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '1500', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`, ...env });
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
    await rpc.ctl({ airdrop: { address: bs58.encode(kp.publicKey), lamports: 2 * SOL } });
    // the player's wallet sends it and the page is closed before it confirms: only the watcher can find it
    const send = async (lamports) => {
      const { message } = await c.api('/api/deposit/prepare', { lamports });
      const bytes = bs58.decode(message);
      const sig = await conn.sendRawTransaction(Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]).serialize());
      await sleep(100);
      return sig;
    };
    const watch = () => admin(srv.url, ADM)('/watch-deposits', {});
    const balance = async () => (await c.api('/api/me')).balance;
    return { srv, send, watch, balance };
  }

  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B), HIDDEN_ALERT_MS: '1000' });
  await g.watch();
  // the backup lies: it lists 100 transactions of the hot wallet that don't exist
  const old = Math.floor(Date.now() / 1000) - 600;
  for (let i = 0; i < 100; i++) B.fake.push({ signature: bs58.encode(nacl.randomBytes(64)), slot: 1e6 + i, err: null, memo: null, blockTime: old, confirmationStatus: 'confirmed' });
  const per = [];
  for (let k = 0; k < 11; k++) {
    const a0 = A.gt, b0 = B.gt, t0 = Date.now();
    await g.watch();
    per.push({ A: A.gt - a0, B: B.gt - b0, ms: Date.now() - t0 });
  }
  console.log('  per look (every 20 s in production):', JSON.stringify(per));
  check(per.every((x) => x.A + x.B <= 20), 'each look asks about at most 10 of them (20 calls), not all 100: ' + Math.max(...per.map((x) => x.A + x.B)));
  check(per[10].A + per[10].B === 0, 'once each has been asked about, the next look asks about none (the wait doubles each time): ' + (per[10].A + per[10].B));
  // the backup also answers slowly about its made-up ones (past RPC_TIMEOUT_MS): one look mustn't stall for minutes,
  // since the watcher runs one look at a time and deposits wait meanwhile
  B.slow = 1500;
  for (let i = 0; i < 100; i++) B.fake[i] = { ...B.fake[i], signature: bs58.encode(nacl.randomBytes(64)) };
  const t1 = Date.now(); await g.watch(); const slowMs = Date.now() - t1;
  console.log('  a look with 100 fresh made-up, slow transactions took', slowMs, 'ms');
  check(slowMs < 30_000, 'a look with 100 made-up transactions the backup answers slowly about ends in under 30 s: ' + slowMs);
  B.slow = 0;
  // and a real deposit still goes through
  const s1 = await g.send(0.05 * SOL); await sleep(300); await g.watch();
  check(await g.balance() === 0.05 * SOL, 'a real deposit is still credited by the watcher: ' + await g.balance());
  g.srv.kill();
  rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`rpc omit fakes: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc omit fakes: all checks passed');
