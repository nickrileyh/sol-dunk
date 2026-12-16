// A lying RPC provider can't skip the second opinion by naming the hot wallet as a co-signer (security round 145).
// Round 76's cross-check skipped any transaction the hot wallet signed ("its own sends are checked against its own
// records"), but who signed is part of what the provider says: one that lies can describe a player's 0.01 SOL deposit as
// 5 SOL with the hot wallet listed as a second signer, and it was credited on that one provider's word, with no alert.
// Was: from round 76. The server credits a
// deposit on what an RPC provider says the chain holds and can't check that alone: a provider that is hacked or lies
// (or a man in the middle of a plain-http RPC_URL) could describe a 5 SOL transfer that was really 0.01 SOL, or never
// happened, and the house would pay it out. With RPC_URL_BACKUP set, every deposit to the hot wallet is read from a
// second provider too: a disagreement credits nothing and alerts the operator; a second provider that hasn't seen it
// yet (it lags) leaves it pending until it has; three providers keep deposits flowing while one is down. On LiteSVM,
// the real Solana runtime behind test/lib/svm-rpc.mjs, with switchable proxies in front standing in for providers.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s, host = '127.0.0.1') => new Promise((r) => { servers.push(s); s.listen(0, host, r); });
try {
  // ---- settings
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(loadConfig({}).CFG.depositCrossCheck === 1, 'every deposit is checked by default');
  check(/hacked or lies/.test(loadConfig(main).warnings.join(' ')), 'on mainnet with one provider, the warning says deposits rest on its word');
  check(/One RPC_URL_BACKUP/.test(loadConfig({ ...main, RPC_URL_BACKUP: 'https://b.example' }).warnings.join(' ')), 'with one backup, the warning says an outage makes deposits wait');
  check(!/RPC_URL_BACKUP|CROSSCHECK/.test(loadConfig({ ...main, RPC_URL_BACKUP: 'https://b.example,https://c.example' }).warnings.join(' ')), 'with two backups, no warning');
  check(/DEPOSIT_CROSSCHECK_LAMPORTS=0/.test(loadConfig({ ...main, RPC_URL_BACKUP: 'https://b.example', DEPOSIT_CROSSCHECK_LAMPORTS: '0' }).warnings.join(' ')), 'turning it off is warned about');

  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: 'up', 'down', 'hide' (answers that it has never seen a transaction) or 'lie'
  // (multiplies every SOL transfer to the hot wallet by 500, balances too)
  let houseAddr = null;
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
            const one = (x) => {
              if (!x || x.method !== 'getTransaction') return null;
              return x;
            };
            if (one(q) && (p.mode === 'hide' || p.mode === 'lie')) {
              const j = JSON.parse(txt);
              if (p.mode === 'hide') j.result = null;
              else if (j.result) {
                const m = j.result.transaction.message, keys = m.accountKeys, h = keys.indexOf(houseAddr);
                for (const ix of m.instructions) {
                  const d = Buffer.from(bs58.decode(ix.data));
                  if (keys[ix.programIdIndex] === '11111111111111111111111111111111' && d.length === 12 && d.readUInt32LE(0) === 2 && keys[ix.accounts[1]] === houseAddr) {
                    const was = d.readBigUInt64LE(4), now = was * 500n;
                    d.writeBigUInt64LE(now, 4); ix.data = bs58.encode(d);
                    if (h >= 0) j.result.meta.postBalances[h] += Number(now - was);
                  }
                }
                if (p.cosign && h > 0) cosign(j.result, h);
              }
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
  // list the hot wallet as the transaction's second signer: move its key to slot 1 and renumber everything that points
  // at a key (the instructions and the balance lists follow the keys)
  function cosign(r, h) {
    const m = r.transaction.message, keys = m.accountKeys, n = keys.length;
    const order = [0, h, ...[...Array(n).keys()].filter((i) => i !== 0 && i !== h)], at = new Map(order.map((o, i) => [o, i]));
    m.accountKeys = order.map((i) => keys[i]);
    m.header.numRequiredSignatures = Math.max(2, m.header.numRequiredSignatures + 1);
    r.transaction.signatures = [...r.transaction.signatures, r.transaction.signatures[0]];
    for (const ix of m.instructions) { ix.programIdIndex = at.get(ix.programIdIndex); ix.accounts = ix.accounts.map((a) => at.get(a)); }
    for (const k of ['preBalances', 'postBalances']) r.meta[k] = order.map((i) => r.meta[k][i]);
    for (const k of ['preTokenBalances', 'postTokenBalances']) for (const b of r.meta[k] || []) b.accountIndex = at.get(b.accountIndex);
  }
  const A = provider(), B = provider(), C = provider();
  for (const p of [A, B]) await listen(p.server);
  await listen(C.server, '127.0.0.2'); // another host: another company
  const url = (p) => `http://${p.server.address().address}:${p.server.address().port}/`;
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).content); } catch { got.push(b); } res.end('ok'); }); });
  await listen(hook);

  const conn = new Connection(rpc.url, 'confirmed');
  async function game(env) {
    const house = Keypair.generate(); houseAddr = house.publicKey.toBase58();
    const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: 'cross-admin-' + 'x'.repeat(40),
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
    const confirm = (signature) => c.api('/api/deposit/confirm', { signature });
    const balance = async () => (await c.api('/api/me')).balance;
    return { srv, c, send, confirm, balance };
  }

  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) });
  const s1 = await g.send(0.1 * SOL), d1 = await g.confirm(s1);
  check(d1.status === 'credited' && d1.credited === 0.1 * SOL, 'an honest deposit, both agree: credited: ' + JSON.stringify([d1.status, d1.error]));

  A.mode = 'lie';
  const s2 = await g.send(0.01 * SOL), d2 = await g.confirm(s2);
  check(d2.status === 'pending' && await g.balance() === 0.1 * SOL, 'a plain lie (5 SOL where 0.01 came): nothing credited (round 76): ' + JSON.stringify([d2.status, d2.credited]));

  A.cosign = true; got.length = 0; const bHits = B.hits;
  const s3 = await g.send(0.01 * SOL), d3 = await g.confirm(s3);
  check(d3.status !== 'credited' && await g.balance() === 0.1 * SOL, 'the same lie with the hot wallet named as a co-signer: still nothing credited: ' + JSON.stringify([d3.status, d3.credited, await g.balance() / SOL]));
  check(B.hits > bHits, 'and the backup was asked about it: ' + (B.hits - bHits));
  await sleep(300);
  check(got.some((t) => /describe transaction .* differently/.test(t || '') && (t || '').includes(s3)), 'the operator hears the providers disagree: ' + JSON.stringify(got.map((t) => String(t).slice(0, 80))));
  A.mode = 'up'; A.cosign = false;
  const d3b = await g.confirm(s3);
  check(d3b.status === 'credited' && d3b.credited === 0.01 * SOL, 'once both tell the truth, the real 0.01 SOL is credited: ' + JSON.stringify([d3b.status, d3b.credited]));
  g.srv.kill();

  // ---- security round 146: a backup on the same host as RPC_URL (another API key with the same company) is no second
  // opinion. RPC_URL and its same-host backup both lie (the company is hacked), a backup at another company doesn't:
  // the other company is asked, so nothing is credited
  check(/all on a\.example/.test(loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example/?api-key=1', RPC_URL_BACKUP: 'https://A.example/?api-key=2' }).warnings.join(' ')), 'settings: a backup on RPC_URL\'s host is warned about as the same provider');
  check(/must not repeat RPC_URL/.test(loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', RPC_URL_BACKUP: 'https://a.example/' }).errors.join(' ')), 'settings: RPC_URL repeated with a trailing slash is refused');
  check(/count as one provider/.test(loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example/k1', RPC_URL_BACKUP: 'https://a.example/k2,https://b.example' }).warnings.join(' ')), 'settings: two addresses on one host among three are warned about');
  const A2 = provider(); await listen(A2.server);
  A.mode = 'lie'; A.cosign = false; A2.mode = 'lie'; C.mode = 'up';
  const g2 = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(A2) + ',' + url(C) });
  const cHits = C.hits; got.length = 0;
  const s4 = await g2.send(0.01 * SOL), d4 = await g2.confirm(s4);
  check(d4.status !== 'credited' && await g2.balance() === 0, 'RPC_URL and its same-host backup both lie: the other company is asked and nothing is credited: ' + JSON.stringify([d4.status, d4.credited, await g2.balance() / SOL]));
  check(C.hits > cHits, 'the backup at another host was the one asked: ' + (C.hits - cHits));
  A.mode = A2.mode = 'up';
  check((await g2.confirm(s4)).status === 'credited' && await g2.balance() === 0.01 * SOL, 'all honest: the real 0.01 SOL is credited');
  g2.srv.kill();
  rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`rpc co-signer lie: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc co-signer lie: all checks passed');
