// One server per database (lib/single.mjs). Before, a second server pointed at the same database (an old container left
// running after a deploy, a second machine started for "failover") ran every background job beside the first, and an
// old release kept settling pots, sweeping runs and judging levels by the old code after the new one had changed the
// database. Now the first server holds a lock for as long as it runs:
// 1. a second server waits for it, then refuses to start, naming it, and the first carries on;
// 2. a deploy that starts the new server while the old one drains: the new one starts as soon as the old one has exited;
// 3. a holder that's frozen (a machine gone dark) is taken over after SERVER_LOCK_STALE_MS, and when it comes back it
//    stops itself instead of running beside the new one;
// 4. a lock connection the database cuts is taken back, and the server carries on;
// 5. the settings' ranges.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { SERVER_LOCK } from '../lib/single.mjs';
import { readFileSync, readdirSync } from 'node:fs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exited = (proc, ms = 30_000) => new Promise((r) => { if (proc.exitCode !== null) return r(proc.exitCode); proc.on('exit', (c) => r(c)); setTimeout(() => r('still running'), ms).unref(); });
const holders = async (dbUrl) => {
  const c = new pg.Client({ connectionString: dbUrl }); await c.connect();
  try {
    return (await c.query(`select a.pid, a.application_name as name from pg_locks l join pg_stat_activity a on a.pid = l.pid
      where l.locktype = 'advisory' and l.granted and l.objid = $1 and l.objsubid = 1`, [SERVER_LOCK])).rows;
  } finally { await c.end(); }
};
const terminate = async (dbUrl, pid) => { const c = new pg.Client({ connectionString: dbUrl }); await c.connect(); try { await c.query('select pg_terminate_backend($1)', [pid]); } finally { await c.end(); } };
const healthy = async (url) => { try { return (await fetch(url + '/healthz')).ok; } catch { return false; } };

