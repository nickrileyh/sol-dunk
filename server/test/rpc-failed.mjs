// "Failed" and "never seen" need a second provider too (launch prep round 81). A failed transaction moved nothing, so
// the deposit watcher reads it once and moves on, and the player's confirm is told nothing was sent. A provider that
// is hacked or lies could call a real deposit failed, and the player's SOL would sit in the hot wallet, never credited
// and never looked at again, with nobody told. Now "failed" counts only when a second provider says so too; when they
// disagree the operator hears it and the deposit waits. A provider that says it has never seen a transaction another
// has had for HIDDEN_ALERT_MS is named to the operator too. On LiteSVM, the real Solana runtime behind
// test/lib/svm-rpc.mjs, with switchable proxies in front standing in for providers.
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
  check(loadConfig({}).CFG.hiddenAlertMs === 120_000, 'a provider that hides a transaction for 2 minutes is named by default');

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
  async function game(env) {
    const house = Keypair.generate();
    const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: 'failed-admin-' + 'x'.repeat(40),
      RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '1500', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`, ...env });
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
    await rpc.ctl({ airdrop: { address: bs58.encode(kp.publicKey), lamports: 2 * SOL } });
    const send = async (lamports) => {
      const { message } = await c.api('/api/deposit/prepare', { lamports });
      const bytes = bs58.decode(message);
      const sig = await conn.sendRawTransaction(Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]).serialize());
      await sleep(100);
      return sig;
    };
    // a deposit that really fails on chain: more than the wallet holds, sent past the preflight check
    const sendFailing = async () => {
      const from = new PublicKey(kp.publicKey);
      const { blockhash } = await conn.getLatestBlockhash('confirmed');
      const t = new Transaction({ feePayer: from, recentBlockhash: blockhash }).add(SystemProgram.transfer({ fromPubkey: from, toPubkey: house.publicKey, lamports: 50 * SOL }));
      const bytes = t.serializeMessage();
      const sig = await conn.sendRawTransaction(Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]).serialize(), { skipPreflight: true });
      await sleep(100);
      return sig;
    };
    const confirm = (signature) => c.api('/api/deposit/confirm', { signature });
    const balance = async () => (await c.api('/api/me')).balance;
    return { srv, c, send, sendFailing, confirm, balance };
  }

  // ---- RPC_URL says a real deposit failed
  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) });
  A.mode = 'fail';
  const s1 = await g.send(0.1 * SOL), d1 = await g.confirm(s1);
  check(d1.status === 'pending' && !d1.error, 'RPC_URL calls a real 0.1 SOL deposit failed: it waits, the player isn’t told nothing was sent: ' + JSON.stringify([d1.status, d1.error]));
  await sleep(300);
  const al = got.find((t) => /describe transaction .* differently/.test(t || '') && (t || '').includes(s1));
  check(!!al && /failed/.test(al) && /\bok\b/.test(al), 'the operator hears one provider says it failed and the other that it went through: ' + String(al).slice(0, 200));
  B.mode = 'down';
  const d1b = await g.confirm(s1);
  check(d1b.status === 'pending' && !d1b.error, 'with the backup down, "failed" on one provider’s word isn’t final either: ' + JSON.stringify([d1b.status, d1b.error]));
  A.mode = B.mode = 'up';
  const d1c = await g.confirm(s1);
  check(d1c.status === 'credited' && d1c.credited === 0.1 * SOL && await g.balance() === 0.1 * SOL, 'once both say it went through, the 0.1 SOL is credited: ' + JSON.stringify([d1c.status, d1c.credited, d1c.error]));

  // ---- a deposit that really failed: both say so, and the player is told
  const s2 = await g.sendFailing();
  const d2 = await g.confirm(s2);
  check(/failed on chain/.test(d2.error || '') && await g.balance() === 0.1 * SOL, 'a really failed deposit: both providers agree, the player is told nothing was sent: ' + JSON.stringify([d2.status, d2.error]));
  check(!got.some((t) => (t || '').includes(s2)), 'and nobody is alerted about it');

  // ---- RPC_URL hides a deposit: just landed, no alert (it may only be a moment behind)
  A.mode = 'hide';
  const s3 = await g.send(0.02 * SOL), d3 = await g.confirm(s3);
  check(d3.status === 'pending' && await g.balance() === 0.1 * SOL, 'RPC_URL says it never saw the deposit: pending, nothing credited on the backup’s word alone');
  await sleep(300);
  check(!got.some((t) => /never seen/.test(t || '')), 'a deposit that just landed: no alert yet');
  A.mode = 'up';
  check((await g.confirm(s3)).status === 'credited' && await g.balance() === 0.12 * SOL, 'once RPC_URL sees it: credited');
  g.srv.kill();

  // ---- hidden past HIDDEN_ALERT_MS: the operator hears which provider
  const g2 = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B), HIDDEN_ALERT_MS: '1' });
  A.mode = 'hide';
  const s4 = await g2.send(0.02 * SOL);
  await sleep(1100); // block times are whole seconds
  const d4 = await g2.confirm(s4);
  check(d4.status === 'pending' && await g2.balance() === 0, 'hidden: still pending');
  await sleep(300);
  const hl = got.find((t) => /never seen/.test(t || '') && (t || '').includes(s4));
  check(!!hl && hl.includes(new URL(url(A)).host) && /take it out of RPC_URL/.test(hl), 'the operator hears which provider hides it and what to do: ' + String(hl).slice(0, 200));
  A.mode = 'up';
  check((await g2.confirm(s4)).status === 'credited' && await g2.balance() === 0.02 * SOL, 'once it stops: credited');
  g2.srv.kill();
  rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`rpc failed/hidden: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc failed/hidden: all checks passed');
