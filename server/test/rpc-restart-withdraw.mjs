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
    const p = { mode: 'up', hide: new Set() };
    p.server = http.createServer((req, res) => {
      const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
        if (p.mode === 'down') { res.writeHead(503); return res.end('down'); }
        const body = Buffer.concat(b), q = JSON.parse(body.toString());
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
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url), wallet = Keypair.fromSecretKey(kp.secretKey), me = wallet.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: me, lamports: 3 * SOL } });
  await c.signIn(kp);
  const prep = await c.api('/api/deposit/prepare', { lamports: 1 * SOL });
  const tx = Transaction.populate(Message.from(bs58.decode(prep.message))); tx.sign(wallet);
  const dsig = await conn.sendRawTransaction(tx.serialize());
  const dep = await c.api('/api/deposit/confirm', { signature: dsig });
  check(dep.status === 200 || dep.credited, 'the deposit is credited: ' + JSON.stringify([dep.status, dep.error]));
  const w0 = rpc.balance(me);
  await rpc.ctl({ hold: 1 });
  const w = await c.api('/api/withdraw', { lamports: 0.5 * SOL });
  const status = async () => ((await c.api('/api/me')).withdrawals || []).find((x) => x.id === w.id);
  const s0 = await status();
  console.log('withdrawal:', w.status, w.error || '', 'sig', s0 && s0.signature);
  check(s0 && s0.status === 'sending' && s0.signature, 'the withdrawal is on its way: ' + JSON.stringify(s0));
  // it lands; the provider in use hides it, the backup goes down, and its blockhash expires
  PA.hide.add(s0.signature); PA.mode = 'hide'; PB.mode = 'down';
  await rpc.ctl({ land: true }); await rpc.ctl({ advance: 400 });
  for (let i = 0; i < 4; i++) { await A('/reconcile', {}); await sleep(350); }
  let s1 = await status();
  check(s1.status === 'sending' && s1.signature === s0.signature, 'before the restart: not signed again while only one provider answers: ' + JSON.stringify(s1));
  // the server restarts on the same database
  srv.kill(); await sleep(300);
  srv = await bootServer(env, { dbUrl: srv.dbUrl, dataDir: srv.dataDir }); A = adminClient(srv.url, ADMIN);
  const c2 = apiClient(srv.url); c2.setToken(c.token);
  const status2 = async () => ((await c2.api('/api/me')).withdrawals || []).find((x) => x.id === w.id);
  for (let i = 0; i < 5; i++) { await A('/reconcile', {}); await A('/sweep', {}).catch(() => {}); await sleep(350); }
  const s2 = await status2();
  check(s2.status === 'sending' && s2.signature === s0.signature, 'after the restart: still not signed again: ' + JSON.stringify(s2));
  check(rpc.balance(me) === w0 + 0.5 * SOL, 'the player got the 0.5 SOL exactly once so far: ' + (rpc.balance(me) - w0) / SOL);
  // the backup answers again: it sees the send landed, so it is never signed again
  PB.mode = 'up';
  for (let i = 0; i < 4; i++) { await A('/reconcile', {}); await sleep(350); }
  const s3 = await status2();
  console.log('with the backup back:', JSON.stringify(s3));
  check(s3.signature === s0.signature && rpc.balance(me) === w0 + 0.5 * SOL, 'with the backup back, still paid exactly once');
  PA.mode = 'up'; PA.hide.clear();
  for (let i = 0; i < 3; i++) { await A('/reconcile', {}); await sleep(350); }
  const s4 = await status2();
  check(s4.status === 'sent' && rpc.balance(me) === w0 + 0.5 * SOL, 'once both agree it landed it is marked sent, paid once: ' + JSON.stringify(s4));
} catch (e) { console.error(e); check(false, 'crashed: ' + (e && e.message)); }
finally { await stopAll(); for (const s of servers) s.close(); }
console.log(failed() ? 'rpc-restart-withdraw: FAILED ' + failed() : 'rpc-restart-withdraw: all checks passed'); process.exit(failed() ? 1 : 0);
