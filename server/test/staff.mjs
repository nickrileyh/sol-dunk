// One operator token a person. ADMIN_TOKENS gives each person who can change things their own token, so the audit log
// says who paused, approved or adjusted, and one person's token can be withdrawn without changing everyone's.
// SUPPORT_TOKENS can look (every player, their SOL, the reviews) but change nothing. ADMIN_TOKEN still works, as "admin".
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { refusedCounter } from '../lib/admin.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const T = (c) => c.repeat(40);
try {
  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  const ok = cfg({ ADMIN_TOKEN: T('a'), ADMIN_TOKENS: `alice=${T('b')}, bo.b=${T('c')}`, SUPPORT_TOKENS: `sam=${T('d')}` });
  check(ok.errors.length === 0 && ok.CFG.adminKeys.map((k) => k.name + ':' + k.role).join() === 'admin:admin,alice:admin,bo.b:admin,sam:support', 'names and roles are read: ' + JSON.stringify([ok.errors, ok.CFG.adminKeys.map((k) => k.name)]));
  check(/each entry is name=token/.test(cfg({ ADMIN_TOKENS: T('b') }).errors.join(' ')), 'an entry with no name is refused');
  check(/token for alice must be at least 32/.test(cfg({ ADMIN_TOKENS: 'alice=short' }).errors.join(' ')), 'a short token is refused');
  check(/each name once/.test(cfg({ ADMIN_TOKENS: `alice=${T('b')}`, SUPPORT_TOKENS: `alice=${T('c')}` }).errors.join(' ')), 'a name used twice is refused');
  check(/each token once/.test(cfg({ ADMIN_TOKENS: `alice=${T('b')}`, SUPPORT_TOKENS: `sam=${T('b')}` }).errors.join(' ')), 'a token used twice is refused');
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(/ADMIN_TOKEN \(or ADMIN_TOKENS\) is required/.test(loadConfig({ ...main, SUPPORT_TOKENS: `sam=${T('d')}` }).errors.join(' ')), 'on mainnet a support token alone is not enough');
  check(!/ADMIN_TOKEN \(or ADMIN_TOKENS\) is required/.test(loadConfig({ ...main, ADMIN_TOKENS: `alice=${T('b')}` }).errors.join(' ')), 'personal admin tokens are enough on mainnet');

  // ---- the operator API
  const s = await bootServer({ ADMIN_TOKEN: T('a'), ADMIN_TOKENS: `alice=${T('b')}`, SUPPORT_TOKENS: `sam=${T('d')}` });
  const root = admin(s.url, T('a')), alice = admin(s.url, T('b')), sam = admin(s.url, T('d')), nobody = admin(s.url, T('z'));
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1e9 });
  check((await alice('/me')).name === 'alice' && (await sam('/me')).role === 'support' && (await root('/me')).name === 'admin', 'each token knows whose it is');
  check(!!(await sam('/overview')).counts && !!(await sam('/users/' + address)).money && Array.isArray((await sam('/reviews')).reviews), 'a support token can look at the overview, a player and the reviews');
  const no = await sam('/pause', { play: true }).catch((e) => e);
  check(/support token: it can look, not change anything/.test(JSON.stringify(no)) && (await root('/overview')).pause.play !== true, 'but changes nothing: ' + JSON.stringify(no).slice(0, 100));
  const adj = await sam(`/users/${address}/adjust`, { lamports: 5e8, note: 'x' }).catch((e) => e);
  check(/support token/.test(JSON.stringify(adj)) && (await c.api('/api/me')).balance === 1e9, 'and can\'t move a player\'s SOL');
  const bad = await nobody('/overview').catch((e) => e);
  check(/Unauthorized/.test(JSON.stringify(bad)), 'an unknown token is refused');
  await alice('/pause', { play: true });
  await root('/pause', { play: false });
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const who = (await pool.query(`select actor from audit where action = 'pause' order by id`)).rows.map((r) => r.actor.split('@')[0]);
  check(who.join() === 'alice,admin', 'the audit log names who paused and who resumed: ' + who.join());
  const au = await root('/audit?who=alice');
  check(au.audit.length >= 1 && au.audit.every((x) => x.actor.startsWith('alice@')) && au.audit[0].action === 'pause', 'the operator API reads the audit log, one person\'s at a time: ' + JSON.stringify(au.audit.map((x) => x.actor + ' ' + x.action)));
  const auOut = execFileSync('node', [path.join(here, '../scripts/admin.mjs'), 'audit', 'alice'], { env: { ...process.env, ADMIN_URL: s.url, ADMIN_TOKEN: T('a') } }).toString();
  check(/alice@\S+\s+pause/.test(auOut) && !/admin@/.test(auOut), 'and so does the command line: ' + auOut.trim().split('\n')[0]);
  await pool.end();
  const out = execFileSync('node', [path.join(here, '../scripts/admin.mjs'), 'whoami'], { env: { ...process.env, ADMIN_URL: s.url, ADMIN_TOKEN: T('d') } }).toString();
  check(/^sam \(support: can look, not change\)/.test(out), 'the command line says whose token it holds: ' + out.trim());
  s.kill();

  // ---- a stolen or guessed token gets noticed
  check(/ADMIN_IPS is not set/.test(loadConfig({ ...main, ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}` }).warnings.join(' ')) &&
    !/ADMIN_IPS is not set/.test(loadConfig({ ...main, ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, ADMIN_IPS: '203.0.113.7' }).warnings.join(' ')),
    'mainnet warns when the operator API answers from any address');
  check(/ADMIN_REFUSED_ALERT must be a whole number/.test(cfg({ ADMIN_REFUSED_ALERT: '0' }).errors.join(' ')), 'the refused sign-in alert needs a count');
  const s3 = await bootServer({ ADMIN_TOKENS: `alice=${T('b')}`, ADMIN_REFUSED_ALERT: '3', TRUST_PROXY: '1' });
  const from = (ip, tok) => fetch(s3.url + '/api/admin/overview', { headers: { authorization: 'Bearer ' + tok, 'x-forwarded-for': ip } });
  for (let i = 0; i < 2; i++) await from('198.51.100.9', T('z'));
  check(!/admin-refused/.test(s3.output()), 'two refused sign-ins are only logged');
  await from('198.51.100.9', T('y'));
  check(/"alert":"admin-refused"/.test(s3.output()) && /refused 3 sign-ins in the last 10 minutes \(the last from 198\.51\.100\.9\)/.test(s3.output()), 'a third one in ten minutes raises an alert');
  // a flood of wrong tokens (security round 287): every refusal used to filter a list of all the refusals of the last
  // 10 minutes, so 97,000 in 90 s slowed every player's request to about 1 s. Now they're counted in 10-second slots.
  const rc = refusedCounter(), t0 = 1_800_000_000_000;
  let last = 0;
  for (let i = 0; i < 100_000; i++) last = rc.hit(t0 + i * 6); // 100,000 in 600 s
  check(last === 100_000 && rc.slots <= 60, 'a hundred thousand refusals take at most 60 slots and count the last 10 minutes: ' + last + ' in ' + rc.slots);
  check(rc.hit(t0 + 1_300_000) === 1 && rc.slots === 1, 'and ten minutes later only the new one counts');
  check((await from('203.0.113.7', T('b'))).status === 200, 'alice signs in from her address');
  const newIp = () => (s3.output().match(/Operator token \\"alice\\" was used from an address it hasn't used before: 203\.0\.113\.7/g) || []).length;
  check(newIp() === 1, 'the first use from an address raises an alert naming the token and the address');
  await from('203.0.113.7', T('b')); await from('203.0.113.7', T('b'));
  check(newIp() === 1, 'later uses from there don\'t');
  await from('192.0.2.66', T('b'));
  check(/Operator token \\"alice\\" was used from an address it hasn't used before: 192\.0\.2\.66/.test(s3.output()), 'a use from somewhere new does, whoever it is');
  check(!/Bearer|b{40}/.test(s3.output()), 'and no alert or log line carries the token');
  const p3 = new pg.Pool({ connectionString: s3.dbUrl }); p3.on('error', () => {});
  const kept = (await p3.query(`select value from settings where key = 'adminSeen'`)).rows[0].value;
  check(JSON.stringify(kept.alice) === JSON.stringify(['203.0.113.7', '192.0.2.66']), 'the addresses are kept in the database, so a restart doesn\'t make them new: ' + JSON.stringify(kept));
  await p3.end();
  s3.kill();
  const s4 = await bootServer({ ADMIN_TOKENS: `alice=${T('b')}`, ADMIN_IPS: '127.0.0.1' });
  check((await admin(s4.url, T('b'))('/overview')).status === 200 && !/used from an address it hasn't used before/.test(s4.output()), 'with ADMIN_IPS set, the list is the check and there is no new-address alert');
  s4.kill();

  // with no token at all there is no operator API
  const s2 = await bootServer({});
  const r = await fetch(s2.url + '/api/admin/overview');
  check(r.status === 404, 'with no tokens the operator API isn\'t there: ' + r.status);
  s2.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`staff tokens: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('staff tokens: all checks passed');
