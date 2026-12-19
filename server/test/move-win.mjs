// Launch prep round 64 (security round 128): a wallet move washed winnings past the winner review. A bot got well ahead
// of what it put in; its next withdrawal waited ("far ahead of deposits") and an admin turned it down. The player then
// had support move the balance to a new wallet ("lost", two admins), and the whole balance arrived as paid in
// ('move-in' counted like a deposit), with none of the winner check's record: the new wallet took it all out at once.
// Now only the old wallet's own money (what it put in and hadn't taken out) arrives as paid in, the rest as winnings
// ('move-win'); the record the checks judge by (bets, results, tap score, the point a person last approved, the account's
// age) comes along; and the move request shows the two admins how far ahead the old account is and what was held.
// Round 65: rewards waiting to be claimed (rakeback, mission and trophy SOL) are claimed for the player and go along too.
// Round 66: a move waits for a daily pot the old account entered to settle, since its prize or refund goes there.
import pg from 'pg';
import { createRequire } from 'node:module';
import { bootServer, clearOfMidnight, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, T = (c) => c.repeat(40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// the seed-planning bot from security round 119: the best of many human-like flights at each level
const planned = (seed, L, salt) => {
  const level = E.generateLevel(seed, 0, L); let best = null, bs = -1;
  for (let j = 0; j < 60; j++) {
    const st = E.createState(level), bot = B.createBot('good', E.makeRng(salt + ':' + j)), tp = [0]; let tap = true;
    while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); }
    const sw = st.outcomes.filter((o) => o === 'S').length / Math.max(1, st.outcomes.length);
    const sc = (st.result === 'clear' ? 1000 : 0) + (sw <= 0.8 ? 500 : 0) + st.outcomes.length;
    if (sc > bs) { bs = sc; best = tp; }
  }
  return best;
};

