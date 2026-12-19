// When the RPC provider stops answering. With RPC_URL_BACKUP set, every chain call moves to the next provider when the
// one in use is down, overloaded or too slow, the operator hears which provider (by host only: an RPC address often
// carries an API key) and the server goes back to RPC_URL once it answers again. A real answer from the cluster, such
// as a failed simulation, never moves a call. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs, with a
// switchable proxy in front standing in for the main provider.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Connection, Message, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { RpcFailover, noAnswer, rpcHost, GENESIS, networkMismatch } from '../lib/chain.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = 'not-a-real-key-7f3a9c';
const servers = [];
try {
  // ---- the rule, with stand-in providers
  check(noAnswer(new TypeError('fetch failed')), 'a refused connection is no answer');
  check(noAnswer(new Error('failed to get balance of account X: Error: 503 Service Unavailable: upstream')), 'a 503 is no answer');
  check(noAnswer(new Error('failed to get info: Error: 429 Too Many Requests: slow down')), 'rate limiting is no answer');
  check(noAnswer(new Error('failed to get slot: TimeoutError: The operation was aborted due to timeout')), 'a timeout is no answer');
  check(noAnswer({ message: 'Node is behind by 120 slots', code: -32005 }), 'a node that is behind is no answer');
  check(!noAnswer(new Error('Transaction simulation failed: Error processing Instruction 0: custom program error: 0x1')), 'a failed simulation is an answer');
  check(!noAnswer(new Error('Transaction simulation failed: Blockhash not found')), 'an unknown blockhash is an answer');
  check(!noAnswer(new Error('Invalid param: WrongSize')), 'a bad request is an answer');
  check(rpcHost('https://rpc.example.com/v2/abc?api-key=' + SECRET) === 'rpc.example.com', 'a provider is named by its host alone');

  const alerts = [], warns = [];
  const fakeLog = { alert: (k, t) => alerts.push([k, t]), warn: (m, x) => warns.push(JSON.stringify([m, x])), info() {} };
  const mk = (cfg, beh) => new RpcFailover({ rpc: 'https://main.example/?api-key=' + SECRET, rpcBackup: ['https://backup.example/'], rpcTimeoutMs: 1000, rpcRetryPrimaryMs: 200, ...cfg },
    fakeLog, (url) => ({ ping: async () => beh[url.includes('main') ? 'main' : 'backup'](), hits: 0 }));
  const up = () => 'ok', down = () => { throw new TypeError('fetch failed'); }, sim = () => { throw new Error('Transaction simulation failed: x'); };
  const beh = { main: up, backup: up };
  const f = mk({}, beh), p = f.proxy();
  check(await p.ping() === 'ok' && f.provider === 'main.example' && !alerts.length, 'all well: calls go to RPC_URL, no alerts');
  beh.main = down;
  check(await p.ping() === 'ok' && f.provider === 'backup.example', 'RPC_URL down: the call is answered by the backup');
  check(alerts.length === 1 && alerts[0][0] === 'rpc-failover' && /main\.example stopped answering; the server switched to backup\.example/.test(alerts[0][1]), 'the operator hears which provider it moved to: ' + JSON.stringify(alerts));
  check(!JSON.stringify(alerts).includes(SECRET) && !warns.join().includes(SECRET), 'the API key in the address is in no alert or log line');
  beh.main = sim;
  check(await p.ping() === 'ok' && f.provider === 'backup.example', 'before RPC_URL_RETRY_PRIMARY_MS the backup stays in use');
  await sleep(250);
  let err = null; try { await p.ping(); } catch (e) { err = e.message; }
  check(/simulation failed/.test(err || '') && f.provider === 'main.example', 'once RPC_URL answers again (even with a failed simulation) the server is back on it and that answer stands');
  check(alerts.some(([k]) => k === 'rpc-primary-back'), 'and says so');
  beh.main = down; beh.backup = down; alerts.length = 0;
  err = null; try { await p.ping(); } catch (e) { err = e.message; }
  check(err === 'fetch failed' && alerts.some(([k, t]) => k === 'rpc-down' && /No RPC provider is answering \(main\.example, backup\.example\)/.test(t)), 'nobody answering: the call fails and the operator hears it');
  const solo = new RpcFailover({ rpc: 'https://only.example/' }, fakeLog, () => ({ ping: async () => { throw new TypeError('fetch failed'); } }));
  err = null; try { await solo.proxy().ping(); } catch (e) { err = e.message; }
  check(err === 'fetch failed', 'with no backup a call fails as before');

  // ---- the cluster each provider serves, from its genesis hash
  const G = GENESIS, rnd = 'LocalGenesis1111111111111111111111111111111';
  check(networkMismatch('mainnet-beta', G['mainnet-beta']) === null, 'mainnet on a mainnet provider is fine');
  check(networkMismatch('mainnet-beta', G.devnet) === 'devnet', 'mainnet on a devnet provider is refused (real money on free SOL)');
  check(networkMismatch('mainnet-beta', rnd) === 'a private or local cluster', 'mainnet on a local cluster is refused');
  check(networkMismatch('mainnet-beta', null) === 'a cluster it won\'t name', 'mainnet on a provider that won\'t say is refused');
  check(networkMismatch('devnet', G['mainnet-beta']) === 'mainnet-beta', 'devnet on a mainnet provider is refused (free balances against real SOL)');
  check(networkMismatch('localnet', G['mainnet-beta']) === 'mainnet-beta', 'localnet on a mainnet provider is refused');
  check(networkMismatch('devnet', G.testnet) === 'testnet', 'devnet on a testnet provider is refused');
  check(networkMismatch('devnet', G.devnet) === null && networkMismatch('testnet', G.testnet) === null, 'devnet and testnet on their own providers are fine');
  check(networkMismatch('localnet', rnd) === null && networkMismatch('devnet', null) === null, 'a local test cluster, or a test provider that won\'t say, is fine off mainnet');

  alerts.length = 0;
  const calls = { main: 0, backup: 0 };
  const gen = { main: G['mainnet-beta'], backup: G.devnet };
  const mkNet = (network, want) => new RpcFailover({ network, rpc: 'https://main.example/?api-key=' + SECRET, rpcBackup: ['https://backup.example/'], rpcTimeoutMs: 1000, rpcRetryPrimaryMs: 200 },
    fakeLog, (url) => { const k = url.includes('main') ? 'main' : 'backup'; return { getGenesisHash: async () => { if (gen[k] instanceof Error) throw gen[k]; return gen[k]; }, getBalance: async () => { calls[k]++; return want[k]; } }; });
  const dv = mkNet('devnet', { main: 999, backup: 5 });
  check(await dv.proxy().getBalance() === 5 && calls.main === 0, 'devnet with RPC_URL on mainnet: the call goes to the backup and RPC_URL is never asked');
  check(alerts.some(([k, t]) => k === 'rpc-wrong-network-0' && /RPC_URL \(main\.example\) serves mainnet-beta, but NETWORK is devnet/.test(t)), 'the operator hears which provider is on which cluster: ' + JSON.stringify(alerts));
  check(!JSON.stringify(alerts).includes(SECRET), 'naming it by host alone');
  check(await dv.proxy().getBalance() === 5 && calls.main === 0, 'and it stays unused');
  const dvWrong = await mkNet('devnet', { main: 1, backup: 1 }).checkAll();
  check(dvWrong.length === 1 && /RPC_URL \(main\.example\) serves mainnet-beta/.test(dvWrong[0]), 'at start-up the check names it: ' + JSON.stringify(dvWrong));
  calls.main = calls.backup = 0;
  gen.main = G.devnet; gen.backup = G.devnet;
  const solo2 = new RpcFailover({ network: 'mainnet-beta', rpc: 'https://only.example/' }, fakeLog, () => ({ getGenesisHash: async () => G.devnet, getBalance: async () => { calls.main++; return 7; } }));
  err = null; try { await solo2.proxy().getBalance(); } catch (e) { err = e; }
  check(err && err.wrongNetwork && calls.main === 0, 'mainnet with its only provider on devnet: the call fails and the provider is never asked: ' + (err && err.message));
  gen.main = new TypeError('fetch failed');
  const late = mkNet('devnet', { main: 3, backup: 4 });
  check((await late.checkAll()).length === 0, 'a provider down at start-up doesn\'t stop the start');
  gen.main = G['mainnet-beta'];
  check(await late.proxy().getBalance() === 4 && calls.main === 0, 'it is checked before its first use instead, and skipped when it proves wrong');
  gen.main = G.devnet; gen.backup = G.devnet;
  const ok = mkNet('devnet', { main: 3, backup: 4 });
  check(await ok.proxy().getBalance() === 3 && (await ok.checkAll()).length === 0, 'providers on the right cluster are used as before');
  // launch prep round 134: with the dev endpoints on (a free faucet), a provider that won't say which cluster it serves
  // could be mainnet, so it isn't used; without them it still is (a test provider that won't say)
  calls.main = calls.backup = 0;
  check(networkMismatch('devnet', null, true) === 'a cluster it won\'t name' && networkMismatch('devnet', null) === null, 'with the dev endpoints on, a provider that won\'t say is refused off mainnet');
  const mkDev = (dev) => new RpcFailover({ network: 'devnet', devEndpoints: dev, rpc: 'https://main.example/', rpcBackup: ['https://backup.example/'], rpcTimeoutMs: 1000, rpcRetryPrimaryMs: 200 },
    fakeLog, (url) => { const k = url.includes('main') ? 'main' : 'backup'; return { getGenesisHash: async () => { if (k === 'backup') throw new Error('Method not found'); return G.devnet; }, getBalance: async () => { calls[k]++; if (k === 'main') throw new TypeError('fetch failed'); return 6; } }; });
  err = null; try { await mkDev(true).proxy().getBalance(); } catch (e) { err = e; }
  check(err && calls.backup === 0, 'dev endpoints on, RPC_URL down and a backup that won\'t name its cluster: the backup is never asked: ' + (err && err.message));
  check((await mkDev(true).checkAll()).some((m) => /RPC_URL_BACKUP \(backup\.example\) serves a cluster it won't name/.test(m)), 'and the start-up check names it');
  calls.main = calls.backup = 0;
  check(await mkDev(false).proxy().getBalance() === 6 && calls.backup === 1, 'without the dev endpoints the backup is used as before');
  // security round 458's case: RPC_URL itself won't name its cluster, with the dev endpoints on
  calls.main = calls.backup = 0; alerts.length = 0;
  const gen2 = { main: null, backup: G.devnet };
  const mkDev2 = (dev) => new RpcFailover({ network: 'devnet', devEndpoints: dev, rpc: 'https://main.example/', rpcBackup: ['https://backup.example/'], rpcTimeoutMs: 1000, rpcRetryPrimaryMs: 200 },
    fakeLog, (url) => { const k = url.includes('main') ? 'main' : 'backup'; return { getGenesisHash: async () => gen2[k], getBalance: async () => { calls[k]++; return k === 'main' ? 11 : 12; } }; });
  check(await mkDev2(true).proxy().getBalance() === 12 && calls.main === 0, 'with DEV_ENDPOINTS on, RPC_URL that won\'t name its cluster is never asked');
  check(alerts.some(([k, t]) => k === 'rpc-wrong-network-0' && /a cluster it won't name/.test(t)), 'and the operator hears why');
  check((await mkDev2(true).checkAll()).length === 1, 'at start-up the check names it');
  check(await mkDev2(false).proxy().getBalance() === 11, 'without the dev endpoints such a provider is used as before');

  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/must be http\(s\)/.test(cfg({ RPC_URL_BACKUP: 'ftp://x' }).errors.join(' ')), 'a backup that is not http(s) is refused');
  check(/must not repeat RPC_URL/.test(cfg({ RPC_URL: 'https://a.example', RPC_URL_BACKUP: 'https://a.example' }).errors.join(' ')), 'a backup that is RPC_URL again is refused');
  check(/at least 1000/.test(cfg({ RPC_TIMEOUT_MS: '50' }).errors.join(' ')), 'a timeout under a second is refused');
  check(cfg({ RPC_URL_BACKUP: 'https://b.example,https://c.example' }).CFG.rpcBackup.length === 2, 'several backups, separated by commas');
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(/RPC_URL_BACKUP is not set/.test(loadConfig(main).warnings.join(' ')), 'on mainnet, no backup is warned about');
  check(!/RPC_URL_BACKUP is not set/.test(loadConfig({ ...main, RPC_URL_BACKUP: 'https://b.example' }).warnings.join(' ')), 'and not once one is set');

  // ---- on the chain: deposits and withdrawals carry on while the main provider is down
  const rpc = await startSvmRpc();
  let mode = 'up', primaryHits = 0;
  const target = new URL(rpc.url);
  const proxy = http.createServer((req, res) => {
    let b = []; req.on('data', (d) => b.push(d)); req.on('end', () => {
      primaryHits++;
      if (mode === 'down') { res.writeHead(503, { 'content-type': 'text/plain' }); return res.end('maintenance'); }
      if (mode === 'hang') return; // never answers: the timeout has to catch it
      const up = http.request({ host: target.hostname, port: target.port, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (r) => {
        res.writeHead(r.statusCode, { 'content-type': 'application/json' }); r.pipe(res);
      });
      up.on('error', () => { res.writeHead(502); res.end(); });
      up.end(Buffer.concat(b));
    });
  });
  servers.push(proxy);
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), cold = Keypair.generate();
  const ADM = 'rpc-test-admin-' + 'k'.repeat(40);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: `http://127.0.0.1:${proxy.address().port}/?api-key=${SECRET}`, RPC_URL_BACKUP: rpc.url + ',' + rpc.url.replace(/\/?$/, '/?second'), // two backups: with RPC_URL down the other two still confirm each deposit (round 76)
    RPC_TIMEOUT_MS: '1000', RPC_RETRY_PRIMARY_MS: '1500', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`,
    HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(), ADMIN_TOKEN: ADM,
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(4 * SOL),
    WITHDRAW_WAIT_MS: '2000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0'
  });
  const A = admin(srv.url, ADM);
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 3 * SOL } });
  const kp = nacl.sign.keyPair(), c = apiClient(srv.url); await c.signIn(kp);
  const me = Keypair.fromSecretKey(kp.secretKey);
  await rpc.ctl({ airdrop: { address: me.publicKey.toBase58(), lamports: 2 * SOL } });

  // the player's wallet signs the deposit the server prepares and sends it through its own RPC
  const deposit = async (lamports) => {
    const { message } = await c.api('/api/deposit/prepare', { lamports });
    const bytes = bs58.decode(message);
    const tx = Transaction.populate(Message.from(bytes), [bs58.encode(nacl.sign.detached(bytes, kp.secretKey))]);
    const signature = await conn.sendRawTransaction(tx.serialize());
    await sleep(100);
    return c.api('/api/deposit/confirm', { signature });
  };
  const wStatus = async (id) => (await c.api('/api/me')).withdrawals.find((x) => x.id === id) || {};
  const waitSent = async (id) => { for (let i = 0; i < 60; i++) { await A('/reconcile', {}); const x = await wStatus(id); if (x.status === 'sent') return x; await sleep(150); } return null; };

  const d1 = await deposit(0.5 * SOL);
  check(d1.status === 'credited' && primaryHits > 0, 'all well: a deposit is credited through RPC_URL: ' + JSON.stringify([d1.status, d1.error, primaryHits]));

  mode = 'down';
  const d2 = await deposit(0.3 * SOL);
  check(d2.status === 'credited' && d2.balance === 0.8 * SOL, 'RPC_URL down: a deposit is still prepared and credited: ' + JSON.stringify([d2.status, d2.error, d2.balance]));
  const before = rpc.balance(me.publicKey.toBase58());
  const w1 = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
  const s1 = await waitSent(w1.id);
  check(!!s1 && rpc.balance(me.publicKey.toBase58()) === before + 0.2 * SOL, 'and a withdrawal lands, paid once: ' + JSON.stringify(w1).slice(0, 120));
  const fo = got.find((t) => /stopped answering; the server switched to/.test(t));
  check(!!fo && fo.includes('127.0.0.1:' + target.port), 'the operator hears the switch, naming the backup: ' + JSON.stringify(got));
  check(!got.join(' ').includes(SECRET), 'no alert carries the API key in RPC_URL');

  mode = 'hang';
  await sleep(1600);
  const t0 = Date.now();
  const d3 = await deposit(0.1 * SOL);
  check(d3.status === 'credited' && Date.now() - t0 < 6000, 'a provider that never answers costs a call RPC_TIMEOUT_MS, then the backup answers: ' + JSON.stringify([d3.status, d3.error, Date.now() - t0]));

  mode = 'up';
  await sleep(1600);
  const hits = primaryHits;
  const d4 = await deposit(0.1 * SOL);
  check(d4.status === 'credited' && primaryHits > hits, 'once RPC_URL answers again the server goes back to it');
  const back = got.find((t) => /is answering again; the server is back on it/.test(t));
  check(!!back && !back.includes(SECRET), 'and says so: ' + JSON.stringify(back));
  const health = await fetch(srv.url + '/readyz').then((r) => r.status).catch(() => 0);
  check(health === 200, 'health is fine throughout');
  srv.kill(); rpc.close();

  // ---- a test server whose RPC_URL answers as mainnet won't start (the start-up check in server.mjs catches it first;
  // the provider check in RpcChain is the second line, and covers RPC_URL_BACKUP, which the start-up check doesn't ask)
  const fakeMain = await startSvmRpc({ genesis: GENESIS['mainnet-beta'] });
  let refused = null;
  try {
    const bad = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: fakeMain.url, HOUSE_SECRET: bs58.encode(Keypair.generate().secretKey),
      COLD_ADDRESS: Keypair.generate().publicKey.toBase58(), ADMIN_TOKEN: ADM, WATCH_DEPOSITS: '0' });
    bad.kill();
  } catch (e) { refused = String(e && (e.message || e)); }
  check(!!refused && /Refusing to start: RPC_URL \(127\.0\.0\.1:\d+\) serves mainnet-beta, not localnet|RPC_URL is a mainnet node but NETWORK is localnet/.test(refused), 'NETWORK=localnet with RPC_URL on mainnet: the server refuses to start: ' + String(refused).slice(0, 300));
  fakeMain.close();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed()) { console.log(`rpc failover: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('rpc failover: all checks passed');
