// One SOL DUNK server per database. Two servers on one database each run the background jobs (the run sweep, the pot
// payout, the deposit watcher, the withdrawal queue) and keep their own rate limits and caches. An old release left
// running beside a new one is worse: it keeps settling pots, sweeping runs and judging levels by the old code and the
// old rules after the new release has changed the database's layout. So the server holds a Postgres advisory lock on a
// connection of its own for as long as it runs, taken before the migrations:
//
// - A second server on the same database waits for it (up to SERVER_LOCK_WAIT_MS: a deploy that starts the new server
//   while the old one drains), then refuses to start, naming the server that holds it.
// - A holder that's gone (a machine that lost power, a frozen process) can't keep its lock for the hours it takes the
//   database to notice: the holder runs a tiny query on its lock connection every few seconds, and a lock that has had
//   none for SERVER_LOCK_STALE_MS is ended and taken over.
// - A server that loses its lock connection (the database restarting, a network cut) takes the lock back on a new one.
//   If another server has taken it meanwhile, this one stops (onTaken), so there's never two for long.
import pg from 'pg';
import os from 'node:os';
import crypto from 'node:crypto';

// held for the server's whole life on its own connection, so it must be a number no transaction ever locks: it was 7311003
// until withdrawals began taking 7311003 to send one at a time, which would have left every withdrawal waiting forever
export const SERVER_LOCK = 7311090;
const PING_MS = 3_000, RETAKE_MS = 2_000, POLL_MS = 500;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function oneServer(url, log, { waitMs = 30_000, staleMs = 60_000, onTaken = () => {} } = {}) {
  // who holds the lock, as the other server sees it: application_name on the lock connection (63 bytes at most)
  const me = ('soldunk-server ' + os.hostname().slice(0, 24) + ' pid ' + process.pid + ' ' + crypto.randomBytes(3).toString('hex')).slice(0, 63);
  let client = null, stopped = false, retaking = false, ping = null;

  async function connect() {
    const c = new pg.Client({ connectionString: url, application_name: me, keepAlive: true, keepAliveInitialDelayMillis: 5_000, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
    c.on('error', (e) => { if (client === c) lost('connection error', e); });
    c.on('end', () => { if (client === c) lost('connection ended'); });
    await c.connect();
    await c.query('set statement_timeout = 10000; set idle_in_transaction_session_timeout = 0');
    return c;
  }
  // the backend holding the lock: its pid, its name, where from, and how long since it last ran a query
  // only this database's holder: an advisory lock is per database, but pg_locks lists every database on the server, so
  // without the filter a staging server on the same Postgres was named as the holder, or ended as a quiet one when it
  // was frozen, while this database's own frozen holder was never taken over (security round 262)
  async function holderOf(c) {
    const r = await c.query(`select a.pid, a.application_name as name, a.client_addr::text as addr, a.backend_start, a.state,
        extract(epoch from (now() - a.state_change)) * 1000 as quiet_ms
      from pg_locks l join pg_stat_activity a on a.pid = l.pid
      where l.locktype = 'advisory' and l.granted and l.classid = 0 and l.objid = $1 and l.objsubid = 1
        and l.database = (select oid from pg_database where datname = current_database()) limit 1`, [SERVER_LOCK]);
    return r.rows[0] || null;
  }
  const describe = (h) => h ? `"${h.name || 'a connection with no name'}"${h.addr ? ' from ' + h.addr : ''}, connected since ${new Date(h.backend_start).toISOString()}` : 'another connection';
  // one try: take it, or end a holder that has gone quiet (or one of this server's own old connections) and try again
  async function tryTake(c) {
    if ((await c.query('select pg_try_advisory_lock($1) as ok', [SERVER_LOCK])).rows[0].ok) return { ok: true };
    const h = await holderOf(c);
    if (!h) return { ok: false, holder: null }; // let go between the two looks: the next try takes it
    const ours = h.name === me; // our own old connection that the database hasn't noticed is gone
    const quiet = h.state === 'idle' && Number(h.quiet_ms) > staleMs;
    if (ours || quiet) {
      log[ours ? 'warn' : 'error'](ours ? 'ending this server\'s own old lock connection' : 'ending a quiet server\'s lock', { holder: h.name, pid: h.pid, quietMs: Math.round(Number(h.quiet_ms)) });
      if (!ours) log.alert('server-lock-stale', `Another SOL DUNK server held this database (${describe(h)}) but hadn't been heard from for ${Math.round(Number(h.quiet_ms) / 1000)} s, so it was taken to have stopped and this server took over. If that server is in fact still running (a frozen machine that comes back), it will stop itself when it notices.`, { level: 'warn', everyMs: 0 });
      await c.query('select pg_terminate_backend($1)', [h.pid]);
      await sleep(200);
      if ((await c.query('select pg_try_advisory_lock($1) as ok', [SERVER_LOCK])).rows[0].ok) return { ok: true };
    }
    return { ok: false, holder: h };
  }
  function startPing() {
    clearInterval(ping);
    ping = setInterval(() => {
      const c = client;
      if (!c || stopped) return;
      c.query('select 1').catch((e) => { if (client === c) lost('ping failed', e); });
    }, PING_MS);
    ping.unref();
  }
  function lost(why, e) {
    const c = client;
    client = null;
    if (c) c.end().catch(() => {});
    if (stopped) return;
    log.warn('lost the database lock connection; taking the lock back', { why, err: e });
    retake();
  }
  async function retake() {
    if (retaking || stopped) return;
    retaking = true;
    try {
      while (!stopped) {
        let c = null;
        try {
          c = await connect();
          const r = await tryTake(c);
          if (r.ok) { if (stopped) { await c.end().catch(() => {}); return; } client = c; startPing(); log.info('took the database lock back'); return; }
          await c.end().catch(() => {});
          if (r.holder) {
            log.alert('server-lock-taken', `Another SOL DUNK server (${describe(r.holder)}) took over this database while this one had lost its connection to it. Two servers on one database must not run at once, so this one is stopping.`, { level: 'error', everyMs: 0 });
            stopped = true;
            onTaken(r.holder);
            return;
          }
        } catch (err) {
          if (c) await c.end().catch(() => {});
          log.warn('couldn\'t take the database lock back yet', { err });
        }
        await sleep(RETAKE_MS);
      }
    } finally { retaking = false; }
  }

  // at start: a pooler in transaction mode would hand the lock's session to other clients (below), so refuse one
  await noTxPooler(url);
  // then wait for a server still draining, then refuse
  const until = Date.now() + waitMs;
  let c = await connect(), last = null, said = false;
  try {
    for (;;) {
      const r = await tryTake(c);
      if (r.ok) break;
      last = r.holder || last;
      if (!said && last) { log.warn('another server holds this database; waiting for it to stop', { holder: last.name, waitMs }); said = true; }
      if (Date.now() >= until) {
        throw Object.assign(new Error(`Refusing to start: another SOL DUNK server is using this database (${describe(last)}). Two servers on one database would both run the background jobs, and an older release beside a newer one would keep judging play by the old code. Stop that server first, or point this one at its own database. (It waited ${Math.round(waitMs / 1000)} s for it to stop: SERVER_LOCK_WAIT_MS.)`), { serverLock: true });
      }
      await sleep(POLL_MS);
    }
  } catch (e) { await c.end().catch(() => {}); throw e; }
  client = c;
  startPing();
  log.info('holding the database lock', { me });
  return {
    me,
    held: () => !!client,
    // asked inside the transaction that signs a payment: is the lock still this server's, as the database sees it now?
    // A server that froze (or lost its lock connection) and was taken over keeps its timers and its open requests for
    // the moment until it notices, and without this it signed a withdrawal while the new server held the database
    // (security round 262); the payment stays queued and the server holding the lock sends it
    async fence(t) {
      const r = await t.q(`select a.application_name as name from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where l.locktype = 'advisory' and l.granted and l.classid = 0 and l.objid = $1 and l.objsubid = 1
        and l.database = (select oid from pg_database where datname = current_database())`, [SERVER_LOCK]);
      return r.rows.length === 1 && r.rows[0].name === me;
    },
    async release() {
      stopped = true;
      clearInterval(ping);
      const x = client;
      client = null;
      if (x) { await x.query('select pg_advisory_unlock($1)', [SERVER_LOCK]).catch(() => {}); await x.end().catch(() => {}); }
    }
  };
}

// DATABASE_URL through a connection pooler in transaction mode (PgBouncer pool_mode=transaction, a managed database's
// "pooler" address) can't be used (launch prep round 109): the pooler hands each transaction to whichever database
// connection is free, so the session this server's lock is taken on goes back to the pool, its lock still held, and
// another server's queries run on it and take the lock as their own (an advisory lock taken again in its own session
// is granted). Two servers then both run, and the session settings the server makes don't stay either. Directly, two
// connections never share a backend, and one keeps its own: so ask for each one's backend while the other holds a
// transaction open. A session-mode pooler passes (each client keeps its connection); a statement-mode one refuses BEGIN.
export async function noTxPooler(url) {
  const a = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  const b = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000, query_timeout: 10_000 });
  const pid = async (c) => (await c.query('select pg_backend_pid() as p')).rows[0].p;
  let shared = false;
  try {
    await a.connect(); await b.connect();
    for (let i = 0; i < 3 && !shared; i++) {
      const p1 = await pid(a);
      await b.query('begin');
      const p2 = await pid(b), p3 = await pid(a);
      await b.query('rollback');
      shared = p2 === p1 || p3 !== p1;
    }
  } finally { await a.end().catch(() => {}); await b.end().catch(() => {}); }
  if (shared) throw Object.assign(new Error('Refusing to start: DATABASE_URL goes through a connection pooler in transaction mode (PgBouncer pool_mode=transaction, or a managed database\'s "pooler" address): two connections were given the same database session. The server holds a lock on its own session so that only one server runs on a database, and behind such a pooler that lock goes to whichever client comes next. Use the database\'s direct address (or a pooler in session mode).'), { serverLock: true, pooler: true });
}
