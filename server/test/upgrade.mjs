// Upgrading a server that already holds players' SOL. Every release so far was tested on an empty database; the first
// real upgrade runs this branch's migrations (3 to 7) over accounts, runs, duels and pot entries that an older release
// wrote. This boots the older release (UPGRADE_FROM, default origin/main) from git, plays on it, stops it the way a deploy
// does (mid-run, a duel mark waiting, the day's pot open, a withdrawal queued), then starts this code on the same database
// and checks nothing was lost or changed: balances, the ledger, what's owed, the open run, the mark, the pot, the
// withdrawal, and that players from before must accept the terms before betting again (TERMS_VERSION is new) but can
// still cash out and withdraw. It also checks the new ledger index is built without stopping writes to the ledger.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const SOL = 1e9, ADM = 'upgrade-test-admin-' + 'u'.repeat(40);

const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const from = process.env.UPGRADE_FROM || 'origin/main';
let commit = null;
try { commit = git('rev-parse', '--verify', '--quiet', from + '^{commit}'); } catch { /* not here */ }
if (!commit && from === 'origin/main') { // a shallow CI checkout has no main: fetch just its tip
  try { git('fetch', '--quiet', '--depth=1', 'origin', 'main:refs/remotes/origin/main'); commit = git('rev-parse', '--verify', 'origin/main^{commit}'); } catch { /* offline */ }
}
if (!commit) { console.log(`upgrade: SKIPPED, can't find ${from} (set UPGRADE_FROM to the release that's running)`); process.exit(0); }
const MAX_MIGRATION = (fs.readFileSync(path.join(repo, 'server/lib/db.mjs'), 'utf8').match(/^ {2}\/\/ (\d+): /gm) || []).length;

// the older release, unpacked beside this one with this one's installed packages
const old = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-old-'));
execFileSync('sh', ['-c', `git archive ${commit} server src | tar -x -C "${old}"`], { cwd: repo });
fs.symlinkSync(path.join(repo, 'server/node_modules'), path.join(old, 'server/node_modules'));
if (fs.existsSync(path.join(repo, 'node_modules'))) fs.symlinkSync(path.join(repo, 'node_modules'), path.join(old, 'node_modules'));
const oldMigrations = (fs.readFileSync(path.join(old, 'server/lib/db.mjs'), 'utf8').match(/^ {2}\/\/ (\d+): /gm) || []).length;
console.log(`upgrade: from ${from} (${commit.slice(0, 8)}, ${oldMigrations} migrations) to this code (${MAX_MIGRATION})`);

const fly = (def, skill, salt, cap = 120 * 120) => {
  const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < cap) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, result: st.result };
};
const sumBalances = async (db) => Number((await db.query('select coalesce(sum(balance), 0)::bigint as s from users')).rows[0].s);

