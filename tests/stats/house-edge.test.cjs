// Statistical checks with the game's own bots: the house keeps its edge in every mode (CLAUDE.md "House edge"), the
// return at checkpoints 1 to 3 is where the design doc's table puts it, and the duel course still ends everyone.
// Fixed seeds, so a run is repeatable; tolerances are about three standard errors.
//   SOL_DUNK_RUNS=8000 node --test tests/stats/   (more runs, tighter numbers)
const test = require('node:test');
const assert = require('node:assert/strict');
const { E, src, playBot } = require('../helpers.cjs');
const PAY = src('paytable.cjs');
const DU = src('duel.cjs');
const MS = src('missions.cjs');
const TR = src('trophies.cjs');
const LV = src('levels.cjs');
// what rewards add to every bet's return at most: mission SOL, trophy SOL and rakeback's volume part
const REWARDS = MS.RATE + TR.RATE + LV.VOL;

const N = +process.env.SOL_DUNK_RUNS || 3000;
const DEPTH = 3;

// play N runs to checkpoint DEPTH (or a bust); returns the return at each checkpoint for a player who cashes out there
function returns(di, skill, n) {
  const sum = new Array(DEPTH).fill(0), sq = new Array(DEPTH).fill(0);
  for (let i = 0; i < n; i++) {
    let total = 1, streak = 0, alive = true;
    for (let L = 1; L <= DEPTH; L++) {
      if (alive) {
        const { st } = playBot(E.generateLevel('edge' + i, di, L), skill, 'e' + i + ':' + L);
        const r = E.applyLevel(PAY.PAYTABLE[di][L - 1], st.outcomes, total, E.DIFFS[di].maxWin, streak);
        total = r.total; streak = r.streak;
        if (st.result !== 'clear' && !r.capped) alive = false;
      }
      const pay = alive ? total : 0;
      sum[L - 1] += pay; sq[L - 1] += pay * pay;
    }
  }
  return sum.map((s, k) => { const m = s / n; return { m, se: Math.sqrt(Math.max(0, sq[k] / n - m * m) / n) }; });
}

// the design doc's "Return at checkpoint 1 / 2 / 3" table (engine v15 to v17), and the CLAUDE.md caps
const DESIGN = {
  easy: { average: [0.90, 0.76, 0.67], good: [0.98, 0.92, 0.97] }, // pros capped at checkpoint 2 on Easy since Dec 12 (owner's choice), at 98% since Dec 13
  hard: { average: [0.77, 0.50, 0.27], good: [0.92, 0.79, 0.63] } // pros capped at 99% on Hard since Dec 11 (owner's choice)
};
const CAP = { average: [0.90, null, null], good: [0.99, 0.97, 0.97] };

for (let di = 0; di < E.DIFFS.length; di++) for (const skill of ['average', 'good']) {
  const mode = E.DIFFS[di].id;
  test(`house edge, ${mode}, ${skill} player: return at checkpoints 1-3 within the design and under the caps (${N} runs)`, () => {
    const r = returns(di, skill, N);
    const line = r.map((x) => (x.m * 100).toFixed(1) + '%').join(' / ');
    console.log(`  ${mode} ${skill}: ${line}  (design ${DESIGN[mode][skill].map((x) => Math.round(x * 100)).join(' / ')}%)`);
    r.forEach((x, k) => {
      const tol = 3 * x.se + 0.01;
      assert.ok(Math.abs(x.m - DESIGN[mode][skill][k]) <= tol, `checkpoint ${k + 1}: ${(x.m * 100).toFixed(1)}% vs design ${DESIGN[mode][skill][k] * 100}% (±${(tol * 100).toFixed(1)})`);
      const cap = CAP[skill][k];
      if (cap != null) assert.ok(x.m <= cap + 3 * x.se, `checkpoint ${k + 1}: ${(x.m * 100).toFixed(1)}% is over the ${cap * 100}% cap`);
      // with every reward at its most on top, the player still gets back less than they bet (sim/rakeback.cjs adds
      // the share of losses)
      assert.ok(x.m + 3 * x.se + REWARDS < 1, `checkpoint ${k + 1}: ${(x.m * 100).toFixed(1)}% plus ${(REWARDS * 100).toFixed(2)}% of rewards leaves the house nothing`);
    });
    // the average player loses at least 10% on every level after the first
    if (skill === 'average') for (let k = 1; k < DEPTH; k++) assert.ok(r[k].m <= r[k - 1].m * 0.9 + 3 * (r[k].se + r[k - 1].se), `level ${k + 1}`);
  });
}

