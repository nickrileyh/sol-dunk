// A sign-in refused because the wallet signed it for another site alerts the operator (a look-alike site may be
// asking players to sign in), but once per 10 minutes for all wallets, with a count. Anyone can make keypairs and hand
// in such sign-ins for free, so an alert per wallet let an outsider flood the operator's channel (security round 144:
// 60 alerts in 3 seconds from 4 networks, 15 a minute per network with no ceiling). Stand-in webhook; no network.
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const got = [];
const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { got.push(b); res.end('ok'); }); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
try {
  const s = await bootServer({ ALERT_WEBHOOK_URL: 'http://127.0.0.1:' + hook.address().port, IP_HEADER: 'x-test-ip' });
  let refused = 0;
  for (let k = 0; k < 24; k++) {
    const c = apiClient(s.url), api = (p, b) => c.api(p, b, { 'x-test-ip': `2001:db8:${(k % 4) + 1}:0::1` });
    const kp = nacl.sign.keyPair(), address = bs58.encode(kp.publicKey);
    const n = await api('/api/auth/nonce', { address });
    const text = n.message.replace(/^.* wants you/, 'evil.example wants you');
    const sig = nacl.sign.detached(Buffer.from(text, 'utf8'), kp.secretKey);
    const v = await api('/api/auth/verify', { address, signature: bs58.encode(sig), signedMessage: bs58.encode(Buffer.from(text, 'utf8')) });
    if (v.status === 401 && /wasn’t for this site/.test(v.error || '')) refused++;
  }
  await new Promise((r) => setTimeout(r, 1000));
  const alerts = got.filter((b) => /look-alike site/.test(b));
  check(refused === 24, 'sign-ins signed for another site are refused (' + refused + ' of 24)');
  check(alerts.length === 1, 'the operator gets one alert for 24 such sign-ins from 24 wallets, not one each (' + alerts.length + ')');
} finally { await stopAll(); hook.close(); }
console.log(failed() ? `signin-alerts: ${failed()} check(s) failed` : 'signin-alerts: all checks passed');
process.exit(failed() ? 1 : 0);
