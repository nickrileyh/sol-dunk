// A player's own data export to a reader that stops reading (security round 176). The export waited for the reader for
// good: the handler never ended, and every restart waited on it and then gave up ("shutdown cut short", exit 1), so one
// stalled download per account could keep each deploy failing. Now:
// 1. an export whose reader takes nothing for EXPORT_STALL_MS is cut off (the file has no "complete");
// 2. at a restart, an export stuck on its reader is cut off straight away, and the restart ends cleanly;
// 3. a reader that does read gets the whole file;
// 4. the setting must be from 1000 to 600000 ms.
import net from 'node:net';
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
try {
  const S = await bootServer({ LOG_LEVEL: 'info', SHUTDOWN_WAIT_MS: '3000', EXPORT_STALL_MS: '2000' });
  const db = new pg.Client({ connectionString: S.dbUrl }); db.on('error', () => {}); await db.connect();
  const P = apiClient(S.url); P.address = (await P.signIn()).address;
  await P.api('/api/dev/faucet', { lamports: 1e9 });
  const bal = (await P.api('/api/me')).balance;
  // a long history: far more than the socket buffers hold
  await db.query(`insert into ledger (address, delta, kind, ref, balance_after) select $1, case when g % 2 = 0 then 1 else -1 end, 'adjust', 'filler ' || g, $2 from generate_series(1, 60000) g`, [P.address, bal]);
  const stalled = async () => {
    const sock = net.connect(S.port, '127.0.0.1');
    await new Promise((ok) => sock.on('connect', ok));
    sock.on('error', () => {});
    sock.write(`GET /api/me/export HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${P.token}\r\n\r\n`);
    sock.once('data', () => sock.pause());
    return sock;
  };
  const cuts = () => (S.output().match(/player data export cut off/g) || []).length;

  // 3. a reader that reads gets it whole
  const r = await fetch(`${S.url}/api/me/export`, { headers: { authorization: 'Bearer ' + P.token } });
  const J = JSON.parse(await r.text());
  check(J.complete === true && J.ledger.length >= 60000, 'a reader that reads gets the whole file (' + J.ledger.length + ' ledger lines)');

  // 1. a stalled reader is cut off after the stall time
  const a = await stalled();
  await sleep(1000);
  check(cuts() === 0, 'a reader that has stopped for a moment isn\'t cut off yet');
  for (const t0 = Date.now(); cuts() === 0 && Date.now() - t0 < 10_000;) await sleep(250);
  check(cuts() === 1, 'one that takes nothing for the stall time is cut off: ' + cuts());
  a.destroy();

  // 2. a restart with an export stuck on its reader
  const b = await stalled();
  await sleep(800);
  S.proc.kill('SIGTERM');
  await new Promise((ok) => S.proc.on('exit', ok));
  const out = S.output();
  check(S.proc.exitCode === 0 && /shut down cleanly/.test(out) && !/shutdown cut short/.test(out), 'a restart cuts the stuck export off and ends cleanly (exit ' + S.proc.exitCode + ')');
  b.destroy(); if (S.proc.exitCode !== 0) console.log(out.split("\n").filter((l) => /shut|cut|error/.test(l)).slice(-8).join("\n"));
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
// 4. the setting
check(loadConfig({}).CFG.exportStallMs === 30_000, 'the default is 30 s');
check(/EXPORT_STALL_MS must be from 1000 to 600000/.test(loadConfig({ EXPORT_STALL_MS: '0' }).errors.join(' ')), 'a stall time of 0 is refused');
await stopAll();
console.log(failed() ? 'export stall: FAILED' : 'export stall: all checks passed');
process.exit(failed() ? 1 : 0);
