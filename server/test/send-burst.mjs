// Security round 362 (rpc-restart-withdraw): a withdrawal on its way ('sending') when the server restarts, with the backup RPC provider down
// and the provider in use hiding the transaction (says it never landed, long after its blockhash expired). Nothing in
// memory decides a re-send (round 361 looked), so it must stay unsigned-again across the restart and be paid once.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Message, Transaction, Connection } from '@solana/web3.js';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  const rpc = await startSvmRpc(), target = new URL(rpc.url), conn = new Connection(rpc.url, 'confirmed');
  function provider() {
    const p = { mode: 'up', hide: new Set(), slow: 0, slowOn: new Set() };
    p.server = http.createServer((req, res) => {
      const b = []; req.on('data', (d) => b.push(d)); req.on('end', async () => {
        if (p.mode === 'down') { res.writeHead(503); return res.end('down'); }
        const body = Buffer.concat(b), q = JSON.parse(body.toString());
        const ms = (Array.isArray(q) ? q : [q]).some((x) => p.slowOn.has(x.method)) ? p.slow : 0;
        if (ms) await new Promise((r) => setTimeout(r, ms));
        const up = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
          const out = []; r.on('data', (d) => out.push(d)); r.on('end', () => {
            let txt = Buffer.concat(out).toString();
            if (p.mode === 'hide') { // never heard of the house's sends: statuses and transactions come back empty, at a current slot
              const j = JSON.parse(txt), qs = Array.isArray(q) ? q : [q], js = Array.isArray(j) ? j : [j];
              js.forEach((x, i) => {
                const m = qs[i] && qs[i].method, sigs = (qs[i] && qs[i].params && qs[i].params[0]) || [];
                if (m === 'getSignatureStatuses' && x.result) x.result.value = x.result.value.map((v, k) => (p.hide.has(sigs[k]) ? null : v));
                if (m === 'getTransaction' && p.hide.has(sigs)) x.result = null;
              });
              txt = JSON.stringify(j);
            }
            res.writeHead(r.statusCode, { 'content-type': 'application/json' }); res.end(txt);
          });
        });
        up.on('error', () => { res.writeHead(502); res.end(); });
        up.end(body);
      });
    });
    return p;
  }
  const PA = provider(), PB = provider();
  for (const p of [PA, PB]) await listen(p.server);
  const url = (p) => `http://127.0.0.1:${p.server.address().port}/`;
  const house = Keypair.generate(), cold = Keypair.generate(), ADMIN = 'test-admin-token-' + 'x'.repeat(32);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const env = { MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: url(PA), RPC_URL_BACKUP: url(PB), HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADMIN, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(100 * SOL), RPC_TIMEOUT_MS: '1000',
    DEPOSIT_COMMITMENT: 'confirmed', DEPOSIT_WAIT_MS: '5000', WITHDRAW_WAIT_MS: '2000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', UNSEEN_MS: '1000' };
  let srv = await bootServer(env), A = adminClient(srv.url, ADMIN);
  const N = Number(process.argv[2] || 30), SLOW = Number(process.argv[3] || 300);
  const players = [];
  for (let i = 0; i < N + 1; i++) {
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url), wallet = Keypair.fromSecretKey(kp.secretKey), me = wallet.publicKey.toBase58();
    await rpc.ctl({ airdrop: { address: me, lamports: 1 * SOL } }); await c.signIn(kp);
    const prep = await c.api('/api/deposit/prepare', { lamports: 0.3 * SOL });
    const tx = Transaction.populate(Message.from(bs58.decode(prep.message))); tx.sign(wallet);
    const dsig = await conn.sendRawTransaction(tx.serialize());
    const dep = await c.api('/api/deposit/confirm', { signature: dsig });
    if (dep.status !== 'credited') console.log('deposit', i, JSON.stringify(dep).slice(0, 120));
    players.push(c);
  }
  const idle = players.pop();
  const t = async (f) => { const t0 = performance.now(); await f(); return Math.round(performance.now() - t0); };
  console.log('players', N, '/api/me alone', await t(() => idle.api('/api/me', null)), 'ms');
  for (const p of [PA, PB]) { p.slow = SLOW; p.slowOn = new Set(['getBalance', 'getMultipleAccounts', 'getAccountInfo']); }
  console.log('one withdrawal alone with', SLOW, 'ms balance reads:', await t(() => players[0].api('/api/withdraw', { lamports: 0.1 * SOL })), 'ms');
  const t0 = performance.now();
  const ws = players.slice(1).map((c) => c.api('/api/withdraw', { lamports: 0.1 * SOL }).then((r) => [Math.round(performance.now() - t0), r.status || r.error]));
  await new Promise((r) => setTimeout(r, 500));
  const lat = [];
  for (let i = 0; i < 6; i++) { lat.push(await t(() => Promise.race([idle.api('/api/me', null), new Promise((r) => setTimeout(r, 60000))]))); await new Promise((r) => setTimeout(r, 1000)); }
  const res = await Promise.all(ws);
  console.log('during', N - 1, 'withdrawals at once, /api/me took', JSON.stringify(lat), 'ms');
  check(Math.max(...lat) < 1000, 'another player is not held up by a burst of withdrawals: ' + JSON.stringify(lat));
  check(Math.max(...res.map((x) => x[0])) < 15000, 'every withdrawal request answers within 15 s');
  console.log('withdrawals answered after (ms):', JSON.stringify(res.map((x) => x[0]).sort((a, b) => a - b).filter((_, i, a) => i % 5 === 0 || i === a.length - 1)), 'statuses', JSON.stringify([...new Set(res.map((x) => x[1]))]));
  for (const p of [PA, PB]) p.slow = 0;
  let left = -1;
  for (let i = 0; i < 40; i++) {
    await A('/reconcile', {}).catch(() => {});
    const st = (await Promise.all(players.map((c) => c.api('/api/me', null)))).flatMap((m) => (m.withdrawals || []).map((w) => w.status));
    left = st.filter((x) => x !== 'sent').length;
    if (!left) { console.log('every withdrawal sent after', i + 1, 'passes:', st.length); break; }
    await new Promise((r) => setTimeout(r, 1500));
  }
  check(left === 0, 'every withdrawal is sent in the end: ' + left + ' left');

} catch (e) { console.error(e); check(false, 'crashed: ' + (e && e.message)); }
finally { await stopAll(); for (const s of servers) s.close(); }
console.log(failed() ? 'send-burst: FAILED ' + failed() : 'send-burst: all checks passed'); process.exit(failed() ? 1 : 0);
