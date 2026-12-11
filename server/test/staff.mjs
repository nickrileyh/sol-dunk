// One operator token a person. ADMIN_TOKENS gives each person who can change things their own token, so the audit log
// says who paused, approved or adjusted, and one person's token can be withdrawn without changing everyone's.
// SUPPORT_TOKENS can look (every player, their SOL, the reviews) but change nothing. ADMIN_TOKEN still works, as "admin".
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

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
  await pool.end();
  const out = execFileSync('node', [path.join(here, '../scripts/admin.mjs'), 'whoami'], { env: { ...process.env, ADMIN_URL: s.url, ADMIN_TOKEN: T('d') } }).toString();
  check(/^sam \(support: can look, not change\)/.test(out), 'the command line says whose token it holds: ' + out.trim());
  s.kill();

  // with no token at all there is no operator API
  const s2 = await bootServer({});
  const r = await fetch(s2.url + '/api/admin/overview');
  check(r.status === 404, 'with no tokens the operator API isn\'t there: ' + r.status);
  s2.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`staff tokens: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('staff tokens: all checks passed');
