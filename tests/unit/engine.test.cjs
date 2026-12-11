// Physics and level generation: determinism, the level rules from CLAUDE.md and the design doc, and replay.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { E, B, playBot } = require('../helpers.cjs');

const SKILLS = Object.keys(B.SKILLS);

test('engine constants match the design doc (engine v17)', () => {
  assert.equal(E.VERSION, 17);
  assert.equal(E.TICK_HZ, 120);
  assert.equal(E.HOOPS_PER_LEVEL, 6);
  assert.equal(E.LEVELS, 8);
  assert.equal(E.PHYS.G, 1350);
  assert.equal(E.PHYS.FLAP, 470);
  assert.equal(E.PHYS.VMAX, 640);
  assert.equal(E.PHYS.R, 18.7);
  assert.equal(E.PHYS.RP, 7.7);
  assert.equal(E.Y_MIN, 220);
  assert.equal(E.Y_MAX, 500);
  assert.deepEqual(E.DIFFS.map((d) => d.id), ['easy', 'hard']);
  assert.deepEqual(E.DIFFS.map((d) => d.speed), [178, 204]);
  assert.deepEqual(E.DIFFS.map((d) => d.spacing), [281, 290]);
  assert.deepEqual(E.DIFFS.map((d) => d.maxWin), [100, 1000]);
  for (const D of E.DIFFS) for (const k of ['hoopW', 'dy', 'moveP', 'moveAmp', 'tiltP', 'tiltMax']) assert.equal(D[k].length, E.LEVELS, D.id + '.' + k);
});

test('the PRNG is deterministic and in [0, 1)', () => {
  const a = E.makeRng('seed-1'), b = E.makeRng('seed-1'), c = E.makeRng('seed-2');
  const xa = [], xb = [], xc = [];
  for (let i = 0; i < 1000; i++) { xa.push(a()); xb.push(b()); xc.push(c()); }
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, xc);
  for (const v of xa) assert.ok(v >= 0 && v < 1);
  // pinned values: a change here moves every level layout and every special, so the tables would need re-measuring
  assert.deepEqual(E.hashSeed('sol-dunk'), [2602984215, 1779879913, 582583266, 3411438900]);
  const r = E.makeRng('sol-dunk');
  assert.equal(r(), 0.9536138495896012);
  assert.equal(r(), 0.09324664971791208);
  const mean = xa.reduce((s, v) => s + v, 0) / xa.length;
  assert.ok(Math.abs(mean - 0.5) < 0.05, 'mean ' + mean);
});

test('deterministic trig is close to Math.sin/cos on the angles rings use', () => {
  for (let x = -0.6; x <= 0.6; x += 0.01) {
    assert.ok(Math.abs(E.dsin(x) - Math.sin(x)) < 1e-8, 'dsin ' + x);
    assert.ok(Math.abs(E.dcos(x) - Math.cos(x)) < 1e-8, 'dcos ' + x);
  }
});

test('the same seed always builds the same level, a different seed a different one', () => {
  for (let di = 0; di < E.DIFFS.length; di++) for (let L = 1; L <= E.LEVELS; L++) {
    const a = E.generateLevel('abc', di, L), b = E.generateLevel('abc', di, L), c = E.generateLevel('abd', di, L);
    assert.deepEqual(a, b);
    assert.notDeepEqual(a.hoops.map((h) => h.y0), c.hoops.map((h) => h.y0));
  }
});

test('every regular level keeps its rings in the band, in order, with the checkpoint last', () => {
  for (let di = 0; di < E.DIFFS.length; di++) for (let L = 1; L <= E.LEVELS; L++) {
    const C = E.levelConfig(di, L);
    for (let s = 0; s < 150; s++) {
      const lv = E.generateLevel('band' + s, di, L);
      assert.equal(lv.hoops.length, E.HOOPS_PER_LEVEL);
      assert.ok(Math.abs(lv.speed - C.speed) < 1e-9);
      lv.hoops.forEach((h, i) => {
        assert.equal(h.cp, i === E.HOOPS_PER_LEVEL - 1, 'only the last ring is the checkpoint');
        assert.ok(h.y0 - h.amp >= E.Y_MIN - 1e-9 && h.y0 + h.amp <= E.Y_MAX + 1e-9, `ring ${i} out of band: ${h.y0}±${h.amp}`);
        assert.ok(Math.abs(h.w - C.hoopW) < 1e-9, 'ring width');
        if (i > 0) assert.ok(h.x > lv.hoops[i - 1].x, 'rings in order');
        if (C.moveP === 0) assert.equal(h.amp, 0, 'no moving rings where the mode has none');
        if (C.tiltP === 0) assert.equal(h.tilt, 0, 'no tilted rings where the mode has none');
        assert.ok(Math.abs(h.tilt) <= C.tiltMax * Math.PI / 180 + 1e-9, 'tilt within the level max');
        assert.ok(!h.v && !h.pw, 'regular levels carry no upright or breathing rings');
      });
      assert.ok(!lv.walls || lv.walls.length === 0, 'regular levels carry no walls');
    }
  }
});

test('deeper levels: 4% faster, spaced 4% further, never wider rings', () => {
  for (let di = 0; di < E.DIFFS.length; di++) {
    const c1 = E.levelConfig(di, 1);
    for (let L = 2; L <= E.LEVELS; L++) {
      const c = E.levelConfig(di, L), p = E.levelConfig(di, L - 1);
      assert.ok(Math.abs(c.speed / c1.speed - (1 + 0.04 * (L - 1))) < 1e-12);
      assert.ok(Math.abs(c.spacing / c.speed - c1.spacing / c1.speed) < 1e-12, 'same time between rims on every level');
      assert.ok(c.hoopW <= p.hoopW, 'rings never widen deeper in');
      assert.ok(c.moveP >= p.moveP && c.tiltP >= p.tiltP && c.dy >= p.dy, 'harder deeper in');
    }
  }
  // Easy level 1: static rings; Hard: moving rings from level 1
  assert.equal(E.levelConfig(0, 1).moveP, 0);
  assert.ok(E.levelConfig(1, 1).moveP > 0);
});

