// Rewards on top of the tables: missions that pay SOL, levels and rakeback, trophy SOL (src/missions.cjs,
// src/levels.cjs, src/trophies.cjs), and the rule that together they stay under the house's smallest edge.
const test = require('node:test');
const assert = require('node:assert/strict');
const { src, close } = require('../helpers.cjs');
const MS = src('missions.cjs');
const LV = src('levels.cjs');
const TR = src('trophies.cjs');

const T0 = Date.UTC(2026, 11, 8, 12); // a Tuesday, midday UTC

// ---------------------------------------------------------------- missions
test('mission SOL: 0.8% of play at most, needs of 2 SOL a day and 10 a week, six rounds', () => {
  assert.ok(close(MS.RATE, 0.008));
  assert.ok(close(MS.SHARES.day + MS.SHARES.week, MS.RATE));
  assert.deepEqual(MS.NEED, { day: 2, week: 10 });
  assert.equal(MS.ROUNDS, 6);
  assert.deepEqual(MS.STEPS, [1, 2.5, 5, 10, 20, 40]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((r) => MS.needAt('day', r)), [2, 5, 10, 20, 40, 80]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((r) => MS.needAt('week', r)), [10, 25, 50, 100, 200, 400]);
  // what the Missions tab and the promo quote: up to 0.4 SOL a day and 1.2 SOL a week
  assert.ok(close(MS.NEED.day * MS.SHARES.day * MS.STEPS[5], 0.4) && close(MS.NEED.week * MS.SHARES.week * MS.STEPS[5], 1.2));
});

test("a window never pays more than its share of what was played in it", () => {
  for (const win of ['day', 'week']) for (let round = 0; round < MS.ROUNDS; round++) {
    let paid = 0;
    for (let r = 0; r <= round; r++) for (let slot = 0; slot < 3; slot++) paid += MS.reward(win, slot, null, r);
    assert.ok(paid <= MS.SHARES[win] * MS.needAt(win, round) + 1e-12, `${win} round ${round + 1}`);
  }
});

test('daily and weekly missions are the same for everyone, three a round, no kind twice in a round or two rounds in a row', () => {
  // (the weekly "swish N in a row" mission is a fixed slot in rounds 1, 2 and 5, WEEK_FIXED, so it may come back)
  for (let d = 0; d < 21; d++) {
    const ts = T0 + d * MS.DAY_MS;
    for (const rounds of [MS.dailyRounds(MS.dayKey(ts)), MS.weeklyRounds(MS.weekKey(ts))]) {
      assert.equal(rounds.length, MS.ROUNDS);
      rounds.forEach((list, r) => {
        assert.equal(list.length, 3);
        const ks = list.map((m) => m.k);
        assert.equal(new Set(ks).size, 3, 'no kind twice in a round');
        if (r > 0) for (const k of ks) if (k !== 'best') assert.ok(!rounds[r - 1].some((m) => m.k === k), `${k} came back in round ${r + 1}`);
        for (const m of list) assert.ok(m.n > 0 && m.xp > 0);
      });
    }
    // rounds 1 to 3 of a day draw nine different kinds
    const first3 = [].concat(...MS.dailyRounds(MS.dayKey(ts)).slice(0, 3)).map((m) => m.k);
    assert.equal(new Set(first3).size, 9);
  }
});

test('mission windows are UTC days and Monday-start weeks', () => {
  assert.equal(MS.dayKey(Date.UTC(2026, 11, 8, 23, 59)), '2026-12-08');
  assert.equal(MS.dayEnd(T0), Date.UTC(2026, 11, 9));
  assert.equal(MS.weekKey(T0), '2026-12-07'); // Monday
  assert.equal(MS.weekKey(Date.UTC(2026, 11, 13, 23)), '2026-12-07'); // Sunday, same week
  assert.equal(MS.weekKey(Date.UTC(2026, 11, 14, 0, 1)), '2026-12-14');
});

test('facts from verified levels: swishes, streaks, points with the perfect-level bonus, clears', () => {
  const f = MS.facts([{ outcomes: 'SSSSSS', clear: true }, { outcomes: 'SRS', clear: false }]);
  assert.equal(f.swish, 8);
  assert.equal(f.best, 7, 'the streak carries into level 2');
  assert.equal(f.clears, 1);
  assert.equal(f.perfect, 1);
  assert.equal(f.greens, 1);
  assert.equal(f.fires, 1);
  assert.equal(f.novas, 1);
  assert.equal(f.level, 2);
  assert.equal(f.runs, 1);
  assert.equal(f.score, (2 + 3 + 4 + 5 + 6 + 6) + 10 + (6 + 1 + 2), 'the streak carries into level 2');
  assert.equal(MS.facts([]).runs, 0);
});

