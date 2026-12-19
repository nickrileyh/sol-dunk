// Security round 331: the operator's review list shows 500 open reviews, oldest first. A limited account can put a
// withdrawal in review for 0.01 SOL of its own money (handed back when the operator rejects it), so 500 of them made
// before a cheat put that cheat's hold off the list: a pot flight copied from another wallet was held for its big win
// and its ring-for-ring tie, and neither review was on the page. Holds and limits now come first, and the page says how
// many of each kind are open.
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, clearOfMidnight, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url); const POTS = require('../../src/pots.cjs'), E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, ADMIN = 'r331-admin-token-' + 'x'.repeat(32);
const s = await bootServer({ ADMIN_TOKEN: ADMIN, POT_ENTRY_LAMPORTS: '50000000', MIN_REALTIME: '0', BIG_WIN_LAMPORTS: '10000000', RATE_LIMIT: '0', WITHDRAW_REVIEW_OPEN: '0' }); // no limit on withdrawals in review (round 334), to show what the list does with 510
await clearOfMidnight(s.url); // its pot flights stay clear of midnight UTC (round 417)
const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
const mk = async (sol = 5) => { const c = apiClient(s.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
const enter = async (c, taps) => { const st = await c.api('/api/pot/start', {}); return c.api('/api/pot/finish', { runId: st.runId, taps }); };
try {
  const Ad = adminClient(s.url, ADMIN);
  const spam = await mk(6);
  await Ad(`/users/${spam.address}/flag`, { reason: 'manual' }); // stands in for the swish-rate limit a bot gets in ~30 min-bet runs
  const N = Number(process.argv[2] || 510); let ok = 0;
  for (let i = 0; i < N; i++) { const r = await spam.api('/api/withdraw', { lamports: 10_000_000 }); if (r.status === 'review') ok++; }
  console.log('spam withdrawals in review:', ok);
  const S = { seed: "S108", theme: "lungs", orig: [0,76,219,298,373,428,472,490,568,681,724,819,860,902,948,1064,1144,1233,1276,1340,1442,1524,1635], laundered: [0,76,219,294,373,428,472,490,565,684,727,819,863,905,945,1061,1147,1230,1273,1337,1445,1527,1638] };
  const A = await mk(); const day = (await A.api('/api/pot', null)).key;
  await db.query(`update pots set doc = doc || $2::jsonb where day = $1`, [day, JSON.stringify({ seed: S.seed, theme: S.theme })]);
  const S1 = await mk(), S2 = await mk();
  await enter(S1, S.orig); await enter(S2, S.laundered);
  await A.api('/api/dev/pot/advance', {});
  const held = (await db.query(`select kind, details->>'reason' r from reviews where address = $1 and status = 'open'`, [S2.address])).rows;
  const page = await Ad('/reviews', null);
  const listed = (page.reviews || []).filter((r) => r.address === S2.address);
  const total = (await db.query(`select count(*)::int n from reviews where status = 'open'`)).rows[0].n;
  console.log('copy reviews in db:', JSON.stringify(held), 'open reviews:', total, 'page rows:', (page.reviews || []).length, 'copy rows on page:', listed.length);
  check(held.length === 2, 'the copy is held for its big win and its tie');
  check(listed.length === held.length, 'the copy\'s hold reviews are on the operator\'s review page');
  check(page.open && page.open.withdrawal === N && page.open.hold === (page.reviews || []).filter((r) => r.kind === 'hold').length, 'the page counts the open reviews of each kind (' + JSON.stringify(page.open) + ')');
  check((page.withdrawals || []).filter((w) => w.address === spam.address).length === N, 'every withdrawal in review is still on the withdrawal list');
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); s.kill(); await stopAll(); console.log(failed() ? 'review list: FAILED ' + failed() : 'review list: all checks passed'); process.exit(failed() ? 1 : 0);
