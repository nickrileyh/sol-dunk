// 93928af: in running text an amount and its "SOL" stay on one line (no "1" at a line's end and "SOL" on the next),
// on the Trophies, Missions, Challenges and pot pages. 14f064d: Trophies' claimed line keeps each half whole, and on a
// small phone the second drops under the first. Measured at 320, 360 and 390 wide.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open, PHONE } = require('./lib.cjs');

test.before(launch);
test.after(close);

const init = `localStorage.setItem('soldunk.prefs', '{"tour":1}');`;
const scan = (page) => page.evaluate(() => [...document.querySelectorAll('.nw')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => {
  const tops = new Set([...e.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top)));
  return { t: e.textContent, lines: tops.size, right: Math.round(e.getBoundingClientRect().right), w: innerWidth };
}));

test('an amount and its SOL stay on one line in page text, and Trophies keeps each half of its claimed line whole', { skip, timeout: 240000 }, async () => {
  for (const w of [320, 360, 390]) {
    const { ctx, page, errors } = await open({ ...PHONE, viewport: { width: w, height: 760 } }, init);
    const seen = [];
    const visit = async (where) => { await page.waitForTimeout(700); for (const x of await scan(page)) seen.push({ where, ...x }); };
    await page.click('#tabbar [data-tab="missions"]'); await visit('missions');
    await page.click('#tabbar [data-tab="challenges"]'); await visit('challenges');
    const pot = await page.$('.cc.pot .cc-open');
    if (pot) { await pot.click(); await visit('pot'); }
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Trophies")'); await visit('trophies');
    const sol = await page.evaluate(() => { const p = document.querySelector('.tro-sol'), r = p.getBoundingClientRect(); return [...p.children].map((c) => ({ t: c.textContent, lines: new Set([...c.getClientRects()].map((q) => Math.round(q.top))).size, inside: c.getBoundingClientRect().right <= r.right + 0.5 && r.right <= innerWidth + 0.5 })); });
    const why = w + ' ' + JSON.stringify(seen);
    assert.ok(seen.filter((s) => s.where === 'trophies').length >= 2, 'the Trophies intro has its two amounts: ' + why);
    for (const s of seen) {
      assert.match(s.t, /\bSOL$/, why);
      assert.equal(s.lines, 1, 'amount and SOL on one line: ' + JSON.stringify(s));
      assert.ok(s.right <= s.w + 0.5, 'on the screen: ' + JSON.stringify(s));
    }
    assert.ok(sol.length >= 1, String(w));
    for (const c of sol) assert.ok(c.lines === 1 && c.inside, 'claimed line half whole: ' + w + ' ' + JSON.stringify(sol));
    assert.deepEqual(errors, [], String(w));
    await ctx.close();
  }
});
