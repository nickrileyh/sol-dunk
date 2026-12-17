// 6a04a78: the Wallet's and Stats' Net SOL tile (and the pot's prize tiles) show four decimals under 10 SOL, two from
// 10 and none from 1,000, so a big amount fits beside its neighbours on a 320-wide phone. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const SMALL = { viewport: { width: 320, height: 700 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const seed = (wagered, returned) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.stats', '{"runs":3,"wagered":${wagered},"returned":${returned},"best":2,"history":[]}');`;

async function tiles(page, row) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click(`.menu-list button:has-text("${row}")`);
  await page.waitForSelector('.tiles b', { timeout: 5000 });
  await page.waitForTimeout(300);
  return page.evaluate(() => [...document.querySelectorAll('.tiles')].filter((t) => t.offsetParent).map((t) => [...t.children].map((d) => {
    const b = d.querySelector('b');
    return { text: b ? b.textContent : '', fits: !b || (b.scrollWidth <= d.clientWidth + 1 && b.getBoundingClientRect().right <= d.getBoundingClientRect().right + 1) };
  })));
}

test('Net SOL tiles: two decimals from 10 SOL, none from 1,000, and they fit at 320', { skip, timeout: 180000 }, async () => {
  // wagered, returned, the net shown; the last is one 89x win on the smallest Easy bet, the highest return a player sees
  for (const [wagered, returned, want] of [[1, 1.5, '+0.50'], [20, 32.3885, '+12.39'], [1000, 2234.4, '+1234'], [0.1, 8.9, '+8.80']]) {
    for (const row of ['Wallet', 'Stats']) {
      const { ctx, page, errors } = await open(SMALL, seed(wagered, returned));
      try {
        const t = await tiles(page, row), all = t.flat();
        assert.ok(all.some((x) => x.text === want), `${row} shows the net as ${want}: ` + JSON.stringify(t));
        assert.ok(all.every((x) => x.fits), `${row}'s tiles fit at 320: ` + JSON.stringify(t));
        assert.deepEqual(errors, [], row);
      } finally { await ctx.close(); }
    }
  }
});