test('mission SOL waits for the play its round needs, then waits for a claim, and pays once', () => {
  let s = MS.roll({}, T0);
  const round = MS.daily(s.day, 0);
  // finish the three daily missions with an enormous level list
  const lv = Array.from({ length: 30 }, () => ({ outcomes: 'SSSSSS', clear: true, mov: '111111' }));
  let r = MS.run(s, lv, T0);
  s = r.s;
  const doneDay = r.done.filter((d) => d.win === 'day' && d.round === 0);
  assert.ok(doneDay.length >= 1, 'something got done: ' + round.map((m) => m.k + ' ' + m.n).join(', '));
  assert.equal(s.ready, 0, 'no SOL before the need is played');
  r = MS.play(s, 1.5, T0);
  assert.equal(r.ready.filter((x) => x.win === 'day').length, 0, '1.5 of 2 SOL played: nothing yet');
  r = MS.play(r.s, 0.5, T0);
  const got = r.ready.filter((x) => x.win === 'day' && x.round === 0);
  assert.equal(got.length, doneDay.length);
  s = r.s;
  const want = got.reduce((a, x) => a + x.amount, 0);
  assert.ok(close(s.ready, want));
  const c = MS.claim(s);
  assert.ok(close(c.amount, want));
  assert.equal(c.s.ready, 0);
  assert.equal(MS.claim(c.s).amount, 0, 'nothing twice');
  assert.equal(MS.claim(c.s, 'day', got[0].i).error, 'claimed');
});

test('a new UTC day starts fresh daily missions; the week carries on', () => {
  const s = MS.roll({}, T0);
  s.dp = 7; s.wp = 7;
  const next = MS.roll(s, T0 + MS.DAY_MS);
  assert.equal(next.dp, 0);
  assert.equal(next.wp, 7);
});

// ---------------------------------------------------------------- levels and rakeback
test('the level curve: 70 XP for level 2, 35 more each level, capped at 99', () => {
  assert.equal(LV.xpNeed(1), 70);
  assert.equal(LV.xpNeed(2), 105);
  assert.deepEqual(LV.lvlOf(0), { l: 1, into: 0, need: 70 });
  assert.deepEqual(LV.lvlOf(70), { l: 2, into: 0, need: 105 });
  assert.equal(LV.lvlOf(1e9).l, LV.MAX);
  assert.equal(LV.runXp({ points: 10, clears: 2, perfect: 1 }), 10 + 10 + 15);
});

test('rakeback share of run losses: 5% up to rating 2.2, falling to 2% at 2.8', () => {
  assert.equal(LV.share(0), 0.05);
  assert.equal(LV.share(2.2), 0.05);
  assert.ok(close(LV.share(2.5), 0.035));
  assert.equal(LV.share(2.8), 0.02);
  assert.equal(LV.share(5), 0.02);
  assert.equal(LV.share(NaN), 0.05);
  assert.equal(LV.LOSS, 0.05);
  assert.equal(LV.LOSS_TOP, 0.02);
  assert.equal(LV.VOL, 0.0005);
  assert.equal(LV.CAP, 0.02);
});

test('a level up releases the loss part (capped at 2% of bets) plus 0.05% of every bet', () => {
  let s = LV.fix({});
  s = LV.add(s, 'run', 100);
  s = LV.pay(s, 'run', 0); // lost it all
  const x = LV.release(s);
  assert.ok(close(x, 100 * LV.CAP + 100 * LV.VOL), 'capped: 2% not 5%');
  assert.deepEqual(s.w, [0, 0, 0, 0], 'the window starts again');
  assert.ok(close(LV.claim(s), x));
  assert.ok(close(s.paid, x));
  assert.equal(LV.claim(s), 0);
});

test('a winning window gets only the volume part, and runs and challenges are netted apart', () => {
  let s = LV.fix({});
  s = LV.add(s, 'run', 100); s = LV.pay(s, 'run', 150);
  assert.ok(close(LV.release(s), 100 * LV.VOL));
  s = LV.fix({});
  s = LV.add(s, 'run', 100); s = LV.pay(s, 'run', 150); // won 50 on runs
  s = LV.add(s, 'duel', 10); s = LV.pay(s, 'duel', 0); // lost 10 on a duel
  assert.ok(close(LV.release(s), 110 * LV.VOL + 10 * LV.LOSS), 'a run win does not cancel a challenge loss');
});

