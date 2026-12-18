// The blocked wallets list against a broken update. The list is a file the operator's screening job rewrites (from
// OFAC's SDN list or a provider's export). A download that writes an empty file, an error page or a cut-off copy
// used to be taken as the new list, so every sanctioned wallet on it could sign in and play. Now an update that drops
// more than BLOCKED_WALLETS_MAX_DROP addresses is held: what it adds is blocked at once, what it drops stays blocked
// until an operator accepts that exact file, and the last good list is kept in the database, so a restart with a
// broken file still screens. A file the update job stopped writing is raised too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Keypair } from '@solana/web3.js';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { createScreen } from '../lib/screen.mjs';
import { loadConfig } from '../lib/config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const addr = () => Keypair.generate().publicKey.toBase58();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screen-'));
const servers = [];
try {
  // ---- the list on its own
  const file = path.join(dir, 'list.txt');
  const list = Array.from({ length: 20 }, addr);
  const write = (lines) => fs.writeFileSync(file, lines.join('\n') + '\n');
  write(['# sanctioned', ...list]);
  const alerts = [];
  const log = { alert: (k, text) => alerts.push(k + ': ' + text), warn() {}, info() {}, error() {} };
  let clock = Date.now();
  const sc = createScreen({ blockedWalletsFile: file, blockedWallets: [] }, log, { now: () => clock });
  check(sc.size === 20 && list.every((a) => sc.has(a)), 'a list of 20 is loaded');

  write([]);
  let r = sc.reload();
  check(r.held === 20 && sc.size === 20 && list.every((a) => sc.has(a)), 'an empty file is held: all 20 stay blocked: ' + JSON.stringify(r));
  check(alerts.some((a) => /^blocked-wallets-shrink: .*drops 20 of the 20 .*holds none/.test(a)), 'and the operator hears it');

  alerts.length = 0;
  fs.writeFileSync(file, '<html><body>503 Service Unavailable</body></html>\n');
  r = sc.reload();
  check(r.held === 20 && list.every((a) => sc.has(a)), 'an error page is held too');
  check(alerts.some((a) => /aren't Solana addresses/.test(a)), 'and the alert says its lines aren\'t addresses');

  const half = list.slice(0, 10), fresh = [addr(), addr()];
  write([...half, ...fresh]);
  r = sc.reload();
  check(r.held === 10 && list.every((a) => sc.has(a)) && fresh.every((a) => sc.has(a)), 'a cut-off copy is held, and what it adds is blocked at once');

  const real = [...list.slice(2), ...fresh];
  write(real);
  r = sc.reload();
  check(r.good && !r.held && !sc.has(list[0]) && !sc.has(list[1]) && sc.size === 20, 'a small real change (2 off, 2 on) is taken: ' + JSON.stringify(r));

  write(real.slice(0, 12));
  r = sc.reload();
  check(r.held === 8, 'a big drop is held');
  r = sc.reload({ accept: 'not-this-file' });
  check(r.held === 8, 'an accept for another file doesn\'t take it');
  r = sc.reload({ accept: sc.sha });
  check(r.good && sc.size === 12 && !sc.has(real[15]), 'the operator\'s accept for this exact file takes it');

  alerts.length = 0;
  clock = Date.now() + 8.5 * 86_400_000;
  sc.reload();
  check(alerts.some((a) => /^blocked-wallets-stale: .*for 8 days/.test(a)), 'a file not updated for 8 days is raised');
  // a listed wallet written with a note after a comma, or in quotes, blocks nobody: the operator hears which lines
  // (security round 260: only a log line said so, and both wallets played)
  alerts.length = 0;
  const two = [addr(), addr()];
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + `${two[0]}, a name\n"${two[1]}"\n`);
  const scs = createScreen({ blockedWalletsFile: file, blockedWallets: [] }, log, { now: () => clock });
  check(!scs.has(two[0]) && !scs.has(two[1]) && alerts.some((a) => /^blocked-wallets-skipped: .*2 line\(s\) .*line \d+, \d+\)/.test(a)), 'lines that aren\'t one address alone are raised with their line numbers: ' + alerts.filter((a) => /skipped/.test(a)).join(' | ').slice(0, 200));
  alerts.length = 0;
  const sc0 = createScreen({ blockedWalletsFile: file, blockedWallets: [], blockedWalletsMaxAgeH: 0 }, log, { now: () => clock });
  check(sc0.size === 12 && !alerts.some((a) => /stale/.test(a)), 'unless the age check is off');

  // a restart with a broken file: the last good list from the database
  write([]);
  alerts.length = 0;
  const sc2 = createScreen({ blockedWalletsFile: file, blockedWallets: [] }, log);
  check(sc2.size === 0 && alerts.some((a) => /^blocked-wallets-empty/.test(a)), 'with nothing to compare, an empty file is raised');
  r = sc2.seed(real.slice(0, 12));
  check(r.held === 12 && real.slice(0, 12).every((a) => sc2.has(a)), 'seeded with the last good list, it is held');

  // settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/BLOCKED_WALLETS_MAX_DROP/.test(cfg({ BLOCKED_WALLETS_MAX_DROP: '-1' }).errors.join(' ')), 'a negative max drop is refused');
  check(/BLOCKED_WALLETS_MAX_AGE_H/.test(cfg({ BLOCKED_WALLETS_MAX_AGE_H: '-1' }).errors.join(' ')), 'a negative max age is refused');

  // ---- on a server
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const waitFor = async (re, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) { const m = got.find((x) => re.test(x)); if (m) return m; } return null; };
  const ADM = 'screen-test-admin-' + 'k'.repeat(40);
  write(list);
  const env = { ADMIN_TOKEN: ADM, BLOCKED_WALLETS_FILE: file, BLOCKED_WALLETS_RELOAD_MS: '600000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` };
  let srv = await bootServer(env);
  const dbUrl = srv.dbUrl;
  let A = admin(srv.url, ADM);
  const nonce = (a) => fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: a }) }).then((x) => x.status);
  check(await nonce(list[3]) === 403, 'a listed wallet can\'t sign in');

  write([]);
  const rl = await A('/blocked-wallets/reload', {});
  check(rl.held === 20 && rl.size === 20, 'a reload of an empty file holds all 20: ' + JSON.stringify(rl));
  check(await nonce(list[3]) === 403, 'so the wallet still can\'t sign in');
  check(!!(await waitFor(/drops 20 of the 20 addresses/)), 'and the operator hears it');
  const st = await A('/blocked-wallets');
  check(st.held === 20 && st.fileUpdatedAt, 'the list\'s status shows what is held and when the file was written: ' + JSON.stringify(st));

  // a restart with the broken file still screens
  srv.kill();
  srv = await bootServer({ ...env, DATABASE_URL: dbUrl });
  A = admin(srv.url, ADM);
  check(await nonce(list[3]) === 403, 'after a restart with the broken file, the wallet still can\'t sign in');
  check((await A('/blocked-wallets')).held === 20, 'and the drop is still held');

  // the operator decides the removals are real
  const acc = await A('/blocked-wallets/accept', {});
  check(acc.accepted && acc.dropped === 20 && acc.held === 0 && acc.size === 0, 'an operator accepts the new file: ' + JSON.stringify(acc));
  check(await nonce(list[3]) === 200, 'and the wallets dropped from it can sign in');
  check(!!(await waitFor(/accepted a BLOCKED_WALLETS_FILE that drops 20/)), 'the accept is raised to every operator');
  const again = await A('/blocked-wallets/accept', {});
  check(again.accepted === false, 'nothing held, nothing to accept');

  // the next good list, then the same broken file again: held again, the old accept doesn't carry over
  write(list);
  await A('/blocked-wallets/reload', {});
  write([]);
  const rl2 = await A('/blocked-wallets/reload', {});
  check(rl2.held === 20 && await nonce(list[3]) === 403, 'the same empty file coming back later is held again: ' + JSON.stringify(rl2));

  const pool = new (await import('pg')).default.Pool({ connectionString: dbUrl }); pool.on('error', () => {});
  const au = (await pool.query(`select action from audit where action like 'blocked-wallets.%' order by id`)).rows.map((x) => x.action);
  check(au.filter((x) => x === 'blocked-wallets.accept').length === 1 && au.filter((x) => x === 'blocked-wallets.reload').length === 3, 'reloads and the accept are in the audit log: ' + au.join(','));
  await pool.end();
  srv.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
fs.rmSync(dir, { recursive: true, force: true });
if (failed() || process.exitCode) { console.log(`screen update: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('screen update: all checks passed');
