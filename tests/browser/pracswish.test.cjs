// Practice's "Retry, swish only" (fa0e9fa, 24a1fd6): its own record per difficulty, the most swishes in a row in one go.
// Passing the record is called out once, named on the card and kept; a replay of that try (Watch it again) neither
// counts nor calls it out again; the other difficulty's record is never touched, and nothing in the wallet moves.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const seedPrefs = (p) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify(p))});`;
const pracSw = (page) => page.evaluate(() => (JSON.parse(localStorage.getItem('soldunk.prefs') || '{}').pracSw || null));
const over = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 90000 });
// every callout as it is shown
const watchCallouts = (page) => page.evaluate(() => {
  window.__calls = [];
  const t = document.getElementById('callT'), s = document.getElementById('callS');
  new MutationObserver(() => window.__calls.push({ t: t.textContent, s: s ? s.textContent : '', watch: !!__solDunk.run.watch })).observe(t, { childList: true, characterData: true, subtree: true });
});

test('practice swish only: passing your record is called out once and kept for this difficulty; its replay counts nothing', { skip, timeout: 240000 }, async () => {
  // a record of 2 on Easy and 7 on Hard; the practice ring record set out of reach, so its own callout stays quiet
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5, pracSw: [2, 7], pracBest: [999, 999] }));
  try {
    const m0 = await page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs }));
    await watchCallouts(page);
    // a miss first (one tap and a fall), so the card offers the swish only retry
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => __solDunk.tap());
    await over(page);
    assert.equal(await page.$eval('#swPracBtn', (e) => e.textContent), 'Retry, swish only');
    await page.click('#swPracBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.run.swPrac, null, { timeout: 10000 });
    const prompt = await page.$eval('#prompt', (e) => e.textContent);
    assert.match(prompt, /Swish only: a rim ends this try\. Your best: 2 in a row\./, 'the prompt names this difficulty\'s record, not Hard\'s');

    // swish past the record, then let the ball fall inside the level
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.run.swRun >= 4 || __solDunk.phase() !== 'play', null, { timeout: 60000, polling: 50 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await over(page);
    const a = await page.evaluate(() => ({ n: __solDunk.run.swRun, newSw: __solDunk.run.newSwBest, outs: __solDunk.run.st.outcomes.slice(), hl: document.getElementById('resHl').textContent, rings: __solDunk.run.lastTry && __solDunk.run.lastTry.rings }));
    assert.ok(a.n >= 3, 'the go swished past the record of 2: ' + JSON.stringify(a.outs));
    assert.ok(a.outs.every((o) => o === 'S'), 'a swish only go has no rims before its end');
    assert.equal(a.newSw, true);
    assert.match(a.hl, new RegExp('New swish only best: ' + a.n + ' in a row'));
    assert.deepEqual(await pracSw(page), [a.n, 7], 'kept for Easy; Hard\'s record untouched');
    assert.equal(a.rings, a.outs.length, 'a fall, not a rim: every ring passed counts for the last try');
    const said = (await page.evaluate(() => window.__calls)).filter((c) => c.t === 'New swish only best');
    assert.equal(said.length, 1, 'called out once: ' + JSON.stringify(said));
    assert.equal(said[0].s, '3 in a row, past your 2', 'at the swish that passed it');

    // Watch it again: the same swishes fly again, but nothing is counted or called out
    await page.waitForTimeout(150);
    await page.click('#watchBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'play' && __solDunk.run.watch, null, { timeout: 10000 });
    await over(page);
    assert.deepEqual(await pracSw(page), [a.n, 7], 'the replay changes no record');
    const replaySaid = (await page.evaluate(() => window.__calls)).filter((c) => c.t === 'New swish only best' && c.watch);
    assert.deepEqual(replaySaid, [], 'the replay calls nothing out');
    assert.doesNotMatch(await page.$eval('#resHl', (e) => e.textContent), /Swish only: \d+ in a row/, 'and the replay\'s card counts no swish only run');

    assert.deepEqual(await page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs })), m0, 'practice moves nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
