// A flood of new accounts (launch prep round 89). A wallet costs nothing to make, so a farm of accounts working through
// the new-account rules, or a stranger filling the database one row a sign-in, could start with nothing telling the
// operator: rate limits only slow one network, and security round 166 left the rest to the proxy. Now the server counts
// first sign-ins over the last hour and, past NEW_ACCOUNTS_HOUR_ALERT, alerts once an hour naming the busiest network.
// A wallet signing in again isn't new, and 0 turns it off. The setting must be a whole number, and 0 is warned about
// on mainnet.
// Launch prep round 90: a farm kept just under the hourly line, or split by a restart (which empties the hour's count),
// raised nothing. NEW_ACCOUNTS_DAY_ALERT counts accounts made in the last 24 hours in the database, alerting once a day
// and again on each doubling.
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import pg from 'pg';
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
  // round 90: the daily count. Four new accounts, a restart, four more: never five in the hour's count, but eight in a day
  const sql = async (dbUrl, text, args = []) => { const c = new pg.Client({ connectionString: dbUrl }); await c.connect(); try { return (await c.query(text, args)).rows; } finally { await c.end(); } };
  const exited = (proc) => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.on('exit', () => r()); setTimeout(r, 15_000).unref(); });
  const env = { LOG_LEVEL: 'warn', NEW_ACCOUNTS_HOUR_ALERT: '5', NEW_ACCOUNTS_DAY_ALERT: '8' };
  const day = (s) => (s.output().match(/wallets signed up in the last 24 hours/g) || []).length;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const A = await bootServer(env);
  for (let i = 0; i < 4; i++) { await apiClient(A.url).signIn(); await wait(150); }
  await wait(300);
  check(day(A) === 0 && said(A) === 0, 'four new accounts raise neither alert');
  A.proc.kill('SIGTERM'); await exited(A.proc);
  const B = await bootServer(env, { dbUrl: A.dbUrl, dataDir: A.dataDir });
  for (let i = 0; i < 4; i++) { await apiClient(B.url).signIn(); await wait(150); }
  await wait(300);
  check(said(B) === 0, 'after a restart the hour\'s count starts again, so the hourly alert stays quiet');
  check(day(B) === 1 && /8 wallets signed up in the last 24 hours \(the daily alert is set at 8\)/.test(B.output()), 'but the daily count, kept in the database, reaches 8 and alerts: ' + day(B));
  for (let i = 0; i < 4; i++) { await apiClient(B.url).signIn(); await wait(150); }
  await wait(300);
  check(day(B) === 1, 'more the same day do not repeat it until the count doubles: ' + day(B));
  for (let i = 0; i < 4; i++) { await apiClient(B.url).signIn(); await wait(150); }
  await wait(300);
  check(day(B) === 2 && /Still rising: 16 wallets signed up/.test(B.output()), 'at twice the count it alerts again: ' + day(B));
  // accounts older than a day don't count
  const n24 = async () => (await sql(B.dbUrl, `select count(*)::int as n from users where created_at > now() - interval '24 hours'`))[0].n;
  await sql(B.dbUrl, `update users set created_at = now() - interval '25 hours'`);
  check(await n24() === 0, 'with every account made over a day ago, the day\'s count is 0');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // security round 175: a farm that stops just past the daily line. With the line at 40 the count is read every second
  // new account; the 40th comes in right after a read, inside the minute, and then nobody else signs up. Before, it went
  // untold until the next stranger's sign-up; now the minute job reads it.
  const s = await bootServer({ LOG_LEVEL: 'warn', NEW_ACCOUNTS_HOUR_ALERT: '0', NEW_ACCOUNTS_DAY_ALERT: '40' });
  const day = () => (s.output().match(/wallets signed up in the last 24 hours/g) || []).length;
  for (let i = 0; i < 40; i++) await apiClient(s.url).signIn();
  await new Promise((r) => setTimeout(r, 1000));
  check(day() === 0, 'the 40th account, inside the minute after a read, isn\'t counted at once: ' + day());
  for (let t0 = Date.now(); day() === 0 && Date.now() - t0 < 75_000;) await new Promise((r) => setTimeout(r, 1000));
  check(day() === 1 && /40 wallets signed up in the last 24 hours/.test(s.output()), 'but within a minute, with no more sign-ups, the daily alert speaks: ' + day());
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // off
  const s = await bootServer({ LOG_LEVEL: 'warn', NEW_ACCOUNTS_HOUR_ALERT: '0' });
  for (let i = 0; i < 3; i++) { const c = apiClient(s.url); await c.signIn(); }
  await new Promise((r) => setTimeout(r, 300));
  check(said(s) === 0, 'with NEW_ACCOUNTS_HOUR_ALERT=0 nothing is said');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // security round 242: a free tunnel /48 is 65,536 /64s, so 15 new wallets a minute per /64 let one person make 885
  // accounts in 23 s. A /48 as a whole now makes at most 60 a minute; a /64's own 15 and other networks are as before
  const s = await bootServer({ LOG_LEVEL: 'warn', RATE_LIMIT: '1', IP_HEADER: 'x-real-ip' });
  const post = (p, b, ip) => fetch(s.url + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify(b) }).then((r) => r.json());
  const from = async (ip) => { const kp = nacl.sign.keyPair(), address = bs58.encode(kp.publicKey); const { message } = await post('/api/auth/nonce', { address }, ip);
    return (await post('/api/auth/verify', { address, signature: bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey)) }, ip)).token; };
  const many = async (ip, n) => { let ok = 0; for (let i = 0; i < n; i++) ok += !!(await from(ip)); return ok; };
  check(await many('2001:db8:bb:1::1', 18) === 15, 'one /64 still makes 15 new wallets a minute');
  let tunnel = 15;
  for (let i = 2; i <= 6; i++) tunnel += await many(`2001:db8:bb:${i}::1`, 15);
  check(tunnel === 60, 'one /48 spread over six /64s makes 60 a minute in all, not 90: ' + tunnel);
  check(await many('2001:db8:cc:1::1', 15) === 15, 'another /48 is not held back by it');
  check(await many('198.51.100.9', 15) === 15, 'an IPv4 address keeps its own 15');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
