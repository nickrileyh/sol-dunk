// The daily withdrawal limits are what hold a bot that gets past the new-account review to a few SOL a day (security
// round 123). They counted the UTC day: a bot took the whole day's limit at 23:59 and the whole of the next at 00:00,
// twice the limit in two minutes, and the total (the circuit breaker) let through all of a burst of withdrawals by
// different players at the same moment, each seeing room under it. Now both count the last 24 hours, and withdrawals
// take turns while the total is checked.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9;
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', WITHDRAW_DAY_USER_LAMPORTS: String(1 * SOL), WITHDRAW_DAY_TOTAL_LAMPORTS: String(2 * SOL),
    WITHDRAW_REVIEW_LAMPORTS: String(10 * SOL) });
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const player = async (n) => { const c = apiClient(s.url); const { address } = await c.signIn(); await c.api('/api/dev/faucet', { lamports: n }); return { c, address }; };
  const status = async (id) => (await pool.query('select status from withdrawals where id = $1', [id])).rows[0]?.status;
  const sent = (st) => ['queued', 'sending', 'sent'].includes(st);
  // just before midnight UTC by the calendar: earlier today, and still inside the last 24 hours
  const lastNight = new Date(new Date().setUTCHours(0, 0, 0, 0) - 60_000);

  // ---- one player across midnight
  const a = await player(3 * SOL);
  const w1 = await a.c.api('/api/withdraw', { lamports: 0.9 * SOL });
  check(sent(w1.status), 'a withdrawal under the player\'s limit goes out at once: ' + w1.status);
  await pool.query('update withdrawals set created_at = $1 where id = $2', [lastNight, w1.id]);
  const w2 = await a.c.api('/api/withdraw', { lamports: 0.9 * SOL });
  check(w2.status === 'review' && await status(w2.id) === 'review', 'one a minute after midnight still counts the one before it, and waits for review (by the calendar it went out: twice the limit): ' + w2.status);
  const why = (await pool.query('select reason from withdrawals where id = $1', [w2.id])).rows[0]?.reason || '';
  check(/over the daily limit/.test(why), 'the reason given is the daily limit: ' + why);
  await pool.query(`update withdrawals set created_at = now() - interval '25 hours' where id = $1`, [w1.id]);
  const w3 = await a.c.api('/api/withdraw', { lamports: 0.9 * SOL });
  check(sent(w3.status), 'once it is more than 24 hours old, the limit is free again: ' + w3.status);
  await pool.query(`update withdrawals set created_at = now() - interval '25 hours' where address = $1`, [a.address]);

  // ---- many players at the same moment, against the 2 SOL total
  const many = await Promise.all(Array.from({ length: 8 }, () => player(1 * SOL)));
  const res = await Promise.all(many.map((p) => p.c.api('/api/withdraw', { lamports: 0.4 * SOL })));
  const out = (await Promise.all(res.map((r) => status(r.id)))).filter(sent).length;
  check(res.every((r) => r.id) && out === 5, `eight 0.4 SOL withdrawals at once: exactly five fit under the 2 SOL total, the rest wait (${out} went out)`);
  const auto = Number((await pool.query(`select coalesce(sum(lamports), 0) as s from withdrawals where auto and created_at > now() - interval '24 hours'`)).rows[0].s);
  check(auto <= 2 * SOL, 'automatic withdrawals in the last 24 hours stay within the total: ' + auto / SOL);
  await new Promise((r) => setTimeout(r, 300));
  check(/their limit of 2 SOL in 24 hours/.test(s.output()), 'the circuit-breaker alert says 24 hours');
  // across midnight for the total too
  await pool.query(`update withdrawals set created_at = $1 where auto and created_at > now() - interval '24 hours'`, [lastNight]);
  const late = await player(1 * SOL);
  const w4 = await late.c.api('/api/withdraw', { lamports: 0.4 * SOL });
  check(w4.status === 'review', 'after midnight the total still counts last night\'s withdrawals: ' + w4.status);
  await pool.end();
} finally {
  await stopAll();
}
if (failed()) { console.log(`${failed()} check(s) failed`); process.exit(1); }
console.log('daily withdrawal limits: all checks passed');