try {
  // ---- 1. a second server on the same database refuses to start; the first carries on
  const A = await bootServer({ LOG_LEVEL: 'info' });
  const a = apiClient(A.url);
  await a.signIn();
  const fau = await a.api('/api/dev/faucet', { lamports: 2 * SOL });
  check(fau.status === 200, 'the first server takes play (' + fau.status + ' ' + (fau.error || '') + ')');
  const h1 = await holders(A.dbUrl);
  check(h1.length === 1 && /^soldunk-server /.test(h1[0].name) && h1[0].name.includes('pid ' + A.proc.pid), 'the running server holds the database lock under its own name (' + JSON.stringify(h1) + ')');
  // the server's lock is held for its whole life, so no transaction may ever take the same number: withdrawals once
  // took it to send one at a time, and every withdrawal would then have waited forever
  const src = ['server.mjs', ...readdirSync(new URL('../lib/', import.meta.url)).filter((f) => f.endsWith('.mjs')).map((f) => 'lib/' + f)]
    .map((f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')).join('\n');
  const nums = [...src.matchAll(/\b(73110\d\d)\b/g)].map((m) => Number(m[1]));
  check(nums.filter((n) => n === SERVER_LOCK).length === 1, 'the server\'s lock number is used nowhere else (' + [...new Set(nums)].join(', ') + ')');
  const wp = apiClient(A.url); await wp.signIn(); await wp.api('/api/dev/faucet', { lamports: SOL });
  const w = await wp.api('/api/withdraw', { lamports: 0.1 * SOL });
  let sent = null;
  for (let i = 0; i < 40 && !sent; i++) {
    await sleep(250);
    const c = new pg.Client({ connectionString: A.dbUrl }); await c.connect();
    try { sent = (await c.query(`select status from withdrawals where status not in ('queued')`)).rows[0]; } finally { await c.end(); }
  }
  check(!w.error && sent && ['sending', 'sent', 'confirmed'].includes(sent.status), 'a withdrawal goes out while the server holds its lock (' + (w.error || (sent && sent.status)) + ')');
  let err = '';
  const t0 = Date.now();
  try { await bootServer({ LOG_LEVEL: 'info', SERVER_LOCK_WAIT_MS: '2000' }, { dbUrl: A.dbUrl }); } catch (e) { err = String(e.message); }
  const took = Date.now() - t0;
  check(/Refusing to start: another SOL DUNK server is using this database/.test(err) && err.includes('pid ' + A.proc.pid), 'a second server on the same database refuses to start and names the one running (' + err.slice(0, 300) + ')');
  check(took >= 1900 && took < 10_000, 'it waited SERVER_LOCK_WAIT_MS for the first to stop before refusing (' + took + ' ms)');
  check(!/migrated|holding the database lock|SOL DUNK server on/.test(err), 'it refused before migrating, starting jobs or listening');
  check(/another server holds this database; waiting/.test(err), 'it said it was waiting');
  const me = await a.api('/api/me');
  check(me.status === 200 && me.balance === 2 * SOL && await healthy(A.url), 'the first server carries on, balance kept (' + me.balance + ')');

  // ---- 2. a deploy overlap: the new server waits while the old one drains, then starts
  const Bp = bootServer({ LOG_LEVEL: 'info', SERVER_LOCK_WAIT_MS: '30000' }, { dbUrl: A.dbUrl, dataDir: A.dataDir, waitMs: 40_000 });
  await sleep(1500);
  check((await holders(A.dbUrl)).every((h) => h.name.includes('pid ' + A.proc.pid)), 'while the old server runs, the new one waits without the lock');
  const t1 = Date.now();
  A.proc.kill('SIGTERM');
  const codeA = await exited(A.proc);
  const B = await Bp;
  check(codeA === 0, 'the old server drained and exited 0 (' + codeA + ')');
  check(Date.now() - t1 < 8000, 'the new server started as soon as the old one stopped (' + (Date.now() - t1) + ' ms)');
  const b = apiClient(B.url); b.setToken(a.token);
  const meB = await b.api('/api/me');
  check(meB.status === 200 && meB.balance === 2 * SOL, 'the player carries on on the new server, balance kept (' + meB.status + ' ' + meB.balance + ')');
  check((await holders(B.dbUrl)).length === 1 && (await holders(B.dbUrl))[0].name.includes('pid ' + B.proc.pid), 'the new server holds the lock');
  check(/another server holds this database; waiting/.test(B.output()), 'the new server said it was waiting for the old one');

  // ---- 3. a frozen holder is taken over after SERVER_LOCK_STALE_MS; when it comes back it stops itself
  B.proc.kill('SIGSTOP');
  const t2 = Date.now();
  const C = await bootServer({ LOG_LEVEL: 'info', SERVER_LOCK_WAIT_MS: '60000', SERVER_LOCK_STALE_MS: '10000' }, { dbUrl: B.dbUrl, dataDir: B.dataDir, waitMs: 70_000 });
  const tookC = Date.now() - t2;
  check(tookC >= 9000 && tookC < 30_000, 'a frozen server\'s lock is taken over once it has been quiet for SERVER_LOCK_STALE_MS (' + tookC + ' ms)');
  check(/server-lock-stale|hadn't been heard from/.test(C.output()), 'the takeover raised an alert naming the quiet server');
  const c = apiClient(C.url); c.setToken(a.token);
  const meC = await c.api('/api/me');
  check(meC.status === 200 && meC.balance === 2 * SOL, 'the player carries on on the server that took over (' + meC.balance + ')');
  B.proc.kill('SIGCONT');
  // the moment it wakes it still has its listener and its timers: a withdrawal asked of it then must not be signed by
  // it while C holds the database; it stays queued and C sends it (security round 262)
  const wOld = await b.api('/api/withdraw', { lamports: SOL / 10 }).catch((e) => ({ error: e.message }));
  const codeB = await exited(B.proc, 25_000);
  check(codeB === 0 || codeB === 1, 'the frozen server, back again, stopped itself instead of running beside the new one (' + codeB + ')');
  check(/server-lock-taken|took over this database while this one had lost/.test(B.output()), 'it said another server had taken over');
  {
    const q = new pg.Client({ connectionString: C.dbUrl }); await q.connect();
    let rows = [];
    try {
      for (let i = 0; i < 40; i++) { rows = (await q.query(`select status, signature from withdrawals`)).rows; if (rows.length && rows.every((r) => ['sent', 'confirmed'].includes(r.status))) break; await sleep(250); }
    } finally { await q.end(); }
    check(!wOld.status || ['queued', 'review'].includes(wOld.status) || wOld.error, 'the taken-over server, just woken, did not sign the withdrawal itself (' + (wOld.status || wOld.error) + ')');
    check(!rows.length || rows.every((r) => ['sent', 'confirmed'].includes(r.status) && r.signature), 'the server holding the database sent it (' + JSON.stringify(rows.map((r) => r.status)) + ')');
    check(!rows.length || /send-not-lock-holder|no longer holds the database/.test(B.output()), 'the old server said why it left it queued');
  }
  const afterW = (await c.api('/api/me')).balance;
  check(await healthy(C.url) && (await holders(C.dbUrl)).length === 1 && (await holders(C.dbUrl))[0].name.includes('pid ' + C.proc.pid), 'the server that took over keeps the lock and keeps serving');

  // ---- 4. a lock connection the database cuts is taken back; the server carries on
  const [held] = await holders(C.dbUrl);
  await terminate(C.dbUrl, held.pid);
  let back = null;
  for (let i = 0; i < 40 && !back; i++) { await sleep(250); const h = await holders(C.dbUrl); if (h.length && h[0].pid !== held.pid) back = h[0]; }
  check(back && back.name.includes('pid ' + C.proc.pid), 'a cut lock connection is taken back on a new one (' + JSON.stringify(back) + ')');
  check(C.proc.exitCode === null && await healthy(C.url), 'and the server carries on');
  const meC2 = await c.api('/api/me');
  check(meC2.status === 200 && meC2.balance === afterW, 'play goes on after it');
  check(/took the database lock back/.test(C.output()), 'it logged that it took the lock back');
  C.proc.kill('SIGTERM');
  check(await exited(C.proc) === 0, 'and still shuts down cleanly');
  check((await holders(C.dbUrl)).length === 0, 'the lock is let go when it stops');

  // ---- 4b. another database on the same Postgres (staging, a copy) has its own server with the same lock number: an
  // advisory lock is per database, so a frozen holder here is still taken over, and the other server is never named
  // or touched (security round 262: pg_locks lists every database, and the other one was named and blocked takeover)
  {
    const lockEnv = { LOG_LEVEL: 'info', SERVER_LOCK_WAIT_MS: '30000', SERVER_LOCK_STALE_MS: '10000' };
    const others = [await bootServer(lockEnv), await bootServer(lockEnv)];
    const F = await bootServer(lockEnv);
    F.proc.kill('SIGSTOP');
    const t3 = Date.now();
    let G = null, why = '';
    try { G = await bootServer(lockEnv, { dbUrl: F.dbUrl, dataDir: F.dataDir, waitMs: 45_000 }); } catch (e) { why = e.message.slice(0, 300); }
    check(G && Date.now() - t3 < 30_000, 'with other databases\' servers on the same Postgres, a frozen holder is still taken over (' + (G ? (Date.now() - t3) + ' ms' : why) + ')');
    check(others.every((o) => o.proc.exitCode === null && !/server-lock-stale|server-lock-taken/.test(o.output())), 'and the other databases\' servers are left alone');
    F.proc.kill('SIGCONT');
    await exited(F.proc, 25_000);
    if (G) { G.proc.kill('SIGTERM'); await exited(G.proc); }
    for (const o of others) { o.proc.kill('SIGTERM'); await exited(o.proc); }
  }

  // ---- 5. settings
  const cfg = (env) => loadConfig({ MOCK_CHAIN: '1', ...env });
  check(cfg({}).CFG.serverLockWaitMs === 30_000 && cfg({}).CFG.serverLockStaleMs === 60_000, 'defaults: wait 30 s, quiet 60 s');
  check(cfg({ SERVER_LOCK_STALE_MS: '5000' }).errors.some((e) => /SERVER_LOCK_STALE_MS/.test(e)), 'a quiet time shorter than a few missed checks is refused');
  check(cfg({ SERVER_LOCK_WAIT_MS: '-1' }).errors.some((e) => /SERVER_LOCK_WAIT_MS/.test(e)), 'a negative wait is refused');
} catch (e) {
  console.error(e);
  check(false, 'threw: ' + e.message);
} finally {
  await stopAll();
}
if (failed()) { console.error('oneserver: FAILED'); process.exit(1); }
console.log('oneserver: all checks passed');
