// The practice visit summary (fun round 42, 8047e10): heading back to the lobby after 3 or more practice tries from
// level 1 says "Practice on Easy: N tries, best B rings, up from F on your first." once per new tries. What counts as a
// try is a practice run from level 1 that ended in a miss: not a ring drill (its course is another kind of ring), not a
// Watch it again replay, and not a try on the other difficulty, which keeps its own count. Leaving from a drill says
// nothing, Back from a replay's card still does, and the card's "This session" line shows on the third try once the visit has improved.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const seedPrefs = (p) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify(p))});`;
const ready = (page) => page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
const cardUp = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 90000 });
// fly with the perfect bot until n rings are passed (at most 5, so no checkpoint), then let the ball fall
async function flyTo(page, n) {
  await ready(page);
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction((k) => __solDunk.run.hoops >= k || __solDunk.phase() !== 'play', n, { timeout: 60000, polling: 20 });
  await page.evaluate(() => __solDunk.autoplay(null));
  await cardUp(page);
  return page.evaluate(() => __solDunk.run.hoops);
}
// press Back on the card; the summary toast, or '' when none shows
async function back(page) {
  await page.evaluate(() => { document.getElementById('toast').textContent = ''; });
  await page.click('#lobbyBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
  await page.waitForTimeout(500);
  const t = await page.textContent('#toast');
  return /^Practice on/.test(t) ? t : '';
}

test('practice visit summary: only tries from level 1 count, per difficulty, and a drill or a replay adds nothing', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ tour: 1, di: 0, pracClears: 9, met: { mov: 1 } }));
  try {
    // a moving rings drill from Stats, flown further than any practice try below: none of it counts
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.drill-r[data-k="amp"]', { timeout: 5000 });
    await page.click('.drill-r[data-k="amp"]');
    await ready(page);
    assert.equal(await page.evaluate(() => __solDunk.run.drill), 'amp');
    const dr = await flyTo(page, 5);
    assert.ok(dr >= 5, 'the drill got 5 rings: ' + dr);
    assert.equal(await back(page), '', 'leaving a drill says nothing');

    // three plain practice tries from level 1 on Easy: 1, then 3, then 2 rings
    await page.click('#tabbar [data-tab="play"]');
    await page.evaluate(() => document.querySelector('#diff0').click());
    await page.click('#practiceBtn');
    const got = [await flyTo(page, 1)];
    for (const n of [3, 2]) { await page.click('#newBtn'); got.push(await flyTo(page, n)); }
    assert.ok(got[1] > got[0] && got[1] > got[2] && got[1] < dr, 'tries of ' + got.join(', ') + ' (drill ' + dr + ')');
    // the third try didn't set a practice best, so the card says how the visit went
    assert.match(await page.textContent('#resHl'), new RegExp('This session: best ' + got[1] + ' rings, up from ' + got[0] + ' on your first try'));
    // Watch it again replays the try: no fourth try, and Back from the replay's card still sums up the visit
    if (await page.isVisible('#watchBtn')) {
      await page.click('#watchBtn');
      await page.waitForFunction(() => __solDunk.run.watch && __solDunk.phase() === 'play', null, { timeout: 10000 }).catch(() => {});
      await cardUp(page);
    }
    const want = 'Practice on Easy: 3 tries, best ' + got[1] + ' rings, up from ' + got[0] + ' on your first.';
    assert.equal(await back(page), want, 'the drill\'s rings and the replay are left out');

    // Hard keeps its own count: one try there says nothing
    await page.evaluate(() => document.querySelector('#diff1').click());
    await page.click('#practiceBtn');
    await flyTo(page, 1);
    assert.equal(await page.evaluate(() => __solDunk.run.di), 1);
    assert.equal(await back(page), '', 'one try on Hard is too few');

    // back on Easy, a fourth try: the summary comes again, counting it
    await page.evaluate(() => document.querySelector('#diff0').click());
    await page.click('#practiceBtn');
    const g4 = await flyTo(page, 1);
    const best = Math.max(got[1], g4);
    assert.equal(await back(page), 'Practice on Easy: 4 tries, best ' + best + ' rings, up from ' + got[0] + ' on your first.');
    // and with no new try, nothing more
    await page.click('#practiceBtn');
    await ready(page);
    assert.equal(await page.evaluate(() => __solDunk.phase()), 'ready');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
