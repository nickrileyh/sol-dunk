// A withdrawal is signed again only when two RPC providers agree the first can never pay (launch prep round 77). The
// server gives a send up, and signs a new one, when the chain shows nothing of it past its blockhash's last valid
// height, or shows it failed. That rests on what the RPC provider says: one that is hacked or lies could hide a
// withdrawal that landed, and the server would pay the player again, every time it looked. With RPC_URL_BACKUP set,
// a second provider has to agree first; when it sees the send landed the operator is told and nothing is signed again.
// The other way round too (round 78): a provider could say a withdrawal landed that it never passed on to the network,
// and the player would be told they were paid while the SOL stayed put; a send is marked sent only once a second
// provider sees it landed. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs, with switchable proxies standing in for providers.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: 'up', 'down', 'hide' (has never seen any transaction), 'fail' (every
  // transaction it knows of failed, finalized) or 'fake' (takes a transaction without passing it on, and says every
  // transaction landed)
  function provider() {
    const p = { mode: 'up', hits: 0 };
    p.server = http.createServer((req, res) => {
      const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
        p.hits++;
        if (p.mode === 'down') { res.writeHead(503, { 'content-type': 'text/plain' }); return res.end('down'); }
        const body = Buffer.concat(b), q = JSON.parse(body.toString());
        if (p.mode === 'fake' && q.method === 'sendTransaction') {
          const raw = Buffer.from(q.params[0], (q.params[1] && q.params[1].encoding) === 'base58' ? undefined : 'base64');
          const sig = bs58.encode(raw.subarray(1, 65));
          res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: sig }));
        }
        const up = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
          const out = []; r.on('data', (d) => out.push(d)); r.on('end', () => {
            let txt = Buffer.concat(out).toString();
            if (!Array.isArray(q) && p.mode === 'fake' && q.method === 'getSignatureStatuses') {
              const j = JSON.parse(txt);
              if (j.result) j.result.value = j.result.value.map((x) => x || { slot: j.result.context.slot, confirmations: null, err: null, confirmationStatus: 'finalized' });
              txt = JSON.stringify(j);
            } else if (!Array.isArray(q) && (p.mode === 'hide' || p.mode === 'fail') && (q.method === 'getSignatureStatuses' || q.method === 'getTransaction')) {
              const j = JSON.parse(txt);
              if (q.method === 'getTransaction') { if (p.mode === 'hide') j.result = null; }
              else if (j.result) j.result.value = j.result.value.map((s) => (p.mode === 'hide' || !s ? null : { ...s, err: { InstructionError: [0, { Custom: 1 }] }, confirmationStatus: 'finalized' }));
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

  async function game(env) {
    const house = Keypair.generate(), ADM = 'send-x-admin-' + 'k'.repeat(40);
    const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
      RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0', WITHDRAW_WAIT_MS: '800', RESEND_GAP_MS: '200', DEV_ENDPOINTS: '1', SECOND_LOOK_UNSEEN_MS: '1000',
      HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(40 * SOL),
      ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`, ...env });
    await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
    const me = Keypair.fromSecretKey(kp.secretKey).publicKey.toBase58();
    await rpc.ctl({ airdrop: { address: me, lamports: 1 * SOL } });
    const fund = await c.api('/api/dev/faucet', { lamports: 1 * SOL });
    check(!fund.error, 'the player has a balance to withdraw: ' + (fund.error || 'ok'));
    const Ad = admin(srv.url, ADM);
    const wOf = async (id) => (await c.api('/api/me')).withdrawals.find((x) => x.id === id) || {};
    // past the blockhash's last valid height, then looked at on several passes (two looks must agree it's gone)
    const settle = async (n = 8) => { await rpc.ctl({ advance: 400 }); for (let i = 0; i < n; i++) { await Ad('/reconcile', {}); await sleep(250); } };
    return { srv, c, me, wOf, settle, Ad };
  }
  const paidTo = (me) => rpc.balance(me) - 1 * SOL;

  // ---- RPC_URL hides a withdrawal that landed; the backup sees it: nothing is signed again
  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) });
  A.mode = 'hide';
  const w1 = await g.c.api('/api/withdraw', { lamports: 0.2 * SOL });
  check(!w1.error, 'a withdrawal is asked for: ' + (w1.error || 'ok'));
  // under load the withdrawal can come back queued, before its first send is signed: wait for that first signature, so
  // the check below compares against the send that really went out (security round 156 saw this flake on a busy machine)
  for (let i = 0; i < 80 && !w1.signature; i++) { const x = await g.wOf(w1.id); if (x.signature) w1.signature = x.signature; else await sleep(100); }
  await g.settle();
  const x1 = await g.wOf(w1.id);
  check(paidTo(g.me) === 0.2 * SOL, 'the player is paid once, not again for each time RPC_URL hides it: ' + paidTo(g.me) / SOL + ' SOL');
  check(x1.status === 'sending' && x1.signature === w1.signature, 'the first send stays as it is, waiting: ' + JSON.stringify([x1.status, x1.signature === w1.signature]));
  await sleep(300);
  const al = got.find((t) => /describe transfer .* differently/.test(t || ''));
  check(!!al && al.includes(w1.signature) && /pause withdrawals/.test(al), 'the operator hears the two disagree, and what to do: ' + String(al).slice(0, 140));
  A.mode = 'up';
  await g.Ad('/reconcile', {});
  check((await g.wOf(w1.id)).status === 'sent', 'once RPC_URL tells the truth it settles as sent');

  // ---- RPC_URL says a landed withdrawal failed: not signed again either
  A.mode = 'fail';
  const w2 = await g.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  await g.settle();
  check(paidTo(g.me) === 0.3 * SOL && (await g.wOf(w2.id)).status === 'sending', 'a landed withdrawal called failed isn’t paid again: ' + paidTo(g.me) / SOL + ' SOL');
  A.mode = 'up';
  await g.Ad('/reconcile', {});
  check((await g.wOf(w2.id)).status === 'sent', 'and settles as sent once it says so');

  // ---- the backup down while RPC_URL hides one: it waits, with an alert, rather than paying again
  // (signed while the backup answers: with it down nothing is signed at all, launch prep round 80, rpc-blockheight)
  A.mode = 'hide';
  const w3 = await g.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  B.mode = 'down';
  await g.settle();
  check(paidTo(g.me) === 0.4 * SOL && (await g.wOf(w3.id)).status === 'sending', 'with no second word it waits: ' + paidTo(g.me) / SOL + ' SOL');
  await sleep(300);
  check(got.some((t) => /no second RPC provider answered/.test(t || '')), 'and the operator is told why it waits');
  A.mode = B.mode = 'up';
  await g.Ad('/reconcile', {});
  check((await g.wOf(w3.id)).status === 'sent', 'both back: sent');

  // ---- a send the network really lost: both agree it's gone, so it goes out again and is paid once
  await rpc.ctl({ drop: 1 });
  const w4 = await g.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  await g.settle();
  let x4 = await g.wOf(w4.id);
  for (let i = 0; i < 20 && x4.status !== 'sent'; i++) { await g.Ad('/reconcile', {}); await sleep(200); x4 = await g.wOf(w4.id); }
  check(x4.status === 'sent' && x4.signature !== w4.signature && paidTo(g.me) === 0.5 * SOL, 'a really lost send is signed again and paid once: ' + JSON.stringify([x4.status, paidTo(g.me) / SOL]));

  // ---- RPC_URL swallows a withdrawal and says it landed: not marked sent, and the operator hears it
  A.mode = 'fake';
  const w6 = await g.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  for (let i = 0; i < 8; i++) { await g.Ad('/reconcile', {}); await sleep(250); }
  const x6 = await g.wOf(w6.id);
  check(paidTo(g.me) === 0.5 * SOL && x6.status === 'sending', 'a withdrawal RPC_URL never passed on isn’t shown as paid: ' + JSON.stringify([x6.status, w6.status, paidTo(g.me) / SOL]));
  check(w6.status !== 'sent', 'not even in the answer to the request: ' + w6.status);
  await sleep(300);
  const al6 = got.find((t) => (t || '').includes(w6.signature) && /still has no sign of it/.test(t));
  check(!!al6, 'the operator hears one provider says it landed and the other can’t see it: ' + String(al6).slice(0, 140));
  // once RPC_URL stops lying (or is taken out), both find it gone: it goes out again, paid once
  A.mode = 'up';
  await g.settle();
  let x6b = await g.wOf(w6.id);
  for (let i = 0; i < 20 && x6b.status !== 'sent'; i++) { await g.Ad('/reconcile', {}); await sleep(200); x6b = await g.wOf(w6.id); }
  check(x6b.status === 'sent' && x6b.signature !== w6.signature && paidTo(g.me) === 0.6 * SOL, 'then it is sent again and paid once: ' + JSON.stringify([x6b.status, paidTo(g.me) / SOL]));

  // ---- RPC_URL says one landed, the backup says it failed: not marked sent
  B.mode = 'fail';
  const w7 = await g.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  for (let i = 0; i < 6; i++) { await g.Ad('/reconcile', {}); await sleep(250); }
  check((await g.wOf(w7.id)).status === 'sending', 'the backup says it failed: not marked sent');
  await sleep(300);
  check(got.some((t) => (t || '').includes(w7.signature) && /says it failed/.test(t)), 'and the operator hears it');
  B.mode = 'up';
  await g.Ad('/reconcile', {});
  check((await g.wOf(w7.id)).status === 'sent' && paidTo(g.me) === 0.7 * SOL, 'both agree: sent, paid once');
  g.srv.kill();

  // ---- one provider only: its word is all there is, and a lying one makes the server pay again (why mainnet warns)
  const g2 = await game({ RPC_URL: url(A) });
  A.mode = 'hide';
  const w5 = await g2.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  await g2.settle(); await g2.settle();
  check(paidTo(g2.me) > 0.1 * SOL, 'with one provider that hides a landed send, it is paid again (what a backup prevents): ' + paidTo(g2.me) / SOL + ' SOL');
  A.mode = 'fake';
  const w8 = await g2.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  await g2.Ad('/reconcile', {});
  check((await g2.wOf(w8.id)).status === 'sent', 'and with one provider, one that swallows a withdrawal gets it marked sent unpaid (what a backup prevents)');
  A.mode = 'up';
  g2.srv.kill();
  rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`send cross-check: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('send cross-check: all checks passed');
