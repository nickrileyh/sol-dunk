// Scoring and payouts on regular runs: swish vs rim, streak tiers, the streak carrying over between levels, the
// max-win cap, cash-out totals, and the generated paytable against the house-edge rules in CLAUDE.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const { E, src, close } = require('../helpers.cjs');
const PAY = src('paytable.cjs');

const O = (s) => s.split('');
const pt = { rim: 1.1, swish: [1.2, 1.3, 1.4, 1.5, 1.6] };

test('a rim hit pays the rim multiplier and resets the streak', () => {
  const r = E.applyLevel(pt, O('R'), 1, 0, 3);
  assert.equal(r.streak, 0);
  assert.ok(close(r.total, 1.1));
});

test('swishes in a row climb the streak tiers 1 to 5, then stay on 5+', () => {
  const r = E.applyLevel(pt, O('SSSSSSS'), 1, 0, 0);
  assert.deepEqual(r.steps.map((s) => s.streak), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(r.steps.map((s) => s.m), [1.2, 1.3, 1.4, 1.5, 1.6, 1.6, 1.6]);
  assert.ok(close(r.total, 1.2 * 1.3 * 1.4 * 1.5 * 1.6 * 1.6 * 1.6));
});

test('the streak carries over between levels', () => {
  const a = E.applyLevel(pt, O('SS'), 1, 0, 0);
  const b = E.applyLevel(pt, O('S'), a.total, 0, a.streak);
  assert.equal(b.steps[0].streak, 3);
  assert.equal(b.steps[0].m, 1.4);
});

test('a rim hit in the middle of a streak starts it again', () => {
  const r = E.applyLevel(pt, O('SSRS'), 1, 0, 0);
  assert.deepEqual(r.steps.map((s) => s.m), [1.2, 1.3, 1.1, 1.2]);
});

test('the max-win cap stops the run at the cap exactly, and says on which ring', () => {
  const r = E.applyLevel({ rim: 2, swish: [2, 2, 2, 2, 2] }, O('SSSSSS'), 1, 10, 0);
  assert.equal(r.capped, true);
  assert.equal(r.total, 10);
  assert.equal(r.capIndex, 3); // 2, 4, 8, 16 -> capped on the 4th ring
  assert.equal(r.steps.length, 4);
  const none = E.applyLevel({ rim: 2, swish: [2, 2, 2, 2, 2] }, O('SS'), 1, 10, 0);
  assert.equal(none.capped, false);
  assert.equal(none.capIndex, -1);
});

test('the paytable has a row per mode and level, and never pays less than 1x a ring', () => {
  assert.equal(PAY.PAYTABLE.length, E.DIFFS.length);
  for (const rows of PAY.PAYTABLE) {
    assert.equal(rows.length, E.LEVELS);
    for (const row of rows) {
      assert.equal(row.swish.length, 5);
      assert.ok(row.rim >= 1);
      assert.ok(row.swish[0] >= row.rim, 'a swish pays at least a rim hit');
      for (let k = 1; k < 5; k++) assert.ok(row.swish[k] >= row.swish[k - 1], 'a longer streak pays at least as much');
    }
  }
});

test('deeper levels pay at least as much a ring', () => {
  for (const rows of PAY.PAYTABLE) for (let L = 1; L < rows.length; L++) {
    assert.ok(rows[L].rim >= rows[L - 1].rim);
    for (let k = 0; k < 5; k++) assert.ok(rows[L].swish[k] >= rows[L - 1].swish[k]);
  }
});

test('Easy level 1 pays 1.000x a ring (design doc)', () => {
  assert.deepEqual(PAY.PAYTABLE[0][0], { rim: 1, swish: [1, 1, 1, 1, 1] });
});

function bestWin(di) {
  let total = 1, streak = 0;
  for (let L = 1; L <= E.LEVELS; L++) {
    const r = E.applyLevel(PAY.PAYTABLE[di][L - 1], O('SSSSSS'), total, E.DIFFS[di].maxWin, streak);
    total = r.total; streak = r.streak;
    if (r.capped) return { total, capped: true, L };
  }
  return { total, capped: false };
}

test('best possible win: Easy 89x (its 100x cap never reached), Hard 394x since pros are capped at 99% there (owner, Dec 11)', () => {
  const easy = bestWin(0), hard = bestWin(1);
  assert.equal(easy.capped, false);
  assert.equal(Math.floor(easy.total), 89);
  assert.equal(hard.capped, false);
  assert.equal(Math.floor(hard.total), 394);
});

test('the tables were calibrated in edge mode with the caps CLAUDE.md gives', () => {
  const M = PAY.META;
  assert.equal(M.mode, 'edge');
  assert.equal(M.target, 0.9);
  assert.equal(M.cap1Good, 0.99);
  assert.equal(M.capGood, 0.97);
  assert.equal(M.capPro, 0.99, 'pros lose on every Hard level, so rewards on top leave them behind');
  assert.equal(M.cap1Pro, 0.99);
  assert.deepEqual(M.capProTiers, ['hard'], 'pros are capped on Hard at every level, so Easy keeps its top prize');
  assert.deepEqual(M.capProAt, [{ tier: 'easy', L: 2, cap: 0.98 }], 'on Easy, pros are capped at checkpoint 2 only (owner, Dec 12), at 98% so rewards (about 1%) leave them behind (Dec 13)');
});

test("the calibration's average player: at most 90% back at checkpoint 1, and at least 10% lost on every later level", () => {
  for (let di = 0; di < E.DIFFS.length; di++) {
    const rtp = PAY.AVG_RTP[di];
    assert.equal(rtp.length, E.LEVELS);
    assert.ok(rtp[0] <= 0.9 + 1e-9, `mode ${di} checkpoint 1: ${rtp[0]}`);
    for (let L = 1; L < rtp.length; L++) assert.ok(rtp[L] <= rtp[L - 1] * 0.9 + 1e-4, `mode ${di} checkpoint ${L + 1}: ${rtp[L]} vs ${rtp[L - 1]}`);
  }
  // the design doc's table: Easy 90 / 76 / 67 / 6% since pros are capped at checkpoint 2 there (was 90 / 79 / 67 / 6%); Hard 77 / 50 / 27 / 0% since pros are capped at 99% there (was 82 / 60 / 40 / 1%)
  const pct = (x) => Math.round(x * 100);
  assert.deepEqual([0, 1, 2, 7].map((i) => pct(PAY.AVG_RTP[0][i])), [90, 76, 67, 6]);
  assert.deepEqual([0, 1, 2, 7].map((i) => pct(PAY.AVG_RTP[1][i])), [77, 50, 27, 0]);
});

test('over whole bot runs the total never falls, never passes the cap, and a cash-out pays floor(bet x total)', () => {
  const { playBot } = require('../helpers.cjs');
  const bet = 123_456_789; // lamports
  for (const skill of ['good', 'pro', 'perfect']) for (let di = 0; di < E.DIFFS.length; di++) for (let s = 0; s < 10; s++) {
    let total = 1, streak = 0;
    for (let L = 1; L <= E.LEVELS; L++) {
      const { st } = playBot(E.generateLevel('run' + s, di, L), skill, s + '|' + L);
      const r = E.applyLevel(PAY.PAYTABLE[di][L - 1], st.outcomes, total, E.DIFFS[di].maxWin, streak);
      assert.ok(r.total >= total - 1e-12, 'never falls');
      assert.ok(r.total <= E.DIFFS[di].maxWin, 'never past the cap');
      total = r.total; streak = r.streak;
      if (r.capped || st.result !== 'clear') break;
    }
    const payout = Math.floor(bet * total); // what server/server.mjs credits
    assert.ok(payout <= bet * E.DIFFS[di].maxWin);
    assert.ok(payout >= bet);
  }
});
