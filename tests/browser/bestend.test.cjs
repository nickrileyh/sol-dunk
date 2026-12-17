// "Practice level N, where it went out" (ideas round 55, 8919fc6) and the HUD's swishes against the best run (ideas
// round 56, 5dc1d8b). Stats offers free practice on the level the best run missed on, past level 1, with the best run's
// own flight there beside you. Flown with real taps: it starts on that level of the kept course (its own seed), passing
// the ring it went out at is called once, the result counts swishes against the best run's on the same rings of that
// level (not level 1's), and it keeps nothing: no record, stat, practice best or XP. An edited ring list offers nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');

test.before(launch);
test.after(close);

const S = '7'.repeat(32) + '0a1b2c3d4e5f6789'.repeat(2), C = '99aa88bb77cc66dd', N = 4;
const seedOf = (L) => crypto.createHmac('sha256', Buffer.from(S, 'utf8')).update(C + ':' + N + ':' + L).digest('hex');
function fly(L, skill, salt) {
  const def = E.generateLevel(seedOf(L), 0, L), st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  const r = E.replay(def, out);
  return { taps: out, o: r.outcomes.join(''), clear: r.result === 'clear' };
}
// an Easy best run that clears levels 1 and 2 and misses on level 3 after at least 2 rings there
function bestRun() {
  for (let i = 0; i < 600; i++) {
    const a = fly(1, 'good', 'e1-' + i), b = fly(2, 'good', 'e2-' + i), c = fly(3, 'novice', 'e3-' + i);
    if (a.clear && b.clear && !c.clear && c.o.length >= 2) return { v: E.VERSION, d: 0, s: S, c: C, n: N, lv: [a.taps, b.taps, c.taps], rings: a.o.length + b.o.length + c.o.length, o: [a.o, b.o, c.o + 'X'] };
  }
  throw new Error('no run that misses on level 3');
}
const store = (rb) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify({ tour: 1, runBest: rb, pracReach: [8, 8], pracBest: [30, 30] }))}); localStorage.setItem('soldunk.stats', ${JSON.stringify(JSON.stringify({ runs: 6, hoops: 60, swishes: 20, ringRun: rb.rings || 7, history: [] }))});`;
async function stats(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('.recs .rec', { timeout: 5000 });
  return page.evaluate(() => { const b = document.querySelector('.best-end'); return { end: b ? b.textContent : null, run: !!document.querySelector('.best-run'), injected: document.querySelectorAll('#pwned').length }; });
}
const keep = () => JSON.stringify({ stats: __solDunk.stats, rb: __solDunk.prefs.runBest, pb: __solDunk.prefs.pracBest, reach: __solDunk.prefs.pracReach, rec: __solDunk.prefs.pracRec || null, xp: __solDunk.profile.xp });
// the result's line comparing swishes, worked out here the way the page should: level L's rings against row L of o
function swishLine(log, o, at) {
  const sw = (x) => x === 'S' || x === 'F' || x === 'N';
  let a = 0, b = 0, n = 0;
  log.forEach((l, i) => { const t = o[i + at - 1] || ''; l.forEach((x, j) => { if (j >= t.length || x === 'X' || t[j] === 'X') return; n++; if (sw(x)) a++; if (sw(t[j])) b++; }); });
  if (n < 3) return null;
  if (a === b) return 'Swish for swish with your best run: ' + a + ' each';
  return a > b ? a + ' swishes to your best run’s ' + b + ' on the same rings' : 'Your best run swished ' + (b - a) + ' more of the same rings';
}

test('best run: practising the level it went out on flies that level of its course, calls passing it once, and keeps nothing', { skip, timeout: 240000 }, async () => {
  const rb = bestRun(), ringsAt = rb.o[2].length - 1;
  const { ctx, page, errors } = await open(PHONE, store(rb));
  try {
    assert.equal((await stats(page)).end, 'Practice level 3, where it went out');
    const before = await page.evaluate(keep);
    await page.click('.best-end');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const p = await page.evaluate(() => ({ mode: __solDunk.run.mode, level: __solDunk.run.level, seed: __solDunk.run.levelSeed, nonce: __solDunk.run.nonce, pracAt: __solDunk.run.pracAt, at: __solDunk.run.bestOf.at, ringsAt: __solDunk.run.bestOf.ringsAt }));
    assert.deepEqual(p, { mode: 'practice', level: 3, seed: seedOf(3), nonce: N, pracAt: 0, at: 3, ringsAt }, 'level 3 of the kept course, with no practice record riding on it');
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    await page.waitForTimeout(400);
    const g = await page.evaluate(() => __solDunk.ghost());
    assert.ok(g && g.label === 'Your best run', 'the best run flies beside you on its own level: ' + JSON.stringify(g));
    let cleared = false;
    for (let i = 0; i < 1500; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint' && !cleared) {
        cleared = true;
        await page.evaluate(() => __solDunk.autoplay(null)); // level 4 is left to miss
        await page.click('#goBtn'); await page.waitForTimeout(600);
        assert.equal(await page.evaluate(() => __solDunk.run.levelSeed), seedOf(4), 'the next level is the kept course\'s too');
        await page.evaluate(() => __solDunk.tap());
      } else if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 30000 });
    const end = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, told: __solDunk.run.told.bo || 0, log: __solDunk.run.log, hl: document.getElementById('resHl').textContent }));
    if (end.hoops > ringsAt) {
      assert.equal(end.told, 1, 'passing where it went out is called once');
      assert.ok(end.hl.includes('Past where your best run went out on level 3'), end.hl);
    } else assert.ok(end.hl.includes('Your best run got ' + ringsAt + ' rings on level 3, you: ' + end.hoops), end.hl);
    assert.ok(!/Past your best run’s/.test(end.hl), 'raced against level 3, not the whole run: ' + end.hl);
    const want = swishLine(end.log.map((l) => [...l]), rb.o, 3);
    if (want) assert.ok(end.hl.includes(want), 'swishes against row 3 of the best run: ' + want + ' / ' + end.hl);
    assert.equal(await page.evaluate(keep), before, 'no record, stat, practice best, reach or XP');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('best run: a run that cashed out, went out on level 1, or has an edited ring list offers no level to practise', { skip, timeout: 120000 }, async () => {
  const rb = bestRun(), with_ = (o) => Object.assign({}, rb, { o });
  const cases = {
    'cashed out': with_([rb.o[0], rb.o[1], rb.o[2].replace(/X$/, '')]), 'fewer rows than levels': with_([rb.o[0], rb.o[1] + 'X']),
    'out on level 1': Object.assign({}, rb, { lv: [rb.lv[0]], rings: rb.o[0].length, o: [rb.o[0] + 'X'] }), 'an unknown letter': with_([rb.o[0], rb.o[1], 'SQX']),
    'markup': with_([rb.o[0], rb.o[1], '<img src=x id=pwned>X']), 'no rows': with_(undefined), 'rows not text': with_([1, 2, 3]),
  };
  for (const [why, v] of Object.entries(cases)) {
    const { ctx, page, errors } = await open(PHONE, store(v));
    try {
      const s = await stats(page);
      assert.deepEqual(s, { end: null, run: true, injected: 0 }, why);
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});
