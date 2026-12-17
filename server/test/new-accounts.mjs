// A flood of new accounts (launch prep round 89). A wallet costs nothing to make, so a farm of accounts working through
// the new-account rules, or a stranger filling the database one row a sign-in, could start with nothing telling the
// operator: rate limits only slow one network, and security round 166 left the rest to the proxy. Now the server counts
// first sign-ins over the last hour and, past NEW_ACCOUNTS_HOUR_ALERT, alerts once an hour naming the busiest network.
// A wallet signing in again isn't new, and 0 turns it off. The setting must be a whole number, and 0 is warned about
// on mainnet.
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const said = (s) => (s.output().match(/wallets signed in for the first time in the last hour/g) || []).length;
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', NEW_ACCOUNTS_HOUR_ALERT: '4' });
  const first = nacl.sign.keyPair();
  for (const kp of [first, nacl.sign.keyPair(), nacl.sign.keyPair()]) { const c = apiClient(s.url); await c.signIn(kp); }
  await new Promise((r) => setTimeout(r, 300));
  check(said(s) === 0, 'three new wallets under a limit of four raise no alert');
  // the same wallet signing in again is not a new account
  for (let i = 0; i < 3; i++) { const c = apiClient(s.url); await c.signIn(first); }
  await new Promise((r) => setTimeout(r, 300));
  check(said(s) === 0, 'a wallet signing in again is not counted as new');
  // the fourth new one raises it, naming the network
  { const c = apiClient(s.url); await c.signIn(); }
  await new Promise((r) => setTimeout(r, 300));
  check(said(s) === 1, 'the fourth new wallet in the hour raises an alert: ' + said(s));
  check(/4 wallets signed in for the first time[^\n]*4 of them came from one network/.test(s.output()), 'which says how many and how many came from one network');
  // more new ones in the same hour don't repeat it
  for (let i = 0; i < 3; i++) { const c = apiClient(s.url); await c.signIn(); }
  await new Promise((r) => setTimeout(r, 300));
  check(said(s) === 1, 'more in the same hour do not raise it again: ' + said(s));
  // a refused sign-in creates no account and is not counted (here: a bad signature)
  const r = await fetch(s.url + '/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: '11111111111111111111111111111111', signature: 'x' }) });
  check(r.status >= 400, 'a sign-in that fails is refused');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // security round 169: a decoy spent the hour's one alert, then a farm ten times its size went unmentioned for the hour
  const s = await bootServer({ LOG_LEVEL: 'warn', NEW_ACCOUNTS_HOUR_ALERT: '5', IP_HEADER: 'x-real-ip', DEV_ENDPOINTS: '1' });
  const post = (p, b, ip) => fetch(s.url + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(ip ? { 'x-real-ip': ip } : {}) }, body: JSON.stringify(b) }).then((r) => r.json());
  const from = async (ip) => { const kp = nacl.sign.keyPair(), address = bs58.encode(kp.publicKey); const { message } = await post('/api/auth/nonce', { address }, ip);
    return (await post('/api/auth/verify', { address, signature: bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey)) }, ip)).token; };
  let ok = 0;
  for (let i = 0; i < 5; i++) ok += !!(await from('192.0.2.7'));
  await post('/api/dev/clock', { shift: 10 * 60_000 });
  for (let i = 0; i < 125; i++) ok += !!(await from('2001:db8:aa:1::' + (i + 1).toString(16)));
  await new Promise((r) => setTimeout(r, 300));
  check(ok === 130, 'all 130 sign-ins went through: ' + ok);
  const all = s.output().match(/wallets signed in for the first time[^\n]*?came from one network \([^)]*\)/g) || [];
  check(all.length >= 2 && /\(2001:db8:aa:1::\/64\)$/.test(all[all.length - 1]), 'a farm after a decoy is still reported inside the hour, naming the farm: ' + all.slice(-1));
  check(/Still rising: 10 wallets/.test(s.output()), 'the next alert comes when the count has doubled');
  check(all.length === 5, 'and only on each doubling up to the window cap (5, 10, 20, 40, 80), not one per wallet: ' + all.length);
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // off
  const s = await bootServer({ LOG_LEVEL: 'warn', NEW_ACCOUNTS_HOUR_ALERT: '0' });
  for (let i = 0; i < 3; i++) { const c = apiClient(s.url); await c.signIn(); }
  await new Promise((r) => setTimeout(r, 300));
  check(said(s) === 0, 'with NEW_ACCOUNTS_HOUR_ALERT=0 nothing is said');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
// the setting
const err = (env) => loadConfig(env).errors.join(' | ');
const warn = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env }).warnings.join(' | ');
check(loadConfig({}).CFG.newAccountsHourAlert === 300, 'the default is 300 an hour');
check(/NEW_ACCOUNTS_HOUR_ALERT must be a whole number/.test(err({ NEW_ACCOUNTS_HOUR_ALERT: '-1' })), 'below 0 is refused');
check(/NEW_ACCOUNTS_HOUR_ALERT must be a whole number/.test(err({ NEW_ACCOUNTS_HOUR_ALERT: '2.5' })), 'a fraction is refused');
check(!/NEW_ACCOUNTS_HOUR_ALERT/.test(warn({})), 'the default raises no mainnet warning');
check(/NEW_ACCOUNTS_HOUR_ALERT is 0/.test(warn({ NEW_ACCOUNTS_HOUR_ALERT: '0' })), 'turning it off on mainnet is warned about');
stopAll();
console.log(failed() ? 'new-account flood alert: FAILED' : 'new-account flood alert: all checks passed');
process.exit(failed() ? 1 : 0);
