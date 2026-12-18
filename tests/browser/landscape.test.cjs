// cf2efc6: the Locker on a phone held on its side (a short window 640 wide or more) spreads to six across in a column
// up to 600 wide, items the same size, so more of the collection shows above the tab bar. A phone held upright keeps
// four across, and the smallest phones three. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const phone = (width, height) => ({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
async function locker(opts) {
  const { ctx, page, errors } = await open(opts, `localStorage.setItem('soldunk.prefs', '{"tour":1}');`);
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Locker")');
  await page.waitForSelector('#lkGrid .item', { timeout: 5000 });
  await page.waitForTimeout(400); // the page slides in
  const g = await page.evaluate(() => {
    const items = [...document.querySelectorAll('#lkGrid .item')].filter((e) => e.offsetParent), rs = items.map((e) => e.getBoundingClientRect());
    const top = Math.min(...rs.map((r) => r.top)), row = rs.filter((r) => Math.abs(r.top - top) < 4);
    const v = document.getElementById('vLocker').getBoundingClientRect(), grid = document.getElementById('lkGrid').getBoundingClientRect();
    return { n: items.length, across: row.length, w: Math.round(row[0].width), page: Math.round(v.width), inside: rs.every((r) => r.left >= grid.left - 0.5 && r.right <= grid.right + 0.5), win: innerWidth };
  });
  return { ctx, errors, g };
}

test('the Locker: six across on a phone on its side, four held upright, at the same item size', { skip, timeout: 90000 }, async () => {
  const side = await locker(phone(844, 390));
  const up = await locker(phone(390, 844));
  try {
    assert.ok(side.g.n >= 12, 'a collection to lay out ' + JSON.stringify(side.g));
    assert.equal(side.g.across, 6, 'on its side: six across ' + JSON.stringify(side.g));
    assert.ok(side.g.page <= 600 && side.g.page > 390, 'on its side: a column wider than a phone held upright, up to 600 ' + JSON.stringify(side.g));
    assert.equal(up.g.across, 4, 'held upright: four across ' + JSON.stringify(up.g));
    assert.ok(Math.abs(side.g.w - up.g.w) <= 12, 'items about the same size either way ' + JSON.stringify({ side: side.g.w, up: up.g.w }));
    for (const x of [side, up]) { assert.ok(x.g.inside, 'every item inside the grid ' + JSON.stringify(x.g)); assert.deepEqual(x.errors, []); }
  } finally { await side.ctx.close(); await up.ctx.close(); }
});

test('the Locker: a short window narrower than 640 keeps the phone layout', { skip, timeout: 60000 }, async () => {
  const x = await locker(phone(600, 390));
  try {
    assert.equal(x.g.across, 4, 'under 640 wide: four across ' + JSON.stringify(x.g));
    assert.ok(x.g.inside, JSON.stringify(x.g));
    assert.deepEqual(x.errors, []);
  } finally { await x.ctx.close(); }
});
