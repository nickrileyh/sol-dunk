// The winner flag: which accounts keep beating the house (skilled players and bots) and get limited.
// Only play against the house counts: duels and pots are player against player (the house keeps a rake whoever wins),
// so their stakes and wins are kept apart (sharpPvp) and a strong duelist or pot winner isn't flagged for it. Bots in
// those games are caught by the tap and swish checks instead. Two tests, both from the account's own results:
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

// one settled run or special: bet and payout in lamports; regular = a regular run (its win is capped for the line)
export function sharpAdd(u, bet, payout, regular, cfg) {
  const s = state(u);
  const d = (payout - bet) / LAMPORTS;
  s.n++; s.dev += d; s.sq += d * d;
  if (regular && payout > cfg.sharpRunCap * bet) s.over += payout - cfg.sharpRunCap * bet;
  return s;
}

// a duel or pot stake (bet, when it counts in u.wagered) or win (won, when it counts in u.returned), in lamports
export function sharpPvp(u, bet, won) {
  const s = state(u);
  s.pb = (s.pb || 0) + bet; s.pw = (s.pw || 0) + won;
  return s;
}

// the reason to limit this account, or null
export function sharpWhy(u, cfg) {
  const s = u.sharp || { n: 0, dev: 0, sq: 0, over: 0 };
  const pb = s.pb || 0, bet = u.wagered - pb, back = u.returned - (s.pw || 0) - s.over;
  // an account from before this (no duel or pot stakes kept) is judged on its runs as before; one that plays duels or
  // pots needs that many runs and specials of its own, so its rewards from player games can't tip a few house bets
  const runs = pb ? s.n : u.runs;
  if (runs >= cfg.sharpMinRuns && bet > 0 && back / bet > cfg.sharpRtp) return 'high return';
  if (s.n >= cfg.sharpZMinRuns && s.dev > 0 && s.dev > cfg.sharpZ * Math.sqrt(s.sq)) return 'steady winner';
  return null;
}
