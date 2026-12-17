// Challenges: the daily pot, duels and special levels (src/pots.cjs, src/duel.cjs, src/special.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const { E, src, playBot, close } = require('../helpers.cjs');
const POTS = src('pots.cjs');
const DU = src('duel.cjs');
const SP = src('special.cjs');
const MS = src('missions.cjs');

// ---------------------------------------------------------------- daily pot
test('pot constants match CLAUDE.md: 10% rake, places half / three tenths / a fifth, 40 rings, 4-minute cutoff', () => {
  assert.equal(POTS.RAKE, 0.1);
  assert.equal(POTS.ENTRY, 0.05);
  assert.deepEqual(POTS.PLACES, [0.5, 0.3, 0.2]);
  assert.ok(close(POTS.PLACES.reduce((a, b) => a + b, 0), 1));
  assert.equal(POTS.RINGS, 40);
  assert.equal(POTS.CUTOFF_MS, 4 * 60000);
  assert.deepEqual(POTS.THEMES.map((t) => t.id), ['streak', 'tour', 'storm', 'lungs', 'steeple']);
});

test('each UTC day has one theme, and the five take turns', () => {
  const day0 = Date.UTC(2026, 11, 1);
  const seen = [];
  for (let d = 0; d < 10; d++) {
    const key = POTS.dayKey(day0 + d * POTS.DAY_MS + 3600e3);
    assert.equal(POTS.themeFor(key).id, POTS.themeFor(POTS.dayKey(day0 + d * POTS.DAY_MS + 80000e3)).id, 'same all day');
    seen.push(POTS.themeFor(key).id);
  }
  assert.deepEqual(seen.slice(0, 5).sort(), POTS.THEMES.map((t) => t.id).sort());
  assert.deepEqual(seen.slice(5), seen.slice(0, 5));
  assert.equal(POTS.closesAt('2026-12-11'), Date.UTC(2026, 11, 12));
});

test("the day's course is the same for everyone, 40 rings, ring 0 always plain, and retired themes still build", () => {
  for (const T of POTS.THEMES.concat(POTS.RETIRED)) {
    const a = POTS.course('seed-x', T.id), b = POTS.course('seed-x', T);
    assert.deepEqual(a, b);
    assert.equal(a.hoops.length, POTS.RINGS);
    const h0 = a.hoops[0];
    assert.ok(!h0.v && !h0.pw && h0.amp === 0 && h0.tilt === 0, T.id + ': ring 0 is plain');
    for (const h of a.hoops) assert.ok(h.w >= DU.W_MIN, T.id + ': no ring tighter than W_MIN');
    if (T.wall) assert.ok(a.walls && a.walls.length > 0, T.id + ' has walls');
    else assert.ok(!a.walls, T.id + ' has no walls');
  }
});

test('pot standings: score first, then rings; level on both share a place', () => {
  const list = POTS.standings([
    { id: 'a', score: 30, rings: 12 }, { id: 'b', score: 40, rings: 9 }, { id: 'c', score: 30, rings: 12 }, { id: 'd', score: 30, rings: 15 }
  ]);
  assert.deepEqual(list.map((e) => e.id + e.place), ['b1', 'd2', 'a3', 'c3']);
  // a long streak of swishes beats a longer flight of rim hits
  const streak = { score: DU.score('SSSSSS'.split('')), rings: 6 }, rims = { score: DU.score('RRRRRRRRRR'.split('')), rings: 10 };
  assert.ok(POTS.better(streak, rims));
  assert.equal(POTS.placeOf({ score: 31, rings: 1 }, [{ score: 40, rings: 1 }, { score: 30, rings: 50 }]), 2);
});

