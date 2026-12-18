// Small-phone wording kept whole (no number or word left alone on the next line): the mode's "· Best 169" in the
// lobby (87fe19c), the player card's "Best streak 12 · Most rings 34" (3738be3), a special's "about 1 in 2"
// (0fd6c19) and the pot's theme line, which ends "N rings long" after a full stop (9e8f73b); the next special's
// name and tile labels level beside a time left (009f61e); Stats' where-runs-end and swish-rate-by-level card heads
// (e38071f); Stats' recent runs, whose amounts read like the Wallet's so a cash-out's title stays on one line (c9dd607).
// Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const SMALL = { viewport: { width: 320, height: 700 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SEED = `localStorage.setItem('soldunk.prefs', '{"tour":1,"di":0}'); localStorage.setItem('soldunk.profile', '{"best":[169,0],"tot":{"swish":40,"perfect":0,"streak":12}}'); localStorage.setItem('soldunk.stats', '{"runs":5,"wagered":0.5,"returned":0.4,"ringRun":34,"history":[]}');`;
// how many lines an element's text takes
const lines = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].filter((e) => e.offsetParent).map((e) => {
  const r = document.createRange(); r.selectNodeContents(e);
  // a bold number sits a pixel or two off the words beside it, so rects count as one line unless 6px or more apart
  const tops = [...r.getClientRects()].filter((x) => x.width > 0).map((x) => x.top).sort((a, b) => a - b);
  return { text: e.textContent, lines: tops.reduce((n, t, i) => n + (i && t - tops[i - 1] >= 6 ? 1 : 0), tops.length ? 1 : 0), tops };
}), sel);
// 009f61e: in each row of tiles the labels sit level, also beside a time left like "2 h 59 min" with its small units
const level = (page) => page.evaluate(() => [...document.querySelectorAll('#vPage .tiles')].filter((t) => t.offsetParent).map((t) => {
  const tops = [...t.children].map((d) => d.querySelector('span')).filter(Boolean).map((x) => x.getBoundingClientRect().top);
  return { labels: [...t.children].map((d) => d.textContent), spread: tops.length ? Math.max(...tops) - Math.min(...tops) : 0 };
}));
async function lobby(page) { await page.reload(); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 15000 }); }

