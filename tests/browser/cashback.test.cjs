// 4e0f3f6: a run cashed out for no more than its bet (Easy pays 1x a hoop on levels 1 and 2, so perfect play cashes
// out at checkpoint 2 with the bet back) doesn't count as play: no mission progress and no rakeback volume, and its
// bet is kept apart as stats.cp1, as a checkpoint 1 cash-out is. A run that ends in a miss still counts.
// 5eef505: an edited swish-by-level tally that reads back as Infinity no longer puts "against NaN%" on a practice
// result. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, playRun } = require('./lib.cjs');

test.before(launch);
test.after(close);

const PREFS = `localStorage.setItem('soldunk.prefs', '{"tour":1,"di":0,"bet":0.1}');`;
const tally = (page) => page.evaluate(() => {
  const p = __solDunk.profile, ms = p.ms || {}, rb = p.rb || {};
  return { played: (ms.dp || 0) + (ms.wp || 0), vol: rb.v || 0, cp1: __solDunk.stats.cp1 || 0 };
});
const back = async (page) => { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); };

test('a cash-out that pays back no more than its bet counts as no play; a miss still counts', { skip, timeout: 300000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, PREFS);
  try {
    // Easy, perfect play, cashed out at checkpoint 2
    let r = null;
    for (let i = 0; i < 3 && !(r && r.run.level === 2 && !r.run.lost); i++) {
      if (i) await back(page);
      const t0 = await tally(page);
      r = await playRun(page, 0, 'perfect', 2);
      if (r.run.level !== 2 || r.run.lost) continue; // the bot missed before checkpoint 2: try again
      const t1 = await tally(page), bet = r.run.bet;
      if (r.run.total <= 1 + 1e-9) {
        assert.ok(Math.abs(t1.played - t0.played) < 1e-9, 'no mission play for the bet back ' + JSON.stringify({ t0, t1, run: r.run }));
        assert.ok(Math.abs(t1.vol - t0.vol) < 1e-12, 'no rakeback volume for the bet back ' + JSON.stringify({ t0, t1 }));
        assert.ok(Math.abs(t1.cp1 - t0.cp1 - bet) < 1e-9, 'the bet is kept apart as cp1 ' + JSON.stringify({ t0, t1, bet }));
      } else {
        assert.ok(t1.played > t0.played, 'a cash-out for more than the bet counts as play ' + JSON.stringify({ t0, t1, run: r.run }));
        assert.ok(Math.abs(t1.cp1 - t0.cp1) < 1e-9, 'and is not kept apart');
      }
    }
    assert.ok(r && r.run.level === 2 && !r.run.lost, 'a run reached checkpoint 2 ' + JSON.stringify(r && r.run));
    // a run that ends in a miss on level 1 still counts
    await back(page);
    const t0 = await tally(page);
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => __solDunk.tap());
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000 });
    await page.waitForTimeout(400);
    const t1 = await tally(page), lost = await page.evaluate(() => __solDunk.run.lost);
    assert.ok(lost, 'one tap and a fall is a miss');
    assert.ok(t1.played > t0.played, 'a miss counts its bet for missions ' + JSON.stringify({ t0, t1 }));
    assert.ok(t1.vol > t0.vol, 'and for rakeback');
    assert.ok(Math.abs(t1.cp1 - t0.cp1) < 1e-9, 'and is not kept apart');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('practice result: an endless swish-by-level tally shows no NaN', { skip, timeout: 180000 }, async () => {
  const lv = Array.from({ length: 8 }, () => '[1e999,1e999]').join(',');
  const { ctx, page, errors } = await open(PHONE, PREFS + ` localStorage.setItem('soldunk.stats', '{"lvsw":[[${lv}],[${lv}]]}');`);
  try {
    // a practice run with the pro bot, through its checkpoints until it misses; the bug needed a level of 5 rings or more
    let five = false;
    for (let i = 0; i < 3 && !five; i++) {
      if (i) { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); }
      await page.click('#practiceBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
      for (let k = 0; k < 2400; k++) {
        const ph = await page.evaluate(() => __solDunk.phase());
        if (ph === 'checkpoint') { await page.waitForTimeout(700); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
        else if (ph === 'over') break;
        await page.waitForTimeout(100);
      }
      await page.evaluate(() => __solDunk.autoplay(null));
      await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 30000 });
      five = await page.evaluate(() => Object.values(__solDunk.run.plt || {}).some((q) => q[0] >= 5));
    }
    assert.ok(five, 'a practised level of 5 rings or more');
    const text = await page.evaluate(() => document.getElementById('result').innerText);
    assert.ok(!/NaN|Infinity|∞/.test(text), 'the practice card shows nothing broken: ' + text.replace(/\s+/g, ' ').slice(0, 300));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
