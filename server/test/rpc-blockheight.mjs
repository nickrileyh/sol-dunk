// A send's expiry isn't one RPC provider's word (launch prep round 80). The server gives a withdrawal up, and signs a
// new one, once the chain is past the last block height its blockhash is good for, and that height came from the
// provider with the blockhash. One that is hacked or lies could hand over a real blockhash with a height far too low
// and hold the transfer back: the server, and a second provider, would find nothing on chain past that height and pay
// again, and the first transfer, its blockhash really still good, would then land too. With RPC_URL_BACKUP set, a
// second provider's block height sets a floor (it plus 150 blocks, and RESEND_HEIGHT_SLACK), and nothing is signed
// while no second provider answers. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs, with switchable
// proxies standing in for providers.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  check(loadConfig({}).CFG.resendHeightSlack === 30, 'a second provider may be 30 blocks behind by default');

  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: 'up', 'down', 'short' (every blockhash it gives is said to be good 170 blocks
  // less than it really is: soon past, but close enough to the other provider's height that both could be right),
  // 'past' (said to be good only until block 1, long past) or 'tall' (it says the chain is a million blocks further on)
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
            if (!Array.isArray(q) && p.mode === 'tall' && q.method === 'getBlockHeight') {
              const j = JSON.parse(txt); if (typeof j.result === 'number') j.result += 1_000_000; txt = JSON.stringify(j);
            }
            if (!Array.isArray(q) && (p.mode === 'short' || p.mode === 'past') && q.method === 'getLatestBlockhash') {
              const j = JSON.parse(txt);
              if (j.result && j.result.value) j.result.value.lastValidBlockHeight = p.mode === 'past' ? 1 : j.result.value.lastValidBlockHeight - 170;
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

  const house = Keypair.generate(), ADM = 'height-admin-' + 'k'.repeat(40);
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
    RPC_URL: url(A), RPC_URL_BACKUP: url(B),
    RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0', WITHDRAW_WAIT_MS: '800', RESEND_GAP_MS: '200', DEV_ENDPOINTS: '1', SECOND_LOOK_UNSEEN_MS: '1000',
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(40 * SOL),
    ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook` });
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  const me = Keypair.fromSecretKey(kp.secretKey).publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: me, lamports: 1 * SOL } });
  const fund = await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  check(!fund.error, 'the player has a balance to withdraw: ' + (fund.error || 'ok'));
  const Ad = admin(srv.url, ADM);
  const wOf = async (id) => (await c.api('/api/me')).withdrawals.find((x) => x.id === id) || {};
  const paid = () => rpc.balance(me) - 1 * SOL;

  // ---- RPC_URL says the blockhash runs out 170 blocks early, and the transfer is held back (lands only later)
  A.mode = 'short';
  await rpc.ctl({ hold: 1 });
  const w1 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!w1.error && w1.signature, 'a withdrawal is asked for and signed: ' + (w1.error || 'ok'));
  // several passes, while the first transfer's blockhash is really still good (150 blocks, 7.5 s here)
  for (let i = 0; i < 10; i++) { await Ad('/reconcile', {}); await sleep(250); }
  const x1 = await wOf(w1.id);
  check(x1.status === 'sending' && x1.signature === w1.signature, 'it is not given up and signed again on RPC_URL\'s word: ' + JSON.stringify([x1.status, x1.signature === w1.signature]));
  // the held transfer now lands, inside its real lifetime
  const landed = await rpc.ctl({ land: true });
  check(landed.landed && landed.landed.length === 1, 'the first transfer lands: ' + JSON.stringify(landed));
  A.mode = 'up';
  let x = await wOf(w1.id);
  for (let i = 0; i < 20 && x.status !== 'sent'; i++) { await Ad('/reconcile', {}); await sleep(250); x = await wOf(w1.id); }
  check(paid() === 0.1 * SOL, 'the player is paid once: ' + paid() / SOL + ' SOL');
  check(x.status === 'sent' && x.signature === w1.signature, 'the first transfer settles as sent: ' + JSON.stringify([x.status, x.signature === w1.signature]));

  // ---- further on (the chain a thousand blocks on), the same height from RPC_URL is far below the backup's: the two
  // can't both be right, and a height far too low looks just like a backup saying the chain is far further on, so
  // nothing is signed until they agree (security round 150), and the operator hears it naming both
  await rpc.ctl({ advance: 1000 });
  A.mode = 'past'; got.length = 0;
  const w4 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  for (let i = 0; i < 6; i++) { await Ad('/reconcile', {}); await sleep(250); }
  const x4 = await wOf(w4.id);
  check(!w4.error && x4.status === 'queued' && !x4.signature, 'nothing is signed while RPC_URL\'s height is far below the backup\'s: ' + JSON.stringify([w4.error, x4.status, !!x4.signature]));
  await sleep(300);
  check(got.some((t) => /gave a blockhash good until block 1 /.test(t || '') && /no telling which/.test(t || '') && t.includes(new URL(url(A)).host) && t.includes(new URL(url(B)).host)), 'the operator hears the two providers are far apart, naming both');
  A.mode = 'up';
  let v = await wOf(w4.id);
  for (let i = 0; i < 40 && v.status !== 'sent'; i++) { await Ad('/reconcile', {}); await sleep(250); v = await wOf(w4.id); }
  check(v.status === 'sent' && paid() === 0.2 * SOL, 'once they agree, it is sent and paid once: ' + JSON.stringify([v.status, paid() / SOL]));

  // ---- the backup says the chain is a million blocks further on, and the network loses the first transfer. Before
  // security round 150 the send was signed good until that height and stored so, so it could never be given up, even
  // once the backup stopped lying (the withdrawal stuck unpaid for good), and the alert told the operator to take out
  // the honest RPC_URL. Now nothing is signed while they are far apart; once they agree it goes out and is paid once
  B.mode = 'tall'; got.length = 0;
  await rpc.ctl({ drop: 1 });
  const w3 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  for (let i = 0; i < 6; i++) { await Ad('/reconcile', {}); await sleep(250); }
  const x3 = await wOf(w3.id);
  check(!w3.error && x3.status === 'queued' && !x3.signature, 'with the backup far ahead, nothing is signed: ' + JSON.stringify([w3.error, x3.status, !!x3.signature]));
  await sleep(300);
  check(!got.some((t) => /may be broken, far behind or lying: check it against/.test(t || '')), 'no alert singles out the honest RPC_URL (the one above, naming both, still holds for the hour)');
  B.mode = 'up';
  let z = await wOf(w3.id);
  for (let i = 0; i < 80 && z.status !== 'sent'; i++) { await Ad('/reconcile', {}); await sleep(250); z = await wOf(w3.id); }
  check(z.status === 'sent' && paid() === 0.3 * SOL, 'the backup honest again: the lost transfer is sent again and paid once: ' + JSON.stringify([z.status, paid() / SOL]));


  // ---- the backup down: nothing is signed (a give-up couldn't be checked either); it goes once it is back
  B.mode = 'down'; got.length = 0;
  const w2 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  for (let i = 0; i < 4; i++) { await Ad('/reconcile', {}); await sleep(250); }
  const x2 = await wOf(w2.id);
  check(!w2.error && x2.status === 'queued' && !x2.signature, 'with no second provider, it waits unsigned: ' + JSON.stringify([w2.error, x2.status, !!x2.signature]));
  await sleep(300);
  check(got.some((t) => /No second RPC provider answered for the chain's block height/.test(t || '')), 'and the operator is told why');
  B.mode = 'up';
  let y = await wOf(w2.id);
  for (let i = 0; i < 40 && y.status !== 'sent'; i++) { await Ad('/reconcile', {}); await sleep(250); y = await wOf(w2.id); }
  check(y.status === 'sent' && paid() === 0.4 * SOL, 'both back: sent and paid once: ' + JSON.stringify([y.status, paid() / SOL]));
} catch (e) {
  console.error(e);
  check(false, 'test crashed: ' + (e && e.message));
} finally {
  await stopAll();
  for (const s of servers) s.close();
}
if (failed()) { console.log(`rpc blockheight: ${failed()} check(s) failed`); process.exit(1); }
console.log('rpc blockheight: all checks passed');
process.exit(failed() ? 1 : 0);