try {
  const env = { ADMIN_TOKEN: ADM, POT_ENTRY_LAMPORTS: '50000000', LOG_LEVEL: 'warn', DUEL_WAIT_MS: String(3_600_000) };
  const s1 = await bootServer(env, { server: path.join(old, 'server/server.mjs') });
  const mk = async (url, sol) => { const c = apiClient(url); c.address = (await c.signIn()).address; if (sol) await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
  const P = await mk(s1.url, 3), Q = await mk(s1.url, 2), R = await mk(s1.url, 1), D = await mk(s1.url, 1);

  // a few finished runs, by a good player
  let finished = 0;
  for (let i = 0; i < 6; i++) {
    const s = await P.api('/api/run/start', { difficulty: i % 2, lamports: 20_000_000, clientSeed: 'upg' + i + 'run' });
    if (s.status !== 200) { check(false, 'old release: a run starts ' + JSON.stringify([s.status, s.error])); break; }
    let L = 1, seed = s.levelSeed;
    for (;;) {
      const r = await P.api('/api/run/level', { runId: s.runId, level: L, taps: fly(E.generateLevel(seed, i % 2, L), 'good', 'p' + i + L).taps });
      if (r.status !== 'checkpoint') break;
      if (L >= 2) { await P.api('/api/run/cashout', { runId: s.runId }); break; }
      const n = await P.api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed;
    }
    finished++;
  }
  check(finished === 6, 'old release: six runs played');
  // Q stops at a checkpoint (a perfect level 1), mid-run, when the deploy comes
  let qOpen = null;
  for (let i = 0; i < 12 && !qOpen; i++) {
    const s = await Q.api('/api/run/start', { difficulty: 0, lamports: 50_000_000, clientSeed: 'upgq' + i + 'open' });
    const r = await Q.api('/api/run/level', { runId: s.runId, level: 1, taps: fly(E.generateLevel(s.levelSeed, 0, 1), 'perfect', 'q' + i).taps });
    if (r.status === 'checkpoint') qOpen = { runId: s.runId, total: r.total };
  }
  check(!!qOpen, 'old release: a run waits at a checkpoint');
  // R sets a duel mark nobody has taken on yet, and enters today's pot
  const m = await R.api('/api/duel/start', { clientSeed: 'upgmark', stakeLamports: 100_000_000 });
  const mf = await R.api('/api/duel/finish', { runId: m.runId, taps: fly(DU.generate(m.seed), 'average', 'r').taps });
  check(mf.status === 'waiting', 'old release: a duel mark waits for a rival: ' + JSON.stringify([mf.status, mf.error]));
  for (const c of [R, P]) { const st = await c.api('/api/pot/start', {}); const f = await c.api('/api/pot/finish', { runId: st.runId, taps: [0] }); check(f.status === 200 || f.best != null || f.attempts != null, 'old release: a pot attempt counts ' + JSON.stringify([f.status, f.error])); }
  // D asks to withdraw, and the deploy stops the server before it's sent
  const w = await D.api('/api/withdraw', { lamports: 0.4 * SOL });
  check(!!w.id || !!w.status, 'old release: a withdrawal is asked for ' + JSON.stringify([w.status, w.error]));

  const db = new pg.Client({ connectionString: s1.dbUrl }); await db.connect();
  const before = new Map((await db.query('select address, balance::bigint as b from users')).rows.map((r) => [r.address, Number(r.b)]));
  const ledgerRows = Number((await db.query('select count(*) from ledger')).rows[0].count);
  const potBefore = (await db.query(`select day, address, doc from pot_entries`)).rows;
  check(potBefore.length === 2, 'old release: two pot entries');
  s1.kill(); // a deploy that doesn't wait (SIGKILL): the worst case

  // The new code starts while an old server (a rolling deploy) holds a write on the ledger. A plain create index would
  // queue behind it, and every later write would queue behind the index; built concurrently, writes carry on.
  const holder = new pg.Client({ connectionString: s1.dbUrl }); await holder.connect();
  await holder.query('begin'); await holder.query('lock table ledger in row exclusive mode');
  const boot2 = bootServer({ ...env, TERMS_VERSION: '2026-12' }, { dbUrl: s1.dbUrl, dataDir: s1.dataDir, waitMs: 60_000 });
  let migrating = false;
  for (let i = 0; i < 100 && !migrating; i++) {
    await new Promise((r) => setTimeout(r, 100));
    migrating = (await db.query(`select 1 from pg_stat_activity where query ilike 'create index%ledger_by_time%' and state = 'active'`)).rowCount > 0;
  }
  const writer = new pg.Client({ connectionString: s1.dbUrl }); await writer.connect();
  await writer.query('set lock_timeout = 2000');
  const wrote = await writer.query(`insert into ledger (address, delta, kind, ref, balance_after) values ($1, 0, 'upgrade-test', 'during the index build', 0)`, [P.address]).then(() => true, (e) => e.message);
  check(migrating, 'the new code is building the ledger index while the old server holds a write');
  check(wrote === true, 'a write to the ledger goes through while the new index is being built: ' + wrote);
  await writer.query(`delete from ledger where kind = 'upgrade-test'`).catch(() => {}); await writer.end();
  await holder.query('commit'); await holder.end();
  const s2 = await boot2;

  const vs = (await db.query('select v from schema_migrations order by v')).rows.map((r) => r.v);
  check(vs.length === MAX_MIGRATION && vs[vs.length - 1] === MAX_MIGRATION, 'every migration ran once: ' + vs.join(','));
  check((await db.query(`select 1 from pg_index i join pg_class x on x.oid = i.indexrelid where x.relname = 'ledger_by_time' and i.indisvalid`)).rowCount === 1, 'the ledger index is built and valid');
  const after = new Map((await db.query('select address, balance::bigint as b from users')).rows.map((r) => [r.address, Number(r.b)]));
  check([...before].every(([a, b]) => after.get(a) === b) && after.size === before.size, 'every balance is the same after the upgrade');
  check(Number((await db.query('select count(*) from ledger')).rows[0].count) === ledgerRows, 'the ledger is untouched');
  const A = admin(s2.url, ADM);
  const lc = await A('/ledger-check');
  check(lc.ok === true, 'the ledger matches every balance and what is owed matches a full count: ' + JSON.stringify([lc.mismatches, lc.owed && lc.owed.ok]));

  // players from before sign in again, and must accept the new terms before they bet, but not to take their SOL out
  const P2 = apiClient(s2.url); await P2.signIn(P.kp); const Q2 = apiClient(s2.url); await Q2.signIn(Q.kp);
  const R2 = apiClient(s2.url); await R2.signIn(R.kp); const D2 = apiClient(s2.url); await D2.signIn(D.kp);
  const me = await P2.api('/api/me');
  check(me.balance === before.get(P.address) && me.terms && me.terms.accepted === false, 'an old account signs in with its balance, and is asked to accept the terms');
  const blocked = await P2.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'afterterms' });
  check(blocked.status === 403 && blocked.code === 'terms', 'no new bet until the terms are accepted: ' + JSON.stringify([blocked.status, blocked.code]));
  const co = await Q2.api('/api/run/cashout', { runId: qOpen.runId });
  check(co.payoutLamports === Math.floor(50_000_000 * qOpen.total), 'the run left at a checkpoint cashes out on the new code, for what it showed: ' + JSON.stringify([co.status, co.error, co.payoutLamports]));
  await A('/reconcile', {});
  const wr = (await db.query('select status from withdrawals where address = $1', [D.address])).rows[0];
  check(wr && wr.status === 'sent', 'the queued withdrawal is sent after the upgrade: ' + JSON.stringify(wr));
  check((await P2.api('/api/terms/accept', { version: '2026-12', age: true, accept: true })).terms.accepted === true, 'the terms are accepted');
  const ok = await P2.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'afterterms2' });
  check(ok.status === 200, 'then bets as before');
  await P2.api('/api/run/level', { runId: ok.runId, level: 1, taps: [0] });

  // the mark set before the upgrade is raced and settles; the pot set before it closes with both entries
  const N = await mk(s2.url, 1);
  await N.api('/api/terms/accept', { version: '2026-12', age: true, accept: true });
  const d = await N.api('/api/duel/start', { clientSeed: 'upgrival', stakeLamports: 100_000_000 });
  check(d.status === 200 && d.rival && Array.isArray(d.rival.taps), 'a new player races the mark set before the upgrade, with its flight to draw: ' + JSON.stringify([d.status, d.error, !!d.rival]));
  const df = await N.api('/api/duel/finish', { runId: d.runId, taps: fly(DU.generate(d.seed), 'pro', 'n').taps });
  check(['won', 'lost', 'tie'].includes(df.status), 'and it settles: ' + df.status);
  await apiClient(s2.url).api('/api/dev/pot/advance', {});
  const pot = (await db.query(`select settled, doc from pots where day = $1`, [potBefore[0].day])).rows[0];
  check(pot && pot.settled, 'the pot opened before the upgrade closes');
  const lc2 = await A('/ledger-check');
  check(lc2.ok === true, 'everything still adds up after playing on the new code');
  const today = new Date().toISOString().slice(0, 10);
  const rep = await A('/report?from=' + today + '&to=' + today);
  check(rep.status === 200 && rep.unknownKinds.length === 0 && rep.total.balanceChange === await sumBalances(db), 'the money report covers the old release\'s ledger lines: ' + JSON.stringify(rep.unknownKinds));
  s2.kill();

  // a second start is a no-op
  const s3 = await bootServer(env, { dbUrl: s1.dbUrl, dataDir: s1.dataDir });
  check((await db.query('select count(*) from schema_migrations')).rows[0].count == MAX_MIGRATION, 'a restart runs no migration again');
  check((await admin(s3.url, ADM)('/ledger-check')).ok === true, 'and starts clean');
  await db.end();
} catch (e) { console.error(e); check(false, 'threw: ' + e.message); }
await stopAll();
fs.rmSync(old, { recursive: true, force: true });
if (failed()) { console.log('upgrade: FAILED'); process.exit(1); }
console.log('upgrade: all checks passed');
process.exit(0);
