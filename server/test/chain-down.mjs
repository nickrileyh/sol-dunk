// When the Solana network can't be reached. A player who bets or deposits while no RPC provider answers is told that
// the Solana network isn't answering (503, code chain-down, with a Retry-After), not "Server error", and the server
// doesn't log every such request as a fault of its own. With a single provider (RPC_URL alone, no backup) the operator
// still hears that no provider is answering: before, only a server with backups raised the rpc-down alert, so a
// launch with one provider found out from players. On LiteSVM behind a switchable proxy.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { RpcFailover } from '../lib/chain.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = 'not-a-real-key-5d1e88';
const servers = [];
let rpc = null;
try {
  // ---- the rule, with stand-in providers
  const alerts = [], warns = [];
  const fakeLog = { alert: (k, t) => alerts.push([k, t]), warn: (m, x) => warns.push(JSON.stringify([m, x])), info() {} };
  let up = true;
  const solo = new RpcFailover({ rpc: 'https://only.example/?api-key=' + SECRET }, fakeLog, () => ({ ping: async () => { if (!up) throw new TypeError('fetch failed'); return 'ok'; }, sim: async () => { throw new Error('Transaction simulation failed: x'); } }));
  check(await solo.proxy().ping() === 'ok' && !alerts.length, 'one provider, answering: no alert');
  up = false;
  let err = null; try { await solo.proxy().ping(); } catch (e) { err = e; }
  check(err && err.message === 'fetch failed' && err.rpcDown === true, 'one provider, not answering: the call fails, marked as the network being down: ' + (err && err.message));
  check(alerts.some(([k, t]) => k === 'rpc-down' && /No RPC provider is answering \(only\.example\)/.test(t)), 'and the operator hears it, as with backups: ' + JSON.stringify(alerts));
  check(!JSON.stringify(alerts).includes(SECRET) && !warns.join().includes(SECRET), 'naming the provider by its host alone');
  err = null; try { await solo.proxy().sim(); } catch (e) { err = e; }
  check(err && /simulation failed/.test(err.message) && !err.rpcDown, 'a real answer (a failed simulation) is not the network being down');
  alerts.length = 0;
  const two = new RpcFailover({ rpc: 'https://a.example/', rpcBackup: ['https://b.example/'] }, fakeLog, () => ({ ping: async () => { throw new TypeError('fetch failed'); } }));
  err = null; try { await two.proxy().ping(); } catch (e) { err = e; }
  check(err && err.rpcDown === true && alerts.some(([k]) => k === 'rpc-down'), 'with backups, none answering: marked the same way');

  // ---- a server whose only provider stops answering
  rpc = await startSvmRpc();
  let mode = 'up';
  const target = new URL(rpc.url);
  const proxy = http.createServer((req, res) => {
    const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
      if (mode === 'down') return req.socket.destroy(); // the connection is cut: fetch fails
      const fw = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
        res.writeHead(r.statusCode, { 'content-type': 'application/json' }); r.pipe(res);
      });
      fw.on('error', () => { res.writeHead(502); res.end(); });
      fw.end(Buffer.concat(b));
    });
  });
  servers.push(proxy);
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  const house = Keypair.generate(), cold = Keypair.generate();
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: `http://127.0.0.1:${proxy.address().port}/?api-key=${SECRET}`,
    RPC_TIMEOUT_MS: '1000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`,
    HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(), ADMIN_TOKEN: 'chain-down-admin-' + 'k'.repeat(40),
    WATCH_DEPOSITS: '0'
  });
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  const raw = async (path, body) => {
    const r = await fetch(srv.url + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.token }, body: JSON.stringify(body) });
    return { status: r.status, retry: r.headers.get('retry-after'), body: await r.json().catch(() => ({})) };
  };
  const ok = await raw('/api/deposit/prepare', { lamports: 0.2 * SOL });
  check(ok.status === 200 && ok.body.message, 'all well: a deposit is prepared: ' + JSON.stringify([ok.status, ok.body.error]));

  mode = 'down';
  // a prepare may hand out the shared blockhash reading for 5 s (security round 184): past that it has to ask the chain
  await sleep(5300);
  const outBefore = srv.output().length;
  const d = await raw('/api/deposit/prepare', { lamports: 0.2 * SOL });
  check(d.status === 503 && d.body.code === 'chain-down' && /Solana network isn.t answering/.test(d.body.error || '') && Number(d.retry) > 0,
    'provider down: the player is told the Solana network isn\'t answering (503, chain-down, Retry-After): ' + JSON.stringify([d.status, d.body, d.retry]));
  const sig = bs58.encode(Buffer.alloc(64, 7));
  const cf = await raw('/api/deposit/confirm', { signature: sig });
  check(cf.status === 503 && cf.body.code === 'chain-down', 'a deposit confirmed while it is down is told the same, so the page asks again later: ' + JSON.stringify([cf.status, cf.body]));
  await sleep(300);
  const out = srv.output().slice(outBefore);
  check(!/"request failed"/.test(out), 'and it is not logged as the server\'s own fault: ' + out.split('\n').filter((l) => /request failed/.test(l)).join(' ').slice(0, 300));
  check(!/database connection lost|database busy/.test(out), 'nor as the database');
  check(got.some((t) => /No RPC provider is answering \(127\.0\.0\.1:\d+\)/.test(t)), 'the operator hears that no provider is answering, with one provider set: ' + JSON.stringify(got).slice(0, 400));
  check(!got.join(' ').includes(SECRET) && !out.includes(SECRET), 'no alert or log line carries the API key in RPC_URL');

  mode = 'up';
  const back = await raw('/api/deposit/prepare', { lamports: 0.2 * SOL });
  check(back.status === 200 && back.body.message, 'provider back: deposits are prepared again: ' + JSON.stringify([back.status, back.body.error]));
} catch (e) {
  check(false, 'test crashed: ' + (e && e.stack || e));
} finally {
  for (const s of servers) { s.close(); s.closeAllConnections(); }
  if (rpc) rpc.close();
  await stopAll();
}
if (failed()) { console.log('chain down: FAILED'); process.exit(1); }
console.log('chain down: all checks passed');
