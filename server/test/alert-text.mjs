// What reaches the operator's alert channel can't ping it or turn into a link (launch prep rounds 74 and 75). An alert
// can carry text from outside: a wallet's signed sign-in naming another site, an error a chain node sent. Slack reads
// <!channel> as a ping for everyone and <https://x|text> as a link, Discord pings @everyone, so Slack's text is
// escaped as its docs ask and Discord is told to ping nobody. (The sign-in alert also keeps only a host's characters.)
import http from 'node:http';
import { createLog } from '../lib/log.mjs';
import { check, failed } from './lib/harness.mjs';

const got = [];
const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
try {
  const log = createLog({ network: 'devnet', alertWebhook: `http://127.0.0.1:${srv.address().port}/hook`, logLevel: 'error', alertRetryMs: 0 });
  const r = await log.alertTest('<!channel> @everyone see <https://evil.example|your wallet> & act');
  check(r.ok && got.length === 1, 'the alert was delivered');
  const b = got[0] || {};
  check(!/[<>]/.test(b.text || '') && /&lt;!channel&gt;/.test(b.text) && /&amp; act/.test(b.text), 'Slack’s text has <, > and & escaped, so no ping and no link: ' + b.text);
  check(b.allowed_mentions && Array.isArray(b.allowed_mentions.parse) && b.allowed_mentions.parse.length === 0, 'Discord is told to ping nobody');
  check(/<!channel> @everyone/.test(b.content || ''), 'Discord’s copy reads as written');
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
srv.close();
if (failed()) { console.log(`alert text: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('alert text: all checks passed');
