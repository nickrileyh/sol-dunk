// A hold at the instant a partner starts a duel (security round 345). Round 341 keeps a held or limited account's
// waiting duel marks out of matching, but round 342 measured a race: a duel start whose snapshot was read just before
// the hold committed could still take the held account's mark (2 of 16 tries). Here an open transaction that is setting
// the hold stands in for that instant: the partner's duel start must not take the mark (it is answered at once, with a
// mark of its own), and once the hold commits the mark stays out of matching. Two players with marks at the same stake
// starting duels at the same moment must both be answered (no deadlock between their two account rows).
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9;
const timed = async (p, ms) => Promise.race([p.then((r) => ({ r })), new Promise((res) => setTimeout(() => res({ late: true }), ms))]);
try {
  const srv = await bootServer({ SHARP_MIN_RUNS: '100000', SHARP_Z_MIN_RUNS: '100000' });
  const stakes = (await apiClient(srv.url).api('/api/duel')).stakes.map((x) => x.stakeLamports);
  const db = new pg.Client({ connectionString: srv.dbUrl }); await db.connect();
  const who = async () => { const c = apiClient(srv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL }); return c; };
  const me = async (c) => c.api('/api/me');
  const mark = async (c, st, s) => { const m = await c.api('/api/duel/start', { clientSeed: 'mark' + s, stakeLamports: st }); await c.api('/api/duel/finish', { runId: m.runId, taps: [0] }); return m; };

  // 1. the hold is being set (row locked, not yet committed) when the partner starts
  const a = await who(), p = await who(), st = stakes[0];
  const aAddr = (await me(a)).address;
  const am = await mark(a, st, 'aaaa1');
  await db.query('begin');
  await db.query('select 1 from users where address = $1 for update', [aAddr]);
  await db.query(`update users set hold = $2::jsonb where address = $1`, [aAddr, JSON.stringify({ reason: 'round 345 test hold', at: Date.now() })]);
  const ps = await timed(p.api('/api/duel/start', { clientSeed: 'partner1', stakeLamports: st }), 3000);
  await db.query('commit');
  check(!ps.late, 'the partner\'s duel start is answered while the hold is being set');
  check(ps.r && !ps.r.rival, 'and it does not take the account\'s mark: ' + JSON.stringify(ps.r && { rival: !!ps.r.rival, error: ps.r.error }));
  const run = (await db.query(`select status from runs where id = $1`, [am.runId])).rows[0];
  check(run && run.status === 'waiting', 'the held account\'s mark is still waiting: ' + (run && run.status));
  // once the hold has committed, nobody else can take it either
  const q = await who();
  const qs = await q.api('/api/duel/start', { clientSeed: 'partner2', stakeLamports: st });
  check(!qs.rival || qs.mark !== am.runId, 'a later duel start doesn\'t take the held mark either');

  // 2. no lock: a mark of an account that's idle and not held is still taken
  const b = await who(), r = await who(), st2 = stakes[1] || stakes[0];
  await mark(b, st2, 'bbbb1');
  const rs = await r.api('/api/duel/start', { clientSeed: 'rival1', stakeLamports: st2 });
  check(rs.rival, 'an ordinary waiting mark is still taken');

  // 3. two players with marks at the same stake start at the same moment: both answered
  const st3 = stakes[2] || stakes[0];
  let ok = 0, err = [];
  for (let k = 0; k < 8; k++) {
    const x = await who(), y = await who();
    await mark(x, st3, 'xx' + k + 'aa'); await mark(y, st3, 'yy' + k + 'aa');
    const [xs, ys] = await Promise.all([x.api('/api/duel/start', { clientSeed: 'xs' + k + 'aaa', stakeLamports: st3 }), y.api('/api/duel/start', { clientSeed: 'ys' + k + 'aaa', stakeLamports: st3 })]);
    for (const z of [xs, ys]) if (z.runId) ok++; else err.push(z.status + ' ' + z.error);
  }
  check(ok === 16, 'every simultaneous duel start is answered: ' + ok + '/16 ' + err.slice(0, 3).join('; '));
  await db.end();
} finally { await stopAll(); }
process.exit(failed() ? 1 : 0);
