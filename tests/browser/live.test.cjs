// Bug 36 (fa16432): a special or a duel cut off by a reload is finished at the next boot from its save. A damaged
// save must never hang the page, pay a made-up amount or put NaN in Stats: an entry that can't be read was already
// paid and settles nothing; a duel whose rival can't be read is a loss, never a made-up win. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

// raw JSON on purpose: 1e999 reads back as Infinity
const seed = (live) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.balance', '10'); localStorage.setItem('soldunk.live', ${JSON.stringify(live)});`;
async function boot(live) {
  const { ctx, page, errors } = await open(PHONE, seed(live));
  await page.waitForTimeout(900);
  const r = await page.evaluate(() => {
    const s = __solDunk.stats, h = s.history[0] || null, duel = JSON.parse(localStorage.getItem('soldunk.duel') || 'null');
    return {
      bal: __solDunk.bal(), left: localStorage.getItem('soldunk.live'), returned: s.returned,
      h: h && { kind: h.kind, payout: h.payout, result: h.result }, losses: duel && duel.l,
      bad: /Infinity|NaN/.test(JSON.stringify(s)) || /Infinity|NaN/.test(document.body.innerText),
    };
  });
  return { ctx, page, errors, r };
}

const duel = (cur) => JSON.stringify({ kind: 'duel', cur: Object.assign({ seed: 'abc', serverSeed: 's', clientSeed: 'c', nonce: 1, fee: 0.1, rival: { name: 'Rival', taps: [], rings: 3, score: 50 } }, cur) });
const special = (cur) => JSON.stringify({ kind: 'special', cur: Object.assign({ seed: 'abc', serverSeed: 's', clientSeed: 'c', nonce: 1, recipe: 'needle', g: 0, n: 12, slot: 0, fee: 0.1, prize: 0.2 }, cur) });

test('a damaged duel save: an unreadable entry settles nothing, an unreadable rival is a loss', { skip, timeout: 180000 }, async () => {
  const cases = [
    [duel({ fee: 'x' }), 'none', 'an entry in text'],
    [duel({ fee: -1 }), 'none', 'a negative entry'],
    [duel({ fee: 5 }), 'none', 'an entry past the most a duel takes'],
    [duel({ seed: 7 }), 'none', 'a course that isn\'t text'],
    [duel({ rival: null }), 'lost', 'no rival'],
    [duel({ rival: { rings: 99, score: 50 } }), 'lost', 'a rival past the last ring'],
    [duel({ rival: { rings: 3, score: -5 } }), 'lost', 'a rival with a negative score'],
    [duel({ rival: { rings: 1.5, score: 50 } }), 'lost', 'a rival with part of a ring'],
    [duel({}), 'lost', 'a sound save: the rival flew 3 rings, the cut-off flight none'],
  ];
  // 1e999 by hand: JSON.stringify writes Infinity as null
  cases.push([duel({}).replace('"fee":0.1', '"fee":1e999'), 'none', 'an endless entry']);
  cases.push([duel({}).replace('"rings":3', '"rings":1e999'), 'lost', 'a rival with endless rings']);
  for (const [live, want, why] of cases) {
    const { ctx, errors, r } = await boot(live);
    try {
      assert.equal(r.left, 'null', 'the save is cleared (' + why + ')');
      assert.equal(r.bad, false, 'no NaN or Infinity (' + why + ') ' + JSON.stringify(r));
      assert.equal(r.bal, 10, 'nothing paid (' + why + ') ' + JSON.stringify(r));
      assert.equal(r.returned, 0, 'nothing counted as returned (' + why + ')');
      if (want === 'none') assert.equal(r.h, null, 'nothing settled (' + why + ')');
      else {
        assert.deepEqual(r.h, { kind: 'duel', payout: 0, result: 'lost' }, 'settled as a loss (' + why + ')');
        assert.equal(r.losses, 1, 'one loss in the duel record (' + why + ')');
      }
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});

test('a damaged special save settles nothing and never hangs the page; a sound one is a miss', { skip, timeout: 180000 }, async () => {
  const cases = [
    [special({ recipe: '__proto__' }), 'a recipe that isn\'t one'],
    [special({ recipe: 'nope' }), 'an unknown recipe'],
    [special({ g: 99 }), 'a grade past the last'],
    [special({ n: 500 }), 'a course far past the longest'],
    [special({ n: 2 }), 'a course shorter than the shortest'],
    [special({ slot: -1 }), 'a slot that doesn\'t exist'],
    [special({ fee: 5 }), 'an entry past the most a special takes'],
    [special({ prize: -1 }), 'a negative prize'],
    [special({ seed: null }), 'no course'],
  ];
  cases.push([special({}).replace('"n":12', '"n":1e999'), 'an endless course']);
  cases.push([special({}).replace('"prize":0.2', '"prize":1e999'), 'an endless prize']);
  for (const [live, why] of cases) {
    const { ctx, errors, r } = await boot(live);
    try {
      assert.equal(r.left, 'null', 'the save is cleared (' + why + ')');
      assert.equal(r.bad, false, 'no NaN or Infinity (' + why + ') ' + JSON.stringify(r));
      assert.equal(r.bal, 10, 'nothing paid (' + why + ')');
      assert.equal(r.h, null, 'nothing settled (' + why + ')');
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
  const { ctx, errors, r } = await boot(special({}));
  try {
    assert.equal(r.bal, 10, 'a cut-off special pays nothing ' + JSON.stringify(r));
    assert.deepEqual(r.h, { kind: 'special', payout: 0, result: 'lost' }, 'a sound save is finished as a miss');
    assert.equal(r.bad, false);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
