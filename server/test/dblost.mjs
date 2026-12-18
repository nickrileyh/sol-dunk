// The database dropping out under the server: a managed database failing over to its standby or restarting for
// maintenance, or the network between them failing. Before, a request on a connection the database had gone silent on
// hung for many minutes (no answer and no reset), holding a pooled connection until the pool ran out, and every other
// loss answered "Server error", which the page doesn't ask again. Now the server waits a set time for any answer,
// throws a dead connection away, runs a transaction again on a fresh connection when the loss came before the commit,
// answers "busy, nothing was changed" when it still can't, and says plainly when a commit's answer was lost.
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed, testPostgres } from './lib/harness.mjs';
import { dbGate } from './lib/dbgate.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fly = (seed, L, salt) => {
  const st = E.createState(E.generateLevel(seed, 0, L)), bot = B.createBot('perfect', E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, result: st.result };
};
const timed = async (p) => { const t0 = Date.now(); const r = await p; r.ms = Date.now() - t0; return r; };

try {
  const real = await (await testPostgres()).createDb('dblost' + process.pid);
  const g = await dbGate(real);
  const srv = await bootServer({ DB_STATEMENT_MS: '2000', DB_LOCK_MS: '1000', DB_WAIT_MS: '2000', DB_POOL_MAX: '4', DB_LOST_ALERT: '3', LOG_LEVEL: 'warn' }, { dbUrl: g.url });
  const db = new pg.Client({ connectionString: real }); db.on('error', () => {}); await db.connect();
  const c = apiClient(srv.url); const { address } = await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2 * SOL });
  const bal = async () => (await c.api('/api/me')).balance;
  const books = async () => (await db.query(`select count(*)::int as n from users u left join (select address, sum(delta) as s from ledger group by address) l
    on l.address = u.address where u.balance <> coalesce(l.s, 0)`)).rows[0].n;

  // a run whose first level the perfect bot clears, kept at its checkpoint for the next level
  let run, p1;
  for (let k = 0; ; k++) {
    run = await c.api('/api/run/start', { difficulty: 0, lamports: 50_000_000, clientSeed: 'dblostrun' + k });
    p1 = fly(run.levelSeed, 1, 'a' + k);
    if (p1.result === 'clear') break;
    await c.api('/api/run/level', { runId: run.runId, level: 1, taps: p1.taps });
  }
  check(!!run.runId, 'a run started');

  // 1. every connection cut at once (a failover that resets them): the next request runs again on a fresh connection
  g.set('reset');
  const l1 = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: p1.taps });
  check(l1.status === 'checkpoint', 'right after every connection was cut, the level is played as usual: ' + l1.status + ' ' + (l1.error || ''));
  const me1 = await c.api('/api/me');
  check(me1.status === 200 && typeof me1.balance === 'number', 'and the account reads as usual');

  // 2. the database refusing connections (restarting): a quick "busy, nothing was changed", never "Server error"
  const b0 = await bal();
  g.set('refuse');
  const refused = [];
  for (let i = 0; i < 4; i++) refused.push(await timed(c.api('/api/me')));
  const cont = await timed(c.api('/api/run/continue', { runId: run.runId, from: 1 }));
  check(refused.every((r) => r.status === 503 && r.code === 'busy' && /Nothing was changed/.test(r.error)), 'while the database is down a request answers busy, nothing was changed: ' + JSON.stringify(refused.map((r) => [r.status, r.code, r.error])));
  check(refused.every((r) => r.ms < 4000) && cont.ms < 4000, 'and quickly (tried again on a fresh connection, then gave up): ' + refused.map((r) => r.ms).join(', ') + ', ' + cont.ms + ' ms');
  check(cont.status === 503 && cont.code === 'busy', 'Continue too: ' + cont.status + ' ' + cont.code);
  const hz = await fetch(srv.url + '/healthz'), rz = await timed(fetch(srv.url + '/readyz').then(async (r) => ({ status: r.status })));
  check(hz.status === 200 && rz.status === 503 && rz.ms < 5000, 'the process stays up (healthz 200) while readyz says not ready, so a load balancer stops sending players: ' + hz.status + ' ' + rz.status + ' in ' + rz.ms + ' ms');
  // the page asks again on a busy answer: once the database is back, Continue opens level 2
  setTimeout(() => g.set('open'), 1500);
  let n2 = null;
  for (let i = 0; i < 20; i++) { n2 = await c.api('/api/run/continue', { runId: run.runId, from: 1 }); if (n2.status !== 503) break; await sleep(500); }
  check(n2 && n2.level === 2, 'asked again once the database is back, Continue opens level 2: ' + JSON.stringify(n2 && [n2.status, n2.level, n2.error]));
  check((await bal()) === b0 && (await books()) === 0, 'nothing was taken or paid twice, and every balance matches its ledger');

  // 3. the database's address gone silent (no reset): a request ends after the server's own wait, not minutes
  const seed2 = n2.levelSeed, p2 = fly(seed2, 2, 'b');
  g.set('hang');
  const hung = await Promise.all(Array.from({ length: 6 }, () => timed(c.api('/api/me'))));
  check(hung.every((r) => r.status === 503 && r.code === 'busy'), 'six requests (more than the 4 pooled connections) on a silent database answer busy: ' + JSON.stringify(hung.map((r) => [r.status, r.code])));
  check(hung.every((r) => r.ms < 12_000), 'each within the server’s own wait (the query limit plus 5 s, then a connection attempt): ' + hung.map((r) => r.ms).join(', ') + ' ms');
  g.set('open'); // new connections pass again; the ones that hung stay dead
  // as a load balancer does, send players again once /readyz answers: connections the server's own background jobs began
  // while the database was silent hold a pooled slot until their connect limit (DB_WAIT_MS, 2 s here) runs out, and ten
  // requests fired into that moment waited it out too (one full run in several saw 3 of 10 answer busy)
  const back = Date.now(); let ready = 0;
  while (Date.now() - back < 10_000) { if ((await fetch(srv.url + '/readyz')).status === 200) { ready = Date.now() - back; break; } await sleep(100); }
  check(ready > 0 && ready < 4000, 'readyz says ready again within the pool\'s wait (2 s) and a little more: ' + (ready || 'not in 10 s') + ' ms');
  const after = await Promise.all(Array.from({ length: 10 }, () => timed(c.api('/api/me'))));
  check(after.every((r) => r.status === 200) && after.every((r) => r.ms < 3000), 'once it answers again, ten requests at once all work at once: the dead connections were thrown away, not handed out again: ' + after.map((r) => r.status + '/' + r.ms).join(', '));

  // 4. the connection cut just after the database committed a level, before its answer came back
  const b1 = await bal();
  const armed = g.arm('after', 'run_taps');
  const u1 = await c.api('/api/run/level', { runId: run.runId, level: 2, taps: p2.taps });
  check(armed.hit && u1.status === 503 && u1.code === 'unsure' && /can’t tell yet whether it went through/.test(u1.error), 'a commit whose answer was lost says it can’t tell, not busy: ' + JSON.stringify([armed.hit, u1.status, u1.code, u1.error]));
  const u2 = await c.api('/api/run/level', { runId: run.runId, level: 2, taps: p2.taps });
  check(u2.again === true && (u2.status === 'checkpoint' || u2.status === 'bust'), 'asked again (as the page does), it gets the answer that was saved: ' + JSON.stringify([u2.status, u2.again, u2.error]));
  check((await bal()) === b1 + (u2.payoutLamports || 0) && (await books()) === 0, 'the level was played once and the books match');

  if (u2.status === 'checkpoint') await c.api('/api/run/cashout', { runId: run.runId });

  // 5. the connection cut before the commit got there: it didn't happen, and asking again plays it
  let run2, q1;
  for (let k = 0; ; k++) {
    run2 = await c.api('/api/run/start', { difficulty: 0, lamports: 50_000_000, clientSeed: 'dblosttwo' + k });
    q1 = fly(run2.levelSeed, 1, 'c' + k);
    if (q1.result === 'clear') break;
    await c.api('/api/run/level', { runId: run2.runId, level: 1, taps: q1.taps });
  }
  const armed2 = g.arm('before', 'run_taps');
  const v1 = await c.api('/api/run/level', { runId: run2.runId, level: 1, taps: q1.taps });
  check(armed2.hit && v1.status === 503 && v1.code === 'unsure', 'a commit cut before it arrived also says it can’t tell (the server can’t know): ' + JSON.stringify([armed2.hit, v1.status, v1.code]));
  const v2 = await c.api('/api/run/level', { runId: run2.runId, level: 1, taps: q1.taps });
  check(v2.status === 'checkpoint' && !v2.again, 'asked again, the level is played then, once: ' + JSON.stringify([v2.status, v2.again, v2.error]));
  const co = await c.api('/api/run/cashout', { runId: run2.runId });
  check(co.payoutLamports > 0 && (await books()) === 0, 'cashed out, and every balance matches its ledger');

  // the operator hears about it, as its own alert, not as a slow query
  await sleep(300);
  const out = srv.output();
  check(/db-lost/.test(out) && /lost its connection to the database/.test(out), 'the operator gets a "lost its connection to the database" alert');
  check(!/"msg":"request failed"/.test(out), 'no request ended as "Server error"');
  // the background jobs carry on by themselves
  await sleep(6000);
  const alive = (await db.query(`select value from settings where key = 'alive'`)).rows[0];
  check(alive && Date.now() - Number(alive.value) < 8000, 'the background jobs run again by themselves (the alive mark is fresh)');
  await db.end(); g.close();
} catch (e) { console.error(e); check(false, 'threw: ' + e.message); }
await stopAll();
if (failed()) { console.log('dblost: FAILED'); process.exit(1); }
console.log('dblost: all checks passed');
process.exit(failed() ? 1 : 0);
