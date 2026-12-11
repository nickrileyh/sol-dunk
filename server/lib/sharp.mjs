// The winner flag: which accounts keep beating the house (skilled players and bots) and get limited.
// Two tests, both from the account's own results:
//  - the line: everything returned (runs, specials, duels, pots, rewards) over everything bet is above cfg.sharpRtp.
//    A regular run counts at most cfg.sharpRunCap x its bet here, so one lucky deep run (Easy pays up to 88x) can't
//    flag an honest good player; at the old uncapped line about half the good players who play Easy to checkpoint 7
//    or 8 were flagged within 3000 runs.
//  - the evidence: the account is ahead on its runs, specials and duels by more than cfg.sharpZ standard errors of its
//    own results, from cfg.sharpZMinRuns results on (75: an Easy pro who goes to checkpoint 6 is caught about 85 bets
//    up instead of 170 at 150 runs; 40 flagged a few honest good players). This catches a steady edge below the line, such as an Easy pro who always stops at checkpoint 2
//    (about 104%), or one who mixes checkpoints to stay under it, while a single big win also widens the spread and
//    flags no one by itself.
const LAMPORTS = 1_000_000_000;

// one settled run, special or duel: bet and payout in lamports; regular = a regular run (its win is capped for the line)
export function sharpAdd(u, bet, payout, regular, cfg) {
  const s = u.sharp || (u.sharp = { n: 0, dev: 0, sq: 0, over: 0 });
  const d = (payout - bet) / LAMPORTS;
  s.n++; s.dev += d; s.sq += d * d;
  if (regular && payout > cfg.sharpRunCap * bet) s.over += payout - cfg.sharpRunCap * bet;
  return s;
}

// the reason to limit this account, or null
export function sharpWhy(u, cfg) {
  const s = u.sharp || { n: 0, dev: 0, sq: 0, over: 0 };
  if (u.runs >= cfg.sharpMinRuns && u.wagered > 0 && (u.returned - s.over) / u.wagered > cfg.sharpRtp) return 'high return';
  if (s.n >= cfg.sharpZMinRuns && s.dev > 0 && s.dev > cfg.sharpZ * Math.sqrt(s.sq)) return 'steady winner';
  return null;
}
