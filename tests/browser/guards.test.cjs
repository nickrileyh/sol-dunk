// Saves and screens that should hold up: a damaged save must not break a page, and a number that isn't set yet
// reads as a quiet dash. Demo only: nothing here bets.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const T = { skip, timeout: 120000 };
const today = () => new Date().toISOString().slice(0, 10);
const toChallenges = (page) => page.evaluate(() => [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)).click());

// aa0fd38: the Duel page read the rings of the last duel kept in the save; a damaged one broke the page
test('a damaged last-duel record in the save leaves the Duel page working', T, async () => {
  for (const last of ['oops', 7, { status: 'won' }, { you: 5 }, { you: null, rival: {} }, []]) {
    const rec = { day: today(), w: 1, l: 0, d: 0, lv: 1.2, last };
    const { ctx, page, errors } = await open(PHONE, `localStorage.setItem('soldunk.duel', ${JSON.stringify(JSON.stringify(rec))});`);
    try {
      await toChallenges(page);
      await page.waitForSelector('[data-page="duel"]', { state: 'visible', timeout: 10000 });
      await page.click('[data-page="duel"]');
      await page.waitForSelector('#duPlay', { state: 'visible', timeout: 8000 });
      assert.deepEqual(errors, [], 'no errors with last = ' + JSON.stringify(last));
      // and a duel still starts from the page
      await page.click('#duPlay');
      await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'duel', null, { timeout: 10000 });
      assert.deepEqual(errors, [], 'the duel starts with last = ' + JSON.stringify(last));
    } finally { await ctx.close(); }
  }
});

// dbc5516: before there is anything to show, Stats shows a quiet dash, never a value; every dash is marked so
test('a fresh player\'s Stats shows unset numbers as quiet dashes', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await page.evaluate(() => document.getElementById('tabProfile').click());
    await page.waitForSelector('[data-page="stats"]', { timeout: 5000 });
    await page.click('[data-page="stats"]');
    await page.waitForSelector('.tiles', { timeout: 5000 });
    const r = await page.evaluate(() => {
      const bs = [...document.querySelectorAll('.tiles b, .bests b, .rec-t b')];
      return { n: bs.length, dash: bs.filter((b) => b.textContent.trim() === '–').map((b) => b.className), nil: bs.filter((b) => b.classList.contains('nil')).map((b) => b.textContent.trim()), w: [...document.querySelectorAll('b.nil')].map((b) => getComputedStyle(b).fontWeight) };
    });
    assert.ok(r.dash.length >= 2, 'a fresh player has dashes to show: ' + JSON.stringify(r));
    assert.ok(r.dash.every((c) => /\bnil\b/.test(c)), 'every dash is marked quiet: ' + JSON.stringify(r.dash));
    assert.ok(r.nil.every((t) => t === '–'), 'only dashes are marked quiet: ' + JSON.stringify(r.nil));
    assert.ok(r.w.every((w) => +w <= 500), 'and drawn lighter: ' + JSON.stringify(r.w));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
