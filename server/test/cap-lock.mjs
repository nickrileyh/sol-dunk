// A bet over a fixed cap is turned down without waiting on the bankroll lock (security round 179). Every bet takes one
// lock so its cover check sees every other open bet, and counts what the house owes under it. A bet over MAX_BET,
// Easy's top bet or a flagged account's limit was turned down only after that lock and count: the refusal took nothing
// from the player, so funded wallets could send it over and over and keep every honest run start waiting in line
// (150 wallets with 0.75 SOL each made run starts take 3.7 s at 100,000 accounts). Here a held lock stands in for that
// line: an over-cap bet must still be answered at once, and a bet within the caps still waits its turn. Round 181: the
// same for a bet over the top bet the house can take right now (its free bankroll), read from the shared bankroll reading.
// Round 182: and for a special level whose prize the house can't cover right now.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9;
const timed = async (p, ms) => Promise.race([p.then((r) => ({ r })), new Promise((res) => setTimeout(() => res({ late: true }), ms))]);
try {
  const srv = await bootServer({ MOCK_RESERVE_LAMPORTS: String(200 * SOL), SPECIAL_ENTRY_LAMPORTS: String(0.01 * SOL) }); // a 200 SOL house: Hard's top bet right now is 0.01 SOL, under the fixed 0.05 SOL
  const easy = (await (await fetch(srv.url + '/api/config')).json()).difficulties.find((d) => d.id === 'easy');
  const c = apiClient(srv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const db = new pg.Client({ connectionString: srv.dbUrl }); await db.connect();
  await db.query('select pg_advisory_lock(7311001)'); // what a line of other bets looks like to this one
  const over = await timed(c.api('/api/run/start', { difficulty: 0, lamports: 0.5 * SOL + 1, clientSeed: 'overcap1' }), 3000);
  check(!over.late, 'an Easy bet over the Easy cap is answered while another bet holds the lock');
  check(over.r && over.r.status === 400 && /Maximum bet on Easy is/.test(over.r.error || ''), 'and it is turned down with the cap: ' + JSON.stringify(over.r && [over.r.status, over.r.error]));
  // the top bet the house can take right now (round 181): over it, a Hard bet is turned down before the lock too
  const hard = (await (await fetch(srv.url + '/api/config')).json()).difficulties.find((d) => d.id === 'hard');
  check(hard.maxBet * 1.2 < 0.05 * SOL, '(Hard\'s top bet right now is well under the fixed 0.05 SOL: ' + hard.maxBet / SOL + ')');
  const now = await timed(c.api('/api/run/start', { difficulty: 1, lamports: Math.floor(hard.maxBet * 1.2), clientSeed: 'overnow1' }), 3000);
  check(!now.late, 'a Hard bet over the top bet the house can take right now is answered while another bet holds the lock');
  check(now.r && now.r.status === 400 && /Maximum bet on Hard is .* SOL right now/.test(now.r.error || ''), 'and it is turned down with that top bet: ' + JSON.stringify(now.r && [now.r.status, now.r.error]));
  const within = c.api('/api/run/start', { difficulty: 0, lamports: Math.floor(easy.maxBet / 2), clientSeed: 'withincap1' });
  const early = await timed(within, 1500);
  check(early.late, 'a bet within the caps still waits for the lock, so its cover check sees every other open bet');
  await db.query('select pg_advisory_unlock(7311001)');
  const done = await timed(within, 10000);
  check(done.r && done.r.status === 200 && done.r.runId, 'and goes through once the lock is free: ' + JSON.stringify(done.r && [done.r.status, done.r.error]));
  // a special whose prize is over what the house can cover right now (round 182): players' balances are owed too, so a
  // big balance elsewhere leaves the house nothing free. The specials open after 0.1 SOL of regular runs.
  const S = apiClient(srv.url); await S.signIn(); await S.api('/api/dev/faucet', { lamports: 1 * SOL });
  for (const [i, bet] of [[1, 0.06 * SOL], [2, 0.05 * SOL]]) {
    const r = await S.api('/api/run/start', { difficulty: 0, lamports: bet, clientSeed: 'unlock' + i });
    check(r.status === 200, 'a regular run towards the specials: ' + JSON.stringify([r.status, r.error]));
    await db.query("update runs set status = 'lost' where status = 'playing' and id = $1", [r.runId]);
  }
  const B = apiClient(srv.url); await B.signIn(); await B.api('/api/dev/faucet', { lamports: 1000 * SOL });
  await new Promise((res) => setTimeout(res, 11_000)); // the shared bankroll reading is at most 10 s old
  await db.query('select pg_advisory_lock(7311001)');
  const sp = await timed(S.api('/api/special/start', { clientSeed: 'spnow1', slot: 0 }), 3000);
  check(!sp.late, 'a special whose prize the house can\'t cover right now is answered while another bet holds the lock');
  check(sp.r && sp.r.status === 400, 'and it is turned down: ' + JSON.stringify(sp.r && [sp.r.status, sp.r.error]));
  await db.query('select pg_advisory_unlock(7311001)');
  await db.end();
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'cap before the lock: FAILED' : 'cap before the lock: all checks passed');
process.exit(failed() ? 1 : 0);
