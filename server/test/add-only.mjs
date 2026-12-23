// The ledger and the audit log are add-only (security round 624, migration 16). The app's role owns its tables, so a
// bug that let SQL through, or anyone running code as the app, could rewrite a balance's history or wipe the record of
// who did what. No code changes or removes a row of either, and now the database refuses to. The owner could still
// switch a trigger off, so the books watch alerts while one is off.
import pg from 'pg';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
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
  check(/add-only guard is off, missing or changed \(ledger_add_only\)/.test(s.output()), 'a guard switched off is alerted within the books check');
  await pool.query(`alter table ledger enable trigger ledger_add_only`);
  // a trigger set to fire only for replication never fires for the app's own statements (security round 747): it
  // counts as off
  await wait(2500);
  const seen = s.output().length;
  await pool.query(`alter table audit enable replica trigger audit_add_only`);
  check(!/is add-only/.test(await err(`delete from audit where action = 'test.row'`) || ''), 'set to fire only for replication, the guard stops nothing');
  await wait(2500);
  check(/add-only guard is off, missing or changed \(audit_add_only\)/.test(s.output().slice(seen)), 'and that is alerted too');
  await pool.query(`alter table audit enable trigger audit_add_only`);
  // the function replaced by one that lets changes through, or a trigger of the same name on another function, still
  // reads as switched on: it counts as changed (security round 749)
  const fn = (await pool.query(`select pg_get_functiondef('soldunk_add_only'::regproc) as d`)).rows[0].d;
  await wait(2500);
  let mark = s.output().length;
  await pool.query(`create or replace function soldunk_add_only() returns trigger language plpgsql as $$ begin if tg_op = 'TRUNCATE' then return null; end if; return old; end $$`);
  check(!/is add-only/.test(await err(`delete from audit where action = 'test.none'`) || ''), 'a replaced function stops nothing');
  await wait(2500);
  check(/add-only guard is off, missing or changed \(ledger_add_only, ledger_no_truncate, audit_add_only, audit_no_truncate\)/.test(s.output().slice(mark)), 'a replaced function is alerted for all four');
  await pool.query(fn);
  await pool.query(`create function soldunk_let_through() returns trigger language plpgsql as $$ begin return old; end $$`);
  await pool.query(`drop trigger ledger_add_only on ledger; create trigger ledger_add_only before update or delete on ledger for each row execute function soldunk_let_through()`);
  await wait(2500); mark = s.output().length; await wait(2500);
  check(/add-only guard is off, missing or changed \(ledger_add_only\)/.test(s.output().slice(mark)), 'a trigger of the same name on another function is alerted');
  await pool.end();

  // with the network not answering, the books check's bankroll reading fails every time: the add-only check runs
  // before it and on its own, so a guard switched off then is still noticed (security round 752)
  { const house = Keypair.generate(), cold = Keypair.generate();
    const d = await bootServer({ LOG_LEVEL: 'warn', BOOKS_CHECK_MS: '1000', MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: 'http://127.0.0.1:9/', RPC_TIMEOUT_MS: '1000',
      HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(), WATCH_DEPOSITS: '0', ADMIN_TOKEN: 'z'.repeat(40) });
    const dp = new pg.Pool({ connectionString: d.dbUrl }); dp.on('error', () => {});
    await dp.query(`alter table ledger disable trigger ledger_add_only`);
    await wait(9000);
    check(/books check failed/.test(d.output()) && /add-only guard is off, missing or changed \(ledger_add_only\)/.test(d.output()), 'with the network down and the books check failing, a guard switched off is still alerted');
    await dp.end(); }
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) console.log(`add-only: ${failed()} check(s) failed`); else console.log('add-only: all checks passed');
process.exit(failed() || process.exitCode ? 1 : 0);
