// The books, watched in the background: an alert when the reserves fall below what players are owed, when the running
// total of what's owed drifts from a full count, and when a balance no longer matches its ledger. Nothing while all
// is well.
import http from 'node:http';
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const got = [];
const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
const waitFor = async (re, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) { const m = got.find((x) => re.test(x)); if (m) return m; } return null; };
try {
  const s = await bootServer({ MOCK_RESERVE_LAMPORTS: String(5 * SOL), BOOKS_CHECK_MS: '1000', LEDGER_CHECK_MS: '1000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` });
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  await sleep(2500);
  check(!got.length, 'all well: no alerts ' + JSON.stringify(got));

  // more owed than the reserves hold
  await c.api('/api/dev/faucet', { lamports: 10 * SOL });
  const sol = await waitFor(/Reserves \(5 SOL\) are below what players are owed \(11 SOL\): short by 6 SOL/);
  check(!!sol, 'reserves under what is owed: an alert with how short ' + JSON.stringify(got));
  check(!got.some((x) => /ledger|running total/.test(x)), 'and nothing else');

  // a balance changed with no ledger line
  await pool.query(`update users set balance = balance + 123 where address = $1`, [address]);
  const led = await waitFor(/1 balance\(s\) don't match their ledger \(/);
  check(!!led && led.includes(address), 'a balance off its ledger: an alert naming the account ' + led);

  // the running total of what's owed drifting from a full count
  await pool.query(`insert into owed_deltas (balances, rakeback, missions) values (777, 0, 0)`);
  const drift = await waitFor(/running total of what's owed .* doesn't match a full count/);
  check(!!drift, 'the owed total drifting: an alert ' + drift);
  await pool.end();
  s.kill();

  // the intervals are checked
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env }).errors.join(' ');
  check(/BOOKS_CHECK_MS and LEDGER_CHECK_MS must be at least 1000/.test(cfg({ BOOKS_CHECK_MS: '10' })) && /at least 1000/.test(cfg({ LEDGER_CHECK_MS: '500' })), 'a check every 10 ms is refused');
  check(!/CHECK_MS/.test(cfg({})), 'the defaults are fine');
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
hook.close();
await stopAll();
if (failed()) { console.log(`books: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('books: all checks passed');
