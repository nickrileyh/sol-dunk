// Security round 130 (91b6794): one duel or pot flight that swishes at 92% or more of its course's rings holds the account
// for a person (server/lib/botcheck.mjs, flightWhy). These hold the line exactly where it is on both courses (37 of the
// pot's 40, 28 of the duel's 30), that rims and misses don't count toward it, and that honest strong play stays well
// clear of it: the pro and good bots' flights on every pot theme and on duel courses never reach it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { ROOT, src, playBot } = require('../helpers.cjs');
const POTS = src('pots.cjs'), DU = src('duel.cjs');
const bc = () => import(path.join(ROOT, 'server', 'lib', 'botcheck.mjs'));
const flight = (s, r, rest = 'R') => Array.from({ length: s }, () => 'S').concat(Array.from({ length: r }, () => rest));

test('a flight is held from 92% of its course\'s rings swished: 37 of the pot\'s 40, 28 of the duel\'s 30', async () => {
  const { flightWhy, FLIGHT } = await bc();
  assert.equal(FLIGHT.SHARE, 0.92);
  assert.equal(POTS.RINGS, 40); assert.equal(DU.RINGS, 30);
  assert.equal(flightWhy(flight(36, 4), POTS.RINGS), null, '36 of 40 passes');
  assert.deepEqual(flightWhy(flight(37, 3), POTS.RINGS), { swishes: 37, rings: 40 });
  assert.deepEqual(flightWhy(flight(40, 0), POTS.RINGS), { swishes: 40, rings: 40 });
  assert.equal(flightWhy(flight(27, 3), DU.RINGS), null, '27 of 30 passes');
  assert.deepEqual(flightWhy(flight(28, 0), DU.RINGS), { swishes: 28, rings: 30 }, 'a flight that ends at ring 28, every one a swish');
  // only swishes count: rims, near misses and the miss that ends a flight don't
  assert.equal(flightWhy(flight(36, 4, 'G'), POTS.RINGS), null);
  assert.equal(flightWhy(flight(0, 40), POTS.RINGS), null, 'all rims');
  // counted against the whole course, not the rings the flight reached
  assert.equal(flightWhy(flight(20, 0), POTS.RINGS), null, 'a perfect flight that fell at ring 21 is not held');
  // nothing to count
  assert.equal(flightWhy([], POTS.RINGS), null);
  assert.equal(flightWhy(null, POTS.RINGS), null);
  assert.equal(flightWhy(flight(5, 0), 0), null, 'no course length, no hold');
});

test('honest strong play stays clear of the line: pro and good flights on every pot theme and on duel courses', async () => {
  const { flightWhy } = await bc();
  let top = { pot: 0, duel: 0 }, n = 0;
  for (const T of POTS.THEMES) {
    for (let s = 0; s < 12; s++) {
      const def = POTS.course('ft' + s, T.id);
      for (const sk of ['pro', 'good']) {
        const o = playBot(def, sk, T.id + s).st.outcomes, sw = o.filter((x) => x === 'S').length;
        top.pot = Math.max(top.pot, sw); n++;
        assert.equal(flightWhy(o, POTS.RINGS), null, `${sk} on ${T.id} #${s}: ${sw} swishes of ${POTS.RINGS}`);
      }
    }
  }
  for (let s = 0; s < 60; s++) {
    const def = DU.generate('ftd' + s);
    for (const sk of ['pro', 'good']) {
      const o = playBot(def, sk, 'd' + s).st.outcomes, sw = o.filter((x) => x === 'S').length;
      top.duel = Math.max(top.duel, sw); n++;
      assert.equal(flightWhy(o, DU.RINGS), null, `${sk} duel #${s}: ${sw} swishes of ${DU.RINGS}`);
    }
  }
  // and with room to spare (the commit measured pros at most 31 of 40 and 26 of 30 over 3,000 flights each)
  assert.ok(top.pot <= 34 && top.duel <= 26, 'best honest flights: ' + JSON.stringify(top) + ' over ' + n);
});
