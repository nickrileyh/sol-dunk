// The bankroll is read from two RPC providers, and the lower counts (launch prep round 79). The bankroll (the hot
// wallet plus the cold reserve addresses) sets the largest bet and the cover check, and the server read it from one
// provider: one that is hacked or lies could say the house holds 500 times what it does, and the server would take
// bets the house could never pay. With RPC_URL_BACKUP set, every balance is read from a second provider too: the lower
// of the two counts, a large gap alerts the operator, and while no second provider answers a balance counts at most
// what both last agreed on. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs, with switchable proxies
// in front standing in for providers.
import http from 'node:http';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { bootServer, admin, stopAll, check as checkH, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const check0 = checkH; const check = (c, m, x) => { if (!c && x !== undefined) console.log('   got:', typeof x === 'string' ? x : JSON.stringify(x)); check0(c, m); };
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  // ---- settings
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(loadConfig({}).CFG.reserveCrossCheck === 1, 'the bankroll is checked by default');
  check(/raise the bankroll/.test(loadConfig(main).warnings.join(' ')), 'on mainnet with one provider, the warning says the bankroll rests on its word');
  check(/RESERVE_CROSSCHECK=0/.test(loadConfig({ ...main, RPC_URL_BACKUP: 'https://b.example,https://c.example', RESERVE_CROSSCHECK: '0' }).warnings.join(' ')), 'turning it off is warned about');
  check(!/RESERVE_CROSSCHECK/.test(loadConfig({ ...main, RPC_URL_BACKUP: 'https://b.example,https://c.example' }).warnings.join(' ')), 'left on, no warning about it');

  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: 'up', 'down' or 'lie' (every balance it gives is 500 times what it is)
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
            if (p.mode === 'lie' && q.method === 'getBalance') {
              const j = JSON.parse(txt);
              if (j.result && typeof j.result.value === 'number') j.result.value *= 500;
              else if (typeof j.result === 'number') j.result *= 500;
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
    const house = Keypair.generate(), cold = Keypair.generate();
    await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 10 * SOL } });
    await rpc.ctl({ airdrop: { address: cold.publicKey.toBase58(), lamports: 40 * SOL } });
    const token = 'reserve-admin-' + 'x'.repeat(40);
    const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: token,
      RESERVE_ADDRESSES: cold.publicKey.toBase58(), RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0',
      ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`, ...env });
    const adm = admin(srv.url, token);
    // the server keeps a reading for 15 s, so each look waits that long first
    let first = true;
    const reserves = async () => { if (!first) await sleep(15_500); first = false; const o = await adm('/overview'); return o.bankroll ? o.bankroll.reserves : null; };
    const maxBets = async () => (await (await fetch(srv.url + '/api/config')).json()).difficulties.map((d) => d.maxBet);
    return { srv, reserves, maxBets };
  }
  const saw = (re) => got.some((x) => re.test(String(x)));

  // ---- two providers
  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) });
  let r = await g.reserves();
  check(r && r.hot === 10 * SOL && r.total === 50 * SOL, 'both telling the truth, the bankroll is what the wallets hold', r && r.total);
  const before = await g.maxBets();

  A.mode = 'lie'; got.length = 0;
  r = await g.reserves();
  check(r.hot === 10 * SOL && r.total === 50 * SOL, 'the provider in use says the house holds 500 times as much: the lower reading counts', r.total);
  await sleep(300);
  check(saw(/very differently/), 'the operator hears the providers disagree', JSON.stringify(got).slice(0,600));
  const during = await g.maxBets();
  check(during.every((m, i) => m <= before[i]), 'the largest bets do not grow on the lie', { before, during });

  // the backup lies instead: the lower still counts
  A.mode = 'up'; B.mode = 'lie';
  r = await g.reserves();
  check(r.total === 50 * SOL, 'with the backup lying, the lower reading still counts', r.total);

  // the backup is down while the one in use lies: nothing above what both last agreed on
  B.mode = 'down'; A.mode = 'lie'; got.length = 0;
  r = await g.reserves();
  check(r.total === 50 * SOL, 'with the backup down, a lie can not raise the bankroll past what both last agreed on', r.total);
  await sleep(300);
  check(saw(/No second RPC provider answered for the house's balances/), 'the operator hears no second provider answered', got);

  // a real deposit while the backup is down counts once both see it again
  A.mode = 'up';
  await rpc.ctl({ airdrop: { address: (await (await fetch(g.srv.url + '/api/config')).json()).house, lamports: 5 * SOL } });
  r = await g.reserves();
  check(r.hot === 10 * SOL, 'with the backup still down, a new balance waits at what both agreed on', r.hot);
  B.mode = 'up';
  r = await g.reserves();
  check(r.hot === 15 * SOL && r.total === 55 * SOL, 'once the backup answers, the new balance counts', JSON.stringify(r));

  // the provider in use slightly behind (a deposit one has not seen): no alert, the lower counts
  got.length = 0;
  A.mode = 'up';
  r = await g.reserves();
  await sleep(300);
  check(!saw(/very differently/), 'providers that agree raise no alert', got);

  // ---- one provider: nothing to compare with (mainnet warns about it)
  A.mode = 'lie';
  const g1 = await game({ RPC_URL: url(A) });
  r = await g1.reserves();
  check(r.total === 25_000 * SOL, 'with one provider, the bankroll rests on its word (documented: mainnet warns)', r.total);
  A.mode = 'up';
} catch (e) {
  console.error(e);
  check(false, 'test crashed: ' + (e && e.message));
} finally {
  await stopAll();
  for (const s of servers) s.close();
}
if (failed()) { console.log(`rpc reserves: ${failed()} check(s) failed`); process.exit(1); }
console.log('rpc reserves: all checks passed');
process.exit(failed() ? 1 : 0);
