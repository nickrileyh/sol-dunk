// The winner flag: which accounts keep beating the house (skilled players and bots) and get limited.
// Only play against the house counts: duels and pots are player against player (the house keeps a rake whoever wins),
// so their stakes and wins are kept apart (sharpPvp) and a strong duelist or pot winner isn't flagged for it. Bots in
// those games meet the tap and swish checks instead, and a duel or pot flight that swishes at nearly every ring holds the
// account (lib/botcheck.mjs, flightWhy). A planner that stays under that still wins against people: the withdrawal
// reviews bound what it takes out (round 130). Two tests, both from the account's own results:
//  - the line: what the house returned (runs, specials, rewards) over what was bet with the house is above cfg.sharpRtp.
//    A regular run counts at most cfg.sharpRunCap x its bet here, so one lucky deep run (Easy pays up to 88x) can't
//    flag an honest good player; at the old uncapped line about half the good players who play Easy to checkpoint 7
//    or 8 were flagged within 3000 runs.
//  - the evidence: the account is ahead on its runs and specials by more than cfg.sharpZ standard errors of its
//    own results, from cfg.sharpZMinRuns results on (75: an Easy pro who goes to checkpoint 6 is caught about 85 bets
//    up instead of 170 at 150 runs; 40 flagged a few honest good players). This catches a steady edge below the line, such as an Easy pro who always stops at checkpoint 2
//    (about 104%), or one who mixes checkpoints to stay under it, while a single big win also widens the spread and
//    flags no one by itself.
const LAMPORTS = 1_000_000_000;

const state = (u) => u.sharp || (u.sharp = { n: 0, dev: 0, sq: 0, over: 0, pb: 0, pw: 0 });

// one settled run or special: bet and payout in lamports; regular = a regular run (its win is capped for the line).
// evidenceOnly = a cash-out at checkpoint 1 that paid more than its bet (payouts round 27): it counts toward the
// 'steady winner' evidence (n, dev, sq) but not toward sharpResults, so these runs still can't work off a new
// account's results (round 24) while a player who wins at checkpoint 1 every time is no longer hidden from the check
export function sharpAdd(u, bet, payout, regular, cfg, evidenceOnly = false) {
  const s = state(u);
  const d = (payout - bet) / LAMPORTS;
  // stakes too, for sharpResults: an account from before this is taken to have bet the same on every result so far
  if (s.bs == null) { const b0 = bet / LAMPORTS; s.bs = s.n * b0; s.bq = s.n * b0 * b0; }
  s.n++; s.dev += d; s.sq += d * d;
  if (!evidenceOnly) { s.bs += bet / LAMPORTS; s.bq += (bet / LAMPORTS) ** 2; }
  if (regular && payout > cfg.sharpRunCap * bet) s.over += payout - cfg.sharpRunCap * bet;
  return s;
}

// how many results the winner check has to judge this account by, weighed by stake: (sum of bets)^2 / sum of squared
// bets. Even bets count one each; 75 runs at the smallest bet before a 0.3 SOL bet count about 1, since the winner check
// weighs results by what they win or lose and those tiny runs tell it nothing about play at the higher stake (round 120)
export function sharpResults(u) {
  const s = u.sharp || {};
  if (s.bs == null) return s.n || 0;
  return s.bq > 0 ? (s.bs * s.bs) / s.bq : 0;
}

// a duel or pot stake (bet, when it counts in u.wagered) or win (won, when it counts in u.returned), in lamports
export function sharpPvp(u, bet, won) {
  const s = state(u);
  s.pb = (s.pb || 0) + bet; s.pw = (s.pw || 0) + won;
  return s;
}

// an operator cleared the flag (admin unflag): from here the account is judged only on what it does next, so an
// honest player who was flagged isn't flagged again on their very next result by the same history
export function sharpReset(u) {
  const s = state(u);
  const x = u.cpx || {};
  u.sharpBase = { n: s.n, dev: s.dev, sq: s.sq, over: s.over, pb: s.pb || 0, pw: s.pw || 0, wagered: u.wagered, returned: u.returned, runs: u.runs, cb: x.b || 0, cr: x.r || 0, cn: x.n || 0, ce: x.e || 0 };
}

// how far ahead of an even game the account's results put it, in standard errors (dev / sqrt(sq)), counted from where it
// stood when an operator last cleared it: the 'steady winner' check limits at SHARP_Z (4.5) once it has SHARP_Z_MIN_RUNS
// results; the new-account review uses a lower line to keep an account that is already well ahead under review for a
// while longer (security round 539)
export function sharpLead(u) {
  const t = u.sharp || { dev: 0, sq: 0 }, b = u.sharpBase;
  const dev = t.dev - (b ? b.dev : 0), sq = t.sq - (b ? b.sq : 0);
  return sq > 0 ? dev / Math.sqrt(sq) : 0;
}

// the reason to limit this account, or null
export function sharpWhy(u, cfg) {
  const t = u.sharp || { n: 0, dev: 0, sq: 0, over: 0 }, b = u.sharpBase;
  const s = b ? { n: t.n - b.n, dev: t.dev - b.dev, sq: t.sq - b.sq, over: t.over - b.over, pb: (t.pb || 0) - b.pb, pw: (t.pw || 0) - b.pw } : t;
  // cash-outs that put next to nothing at risk (checkpoint 1, or the bet back: u.cpx, kept by server.mjs) are left out of
  // the return line and its count of runs (security round 355): at about 100% back, enough of them pulled a winning
  // account's return under the line for next to nothing
  const x = u.cpx || {}, cb = (x.b || 0) - ((b && b.cb) || 0), cr = (x.r || 0) - ((b && b.cr) || 0), cn = (x.n || 0) - ((b && b.cn) || 0), ce = (x.e || 0) - ((b && b.ce) || 0);
  const wagered = u.wagered - (b ? b.wagered : 0) - cb, returned = u.returned - (b ? b.returned : 0) - cr, played = u.runs - (b ? b.runs : 0) - cn;
  const pb = s.pb || 0, bet = wagered - pb, back = returned - (s.pw || 0) - s.over;
  // an account from before this (no duel or pot stakes kept) is judged on its runs as before; one that plays duels or
  // pots needs that many runs and specials of its own, so its rewards from player games can't tip a few house bets
  const runs = pb ? s.n - ce : played; // s.n holds the winning checkpoint 1 cash-outs as evidence (payouts round 27), not as runs here
  if (runs >= cfg.sharpMinRuns && bet > 0 && back / bet > cfg.sharpRtp) return 'high return';
  if (s.n >= cfg.sharpZMinRuns && s.dev > 0 && s.dev > cfg.sharpZ * Math.sqrt(s.sq)) return 'steady winner';
  return null;
}
