// The ledger and the audit log are add-only (security round 624, migration 16). The app's role owns its tables, so a
// bug that let SQL through, or anyone running code as the app, could rewrite a balance's history or wipe the record of
// who did what. No code changes or removes a row of either, and now the database refuses to. The owner could still
// switch a trigger off, so the books watch alerts while one is off.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', BOOKS_CHECK_MS: '1000' });
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 0.1 * SOL });
  const err = (q) => pool.query(q).then(() => null, (e) => e.message);
  check((await pool.query(`select count(*)::int as n from ledger where address = $1`, [address])).rows[0].n >= 1, 'the faucet wrote a ledger line, as every balance change does');
  await pool.query(`insert into audit (actor, action, target) values ('test', 'test.row', $1)`, [address]); // adding is allowed
  for (const t of ['ledger', 'audit']) {
    check(/is add-only/.test(await err(`update ${t} set created_at = now() where true`) || ''), `a row of the ${t} can't be changed`);
    check(/is add-only/.test(await err(`delete from ${t} where true`) || ''), `nor removed`);
    check(/is add-only/.test(await err(`truncate ${t}`) || ''), `nor the ${t} emptied`);
  }
  check((await pool.query(`select count(*)::int as n from ledger where address = $1`, [address])).rows[0].n >= 1, 'and the ledger line is still there');
  check((await c.api('/api/dev/faucet', { lamports: 0.1 * SOL })).balance === 0.2 * SOL || (await c.api('/api/me')).balance === 0.2 * SOL, 'adding lines goes on as before');
  await wait(2500);
  check(!/add-only guard is off/.test(s.output()), 'with the guards on, no alert');
  await pool.query(`alter table ledger disable trigger ledger_add_only`);
  await wait(2500);
  check(/add-only guard is off or missing \(ledger_add_only\)/.test(s.output()), 'a guard switched off is alerted within the books check');
  await pool.query(`alter table ledger enable trigger ledger_add_only`);
  // a trigger set to fire only for replication never fires for the app's own statements (security round 747): it
  // counts as off
  await wait(2500);
  const seen = s.output().length;
  await pool.query(`alter table audit enable replica trigger audit_add_only`);
  check(!/is add-only/.test(await err(`delete from audit where action = 'test.row'`) || ''), 'set to fire only for replication, the guard stops nothing');
  await wait(2500);
  check(/add-only guard is off or missing \(audit_add_only\)/.test(s.output().slice(seen)), 'and that is alerted too');
  await pool.query(`alter table audit enable trigger audit_add_only`);
  await pool.end();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) console.log(`add-only: ${failed()} check(s) failed`); else console.log('add-only: all checks passed');
process.exit(failed() || process.exitCode ? 1 : 0);
