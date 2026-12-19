// The protections around the money: config checks that refuse an unsafe mainnet start, rate limits, country blocking,
// the closed-beta allowlist, the admin API's lock, the origin secret, the page's content security policy, holds on big
// wins and on bot-like precision, voided runs going to review.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { bootServer, clearOfMidnight, apiClient, admin as adminClient, stopAll, check, failed, SERVER } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { FLIGHT } from '../lib/botcheck.mjs';
import { publicIp, tooDeep } from '../lib/http.mjs';
import { createLog } from '../lib/log.mjs';
import { checkNetwork, GENESIS } from '../lib/chain.mjs';
import http from 'node:http';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const SOL = 1e9;
const ADMIN = 'security-test-admin-token-' + 'y'.repeat(32);

// play one level with a bot, returning its taps
function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
// play a whole run, continuing at every checkpoint; returns the final response
async function playRun(c, di, bet, skill, salt) {
  const s = await c.api('/api/run/start', { difficulty: di, lamports: bet, clientSeed: 'sec' + salt });
  if (s.status !== 200) return s;
  let L = 1, seed = s.levelSeed;
  for (;;) {
    const r = await c.api('/api/run/level', { runId: s.runId, level: L, taps: taps(seed, di, L, skill, salt + ':' + L) });
    if (r.status !== 'checkpoint') return r;
    const n = await c.api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed;
  }
}
function runConfig(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); resolve({ code: 'running', out }); }, 8000);
    p.on('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

(async () => {
  // ---- mainnet refuses to start without the settings real money needs
  const bare = await runConfig({ NETWORK: 'mainnet-beta' });
  const need = ['DATABASE_URL', 'TOKEN_SECRET', 'ADMIN_TOKEN', 'HOUSE_SECRET', 'COLD_ADDRESS', 'PUBLIC_URL', 'BLOCKED_COUNTRIES', 'RPC_URL'];
  check(bare.code === 1 && need.every((k) => bare.out.includes(k)), 'mainnet without settings refuses to start, naming each missing one: ' + need.filter((k) => !bare.out.includes(k)));
  const mock = await runConfig({ NETWORK: 'mainnet-beta', MOCK_CHAIN: '1' });
  check(mock.code === 1 && /MOCK_CHAIN can't be used on mainnet/.test(mock.out), 'mainnet refuses the mock chain');
  const weak = await runConfig({ NETWORK: 'devnet', ADMIN_TOKEN: 'short' });
  check(weak.code === 1 && /ADMIN_TOKEN must be at least 32/.test(weak.out), 'a short admin token is refused');

  const trusting = loadConfig({ NETWORK: 'mainnet-beta', TRUST_PROXY: 'true' });
  check(trusting.errors.some((e) => /TRUST_PROXY=true can't be used on mainnet/.test(e)), 'mainnet refuses TRUST_PROXY=true (it would believe a faked X-Forwarded-For)');
  check(!loadConfig({ NETWORK: 'mainnet-beta', TRUST_PROXY: '2' }).errors.some((e) => /TRUST_PROXY/.test(e)), 'mainnet takes a proxy count');
  // round 227: a password in RPC_URL or RPC_URL_BACKUP is refused, and the refusal doesn't print it
  const cred = loadConfig({ RPC_URL: 'https://user:RpcPass999@rpc.example.com/', RPC_URL_BACKUP: 'https://rpc.other.example/,https://u:BackPass77@rpc.third.example/' });
  check(cred.errors.some((e) => /^RPC_URL can't carry a user name or password/.test(e)) && cred.errors.some((e) => /^RPC_URL_BACKUP can't carry a user name or password/.test(e)) && !/RpcPass999|BackPass77/.test(JSON.stringify([cred.errors, cred.warnings])), 'an RPC address with a password is refused without printing it');
  // round 236: a number that switched a protection off went through unremarked, mainnet included
  for (const [env, re] of [[{ REQUEST_TIMEOUT_MS: '0' }, /REQUEST_TIMEOUT_MS/], [{ ALERT_WINDOW_MS: '-1' }, /ALERT_WINDOW_MS/], [{ TOKEN_DAYS: '-1' }, /TOKEN_DAYS/],
    [{ CHECKPOINT_TIMEOUT_MS: '0' }, /CHECKPOINT_TIMEOUT_MS/], [{ PLAYING_TIMEOUT_MS: '0' }, /PLAYING_TIMEOUT_MS/]]) {
    check(loadConfig(env).errors.some((e) => re.test(e)), 'the server refuses ' + JSON.stringify(env));
  }
  for (const [env, re] of [[{ BOT_SCORE_REVIEW: '80' }, /BOT_SCORE_REVIEW/], [{ BOT_SCORE_REVIEW: '0' }, /BOT_SCORE_REVIEW/], [{ TOKEN_DAYS: '3650' }, /TOKEN_DAYS/], [{ PLAYING_TIMEOUT_MS: '86400000' }, /PLAYING_TIMEOUT_MS/]]) {
    check(loadConfig({ NETWORK: 'mainnet-beta', ...env }).errors.some((e) => re.test(e)), 'mainnet refuses ' + JSON.stringify(env));
  }
  check(!loadConfig({ NETWORK: 'mainnet-beta' }).errors.some((e) => /REQUEST_TIMEOUT_MS|ALERT_WINDOW_MS|TOKEN_DAYS|TIMEOUT_MS|BOT_SCORE_REVIEW/.test(e)), 'the defaults pass on mainnet');
  check(!loadConfig({ BOT_SCORE_REVIEW: '2', PLAYING_TIMEOUT_MS: '1000', REQUEST_TIMEOUT_MS: '3000' }).errors.length, 'the test settings still pass off mainnet: ' + JSON.stringify(loadConfig({ BOT_SCORE_REVIEW: '2', PLAYING_TIMEOUT_MS: '1000', REQUEST_TIMEOUT_MS: '3000' }).errors));
  check(!loadConfig({ RPC_URL: 'https://rpc.example.com/?api-key=abc123' }).errors.some((e) => /RPC_URL/.test(e)), 'an RPC_URL with its key in the query is fine');
  const fullEnv0 = {
    NETWORK: 'mainnet-beta', DATABASE_URL: 'postgres://x', TOKEN_SECRET: '0123456789abcdef'.repeat(4), ADMIN_TOKEN: 'fedcba9876543210'.repeat(4), ADMIN_TOKENS: 'sam=' + '13579bdf02468ace'.repeat(4), HOUSE_KEY_FILE: '/run/secrets/house_key',
    COLD_ADDRESS: 'So11111111111111111111111111111111111111112', PUBLIC_URL: 'https://play.example.com', BLOCKED_COUNTRIES: 'US,GB', RPC_URL: 'https://rpc.example.com', RPC_URL_BACKUP: 'https://rpc2.example.com,https://rpc3.example.com', BLOCKED_WALLETS: 'So11111111111111111111111111111111111111112', HEARTBEAT_URL: 'https://hc.example.com/ping/abc', BACKUP_STATUS_FILE: '/backups/status.json',
    TRUST_PROXY: '1', IP_HEADER: 'cf-connecting-ip', ADMIN_IPS: '203.0.113.7', ALERT_WEBHOOK_URL: 'https://hooks.example.com/x', ORIGIN_SECRET: 'a1b2c3d4e5f60789a1b2c3d4e5f60789', WITHDRAW_DAY_USER_LAMPORTS: '5000000000', WITHDRAW_DAY_TOTAL_LAMPORTS: '20000000000',
    TERMS_VERSION: '2027-01', TERMS_URL: 'https://play.example.com/terms', METRICS_TOKEN: '9f8e7d6c5b4a3210'.repeat(4)
  };
  const full = { ...loadConfig(fullEnv0), env0: fullEnv0 };
  check(full.errors.length === 0 && full.warnings.length === 0, 'a complete mainnet configuration passes: ' + JSON.stringify([full.errors, full.warnings]));
  // security round 123: the daily withdrawal limits hold a bot past the new-account review to a few SOL a day, so mainnet needs both
  for (const k of ['WITHDRAW_DAY_USER_LAMPORTS', 'WITHDRAW_DAY_TOTAL_LAMPORTS']) {
    for (const v of [undefined, '0']) {
      const env = { ...full.env0 }; if (v === undefined) delete env[k]; else env[k] = v;
      check(loadConfig(env).errors.some((e) => new RegExp(k + ' is required on mainnet').test(e)), `mainnet refuses to start with ${k} ${v === undefined ? 'missing' : 'at 0'}`);
    }
  }
  check(!loadConfig({ NETWORK: 'devnet' }).errors.some((e) => /WITHDRAW_DAY/.test(e)), 'devnet starts without the daily withdrawal limits');
  check(loadConfig({ ...full.env0, WITHDRAW_DAY_USER_LAMPORTS: '30000000000' }).warnings.some((w) => /WITHDRAW_DAY_USER_LAMPORTS is above WITHDRAW_DAY_TOTAL_LAMPORTS/.test(w)), 'a per-player day limit above the total is warned about');
  // launch prep round 62: a setting that turns off, or loosens past what was measured, a check that holds a bot's winnings
  // is warned about on mainnet (all are on by default, so the complete configuration above has no warning)
  for (const [env, re] of [[{ NEW_WIN_REVIEW_LAMPORTS: '0' }, /NEW_WIN_REVIEW_LAMPORTS is 0/], [{ NEW_WIN_RESULTS: '0' }, /NEW_WIN_RESULTS is 0/], [{ YOUNG_PROFIT_LAMPORTS: '0' }, /YOUNG_PROFIT_LAMPORTS is 0.*lose in duels and the pot more than it put in/],
    [{ SHARP_RTP: '1.2' }, /SHARP_RTP is 1\.2/], [{ SHARP_Z: '9' }, /winner check is set looser/], [{ SHARP_Z_MIN_RUNS: '1000' }, /winner check is set looser/], [{ SHARP_MIN_RUNS: '2000' }, /winner check is set looser/],
    [{ BOT_SCORE_REVIEW: '1' }, /BOT_SCORE_REVIEW is 1 or more/], [{ NET48_COVER_SHARE: '0' }, /NET48_COVER_SHARE=0/], [{ SPECIAL_MAX_STAKE_LAMPORTS: '1000000000' }, /SPECIAL_MAX_STAKE_LAMPORTS is 1 SOL/], [{ BIG_WIN_LAMPORTS: '10000000000' }, /BIG_WIN_LAMPORTS is 10 SOL/]]) {
    const r = loadConfig({ ...full.env0, ...env });
    check(r.errors.length === 0 && r.warnings.length === 1 && re.test(r.warnings[0]), `mainnet warns, once, about ${Object.entries(env)[0].join('=')}: ` + JSON.stringify(r.warnings).slice(0, 160));
    check(!loadConfig({ NETWORK: 'devnet', ...env }).warnings.some((w) => re.test(w)), `devnet says nothing about ${Object.keys(env)[0]}`);
  }
  check(loadConfig({ ...full.env0, SHARP_RTP: '1.1', SHARP_Z: '5', BIG_WIN_LAMPORTS: '5000000000' }).warnings.length === 0, 'settings a little looser than the defaults, inside what was measured, start quietly');
  // with Cloudflare in front of the bundled Caddy, TRUST_PROXY=2 alone gives every player a Cloudflare address
  check(loadConfig({ NETWORK: 'mainnet-beta', TRUST_PROXY: '2' }).warnings.some((w) => /IP_HEADER is not set/.test(w)), 'mainnet warns about TRUST_PROXY=2 with no IP_HEADER');
  check(loadConfig({ NETWORK: 'mainnet-beta', IP_HEADER: 'cf-connecting-ip' }).errors.some((e) => /IP_HEADER is set without ORIGIN_SECRET/.test(e)), 'mainnet refuses IP_HEADER with no ORIGIN_SECRET (security round 154)');
  // the links the money rides on: a database or RPC across a network must be encrypted on mainnet
  const fullEnv = { ...Object.fromEntries(Object.entries({
    NETWORK: 'mainnet-beta', DATABASE_URL: 'postgres://x', TOKEN_SECRET: '0123456789abcdef'.repeat(4), ADMIN_TOKEN: 'fedcba9876543210'.repeat(4), ADMIN_TOKENS: 'sam=' + '13579bdf02468ace'.repeat(4), HOUSE_KEY_FILE: '/run/secrets/house_key',
    COLD_ADDRESS: 'So11111111111111111111111111111111111111112', PUBLIC_URL: 'https://play.example.com', BLOCKED_COUNTRIES: 'US,GB', RPC_URL: 'https://rpc.example.com', RPC_URL_BACKUP: 'https://rpc2.example.com,https://rpc3.example.com', BLOCKED_WALLETS: 'So11111111111111111111111111111111111111112', HEARTBEAT_URL: 'https://hc.example.com/ping/abc', BACKUP_STATUS_FILE: '/backups/status.json',
    TRUST_PROXY: '1', IP_HEADER: 'cf-connecting-ip', ADMIN_IPS: '203.0.113.7', ALERT_WEBHOOK_URL: 'https://hooks.example.com/x', ORIGIN_SECRET: 'a1b2c3d4e5f60789a1b2c3d4e5f60789', WITHDRAW_DAY_USER_LAMPORTS: '5000000000', WITHDRAW_DAY_TOTAL_LAMPORTS: '20000000000',
    TERMS_VERSION: '2027-01', TERMS_URL: 'https://play.example.com/terms', METRICS_TOKEN: '9f8e7d6c5b4a3210'.repeat(4) })) };
  const link = (env) => { const r = loadConfig({ ...fullEnv, ...env }); return [r.errors.join(' | '), r.warnings.join(' | ')]; };
  // round 228: mainnet refuses the deploy kit's example database password, without printing it
  for (const db of ['postgres://soldunk:change-me@db:5432/soldunk', 'postgres://u:postgres@db:5432/x', 'postgres://u:aaaabbbb@db:5432/x'])
    check(/database password in DATABASE_URL .* is the example's or guessable/.test(link({ DATABASE_URL: db })[0]), 'mainnet refuses a stock database password: ' + db.replace(/:[^:@]*@/, ':***@'));
  check(!link({ DATABASE_URL: 'postgres://u:change-me@db:5432/x' }).join('').includes('change-me'), 'and the refusal doesn\'t print it');
  check(link({ DATABASE_URL: 'postgres://soldunk:9f86d081884c7d65@db:5432/soldunk' }).join('') === '', 'the bundled database on the deployment\'s own network needs no encryption');
  check(link({ DATABASE_URL: 'postgres://u@/soldunk?host=/var/run/postgresql' }).join('') === '' && link({ DATABASE_URL: 'postgres://u:9f86d081884c7d65@127.0.0.1/soldunk' }).join('') === '', 'nor one on the same machine');
  check(/DATABASE_URL reaches db\.example\.com without encryption/.test(link({ DATABASE_URL: 'postgres://u:9f86d081884c7d65@db.example.com:5432/soldunk' })[0]), 'mainnet refuses a managed database reached in plain text');
  check(/DATABASE_URL reaches db\.example\.com without encryption/.test(link({ DATABASE_URL: 'postgres://u:9f86d081884c7d65@db.example.com/soldunk?sslmode=disable' })[0]) && /10\.0\.0\.5 without/.test(link({ DATABASE_URL: 'postgres://u:9f86d081884c7d65@10.0.0.5/soldunk' })[0]), 'with sslmode=disable too, and over a private network address');
  check(link({ DATABASE_URL: 'postgres://u:9f86d081884c7d65@db.example.com/soldunk?sslmode=verify-full' }).join('') === '', 'and takes it with sslmode=verify-full');
  const nv = link({ DATABASE_URL: 'postgres://u:9f86d081884c7d65@db.example.com/soldunk?sslmode=no-verify' });
  check(nv[0] === '' && /sslmode=no-verify/.test(nv[1]), 'an encrypted link whose certificate isn\'t checked starts, with a warning');
  check(/RPC_URL must be an https:\/\/ address on mainnet/.test(link({ RPC_URL: 'http://rpc.example.com' })[0]) && /RPC_URL_BACKUP must be an https/.test(link({ RPC_URL_BACKUP: 'http://rpc2.example.com' })[0]), 'mainnet refuses an RPC provider reached in plain text (a fake answer could credit a deposit)');
  check(!/RPC_URL/.test(link({ RPC_URL: 'http://127.0.0.1:8899' })[0]), 'but takes a node on the same machine');
  check(/ALERT_WEBHOOK_URL is plain http/.test(link({ ALERT_WEBHOOK_URL: 'http://hooks.example.com/x' })[1]), 'a plain-http alert webhook is warned about');
  check(loadConfig({ NETWORK: 'devnet', DATABASE_URL: 'postgres://u:pw@db.example.com/x', RPC_URL: 'http://rpc.example.com' }).errors.length === 0, 'devnet keeps its freedom');
  {
    // a long but guessable secret, or one secret used in two places, is refused on mainnet
    const base = { NETWORK: 'mainnet-beta', DATABASE_URL: 'postgres://x', HOUSE_KEY_FILE: '/run/secrets/house_key', COLD_ADDRESS: 'So11111111111111111111111111111111111111112', PUBLIC_URL: 'https://play.example.com', BLOCKED_COUNTRIES: 'US,GB', RPC_URL: 'https://rpc.example.com', TRUST_PROXY: '2' };
    const rep = loadConfig({ ...base, TOKEN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_TOKEN: 'a'.repeat(64) });
    check(rep.errors.some((e) => /ADMIN_TOKEN looks guessable/.test(e)), 'mainnet refuses an admin token of one letter repeated');
    const same = loadConfig({ ...base, TOKEN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_TOKEN: '0123456789abcdef'.repeat(3) });
    check(same.errors.some((e) => /TOKEN_SECRET and ADMIN_TOKEN must be different/.test(e)), 'mainnet refuses the same value as the token secret and the admin token');
    const orig = loadConfig({ ...base, TOKEN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_TOKEN: 'fedcba9876543210'.repeat(3), ORIGIN_SECRET: 'fedcba9876543210'.repeat(3) });
    check(orig.errors.some((e) => /ADMIN_TOKEN and ORIGIN_SECRET must be different/.test(e)), 'mainnet refuses the CDN\'s origin secret being the admin token');
    const mt = loadConfig({ ...base, TOKEN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_TOKEN: 'fedcba9876543210'.repeat(3), METRICS_TOKEN: 'm'.repeat(40) });
    check(mt.errors.some((e) => /METRICS_TOKEN looks guessable/.test(e)), 'and a metrics token of one letter repeated');
    const st = loadConfig({ ...base, TOKEN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_TOKEN: 'fedcba9876543210'.repeat(3), ADMIN_TOKENS: 'sam=' + 'b'.repeat(40) });
    check(st.errors.some((e) => /ADMIN_TOKENS \(sam\) looks guessable/.test(e)), 'and a second operator\'s token of one letter repeated');
  }
  check(full.CFG.depositCommitment === 'finalized' && full.CFG.withdrawCommitment === 'finalized' && full.CFG.devEndpoints === false && full.CFG.domain === 'play.example.com', 'mainnet waits for finality and has no dev endpoints');

  // ---- the RPC node must be on the network NETWORK names: a mainnet node with NETWORK left at devnet would run real SOL
  // with the dev endpoints allowed and every mainnet check off
  {
    let genesis = GENESIS['mainnet-beta'];
    const fake = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(genesis === null ? { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } } : { jsonrpc: '2.0', id: 1, result: genesis })); }); });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const rpcUrl = `http://127.0.0.1:${fake.address().port}`;
    const devOnMain = await runConfig({ NETWORK: 'devnet', RPC_URL: rpcUrl, DEV_ENDPOINTS: '1' });
    check(devOnMain.code === 1 && /RPC_URL is a mainnet node but NETWORK is devnet/.test(devOnMain.out), 'a server whose RPC is a mainnet node refuses to start unless NETWORK is mainnet-beta');
    check((await checkNetwork({ rpc: rpcUrl, network: 'mainnet-beta' })).error === undefined, 'a mainnet node with NETWORK=mainnet-beta is fine');
    genesis = GENESIS.devnet;
    check(/NETWORK is mainnet-beta but RPC_URL is a devnet node/.test((await checkNetwork({ rpc: rpcUrl, network: 'mainnet-beta' })).error || ''), 'NETWORK=mainnet-beta on a devnet node is refused');
    check(!(await checkNetwork({ rpc: rpcUrl, network: 'devnet' })).error && !(await checkNetwork({ rpc: rpcUrl, network: 'localnet' })).error, 'a devnet node is fine for devnet and localnet');
    genesis = 'LocalTestValidatorGenesis11111111111111111';
    check(!(await checkNetwork({ rpc: rpcUrl, network: 'localnet' })).error, 'a local validator is fine for localnet');
    // round 457: a node that won't say which network it is on, with the dev endpoints (a free faucet) on, is refused: it
    // could be a mainnet node, where faucet SOL could be withdrawn
    genesis = null;
    const blind = await runConfig({ NETWORK: 'devnet', RPC_URL: rpcUrl, DEV_ENDPOINTS: '1' });
    check(blind.code === 1 && /didn't say which network it is on, and DEV_ENDPOINTS is on/.test(blind.out), 'with the dev endpoints on, a node that won\'t say its network is refused: ' + blind.code);
    check(/DEV_ENDPOINTS is on/.test((await checkNetwork({ rpc: 'http://127.0.0.1:9', network: 'devnet', devEndpoints: true })).error || ''), 'and so is a node that can\'t be reached');
    const quiet = await checkNetwork({ rpc: rpcUrl, network: 'devnet' });
    check(!quiet.error && /didn't say/.test(quiet.warning || ''), 'without the dev endpoints it stays a warning');
    // launch prep round 134: RPC_URL_BACKUP is asked too. The server moves to a backup when RPC_URL stops answering, so a
    // backup on mainnet (or one that won't say, with the dev endpoints on) would carry the faucet's SOL there just the same
    let bgen = GENESIS['mainnet-beta'];
    const fake2 = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(bgen === null ? { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } } : { jsonrpc: '2.0', id: 1, result: bgen })); }); });
    await new Promise((r) => fake2.listen(0, '127.0.0.1', r));
    const backupUrl = `http://127.0.0.1:${fake2.address().port}`;
    genesis = GENESIS.devnet;
    const backOnMain = await runConfig({ NETWORK: 'devnet', RPC_URL: rpcUrl, RPC_URL_BACKUP: backupUrl, DEV_ENDPOINTS: '1' });
    check(backOnMain.code === 1 && /RPC_URL_BACKUP is a mainnet node but NETWORK is devnet/.test(backOnMain.out), 'a backup RPC node on mainnet stops the start too: ' + backOnMain.code);
    bgen = null;
    const backBlind = await runConfig({ NETWORK: 'devnet', RPC_URL: rpcUrl, RPC_URL_BACKUP: backupUrl, DEV_ENDPOINTS: '1' });
    check(backBlind.code === 1 && /backup RPC node \(127\.0\.0\.1:\d+\) didn't say which network it is on, and DEV_ENDPOINTS is on/.test(backBlind.out), 'and so does a backup that won\'t say, with the dev endpoints on: ' + backBlind.code);
    const backQuiet = await checkNetwork({ rpc: rpcUrl, rpcBackup: [backupUrl], network: 'devnet' });
    check(!backQuiet.error && /backup RPC node .*didn't say/.test(backQuiet.warning || ''), 'without the dev endpoints a backup that won\'t say is a warning');
    bgen = GENESIS.devnet;
    check(!(await checkNetwork({ rpc: rpcUrl, rpcBackup: [backupUrl], network: 'devnet', devEndpoints: true })).error, 'two devnet nodes are fine');
    bgen = GENESIS['mainnet-beta'];
    check(/NETWORK is mainnet-beta but RPC_URL is a devnet node/.test((await checkNetwork({ rpc: rpcUrl, rpcBackup: [backupUrl], network: 'mainnet-beta' })).error || ''), 'RPC_URL is still checked first');
    fake2.close();
    fake.close();
  }

  // ---- rate limits, country blocking, the page's security headers
  const s1 = await bootServer({ RATE_LIMIT: '1', BLOCKED_COUNTRIES: 'US,KP', ADMIN_TOKEN: ADMIN, MIN_REALTIME: '0.9' });
  const c1 = apiClient(s1.url);
  const { address } = await c1.signIn();
  await c1.api('/api/dev/faucet', { lamports: 2 * SOL });
  const codes = [];
  for (let i = 0; i < 35; i++) codes.push((await c1.api('/api/auth/nonce', { address })).status);
  check(codes.slice(0, 28).every((x) => x === 200) && codes.includes(429), 'sign-in is rate limited per IP: ' + codes.slice(-6));
  const us = await c1.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'geo1' }, { 'cf-ipcountry': 'US' });
  check(us.status === 451, 'a run from a blocked country is refused (451)');
  const fr = await c1.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'geo2' }, { 'cf-ipcountry': 'FR' });
  check(fr.status === 200, 'a run from an allowed country is fine');
  // abandon it quickly: a level submitted instantly is voided, and the void goes to review
  const v = await c1.api('/api/run/level', { runId: fr.runId, level: 1, taps: taps(fr.levelSeed, 0, 1, 'perfect', 'v') });
  check(v.status === 400 && /real time/.test(v.error), 'an instant level is voided');
  const A1 = adminClient(s1.url, ADMIN);
  check((await A1('/reviews')).reviews.some((r) => r.kind === 'void' && r.address === address), 'a voided run is in the review queue');
  const wus = await c1.api('/api/withdraw', { lamports: 0.1 * SOL }, { 'cf-ipcountry': 'US' });
  check(wus.status !== 451 && wus.status === 'sent', 'withdrawals stay open from a blocked country (nobody is cut off from their money): ' + wus.status);
  const page = await fetch(s1.url + '/');
  const csp = page.headers.get('content-security-policy') || '';
  check(page.status === 200 && /script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')+/.test(csp) && /frame-ancestors 'none'/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), 'the page has a hash-based script policy and can\'t be framed');
  check(page.headers.get('x-frame-options') === 'DENY' && page.headers.get('x-content-type-options') === 'nosniff', 'security headers set');
  check((await fetch(s1.url + '/', { headers: { 'cf-ipcountry': 'KP' } })).status === 451, 'the page is refused from a blocked country');
  // the page goes out brotli-packed to browsers that take br, once the start-up packing is done, gzipped to those that
  // take only gzip (launch prep round 105), and plain otherwise
  const raw = (ae) => new Promise((resolve, reject) => http.get(s1.url + '/', { headers: { 'accept-encoding': ae } }, (r) => {
    const parts = []; r.on('data', (d) => parts.push(d)); r.on('end', () => resolve({ h: r.headers, body: Buffer.concat(parts) }));
  }).on('error', reject));
  let br;
  for (let i = 0; i < 100 && !(br && br.h['content-encoding'] === 'br'); i++) { if (br) await new Promise((r) => setTimeout(r, 100)); br = await raw('gzip, deflate, br'); }
  const plain = await raw('identity');
  check(br.h['content-encoding'] === 'br' && /accept-encoding/i.test(br.h.vary || '') && /text\/html/.test(br.h['content-type']), 'the page is sent brotli-packed when the browser takes br: ' + br.h['content-encoding']);
  check(!plain.h['content-encoding'] && /accept-encoding/i.test(plain.h.vary || '') && zlib.brotliDecompressSync(br.body).equals(plain.body), 'it unpacks to exactly the plain page, which goes to browsers without br');
  check(br.body.length < plain.body.length * 0.3 && br.h['content-security-policy'] === plain.h['content-security-policy'], 'packed it is under a third of the size, with the same script policy: ' + br.body.length + ' of ' + plain.body.length);
  check((await raw('br;q=0, gzip')).h['content-encoding'] === 'gzip', 'a browser that turns br down gets gzip');
  check(!(await raw('br;q=0, gzip;q=0')).h['content-encoding'], 'and one that turns both down gets the plain page');
  check((await raw('gzip, deflate, br')).h.etag !== plain.h.etag, 'the packed and plain pages have different ETags, so caches keep them apart');
  const junk = await fetch(s1.url + '/api/withdraw', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  check(junk.status === 400, 'malformed JSON is a 400');
  // admin lock
  check((await adminClient(s1.url, 'wrong-' + ADMIN)('/overview')).status === 401, 'admin API refuses a wrong token');
  check((await (await fetch(s1.url + '/api/admin/overview')).status) === 401, 'admin API refuses no token');
  check((await A1('/overview')).network === 'devnet', 'admin API works with the token');
  s1.kill();
  const s0 = await bootServer({});
  check((await adminClient(s0.url, ADMIN)('/overview')).status === 404, 'without ADMIN_TOKEN there is no admin API');
  s0.kill();

  // ---- closed beta: only listed wallets sign in; the operator adds and removes them
  const inKp = nacl.sign.keyPair(), outKp = nacl.sign.keyPair();
  const s2 = await bootServer({ ACCESS: 'allowlist', ALLOWLIST: '', ADMIN_TOKEN: ADMIN });
  const A2 = adminClient(s2.url, ADMIN);
  await A2('/allowlist', { add: [bs58.encode(inKp.publicKey)] });
  const ci = apiClient(s2.url), co = apiClient(s2.url);
  const ri = await ci.signIn(inKp), ro = await co.signIn(outKp);
  check(ri.r.token && !ro.r.token && ro.r.status === 403, 'closed beta: a listed wallet signs in, another is refused');
  await A2('/allowlist', { remove: [bs58.encode(inKp.publicKey)] });
  const rs = await ci.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'offlist1' });
  check(rs.status === 403 && /closed beta/.test(rs.error || ''), 'closed beta: removing a wallet stops its play');
  check((await ci.api('/api/me')).status === 200, 'closed beta: but it can still see its balance to withdraw it (launch prep round 100)');
  s2.kill();

  // ---- the origin secret: only the proxy (which adds it) may reach the server
  const s3 = await bootServer({ ORIGIN_SECRET: 'origin-secret-value' });
  check((await fetch(s3.url + '/api/config')).status === 403, 'origin secret: a request without it is refused');
  check((await fetch(s3.url + '/api/config', { headers: { 'x-origin-secret': 'origin-secret-value' } })).status === 200, 'origin secret: with it, fine');
  check((await fetch(s3.url + '/healthz')).status === 200, 'origin secret: the health check stays open');
  s3.kill();

  // ---- a big win holds withdrawals for review
  const s4 = await bootServer({ BIG_WIN_LAMPORTS: String(0.02 * SOL), ADMIN_TOKEN: ADMIN, BOT_SCORE_REVIEW: '2' });
  // as in the new-account check below: a perfect bot that keeps playing reaches enough rings, nearly all swishes, to be
  // limited for its swish rate, which also holds a withdrawal and failed the release check once in a while. So each
  // account plays at most two runs, and a fresh one tries if neither won big.
  let c4 = null, me4 = null, won = null;
  for (let a = 0; a < 4 && !won; a++) {
    c4 = apiClient(s4.url); me4 = await c4.signIn(); await c4.api('/api/dev/faucet', { lamports: 1 * SOL });
    for (let i = 0; i < 2 && !won; i++) { const r = await playRun(c4, 0, 0.01 * SOL, 'perfect', 'bw' + a + 'x' + i); if (r.payoutLamports >= 0.02 * SOL) won = r; }
  }
  check(won && won.hold === true, 'a big win puts a hold on the account: ' + JSON.stringify(won && [won.status, won.payoutLamports, won.hold]));
  const wb = await c4.api('/api/withdraw', { lamports: 0.05 * SOL });
  check(wb.status === 'review', 'with a hold, a withdrawal waits for review: ' + wb.status);
  const A4 = adminClient(s4.url, ADMIN);
  await A4(`/users/${me4.address}/release`, {});
  const wb2 = await c4.api('/api/withdraw', { lamports: 0.05 * SOL });
  // this check failed once on GitHub (Dec 11) and never here; if it fails again, the reasons say which rule held it
  const why2 = wb2.status === 'sent' ? '' : ' ' + JSON.stringify((await A4('/reviews')).reviews.filter((r) => r.kind === 'withdrawal').map((r) => r.details && r.details.reasons));
  check(wb2.status === 'sent', 'released: withdrawals go out again: ' + wb2.status + why2);
  s4.kill();

  // ---- bot-like precision holds withdrawals; a strong human-like player doesn't
  const s5 = await bootServer({ ADMIN_TOKEN: ADMIN, BIG_WIN_LAMPORTS: String(1000 * SOL), BIG_WIN_X: '100000' });
  const bot = apiClient(s5.url), human = apiClient(s5.url);
  await bot.signIn(); await human.signIn();
  await bot.api('/api/dev/faucet', { lamports: 5 * SOL }); await human.api('/api/dev/faucet', { lamports: 5 * SOL });
  let botHeld = null;
  for (let i = 0; i < 6 && !botHeld; i++) { const r = await playRun(bot, 0, 0.001 * SOL, 'perfect', 'pb' + i); if (r.hold) botHeld = r; }
  const A5 = adminClient(s5.url, ADMIN);
  const holds = (await A5('/reviews')).reviews.filter((r) => r.kind === 'hold' && r.details.reason === 'tap precision');
  check(botHeld && holds.length === 1 && holds[0].details.score >= 0.8, 'a perfect bot is held for review after ~80 rings: ' + JSON.stringify(holds[0] && holds[0].details));
  let humanHeld = false, rings = 0;
  for (let i = 0; i < 12; i++) { const r = await playRun(human, 0, 0.001 * SOL, 'pro', 'ph' + i); if (r.hold) humanHeld = true; rings += (r.outcomes || []).length; }
  const hu = await A5(`/users/${(await human.api('/api/me')).address}`);
  check(!humanHeld && hu.user.bot.n >= 80 && hu.user.bot.score < 0.5, 'a strong human-like player is not held: ' + JSON.stringify(hu.user.bot));
  s5.kill();

  // ---- a new account taking out more than it put in, before the tap check can judge it, waits for review
  const s6 = await bootServer({ ADMIN_TOKEN: ADMIN, NEW_WIN_REVIEW_LAMPORTS: String(0.01 * SOL), BIG_WIN_LAMPORTS: String(1000 * SOL), BIG_WIN_X: '100000', BOT_SCORE_REVIEW: '2' });
  // A perfect bot wins most runs (up to 48 rings each) but busts about 1 run in 16. An account that kept playing
  // through busts could reach 120 rings, nearly all swishes, and be limited for its swish rate, which also sends a
  // withdrawal to review. So each account plays at most two runs (96 rings), and a fresh one tries if both bust.
  const loser = apiClient(s6.url);
  await loser.signIn(); await loser.api('/api/dev/faucet', { lamports: 0.2 * SOL });
  let nw = null, bal = 0;
  for (let a = 0; a < 4 && bal < 0.24 * SOL; a++) {
    nw = apiClient(s6.url); await nw.signIn(); await nw.api('/api/dev/faucet', { lamports: 0.2 * SOL }); bal = 0;
    for (let i = 0; i < 2 && bal < 0.24 * SOL; i++) { await playRun(nw, 0, 0.01 * SOL, 'perfect', 'nw' + a + 'x' + i); bal = (await nw.api('/api/me')).balance; }
  }
  check(bal >= 0.24 * SOL, 'the new account is ahead: ' + bal);
  const n1 = await nw.api('/api/withdraw', { lamports: 0.2 * SOL });
  const A6 = adminClient(s6.url, ADMIN);
  const why1 = n1.status === 'sent' ? '' : ' ' + JSON.stringify((await A6('/reviews')).reviews.filter((r) => r.kind === 'withdrawal').map((r) => r.details && r.details.reasons));
  check(n1.status === 'sent', 'taking out what it put in goes out: ' + n1.status + why1);
  const n2 = await nw.api('/api/withdraw', { lamports: 0.02 * SOL });
  const nr = (await A6('/reviews')).reviews.find((r) => r.kind === 'withdrawal' && r.ref === n2.id);
  check(n2.status === 'review' && nr && nr.details.reasons.includes('new account ahead'), 'taking out winnings past the limit waits for review: ' + JSON.stringify([n2.status, nr && nr.details.reasons]));
  const l1 = await loser.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(l1.status === 'sent', 'a new account that is not ahead withdraws as usual: ' + l1.status);
  s6.kill();

  // ---- a bot that plans each level from its seed (the best of many human-like flights) passes the tap check and clears
  // nearly every level, so a new account's winnings wait for a person until the winner check has enough results too
  {
    const planned = (seed, L, salt) => {
      const level = E.generateLevel(seed, 0, L); let best = null, bs = -1;
      for (let j = 0; j < 60; j++) {
        const st = E.createState(level), bot = B.createBot('good', E.makeRng(salt + ':' + j)), tp = [0]; let tap = true;
        while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); }
        const sw = st.outcomes.filter((o) => o === 'S').length / Math.max(1, st.outcomes.length);
        const sc = (st.result === 'clear' ? 1000 : 0) + (sw <= 0.8 ? 500 : 0) + st.outcomes.length;
        if (sc > bs) { bs = sc; best = tp; }
      }
      return best;
    };
    const planner = async (env, pad = 0, after = null) => {
      const sv = await bootServer({ ADMIN_TOKEN: ADMIN, ...env });
      const c = apiClient(sv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.5 * SOL });
      for (let i = 0; i < pad; i++) { // results at the smallest bet first, each lost at once (round 120)
        const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.001 * SOL, clientSeed: 'padding' + i });
        await c.api('/api/run/level', { runId: st.runId, level: 1, taps: [0] });
      }
      let runs = 0;
      while (runs < 12 && (runs < 5 || (await c.api('/api/me')).balance < 1.2 * SOL)) { // five runs give the tap check its ~80 rings
        const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.05 * SOL, clientSeed: 'planned' + runs });
        let L = 1, seed = st.levelSeed;
        for (;;) {
          const r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: planned(seed, L, 'pl' + runs + ':' + L) });
          if (r.status !== 'checkpoint') break;
          const n = await c.api('/api/run/continue', { runId: st.runId }); L = n.level; seed = n.levelSeed;
        }
        runs++;
      }
      const bal = (await c.api('/api/me')).balance;
      const w = await c.api('/api/withdraw', { lamports: 1.1 * SOL }); // 0.6 SOL beyond the 0.5 it put in
      const rv = (await adminClient(sv.url, ADMIN)('/reviews')).reviews.find((r) => r.kind === 'withdrawal' && r.ref === w.id);
      const more = after ? await after(c, sv, w) : undefined;
      sv.kill();
      return { runs, bal, status: w.status, reasons: rv && rv.details.reasons, more };
    };
    const early = await planner({});
    check(early.bal >= 1.2 * SOL && early.runs < 12, 'a planning bot gets well ahead in a few runs: ' + JSON.stringify(early));
    check(early.status === 'review' && JSON.stringify(early.reasons) === '["new account ahead"]', 'its winnings wait for review while it has few results, though its taps pass: ' + JSON.stringify(early));
    const judged = await planner({ NEW_WIN_RESULTS: '1' });
    check(judged.status === 'sent', 'once the winner check can judge an account (here after 1 result), the same withdrawal goes out: ' + JSON.stringify(judged));
    // past NEW_WIN_RESULTS an account that is already well ahead stays new until NEW_WIN_SOFT_X times as many results
    // (round 539): the winner check first judges at the same count, so a pro could take its winnings out in the runs
    // before it crosses its line (round 537). Here the soft window runs to 100 results and the bot is far ahead.
    const ahead = await planner({ NEW_WIN_RESULTS: '1', NEW_WIN_SOFT_X: '100' });
    check(ahead.status === 'review' && JSON.stringify(ahead.reasons) === '["new account ahead"]', 'an account well ahead past NEW_WIN_RESULTS still waits for review while in the soft window: ' + JSON.stringify(ahead));
    const notFar = await planner({ NEW_WIN_RESULTS: '1', NEW_WIN_SOFT_X: '100', NEW_WIN_SOFT_Z: '1000' });
    check(notFar.status === 'sent', 'one in the soft window that is not that far ahead is not held: ' + JSON.stringify(notFar));
    // once a person approves its withdrawal, the soft window counts on from there (round 545): a small next withdrawal
    // goes out, and only another NEW_WIN_REVIEW_LAMPORTS of winnings past what was seen waits again
    const seen = await planner({ NEW_WIN_RESULTS: '1', NEW_WIN_SOFT_X: '100' }, 0, async (c, sv, w) => {
      const adm = adminClient(sv.url, ADMIN);
      const ok = (await adm(`/withdrawals/${w.id}/approve`, {})).ok;
      const small = await c.api('/api/withdraw', { lamports: 0.2 * SOL });
      const bal = (await c.api('/api/me')).balance;
      const big = bal >= 0.6 * SOL ? await c.api('/api/withdraw', { lamports: 0.6 * SOL }) : { status: 'too little', bal };
      return { ok, small: small.status, big: big.status };
    });
    check(seen.status === 'review' && seen.more && seen.more.ok && seen.more.small === 'sent', 'after a person approves it, a small next withdrawal is not held again: ' + JSON.stringify(seen));
    check(seen.more && (seen.more.big === 'review' || seen.more.big === 'too little'), 'another 0.5 SOL past what was seen still waits: ' + JSON.stringify(seen));
    // results count by stake: 75 lost at the smallest bet first don't let the winner check judge play at 0.05 SOL
    const padded = await planner({}, 75);
    check(padded.bal >= 1.2 * SOL && padded.status === 'review' && JSON.stringify(padded.reasons) === '["new account ahead"]', 'results padded at the smallest bet don\'t lift that review: ' + JSON.stringify(padded));
    // any account, judged or not: a bot that picks its own results can mix in lost runs and stay under the winner check
    // for a long time (round 125: +95 SOL over 1,500 runs, never limited), so winnings taken out past WIN_REVIEW_LAMPORTS
    // beyond what was put in wait for a person, counted again from where the account stood when a person last approved
    {
      const sv = await bootServer({ ADMIN_TOKEN: ADMIN, NEW_WIN_RESULTS: '1', WIN_REVIEW_LAMPORTS: String(0.3 * SOL), YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0' });
      const c = apiClient(sv.url), A = adminClient(sv.url, ADMIN); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.5 * SOL });
      for (let runs = 0; runs < 18 && (runs < 5 || (await c.api('/api/me')).balance < 1.65 * SOL); runs++) {
        const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.05 * SOL, clientSeed: 'wonrev' + runs });
        let L = 1, seed = st.levelSeed;
        for (;;) {
          const r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: planned(seed, L, 'wr' + runs + ':' + L) });
          if (r.status !== 'checkpoint') break;
          const n = await c.api('/api/run/continue', { runId: st.runId }); L = n.level; seed = n.levelSeed;
        }
      }
      await new Promise((r) => setTimeout(r, 1500)); // past the young window
      const bal = (await c.api('/api/me')).balance;
      const why = async (w) => { const rv = (await A('/reviews')).reviews.find((r) => r.kind === 'withdrawal' && r.ref === w.id); return rv && rv.details.reasons; };
      const w1 = await c.api('/api/withdraw', { lamports: 0.7 * SOL }); // 0.2 beyond the 0.5 put in
      const w2 = await c.api('/api/withdraw', { lamports: 0.2 * SOL }); // 0.4 beyond
      const r2 = await why(w2);
      const ap = await A(`/withdrawals/${w2.id}/approve`, {});
      const w3 = await c.api('/api/withdraw', { lamports: 0.2 * SOL }); // 0.6 beyond, 0.2 past what the person saw
      const w4 = await c.api('/api/withdraw', { lamports: 0.15 * SOL }); // 0.35 past what the person saw
      const r4 = await why(w4);
      // round 126: a second withdrawal waiting at the same time mustn't count as seen if the person then rejects it
      // (since launch prep round 86 only one waits at a time: a second is refused while w4 waits, so w5 comes after it)
      const w5a = await c.api('/api/withdraw', { lamports: 0.3 * SOL });
      const ap4 = await A(`/withdrawals/${w4.id}/approve`, {});
      const w5 = await c.api('/api/withdraw', { lamports: 0.33 * SOL }); // 0.33 past what the person approved
      const rj5 = await A(`/withdrawals/${w5.id}/reject`, { note: 'no' });
      const w6 = await c.api('/api/withdraw', { lamports: 0.32 * SOL }); // 0.32 past what the person approved
      const r6 = await why(w6);
      sv.kill();
      const got = { bal, w1: w1.status, w2: w2.status, r2, ap: ap.ok, w3: w3.status, w4: w4.status, r4, w5a: w5a.status, w5: w5.status, ap4: ap4.ok, rj5: rj5.ok, w6: w6.status, r6 };
      check(w5a.status === 409 && w5.status === 'review' && ap4.ok && rj5.ok && w6.status === 'review' && JSON.stringify(r6) === '["far ahead of deposits"]', 'a withdrawal the person rejected doesn\'t count as winnings they approved: ' + JSON.stringify(got));
      check(bal >= 1.65 * SOL && w1.status === 'sent', 'a judged account takes out winnings within WIN_REVIEW_LAMPORTS: ' + JSON.stringify(got));
      check(w2.status === 'review' && JSON.stringify(r2) === '["far ahead of deposits"]', 'winnings past it wait for a person, even once the winner check can judge the account: ' + JSON.stringify(got));
      check(ap.ok && w3.status === 'sent', 'once a person approves, the account counts on from where it stood: ' + JSON.stringify(got));
      check(w4.status === 'review' && JSON.stringify(r4) === '["far ahead of deposits"]', 'and waits again the next WIN_REVIEW_LAMPORTS on: ' + JSON.stringify(got));
    }
    // round 129: an operator's credit taken back by a second adjustment (a mistake put right) left the credit counted as
    // paid in, since only positive lines counted, so that much of the player's winnings then went out past every review
    {
      const sv = await bootServer({ ADMIN_TOKEN: ADMIN, NEW_WIN_RESULTS: '1', WIN_REVIEW_LAMPORTS: String(0.3 * SOL), YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0' });
      const c = apiClient(sv.url), A = adminClient(sv.url, ADMIN); const { address } = await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.5 * SOL });
      for (let runs = 0; runs < 18 && (runs < 5 || (await c.api('/api/me')).balance < 1.2 * SOL); runs++) {
        const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.05 * SOL, clientSeed: 'takeback' + runs });
        let L = 1, seed = st.levelSeed;
        for (;;) {
          const r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: planned(seed, L, 'tb' + runs + ':' + L) });
          if (r.status !== 'checkpoint') break;
          const n = await c.api('/api/run/continue', { runId: st.runId }); L = n.level; seed = n.levelSeed;
        }
      }
      await new Promise((r) => setTimeout(r, 1500)); // past the young window
      const bal = (await c.api('/api/me')).balance;
      const a1 = await A(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'credited the wrong player' });
      const a2 = await A(`/users/${address}/adjust`, { lamports: -2 * SOL, note: 'taking back the wrong credit' });
      const w1 = await c.api('/api/withdraw', { lamports: 0.7 * SOL }); // 0.2 beyond the 0.5 put in
      const w2 = await c.api('/api/withdraw', { lamports: 0.3 * SOL }); // 0.5 beyond
      const rv = (await A('/reviews')).reviews.find((r) => r.kind === 'withdrawal' && r.ref === w2.id);
      sv.kill();
      const got = { bal, a1: a1.ok, a2: a2.ok, w1: w1.status, w2: w2.status, r2: rv && rv.details.reasons };
      check(bal >= 1.2 * SOL && a1.ok && a2.ok && w1.status === 'sent' && w2.status === 'review' && JSON.stringify(got.r2) === '["far ahead of deposits"]', 'a credit an operator took back doesn\'t count as money the player put in: ' + JSON.stringify(got));
    }
  }

  // ---- duels: both players see the whole course at the start (and the rival sees the mark's score), so a bot can try
  // many human-like flights and send one that wins (round 121: 94% of duels against a mixed field, against 79% for a
  // pro-level flier, with taps that pass the tap check). Duel results aren't play against the house, so the winner
  // check never judges them: winnings from duels alone wait for a person past NEW_WIN_REVIEW_LAMPORTS, even once the
  // account is no longer new
  {
    // one rival losing every duel to one bot is the duel-pair hold's case (test/duel-pair.mjs): here they come from two
    // networks and the pair's line is out of reach, so this is the review check alone
    const sv = await bootServer({ ADMIN_TOKEN: ADMIN, YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0', TRUST_PROXY: '1', DUEL_PAIR_NET_LAMPORTS: String(1000 * SOL) });
    const A9 = adminClient(sv.url, ADMIN);
    const fly = (def, skill, salt) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), tp = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); } return tp; };
    const marks = apiClient(sv.url), bot = apiClient(sv.url);
    for (const [cl, ip] of [[marks, '203.0.113.7'], [bot, '198.51.100.9']]) { const api = cl.api; cl.api = (p, body, h = {}) => api(p, body, { 'x-forwarded-for': ip, ...h }); }
    await marks.signIn(); await bot.signIn();
    await marks.api('/api/dev/faucet', { lamports: 5 * SOL }); await bot.api('/api/dev/faucet', { lamports: 0.5 * SOL });
    const stake = 0.1 * SOL; let won = 0, n = 0;
    for (; n < 12; n++) {
      const m = await marks.api('/api/duel/start', { clientSeed: 'fieldmark' + n, stakeLamports: stake });
      await marks.api('/api/duel/finish', { runId: m.runId, taps: fly(DU.generate(m.seed), 'average', 'fm' + n) });
      const d = await bot.api('/api/duel/start', { clientSeed: 'planduel' + n, stakeLamports: stake });
      const def = DU.generate(d.seed); let best = null, bf = null;
      for (let j = 0; j < 30; j++) { const t = fly(def, 'good', 'pd' + n + ':' + j), f = DU.fly(def, t); if (!bf || DU.compare(f, bf) > 0) { bf = f; best = t; } if (DU.compare(f, d.rival) > 0) break; }
      const r = await bot.api('/api/duel/finish', { runId: d.runId, taps: best });
      if (r.payoutLamports > stake) won++;
    }
    const me = await bot.api('/api/me');
    check(won >= 10 && me.balance >= 1.2 * SOL && !me.flagged, 'a planning bot wins nearly every duel against an average field: ' + JSON.stringify({ won, of: n, balance: me.balance, flagged: me.flagged }));
    await new Promise((r) => setTimeout(r, 1500)); // past YOUNG_DAYS: no longer a new account by age or by what it bet
    const w = await bot.api('/api/withdraw', { lamports: 1.1 * SOL });
    const rv = (await A9('/reviews')).reviews.find((x) => x.kind === 'withdrawal' && x.ref === w.id);
    check(w.status === 'review' && rv && JSON.stringify(rv.details.reasons) === '["new account ahead"]', 'its duel winnings wait for a person, though it is no longer new: ' + JSON.stringify([w.status, rv && rv.details.reasons]));
    sv.kill();
  }
  // round 558: the same bot that first loses 75 runs at the smallest bet (0.075 SOL) has 75 results against the house,
  // counted by their own stakes, so it was no longer new, and its duel winnings went out with no one looking
  {
    // two networks and the duel-pair line out of reach, as in the block above: this is the review check alone
    const sv = await bootServer({ ADMIN_TOKEN: ADMIN, YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0', TRUST_PROXY: '1', DUEL_PAIR_NET_LAMPORTS: String(1000 * SOL) });
    const A9 = adminClient(sv.url, ADMIN);
    const fly = (def, skill, salt) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), tp = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); } return tp; };
    const marks = apiClient(sv.url), bot = apiClient(sv.url);
    for (const [cl, ip] of [[marks, '203.0.113.8'], [bot, '198.51.100.10']]) { const api = cl.api; cl.api = (p, body, h = {}) => api(p, body, { 'x-forwarded-for': ip, ...h }); }
    await marks.signIn(); await bot.signIn();
    await marks.api('/api/dev/faucet', { lamports: 5 * SOL }); await bot.api('/api/dev/faucet', { lamports: 0.5 * SOL });
    for (let i = 0; i < 75; i++) { const st = await bot.api('/api/run/start', { difficulty: 0, lamports: 0.001 * SOL, clientSeed: 'padlost' + i }); await bot.api('/api/run/level', { runId: st.runId, level: 1, taps: [0] }); }
    const stake = 0.1 * SOL; let won = 0;
    for (let n = 0; n < 12; n++) {
      const m = await marks.api('/api/duel/start', { clientSeed: 'padmark' + n, stakeLamports: stake });
      await marks.api('/api/duel/finish', { runId: m.runId, taps: fly(DU.generate(m.seed), 'average', 'pm' + n) });
      const d = await bot.api('/api/duel/start', { clientSeed: 'padduel' + n, stakeLamports: stake });
      const def = DU.generate(d.seed); let best = null, bf = null;
      for (let j = 0; j < 30; j++) { const t = fly(def, 'good', 'pp' + n + ':' + j), f = DU.fly(def, t); if (!bf || DU.compare(f, bf) > 0) { bf = f; best = t; } if (DU.compare(f, d.rival) > 0) break; }
      const r = await bot.api('/api/duel/finish', { runId: d.runId, taps: best });
      if (r.payoutLamports > stake) won++;
    }
    await new Promise((r) => setTimeout(r, 1500));
    const w = await bot.api('/api/withdraw', { lamports: 1.1 * SOL });
    const rv = (await A9('/reviews')).reviews.find((x) => x.kind === 'withdrawal' && x.ref === w.id);
    check(won >= 10 && w.status === 'review' && rv && JSON.stringify(rv.details.reasons) === '["player-game winnings ahead"]', 'results lost at the smallest bet don\'t lift the review of its duel winnings: ' + JSON.stringify([won, w.status, rv && rv.details.reasons]));
    const pgv = rv && rv.details.playerGames;
    check(pgv && pgv.duelsWon === won && pgv.duelsLost + pgv.duelsDrawn === 12 - won && pgv.netLamports > 0.5 * SOL, 'the person deciding sees its duel record (round 561): ' + JSON.stringify(pgv));
    // a person approves it; a small next withdrawal goes out, another 0.5 SOL of duel winnings past that would wait again
    const ap = await A9(`/withdrawals/${w.id}/approve`, {});
    const w2 = await bot.api('/api/withdraw', { lamports: 0.1 * SOL });
    check(ap.ok && w2.status === 'sent', 'after a person approves it, a small next withdrawal is not held again: ' + JSON.stringify([ap.ok, w2.status]));
    sv.kill();
  }

  // ---- new accounts share one budget for winnings taken out, so many fresh wallets can't each take a skilled
  // player's small edge before the winner flag catches each one (changing networks doesn't help: it's one budget)
  {
    // YOUNG_DAYS is about 4 s here: by the time they withdraw the accounts are older than that, and they still count as
    // new because they have bet far less than YOUNG_WAGERED_LAMPORTS (a wallet that waits out the days isn't let off)
    const s8 = await bootServer({ ADMIN_TOKEN: ADMIN, YOUNG_PROFIT_LAMPORTS: String(0.25 * SOL), YOUNG_DAYS: '0.00005', NEW_WIN_REVIEW_LAMPORTS: '0', BIG_WIN_LAMPORTS: String(1000 * SOL), BIG_WIN_X: '100000', BOT_SCORE_REVIEW: '2' });
    const A8 = adminClient(s8.url, ADMIN);
    // a fresh account that is at least 0.2 SOL ahead (at most two perfect runs each, as above, so the swish flag stays out)
    const winner = async (tag) => {
      for (let a = 0; a < 6; a++) {
        const c = apiClient(s8.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.2 * SOL });
        for (let i = 0; i < 2; i++) { await playRun(c, 0, 0.01 * SOL, 'perfect', tag + a + 'x' + i); if ((await c.api('/api/me')).balance >= 0.4 * SOL) return c; }
      }
      return null;
    };
    const w1 = await winner('ya'), w2 = await winner('yb');
    check(w1 && w2, 'two new accounts got ahead');
    await new Promise((r) => setTimeout(r, 5000));
    const reasonsOf = async (id) => { const r = (await A8('/reviews')).reviews.find((x) => x.kind === 'withdrawal' && x.ref === id); return r ? r.details.reasons : []; };
    const y1 = await w1.api('/api/withdraw', { lamports: 0.35 * SOL }); // 0.15 SOL beyond what it put in
    check(y1.status === 'sent', 'the first new winner within the budget is paid: ' + y1.status + ' ' + JSON.stringify(await reasonsOf(y1.id)));
    const y2 = await w2.api('/api/withdraw', { lamports: 0.35 * SOL }); // another 0.15: 0.3 together, over 0.25
    const r2 = await reasonsOf(y2.id);
    check(y2.status === 'review' && r2.includes('new accounts over their winnings limit'), 'a new winner past the shared budget waits for review: ' + JSON.stringify([y2.status, r2]));
    const back = apiClient(s8.url); await back.signIn(); await back.api('/api/dev/faucet', { lamports: 0.2 * SOL });
    const y3 = await back.api('/api/withdraw', { lamports: 0.15 * SOL });
    check(y3.status === 'sent', 'a new account taking back only what it put in is paid even with the budget used: ' + y3.status);
    s8.kill();
  }

  // ---- a new account can lose in duels and the pot only what it put in: otherwise a skilled player could lose the
  // winnings of many fresh wallets on purpose to a seasoned wallet of their own and so dodge the budget above
  {
    const s9 = await bootServer({ ADMIN_TOKEN: ADMIN, YOUNG_DAYS: '0.00005', YOUNG_WAGERED_LAMPORTS: String(0.05 * SOL) }); // new by what it bet, whatever its age
    const stake = 0.1 * SOL;
    const marks = async (c, tag) => {
      const out = [];
      for (let i = 0; i < 3; i++) {
        const d = await c.api('/api/duel/start', { clientSeed: tag + 'mk' + i, stakeLamports: stake });
        if (d.status !== 200) { out.push(d.error); break; }
        await c.api('/api/duel/finish', { runId: d.runId, taps: [0] });
        out.push('ok');
      }
      return out;
    };
    // a fresh account that put in 0.2 SOL and won at least as much again (two perfect runs at most, as above)
    let fresh = null;
    for (let a = 0; a < 6 && !fresh; a++) {
      const c = apiClient(s9.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.2 * SOL });
      for (let i = 0; i < 2 && !fresh; i++) { await playRun(c, 0, 0.01 * SOL, 'perfect', 'yw' + a + 'x' + i); if ((await c.api('/api/me')).balance >= 0.4 * SOL) fresh = c; }
    }
    check(fresh, 'a new account got ahead');
    const m1 = await marks(fresh, 'yf');
    check(m1[0] === 'ok' && m1[1] === 'ok' && /only from what they’ve deposited/.test(m1[2] || ''), 'a new account stakes duels only up to what it put in: ' + JSON.stringify(m1));
    const seasoned = apiClient(s9.url); await seasoned.signIn(); await seasoned.api('/api/dev/faucet', { lamports: 0.4 * SOL });
    await playRun(seasoned, 0, 0.06 * SOL, 'average', 'ys0'); // past the new-account line by what it bet
    await new Promise((r) => setTimeout(r, 5000));
    const m2 = await marks(seasoned, 'ys');
    check(m2.length === 3 && m2.every((x) => x === 'ok'), 'an account past the new-account line stakes as it likes: ' + JSON.stringify(m2));
    s9.kill();
  }

  // ---- one person with several wallets could take every paid place of a quiet pot: a paid place from the same network
  // as a better one waits for a person (withdrawals held for review), and a place from another network doesn't
  {
    // only a public address names a network: a private one means an untrusted proxy, and carrier NAT is many people
    const pub = ['127.0.0.1', '::1', '10.1.2.3', '::ffff:192.168.1.9', '100.70.1.1', 'fe80::1', '198.51.100.7', '2001:db8::1'].map(publicIp);
    check(JSON.stringify(pub) === JSON.stringify([false, false, false, false, false, false, true, true]), 'only public addresses link pot places: ' + JSON.stringify(pub));
    const s10 = await bootServer({ ADMIN_TOKEN: ADMIN, TRUST_PROXY: '1', POT_THEME: 'doors' }); await clearOfMidnight(s10.url);
    const A10 = adminClient(s10.url, ADMIN);
    const ONE = { 'x-forwarded-for': '198.51.100.7' }, OTHER = { 'x-forwarded-for': '203.0.113.9' };
    const enter = async (hdr, taps) => {
      const c = apiClient(s10.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL });
      const st = await c.api('/api/pot/start', {}, hdr);
      await c.api('/api/pot/finish', { runId: st.runId, taps }, hdr);
      return c;
    };
    const x1 = await enter(ONE, [0, 40, 80]), x2 = await enter(ONE, [0, 40]), h = await enter(OTHER, [0]);
    const p0 = await x1.api('/api/pot');
    await x1.api('/api/dev/pot/advance', { ms: p0.closesAt - Date.now() + 60_000 });
    const held = async (c) => { const me = await c.api('/api/me'); return me.hold ? ((await A10(`/users/${me.address}`)).user.hold || {}).reason : null; };
    const hs = [await held(x1), await held(x2), await held(h)];
    check(hs.filter((x) => x === 'pot places share a network').length === 1 && !hs[2], 'one of two paid pot places from one network waits for review, the other network\'s place doesn\'t: ' + JSON.stringify(hs));
    s10.kill();
  }
  // ---- the same for two /64s of one IPv6 /48 (security round 636: a free tunnel /48 is 65,536 /64s)
  {
    const s11 = await bootServer({ ADMIN_TOKEN: ADMIN, TRUST_PROXY: '1', POT_THEME: 'doors' }); await clearOfMidnight(s11.url);
    const A11 = adminClient(s11.url, ADMIN);
    const enter = async (ip, taps) => {
      const c = apiClient(s11.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL });
      const st = await c.api('/api/pot/start', {}, { 'x-forwarded-for': ip });
      await c.api('/api/pot/finish', { runId: st.runId, taps }, { 'x-forwarded-for': ip });
      return c;
    };
    const y1 = await enter('2606:4700:30:1::7', [0, 40, 80]), y2 = await enter('2606:4700:30:2::7', [0, 40]), h = await enter('2a00:1450:4001:1::7', [0]);
    const p0 = await y1.api('/api/pot');
    await y1.api('/api/dev/pot/advance', { ms: p0.closesAt - Date.now() + 60_000 });
    const held = async (c) => { const me = await c.api('/api/me'); return me.hold ? ((await A11(`/users/${me.address}`)).user.hold || {}).reason : null; };
    const hs = [await held(y1), await held(y2), await held(h)];
    check(hs.filter((x) => x === 'pot places share a network').length === 1 && !hs[2], 'two paid pot places from one IPv6 /48 (different /64s): one waits for review, another /48\'s place doesn\'t: ' + JSON.stringify(hs));
    s11.kill();
  }

  // ---- many tiny open bets from one network can't tie up the house's cover (each Hard run holds 1000x its bet)
  {
    const s7 = await bootServer({ MOCK_RESERVE_LAMPORTS: String(50 * SOL), TRUST_PROXY: '1' });
    const ATT = { 'x-forwarded-for': '198.51.100.7' }, HON = { 'x-forwarded-for': '203.0.113.9' };
    let opened = 0, last = null;
    for (let i = 0; i < 40; i++) {
      const c = apiClient(s7.url); await c.signIn();
      await c.api('/api/dev/faucet', { lamports: 0.01 * SOL });
      last = await c.api('/api/run/start', { difficulty: 1, lamports: 0.001 * SOL, clientSeed: 'hogx' + i }, ATT);
      if (last.status !== 200) break;
      opened++;
    }
    check(opened > 0 && opened < 15 && /from your network/.test(last.error || ''), `one network can't hold most of the cover with tiny Hard bets (opened ${opened}: ${last && last.error})`);
    const h = apiClient(s7.url); await h.signIn();
    await h.api('/api/dev/faucet', { lamports: 1 * SOL });
    const cf = await h.api('/api/config');
    check(cf.difficulties[1].maxBet >= 1_000_000, 'Hard betting stays open for everyone else: ' + cf.difficulties[1].maxBet);
    check((await h.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'honest1' }, HON)).status === 200, 'a player on another network bets as usual');
  }
  // ---- behind Cloudflare and the bundled Caddy, every request reaches the app from Caddy with X-Forwarded-For set to
  // the Cloudflare edge that sent it (Caddy replaces the header of a proxy it doesn't trust). Without IP_HEADER the
  // rate limits counted everyone on one edge as one player, so one player could use up the limit for all of them
  {
    const EDGE = '172.70.1.1', SEC = 'a1b2c3d4e5f60789a1b2c3d4e5f60789';
    const kp = () => bs58.encode(nacl.sign.keyPair().publicKey);
    const nonce = (url, h) => fetch(url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': EDGE, 'x-origin-secret': SEC, ...h }, body: JSON.stringify({ address: kp() }) }).then((r) => r.status);
    const s11 = await bootServer({ RATE_LIMIT: '1', TRUST_PROXY: '1', ORIGIN_SECRET: SEC, IP_HEADER: 'cf-connecting-ip' });
    const one = [];
    for (let i = 0; i < 35; i++) one.push(await nonce(s11.url, { 'cf-connecting-ip': '198.51.100.61' }));
    check(one.includes(429), 'one player behind Cloudflare is still rate limited: ' + one.slice(-4));
    check(await nonce(s11.url, { 'cf-connecting-ip': '203.0.113.62' }) === 200, 'another player on the same Cloudflare edge has a limit of their own');
    const junk = [];
    for (let i = 0; i < 35; i++) junk.push(await nonce(s11.url, { 'cf-connecting-ip': 'not-an-ip-' + i }));
    check(junk.includes(429), 'a cf-connecting-ip that is not an address is ignored (the edge address counts), not a fresh limit each time: ' + junk.slice(-4));
    const noSecret = await fetch(s11.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1' }, body: JSON.stringify({ address: kp() }) }).then((r) => r.status);
    check(noSecret === 403, 'a request that skips the CDN is still refused, whatever address it claims');
    s11.kill();
  }
  // ---- without IP_HEADER, a cf-connecting-ip a player sends is just a header: it can't buy a fresh rate limit per request
  {
    const EDGE = '172.70.1.2';
    const kp = () => bs58.encode(nacl.sign.keyPair().publicKey);
    const s12 = await bootServer({ RATE_LIMIT: '1', TRUST_PROXY: '1' });
    const got = [];
    for (let i = 0; i < 35; i++) got.push(await fetch(s12.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': EDGE, 'cf-connecting-ip': '198.51.100.' + (i + 1) }, body: JSON.stringify({ address: kp() }) }).then((r) => r.status));
    check(got.includes(429), 'with no IP_HEADER, a player who changes cf-connecting-ip on every request is still rate limited: ' + got.slice(-4));
    s12.kill();
  }
  // ---- the operator's command-line tool sends the admin token with every request, so it refuses a plain-http server
  // that isn't this machine (the token would cross the network unencrypted before any redirect to https)
  {
    const { spawnSync } = await import('node:child_process');
    const tool = new URL('../scripts/admin.mjs', import.meta.url).pathname;
    const run = (url) => spawnSync(process.execPath, [tool, 'overview'], { env: { ...process.env, ADMIN_TOKEN: 'fedcba9876543210'.repeat(3), ADMIN_URL: url }, encoding: 'utf8', timeout: 20_000 });
    const plain = run('http://play.example.com');
    check(plain.status === 2 && /must be https/.test(plain.stderr), 'the admin tool refuses a plain-http server address: ' + plain.status);
    // a host that only starts like this machine is not this machine (tests round 22)
    for (const u of ['http://localhost.example.com', 'http://127.0.0.1.example.com', 'http://127.0.0.1@play.example.com', 'ftp://play.example.com', 'play.example.com']) {
      const r = run(u);
      check(r.status === 2 && /must be https/.test(r.stderr), 'the admin tool refuses ' + u + ': ' + r.status);
    }
    // and the time limit can't be switched off or set so short it drops players (launch prep round 104)
    for (const v of ['0', '200']) check(loadConfig({ REQUEST_TIMEOUT_MS: v }).errors.some((e) => /REQUEST_TIMEOUT_MS must be between/.test(e)), 'REQUEST_TIMEOUT_MS=' + v + ' is refused');
    check(!loadConfig({}).errors.some((e) => /REQUEST_TIMEOUT_MS/.test(e)), 'the default request time limit is accepted');
    // round 235: alerts players can cause (35 wallets, one planned pot flight each, 35 hold alerts) used to go one by one;
    // at a Discord webhook's 30 a minute the owner's alert that an admin released a hold was refused and nobody knew.
    // Now player alerts go 10 per window and then as one count, and the owner's alerts are retried when refused
    {
      const got = []; let refusedOnce = false;
      const hook = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
        const t = JSON.parse(b).text, first = /released for/.test(t) && !refusedOnce;
        if (first) refusedOnce = true;
        got.push({ t, ok: !first });
        s.writeHead(first ? 429 : 204, { 'content-type': 'application/json' }); s.end(first ? '{"retry_after":0.3}' : '');
      }); });
      await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
      const L = createLog({ logLevel: 'error', network: 'devnet', alertWebhook: 'http://127.0.0.1:' + hook.address().port + '/x', alertWindowMs: 1500 });
      for (let i = 0; i < 35; i++) L.alert('hold-W' + i + 'superhuman flight', 'Withdrawals by W' + i + ' are held for review: superhuman flight');
      L.alert('admin-1', 'Hold (superhuman flight) released for W0 by admin@203.0.113.9', { everyMs: 0 });
      await new Promise((r) => setTimeout(r, 2500));
      hook.close();
      const holds = got.filter((g) => /are held/.test(g.t)).length, rel = got.filter((g) => /released for/.test(g.t));
      check(rel.length >= 2 && rel[rel.length - 1].ok, 'the owner\'s alert of an admin release lands after the webhook refused it once: ' + JSON.stringify(rel.map((g) => g.ok)));
      check(holds === 10 && got.some((g) => /^SOL DUNK \(devnet\): 25 more holds/.test(g.t)), '35 player-caused holds send 10 alerts and one count of the other 25: ' + holds + ' sent, ' + JSON.stringify(got.filter((g) => /more holds/.test(g.t)).map((g) => g.t.slice(0, 40))));
    }
    // round 333: one budget for every player-caused alert let a limited account's cheap withdrawals in review (its own
    // 0.01 SOL, one a minute) use it all, so a cheater's hold or limit after them came only as part of the count
    {
      const got = [];
      const hook = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { got.push(JSON.parse(b).text); s.writeHead(204); s.end(); }); });
      await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
      const L = createLog({ logLevel: 'error', network: 'devnet', alertWebhook: 'http://127.0.0.1:' + hook.address().port + '/x', alertWindowMs: 1500 });
      for (let i = 0; i < 12; i++) L.alert('review-w' + i, 'Withdrawal of 0.01 SOL by SPAM is waiting for review (limited account: manual).');
      L.alert('hold-CHEATbig win', 'Withdrawals by CHEAT are held for review: big win');
      L.alert('flag-CHEAT2', 'Account CHEAT2 was limited: superhuman swish rate.');
      await new Promise((r) => setTimeout(r, 2500));
      hook.close();
      check(got.some((t) => /CHEAT are held/.test(t)) && got.some((t) => /CHEAT2 was limited/.test(t)), 'a hold and a limit after 12 withdrawal review alerts are still sent one by one');
      check(got.some((t) => /: 2 more withdrawal reviews or deposits to check/.test(t)), 'the withdrawal reviews past the budget come as one count: ' + JSON.stringify(got.filter((t) => / more /.test(t))));
    }
    // round 234: a redirect from ADMIN_URL used to be followed: fetch dropped the token on a move to another host but
    // sent ORIGIN_SECRET there, and a 307 sent the action again. Now the tool stops at the redirect
    {
      const http = (await import('node:http')).default;
      const seen = [];
      const far = http.createServer((q, s) => { seen.push(q.headers); s.setHeader('content-type', 'application/json'); s.end('{}'); });
      const near = http.createServer((q, s) => { s.writeHead(307, { location: 'http://127.0.0.1:' + far.address().port + q.url }); s.end(); });
      await new Promise((ok) => far.listen(0, '127.0.0.1', ok)); await new Promise((ok) => near.listen(0, '127.0.0.1', ok));
      const { execFile } = await import('node:child_process');
      const r = await new Promise((ok) => execFile(process.execPath, [tool, 'release', 'So11111111111111111111111111111111111111112'], { env: { ...process.env, ADMIN_TOKEN: 'fedcba9876543210'.repeat(3), ORIGIN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_URL: 'http://127.0.0.1:' + near.address().port }, timeout: 20_000 }, (e, out, err) => ok({ code: e ? e.code : 0, err })));
      check(seen.length === 0, 'the admin tool follows no redirect: ' + seen.length + ' request(s) reached the other host' + (seen[0] && seen[0]['x-origin-secret'] ? ', ORIGIN_SECRET included' : ''));
      check(r.code === 1 && /tried to send this request on/.test(r.err), 'the admin tool says the server redirected: ' + r.code + ' ' + r.err.slice(0, 120));
      far.close(); near.close();
    }
    // round 230: a sender dripping a request one byte at a time used to hold its connection for Node's default
    // 5 minutes; now it is dropped at REQUEST_TIMEOUT_MS (30 s; 3 s here), headers at half that
    {
      const sT = await bootServer({ REQUEST_TIMEOUT_MS: '3000' });
      const port = +new URL(sT.url).port, net = await import('node:net');
      const drip = (first, more) => new Promise((res) => {
        const c = net.connect(port, '127.0.0.1'); const t0 = Date.now(); let got = '';
        c.on('connect', () => c.write(first)); c.on('data', (d) => { got += d; }); c.on('error', () => {});
        const iv = setInterval(() => { if (!c.destroyed) c.write(more); }, 300);
        const stop = setTimeout(() => { clearInterval(iv); c.destroy(); res({ ms: null, got }); }, 15000);
        c.on('close', () => { clearInterval(iv); clearTimeout(stop); res({ ms: Date.now() - t0, got }); });
      });
      const [body, head] = await Promise.all([
        drip('POST /api/auth/nonce HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n{', ' '),
        drip('GET /api/config HTTP/1.1\r\nHost: x\r\n', 'X-a: b\r\n')]);
      check(body.ms != null && body.ms < 9000, 'a request body dripped a byte at a time is dropped at the time limit: ' + body.ms + ' ms');
      check(head.ms != null && head.ms < 6000, 'headers dripped a line at a time are dropped sooner: ' + head.ms + ' ms');
      const ok = await fetch(sT.url + '/api/config'); check(ok.status === 200, 'an ordinary request still works');
      sT.kill();
    }
    // round 231: a body nested thousands of levels deep (a 64 KB body can nest 30,000) made 17 endpoints run out of
    // stack and answer with a logged server error; now anything deeper than a real request is a plain 400
    {
      const AD = 'fedcba9876543210'.repeat(3);
      const sD = await bootServer({ ADMIN_TOKEN: AD });
      const cD = apiClient(sD.url); await cD.signIn(); await cD.api('/api/dev/faucet', { lamports: 1e9 });
      const deepArr = '['.repeat(30000) + ']'.repeat(30000), deepObj = '{"a":'.repeat(10000) + '1' + '}'.repeat(10000);
      const post = (p, body, tok) => fetch(sD.url + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body }).then(async (r) => [r.status, await r.text()]);
      const codes = [];
      for (const [p, f, tok] of [['/api/run/start', 'clientSeed', cD.token], ['/api/run/level', 'runId', cD.token], ['/api/withdraw', 'lamports', cD.token], ['/api/deposit/confirm', 'signature', cD.token], ['/api/admin/unmatched/resolve', 'signature', AD], ['/api/admin/reviews/1/resolve', 'note', AD]])
        for (const deep of [deepArr, deepObj]) codes.push((await post(p, JSON.stringify({ difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234', [f]: '@' }).replace('"@"', deep), tok))[0]);
      check(codes.every((c) => c === 400), 'deeply nested bodies are a plain 400 on every endpoint tried: ' + codes.join(','));
      check(!/"level":"error"/.test(sD.output()), 'and none is logged as a server error');
      const [s6, t6] = await post('/api/run/start', JSON.stringify({ difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234', extra: [[[[1]]]] }), cD.token);
      check(s6 === 200 && !/nested too deeply/.test(t6), 'a body as deep as a real one (5 levels) still goes through: ' + s6);
      check(tooDeep(JSON.parse(deepArr)) === true && tooDeep({ taps: [1, 2, 3] }) === false, 'the depth check itself never runs out of stack');
      sD.kill();
    }
    // round 359: an object with its own toString or valueOf ({"runId": {"toString": "x"}}) made String() and Number()
    // throw, so 12 endpoints answered with a server error and logged it as one
    {
      const AD = 'fedcba9876543210'.repeat(3);
      const sO = await bootServer({ ADMIN_TOKEN: AD }); await clearOfMidnight(sO.url); // security round 417: its pot flights failed CI at 23:57 UTC
      const cO = apiClient(sO.url); await cO.signIn(); await cO.api('/api/dev/faucet', { lamports: 1e9 });
      const post = (p, body, tok) => fetch(sO.url + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: JSON.stringify(body) }).then(async (r) => [r.status, await r.text()]);
      const codes = [];
      for (const [p, f] of [['/api/run/start', 'difficulty'], ['/api/run/start', 'lamports'], ['/api/run/level', 'runId'], ['/api/run/cashout', 'runId'], ['/api/run/continue', 'runId'], ['/api/pot/finish', 'runId'], ['/api/duel/finish', 'runId'], ['/api/special/finish', 'runId'], ['/api/trophies/claim', 'id'], ['/api/withdraw', 'lamports'], ['/api/deposit/prepare', 'lamports'], ['/api/deposit/confirm', 'signature']])
        for (const odd of [{ toString: 'x' }, { valueOf: 1 }, [{ toString: 'x' }]]) codes.push((await post(p, { difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234', [f]: odd }, cO.token))[0]);
      check(codes.every((c) => c === 400), 'a body object with its own toString or valueOf is a plain 400 on every endpoint tried: ' + codes.join(','));
      check(!/"level":"error"/.test(sO.output()), 'and none is logged as a server error');
      const [s7] = await post('/api/run/start', { difficulty: 0, lamports: 1e7, clientSeed: 'abcd1234', extra: { name: 'toString' } }, cO.token);
      check(s7 === 200, 'a body that only says toString as a value still goes through: ' + s7);
      sO.kill();
    }
    // round 233: a request for a 15 KB made-up address wrote all 15 KB to the log, with no rate limit outside /api, so
    // about 7,000 such requests pushed every kept log (5 x 20 MB in the deploy kit) out of rotation
    {
      const sL = await bootServer({ LOG_LEVEL: 'info', ADMIN_TOKEN: 'fedcba9876543210'.repeat(3) }, { quiet: false });
      const long = 'a'.repeat(15000), b0 = sL.output().length;
      for (const p of ['/' + long, '/api/' + long, '/api/admin/' + long, '/api/run/' + long]) for (let i = 0; i < 10; i++) await (await fetch(sL.url + p)).arrayBuffer();
      await new Promise((ok) => setTimeout(ok, 300));
      const added = sL.output().slice(b0), longest = Math.max(0, ...added.split('\n').map((l) => l.length));
      check(added.length < 40 * 600 && longest < 1000, 'requests for 15 KB addresses add little to the log: ' + added.length + ' bytes for 40, longest line ' + longest);
      check(/"p":"\/api\/a{190,200}…\(15005\)"/.test(added), 'the log still shows the start of a long address and its length');
      sL.kill();
    }
    // round 234: a redirect from ADMIN_URL used to be followed: fetch dropped the token on a move to another host but
    // sent ORIGIN_SECRET there, and a 307 sent the action again. Now the tool stops at the redirect
    {
      const http = (await import('node:http')).default;
      const seen = [];
      const far = http.createServer((q, s) => { seen.push(q.headers); s.setHeader('content-type', 'application/json'); s.end('{}'); });
      const near = http.createServer((q, s) => { s.writeHead(307, { location: 'http://127.0.0.1:' + far.address().port + q.url }); s.end(); });
      await new Promise((ok) => far.listen(0, '127.0.0.1', ok)); await new Promise((ok) => near.listen(0, '127.0.0.1', ok));
      const { execFile } = await import('node:child_process');
      const r = await new Promise((ok) => execFile(process.execPath, [tool, 'release', 'So11111111111111111111111111111111111111112'], { env: { ...process.env, ADMIN_TOKEN: 'fedcba9876543210'.repeat(3), ORIGIN_SECRET: '0123456789abcdef'.repeat(3), ADMIN_URL: 'http://127.0.0.1:' + near.address().port }, timeout: 20_000 }, (e, out, err) => ok({ code: e ? e.code : 0, err })));
      check(seen.length === 0, 'the admin tool follows no redirect: ' + seen.length + ' request(s) reached the other host' + (seen[0] && seen[0]['x-origin-secret'] ? ', ORIGIN_SECRET included' : ''));
      check(r.code === 1 && /tried to send this request on/.test(r.err), 'the admin tool says the server redirected: ' + r.code + ' ' + r.err.slice(0, 120));
      far.close(); near.close();
    }
    // round 235: alerts players can cause (35 wallets, one planned pot flight each, 35 hold alerts) used to go one by one;
    // at a Discord webhook's 30 a minute the owner's alert that an admin released a hold was refused, and its one retry
    // too. Now player alerts go 10 per window and then as one count
    {
      const got = []; let taken = 0;
      const hook = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => {
        const t = JSON.parse(b).content, ok = taken < 30; if (ok) taken++;
        got.push({ t, ok });
        s.writeHead(ok ? 204 : 429, { 'content-type': 'application/json' }); s.end(ok ? '' : '{"retry_after":60}');
      }); });
      await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
      const L = createLog({ logLevel: 'error', network: 'devnet', alertWebhook: 'http://127.0.0.1:' + hook.address().port + '/x', alertRetryMs: 200, alertWindowMs: 1500 });
      for (let i = 0; i < 35; i++) L.alert('hold-W' + i + 'superhuman flight', 'Withdrawals by W' + i + ' are held for review: superhuman flight');
      await new Promise((r) => setTimeout(r, 300));
      L.alert('admin-1', 'Hold (superhuman flight) released for W0 by admin@203.0.113.9', { everyMs: 0 });
      await new Promise((r) => setTimeout(r, 2500));
      hook.close();
      const holds = got.filter((g) => /are held/.test(g.t)).length, rel = got.filter((g) => /released for/.test(g.t));
      check(rel.some((g) => g.ok), 'the owner\'s alert of an admin release lands after 35 player-caused holds: ' + JSON.stringify(rel.map((g) => g.ok)));
      check(holds === 10 && got.some((g) => /: 25 more holds/.test(g.t)), '35 player-caused holds send 10 alerts and one count of the other 25: ' + holds + ' sent');
    }
    // round 278: an account handing in another's best pot flight raised its own pot-copy alert outside that budget, so 20
    // free wallets at one pot entry each sent 20 alerts one by one (as round 235's holds did)
    {
      const got = [];
      const hook = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { got.push(JSON.parse(b).content); s.writeHead(204); s.end(); }); });
      await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
      const L = createLog({ logLevel: 'error', network: 'devnet', alertWebhook: 'http://127.0.0.1:' + hook.address().port + '/x', alertRetryMs: 200, alertWindowMs: 1500 });
      for (let i = 0; i < 20; i++) L.alert('pot-copy-W' + i, 'Account W' + i + ' handed in a pot flight that repeats the best flight of account A');
      // round 279: so do strangers' minimum deposits to a retired hot wallet (each its own alert, keyed by signature)
      for (let i = 0; i < 5; i++) L.alert('retired-house-S' + i, '0.0100 SOL arrived from W' + i + ' at H, a hot wallet the server no longer uses');
      await new Promise((r) => setTimeout(r, 2500));
      hook.close();
      const copies = got.filter((t) => /repeats the best flight/.test(t)).length;
      check(copies === 10 && got.some((t) => /: 15 more withdrawal reviews or deposits to check, unknown transfers/.test(t)) && !got.some((t) => /no longer uses/.test(t)), '20 pot-copy alerts and 5 retired-wallet arrivals share the budget for player alerts other than holds and limits (round 333) (10 sent, then one count of 15): ' + copies + ' sent');
    }
    const sA = await bootServer({ ADMIN_TOKEN: 'fedcba9876543210'.repeat(3) });
    const local = run(sA.url);
    check(local.status === 0 && /network/.test(local.stdout), 'the admin tool still works over plain http on this machine: ' + local.status + ' ' + local.stderr.slice(0, 200));
    sA.kill();
  }
  // ---- one IPv6 network is one network: a home or cloud line gets a whole /64 (billions of addresses), so counting
  // each address alone would let one person dodge the per-network limits and the cover share by changing address
  {
    const s9 = await bootServer({ RATE_LIMIT: '1', TRUST_PROXY: '1' });
    const kp = () => bs58.encode(nacl.sign.keyPair().publicKey);
    const nonce = (ip) => fetch(s9.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ address: kp() }) }).then((r) => r.status);
    const six = [];
    for (let i = 0; i < 35; i++) six.push(await nonce('2001:db8:5:7:' + (i + 1).toString(16) + '::' + (i * 7 + 1).toString(16)));
    check(six.slice(0, 28).every((x) => x === 200) && six.includes(429), 'sign-in is rate limited per IPv6 /64, not per address: ' + six.slice(-6));
    check(await nonce('2001:db8:5:8::1') === 200, 'another /64 is another network');
    const mapped = [];
    for (let i = 0; i < 35; i++) mapped.push(await nonce(i % 2 ? '::ffff:198.51.100.40' : '198.51.100.40'));
    check(mapped.includes(429), 'an IPv4 address and the same address written as IPv6 count as one: ' + mapped.slice(-4));
    // expired sign-in messages are cleared: anyone can ask for a message for any address, so they mustn't pile up
    const pg = (await import('pg')).default, db = new pg.Client({ connectionString: s9.dbUrl }); await db.connect();
    for (let i = 0; i < 5; i++) await db.query('insert into nonces (address, message, exp) values ($1, $2, $3)', [kp(), 'old', Date.now() - 60 * 60_000]);
    // ...at most every 10 s, so a flood of asks doesn't spend its time clearing (security round 243)
    await new Promise((r) => setTimeout(r, 10_500));
    check(await nonce('203.0.113.77') === 200, 'a sign-in message is handed out');
    const old = (await db.query(`select count(*)::int as n from nonces where message = 'old'`)).rows[0].n;
    check(old === 0, 'expired sign-in messages are cleared as new ones are handed out: ' + old + ' left');
    await db.end();
    s9.kill();
    const s10 = await bootServer({ MOCK_RESERVE_LAMPORTS: String(50 * SOL), TRUST_PROXY: '1' });
    let opened = 0, last = null;
    for (let i = 0; i < 40; i++) {
      const c = apiClient(s10.url); await c.signIn();
      await c.api('/api/dev/faucet', { lamports: 0.01 * SOL });
      last = await c.api('/api/run/start', { difficulty: 1, lamports: 0.001 * SOL, clientSeed: 'hog6x' + i }, { 'x-forwarded-for': '2001:db8:9:1:' + (i + 1).toString(16) + '::1' });
      if (last.status !== 200) break;
      opened++;
    }
    check(opened > 0 && opened < 15 && /from your network/.test(last.error || ''), `one IPv6 /64 can't hold most of the cover by changing address (opened ${opened}: ${last && last.error})`);
    s10.kill();
  }
  // ---- the swish-rate flag judges only the rings since an operator last cleared the account
  {
    const s8 = await bootServer({ ADMIN_TOKEN: ADMIN, SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000' }); await clearOfMidnight(s8.url); // security round 417: its pot flights failed CI at 23:57 UTC
    const c = apiClient(s8.url), me = await c.signIn(), A = adminClient(s8.url, ADMIN);
    await c.api('/api/dev/faucet', { lamports: 5 * SOL });
    const flagOf = async () => (await A(`/users/${me.address}`)).user || {};
    let i = 0, f = {};
    while (i < 60 && !(f = await flagOf()).flagged) await playRun(c, 0, 0.001 * SOL, 'perfect', 'sw' + i++);
    check(f.flagged && f.flagged.reason === 'superhuman swish rate', `perfect swishes limit the account (${JSON.stringify(f.flagged)} after ${i} runs)`);
    await A(`/users/${me.address}/unflag`, {});
    await playRun(c, 0, 0.001 * SOL, 'perfect', 'swa');
    check(!(await flagOf()).flagged, 'a cleared account is not limited again on its next result by the same history');
    let j = 0;
    while (j < 60 && !(f = await flagOf()).flagged) await playRun(c, 0, 0.001 * SOL, 'perfect', 'swb' + j++);
    check(f.flagged && f.flagged.reason === 'superhuman swish rate', `one who keeps swishing every ring is limited again (${JSON.stringify(f.flagged)} after ${j} more runs)`);
    // and a limited account can't put money into a duel or the pot, where it would face other players rather than the house
    const ld = await c.api('/api/duel/start', { clientSeed: 'limitedduel1' });
    check(ld.status === 400 && /Duels aren.t available on this account/.test(ld.error || ''), 'a limited account cannot start a duel: ' + JSON.stringify([ld.status, ld.error]));
    const lp = await c.api('/api/pot/start', {});
    check(lp.status === 400 && /The pot isn.t available on this account/.test(lp.error || ''), 'a limited account cannot enter the pot: ' + JSON.stringify([lp.status, lp.error]));
    // what the limit does: bets stop at 10 times the minimum (0.01 SOL), though the house would take 0.05 on Hard
    const lim = await c.api('/api/run/start', { difficulty: 1, lamports: 0.02 * SOL, clientSeed: 'limited1' });
    check(lim.status === 400 && /Maximum bet on Hard is 0\.01 SOL/.test(lim.error || ''), 'a limited account can bet at most 10 times the minimum: ' + JSON.stringify([lim.status, lim.error]));
    const ok = await c.api('/api/run/start', { difficulty: 1, lamports: 0.01 * SOL, clientSeed: 'limited2' });
    check(ok.status === 200, 'a limited account can still bet that much: ' + JSON.stringify([ok.status, ok.error]));
  }

  // ---- money checks before a duel or pot entry: no stake beyond the balance, and no pot entry in its last minutes,
  // when a flight might not land before the pot closes and pays out
  {
    const sB = await bootServer({}); await clearOfMidnight(sB.url);
    const poor = apiClient(sB.url); await poor.signIn(); await poor.api('/api/dev/faucet', { lamports: 0.005 * SOL });
    const pd = await poor.api('/api/duel/start', { clientSeed: 'poorduel1' });
    check(pd.status === 400 && /Not enough balance for that stake/.test(pd.error || ''), 'a duel stake beyond the balance is refused: ' + JSON.stringify([pd.status, pd.error]));
    const pot0 = await poor.api('/api/pot');
    check(pot0.feeLamports > 0.005 * SOL, 'the pot entry costs more than the small balance: ' + pot0.feeLamports);
    {
      const pp = await poor.api('/api/pot/start', {});
      check(pp.status === 400 && /Not enough balance for the entry/.test(pp.error || ''), 'a pot entry beyond the balance is refused: ' + JSON.stringify([pp.status, pp.error]));
    }
    check((await poor.api('/api/me')).balance === 0.005 * SOL, 'the refused duel and pot entry take nothing');
    const rich = apiClient(sB.url); await rich.signIn(); await rich.api('/api/dev/faucet', { lamports: 1 * SOL });
    const left = (await rich.api('/api/pot')).closesAt - Date.now();
    await rich.api('/api/dev/pot/advance', { ms: Math.max(1, left - 2 * 60000) }); // two minutes before the close
    const bal = (await rich.api('/api/me')).balance;
    const late = await rich.api('/api/pot/start', {});
    check(late.status === 400 && /about to close/.test(late.error || ''), 'a pot entry in its last minutes is refused: ' + JSON.stringify([late.status, late.error, left]));
    check((await rich.api('/api/me')).balance === bal, 'the refused late entry takes nothing');
    sB.kill();
  }

  // ---- the same request sent many times at once pays once: one checkpoint (3) cashed out, a trophy claimed, rakeback
  // claimed, each by a burst of parallel requests (the player's row lock makes them take turns)
  {
    const sR = await bootServer({});
    const c = apiClient(sR.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2 * SOL });
    const bal = async () => (await c.api('/api/me')).balance;
    const gains = [];
    for (let k = 0; k < 3; k++) {
      const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.2 * SOL, clientSeed: 'racecash' + k });
      // to checkpoint 3: a cash-out that pays back only the bet (checkpoint 1, or Easy's checkpoint 2 with no misses)
      // counts toward no trophy SOL, which the claims below need
      const r1 = await c.api('/api/run/level', { runId: st.runId, level: 1, taps: taps(st.levelSeed, 0, 1, 'perfect', 'rc' + k) });
      if (r1.status !== 'checkpoint') { gains.push('no checkpoint: ' + r1.status); continue; }
      let r = r1;
      for (let L = 2; L <= 3 && r.status === 'checkpoint'; L++) {
        const nx = await c.api('/api/run/continue', { runId: st.runId });
        r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: taps(nx.levelSeed, 0, L, 'perfect', 'rc' + L + k) });
      }
      if (r.status !== 'checkpoint') { gains.push('no checkpoint 3: ' + r.status); continue; }
      const b0 = await bal();
      const outs = await Promise.all(Array.from({ length: 10 }, () => c.api('/api/run/cashout', { runId: st.runId })));
      // a repeat answers with what the first paid, marked again (a Cash out whose answer was lost), never a second payout
      const ok = outs.filter((o) => !o.error && !o.again);
      gains.push([ok.length, (await bal()) - b0]);
    }
    check(gains.length === 3 && gains.every((g) => Array.isArray(g) && g[0] === 1 && g[1] > 0 && g[1] < 0.2 * SOL * 2), 'ten cash-outs of one checkpoint at once: only one goes through ' + JSON.stringify(gains));
    const can = (await c.api('/api/trophies')).trophies.list.filter((x) => x.can);
    const tb = await bal();
    const touts = await Promise.all(can.flatMap((x) => Array.from({ length: 8 }, () => c.api('/api/trophies/claim', { id: x.id }))));
    check(can.length > 0 && touts.filter((o) => !o.error).length === can.length && (await bal()) - tb === can.reduce((a, x) => a + x.rewardLamports, 0),
      'claiming each trophy eight times at once pays each once: ' + JSON.stringify([can.length, touts.filter((o) => !o.error).length]));
    const rb = await Promise.all(Array.from({ length: 10 }, () => c.api('/api/rakeback/claim', {})));
    check(rb.filter((x) => x.claimedLamports > 0).length <= 1, 'ten rakeback claims at once pay at most once: ' + rb.map((x) => x.claimedLamports));
    sR.kill();
  }

  // ---- one player can keep only a few duel marks waiting for a rival, so one wallet can't fill the board alone
  {
    const sM = await bootServer({});
    const c = apiClient(sM.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2 * SOL });
    const out = [];
    for (let i = 0; i < 4; i++) {
      const d = await c.api('/api/duel/start', { clientSeed: 'markcap' + i });
      if (d.status !== 200) { out.push(d.error || d.status); break; }
      await c.api('/api/duel/finish', { runId: d.runId, taps: [0] });
      out.push('ok');
    }
    check(out.length === 4 && out.slice(0, 3).every((x) => x === 'ok') && /You have 3 marks waiting for a rival/.test(out[3]), 'a fourth waiting duel mark is refused: ' + JSON.stringify(out));
    const bal = (await c.api('/api/me')).balance;
    const again = await c.api('/api/duel/start', { clientSeed: 'markcap9' });
    check(again.status === 400 && (await c.api('/api/me')).balance === bal, 'the refused mark takes no stake: ' + JSON.stringify([again.status, bal]));
    sM.kill();
  }
  // ---- MAX_PAYOUT_LAMPORTS caps any one bet's top win, however big the bankroll
  {
    const sPay = await bootServer({ MAX_PAYOUT_LAMPORTS: String(5 * SOL) });
    const c = apiClient(sPay.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL });
    const cf = await c.api('/api/config');
    check(cf.difficulties[1].maxBet === 0.005 * SOL, `Hard's top bet is the payout cap over its top win (0.005 SOL): ${cf.difficulties[1].maxBet}`);
    const big = await c.api('/api/run/start', { difficulty: 1, lamports: 0.006 * SOL, clientSeed: 'paycap1' });
    check(big.status === 400 && /Maximum bet on Hard is 0\.005 SOL/.test(big.error || ''), 'a bet whose top win is past the payout cap is refused: ' + JSON.stringify([big.status, big.error]));
    sPay.kill();
  }
  // ---- a big pot win waits for a person, as a big run or duel win does: the day's course is public, so a bot can plan
  {
    const POTS = require('../../src/pots.cjs');
    const s9 = await bootServer({ POT_THEME: 'doors', POT_ENTRY_LAMPORTS: '50000000', BIG_WIN_LAMPORTS: '60000000' }); await clearOfMidnight(s9.url);
    const cs = [apiClient(s9.url), apiClient(s9.url), apiClient(s9.url)];
    for (const c of cs) { await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL }); }
    const seed = (await cs[0].api('/api/pot')).seed;
    const fly = (skill, salt) => {
      const st = E.createState(POTS.course(seed, 'doors')), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
      let tap = true;
      while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
      return out;
    };
    for (let i = 0; i < 3; i++) { const a = await cs[i].api('/api/pot/start', {}); await cs[i].api('/api/pot/finish', { runId: a.runId, taps: i === 0 ? fly('perfect', 'pw') : [0, ...Array.from({ length: i }, (x, k) => 40 + k)] }); }
    await cs[0].api('/api/dev/pot/advance', {});
    const me = await Promise.all(cs.map((c) => c.api('/api/me')));
    const last = (await cs[0].api('/api/pot')).last;
    const firstWon = last && last.results[0] && last.results[0].wonLamports;
    check(firstWon >= 60000000 && me[0].hold === true, `the pot's winner (${firstWon} lamports) is held for review, as a big win is ${JSON.stringify(me.map((m) => m.hold))}`);
    check(me[1].hold === false && me[2].hold === false, 'smaller pot wins pay out as usual');
  }
  // ---- a flight handed in right at the end of the day still counts: the pot closes a short grace after midnight, so
  // a hand-in that was on time reaches the standings before they're read
  {
    const s10 = await bootServer({ POT_THEME: 'doors' }); await clearOfMidnight(s10.url);
    const A = apiClient(s10.url);
    await A.signIn(); await A.api('/api/dev/faucet', { lamports: 1 * SOL });
    const p0 = await A.api('/api/pot'), a = await A.api('/api/pot/start', {});
    await A.api('/api/dev/pot/advance', { ms: p0.closesAt - Date.now() + 5000 }); // 5 s past the end of the day
    await A.api('/api/pot'); // anyone looking at the pot runs the settlement
    const f = await A.api('/api/pot/finish', { runId: a.runId, taps: [0, 40, 80] });
    check(f.late === false && f.improved === true, `an attempt handed in 5 s after midnight still counts ${JSON.stringify({ late: f.late, improved: f.improved, error: f.error })}`);
    await A.api('/api/dev/pot/advance', { ms: 60_000 });
    const last = (await A.api('/api/pot')).last;
    check(last && last.key === p0.key && last.me && last.me.place === 1, `the pot then closes with that attempt in it ${JSON.stringify(last && { key: last.key, me: last.me })}`);
  }
  // ---- the abandoned-run sweep waits for a flight's own on-time deadline: a pot course runs up to 140 s, so on the
  // widest timing settings a valid hand-in can come later than PLAYING_TIMEOUT_MS
  {
    const s11 = await bootServer({ POT_THEME: 'doors', PLAYING_TIMEOUT_MS: '1000', LATE_RATIO: '0.5', MAX_LATE_MS: '30000' }); await clearOfMidnight(s11.url);
    const A = apiClient(s11.url);
    await A.signIn(); await A.api('/api/dev/faucet', { lamports: 1 * SOL });
    const a = await A.api('/api/pot/start', {});
    await new Promise((r) => setTimeout(r, 1500));
    await A.api('/api/dev/runs/sweep', {});
    const f = await A.api('/api/pot/finish', { runId: a.runId, taps: [0, 40, 80] });
    check(f.status === 200 && f.improved === true, `a pot attempt past PLAYING_TIMEOUT_MS but still on time isn't swept away ${JSON.stringify({ status: f.status, error: f.error, improved: f.improved })}`);
  }
  // ---- the daily circuit breaker counts players' own deposits going back out, so four wallets can trip it with their own
  // money (round 127). It stays strict as the backstop for credits that shouldn't exist, but the review says how far
  // ahead the player is and how much of the day's total was winnings, so the operator can tell at a glance
  {
    const sv = await bootServer({ ADMIN_TOKEN: ADMIN, WITHDRAW_DAY_USER_LAMPORTS: String(5 * SOL), WITHDRAW_DAY_TOTAL_LAMPORTS: String(20 * SOL) });
    const A = adminClient(sv.url, ADMIN), out = [];
    for (let i = 0; i < 4; i++) {
      const c = apiClient(sv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 5 * SOL });
      out.push((await c.api('/api/withdraw', { lamports: 5 * SOL })).status);
    }
    const h = apiClient(sv.url); await h.signIn(); await h.api('/api/dev/faucet', { lamports: 1 * SOL });
    const w = await h.api('/api/withdraw', { lamports: 0.5 * SOL });
    const rv = (await A('/reviews')).reviews.find((r) => r.ref === w.id);
    sv.kill();
    const d = rv && rv.details;
    check(out.every((x) => x === 'sent') && w.status === 'review' && JSON.stringify(d.reasons) === '["daily circuit breaker"]', 'own money going back out trips the breaker for everyone: ' + JSON.stringify([out, w.status, d]));
    check(d.aheadLamports === -0.5 * SOL && d.todayWinningsLamports === 0, 'the review shows the player is taking back their own money and none of the day\'s total was winnings: ' + JSON.stringify(d));
  }

  // ---- R130: the pot's course is the same all day and shown to everyone. A bot plans its flight ring by ring from
  // human-like tries, keeping a try that swishes, and takes first place with one entry: about 200 where the best of
  // 30 pro flights scores about 100. It passes the tap check, and pots are kept out of the winner check, so nothing
  // looked at it. A flight that swishes at nearly every ring now holds the account for a person.
  {
    const POTS = require('../../src/pots.cjs');
    const sv = await bootServer({ POT_THEME: 'storm', POT_ENTRY_LAMPORTS: String(0.05 * SOL), MIN_REALTIME: '0' }); await clearOfMidnight(sv.url); // security round 417: its pot flights failed CI at 23:57 UTC
    const at = (def, taps, end) => { const st = E.createState(def); let i = 0; while (!st.done && st.tick < end) { const tap = i < taps.length && taps[i] === st.tick; if (tap) i++; E.step(st, tap); } return st; };
    const tryOn = (def, taps, end, salt) => { // a human-like bot flies on from there to its next ring
      const st = at(def, taps, end), n0 = st.outcomes.length, bot = B.createBot('good', E.makeRng(salt)), out = taps.slice();
      let tap = B.decide(bot, st);
      while (!st.done && st.outcomes.length === n0) { if (tap) out.push(st.tick); E.step(st, tap); tap = B.decide(bot, st); }
      return { taps: out, end: st.tick, o: st.outcomes[n0] };
    };
    const planPot = (def, salt) => {
      let taps = [0], end = 1;
      for (let ring = 0; ring < POTS.RINGS; ring++) {
        let pick = null;
        for (let j = 0; j < 40 && !(pick && pick.o === 'S'); j++) { const e = tryOn(def, taps, end, salt + ':' + ring + ':' + j); if (e.o && (!pick || e.o === 'S')) pick = e; }
        if (!pick) break;
        ({ taps, end } = pick);
      }
      return taps;
    };
    const flyPro = (def, salt) => { const st = E.createState(def), bot = B.createBot('pro', E.makeRng(salt)), taps = []; let tap = true;
      while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = B.decide(bot, st); } return taps; };
    const H = apiClient(sv.url), P = apiClient(sv.url);
    for (const c of [H, P]) { await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL }); }
    const p0 = await P.api('/api/pot'), def = POTS.course(p0.seed, p0.theme.id);
    let honest = 0;
    for (let k = 0; k < 6; k++) {
      const s = await H.api('/api/pot/start', {});
      const r = await H.api('/api/pot/finish', { runId: s.runId, taps: flyPro(def, 'pro' + k) });
      honest = Math.max(honest, r.you.score);
    }
    const hm = await H.api('/api/me');
    check(!hm.hold, 'R130: a pro player\'s pot flights hold nothing: ' + JSON.stringify([honest, hm.hold]));
    // it plans offline as often as it likes and hands in the best plan (the course is the same all day)
    let plan = null;
    // it keeps the plan with the most swishes (then the best score): picking by score alone handed in a 206 with too few
    // swishes on GitHub once in about 50 runs, and this check is about the swish count (security round 160)
    const sw = (f) => f.outcomes.filter((o) => o === 'S').length;
    // and it plans on until one swishes at nearly every ring: best of 8 still fell short (183, held nothing) about one run
    // in four locally (security round 227). A plan that falls short is the residual flightWhy names, not this check
    const need = Math.ceil(FLIGHT.SHARE * POTS.RINGS);
    for (let k = 0; k < 40 && !(k >= 8 && plan && sw(plan.f) >= need); k++) { const taps = planPot(def, 'plan' + k), f = DU.fly(def, taps); if (!plan || sw(f) > sw(plan.f) || (sw(f) === sw(plan.f) && POTS.cmp(f, plan.f) < 0)) plan = { taps, f }; }
    const s = await P.api('/api/pot/start', {});
    const r = await P.api('/api/pot/finish', { runId: s.runId, taps: plan.taps });
    const pm = await P.api('/api/me'), again = await P.api('/api/pot/start', {});
    sv.kill();
    check(r.you.score > honest && r.place === 1, 'R130: the planned flight beats the pro player\'s best: ' + JSON.stringify([r.you, honest, r.place]));
    check(pm.hold && again.status === 400, 'R130: a planned pot flight that swishes at nearly every ring holds the account for a person: ' + JSON.stringify([r.you, pm.hold, again.status]));
  }

  // ---- R131: twelve players withdraw at the same moment under a 1 SOL daily total. Each saw room under the total
  // before the others' withdrawals were in, and 1.5 to 3 SOL went out. Withdrawals now take turns under the total.
  {
    const sv = await bootServer({ WITHDRAW_DAY_TOTAL_LAMPORTS: String(1 * SOL), WITHDRAW_WAIT_MS: '0' });
    const cs = [];
    for (let i = 0; i < 12; i++) { const c = apiClient(sv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.6 * SOL }); cs.push(c); }
    const rs = await Promise.all(cs.map((c) => c.api('/api/withdraw', { lamports: 0.5 * SOL })));
    sv.kill();
    const out = rs.filter((r) => r.status && r.status !== 'review').length * 0.5;
    check(out <= 1 && rs.every((r) => r.status), 'R131: withdrawals at the same moment stay under the daily total: ' + JSON.stringify([out, rs.map((r) => r.status || r.error)]));
  }

  await stopAll();
  console.log(failed() ? `${failed()} check(s) failed` : 'security: all checks passed');
  process.exitCode = failed() ? 1 : 0;
})().catch(async (e) => { console.error(e); await stopAll(); process.exitCode = 1; });