test('settling a pot in lamports conserves every lamport and the house keeps at least 10%', () => {
  const r = POTS.rng('settle');
  for (let t = 0; t < 400; t++) {
    const n = Math.floor(r() * 7), paidIn = Math.floor(r() * 5e9), carry = Math.floor(r() * 1e9);
    const list = POTS.standings(Array.from({ length: n }, (_, i) => ({ id: 'p' + i, score: Math.floor(r() * 4), rings: Math.floor(r() * 3) })));
    const s = POTS.settle(paidIn, carry, list, true);
    const paid = Object.values(s.pays).reduce((a, b) => a + b, 0);
    assert.equal(paid + s.rake + s.carry, paidIn + carry, 'every lamport accounted for');
    assert.ok(s.rake >= Math.ceil(paidIn * POTS.RAKE));
    for (const v of Object.values(s.pays)) assert.ok(Number.isInteger(v) && v >= 0);
    if (!n) assert.deepEqual(s.pays, {});
  }
});

test('pot shares: one player takes it all, two share 5:3, three take half / 3 tenths / a fifth, ties split', () => {
  const P = (ids) => POTS.standings(ids.map(([id, score]) => ({ id, score, rings: 1 })));
  const pool = 9000; // carry only, so no rake
  assert.deepEqual(POTS.settle(0, pool, P([['a', 5]]), true).pays, { a: 9000 });
  // 0.3 / 0.8 of 9000 is 3375, but the float product floors to 3374: the odd lamport goes to the house's rake
  const two = POTS.settle(0, pool, P([['a', 5], ['b', 4]]), true);
  assert.equal(two.pays.a, 5625);
  assert.ok(two.pays.b >= 3374 && two.pays.b <= 3375);
  assert.equal(two.pays.a + two.pays.b + two.rake, pool);
  assert.deepEqual(POTS.settle(0, pool, P([['a', 5], ['b', 4], ['c', 3], ['d', 1]]), true).pays, { a: 4500, b: 2700, c: 1800 });
  assert.deepEqual(POTS.settle(0, pool, P([['a', 5], ['b', 5], ['c', 3]]), true).pays, { a: 3600, b: 3600, c: 1800 });
  // a tie for third shares third place
  assert.deepEqual(POTS.settle(0, pool, P([['a', 5], ['b', 4], ['c', 3], ['d', 3]]), true).pays, { a: 4500, b: 2700, c: 900, d: 900 });
  // nobody played: everything rolls over
  assert.deepEqual(POTS.settle(0, pool, [], true), { pays: {}, rake: 0, carry: 9000, pool: 9000 });
});

test('the pot never takes a side: the rake is the same whoever wins', () => {
  const a = POTS.settle(1e9, 0, POTS.standings([{ id: 'x', score: 9, rings: 1 }, { id: 'y', score: 1, rings: 1 }]), true);
  const b = POTS.settle(1e9, 0, POTS.standings([{ id: 'x', score: 1, rings: 1 }, { id: 'y', score: 9, rings: 1 }]), true);
  assert.equal(a.rake, b.rake);
  assert.ok(close(POTS.poolOf(1, 0), 0.9));
});

// ---------------------------------------------------------------- duels
test('duel constants: stakes up to 1 SOL, 10% rake, 30 rings', () => {
  assert.equal(DU.MAX_STAKE, 1);
  assert.equal(Math.max(...DU.STAKES), DU.MAX_STAKE);
  assert.equal(DU.RAKE, 0.1);
  assert.equal(DU.RINGS, 30);
});

test('duel copy check: a replay of the mark\'s taps is a copy; a few shared taps, or a short mark, are not', () => {
  const mark = [0]; for (let t = 30; t < 30 * 40; t += 30) mark.push(t);
  assert.equal(DU.copied(mark, mark).copy, true);
  assert.equal(DU.copied(mark, mark.map((t, i) => (i ? t + 2 : 0))).copy, true); // within COPY_TICKS
  assert.equal(DU.copied(mark, mark.map((t, i) => (i ? t + 3 : 0))).copy, false); // past it: only the first tap matches
  assert.equal(DU.copied(mark, mark.slice(0, Math.ceil(mark.length * 0.6))).copy, true); // the first 60%, then its own way
  assert.equal(DU.copied(mark, mark.slice(0, Math.floor(mark.length * 0.5))).copy, false);
  assert.equal(DU.copied(mark.slice(0, 11), mark.slice(0, 11)).copy, false); // under COPY_MIN taps: too little to judge
  assert.equal(DU.copied(null, mark).copy, false);
  assert.equal(DU.copied(mark, 'nope').copy, false);
});

