// A rollback. A deploy goes wrong and the operator starts the release before it again, on the same database, which the
// newer release has already migrated. The older code doesn't know the newer tables and columns: before, it started
// and carried on without them, with nothing said (a moved wallet, a count of what's owed, a hold kept there), paying by
// its older rules. Now it refuses to start, naming the database's schema version and its own, unless the operator has
// checked the newer release's migrations and names that version in SCHEMA_AHEAD_OK; a different number (a stale
// setting left from an earlier rollback) still refuses. Players' SOL and the ledger are untouched either way.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9;
const exited = (proc, ms = 15_000) => new Promise((r) => { if (proc.exitCode !== null) return r(proc.exitCode); proc.on('exit', (c) => r(c)); setTimeout(() => r('still running'), ms).unref(); });
const sql = async (dbUrl, text, args = []) => { const c = new pg.Client({ connectionString: dbUrl }); await c.connect(); try { return (await c.query(text, args)).rows; } finally { await c.end(); } };

try {
  // ---- a release plays, then stops (the deploy of a newer one)
  const A = await bootServer({ LOG_LEVEL: 'info' });
  const p = apiClient(A.url); const { address } = await p.signIn();
  const fau = await p.api('/api/dev/faucet', { lamports: 2 * SOL });
  check(fau.status === 200, 'the first release takes play (' + fau.status + ')');
  const known = (await sql(A.dbUrl, 'select max(v)::int as v from schema_migrations'))[0].v;
  check(known > 0, 'it migrated the database (schema ' + known + ')');
  A.proc.kill('SIGTERM'); await exited(A.proc);
  const before = await sql(A.dbUrl, 'select balance::text as b from users where address = $1', [address]);
  const ledger = (await sql(A.dbUrl, 'select count(*)::int as n from ledger'))[0].n;

  // ---- the newer release migrated two steps past what this one knows
  const ahead = known + 2;
  await sql(A.dbUrl, 'insert into schema_migrations (v) values ($1), ($2)', [known + 1, ahead]);

  // ---- 1. this (older) release refuses to start on it
  let err = '';
  try { await bootServer({ LOG_LEVEL: 'info' }, { dbUrl: A.dbUrl, dataDir: A.dataDir }); } catch (e) { err = String(e.message); }
  check(/Refusing to start: this database was set up by a newer release/.test(err), 'an older release refuses to start on a database a newer one set up (' + err.slice(0, 200) + ')');
  check(err.includes('schema version ' + ahead) && err.includes('knows up to ' + known), 'it names the database\'s schema version and its own');
  check(err.includes('SCHEMA_AHEAD_OK=' + ahead), 'it says how to start anyway, after checking: SCHEMA_AHEAD_OK=' + ahead);
  check(!/SOL DUNK server on|listening/i.test(err.replace(/Refusing[\s\S]*/, '')), 'it refused before listening');

  // ---- 2. a stale or wrong number still refuses
  err = '';
  try { await bootServer({ LOG_LEVEL: 'info', SCHEMA_AHEAD_OK: String(known + 1) }, { dbUrl: A.dbUrl, dataDir: A.dataDir }); } catch (e) { err = String(e.message); }
  check(/Refusing to start: this database was set up by a newer release/.test(err), 'SCHEMA_AHEAD_OK naming another version still refuses (' + err.slice(0, 120) + ')');

  // ---- 3. naming the database's version lets it start, said loudly, with the player's SOL as it was
  let B = null;
  try { B = await bootServer({ LOG_LEVEL: 'info', SCHEMA_AHEAD_OK: String(ahead) }, { dbUrl: A.dbUrl, dataDir: A.dataDir }); } catch (e) { err = String(e.message); }
  check(!!B, 'with SCHEMA_AHEAD_OK=' + ahead + ' the older release starts (' + (B ? 'ok' : err.slice(0, 200)) + ')');
  if (B) {
    check(/older release on a database set up by a newer one/.test(B.output()), 'and logs that it is running on a newer database');
    const q = apiClient(B.url); await q.signIn(p.kp);
    const st = await q.api('/api/me');
    check(st.status === 200, 'the player signs in again (' + st.status + ')');
    const after = await sql(A.dbUrl, 'select balance::text as b from users where address = $1', [address]);
    check(before[0] && after[0] && before[0].b === after[0].b, 'the balance is untouched (' + (after[0] && after[0].b) + ')');
    const v = (await sql(A.dbUrl, 'select max(v)::int as v from schema_migrations'))[0].v;
    check(v === ahead, 'the database keeps the newer release\'s schema version');
    B.proc.kill('SIGTERM'); await exited(B.proc);
  }
  check((await sql(A.dbUrl, 'select count(*)::int as n from ledger'))[0].n >= ledger, 'no ledger line was lost');

  // ---- 4. the newer release's own rows gone (it was never deployed after all): the older one starts as usual
  await sql(A.dbUrl, 'delete from schema_migrations where v > $1', [known]);
  let C = null;
  try { C = await bootServer({}, { dbUrl: A.dbUrl, dataDir: A.dataDir }); } catch (e) { err = String(e.message); }
  check(!!C, 'on its own schema it starts with no setting (' + (C ? 'ok' : err.slice(0, 200)) + ')');

  // ---- 5. the setting's range
  const bad = loadConfig({ SCHEMA_AHEAD_OK: '2.5' }).errors.join(' ');
  check(/SCHEMA_AHEAD_OK must be a whole number/.test(bad), 'SCHEMA_AHEAD_OK must be a whole number');
  check(/SCHEMA_AHEAD_OK must be a whole number/.test(loadConfig({ SCHEMA_AHEAD_OK: '-1' }).errors.join(' ')), 'and not below 0');
  check(!loadConfig({}).errors.some((e) => /SCHEMA_AHEAD_OK/.test(e)), 'unset, it is fine (0: never)');
} catch (e) { console.error(e); check(false, 'threw: ' + e.message); }
finally { await stopAll(); }
if (failed()) { console.log(`schema-ahead: ${failed()} check(s) failed`); process.exit(1); }
console.log('schema-ahead: all checks passed');
