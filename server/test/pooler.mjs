// A server whose DATABASE_URL goes through a connection pooler in transaction mode refuses to start (launch prep
// round 109). Managed databases often hand out a "pooler" address (PgBouncer in transaction mode) beside the direct
// one. Behind it, each transaction runs on whichever database connection is free, so the session the server takes its
// one-server lock on goes back to the pool with the lock still held: the next server's lock query lands on that session
// and is granted (a session can take its own lock again), and two servers run on one database, each running the
// withdrawal queue, the pot payout and the run sweep. The launch checklist only asked the operator to avoid it.
// Uses a stand-in pooler (test/lib/txpooler.mjs) in front of the test database.
import { bootServer, testPostgres, stopAll, check, failed } from './lib/harness.mjs';
import { txPooler } from './lib/txpooler.mjs';

let P = null;
try {
  const pgs = await testPostgres();
  const direct = await pgs.createDb('pooler_' + process.pid);
  const boot = async (url, env = {}) => { try { return { srv: await bootServer({ SERVER_LOCK_WAIT_MS: '4000', ...env }, { dbUrl: url }) }; } catch (e) { return { err: String(e.message) }; } };
  for (const lifo of [true, false]) {
    const how = lifo ? 'a pooler that hands out the connection freed last (PgBouncer\'s default)' : 'a pooler that takes its connections in turn';
    P = await txPooler(direct, { size: 3, lifo });
    const a = await boot(P.url);
    check(!!a.err && /pooler in transaction mode/.test(a.err), how + ': the server refuses to start, saying why: ' + (a.err ? a.err.split('\n').find((l) => /Refusing|pooler/.test(l)) || a.err.slice(-200) : 'it started'));
    if (a.srv) {
      // the old code started; show what that costs: a second server through the same pooler starts beside it
      const b = await boot(P.url);
      check(!b.srv, how + ': a second server doesn\'t start beside the first: ' + (b.srv ? 'both are running' : 'refused: ' + b.err.slice(-160)));
      a.srv.kill(); if (b.srv) b.srv.kill();
    }
    await P.close(); P = null;
  }
  const d = await boot(direct);
  check(!!d.srv, 'the same database at its direct address starts as before: ' + (d.err || 'ok').slice(-200));
  if (d.srv) {
    const r = await fetch(d.srv.url + '/healthz');
    check(r.status === 200, 'and answers');
    d.srv.kill();
  }
} catch (e) {
  console.error(e);
  check(false, 'pooler test threw: ' + (e && e.message));
} finally {
  if (P) await P.close();
  await stopAll();
}
if (failed()) { console.log(`\npooler: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('\npooler: all checks passed');
process.exit(failed() ? 1 : 0);
