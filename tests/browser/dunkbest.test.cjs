// Stats' best Daily Dunk strip (ideas round 57, 8954c7c): the best day's counted try, ring by ring, under its date. A
// hand-edited save draws nothing and puts nothing on the page: a day that doesn't exist (Feb 30 read "Mar 2", a month 13
// "Invalid Date" before this round's fix), a day ahead of today, a score that isn't the best, unknown letters or markup.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const store = (bo) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.dunk', ${JSON.stringify(JSON.stringify({ day: day(3), last: day(3), streak: 1, best: 9, days: 2, top: 1, hist: { [day(3)]: 9 }, bo }))});`;
async function strip(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('.recs .rec', { timeout: 5000 });
  return page.evaluate(() => {
    const e = [...document.querySelectorAll('.best-strip')].find((x) => /Daily Dunk/.test(x.getAttribute('aria-label') || ''));
    return { strip: e ? { label: e.getAttribute('aria-label'), cls: [...e.querySelectorAll('i')].map((i) => i.className) } : null, invalid: /Invalid Date/.test(document.body.innerText), injected: document.querySelectorAll('#pwned').length };
  });
}

test('daily dunk strip: an edited best day draws nothing and breaks nothing; a real one draws its rings under its date', { skip, timeout: 120000 }, async () => {
  const bad = {
    'month 13': { day: '2026-13-45', score: 9, o: 'SSRX' }, 'Feb 30': { day: '2026-02-30', score: 9, o: 'SSRX' }, 'ahead of today': { day: day(-2), score: 9, o: 'SSRX' },
    'not the best score': { day: day(3), score: 8, o: 'SSRX' }, 'unknown letter': { day: day(3), score: 9, o: 'SSQX' }, 'markup': { day: day(3), score: 9, o: '<img src=x id=pwned>' },
    'markup day': { day: '<img src=x id=pwned>', score: 9, o: 'SSRX' }, 'score as text': { day: day(3), score: '9', o: 'SSRX' }, 'a list': ['SSRX'],
  };
  for (const [why, bo] of Object.entries(bad)) {
    const { ctx, page, errors } = await open(PHONE, store(bo));
    try {
      assert.deepEqual(await strip(page), { strip: null, invalid: false, injected: 0 }, why);
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
  const d = day(3), dn = new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const { ctx, page, errors } = await open(PHONE, store({ day: d, score: 9, o: 'SNRFX' }));
  try {
    assert.deepEqual(await strip(page), { strip: { label: 'Your best Daily Dunk, ' + dn + ', ring by ring: 9 points, 3 swishes and 1 rim', cls: ['s', 's n', 'r', 's f', 'x'] }, invalid: false, injected: 0 });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
