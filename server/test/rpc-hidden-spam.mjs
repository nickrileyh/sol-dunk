// Security round 152: the "a provider says it has never seen this transaction" alert (launch prep round 81) fired for
// any transaction anyone sent to /api/deposit/confirm, one alert per signature. With RPC_URL keeping a shorter history
// than the backup (not every plan keeps old transactions), a signed-in player could send old transactions that never
// touched the hot wallet and each one alerted the operator that RPC_URL was "far behind or hiding transactions": a
// flood that named an honest provider and buried a real hidden deposit. Now only a transaction that names the hot
// wallet alerts: the first three from one provider in an hour one by one, then one an hour counting them.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction, SystemProgram, PublicKey } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  
  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: 'up', 'down', 'fail' (says every transaction failed) or 'hide' (says it has
  // never seen any)
  function provider() {
    const p = { mode: 'up', hits: 0 };
    p.server = http.createServer((req, res) => {
      const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
        p.hits++;
        if (p.mode === 'down') { res.writeHead(503, { 'content-type': 'text/plain' }); return res.end('down'); }
        const body = Buffer.concat(b), q = JSON.parse(body.toString());
        const up = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
          const out = []; r.on('data', (d) => out.push(d)); r.on('end', () => {
            let txt = Buffer.concat(out).toString();
            if (q && q.method === 'getTransaction' && (p.mode === 'fail' || p.mode === 'hide')) {
              const j = JSON.parse(txt);
              if (p.mode === 'hide') j.result = null;
              else if (j.result) { j.result.meta.err = { InstructionError: [0, 'Custom'] }; j.result.meta.postBalances = j.result.meta.preBalances; }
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
  const A = provider(), B = provider();
  for (const p of [A, B]) await listen(p.server);
  const url = (p) => `http://127.0.0.1:${p.server.address().port}/`;
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).content); } catch { got.push(b); } res.end('ok'); }); });
  await listen(hook);

  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate();
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: 'hidspam-admin-' + 'x'.repeat(40),
    RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '1500', HIDDEN_ALERT_MS: '1', RPC_URL: url(A), RPC_URL_BACKUP: url(B), ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook` });
  // the attacker: two wallets of their own, moving a little SOL between them. None of it touches the hot wallet
  const me = Keypair.generate(), mine2 = Keypair.generate();
  await rpc.ctl({ airdrop: { address: me.publicKey.toBase58(), lamports: 2 * SOL } });
  const junk = [];
  for (let i = 0; i < 12; i++) {
    const { blockhash } = await conn.getLatestBlockhash('confirmed');
    const t = new Transaction({ feePayer: me.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: mine2.publicKey, lamports: 1000 + i }));
    t.sign(me);
    junk.push(await conn.sendRawTransaction(t.serialize()));
  }
  await sleep(1200); // block times are whole seconds: all older than HIDDEN_ALERT_MS
  // RPC_URL keeps a shorter history than the backup (common: not every plan keeps old transactions), so it has none of them
  A.mode = 'hide';
  const players = [];
  for (let i = 0; i < 3; i++) { const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp); players.push(c); }
  const before = got.length;
  for (let i = 0; i < junk.length; i++) await players[i % 3].api('/api/deposit/confirm', { signature: junk[i] });
  await sleep(500);
  const spam = got.slice(before).filter((t) => /never seen/.test(t || ''));
  console.log('  alerts from 12 confirms of transactions that never touched the hot wallet:', spam.length);
  check(spam.length === 0, 'transactions that never touched the hot wallet, sent to confirm by anyone, make no "provider hiding" alert: ' + spam.length);

  // a real deposit RPC_URL hides for longer than HIDDEN_ALERT_MS: the operator still hears, naming RPC_URL
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  await rpc.ctl({ airdrop: { address: bs58.encode(kp.publicKey), lamports: 2 * SOL } });
  A.mode = 'up';
  const { message } = await c.api('/api/deposit/prepare', { lamports: 0.05 * SOL });
  const bytes = bs58.decode(message);
  const sig = await conn.sendRawTransaction(Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]).serialize());
  await sleep(1200);
  A.mode = 'hide';
  const d = await c.api('/api/deposit/confirm', { signature: sig });
  await sleep(400);
  const real = got.filter((t) => /never seen/.test(t || '') && (t || '').includes(sig));
  check(d.status === 'pending' && real.length === 1 && real[0].includes(new URL(url(A)).host), 'a real deposit RPC_URL hides: pending, and the operator hears once, naming RPC_URL: ' + JSON.stringify([d.status, real.length]));
  // more confirms of junk after that one: no more alerts within the hour (one per provider, not one per transaction)
  const mid = got.length;
  for (let i = 0; i < 6; i++) await players[i % 3].api('/api/deposit/confirm', { signature: junk[i] });
  await c.api('/api/deposit/confirm', { signature: sig });
  await sleep(400);
  check(!got.slice(mid).some((t) => /never seen/.test(t || '')), 'asking again makes no second alert within the hour');
  // dust sent to the hot wallet does name it: the first three in an hour alert one by one, the rest make one alert counting them
  A.mode = 'up';
  const dust = [];
  for (let i = 0; i < 8; i++) {
    const { blockhash } = await conn.getLatestBlockhash('confirmed');
    const t = new Transaction({ feePayer: me.publicKey, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: house.publicKey, lamports: 1000 + i }));
    t.sign(me);
    dust.push(await conn.sendRawTransaction(t.serialize()));
  }
  await sleep(1200);
  A.mode = 'hide';
  const m2 = got.length;
  for (let i = 0; i < dust.length; i++) await players[i % 3].api('/api/deposit/confirm', { signature: dust[i] });
  await sleep(500);
  const dustAl = got.slice(m2).filter((t) => /never seen/.test(t || ''));
  console.log('  alerts from 8 dust transfers to the hot wallet, hidden:', dustAl.length);
  check(dustAl.length === 3 && /never seen 4 of the hot wallet/.test(dustAl[2]), 'eight hidden dust transfers to the hot wallet: two more one-by-one alerts, then one that counts them: ' + JSON.stringify(dustAl.map((t) => t.slice(0, 60))));
  A.mode = 'up';
  const d2 = await c.api('/api/deposit/confirm', { signature: sig });
  check(d2.status === 'credited' && d2.credited === 0.05 * SOL, 'once RPC_URL sees it: credited: ' + JSON.stringify([d2.status, d2.credited]));
  srv.kill();
  rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`rpc hidden spam: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc hidden spam: all checks passed');