test('small phones: records, chances and the pot\'s course line stay whole at 320', { skip, timeout: 180000 }, async () => {
  const { ctx, page, errors } = await open(SMALL, SEED);
  try {
    // the lobby: the mode's best, tied to the line before it
    const info = await page.evaluate(() => document.getElementById('diffInfo').textContent);
    assert.ok(info.includes('\u00a0·\u00a0Best\u00a0169'), 'the best kept whole: ' + JSON.stringify(info));
    for (const l of await lines(page, '#diffInfo .dim')) assert.equal(l.lines, 1, l.text);

    // the player card's records, each on one line
    await page.click('#tabbar [data-tab="profile"]');
    await page.waitForSelector('.pbest', { timeout: 5000 });
    const recs = await lines(page, '.pbest .nw');
    assert.deepEqual(recs.map((r) => r.text.replace(/\s+/g, ' ')), ['Best streak 12', 'Most rings 34']);
    for (const l of recs) assert.equal(l.lines, 1, l.text + ' ' + JSON.stringify(l.tops));

    // a special's page: every "about 1 in N" kept whole
    await lobby(page);
    await page.click('#tabbar [data-tab="challenges"]');
    await page.waitForSelector('.spr-open', { timeout: 15000 });
    await page.click('.spr-open');
    await page.waitForFunction(() => /about/.test(document.getElementById('vPage').textContent), null, { timeout: 10000 });
    const sp = await page.evaluate(() => document.getElementById('vPage').textContent);
    assert.ok(/about\u00a01\u00a0in\u00a0\d/.test(sp), 'a chance is shown on the special page');
    assert.ok(!/about 1 in \d|about 1 in\u00a0\d|about\u00a01 in/.test(sp), 'no chance split by a plain space: ' + (sp.match(/about.{0,12}/g) || []).join(' | '));
    for (const l of await lines(page, '#vPage .nw')) assert.equal(l.lines, 1, 'the next special\'s name stays whole: ' + l.text + ' ' + JSON.stringify(l.tops));
    for (const t of await level(page)) assert.ok(t.spread <= 1, 'tile labels sit level on the special page: ' + JSON.stringify(t));

    // the pot's course line: "<blurb>. N rings long", never a dangling " · "
    const now = new Date();
    if (!(now.getUTCHours() === 23 && now.getUTCMinutes() >= 30)) {
      await lobby(page);
      await page.click('#tabbar [data-tab="challenges"]');
      await page.waitForSelector('.cc-open[data-page="pot"]', { timeout: 15000 });
      await page.click('.cc-open[data-page="pot"]');
      await page.waitForSelector('.pot-goal span:not(.pot-ic)', { timeout: 10000 });
      const goal = await page.evaluate(() => document.querySelector('.pot-goal div span').textContent);
      assert.ok(/(^|\. )\d+\u00a0rings long$/.test(goal), 'the course line ends "N rings long": ' + JSON.stringify(goal));
      assert.ok(!/ · /.test(goal), 'no dangling dot: ' + JSON.stringify(goal));
      const tl = await level(page);
      for (const t of tl) assert.ok(t.spread <= 1, 'tile labels sit level on the pot page: ' + JSON.stringify(t));
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// e38071f: the Stats cards "Where runs end" and "Swish rate by level" say just the difficulty on their left, so at 320
// the left words and the figure on the right each keep to one line and sit side by side, on Easy and on Hard
test('small phones: the Stats cards for where runs end and swish rate by level keep their heads on one line', { skip, timeout: 60000 }, async () => {
  const lv = '[[40,30],[30,12],[18,3],[3,0],[0,0],[0,0],[0,0],[0,0]]', sw = '[[40,30],[30,24],[20,8],[12,4],[0,0],[0,0],[0,0],[0,0]]';
  const { ctx, page, errors } = await open(SMALL, `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.profile', '{"lv":[${lv},${lv}]}'); localStorage.setItem('soldunk.stats', '{"runs":91,"wagered":9.1,"returned":8.2,"history":[],"lvsw":[${sw},${sw}]}');`);
  try {
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('#vPage .lvsw', { timeout: 5000 });
    const heads = await page.evaluate(() => [...document.querySelectorAll('#vPage .ends .form-h')].filter((e) => e.offsetParent).map((h) => {
      const one = (el) => { const r = document.createRange(); r.selectNodeContents(el); const t = [...r.getClientRects()].filter((x) => x.width > 0).map((x) => x.top).sort((a, b) => a - b); return t.reduce((n, x, i) => n + (i && x - t[i - 1] >= 6 ? 1 : 0), t.length ? 1 : 0); };
      const a = h.querySelector('span'), b = h.querySelector('b'), ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return { left: a.textContent, right: b.textContent, la: one(a), lb: one(b), side: rb.left >= ra.right - 1 && Math.abs(ra.top - rb.top) < 12, fits: rb.right <= document.documentElement.clientWidth + 0.5, ends: !h.closest('.lvsw') };
    }));
    assert.equal(heads.filter((h) => h.ends).length, 2, 'a where-runs-end card for Easy and for Hard ' + JSON.stringify(heads));
    assert.equal(heads.filter((h) => !h.ends).length, 2, 'a swish-rate-by-level card for Easy and for Hard ' + JSON.stringify(heads));
    for (const h of heads) {
      assert.match(h.left, /^(Easy|Hard)$/, 'the left says just the difficulty');
      assert.equal(h.la, 1, h.left + ' on one line');
      assert.equal(h.lb, 1, JSON.stringify(h.right) + ' on one line');
      assert.ok(h.side, 'the figure sits beside the difficulty ' + JSON.stringify(h));
      assert.ok(h.fits, 'nothing runs off the screen ' + JSON.stringify(h));
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// c9dd607: Stats' recent runs give each run's gain or loss as the Wallet does (−0.10, 0.00, +1.134), at least two
// decimals and no more than it needs. Beside an even cash-out (0.00) and a loss (−0.10) the title keeps to one line
// at 320, and the line of mode, bet and time wraps whole if at all. Beside a win's wider amount the style may balance them over two lines
// ("Cashed out / at 12.3×", never "Cashed out at" over "12.3×" alone); the amount is always one line and nothing
// runs off the side
test('small phones: Stats\' recent runs keep each amount on one line, and an even or lost run\'s title too, at 320', { skip, timeout: 60000 }, async () => {
  const now = Date.now(), H = [
    { t: now - 60e3, di: 1, bet: 0.25, payout: 22.155, mult: 88.62, result: 'cashout', level: 8 },
    { t: now - 120e3, di: 0, bet: 0.1, payout: 1.234, mult: 12.34, result: 'cashout', level: 6 },
    { t: now - 180e3, di: 0, bet: 0.1, payout: 0.1, mult: 1, result: 'cashout', level: 2 },
    { t: now - 3 * 3600e3, di: 1, bet: 0.1, payout: 0, mult: 0, result: 'bust', level: 3 },
  ];
  const { ctx, page, errors } = await open(SMALL, `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.stats', ${JSON.stringify(JSON.stringify({ runs: 4, wagered: 0.55, returned: 23.489, history: H }))});`);
  try {
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('#vPage .runs .rr', { timeout: 5000 });
    const rows = await page.evaluate(() => [...document.querySelectorAll('#vPage .runs .rr')].map((r) => {
      // lines by vertical overlap (the amount's small "SOL" sits in another font, some pixels lower on the same line),
      // with each line's width
      const one = (el) => { const g = document.createRange(); g.selectNodeContents(el); const rs = [...g.getClientRects()].filter((x) => x.width > 0).sort((a, b) => a.top - b.top); const ls = []; let bottom = -Infinity; for (const x of rs) { if (x.top >= bottom - 1) { ls.push({ l: x.left, r: x.right }); bottom = x.bottom; } else { const c = ls[ls.length - 1]; c.l = Math.min(c.l, x.left); c.r = Math.max(c.r, x.right); bottom = Math.max(bottom, x.bottom); } } return ls.map((x) => x.r - x.l); };
      const b = r.querySelector('.rr-t b'), sub = r.querySelector('.rr-t > span'), v = r.querySelector('.rr-v'), rv = v.getBoundingClientRect();
      return { title: b.textContent, sub: sub.textContent, amt: v.textContent.replace(/\s+/g, ''), lt: one(b), ls: one(sub), lv: one(v).length, fits: rv.right <= document.documentElement.clientWidth + 0.5 && r.scrollWidth <= r.clientWidth + 1 };
    }));
    assert.equal(rows.length, 4, JSON.stringify(rows));
    assert.deepEqual(rows.map((r) => r.amt), ['+21.905SOL', '+1.134SOL', '0.00SOL', '−0.10SOL'], 'amounts read like the Wallet\'s');
    for (const r of rows) {
      const win = r.amt.startsWith('+'), why = JSON.stringify(r);
      assert.equal(r.lv, 1, r.amt + ' on one line');
      assert.ok(r.fits, 'nothing runs off the side ' + why);
      assert.ok(r.lt.length <= (win ? 2 : 1), 'the title on ' + (win ? 'two lines at most' : 'one line') + ' ' + why);
      if (r.lt.length === 2) assert.ok(Math.min(...r.lt) / Math.max(...r.lt) >= 0.5, 'the title balanced over its two lines, the multiplier not alone ' + why);
      // the line of mode, bet and time may wrap on any row, and only whole ("Easy · 0.1 SOL" / "3 h ago", as the style
      // says): its only plain spaces are the ones after a "·", every other space is a non-breaking one
      assert.ok(r.ls.length <= 2, 'the line on two lines at most ' + why);
      assert.doesNotMatch(r.sub.replace(/· /g, ''), / /, 'the line breaks only between its parts ' + JSON.stringify(r.sub));
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