test('the duel course ends everyone: bots pass about as many rings as the design doc says', () => {
  const n = Math.max(300, Math.round(N / 10));
  // design doc (300 duels each): median rings novice 5, casual 7, average 13, good 19, pro 26; a pro flies all 30
  // about a third of the time, perfect play nearly always
  const want = { novice: 5, casual: 7, average: 13, good: 19, pro: 26 };
  const got = {};
  for (const skill of Object.keys(want).concat('perfect')) {
    const rings = [];
    let all = 0;
    for (let s = 0; s < n; s++) { const { st } = playBot(DU.generate('duel' + s), skill, 'd' + s); rings.push(st.outcomes.length); if (st.result === 'clear') all++; }
    rings.sort((a, b) => a - b);
    got[skill] = { median: rings[n >> 1], all: all / n };
  }
  console.log('  duel:', JSON.stringify(got));
  for (const k in want) assert.ok(Math.abs(got[k].median - want[k]) <= 2, `${k}: median ${got[k].median} rings, design ${want[k]}`);
  assert.ok(got.pro.all >= 0.2 && got.pro.all <= 0.5, `pro flies all of it ${(got.pro.all * 100).toFixed(0)}% of the time (design: about a third)`);
  assert.ok(got.perfect.all >= 0.75, `perfect play flies all of it ${(got.perfect.all * 100).toFixed(0)}%`);
});

// where pros are capped (Hard at every checkpoint, Easy at checkpoint 2), a pro who cashes out there must stay behind
// with every reward at its most on top (a checkpoint 1 cash-out earns no rewards, so it only has to stay under 100%) (security round 143: at 99% on Easy checkpoint 2 a pro got about 100.8%);
// Easy pros past checkpoint 2 beat the house by design and the winner flag handles them
const PRO_CAPPED = { hard: [2, 3], easy: [2] };
const N_PRO = 5 * N; // pros sit about 1% from the line, so they need tighter numbers (3000 runs put Hard checkpoint 3 two points high)
for (const mode of Object.keys(PRO_CAPPED)) test(`house edge, ${mode}, pro player: behind at checkpoint${PRO_CAPPED[mode].length > 1 ? 's' : ''} ${PRO_CAPPED[mode].join(', ')} with every reward at its most (${N_PRO} runs)`, () => {
  const di = E.DIFFS.findIndex((d) => d.id === mode);
  const r = returns(di, 'pro', N_PRO);
  console.log(`  ${mode} pro: ${r.map((x) => (x.m * 100).toFixed(1) + '%').join(' / ')}  (calibrated ${mode === 'hard' ? '99 / 97 / 96' : '100 / 98 / 113'}%; uncapped Hard was 108 / 125 / 161%)`);
  if (mode === 'hard') assert.ok(r[0].m <= 1 + 3 * r[0].se, `checkpoint 1: ${(r[0].m * 100).toFixed(1)}% is over the 99% the pro cap allows`);
  for (const L of PRO_CAPPED[mode]) {
    const x = r[L - 1];
    assert.ok(x.m + 3 * x.se + REWARDS < 1, `checkpoint ${L}: ${(x.m * 100).toFixed(1)}% plus ${(REWARDS * 100).toFixed(2)}% of rewards puts a pro ahead`);
  }
});