test("a strong player's run losses get 2%, challenges always the full 5%", () => {
  let s = LV.fix({});
  s = LV.rate(s, 3);
  s = LV.add(s, 'run', 10); s = LV.pay(s, 'run', 9); // lost 1 on runs
  s = LV.add(s, 'special', 10); s = LV.pay(s, 'special', 9); // lost 1 on a special
  assert.ok(close(LV.lossPart(s), 1 * LV.LOSS_TOP + 1 * LV.LOSS));
});

test('whole-lamport release keeps the fraction for next time', () => {
  let s = LV.fix({});
  s = LV.add(s, 'run', 1001);
  const x = LV.release(s, true);
  assert.ok(Number.isInteger(x));
  assert.ok(s.v > 0 && s.v < 1);
});

// ---------------------------------------------------------------- trophies
test('fifteen trophies paying XP x 0.0001 SOL: 0.001 to 0.025 each, 0.085 for all', () => {
  assert.equal(TR.LIST.length, 15);
  assert.equal(new Set(TR.LIST.map((t) => t.id)).size, 15);
  const rewards = TR.LIST.map((t) => TR.reward(t));
  assert.ok(close(Math.min(...rewards), 0.001));
  assert.ok(close(Math.max(...rewards), 0.025));
  assert.ok(close(rewards.reduce((a, b) => a + b, 0), 0.085));
  assert.equal(TR.RATE, 0.002);
});

test('trophies come from verified levels, once each', () => {
  let r = TR.run({}, [{ outcomes: 'SSSRSS', clear: true }], { paid: true, total: 1.5 }, 1);
  assert.deepEqual(r.earned.sort(), ['cp1', 'fire3', 'swish1'].sort());
  r = TR.run(r.s, [{ outcomes: 'S', clear: false }], {}, 2);
  assert.deepEqual(r.earned, [], 'nothing twice');
  r = TR.run(r.s, [{ outcomes: 'RRRRRR', clear: true }], { hard: true }, 3);
  assert.deepEqual(r.earned, ['legend']);
  const champ = TR.run({}, Array.from({ length: 8 }, () => ({ outcomes: 'RRRRRR', clear: true })), {}, 4);
  assert.ok(champ.earned.includes('champion') && champ.earned.includes('deep6') && champ.earned.includes('deep4'));
});

test('trophy SOL is claimable only up to 0.2% of everything bet, smallest first', () => {
  const s = TR.run({}, [{ outcomes: 'SSSSSS', clear: true }], { paid: true, total: 3 }, 1).s;
  const earned = Object.keys(s.e);
  assert.ok(earned.length >= 4);
  assert.equal(TR.claim(s, 'swish1', 0).error, 'more', 'a fresh account must bet first');
  assert.equal(TR.claim(s, 'nope', 100).error, 'unknown');
  for (const id of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) assert.equal(TR.claim(s, id, 100).error, 'unknown', 'a built-in name is not a trophy: ' + id);
  assert.equal(TR.claim(s, 'champion', 100).error, 'locked');
  // 0.001 SOL needs 0.5 SOL bet
  assert.equal(TR.claim(s, 'swish1', 0.49).error, 'more');
  const c = TR.claim(s, 'swish1', 0.5);
  assert.ok(close(c.amount, 0.001));
  assert.equal(TR.claim(s, 'swish1', 1e6).error, 'claimed');
  const v = TR.view(s, 1e6);
  assert.ok(v.claimed <= TR.RATE * 1e6);
  const can = TR.view(s, 1.0).list.filter((x) => x.can).map((x) => x.reward);
  assert.ok(can.reduce((a, b) => a + b, 0) + TR.claimed(s) <= TR.RATE * 1.0 + 1e-12);
});

// ---------------------------------------------------------------- together
test('mission SOL + trophy SOL + rakeback volume stay under the 2% edge against a good player (0.8% + 0.2% + 0.05%)', () => {
  // the design's smallest edge against a good player: Easy pays them back 98% at checkpoint 1 (tests/stats measures it
  // against these three); sim/rakeback.cjs plays the share of losses on top
  assert.ok(MS.RATE + TR.RATE + LV.VOL < 0.02 * 0.55, "the three take at most 55% of it");
  assert.ok(MS.RATE <= 0.008 + 1e-12, 'mission shares: raise a need, not a share');
});
