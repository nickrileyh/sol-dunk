// Perfect levels in a run: the callout that counts back-to-back perfect levels (3981ac6) and the one that says the
// green ring decides a perfect level (19ab3c8). Demo only: an Easy run with the game's perfect bot, cashed out.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const NH = 6; // rings in a level

test('back-to-back perfect levels count up on the callout, and the green ring is called out on a perfect line', { skip, timeout: 180000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    // every callout title as it is shown, with the level and swishes so far at that moment
    await page.evaluate(() => {
      window.__calls = [];
      const t = document.getElementById('callT');
      new MutationObserver(() => { if (t.textContent) window.__calls.push({ t: t.textContent, lvl: __solDunk.run.level, sw: __solDunk.run.lvlSw }); })
        .observe(t, { childList: true, characterData: true, subtree: true });
    });
    await page.evaluate(() => document.querySelector('#diff0').click());
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    const cps = []; // one entry per checkpoint reached
    let prevLvl = 0;
    for (let i = 0; i < 1500; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'over') break;
      if (ph === 'checkpoint') {
        const cp = await page.evaluate(() => ({ lvl: __solDunk.run.level, sw: __solDunk.run.lvlSw, row: __solDunk.run.perfRow, title: document.getElementById('cpTitle').textContent }));
        if (cp.lvl !== prevLvl) {
          await page.waitForTimeout(1500); // let the checkpoint's callouts come up
          cps.push(cp); prevLvl = cp.lvl;
          const twoInRow = cps.some((c) => c.row >= 2);
          if (cps.length >= 5 || (twoInRow && cps.length >= 3)) { await page.click('#cashBtn'); break; }
          await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap());
        }
      }
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 20000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const calls = await page.evaluate(() => window.__calls);
    const info = JSON.stringify({ cps, calls: calls.map((c) => `${c.lvl}:${c.sw}:${c.t}`) });

    assert.ok(cps.length >= 2, 'the run reached at least two checkpoints ' + info);
    // the count: one more on each perfect level, back to 0 on any other
    let row = 0;
    for (const c of cps) {
      row = c.sw === NH ? row + 1 : 0;
      assert.equal(c.row, row, `level ${c.lvl}: ${c.sw} swishes gives a perfect row of ${row} ` + info);
      assert.equal(/Perfect$/.test(c.title), c.sw === NH, `level ${c.lvl}: the checkpoint wears the Perfect badge only on a perfect level ` + info);
    }
    assert.ok(cps.some((c) => c.row >= 2), 'the perfect bot strung two perfect levels together ' + info);

    // the callouts: the first of a row says Perfect level, later ones count
    for (const c of cps.filter((x) => x.sw === NH)) {
      const want = c.row >= 2 ? `${c.row} perfect in a row` : 'Perfect level';
      assert.ok(calls.some((k) => k.lvl === c.lvl && k.t === want), `level ${c.lvl} called out "${want}" ` + info);
    }
    assert.ok(!calls.some((k) => /^1 perfect in a row$/.test(k.t)), 'never "1 perfect in a row" ' + info);
    // the green ring: called out only when every ring before it in the level was a swish
    const onLine = calls.filter((k) => k.t === 'Perfect on the line');
    assert.ok(onLine.length >= 1, 'a perfect line was called out at least once ' + info);
    // (shown a moment after it is raised, so the green ring may already have dropped: 5 or 6 swishes, never fewer)
    for (const k of onLine) assert.ok(k.sw >= NH - 1, `"Perfect on the line" came with ${k.sw} swishes in the level ` + info);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// 964a9b2: the last ring of the last level comes in with "Final ring", once, and takes the place of "Perfect on the line"
test('the last level\'s green ring is called out as the Final ring, once', { skip, timeout: 480000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await page.evaluate(() => {
      window.__calls = [];
      const t = document.getElementById('callT'), s = document.getElementById('callS');
      new MutationObserver(() => { if (t.textContent) window.__calls.push({ t: t.textContent, s: s.textContent, lvl: __solDunk.run.level, sw: __solDunk.run.lvlSw }); })
        .observe(t, { childList: true, characterData: true, subtree: true });
    });
    const NL = await page.evaluate(() => __solDunk.E.LEVELS);
    await page.evaluate(() => document.querySelector('#diff0').click());
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    let prevLvl = 0;
    for (let i = 0; i < 4000; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'over') break;
      if (ph === 'checkpoint') {
        const lvl = await page.evaluate(() => __solDunk.run.level);
        if (lvl !== prevLvl) { prevLvl = lvl; await page.waitForTimeout(400); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
      }
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 20000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const end = await page.evaluate(() => ({ level: __solDunk.run.level, lost: __solDunk.run.lost }));
    const calls = await page.evaluate(() => window.__calls);
    const info = JSON.stringify({ end, calls: calls.map((c) => `${c.lvl}:${c.sw}:${c.t}/${c.s}`) });
    assert.equal(end.level, NL, 'the perfect bot flew every level on Easy ' + info);
    assert.equal(end.lost, false, 'and finished the run ' + info);

    const fin = calls.filter((k) => k.t === 'Final ring');
    assert.equal(fin.length, 1, 'Final ring is called out once ' + info);
    assert.equal(fin[0].lvl, NL, 'on the last level ' + info);
    assert.ok(['Perfect on the line too', 'Get through to finish all ' + NL + ' levels'].includes(fin[0].s), 'with its line ' + info);
    if (fin[0].s === 'Perfect on the line too') assert.ok(fin[0].sw >= NH - 1, 'the perfect part only after five swishes ' + info);
    assert.ok(!calls.some((k) => k.lvl === NL && k.t === 'Perfect on the line'), 'the last level folds Perfect on the line into the Final ring ' + info);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