test('with no taps after the first, the ball drops to the floor before the first ring', () => {
  for (let di = 0; di < E.DIFFS.length; di++) {
    const r = E.replay(E.generateLevel('drop', di, 1), [0]);
    assert.equal(r.result, 'floor');
    assert.deepEqual(r.outcomes, []);
  }
});

test('the ceiling holds: tapping every tick never takes the ball above it, and flying over the ring misses it', () => {
  const lv = E.generateLevel('ceil', 0, 1), st = E.createState(lv);
  while (!st.done) { E.step(st, true); assert.ok(st.ball.y >= E.WORLD.CEIL + E.PHYS.R - 1e-9); }
  assert.equal(st.result, 'miss');
  assert.equal(st.missKind, 'over');
  assert.equal(st.outcomes.length, 0);
});

test('a level ends by its time limit at the latest', () => {
  const lv = E.generateLevel('t', 0, 1), st = E.createState(lv);
  let n = 0;
  while (!st.done) { E.step(st, false); n++; }
  assert.ok(n <= E.MAX_TICKS);
});

test('replaying the taps gives exactly the live result (the server pays from the replay)', () => {
  for (const skill of SKILLS) for (let di = 0; di < E.DIFFS.length; di++) for (const L of [1, 3, 5, 8]) for (let s = 0; s < 6; s++) {
    const lv = E.generateLevel('rp' + s, di, L);
    const live = playBot(lv, skill, s + ':' + L);
    const r = E.replay(lv, live.taps);
    assert.equal(r.result, live.st.result);
    assert.equal(r.missKind, live.st.missKind);
    assert.deepEqual(r.outcomes, live.st.outcomes);
    assert.equal(r.ticks, live.st.tick);
    assert.equal(r.extraTaps, 0);
    assert.deepEqual(E.replay(lv, live.taps), r, 'a second replay is identical');
  }
});

test('outcomes are swishes or rim hits, and a rim hit always follows rim contact on that ring', () => {
  let swish = 0, rim = 0;
  for (const skill of ['average', 'good', 'pro']) for (let di = 0; di < E.DIFFS.length; di++) for (let s = 0; s < 25; s++) {
    const lv = E.generateLevel('sw' + s, di, 1 + (s % 8));
    const { st, evs } = playBot(lv, skill, s);
    let touched = false, k = 0;
    for (const ev of evs) {
      if (ev & E.EV.RIM) touched = true;
      if (ev & E.EV.SCORE) {
        const o = st.outcomes[k++];
        assert.ok(o === 'S' || o === 'R');
        assert.equal(o === 'S', !touched, 'swish if and only if the rim was not touched');
        assert.equal(!!(ev & E.EV.SWISH), o === 'S');
        if (o === 'S') swish++; else rim++;
        touched = false;
      }
      if (ev & E.EV.CLEAR) assert.equal(st.result, 'clear');
    }
    assert.equal(k, st.outcomes.length);
    if (st.result === 'clear') assert.equal(st.outcomes.length, E.HOOPS_PER_LEVEL);
    else assert.ok(st.outcomes.length < E.HOOPS_PER_LEVEL);
  }
  assert.ok(swish > 0 && rim > 0, 'both kinds came up');
});

test('validTaps accepts only a sorted list of whole ticks starting at 0', () => {
  assert.equal(E.validTaps([0]), true);
  assert.equal(E.validTaps([0, 5, 9]), true);
  assert.equal(E.validTaps([]), false);
  assert.equal(E.validTaps(null), false);
  assert.equal(E.validTaps([1, 2]), false, 'must start at 0');
  assert.equal(E.validTaps([0, 5, 5]), false, 'no repeats');
  assert.equal(E.validTaps([0, 7, 6]), false, 'sorted');
  assert.equal(E.validTaps([0, 1.5]), false, 'whole ticks');
  assert.equal(E.validTaps([0, -1]), false);
  assert.equal(E.validTaps([0, '3']), false);
  assert.equal(E.validTaps([0, E.MAX_TICKS + 1]), false, 'past the time limit');
  assert.equal(E.validTaps([0, 5000], 6000), true, 'a course with its own limit');
  assert.equal(E.validTaps(Array.from({ length: 4001 }, (_, i) => i)), false, 'too many taps');
});

test('taps that never land on a tick are reported as extra, not played', () => {
  const lv = E.generateLevel('x', 0, 1);
  const r = E.replay(lv, [0, 100000]);
  assert.equal(r.extraTaps, 1);
});

// A digest of every tap and outcome the bots make on regular levels. If this changes, the engine or the bot plays
// differently: per CLAUDE.md, bump VERSION, re-run sim/run.cjs and recalibrate, then update the digest here.
test('regular levels play tap for tap the same as when the paytable was measured', () => {
  const h = crypto.createHash('sha256');
  for (const skill of SKILLS) for (let i = 0; i < 12; i++) for (let di = 0; di < E.DIFFS.length; di++) for (const L of [1, 4, 8]) {
    const { taps, st } = playBot(E.generateLevel('g' + i, di, L), skill, i);
    h.update(taps.join(',') + '|' + st.result + '|' + st.missKind + '|' + st.outcomes.join('') + ';');
  }
  assert.equal(h.digest('hex').slice(0, 16), GOLDEN, 'gameplay changed: see the rule "Physics changes need new payouts" in CLAUDE.md');
});
const GOLDEN = '8c8c714d7168d118';
