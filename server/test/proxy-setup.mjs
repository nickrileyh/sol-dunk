// Launch prep round 103: every limit counts by the player's address (sign-ins, new wallets, requests, the cover one
// network may hold). Behind a proxy with no TRUST_PROXY, every player looked like the proxy and shared one count: the
// whole site got 30 sign-ins and 15 new wallets a minute. Behind Cloudflare with no IP_HEADER, every player got a
// Cloudflare address. The startup warning only guessed; now the requests themselves tell the operator, once.
// Stand-in webhook; no network.
import http from 'node:http';
import express from 'express';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { trustProxyFn, proxyCheck } from '../lib/http.mjs';

const got = [];
const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { got.push(b); res.end('ok'); }); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
const HOOK = 'http://127.0.0.1:' + hook.address().port;
const hit = (url, h = {}) => fetch(url + '/api/config', { headers: h }).then((r) => r.status);
function ipCase(tp) { const app = express(); app.set('trust proxy', trustProxyFn({ trustProxy: tp })); const req = Object.create(express.request); req.app = app; req.headers = { 'x-forwarded-for': '198.51.100.7, 104.16.0.1' }; req.socket = req.connection = { remoteAddress: '172.18.0.3' }; return req.ip; }
const wait = () => new Promise((r) => setTimeout(r, 800));
try {
  // 1. a proxy the server isn't told about
  const a = await bootServer({ ALERT_WEBHOOK_URL: HOOK, RATE_LIMIT: '1' });
  await hit(a.url); await wait();
  check(!got.some((b) => /proxy/i.test(b)), 'a request straight to the server raises nothing');
  for (let i = 0; i < 5; i++) await hit(a.url, { 'x-forwarded-for': '203.0.113.' + (i + 1) });
  await wait();
  const unseen = got.filter((b) => /TRUST_PROXY is not set/.test(b));
  check(unseen.length === 1, 'requests through an unannounced proxy raise one alert, not one each (' + unseen.length + ')');
  check(!unseen.some((b) => /203\.0\.113/.test(b)), 'and the alert names no player\'s address');
  // 2. Cloudflare with no IP_HEADER
  got.length = 0;
  for (let i = 0; i < 3; i++) await hit(a.url, { 'cf-connecting-ip': '198.51.100.' + (i + 1) });
  await wait();
  const cf = got.filter((b) => /IP_HEADER is not set/.test(b));
  check(cf.length === 1, 'requests through Cloudflare with no IP_HEADER raise one alert (' + cf.length + ')');
  check(!cf.some((b) => /198\.51\.100/.test(b)), 'and it names no player\'s address');
  a.kill();
  // 3. set up right: nothing
  got.length = 0;
  const b = await bootServer({ ALERT_WEBHOOK_URL: HOOK, TRUST_PROXY: '1', IP_HEADER: 'cf-connecting-ip' });
  for (let i = 0; i < 3; i++) await hit(b.url, { 'x-forwarded-for': '203.0.113.9', 'cf-connecting-ip': '198.51.100.9' });
  await wait();
  check(!got.some((x) => /TRUST_PROXY is not set|IP_HEADER is not set/.test(x)), 'with TRUST_PROXY and IP_HEADER set, nothing is raised');
  b.kill();
  // security round 270: with TRUST_PROXY=1 a request straight from the internet (no proxy in between) could write its
  // own address into X-Forwarded-For and pass ADMIN_IPS or take a fresh address for every limit. Express is asked
  // here exactly as the server asks it, with the connection's address made up (a test can't come from a public one)
  for (const tp of [1, 2]) {
    const app = express(); app.set('trust proxy', trustProxyFn({ trustProxy: tp }));
    const ip = (sock, xff) => { const req = Object.create(express.request); req.app = app; req.headers = xff ? { 'x-forwarded-for': xff } : {}; req.socket = req.connection = { remoteAddress: sock }; return req.ip; };
    check(ip('172.18.0.3', '198.51.100.7') === '198.51.100.7' && ip('::ffff:172.18.0.3', '198.51.100.7') === '198.51.100.7' && ip('127.0.0.1', '198.51.100.7') === '198.51.100.7',
      'TRUST_PROXY=' + tp + ': a proxy on a private address still passes on the player\'s address');
    check(ip('198.51.100.7', '203.0.113.9') === '198.51.100.7' && ip('198.51.100.7', '10.0.0.1, 203.0.113.9') === '198.51.100.7',
      'TRUST_PROXY=' + tp + ': a request straight from a public address can\'t choose its own address with X-Forwarded-For');
  }
  check(ipCase(2) === '198.51.100.7', 'with Cloudflare and Caddy and TRUST_PROXY=2, the player\'s address still comes through');
  const alerts = []; const pc = proxyCheck({ trustProxy: 1 }, { alert: (k) => alerts.push(k) });
  const fake = (sock) => ({ get: (h) => (h === 'x-forwarded-for' ? '203.0.113.9' : undefined), socket: { remoteAddress: sock } });
  pc(fake('172.18.0.3'), {}, () => {}); pc(fake('198.51.100.7'), {}, () => {}); pc(fake('198.51.100.8'), {}, () => {});
  check(alerts.filter((k) => k === 'proxy-public').length === 1, 'the operator is told once that requests reach the app without the proxy: ' + alerts.join(','));
} finally { await stopAll(); hook.close(); }
console.log(failed() ? `proxy setup: ${failed()} check(s) failed` : 'proxy setup: all checks passed');
process.exit(failed() ? 1 : 0);
