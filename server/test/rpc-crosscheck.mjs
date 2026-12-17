// A deposit counts only when two RPC providers describe it the same way (launch prep round 76). The server credits a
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
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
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
  const A = provider(), B = provider(), C = provider();
  for (const p of [A, B, C]) await listen(p.server);
  const url = (p) => `http://127.0.0.1:${p.server.address().port}/`;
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

  // ---- RPC_URL and one backup
  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) });
  const s1 = await g.send(0.1 * SOL), d1 = await g.confirm(s1);
  check(d1.status === 'credited' && d1.credited === 0.1 * SOL && A.hits > 0 && B.hits > 0, 'both providers agree: credited, and both were asked: ' + JSON.stringify([d1.status, d1.error, A.hits, B.hits]));

  A.mode = 'lie';
  const s2 = await g.send(0.01 * SOL), d2 = await g.confirm(s2);
  check(d2.status === 'pending' && await g.balance() === 0.1 * SOL, 'RPC_URL says 5 SOL arrived where 0.01 did: nothing is credited: ' + JSON.stringify([d2.status, d2.credited, d2.error]));
  await sleep(300);
  const al = got.find((t) => /describe transaction .* differently/.test(t || ''));
  check(!!al && al.includes(s2) && /pause deposits/.test(al), 'the operator hears the providers disagree, and what to do: ' + String(al).slice(0, 160));
  check((await g.confirm(s2)).status === 'pending' && await g.balance() === 0.1 * SOL, 'asked again while it lies: still nothing');
  A.mode = 'up';
  const d2b = await g.confirm(s2);
  check(d2b.status === 'credited' && d2b.credited === 0.01 * SOL && await g.balance() === 0.11 * SOL, 'once both say the same, the real 0.01 SOL is credited: ' + JSON.stringify([d2b.status, d2b.credited]));

  B.mode = 'hide';
  const s3 = await g.send(0.02 * SOL), d3 = await g.confirm(s3);
  check(d3.status === 'pending' && await g.balance() === 0.11 * SOL, 'the backup hasn’t seen it yet: pending');
  B.mode = 'up';
  check((await g.confirm(s3)).status === 'credited' && await g.balance() === 0.13 * SOL, 'once it has: credited');

  B.mode = 'lie';
  const s4 = await g.send(0.01 * SOL);
  check((await g.confirm(s4)).status === 'pending' && await g.balance() === 0.13 * SOL, 'the backup lying: nothing credited either');
  B.mode = 'down';
  check((await g.confirm(s4)).status === 'pending' && await g.balance() === 0.13 * SOL, 'the backup down: it waits, never credited on one word');
  B.mode = 'up';
  check((await g.confirm(s4)).status === 'credited' && await g.balance() === 0.14 * SOL, 'the backup back: credited');
  g.srv.kill();

  // ---- two backups: one down, the other two agree, and deposits keep flowing
  A.mode = B.mode = 'up';
  const g2 = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) + ',' + url(C) });
  B.mode = 'down';
  const d5 = await g2.confirm(await g2.send(0.05 * SOL));
  check(d5.status === 'credited' && d5.credited === 0.05 * SOL, 'with two backups and one down, the other confirms it: credited: ' + JSON.stringify([d5.status, d5.error]));
  A.mode = 'down';
  const d6 = await g2.confirm(await g2.send(0.05 * SOL));
  check(d6.status === 'pending', 'with only one provider answering: it waits');
  A.mode = B.mode = 'up';
  g2.srv.kill();

  // ---- turned off, one lying provider is believed (how every deposit was credited before)
  const g3 = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B), DEPOSIT_CROSSCHECK_LAMPORTS: '0' });
  A.mode = 'lie';
  const d7 = await g3.confirm(await g3.send(0.01 * SOL));
  check(d7.status === 'credited' && d7.credited === 5 * SOL, 'with the check off, a lying RPC_URL’s 5 SOL is credited (what DEPOSIT_CROSSCHECK_LAMPORTS=0 risks): ' + JSON.stringify([d7.status, d7.credited]));
  A.mode = 'up';
  g3.srv.kill();
  rpc.close();
} catch (e) { check(false, 'test crashed: ' + (e.stack || e)); }
for (const s of servers) { s.close(); s.closeAllConnections?.(); }
await stopAll();
if (failed()) { console.log(`rpc cross-check: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc cross-check: all checks passed');
