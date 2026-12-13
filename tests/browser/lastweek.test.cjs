// Stats' "Last 7 days" against the 7 before (fun round 42, c717645): a tally a UTC day of runs, rings and swishes.
// A paid run adds to today; practice and ring drills add nothing; the card shows only once both weeks have play; a
// week that fell reads "down N" in grey and an equal one "same". A save that is old or edited (counts as strings or
// markup, days ahead of today, keys that aren't days, entries that aren't lists) neither breaks the sums nor puts
// anything but numbers on the page, and the next run tidies it to the last 14 days.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, playRun } = require('./lib.cjs');

test.before(launch);
test.after(close);

const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const seed = (stats, prefs) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify(prefs || { tour: 1 }))}); localStorage.setItem('soldunk.stats', ${JSON.stringify(JSON.stringify(stats))});`;
const statsRows = async (page) => {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('#pgBody', { timeout: 5000 });
  await page.waitForTimeout(300);
  return page.evaluate(() => ({
    rows: [...document.querySelectorAll('.wk .wk-r')].map((r) => r.textContent.replace(/\s+/g, ' ').trim()),
    up: [...document.querySelectorAll('.wk .wk-d')].map((d) => d.classList.contains('up')),
    injected: document.querySelectorAll('#pwned, .wk img, .wk b b').length
  }));
};
const late = () => new Date().getUTCHours() === 23 && new Date().getUTCMinutes() >= 50; // a run could land on tomorrow

test('last 7 days: down reads grey, same reads same, and the card waits for both weeks', { skip, timeout: 120000 }, async () => {
  {
    const { ctx, page, errors } = await open(PHONE, seed({ runs: 9, wk: { [day(0)]: [2, 10, 4], [day(6)]: [1, 5, 1], [day(7)]: [4, 15, 9], [day(13)]: [1, 0, 0] } }));
    try {
      const r = await statsRows(page);
      assert.deepEqual(r.rows, ['Runs3down 2, was 5', 'Rings15same, was 15', 'Swishes5down 5, was 10'], 'day 6 is this week and day 7 the week before');
      assert.deepEqual(r.up, [false, false, false]);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  for (const wk of [{ [day(1)]: [3, 9, 2] }, { [day(8)]: [3, 9, 2] }, {}, null]) {
    const { ctx, page, errors } = await open(PHONE, seed({ runs: 3, wk }));
    try {
      const r = await statsRows(page);
      assert.deepEqual(r.rows, [], 'one week alone shows no card: ' + JSON.stringify(wk));
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('last 7 days: an edited save shows only numbers, and the next run tidies it and counts from its real counts', { skip, timeout: 240000 }, async (t) => {
  if (late()) { t.skip('too close to midnight UTC'); return; }
  const wk = {
    [day(0)]: ['5', '<img src=x id=pwned>', 'NaN'], // today: counts saved as text
    [day(2)]: [1, -40, 'Infinity'],
    [day(9)]: [2, 7.9, 3],
    [day(-3)]: [50, 50, 50], // a day ahead of today (a clock moved back)
    [day(15)]: [9, 9, 9], // too old
    'nope': [7, 7, 7], [day(4)]: 'x', [day(5)]: { 0: 4 }
  };
  const { ctx, page, errors } = await open(PHONE, seed({ runs: 8, wk }));
  try {
    let r = await statsRows(page);
    // this week: today 5 runs and day 2 one run; text, negative and endless counts add nothing; day 9's 7.9 rings count as 7
    assert.deepEqual(r.rows, ['Runs6up 4, was 2', 'Rings0down 7, was 7', 'Swishes0down 3, was 3']);
    assert.equal(r.injected, 0, 'nothing from the save becomes markup');
    // a paid demo run on Easy adds to today
    await page.click('#tabbar [data-tab="play"]');
    const before = await page.evaluate(() => JSON.parse(JSON.stringify(__solDunk.stats.wk || {})));
    assert.ok(before[day(0)], 'the save loaded as is');
    await playRun(page, 0, 'good', 1);
    const run = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, swishes: __solDunk.run.swishes }));
    const after = await page.evaluate(() => JSON.parse(JSON.stringify(__solDunk.stats.wk)));
    assert.deepEqual(after[day(0)], [6, run.hoops, run.swishes], 'today is three counts again, from 5 runs and none of the text');
    assert.deepEqual(Object.keys(after).sort(), [day(9), day(2), day(0)].sort(), 'only real days of the last 14 stay');
    assert.deepEqual(after[day(2)], [1, -40, 'Infinity'], 'other days are kept as saved; the sums skip what isn\'t a count');
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('arming'); }, null, { timeout: 10000 });
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    r = await statsRows(page);
    assert.equal(r.rows[0], 'Runs7up 5, was 2');
    assert.equal(r.rows[1], 'Rings' + run.hoops + (run.hoops > 7 ? 'up ' + (run.hoops - 7) : run.hoops < 7 ? 'down ' + (7 - run.hoops) : 'same') + ', was 7');
    assert.equal(r.injected, 0);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('last 7 days: practice and a ring drill add nothing to the week', { skip, timeout: 240000 }, async (t) => {
  if (late()) { t.skip('too close to midnight UTC'); return; }
  const wk = { [day(0)]: [2, 10, 4], [day(8)]: [1, 3, 1] };
  const { ctx, page, errors } = await open(PHONE, seed({ runs: 3, wk }, { tour: 1, di: 0, pracClears: 5, met: { mov: 1 } }));
  try {
    // a ring drill from Stats, flown by the bot to a fall
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.drill-r[data-k="amp"]', { timeout: 5000 });
    await page.click('.drill-r[data-k="amp"]');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.ok(await page.evaluate(() => !!__solDunk.run.drill), 'a drill started');
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 120000, polling: 100 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const wkNow = await page.evaluate(() => JSON.parse(JSON.stringify(__solDunk.stats.wk)));
    assert.deepEqual(wkNow, wk, 'the drill left the week alone');
    assert.equal(await page.evaluate(() => __solDunk.stats.runs), 3, 'and the run count');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