test('duel score: a rim hit 1, a swish 2 plus 1 for each swish in a row before it, up to 6', () => {
  const S = (s) => DU.score(s.split(''));
  assert.equal(S(''), 0);
  assert.equal(S('R'), 1);
  assert.equal(S('S'), 2);
  assert.equal(S('SS'), 5);
  assert.equal(S('SSSSSS'), 2 + 3 + 4 + 5 + 6 + 6);
  assert.equal(S('SSRS'), 2 + 3 + 1 + 2);
});

test('the pot, the duel and the missions score a run the same way (the HUD number)', () => {
  const r = POTS.rng('score');
  for (let t = 0; t < 300; t++) {
    const o = Array.from({ length: 1 + Math.floor(r() * 30) }, () => (r() < 0.6 ? 'S' : 'R')).join('');
    // missions add a bonus for a perfect level; a level that isn't cleared gets none
    assert.equal(MS.facts([{ outcomes: o, clear: false }]).score, DU.score(o.split('')), o);
  }
});

test('duel winner: more rings, then the higher score, then a split; winner takes 1.8x the stake', () => {
  assert.equal(DU.compare({ rings: 5, score: 1 }, { rings: 4, score: 30 }), 1);
  assert.equal(DU.compare({ rings: 5, score: 9 }, { rings: 5, score: 10 }), -1);
  assert.equal(DU.compare({ rings: 5, score: 9 }, { rings: 5, score: 9 }), 0);
  for (const stake of DU.STAKES) {
    const lamports = Math.round(stake * 1e9);
    assert.equal(DU.pot(lamports), Math.round(1.8 * lamports));
    const win = DU.payouts(lamports, 1), lose = DU.payouts(lamports, -1), tie = DU.payouts(lamports, 0);
    assert.deepEqual(win, { a: DU.pot(lamports), b: 0 });
    assert.deepEqual(lose, { a: 0, b: DU.pot(lamports) });
    assert.ok(tie.a === tie.b && tie.a + tie.b <= DU.pot(lamports));
    for (const p of [win, lose, tie]) assert.ok(p.a + p.b <= 2 * lamports - 2 * Math.round(lamports * DU.RAKE), 'the house keeps its rake');
  }
});

test('the duel course is the same from one seed, starts wide and still, and gets harder ring by ring', () => {
  const a = DU.generate('s1'), b = DU.generate('s1');
  assert.deepEqual(a, b);
  assert.equal(a.hoops.length, DU.RINGS);
  assert.equal(a.maxTicks, E.TICK_HZ * (20 + 3 * DU.RINGS));
  a.hoops.forEach((h, i) => {
    if (i < 3) assert.equal(h.amp, 0, 'first rings still');
    if (i < 5) assert.equal(h.tilt, 0, 'no lean early on');
    assert.ok(h.w >= DU.W_MIN);
    assert.ok(h.y0 - h.amp >= E.Y_MIN - 1e-9 && h.y0 + h.amp <= E.Y_MAX + 1e-9);
  });
  for (let i = 1; i < 40; i++) assert.ok(DU.ringConfig(i).w <= DU.ringConfig(i - 1).w, 'rims only tighten');
  assert.ok(!a.walls, 'a duel has no walls');
});

test('a course feature tilt(i) forces a lean (true) or keeps rings level (false), and leaves every other ring as it was', () => {
  const base = DU.generate('tf1'), on = DU.generate('tf1', DU.RINGS, { tilt: () => true }), off = DU.generate('tf1', DU.RINGS, { tilt: () => false });
  assert.ok(on.hoops.every((h) => h.tilt !== 0), 'every ring leans');
  assert.ok(off.hoops.every((h) => h.tilt === 0), 'no ring leans');
  // the same draws: positions, sizes and motion match the plain course, so duels and pots are untouched
  for (const c of [on, off]) c.hoops.forEach((h, i) => { const b = base.hoops[i]; assert.equal(h.w, b.w); assert.equal(h.amp, b.amp); assert.equal(h.x, b.x); });
  // a ring that leans on the plain course leans the same way when forced
  base.hoops.forEach((b, i) => { if (b.tilt) assert.equal(on.hoops[i].tilt, b.tilt); });
});