// the setting
const err = (env) => loadConfig(env).errors.join(' | ');
const warn = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env }).warnings.join(' | ');
check(loadConfig({}).CFG.newAccountsHourAlert === 300, 'the default is 300 an hour');
check(/NEW_ACCOUNTS_HOUR_ALERT must be a whole number/.test(err({ NEW_ACCOUNTS_HOUR_ALERT: '-1' })), 'below 0 is refused');
check(/NEW_ACCOUNTS_HOUR_ALERT must be a whole number/.test(err({ NEW_ACCOUNTS_HOUR_ALERT: '2.5' })), 'a fraction is refused');
check(!/NEW_ACCOUNTS_HOUR_ALERT/.test(warn({})), 'the default raises no mainnet warning');
check(/NEW_ACCOUNTS_HOUR_ALERT is 0/.test(warn({ NEW_ACCOUNTS_HOUR_ALERT: '0' })), 'turning it off on mainnet is warned about');
check(loadConfig({}).CFG.newAccountsDayAlert === 2000, 'the daily default is 2000');
check(/NEW_ACCOUNTS_DAY_ALERT must be a whole number/.test(err({ NEW_ACCOUNTS_DAY_ALERT: '-5' })), 'a daily line below 0 is refused');
check(/NEW_ACCOUNTS_DAY_ALERT is not above NEW_ACCOUNTS_HOUR_ALERT/.test(loadConfig({ NEW_ACCOUNTS_DAY_ALERT: '200' }).warnings.join(' ')), 'a daily line at or under the hourly one is warned about');
check(!/NEW_ACCOUNTS_DAY_ALERT/.test(warn({})), 'the daily default raises no mainnet warning');
check(/NEW_ACCOUNTS_DAY_ALERT is 0/.test(warn({ NEW_ACCOUNTS_DAY_ALERT: '0' })), 'turning the daily alert off on mainnet is warned about');
await stopAll();
console.log(failed() ? 'new-account flood alert: FAILED' : 'new-account flood alert: all checks passed');
process.exit(failed() ? 1 : 0);
