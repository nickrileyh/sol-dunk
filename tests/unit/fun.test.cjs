// The fun branch's display-only features that lean on the engine and the bot (game.js has the rest).
const test = require('node:test');
const assert = require('node:assert');
const { E, B } = require('../helpers.cjs');

// The same search as guideTaps() in src/game.js: a strong bot's first clearing try, else its furthest one.
function guideTaps(def, seed) {
  let best = null;
  for (let k = 0; k < 6; k++) {
    const st = E.createState(def), bot = B.createBot('pro', E.makeRng('guide|' + k + '|' + seed)), taps = [];
    let tap = true;
    while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = B.decide(bot, st); }
    if (st.result === 'clear') return { taps, clear: true };
    if (!best || st.outcomes.length > best.n) best = { taps, n: st.outcomes.length, clear: false };
  }
  return best;
}

test('the new player guide finds a clearing path on early levels, and its taps replay to that clear', () => {
  let clears = 0, n = 0;
  for (const di of [0, 1]) for (let s = 0; s < 40; s++) for (let L = 1; L <= 3; L++) {
    const seed = 'guide-test-' + s, def = E.generateLevel(seed, di, L), g = guideTaps(def, seed);
    n++; if (g.clear) clears++;
    if (g.clear) assert.strictEqual(E.replay(def, g.taps).result, 'clear');
  }
  assert.ok(clears / n >= 0.98, 'guide cleared ' + clears + ' of ' + n);
});

test('a retry ghost flies the same path: replaying a try on its regenerated course matches it', () => {
  for (let s = 0; s < 30; s++) {
    const seed = 'retry-test-' + s, def = E.generateLevel(seed, 0, 1 + (s % 4));
    const st = E.createState(def), bot = B.createBot('novice', E.makeRng('r' + s)), taps = [];
    let tap = true;
    while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = B.decide(bot, st); }
    const r = E.replay(E.generateLevel(seed, 0, 1 + (s % 4)), taps);
    assert.strictEqual(r.result, st.result); assert.strictEqual(r.outcomes.join(''), st.outcomes.join(''));
  }
});
