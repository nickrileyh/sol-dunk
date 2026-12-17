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

// 61f5e96: under a trophy that was earned but waits for more betting, "Bet 0.1 more" stays on one line on the smallest
// phones (it broke with "more" alone on a second line)
test('Trophies: "Bet … more" under an earned trophy stays on one line at 320', { skip, timeout: 120000 }, async () => {
  for (const width of [320, 340, 360]) {
    const { ctx, page, errors } = await open({ ...SMALL, viewport: { width, height: 700 } }, `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.profile', '{"ach":{"swish1":1,"cp1":1,"fire3":1}}');`);
    try {
      await page.click('#tabbar [data-tab="profile"]');
      await page.click('.menu-list button:has-text("Trophies")');
      await page.waitForSelector('.tx.wait', { timeout: 5000 });
      await page.waitForTimeout(300);
      const lines = await page.evaluate(() => [...document.querySelectorAll('.tx.wait')].map((em) => {
        const t = [...em.childNodes].find((n) => n.nodeType === 3 && /Bet/.test(n.textContent)), r = document.createRange();
        r.selectNodeContents(t);
        return { text: t.textContent, lines: new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size };
      }));
      assert.ok(lines.length >= 3, 'three earned trophies wait for bets at ' + width + ': ' + JSON.stringify(lines));
      for (const l of lines) assert.equal(l.lines, 1, `"${l.text}" on one line at ${width}`);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});