test('duel flights: a stop never adds a ring, and fly() agrees with the engine replay', () => {
  for (let s = 0; s < 8; s++) {
    const def = DU.generate('fly' + s), { taps, st } = playBot(def, 'good', s);
    const full = DU.fly(def, taps);
    assert.equal(full.rings, st.outcomes.length);
    assert.equal(full.score, DU.score(st.outcomes));
    const stop = DU.fly(def, taps, Math.floor(st.tick / 2));
    assert.ok(stop.rings <= full.rings);
    assert.equal(stop.result === 'stopped' || stop.result === full.result, true);
  }
});

// ---------------------------------------------------------------- special levels
test('special prizes, stakes and the staircase ratio match CLAUDE.md', () => {
  assert.deepEqual(SP.SLOTS, [2, 3, 5]);
  assert.equal(SP.TARGET, 0.9);
  assert.equal(SP.MAX_STAKE, 0.2);
  assert.equal(SP.PER_SLOT, 5);
  assert.equal(SP.PER_DAY, 3);
  for (const x of SP.SLOTS) {
    const p = SP.TARGET / x;
    assert.ok(close(SP.up(x) / SP.down(x), (1 - p) / p), 'up / down = (1 - p) / p for p = 90% / prize');
  }
  assert.deepEqual(SP.SLOTS.map((x) => SP.down(x)), [SP.DOWN, SP.DOWN, SP.DOWN / 2], 'the 5x steps are half size');
});

test('a stake opens at ten of it in regular-run bets, at least 0.5 SOL', () => {
  assert.equal(SP.unlockFor(null), 0.5);
  assert.equal(SP.unlockFor(0.01), 0.5);
  assert.equal(SP.unlockFor(0.05), 0.5);
  assert.equal(SP.unlockFor(0.1), 1);
  assert.equal(SP.unlockFor(0.2), 2);
});

test("one stake's attempts never move another stake's level", () => {
  let R = SP.blank();
  const before = SP.levelOf(R, 1, 0.1);
  for (let i = 0; i < 5; i++) R = SP.addSpecial(R, 1, i % 2 === 0, 6, 0.2);
  assert.equal(SP.levelOf(R, 1, 0.1), Math.max(before, SP.levelOf(R, 1, 0.1)), 'an unplayed stake starts no lower');
  const at02 = SP.levelAt(R, 1, 0.2);
  R = SP.addSpecial(R, 1, false, 3, 0.1);
  assert.equal(SP.levelAt(R, 1, 0.2), at02, 'playing 0.1 left 0.2 alone');
});

test('missing on purpose at a small stake cannot lower where a bigger stake starts', () => {
  let R = SP.blank();
  for (let i = 0; i < 6; i++) R = SP.addSpecial(R, 2, true, 12, 0.05); // climbs at 0.05
  const top = SP.levelAt(R, 2, 0.05);
  for (let i = 0; i < 12; i++) R = SP.addSpecial(R, 2, false, 1, 0.05); // then misses on purpose
  assert.ok(SP.levelAt(R, 2, 0.05) < top - 1, 'the 0.05 level came down');
  assert.ok(SP.levelOf(R, 2, 0.2) >= Math.min(SP.D_MAX, top) - SP.PEAK_MARGIN - 1e-9, 'a new 0.2 stake starts near the top level played');
});

