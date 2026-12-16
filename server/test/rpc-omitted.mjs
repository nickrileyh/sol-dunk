// A provider can't hide a deposit by leaving it off the hot wallet's list (launch prep round 82). The deposit watcher
// reads only what one provider lists, so one that is hacked or lies could leave a real deposit off the list, and unless
// the player's own page confirmed it, it was never read: the SOL sat in the hot wallet uncredited, with nobody told.
// Now each look also asks a second provider for its list: a transaction it has had for HIDDEN_ALERT_MS that the first
// left off is named to the operator and read anyway, and credited once both providers describe it the same way. On
// LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs, with switchable proxies standing in for providers.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
const listen = (s) => new Promise((r) => { servers.push(s); s.listen(0, '127.0.0.1', r); });
try {
  check(loadConfig({}).CFG.omitScan === 100, 'a second provider lists the newest 100 by default');
  check(loadConfig({ OMIT_SCAN: '5000' }).errors.some((e) => /OMIT_SCAN/.test(e)), 'OMIT_SCAN past 1000 is refused');

  const rpc = await startSvmRpc(), target = new URL(rpc.url);
  // a provider in front of the test node: leaves the signatures in `drop` off every list, and with `hide` also says it
  // has never seen them
  function provider() {
    const p = { drop: new Set(), hide: false };
    p.server = http.createServer((req, res) => {
      const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
        const body = Buffer.concat(b), q = JSON.parse(body.toString());
        const up = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
          const out = []; r.on('data', (d) => out.push(d)); r.on('end', () => {
            let txt = Buffer.concat(out).toString();
            if (q && q.method === 'getSignaturesForAddress' && p.drop.size) {
              const j = JSON.parse(txt);
              if (Array.isArray(j.result)) j.result = j.result.filter((x) => !p.drop.has(x.signature));
              txt = JSON.stringify(j);
            }
            if (q && q.method === 'getTransaction' && p.hide && p.drop.has(q.params[0])) { const j = JSON.parse(txt); j.result = null; txt = JSON.stringify(j); }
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
  const ADM = 'omit-admin-' + 'x'.repeat(40);
  async function game(env) {
    const house = Keypair.generate();
    const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM,
      RPC_TIMEOUT_MS: '1000', WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '1500', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/hook`, ...env });
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
    await rpc.ctl({ airdrop: { address: bs58.encode(kp.publicKey), lamports: 2 * SOL } });
    // the player's wallet sends it and the page is closed before it confirms: only the watcher can find it
    const send = async (lamports) => {
      const { message } = await c.api('/api/deposit/prepare', { lamports });
      const bytes = bs58.decode(message);
      const sig = await conn.sendRawTransaction(Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]).serialize());
      await sleep(100);
      return sig;
    };
    const watch = () => admin(srv.url, ADM)('/watch-deposits', {});
    const balance = async () => (await c.api('/api/me')).balance;
    return { srv, send, watch, balance };
  }

  // ---- RPC_URL leaves a real deposit off its list, but reads it when asked
  const g = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B), HIDDEN_ALERT_MS: '1000' });
  await g.watch();
  const s1 = await g.send(0.05 * SOL); A.drop.add(s1);
  await sleep(1200); // block times are whole seconds
  await g.watch(); await sleep(300);
  check(await g.balance() === 0.05 * SOL, 'a deposit RPC_URL left off its list is found on the backup’s and credited: ' + await g.balance());
  const al = got.find((t) => /left .* off its list/.test(t || ''));
  check(!!al && al.includes(s1) && al.includes(new URL(url(A)).host) && /take it out of RPC_URL/.test(al), 'the operator hears which provider left it off and what to do: ' + String(al).slice(0, 200));
  await g.watch();
  check(await g.balance() === 0.05 * SOL, 'read again on the next look: credited once only');

  // ---- it hides the transaction too: never credited on the backup's word alone, and the operator hears
  A.hide = true;
  const s2 = await g.send(0.03 * SOL); A.drop.add(s2);
  await sleep(1200);
  await g.watch(); await sleep(300);
  check(await g.balance() === 0.05 * SOL, 'RPC_URL hiding it entirely: nothing credited on the backup’s word alone');
  check(got.some((t) => /never seen transaction/.test(t || '') && (t || '').includes(s2)), 'and the operator hears RPC_URL hides it');
  A.hide = false; A.drop.clear();
  await g.watch();
  check(await g.balance() === 0.08 * SOL, 'once RPC_URL stops hiding it: credited');
  g.srv.kill();

  // ---- just landed: a provider a moment behind isn't flagged
  got.length = 0;
  const g2 = await game({ RPC_URL: url(A), RPC_URL_BACKUP: url(B) });
  await g2.watch();
  const s3 = await g2.send(0.02 * SOL); A.drop.add(s3);
  await g2.watch(); await sleep(300);
  check(!got.some((t) => /off its list/.test(t || '')) && await g2.balance() === 0, 'a transaction only seconds old: no alert, nothing credited yet');
  A.drop.clear();
  await g2.watch();
  check(await g2.balance() === 0.02 * SOL, 'listed on the next look: credited as usual');
  g2.srv.kill();
  rpc.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`rpc omitted: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc omitted: all checks passed');
