// 8371ccb: on a 320-wide phone each Challenges and Missions card's title band keeps its title ("Today’s specials",
// "Daily pot", "Daily missions"...) and its timer ("New in 15h 11m") side by side, each on one line, inside the card.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open, PHONE } = require('./lib.cjs');

test.before(launch);
test.after(close);

async function bands(page) {
  return page.evaluate(() => [...document.querySelectorAll('.cc-h')].filter((h) => h.getBoundingClientRect().width > 0).map((h) => {
    const k = h.querySelector('.cc-k'), t = h.querySelector('.cc-t'), hr = h.getBoundingClientRect(), kr = k.getBoundingClientRect(), tr = t ? t.getBoundingClientRect() : null;
    const lh = (el) => parseFloat(getComputedStyle(el).fontSize) * 1.6; // one line, with room for the icon
    return { k: k.textContent.trim(), t: t ? t.textContent.trim() : '', kOne: kr.height <= lh(k) + 2, tOne: !tr || tr.height <= lh(t) + 2, apart: !tr || kr.right <= tr.left + 0.5, inside: hr.right <= innerWidth + 0.5 && kr.left >= hr.left && (!tr || tr.right <= hr.right + 0.5), h: Math.round(hr.height) };
  }));
}

test('title bands on a 320 phone: each title and timer share one line, inside the card', { skip, timeout: 90000 }, async () => {
  for (const [name, vp] of [['320', { width: 320, height: 700 }], ['390', { width: 390, height: 780 }]]) {
    const { ctx, page, errors } = await open({ ...PHONE, viewport: vp }, `localStorage.setItem('soldunk.prefs', '{"tour":1}');`);
    const all = [];
    for (const tab of ['challenges', 'missions']) {
      await page.click(`#tabbar [data-tab="${tab}"]`);
      await page.waitForFunction(() => [...document.querySelectorAll('.cc-h')].some((h) => h.getBoundingClientRect().width > 0), null, { timeout: 8000 });
      await page.waitForTimeout(600);
      all.push(...(await bands(page)));
    }
    const why = name + ' ' + JSON.stringify(all);
    assert.ok(all.some((b) => /Today’s specials/.test(b.k) && /New/.test(b.t)), 'the specials band shows: ' + why);
    for (const b of all) {
      assert.ok(b.kOne && b.tOne, 'title and timer each on one line: ' + JSON.stringify(b) + ' at ' + name);
      assert.ok(b.apart && b.inside, 'side by side, inside the card: ' + JSON.stringify(b) + ' at ' + name);
      assert.ok(b.h <= 46, 'band one line tall: ' + JSON.stringify(b) + ' at ' + name);
    }
    assert.deepEqual(errors, [], name);
    await ctx.close();
  }
});
