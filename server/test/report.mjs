// The operator's money report (admin /report, `report` in the CLI): by UTC day, from the ledger, what was staked and
// paid back on the house's games, what duels and the pot took in and paid out, the rewards paid, the cash in and out,
// gross gaming revenue and net. Tax returns and a licence's periodic reports are built from these numbers.
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');

const SOL = 1e9, bet = 20_000_000, stake = 100_000_000, potFee = 50_000_000;
const ADM = 'report-test-admin-' + 'k'.repeat(40);
const fly = (def, skill, salt) => {
  const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < 120 * 120) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
try {
  const srv = await bootServer({ ADMIN_TOKEN: ADM, POT_ENTRY_LAMPORTS: String(potFee), LOG_LEVEL: 'warn' });
  const A = admin(srv.url, ADM);
  const mk = async (sol) => { const c = apiClient(srv.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
  const P = await mk(2), Q = await mk(2), R = await mk(1);

  // a house run that goes out on the first ring
  const s = await P.api('/api/run/start', { difficulty: 0, lamports: bet, clientSeed: 'reportrun1' });
  const lv = await P.api('/api/run/level', { runId: s.runId, level: 1, taps: [0] });
  check(lv.status === 'bust' || lv.status === 'lost' || lv.payoutLamports === 0 || lv.result, 'the run is over: ' + JSON.stringify([lv.status, lv.error]));
  // a duel: P's mark goes out at once, Q flies well and wins
  const m = await P.api('/api/duel/start', { clientSeed: 'reportmark', stakeLamports: stake });
  await P.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const d = await Q.api('/api/duel/start', { clientSeed: 'reportrival', stakeLamports: stake });
  const df = await Q.api('/api/duel/finish', { runId: d.runId, taps: fly(DU.generate(d.seed), 'good', 'q') });
  check(df.status === 'won', 'the duel settles: ' + df.status);
  // two pot entries, closed
  for (const c of [P, R]) { const st = await c.api('/api/pot/start', {}); await c.api('/api/pot/finish', { runId: st.runId, taps: [0] }); }
  await apiClient(srv.url).api('/api/dev/pot/advance', {});
  // an operator credit, and a withdrawal
  check((await A(`/users/${R.address}/adjust`, { lamports: 0.2 * SOL, note: 'goodwill' })).ok, 'a credit');
  const w = await R.api('/api/withdraw', { lamports: 0.3 * SOL });
  check(!!w.status, 'a withdrawal is asked for: ' + JSON.stringify([w.status, w.error]));

  const today = new Date().toISOString().slice(0, 10);
  const rep = await A('/report?from=' + today + '&to=' + today);
  check(rep.status === 200 && rep.days.length === 1, 'a report for today: ' + JSON.stringify([rep.status, rep.error]));
  const t = rep.total;
  check(t.house.staked === bet && t.house.bets === 1 && t.house.paid === 0 && t.house.ggr === bet, 'house games: staked, paid and kept: ' + JSON.stringify(t.house));
  check(t.duels.entries === 2 * stake && t.duels.paid === 1.8 * stake && t.duels.kept === 0.2 * stake, 'duels: entries, prizes and the rake: ' + JSON.stringify(t.duels));
  check(t.pot.entries === 2 * potFee && t.pot.paid + t.pot.refunded + t.pot.kept === 2 * potFee && t.pot.kept >= 0, 'the pot: entries, wins and what the house kept: ' + JSON.stringify(t.pot));
  check(t.cash.testSol === 5 * SOL && t.cash.adjustments === 0.2 * SOL && t.cash.withdrawals === 0.3 * SOL, 'cash in and out: ' + JSON.stringify(t.cash));
  check(t.ggr === t.house.ggr + t.duels.kept + t.pot.kept && t.net === t.ggr - t.rewards.total, 'gross and net revenue add up');
  check(rep.unknownKinds.length === 0, 'every ledger line is sorted: ' + JSON.stringify(rep.unknownKinds));
  // the report against the players' balances themselves (everything here started at 0)
  const db = new pg.Client({ connectionString: srv.dbUrl }); await db.connect();
  const sumBal = Number((await db.query('select coalesce(sum(balance), 0)::bigint as s from users')).rows[0].s);
  await db.end();
  check(t.balanceChange === sumBal, 'the balances change it gives is what the players hold: ' + JSON.stringify([t.balanceChange, sumBal]));
  check(t.cash.testSol + t.cash.adjustments - t.cash.withdrawals - t.net === sumBal, 'cash in, less cash out, less net revenue, is what the players hold');

  // a quiet day reads as zeros; the days are UTC days, each one listed
  const y = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const r2 = await A('/report?from=' + y + '&to=' + today);
  check(r2.days.length === 2 && r2.days[0].day === y && r2.days[0].house.staked === 0 && r2.days[1].house.staked === bet, 'a quiet day reads as zeros');
  check((await A('/report')).days.length === 30, 'the last 30 days by default');

  // the spreadsheet file
  const res = await fetch(srv.url + '/api/admin/report?format=csv&from=' + today + '&to=' + today, { headers: { authorization: 'Bearer ' + ADM } });
  const csv = await res.text();
  const lines = csv.trim().split('\r\n');
  check(res.status === 200 && /text\/csv/.test(res.headers.get('content-type')) && /attachment; filename="sol-dunk-report-/.test(res.headers.get('content-disposition')), 'a spreadsheet file to download');
  check(lines.length === 3 && lines[0].startsWith('day (UTC),bets,house staked (SOL)') && lines[1].startsWith(today + ',1,0.020000000') && lines[2].startsWith('total,'), 'a header, one line a day and a total: ' + lines.join(' | '));
  check(lines.every((l) => !/(^|,)[=+@-][^0-9]/.test(l)), 'nothing in it reads as a formula');

  // bad ranges
  for (const [q, why] of [['from=2026-02-30', 'not a day'], ['from=2026-03-02&to=2026-03-01', 'backwards'], ['from=2024-01-01&to=2026-01-01', 'too long'], ['to=tomorrow', 'not a date']]) {
    check((await A('/report?' + q)).status === 400, 'a bad range is refused (' + why + ')');
  }
  check((await fetch(srv.url + '/api/admin/report')).status === 401, 'and nobody without a token reads it');
  srv.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed() || process.exitCode) { console.log(`report: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('report: all checks passed');
