// "Watch your best run" (fun round 50, b1b32dd) and the Records heading's "N set this week" (fun round 48, 55a7839).
// The watch flies the kept run's own taps and ends exactly where it did, by a miss or a cash-out, whatever the player
// taps meanwhile, and keeps nothing (no practice best, reach, guide count or stats). The week count only counts days that
// exist: an edited save's Dec 32 sorts inside the week but its tile shows no date, so it isn't counted either.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { skip, PAGE, PHONE, launch, close, open } = require('./lib.cjs');
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');

let browser; // the clock test's own, since its clock is set before the page loads
test.before(launch);
test.after(async () => { await close(); if (browser) await browser.close(); });

const S = '5'.repeat(32) + 'fedcba9876543210'.repeat(2), C = '1122334455667788', N = 3;
const seedOf = (L) => crypto.createHmac('sha256', Buffer.from(S, 'utf8')).update(C + ':' + N + ':' + L).digest('hex');
function fly(L, skill, salt) {
  const def = E.generateLevel(seedOf(L), 0, L), st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  const r = E.replay(def, out);
  return { taps: out, rings: r.outcomes.length, clear: r.result === 'clear' };
}
// a best run on Easy that clears level 1 and then either cashes out at checkpoint 2 or misses on level 2
function bestRun(ends) {
  for (let i = 0; i < 400; i++) {
    const a = fly(1, 'good', 'w1-' + i), b = fly(2, ends === 'cash' ? 'pro' : 'novice', 'w2-' + i);
    if (a.clear && (ends === 'cash' ? b.clear : !b.clear && b.rings >= 1)) return { v: E.VERSION, d: 0, s: S, c: C, n: N, lv: [a.taps, b.taps], rings: a.rings + b.rings };
  }
  throw new Error('no ' + ends + ' run found');
}
const keep = () => JSON.stringify({ stats: __solDunk.stats, rb: __solDunk.prefs.runBest, pb: __solDunk.prefs.pracBest || null, reach: __solDunk.prefs.pracReach || null, clears: __solDunk.prefs.pracClears || 0, rec: __solDunk.prefs.pracRec || null, xp: __solDunk.profile.xp });

for (const ends of ['cash', 'miss']) {
  test(`best run: watching it flies its own taps to where it ${ends === 'cash' ? 'cashed out' : 'missed'}, whatever you tap, and keeps nothing`, { skip, timeout: 240000 }, async () => {
    const rb = bestRun(ends);
    const { ctx, page, errors } = await open(PHONE, `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify({ tour: 1, runBest: rb, pracClears: 9 }))}); localStorage.setItem('soldunk.stats', ${JSON.stringify(JSON.stringify({ runs: 4, hoops: 30, ringRun: rb.rings }))});`);
    try {
      await page.click('#tabbar [data-tab="profile"]');
      await page.click('.menu-list button:has-text("Stats")');
      await page.waitForSelector('.best-watch', { timeout: 5000 });
      const before = await page.evaluate(keep);
      await page.click('.best-watch');
      await page.waitForFunction(() => __solDunk.run.mode === 'practice' && !!__solDunk.run.watch, null, { timeout: 10000 });
      for (let i = 0; i < 400; i++) {
        const ph = await page.evaluate(() => __solDunk.phase());
        if (ph === 'over') break;
        if (i % 3 === 0) await page.evaluate(() => __solDunk.tap()); // the player taps away: the watch isn't theirs to fly
        await page.waitForTimeout(250);
      }
      await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 30000 });
      const end = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, level: __solDunk.run.level, lost: !!__solDunk.run.lost, hl: document.getElementById('resHl').textContent, title: document.getElementById('resTitle').textContent, sub: document.getElementById('resSub').textContent }));
      assert.equal(end.title, 'Your best run, flown again', 'named as the best run, not a practice result (ideas round 51)');
      assert.equal(end.sub, rb.rings + ' rings on Easy, level 2, exactly as it flew');
      assert.deepEqual({ hoops: end.hoops, level: end.level, lost: end.lost }, { hoops: rb.rings, level: 2, lost: ends === 'miss' }, JSON.stringify(end));
      assert.ok(!/Your best run:|Past your best run/.test(end.hl), 'a watch isn\'t raced against itself: ' + end.hl);
      assert.equal(await page.evaluate(keep), before, 'watching sets no practice best, reach, guide count, stat or XP');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}

test('records: "set this week" counts only days that exist, and only this week\'s', { skip, timeout: 60000 }, async () => {
  browser = browser || await require('playwright').chromium.launch();
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.clock.setFixedTime(new Date('2027-01-02T12:00:00Z'));
  const stats = { runs: 9, best: 2.5, ringRun: 14, deepest: 3, recAt: { s: '2026-12-32', m: '2026-12-30', r: '2027-01-03', d: '2026-12-26' } };
  await ctx.addInitScript((st) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify(st)); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 7, swish: 20, perfect: 1, rbest: 7 } })); } catch { /* storage off */ } }, stats);
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.recs .rec', { timeout: 5000 });
    const r = await page.evaluate(() => ({ wk: (document.querySelector('.rec-wk') || {}).textContent || '', at: [...document.querySelectorAll('.recs .rec-at')].map((e) => e.textContent) }));
    // Dec 32 doesn't exist, Jan 3 is ahead of today, Dec 26 is 7 days back: only Dec 30 is a record set this week
    assert.equal(r.wk, '1 set this week', JSON.stringify(r));
    assert.deepEqual(r.at, ['Set Dec 30', 'Set Dec 26']);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('records: the perfect levels tile names the most in one run, with its day', { skip, timeout: 60000 }, async () => {
  browser = browser || await require('playwright').chromium.launch();
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.clock.setFixedTime(new Date('2027-01-02T12:00:00Z'));
  const stats = { runs: 9, ringRun: 14, perfRun: 3, recAt: { p: '2026-12-30' } };
  await ctx.addInitScript((st) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify(st)); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 7, swish: 20, perfect: 5, rbest: 7 } })); } catch { /* storage off */ } }, stats);
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.recs .rec', { timeout: 5000 });
    const r = await page.evaluate(() => ({ wk: (document.querySelector('.rec-wk') || {}).textContent || '', tile: [...document.querySelectorAll('.recs .rec')].map((e) => e.textContent).find((t) => /Perfect levels/.test(t)) }));
    assert.equal(r.tile, '5Perfect levels3 in one run, set Dec 30');
    assert.equal(r.wk, '1 set this week');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
