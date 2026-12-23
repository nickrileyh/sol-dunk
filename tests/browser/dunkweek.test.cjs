// The Daily Dunk card's "Fly it again" on the week's best day (b09bda1). The button carries the day in the page, so a
// changed day must start nothing: not today, not a day older than the week, not a future or malformed day. The day is
// named by its own weekday, and when today is the week's best there is no button. Nothing is bet, paid or earned.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);
// these tests are about today and this week's days, which turn at midnight UTC: a test that starts in the last 10
// minutes of the day waits for the new one (as dunk.test does)
test.beforeEach(async () => { const left = 864e5 - (Date.now() % 864e5); if (left < 10 * 60000) await new Promise((r) => setTimeout(r, left + 30000)); }, { timeout: 11 * 60000 });

const dayAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const weekday = (d) => ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(d + 'T12:00:00Z').getUTCDay()];
const seed = (d) => `if (!sessionStorage.getItem('sd.seeded')) { sessionStorage.setItem('sd.seeded', '1'); localStorage.setItem('soldunk.dunk', ${JSON.stringify(JSON.stringify(d))}); }`;
const money = (page) => page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs, wagered: __solDunk.stats.wagered, xp: __solDunk.profile.xp }));
const record = (page) => page.evaluate(() => { const d = __solDunk.dunk().store; return JSON.stringify({ hist: d.hist, days: d.days, streak: d.streak, best: d.best, mine: d.mine }); });

async function toChallenges(page) {
  if (await page.evaluate(() => __solDunk.phase() !== 'lobby')) {
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
  }
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chDunk', { state: 'visible', timeout: 10000 });
}
// today's counted try (a fall before the first ring is a warm-up, so fly again; the autopilot's seed is random, so allow several goes)
async function countedTry(page, skill) {
  for (let i = 0; i < 6; i++) {
    await toChallenges(page);
    await page.click('#chDunk');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.evaluate((s) => { __solDunk.autoplay(s); __solDunk.tap(); }, skill);
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const mine = await page.evaluate(() => __solDunk.dunk().today.mine);
    if (mine) return mine;
  }
  throw new Error('no counted try');
}

test('daily dunk "Fly it again": named by its weekday; a changed day on the button starts nothing', { skip, timeout: 240000 }, async () => {
  const y = dayAgo(1), d3 = dayAgo(3);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 99999, days: 2, top: 1, saved: '', hist: { [y]: 12, [d3]: 99999 } }));
  try {
    const mine = await countedTry(page, 'casual');
    assert.ok(mine.score < 99999, 'today stays under the best day: ' + mine.score);
    await toChallenges(page);
    assert.equal(await page.getAttribute('#chDunkBestDay', 'data-day'), d3);
    assert.match(await page.textContent('.dd-wbest'), new RegExp('Best this week: 99999 points, ' + weekday(d3)));
    const rec0 = await record(page), m0 = await money(page);

    // the button's day changed in the page: none of these may start a flight (an empty day is no day at all: the
    // button then opens today's course as the card's own key does, a later try that counts for nothing)
    for (const bad of [dayAgo(0), dayAgo(7), dayAgo(30), dayAgo(-1), '2026-13-99', 'dailydunk|' + d3, '../' + d3]) {
      await page.evaluate((d) => document.getElementById('chDunkBestDay').setAttribute('data-day', d), bad);
      await page.click('#chDunkBestDay');
      await page.waitForTimeout(700);
      assert.equal(await page.evaluate(() => __solDunk.phase()), 'lobby', 'no flight for day ' + JSON.stringify(bad));
      if (!(await page.$('#chDunkBestDay'))) await toChallenges(page);
    }

    // the real day: its course, free, named by its weekday, with no ghost (only yesterday keeps a try to fly beside)
    await page.evaluate((d) => document.getElementById('chDunkBestDay').setAttribute('data-day', d), d3);
    await page.click('#chDunkBestDay');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    const k = await page.evaluate(() => ({ day: __solDunk.run.dk.day, yday: __solDunk.run.dk.yday, counted: __solDunk.run.dk.counted, ghost: __solDunk.run.ghostOf, prompt: document.getElementById('prompt').textContent }));
    assert.deepEqual({ day: k.day, yday: k.yday, counted: k.counted, ghost: k.ghost }, { day: d3, yday: d3, counted: false, ghost: null });
    assert.match(k.prompt, new RegExp('(^|fly)' + weekday(d3) + '’s course, free\\. Your try that day: 99999 points\\.'));
    // the same course as that day's: the seed is the day's own
    assert.equal(await page.evaluate((d) => JSON.stringify(__solDunk.run.st.hoops.map((h) => h.x)) === JSON.stringify(window.DunkDuel.generate('dailydunk|' + d).hoops.map((h) => h.x).slice(0, __solDunk.run.st.hoops.length)), d3), true, 'that day\'s course');
    await page.evaluate(() => __solDunk.tap());
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 60000, polling: 250 });
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    await page.waitForTimeout(400);
    assert.match(await page.textContent('#resSub'), new RegExp('(^|\\b)' + weekday(d3) + '’s course · free · '));

    assert.equal(await record(page), rec0, 'the Daily Dunk record is unchanged');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('daily dunk: when today is the week\'s best day there is nothing to fly again', { skip, timeout: 240000 }, async () => {
  const y = dayAgo(1), d2 = dayAgo(2);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 0, days: 2, top: 1, saved: '', hist: { [y]: 0, [d2]: 0 } }));
  try {
    const mine = await countedTry(page, 'good');
    assert.ok(mine.score > 0, 'today scored');
    await toChallenges(page);
    assert.match(await page.textContent('.dd-wbest'), /Best this week: /);
    assert.equal(await page.$('#chDunkBestDay'), null, 'today is the best day: no Fly it again');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
