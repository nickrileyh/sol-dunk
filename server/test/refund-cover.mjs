// Security round 198: a bet called off because the game was updated mid-run (its bet returned in full) gave its cover
// back to the house in the database at once, but not in the shared bankroll reading the run start checks first (round
// 182; read again after every bet and every run that ends, otherwise kept up to 10 s). So for up to 10 s after the
// refund, the top bet shown and taken stayed as if the refunded run still held its cover: another player's bet that now
// fits was turned down with "Maximum bet ... right now". The refund now drops the reading, as every other end of a run does.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, OLD = '0ld0ld0ld0ld';
try {
  const srv = await bootServer({ MOCK_RESERVE_LAMPORTS: String(200 * SOL), LOG_LEVEL: 'warn' });
  const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
  const mk = async () => { const c = apiClient(srv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL }); return c; };
  const P = await mk(), Q = await mk();
  const hardMax = async () => (await P.api('/api/config')).difficulties.find((d) => d.id !== 'easy').maxBet;
  const hard = (await P.api('/api/config')).difficulties.find((d) => d.id !== 'easy').index;

  const m0 = await hardMax();
  check(m0 >= 1_000_000, 'Hard takes bets at a 200 SOL house: ' + m0);
  const p = await P.api('/api/run/start', { difficulty: hard, lamports: m0, clientSeed: 'refundcoverP' });
  check(!!p.runId, 'a player bets Hard\'s top bet: ' + (p.error || ''));
  const q1 = await Q.api('/api/run/start', { difficulty: hard, lamports: m0, clientSeed: 'refundcoverQ1' });
  check(q1.status === 400 && /Maximum bet/.test(q1.error || ''), 'with its cover held, the same bet from another player is over the top bet: ' + (q1.error || q1.status));

  // the run was begun under another release: its next level is refused and its bet comes back
  await db.query(`update runs set doc = jsonb_set(doc, '{rules}', '"${OLD}"') where id = $1`, [p.runId]);
  const lv = await P.api('/api/run/level', { runId: p.runId, level: 1, taps: [0] });
  check(lv.status === 400 && /Your bet was returned/.test(lv.error || ''), 'after an update the run is called off and its bet returned: ' + (lv.error || lv.status));

  // at once, not 10 s later: the cover is the house's again
  const q2 = await Q.api('/api/run/start', { difficulty: hard, lamports: m0, clientSeed: 'refundcoverQ2' });
  check(!!q2.runId, 'right after the refund the other player\'s bet is taken: ' + (q2.error || 'taken'));
  await db.end();
} catch (e) {
  check(false, 'test crashed: ' + (e && e.stack || e));
} finally {
  await stopAll();
}
console.log(failed() ? `refund cover: ${failed()} FAILED` : 'refund cover: all checks passed');
process.exit(failed() ? 1 : 0);
