// A withdrawal request carries a key the page made for that tap. The same key again (a double tap, two at once, or a
// retry after the answer was lost) finds the first withdrawal instead of making a second one.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9;
try {
  const s = await bootServer();
  const c = apiClient(s.url); await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const bal = async () => (await c.api('/api/me')).balance;

  const a = await c.api('/api/withdraw', { lamports: 0.1 * SOL, key: 'tap-0001-aaaa' });
  check(!!a.id && !!a.signature, 'the first request makes a withdrawal: ' + JSON.stringify(a).slice(0, 120));
  const b = await c.api('/api/withdraw', { lamports: 0.1 * SOL, key: 'tap-0001-aaaa' });
  check(b.id === a.id && b.signature === a.signature, 'the same key again returns the same withdrawal');
  check(await bal() === 0.9 * SOL, 'and takes the amount off once');

  // two at once with one key: one withdrawal
  const both = await Promise.all([1, 2, 3].map(() => c.api('/api/withdraw', { lamports: 0.05 * SOL, key: 'tap-0002-bbbb' })));
  check(new Set(both.map((x) => x.id)).size === 1 && both.every((x) => x.id), 'three at once with one key make one withdrawal');
  check(await bal() === 0.85 * SOL, 'and take the amount off once: ' + await bal());

  const other = await c.api('/api/withdraw', { lamports: 0.2 * SOL, key: 'tap-0002-bbbb' });
  check(/another amount/.test(other.error || ''), 'the same key for another amount is refused');
  const odd = await c.api('/api/withdraw', { lamports: 0.1 * SOL, key: 'no' });
  check(/Invalid request key/.test(odd.error || ''), 'a key that is too short is refused');
  const odd2 = await c.api('/api/withdraw', { lamports: 0.1 * SOL, key: 'bad key <x>' });
  check(/Invalid request key/.test(odd2.error || ''), 'a key with odd characters is refused');
  check(await bal() === 0.85 * SOL, 'refused requests take nothing');

  // keys belong to one account: another player's same key is their own withdrawal
  const d = apiClient(s.url); await d.signIn(); await d.api('/api/dev/faucet', { lamports: 1 * SOL });
  const e = await d.api('/api/withdraw', { lamports: 0.1 * SOL, key: 'tap-0001-aaaa' });
  check(!!e.id && e.id !== a.id, 'another account can use the same key for its own withdrawal');

  // no key: works as before, each request its own withdrawal
  const n1 = await c.api('/api/withdraw', { lamports: 0.1 * SOL }), n2 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(n1.id && n2.id && n1.id !== n2.id && await bal() === 0.65 * SOL, 'without a key every request is its own withdrawal');

  // a pause set while a withdrawal is on its way to being sent still stops it: the send reads the pause fresh, on its
  // own connection, not from the server's two-second cache (here the cache still says "not paused")
  const pool = new pg.Pool({ connectionString: s.dbUrl, max: 2 }); pool.on('error', () => {});
  await c.api('/api/withdraw', { lamports: 0.01 * SOL }); // the server has just read the pause: not paused
  await pool.query(`insert into settings (key, value) values ('pause', '{"withdrawals":true}'::jsonb) on conflict (key) do update set value = excluded.value`);
  const pw = await c.api('/api/withdraw', { lamports: 0.02 * SOL, key: 'tap-0003-cccc' });
  const row = (await pool.query(`select status, signature from withdrawals where id = $1`, [pw.id])).rows[0];
  check(row && row.status === 'queued' && !row.signature, 'a withdrawal paused in that moment stays queued, unsigned: ' + JSON.stringify(row));
  await pool.query(`update settings set value = '{"withdrawals":false}'::jsonb where key = 'pause'`);
  let sent = null;
  for (let i = 0; i < 60 && !sent; i++) { await new Promise((r) => setTimeout(r, 250)); const r2 = (await pool.query(`select status from withdrawals where id = $1`, [pw.id])).rows[0]; if (r2.status === 'sent') sent = r2; }
  check(!!sent, 'and is sent once withdrawals resume');
  await pool.end();
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`withdraw key: ${failed()} check(s) failed`); process.exit(1); }
if (process.exitCode) process.exit(1);
console.log('withdraw key: all checks passed');
