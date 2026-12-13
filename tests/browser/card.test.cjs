// The player card editor (eedeece): a locked title can't be picked; tapping one says under the titles how to earn it,
// since a phone shows no hover tooltip. Nothing here plays or bets.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const openCard = async (page) => {
  await page.evaluate(() => document.getElementById('tabProfile').click()); // the Profile tab draws the card
  await page.waitForSelector('#pfCard', { state: 'attached', timeout: 10000 });
  await page.evaluate(() => document.getElementById('pfCard').click());
  await page.waitForSelector('#panelBody [data-ti]', { timeout: 10000 });
};
// Playwright counts aria-disabled as not enabled and won't tap it, but a phone does, so the tap goes to the button itself
const tap = (page, id) => page.$eval(`#panelBody [data-ti="${id}"]`, (b) => b.click());
const lower1 = (s) => s.charAt(0).toLowerCase() + s.slice(1);

test('player card: tapping a locked title says how to earn it and leaves the title as it was; an open one is picked', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await openCard(page);
    const t0 = await page.evaluate(() => __solDunk.profile.card.title);
    const read = () => page.evaluate(() => [...document.querySelectorAll('#panelBody [data-ti]')].map((b) => ({ id: b.dataset.ti, label: b.getAttribute('aria-label'), locked: b.getAttribute('aria-disabled') === 'true', on: b.getAttribute('aria-pressed') === 'true', peek: b.classList.contains('peek'), disabled: b.disabled })));
    let ts = await read();
    const fire = ts.find((t) => t.id === 'fire'), hooper = ts.find((t) => t.id === 'hooper');
    assert.ok(fire.locked && hooper.locked, 'a new player has Fire starter and Hooper locked ' + JSON.stringify(ts));
    assert.ok(ts.every((t) => !t.disabled), 'locked titles still take a tap (not disabled)');
    assert.match(fire.label, /^Fire starter, locked: \S/, 'the requirement is in the locked title\'s label');
    assert.match(await page.$eval('#peReq', (e) => e.textContent), /Tap one to see how/);

    await tap(page, 'fire');
    const req = fire.label.replace(/^Fire starter, locked: /, '');
    assert.equal(await page.$eval('#peReq', (e) => e.textContent), 'Fire starter unlocks when you ' + lower1(req) + '.');
    ts = await read();
    assert.deepEqual(ts.filter((t) => t.peek).map((t) => t.id), ['fire'], 'the tapped title is outlined');
    assert.equal(await page.evaluate(() => __solDunk.profile.card.title), t0, 'a locked title is not picked');

    await tap(page, 'hooper');
    assert.equal(await page.$eval('#peReq', (e) => e.textContent), 'Hooper unlocks when you reach level 5.');
    ts = await read();
    assert.deepEqual(ts.filter((t) => t.peek).map((t) => t.id), ['hooper'], 'one outline at a time');
    assert.equal(await page.evaluate(() => __solDunk.profile.card.title), t0);

    // once its trophy is earned, the same title is picked by a tap
    await page.evaluate(() => { __solDunk.profile.ach.fire3 = Date.now(); });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    await openCard(page);
    ts = await read();
    assert.equal(ts.find((t) => t.id === 'fire').locked, false, 'Fire starter opens with its trophy');
    await tap(page, 'fire');
    assert.equal(await page.evaluate(() => __solDunk.profile.card.title), 'fire', 'an open title is picked');
    assert.equal(await page.$eval('#panelBody [data-ti="fire"]', (b) => b.getAttribute('aria-pressed')), 'true');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