test('a clear raises the level by up(prize), a miss lowers it by down(prize)', () => {
  let R = SP.blank();
  const d0 = SP.levelOf(R, 2);
  R = SP.addSpecial(R, 2, true, 10);
  assert.ok(Math.abs(SP.levelAt(R, 2) - (d0 + SP.up(5, 0))) < 1e-4);
  R = SP.addSpecial(R, 2, false, 3);
  assert.ok(Math.abs(SP.levelAt(R, 2) - (d0 + SP.up(5, 0) - SP.down(5, 1))) < 1e-4);
});

test('the first tries at 5x take full steps, then half steps', () => {
  let R = SP.blank();
  for (let i = 0; i < SP.FAST_TRIES; i++) R = SP.addSpecial(R, 2, false, 1);
  const a = SP.levelAt(R, 2);
  R = SP.addSpecial(R, 2, false, 1);
  assert.equal(SP.down(5, 0), SP.DOWN, 'full step at first');
  assert.ok(Math.abs(SP.levelAt(R, 2) - Math.max(SP.D_MIN, a - SP.DOWN5)) < 1e-4, 'half step after FAST_TRIES');
  // a level saved before tries were counted is treated as settled
  const old = SP.blank(); old.d[2] = 3; delete old.n;
  const b = SP.addSpecial(old, 2, false, 1);
  assert.ok(Math.abs(SP.levelAt(b, 2) - (3 - SP.DOWN5)) < 1e-4);
});

test("each day has five specials a prize, no twist twice, the same for everyone", () => {
  for (let d = 0; d < 14; d++) {
    const day = POTS.dayKey(Date.UTC(2026, 11, 1) + d * SP.DAY_MS);
    const q = SP.queuesFor(day);
    assert.deepEqual(SP.queuesFor(day), q);
    assert.equal(q.length, 3);
    const ids = [].concat(...q).map((r) => r.id);
    for (const slot of q) assert.equal(slot.length, SP.PER_SLOT);
    assert.equal(new Set(ids).size, ids.length, day + ': no twist twice');
    // each prize opens with a wall course, a new-ring course or a new layout, one of each a day
    const firsts = q.map((s) => s[0]);
    assert.equal(firsts.filter((r) => r.ob).length, 1);
    assert.equal(firsts.filter((r) => r.fx).length, 1);
    assert.equal(firsts.filter((r) => r.lay).length, 1);
  }
});

test('every twist: the same seed builds the same course, ring i never depends on the length, and the time limit is 20 s + 3 s a ring (45 s at least)', () => {
  for (const R of SP.RECIPES) for (const g of [0, 4, SP.GRADES.length - 1]) {
    const long = SP.generate('tw', R.id, g, 24), short = SP.generate('tw', R.id, g, 10);
    assert.deepEqual(SP.generate('tw', R.id, g, 24), long, R.id);
    assert.equal(long.hoops.length, 24);
    for (let i = 0; i < 10; i++) {
      const a = { ...long.hoops[i] }, b = { ...short.hoops[i] };
      delete a.cp; delete b.cp;
      assert.deepEqual(b, a, `${R.id} grade ${g}: ring ${i} changed with the course length`);
    }
    assert.ok(long.hoops[23].cp && short.hoops[9].cp, 'the last ring is the finish');
    for (const lv of [long, short]) {
      const want = Math.max(45, 20 + 3 * lv.hoops.length) * E.TICK_HZ;
      assert.equal(lv.maxTicks, want, `${R.id}: maxTicks`);
    }
  }
});

test('perfect play clears the easiest grade of every twist most of the time', () => {
  for (const R of SP.RECIPES) {
    let won = 0;
    for (let s = 0; s < 6; s++) if (playBot(SP.generate('pp' + s, R.id, 0, 8), 'perfect', s).st.result === 'clear') won++;
    assert.ok(won >= 4, `${R.id}: perfect cleared ${won}/6 at grade 0`);
  }
});

