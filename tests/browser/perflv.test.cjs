// Perfect levels and swish rate by level, from saves that were edited (0f21ce6, 5eef505) and in play (e76bbca).
// Display only: nothing here changes a balance. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

// raw JSON on purpose: 1e999 reads back as Infinity, the case the fixes are about
const seed = (prefs, stats) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(prefs)}); localStorage.setItem('soldunk.stats', ${JSON.stringify(stats)});`;
const STATS = '{"runs":9,"hoops":140,"swishes":40,"lvsw":[[[1e999,1e999],[20,10],[1e999,5],[-4,2],[20,"x"],[20,15],[20,4],[20,2]]]}';
async function statsPage(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('.mile-l', { timeout: 5000 });
  return page.evaluate(() => {
    const b = document.getElementById('pgBody'), t = b.innerText, pl = [...b.querySelectorAll('.perf-lv')];
    const lv = b.querySelector('.lvsw');
    return {
      bad: /Infinity|NaN|∞|undefined/.test(t), injected: document.querySelectorAll('#pwned').length,
      perf: pl.map((x) => ({ head: x.querySelector('.form-h span').textContent + ' · ' + x.querySelector('.form-h b').textContent, on: x.querySelectorAll('.perf-segs i.on').length })),
      lv: lv ? { head: lv.querySelector('.form-h b').textContent, line: lv.querySelector('.ends-l').textContent } : null,
    };
  });
}

test('stats: edited swish-by-level counts and perfect-level saves show nothing broken; sound ones draw', { skip, timeout: 120000 }, async () => {
  for (const perfLv of ['[-1]', '[1e999]', '[-1e999]', '["<img src=x id=pwned>"]', '[{"a":1}]']) {
    const { ctx, page, errors } = await open(PHONE, seed(`{"tour":1,"perfLv":${perfLv}}`, STATS));
    try {
      const s = await statsPage(page);
      assert.equal(s.bad, false, perfLv + ': no Infinity, NaN or ∞ on Stats');
      assert.equal(s.injected, 0);
      assert.deepEqual(s.perf, [], perfLv + ': no Perfect levels card');
      // the swish rates skip the levels whose counts read back as Infinity or below 0, and keep the sound ones
      assert.deepEqual(s.lv, { head: 'Best: level 6, 75%', line: 'Level 5 is your hardest to swish: 0%, against 75% on level 6. Practice level 5 free' });
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  const { ctx, page, errors } = await open(PHONE, seed('{"tour":1,"perfLv":[5]}', STATS));
  try {
    const s = await statsPage(page);
    assert.deepEqual(s.perf, [{ head: 'Easy · 2 of 8', on: 2 }], 'levels 1 and 3 flown perfect on Easy');
    assert.equal(s.bad, false);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// e76bbca: a level flown perfect for the first time says how many of the eight are in, once two or more are; the first
// one still says 6 of 6 swishes.
test('a newly perfect level counts the levels flown perfect on its callout', { skip, timeout: 240000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seed('{"tour":1,"perfLv":[16]}', '{"runs":3,"hoops":20,"swishes":8}'));
  try {
    await page.evaluate(() => {
      window.__calls = [];
      const c = document.getElementById('callout');
      new MutationObserver(() => {
        const t = document.getElementById('callT').textContent, s = document.getElementById('callS').textContent, l = window.__calls[window.__calls.length - 1];
        if (t && !(l && l.t === t && l.s === s)) window.__calls.push({ t, s, lvl: __solDunk.run.level, sw: __solDunk.run.lvlSw });
      }).observe(c, { childList: true, characterData: true, subtree: true });
    });
    await page.evaluate(() => document.querySelector('#diff0').click());
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    let perf = 0, lvl = 0;
    for (let i = 0; i < 1500 && !perf; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'over') break;
      if (ph === 'checkpoint') {
        const c = await page.evaluate(() => ({ l: __solDunk.run.level, sw: __solDunk.run.lvlSw }));
        if (c.l !== lvl) {
          lvl = c.l; await page.waitForTimeout(1500);
          if (c.sw === 6 && c.l !== 5) perf = c.l; // a new perfect level (level 5 was already in)
          if (perf || lvl >= 4) { await page.click('#cashBtn'); break; }
          await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap());
        }
      }
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    const calls = await page.evaluate(() => window.__calls), pl = await page.evaluate(() => JSON.parse(localStorage.getItem('soldunk.prefs')).perfLv);
    const info = JSON.stringify(calls);
    assert.ok(perf, 'the perfect bot flew a new level perfect ' + info);
    assert.equal(pl[0], 16 | (1 << (perf - 1)), 'the level is saved as flown perfect');
    const c = calls.find((x) => x.lvl === perf && /^(Perfect level|\d+ perfect in a row)$/.test(x.t));
    assert.ok(c, 'its callout came up ' + info);
    assert.match(c.s, /^2 of 8 levels now flown perfect · \+10( · new trophy \+50 XP)?$/, info); // fun round 59: the Perfect level trophy earned there rides along
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// 5eef505: practice that swishes a level well above its rate in runs says so on the result card. A runs tally that
// reads back as Infinity is skipped rather than shown as "against NaN% in your runs"; a sound one is compared.
test('practice against runs: an edited runs tally says nothing, a sound one is compared', { skip, timeout: 240000 }, async () => {
  const fly = async (lv1) => {
    const { ctx, page, errors } = await open(PHONE, seed('{"tour":1,"di":0,"pracClears":5}', `{"runs":9,"hoops":140,"swishes":40,"lvsw":[[${lv1}]]}`));
    try {
      await page.click('#practiceBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 90000 });
      await page.evaluate(() => __solDunk.autoplay(null));
      const atCp = (await page.evaluate(() => __solDunk.phase())) === 'checkpoint';
      if (atCp) { await page.waitForTimeout(900); await page.click('#cashBtn'); }
      await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 20000 });
      const r = await page.evaluate(() => ({ hl: [...document.querySelectorAll('#resHl span')].map((s) => s.textContent), text: document.getElementById('result').innerText, plt: __solDunk.run.plt }));
      assert.deepEqual(errors, []);
      return { atCp, ...r };
    } finally { await ctx.close(); }
  };
  for (const bad of ['[1e999,1e999]', '[1e999,3]', '[20,1e999]', '[-1e999,2]']) {
    const r = await fly(bad);
    assert.doesNotMatch(r.text, /NaN|Infinity|∞/, bad + ': ' + JSON.stringify(r.hl));
    if (/^\[1e999|^\[-/.test(bad)) assert.ok(!r.hl.some((x) => /in your runs/.test(x)), bad + ': no comparison with a count that isn\'t real');
  }
  const r = await fly('[20,2]'); // 10% in runs
  assert.ok(r.atCp, 'the perfect bot cleared level 1 in practice');
  const q = r.plt[1] || r.plt['1'];
  const want = q && Math.round((q[1] / q[0]) * 100) - 10 >= 10 ? `Level 1: ${q[1]} of ${q[0]} swished, against 10% in your runs` : null;
  assert.equal(r.hl.find((x) => /in your runs/.test(x)) || null, want, JSON.stringify(r));
});