try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, NEW_WIN_RESULTS: '1', WIN_REVIEW_LAMPORTS: String(0.3 * SOL), MOVE_WAIT_HOURS: '0', YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0' });
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const doc = async (a) => (await pool.query('select doc, created_at from users where address = $1', [a])).rows[0];
  const lines = async (a) => (await pool.query(`select kind, delta from ledger where address = $1 and kind like 'move-%' order by id`, [a])).rows.map((r) => r.kind + ':' + Number(r.delta));
  async function move(from, to, note) {
    const body = { to, mode: 'lost', note };
    const ask = await alice(`/users/${from}/move`, body);
    const conf = await bob(`/users/${from}/move`, { ...body, approval: ask.approval });
    const mv = (await bob('/moves')).moves.find((m) => m.from === from);
    const fin = await alice(`/moves/${mv && mv.id}/finish`, {});
    return { ask, conf, fin };
  }

  // ---- the bot: well ahead, a far-ahead withdrawal turned down, then a move
  const c = apiClient(s.url); const oldAddr = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  for (let runs = 0; runs < 18 && (runs < 5 || (await c.api('/api/me')).balance < 1.65 * SOL); runs++) {
    const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.05 * SOL, clientSeed: 'mvwin' + runs });
    let L = 1, seed = st.levelSeed;
    for (;;) {
      const r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: planned(seed, L, 'mw' + runs + ':' + L) });
      if (r.status !== 'checkpoint') break;
      const n = await c.api('/api/run/continue', { runId: st.runId }); L = n.level; seed = n.levelSeed;
    }
  }
  await sleep(1500);
  const w1 = await c.api('/api/withdraw', { lamports: 0.7 * SOL });
  const w2 = await c.api('/api/withdraw', { lamports: 0.3 * SOL });
  check(w1.status !== 'review' && w2.status === 'review', 'the bot takes 0.7 SOL out, then waits for review: ' + w1.status + ', ' + w2.status);
  check((await alice(`/withdrawals/${w2.id}/reject`, { note: 'far ahead, not yet' })).ok, 'an admin turns the second one down');
  const old = await doc(oldAddr), balOld = (await c.api('/api/me')).balance;

  const nc = apiClient(s.url); const newAddr = (await nc.signIn()).address;
  const { ask, conf, fin } = await move(oldAddr, newAddr, 'player says they lost the phone with the wallet; old deposits match');
  check(ask.pending && ask.aheadLamports > 1 * SOL, 'the move request shows how far ahead the old account is: ' + JSON.stringify({ pending: ask.pending, ahead: ask.aheadLamports }));
  check(Array.isArray(ask.winnerReviews) && ask.winnerReviews.some((r) => r.status === 'rejected' && r.count === 1), 'and the withdrawal a person turned down: ' + JSON.stringify(ask.winnerReviews));
  check(conf.move && /ahead of what it put in/.test(s.output()) && /turned down: 1 rejected/.test(s.output()), 'the alert for the started move says both');
  const extra = fin.claimed ? fin.claimed.rakeback + fin.claimed.mission + fin.claimed.trophy : 0;
  check(fin.ok && fin.lamports === balOld + extra && fin.ownLamports === 0 && fin.winningsLamports === fin.lamports, 'all of it was winnings (0.5 in, 0.7 out already): ' + JSON.stringify(fin).slice(0, 160));
  check((await lines(newAddr)).join() === `move-win:${fin.lamports}`, 'the new wallet gets it as winnings, not paid in: ' + (await lines(newAddr)).join());
  const neu = await doc(newAddr);
  check(neu.doc.wagered === old.doc.wagered && neu.doc.runs === old.doc.runs && neu.doc.sharp && neu.doc.sharp.n === old.doc.sharp.n, 'the winner check\'s record came along: ' + JSON.stringify({ w: neu.doc.wagered, runs: neu.doc.runs, n: neu.doc.sharp && neu.doc.sharp.n }));
  check(neu.doc.bot && Math.abs(neu.doc.bot.n - old.doc.bot.n) < 1e-6, 'and the tap score');
  check(neu.created_at.getTime() <= old.created_at.getTime(), 'the new account is as old as the old one');
  await sleep(1200);
  const balNew = (await nc.api('/api/me')).balance;
  const w3 = await nc.api('/api/withdraw', { lamports: balNew });
  const rv = (await alice('/reviews')).reviews.find((r) => r.kind === 'withdrawal' && r.ref === w3.id);
  check(w3.status === 'review' && rv && rv.details.reasons.includes('far ahead of deposits'), 'the new wallet\'s withdrawal of it all waits, far ahead of deposits: ' + w3.status + ' ' + JSON.stringify(rv && rv.details.reasons));

  // ---- an honest player with only their own money: it all arrives as paid in, and goes out with no review
  const h = apiClient(s.url); const hOld = (await h.signIn()).address; await h.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  const h2 = apiClient(s.url); const hNew = (await h2.signIn()).address;
  // rewards waiting to be claimed on the old account (rakeback a level up released, mission SOL): round 65 claims them
  // for the player when the move finishes, so they go along as winnings instead of a credit by hand that counts as paid in
  await pool.query(`update users set doc = doc || jsonb_build_object('rb', coalesce(doc->'rb', '{}'::jsonb) || '{"ready": 3000000}'::jsonb, 'ms', coalesce(doc->'ms', '{}'::jsonb) || '{"ready": 2000000}'::jsonb) where address = $1`, [hOld]);
  const hm = await move(hOld, hNew, 'selfie with ID, old deposit amounts checked');
  check(hm.ask.pending && hm.ask.aheadLamports === 0 && hm.ask.winnerReviews.length === 0, 'the request shows nothing ahead and nothing held');
  check(hm.fin.ok && hm.fin.ownLamports === 0.5 * SOL && (await lines(hNew)).join().startsWith(`move-in:${0.5 * SOL}`), 'their own 0.5 SOL arrives as paid in: ' + (await lines(hNew)).join());
  check(hm.fin.claimed && hm.fin.claimed.rakeback === 3e6 && hm.fin.claimed.mission === 2e6 && hm.fin.winningsLamports === 5e6 && (await lines(hNew)).join() === `move-in:${0.5 * SOL},move-win:5000000`, 'the rakeback and mission SOL waiting to be claimed were claimed for them and moved as winnings: ' + JSON.stringify(hm.fin.claimed) + ' ' + (await lines(hNew)).join());
  const hod = (await doc(hOld)).doc;
  check(hod.rb.ready === 0 && hod.ms.ready === 0, 'nothing is left owed on the closed account');
  const kinds = (await pool.query(`select kind from ledger where address = $1 and kind in ('rakeback', 'mission') order by id`, [hOld])).rows.map((r) => r.kind);
  check(kinds.join() === 'rakeback,mission', 'the claims are on the old account\'s ledger as claims: ' + kinds.join());
  const hs = await h2.api('/api/statement');
  check(hs.lines && hs.lines.some((l) => l.what === 'Moved from your old wallet'), 'the player\'s statement says where it came from');
  const w4 = await h2.api('/api/withdraw', { lamports: 0.5 * SOL });
  check(w4.status && w4.status !== 'review', 'and goes out with no review: ' + w4.status);
  // ---- round 66: a pot the old account entered pays it when it settles, so the move waits for that
  await clearOfMidnight(s.url); // its pot attempt stays clear of the pot's last minutes before midnight UTC (it ran into them in launch prep round 128)
  const pp = apiClient(s.url); const pOld = (await pp.signIn()).address; await pp.api('/api/dev/faucet', { lamports: 0.5 * SOL });
  const pst = await pp.api('/api/pot/start', {});
  const pfin = await pp.api('/api/pot/finish', { runId: pst.runId, taps: [0] });
  check(pst.runId && pfin && !pfin.error, 'a player has an attempt in today\'s pot: ' + JSON.stringify(pfin).slice(0, 120));
  const pn = apiClient(s.url); const pNew = (await pn.signIn()).address;
  const pb = { to: pNew, mode: 'lost', note: 'selfie with ID, pot entry and deposit checked' };
  const pask = await alice(`/users/${pOld}/move`, pb);
  await bob(`/users/${pOld}/move`, { ...pb, approval: pask.approval });
  const pmv = (await bob('/moves')).moves.find((m) => m.from === pOld);
  const early = await alice(`/moves/${pmv.id}/finish`, {});
  check(/daily pot that hasn.t settled/.test(early.error || ''), 'the move can\'t finish while the pot is open: ' + JSON.stringify(early).slice(0, 160));
  await apiClient(s.url).api('/api/dev/pot/advance', {});
  const won = (await pool.query(`select coalesce(sum(delta), 0)::bigint as s from ledger where address = $1 and kind in ('pot_win', 'pot_refund')`, [pOld])).rows[0].s;
  const pdone = await alice(`/moves/${pmv.id}/finish`, {});
  check(Number(won) > 0 && pdone.ok && (await pn.api('/api/me')).balance === pdone.lamports && (await doc(pOld)).doc && pdone.lamports > 0, 'once it settles, the prize is on the old account and moves with the rest: ' + JSON.stringify({ won: Number(won), moved: pdone.lamports }));
  // ---- round 67: the closed old account can't be paid by hand or reopened by mistake (a lost wallet may be someone else's now)
  const adj = await alice(`/users/${pOld}/adjust`, { lamports: 0.1 * SOL, note: 'pot prize paid by hand' });
  check(/moved to/.test(adj.error || '') && Number((await pool.query('select balance from users where address = $1', [pOld])).rows[0].balance) === 0, 'a credit to the moved account is refused, naming the new wallet: ' + JSON.stringify(adj).slice(0, 160));
  const reo = await alice(`/users/${pOld}/reopen`, { note: 'player asked to play again' });
  check(/moved to/.test(reo.error || '') && (await doc(pOld)).doc.closed, 'and it can\'t be reopened: ' + JSON.stringify(reo).slice(0, 160));
  const adj2 = await alice(`/users/${pNew}/adjust`, { lamports: 0.01 * SOL, note: 'goodwill for the wait' });
  check(adj2.ok, 'the new wallet can still be credited: ' + JSON.stringify(adj2).slice(0, 120));
  const books = await bob('/overview');
  check(books && !books.error, 'the operator overview still opens');

  await pool.end();
  s.kill();
} finally { await stopAll(); }
if (failed()) { console.log(`moved winnings: ${failed()} check(s) failed`); process.exit(1); }
console.log('moved winnings: all checks passed');
