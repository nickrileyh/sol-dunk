// Launch prep round 103: every limit counts by the player's address (sign-ins, new wallets, requests, the cover one
// network may hold). Behind a proxy with no TRUST_PROXY, every player looked like the proxy and shared one count: the
// whole site got 30 sign-ins and 15 new wallets a minute. Behind Cloudflare with no IP_HEADER, every player got a
// Cloudflare address. The startup warning only guessed; now the requests themselves tell the operator, once.
// Stand-in webhook; no network.
import http from 'node:http';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';

const got = [];
const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { got.push(b); res.end('ok'); }); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
const HOOK = 'http://127.0.0.1:' + hook.address().port;
const hit = (url, h = {}) => fetch(url + '/api/config', { headers: h }).then((r) => r.status);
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
} finally { await stopAll(); hook.close(); }
console.log(failed() ? `proxy setup: ${failed()} check(s) failed` : 'proxy setup: all checks passed');
process.exit(failed() ? 1 : 0);