test("past the hardest special course, the chance shown is never above a flawless player's (sim/hardest.cjs)", () => {
  // rush at the top level used to read about 1 in 1 (the fit run past the bots), where the flawless bot clears about 1 in 5
  assert.deepEqual(Object.keys(SP.HARDEST).sort(), SP.RECIPES.map((r) => r.id).sort(), 'every twist has its hardest course measured');
  let capped = 0;
  for (const R of SP.RECIPES) for (const x of SP.SLOTS) for (const d of [3, 4, 4.5, SP.D_MAX]) {
    const c = SP.courseFor(d, R.id, x), hardest = c.g === SP.GRADES.length - 1 && c.n === SP.N_MAX;
    if (c.capped) { capped++; assert.ok(hardest && c.chance <= SP.HARDEST[R.id] + 1e-9, `${R.id} ${x}x at ${d}: ${JSON.stringify(c)}`); }
    if (hardest) assert.ok(c.chance <= SP.HARDEST[R.id] + 1e-9 || !c.capped && c.chance <= SP.TARGET / x + 1e-9, `${R.id} ${x}x at ${d} reads ${c.chance}`);
    else assert.ok(!c.capped && c.chance <= SP.TARGET / x + 1e-9, `${R.id} ${x}x at ${d}: ${JSON.stringify(c)}`);
  }
  assert.ok(capped > 0, 'some twist reaches its hardest course at the top level');
  const rush = SP.courseFor(SP.D_MAX, 'rush', 2);
  assert.ok(rush.capped && rush.chance <= 0.25, 'rush at the top level: ' + JSON.stringify(rush));
});

test('past the fitted scale the courses keep getting harder, to the hardest at D_TOP and above (sim/flawless.cjs)', () => {
  assert.ok(SP.D_FIT < SP.D_TOP && SP.D_TOP < SP.D_MAX);
  const G = SP.GRADES.length - 1;
  for (const R of SP.RECIPES) for (const x of SP.SLOTS) {
    let last = 0;
    for (let d = SP.D_FIT + 0.05; d <= SP.D_MAX + 1e-9; d += 0.05) {
      const c = SP.courseFor(d, R.id, x);
      assert.ok(c.g === G && c.n >= last, `${R.id} ${x}x at ${d.toFixed(2)}: ${JSON.stringify(c)} after ${last} rings`);
      assert.ok(c.chance <= SP.TARGET / x + 1e-9, `${R.id} ${x}x at ${d.toFixed(2)} reads ${c.chance}`);
      if (d >= SP.D_TOP - 1e-9) assert.equal(c.n, SP.N_MAX, `${R.id} ${x}x: the hardest course from D_TOP`);
      last = c.n;
    }
  }
});

test("a twist only comes up at a prize where a flawless player can't beat its hardest course", () => {
  for (const R of SP.RECIPES) for (const x of SP.SLOTS) assert.equal(SP.dealt(R.id, x), SP.HARDEST[R.id] * x <= SP.DEALT_MAX + 1e-9, R.id + ' ' + x);
  assert.ok(!SP.SLOTS.some((x) => SP.dealt('needle', x)), "Needle's hardest course is too easy for a flawless player at any prize");
  let prev = [];
  for (let d = 0; d < 400; d++) {
    const day = POTS.dayKey(Date.UTC(2026, 11, 1) + d * SP.DAY_MS), q = SP.queuesFor(day);
    q.forEach((slot, k) => {
      assert.equal(slot.length, SP.PER_SLOT, day);
      for (const R of slot) assert.ok(SP.dealt(R.id, SP.SLOTS[k]), `${day}: ${R.id} at ${SP.SLOTS[k]}x`);
    });
    const ids = [].concat(...q).map((r) => r.id), firsts = q.map((s) => s[0]);
    assert.equal(new Set(ids).size, ids.length, day + ': no twist twice');
    assert.ok(['ob', 'fx', 'lay'].every((f) => firsts.filter((r) => r[f]).length === 1), day + ': one opener of each kind');
    assert.ok(!firsts.some((r) => prev.includes(r.id)), day + ': no opener two days running');
    assert.ok(q.every((s) => !s[1].ob && !s[1].fx && !s[1].lay), day + ': the ring twists come second');
    prev = firsts.map((r) => r.id);
  }
});
