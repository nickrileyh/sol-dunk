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
    // 0f197a8: said in full once a run; after that only when it would make perfect levels in a row, with the count
    assert.equal(onLine.length, 1, '"Perfect on the line" in full once a run ' + info);
    for (const k of calls) {
      const m = /^(\d+) perfect in a row on the line$/.exec(k.t);
      if (!m) continue;
      const prev = cps.find((c) => c.lvl === k.lvl - 1);
      assert.ok(prev && prev.sw === NH && prev.row === Number(m[1]) - 1, `level ${k.lvl}: "${k.t}" after a row of ${prev && prev.row} ` + info);
      assert.ok(k.sw >= NH - 1, `"${k.t}" came with ${k.sw} swishes ` + info);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// 964a9b2: the last ring of the last level comes in with "Final ring", once, and takes the place of "Perfect on the line"
// one Easy run with the perfect bot, Go at every checkpoint, to the end; every callout shown, with level and swishes
async function flyAll(page) {
  await page.evaluate(() => {
    window.__calls = [];
    const t = document.getElementById('callT'), s = document.getElementById('callS');
    new MutationObserver(() => { if (t.textContent) window.__calls.push({ t: t.textContent, s: s.textContent, lvl: __solDunk.run.level, sw: __solDunk.run.lvlSw }); })
      .observe(t, { childList: true, characterData: true, subtree: true });
  });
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
  return {
    end: await page.evaluate(() => ({ level: __solDunk.run.level, lost: __solDunk.run.lost, rings: __solDunk.run.st ? __solDunk.run.st.outcomes.length : null })),
    calls: await page.evaluate(() => window.__calls),
  };
}

// 964a9b2: the last ring of the last level comes in with "Final ring", once, and takes the place of "Perfect on the line".
// The perfect bot loses an Easy run now and then (seen once at level 8, Dec 12): a run lost before the last level's green
// ring came in shows nothing to check, so that run is flown again, up to 4 runs in all.
test('the last level\'s green ring is called out as the Final ring, once', { skip, timeout: 600000 }, async () => {
  const tries = [];
  for (let n = 0; n < 4; n++) {
    const { ctx, page, errors } = await open(PHONE);
    try {
      const NL = await page.evaluate(() => __solDunk.E.LEVELS);
      const { end, calls } = await flyAll(page);
      const fin = calls.filter((k) => k.t === 'Final ring');
      const info = JSON.stringify({ tries, end, calls: calls.map((c) => `${c.lvl}:${c.sw}:${c.t}/${c.s}`) });
      // a run lost before its last level's green ring came in: nothing to check, fly again
      if (end.lost && !fin.length && (end.level < NL || end.rings == null || end.rings < NH - 1)) { tries.push(`lost at level ${end.level}, ring ${end.rings}`); continue; }
      assert.equal(end.level, NL, 'the run reached the last level ' + info);
      assert.equal(fin.length, 1, 'Final ring is called out once ' + info);
      assert.equal(fin[0].lvl, NL, 'on the last level ' + info);
      assert.ok(['Perfect on the line too', 'Get through to finish all ' + NL + ' levels'].includes(fin[0].s), 'with its line ' + info);
      if (fin[0].s === 'Perfect on the line too') assert.ok(fin[0].sw >= NH - 1, 'the perfect part only after five swishes ' + info);
      assert.ok(!calls.some((k) => k.lvl === NL && k.t === 'Perfect on the line'), 'the last level folds Perfect on the line into the Final ring ' + info);
      assert.ok(!calls.some((k) => k.t === 'Final ring' && k.lvl < NL), 'never before the last level ' + info);
      assert.deepEqual(errors, []);
      return;
    } finally { await ctx.close(); }
  }
  assert.fail('the perfect bot lost 4 Easy runs before the last green ring: ' + tries.join('; '));
});

// e35a074: a level that beat every earlier try (3 or more) gets a "Finally" callout the first time it is cleared
test('Finally: a level cleared for the first time on try 3 or later is called out, and only then', { skip, timeout: 240000 }, async () => {
  for (const [rec, want] of [[[2, 0], 'Level 1 cleared on try 3'], [[1, 0], null], [[5, 1], null], [[4, 0], 'Level 1 cleared on try 5']]) {
    const { ctx, page, errors } = await open(PHONE);
    try {
      await page.evaluate((r) => {
        __solDunk.profile.lv[0][0] = r.slice(); // Easy, level 1: [tries, clears] before this run
        window.__calls = [];
        const t = document.getElementById('callT'), s = document.getElementById('callS');
        new MutationObserver(() => { if (t.textContent) window.__calls.push({ t: t.textContent, s: s.textContent, lvl: __solDunk.run.level }); })
          .observe(t, { childList: true, characterData: true, subtree: true });
      }, rec);
      await page.evaluate(() => document.querySelector('#diff0').click());
      await page.click('#playBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      await page.waitForFunction(() => ['checkpoint', 'over'].includes(__solDunk.phase()), null, { timeout: 60000 });
      await page.waitForTimeout(1500); // the checkpoint's callouts come up
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') await page.click('#cashBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 15000 });
      await page.evaluate(() => __solDunk.autoplay(null));
      const calls = await page.evaluate(() => window.__calls);
      const after = await page.evaluate(() => __solDunk.profile.lv[0][0].slice());
      const info = JSON.stringify({ rec, after, ph, calls: calls.map((c) => `${c.lvl}:${c.t}/${c.s}`) });
      assert.equal(ph, 'checkpoint', 'the perfect bot cleared level 1 ' + info);
      assert.deepEqual(after, [rec[0] + 1, rec[1] + 1], 'the try and the clear are counted ' + info);
      const fin = calls.filter((k) => k.t === 'Finally');
      if (want) {
        assert.equal(fin.length, 1, 'Finally is called out once ' + info);
        assert.equal(fin[0].s, want, info);
      } else assert.equal(fin.length, 0, 'no Finally ' + info);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

// 21aca38: in practice, a level that ended 3 or more tries in a row says "Finally" when it is cleared. A replay (Watch it
// again) is no try, and a clear starts the count over. Free practice only.
test('practice: Finally after 3 misses in a row at a level; a replay is no miss, and a clear starts over', { skip, timeout: 300000 }, async () => {
  const seed = `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify({ di: 0, pracClears: 5 }))});`;
  const armed = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 60000 });
  const ready = (page) => page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  // one tap and no more: the ball falls and the try ends at level 1
  const miss = async (page) => { await ready(page); await page.evaluate(() => { __solDunk.autoplay(null); __solDunk.tap(); }); await armed(page); assert.ok(await page.evaluate(() => __solDunk.run.lost && __solDunk.run.level === 1), 'missed at level 1'); };
  const retry = async (page) => { await page.waitForTimeout(150); await page.click('#againBtn'); };
  const clear = async (page) => {
    await ready(page);
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => ['checkpoint', 'over'].includes(__solDunk.phase()), null, { timeout: 60000 });
    await page.waitForTimeout(1500); // the clear's callouts come up
    assert.equal(await page.evaluate(() => __solDunk.phase()), 'checkpoint', 'the perfect bot cleared level 1');
    return page.evaluate(() => window.__calls.filter((k) => k.t === 'Finally'));
  };
  const start = async () => {
    const o = await open(PHONE, seed);
    await o.page.evaluate(() => {
      window.__calls = [];
      const t = document.getElementById('callT'), s = document.getElementById('callS');
      new MutationObserver(() => { if (t.textContent) window.__calls.push({ t: t.textContent, s: s.textContent, lvl: __solDunk.run.level }); })
        .observe(t, { childList: true, characterData: true, subtree: true });
    });
    await o.page.click('#practiceBtn');
    return o;
  };
  // two misses and a replay of the second: still only two, so no Finally
  {
    const { ctx, page, errors } = await start();
    try {
      await miss(page); await retry(page); await miss(page);
      await page.waitForTimeout(150); await page.click('#watchBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 });
      await armed(page);
      await retry(page);
      assert.deepEqual(await clear(page), [], 'two misses and a replay are not three misses');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  // three misses in a row, then the clear: Finally, once
  {
    const { ctx, page, errors } = await start();
    try {
      await miss(page); await retry(page); await miss(page); await retry(page); await miss(page); await retry(page);
      const fin = await clear(page);
      assert.equal(fin.length, 1, 'Finally once ' + JSON.stringify(fin));
      assert.equal(fin[0].s, 'Level 1 cleared after 3 misses');
      assert.equal(fin[0].lvl, 1);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

// 7c6ebc1: a demo run that wins outright (all levels, or the max win) puts its payout on the result card and into
// Stats. From Dec 13 the demo bank paid the balance but returned payout 0, so the card read "+-0.10 SOL".
test('a run won outright shows its payout on the card and records it in Stats, matching the balance', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    let end = null;
    // the perfect bot nearly always wins Easy outright, but not every time: a lost run plays again, up to 3 runs
    for (let tries = 0; tries < 3 && !(end && !end.lost); tries++) {
      const b0 = await page.evaluate(() => __solDunk.bal());
      if (tries) await page.click('#againBtn');
      else { await page.evaluate(() => document.querySelector('#diff0').click()); await page.click('#playBtn'); }
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      for (let i = 0; i < 2400; i++) {
        const ph = await page.evaluate(() => __solDunk.phase());
        if (ph === 'over') break;
        if (ph === 'checkpoint') { await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
        await page.waitForTimeout(100);
      }
      await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 30000 });
      await page.waitForTimeout(1500); // the amount counts up
      end = await page.evaluate((b) => ({ b0: b, b1: __solDunk.bal(), lost: __solDunk.run.lost, bet: __solDunk.run.bet, total: __solDunk.run.total, h: __solDunk.stats.history[0], num: document.getElementById('resNum').textContent }), b0);
      await page.evaluate(() => __solDunk.autoplay(null));
    }
    assert.equal(end.lost, false, 'the perfect bot wins a run outright in 3 tries');
    const paid = Math.round(end.bet * end.total * 1e9) / 1e9;
    assert.ok(paid > end.bet, 'a win pays more than the bet');
    assert.ok(Math.abs(end.b1 - end.b0 - (paid - end.bet)) < 1e-6, `the balance gains the payout less the bet: ${JSON.stringify(end)}`);
    assert.ok(Math.abs(end.h.payout - paid) < 1e-6, 'Stats records what came back');
    assert.doesNotMatch(end.num, /-/, 'the card shows a gain, not "+-"');
    assert.ok(Math.abs(parseFloat(end.num.replace(/[^\d.]/g, '')) - (paid - end.bet)) < 1e-3, `the card's amount is the profit: ${end.num}`);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
