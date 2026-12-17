// A bet over a fixed cap is turned down without waiting on the bankroll lock (security round 179). Every bet takes one
// lock so its cover check sees every other open bet, and counts what the house owes under it. A bet over MAX_BET,
// Easy's top bet or a flagged account's limit was turned down only after that lock and count: the refusal took nothing
// from the player, so funded wallets could send it over and over and keep every honest run start waiting in line
// (150 wallets with 0.75 SOL each made run starts take 3.7 s at 100,000 accounts). Here a held lock stands in for that
// line: an over-cap bet must still be answered at once, and a bet within the caps still waits its turn.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9;
const timed = async (p, ms) => Promise.race([p.then((r) => ({ r })), new Promise((res) => setTimeout(() => res({ late: true }), ms))]);
try {
  const srv = await bootServer({});
  const easy = (await (await fetch(srv.url + '/api/config')).json()).difficulties.find((d) => d.id === 'easy');
  const c = apiClient(srv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: Math.ceil(easy.maxBet * 2) });
  const db = new pg.Client({ connectionString: srv.dbUrl }); await db.connect();
  await db.query('select pg_advisory_lock(7311001)'); // what a line of other bets looks like to this one
  const over = await timed(c.api('/api/run/start', { difficulty: 0, lamports: easy.maxBet + 1, clientSeed: 'overcap1' }), 3000);
  check(!over.late, 'an Easy bet over the Easy cap is answered while another bet holds the lock');
  check(over.r && over.r.status === 400 && /Maximum bet on Easy is/.test(over.r.error || ''), 'and it is turned down with the cap: ' + JSON.stringify(over.r && [over.r.status, over.r.error]));
  const within = c.api('/api/run/start', { difficulty: 0, lamports: easy.maxBet, clientSeed: 'withincap1' });
  const early = await timed(within, 1500);
  check(early.late, 'a bet within the caps still waits for the lock, so its cover check sees every other open bet');
  await db.query('select pg_advisory_unlock(7311001)');
  const done = await timed(within, 10000);
  check(done.r && done.r.status === 200 && done.r.runId, 'and goes through once the lock is free: ' + JSON.stringify(done.r && [done.r.status, done.r.error]));
  await db.end();
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
console.log(failed() ? 'cap before the lock: FAILED' : 'cap before the lock: all checks passed');
process.exit(failed() ? 1 : 0);
