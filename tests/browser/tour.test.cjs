// Bug 39 (c8e2560): "Take the quick tour" opens the tour once the How to play page has slid away, but a run started in
// that gap (Play pressed at once) keeps the screen: no tour over the run. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const seen = `localStorage.setItem('soldunk.prefs', '{"tour":1}');`;
// a hidden card only fades (opacity 0, no pointer), so Playwright's "visible" can't tell: read the card's own state
const tourUp = (page) => page.evaluate(() => !document.getElementById('tour').classList.contains('hide'));
async function howPage(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('#pBody button[data-page="how"]');
  await page.waitForSelector('#howTour', { state: 'visible', timeout: 5000 });
}

test('Take the quick tour opens the tour from the lobby', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seen);
  try {
    await howPage(page);
    await page.click('#howTour');
    await page.waitForFunction(() => !document.getElementById('tour').classList.contains('hide'), null, { timeout: 3000 });
    assert.equal(await page.evaluate(() => __solDunk.phase()), 'lobby');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('a run started right after Take the quick tour keeps the screen: no tour opens over it', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seen);
  try {
    await howPage(page);
    const b0 = await page.evaluate(() => __solDunk.bal());
    // the tap on the tour, then Play at once, inside the page's slide-away
    await page.evaluate(() => {
      document.getElementById('howTour').click();
      document.querySelector('#tabbar [data-tab="play"]').click();
      document.getElementById('playBtn').click();
    });
    await page.waitForFunction(() => __solDunk.phase() !== 'lobby', null, { timeout: 5000 });
    await page.waitForTimeout(900); // well past the tour's 280 ms wait
    const r = { phase: await page.evaluate(() => __solDunk.phase()), tour: await tourUp(page) };
    assert.equal(r.tour, false, 'no tour over the run ' + JSON.stringify(r));
    assert.notEqual(r.phase, 'lobby', 'the run started');
    assert.ok(await page.evaluate((b) => __solDunk.bal() < b, b0), 'the bet was taken, so a run is under way');
    await page.waitForTimeout(600);
    assert.equal(await tourUp(page), false, 'and it stays away');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
