// Moments the game calls out along the way: new ground on a level's banner (df36b0b) and a tie with the practice record
// one ring before it falls (55d8a24). Demo and free practice only: a run here is cashed out, practice bets nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const T = { skip, timeout: 240000 };
const seedPrefs = (p) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify(p))});`;

// record every banner and callout as it is shown, with the level and rings so far
const watch = (page) => page.evaluate(() => {
  window.__seen = [];
  const add = (kind, t, s) => () => { if (t.textContent) window.__seen.push({ kind, t: t.textContent, s: s.textContent, lvl: __solDunk.run.level, rings: __solDunk.run.hoops }); };
  for (const [kind, a, b] of [['banner', 'bannerT', 'bannerS'], ['call', 'callT', 'callS']]) {
    const t = document.getElementById(a), s = document.getElementById(b);
    const mo = new MutationObserver(add(kind, t, s));
    mo.observe(t, { childList: true, characterData: true, subtree: true });
    mo.observe(s, { childList: true, characterData: true, subtree: true });
  }
});

// Easy with the perfect bot through checkpoint 1 into level 2, then cash out at checkpoint 2
async function toLevel2(page) {
  await page.evaluate(() => document.querySelector('#diff0').click());
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction(() => __solDunk.phase() === 'checkpoint', null, { timeout: 60000 });
  await page.waitForTimeout(600); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap());
  await page.waitForFunction(() => ['checkpoint', 'over'].includes(__solDunk.phase()) && __solDunk.run.level === 2, null, { timeout: 60000 });
  if (await page.evaluate(() => __solDunk.phase()) === 'checkpoint') await page.click('#cashBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 15000 });
  await page.evaluate(() => __solDunk.autoplay(null));
}

test('a level reached for the first time on a difficulty says "New ground" on its banner, and only then', T, async () => {
  for (const [rec, fresh] of [[null, true], [[2, 1], false]]) {
    const { ctx, page, errors } = await open(PHONE);
    try {
      const name = await page.evaluate(() => __solDunk.E.DIFFS[0].name);
      if (rec) await page.evaluate((r) => { __solDunk.profile.lv[0][1] = r.slice(); }, rec); // level 2 on Easy flown before
      await watch(page);
      await toLevel2(page);
      const seen = await page.evaluate(() => window.__seen);
      const info = JSON.stringify({ rec, seen: seen.map((k) => `${k.kind}:${k.lvl}:${k.t}/${k.s}`) });
      const b2 = seen.filter((k) => k.kind === 'banner' && k.t === 'Level 2');
      assert.ok(b2.length >= 1, 'level 2 has its banner ' + info);
      const ng = 'New ground: your first run this far on ' + name;
      if (fresh) assert.ok(b2.some((k) => k.s === ng), `"${ng}" ` + info);
      else assert.ok(!seen.some((k) => /^New ground/.test(k.s)), 'no New ground on a level flown before ' + info);
      assert.ok(!seen.some((k) => k.kind === 'banner' && k.t === 'Level 1'), 'level 1 has no banner ' + info);
      assert.equal(await page.evaluate(() => __solDunk.profile.lv[0][1][0]), rec ? rec[0] + 1 : 1, 'the try on level 2 is counted ' + info);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

test('practice: one ring before the record, "Tied your best" is called out once; never for a record under 5', T, async () => {
  for (const best of [8, 4]) {
    const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5, pracBest: [best, 0] }));
    try {
      await watch(page);
      await page.click('#practiceBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      for (let i = 0; i < 1200; i++) {
        const s = await page.evaluate(() => ({ ph: __solDunk.phase(), rings: __solDunk.run.hoops }));
        if (s.rings >= best + 2 || s.ph === 'over') break;
        if (s.ph === 'checkpoint') { await page.waitForTimeout(600); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
        await page.waitForTimeout(100);
      }
      await page.waitForTimeout(1500); // the last callouts come up
      await page.evaluate(() => __solDunk.autoplay(null));
      const seen = await page.evaluate(() => window.__seen.filter((k) => k.kind === 'call'));
      const rings = await page.evaluate(() => __solDunk.run.hoops);
      const info = JSON.stringify({ best, rings, seen: seen.map((k) => `${k.rings}:${k.t}/${k.s}`) });
      assert.ok(rings > best, 'the perfect bot passed the record ' + info);
      const tie = seen.filter((k) => k.t === 'Tied your best');
      if (best >= 5) {
        assert.equal(tie.length, 1, 'the tie is called out once ' + info);
        assert.equal(tie[0].s, best + ' rings. The next one beats it', info);
        assert.ok(seen.some((k) => k.t === 'New practice best' && k.s === `${best + 1} rings, past your ${best}`), 'then the new best ' + info);
      } else assert.equal(tie.length, 0, 'no tie callout for a record of ' + best + ' ' + info);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

// 8f97366, f6cb1c2: the line under a miss names the kind of ring that ended 4 of the last 5 runs, once a visit for each
// kind; plain rings are never named, and three misses the same way in a row still lead with that habit instead
test('the miss tip names the kind of ring that keeps ending runs, once a visit for each kind', { skip, timeout: 60000 }, async () => {
  const AMP = { amp: 1 }, TILT = { tilt: 1, s: 1 }, DOOR = { v: 1 }, STILL = {};
  const { ctx, page, errors } = await open(PHONE);
  try {
    const tips = (seq) => page.evaluate((q) => q.map(([k, h]) => __solDunk.bustTip(k, h)), seq);
    // long, under, long, ... so no habit of three in a row builds up
    let got = await tips([['rimout', AMP], ['under', AMP], ['rimout', STILL], ['under', AMP]]);
    assert.ok(got.every((t) => !/ ended \d of your last/.test(t)), 'not yet: 3 of 4 ' + JSON.stringify(got));
    got = await tips([['rimout', AMP]]);
    assert.match(got[0], /^Moving rings ended 4 of your last 5 runs\. It caught the back of the rim\./, 'the 4th of 5 names moving rings');
    got = await tips([['under', AMP], ['rimout', AMP]]);
    assert.ok(got.every((t) => !/^Moving rings/.test(t)), 'said once a visit ' + JSON.stringify(got));
    // doors: an upright ring breaks any habit, so four door misses in a row are named
    got = await tips([['under', DOOR], ['over', DOOR], ['under', DOOR], ['over', DOOR]]);
    assert.match(got[3], /^Doors ended 4 of your last 5 runs\. It went over the gate\./, 'doors ' + JSON.stringify(got));
    assert.ok(got.slice(0, 3).every((t) => !/^Doors/.test(t)), 'not before the 4th ' + JSON.stringify(got));
    // plain rings are never named
    got = await tips([['rimout', STILL], ['under', STILL], ['rimout', STILL], ['under', STILL], ['rimout', STILL]]);
    assert.ok(got.every((t) => !/ ended \d of your last/.test(t)), 'plain rings ' + JSON.stringify(got));
    // three long misses in a row on tilted rims: the habit line leads
    got = await tips([['rimout', TILT], ['rimout', TILT], ['rimout', TILT]]);
    assert.match(got[2], /^Your last \d misses all went long\./, 'the habit line comes first ' + JSON.stringify(got));
    // and the tilted-rim line comes on the next tilted miss that is not part of a habit
    got = await tips([['under', TILT]]);
    assert.match(got[0], /^Tilted rims ended 4 of your last 5 runs\. It went under the ring\./, 'tilted rims ' + JSON.stringify(got));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// f8f3f44: a nova streak (5+) that a rim puts out is named once more as it ends, with the way back. 9a5173e: a green
// ring that rattles in says "Saved by the rim". A pro on Easy streaks and rims often; up to 4 runs to see a nova end.
test('a nova streak a rim puts out is named as it ends; a rattled-in green ring is Saved by the rim', { skip, timeout: 540000 }, async () => {
  const all = [];
  for (let n = 0; n < 4 && !all.some((k) => /^\d+-swish streak$/.test(k.t)); n++) {
    const { ctx, page, errors } = await open(PHONE);
    try {
      await page.evaluate(() => {
        window.__calls = [];
        const t = document.getElementById('callT'), s = document.getElementById('callS');
        new MutationObserver(() => { if (t.textContent) window.__calls.push({ t: t.textContent, s: s.textContent, streak: __solDunk.run.streak, lvl: __solDunk.run.level }); })
          .observe(t, { childList: true, characterData: true, subtree: true });
      });
      await page.evaluate(() => document.querySelector('#diff0').click());
      await page.click('#playBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
      let prev = 0;
      for (let i = 0; i < 4000; i++) {
        const s = await page.evaluate(() => ({ ph: __solDunk.phase(), lvl: __solDunk.run.level }));
        if (s.ph === 'over') break;
        if (s.ph === 'checkpoint' && s.lvl !== prev) { prev = s.lvl; await page.waitForTimeout(400); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
        await page.waitForTimeout(100);
      }
      await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 20000 });
      await page.evaluate(() => __solDunk.autoplay(null));
      all.push(...(await page.evaluate(() => window.__calls)));
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  const info = JSON.stringify(all.map((k) => `${k.lvl}:${k.streak}:${k.t}/${k.s}`));
  const ends = all.filter((k) => /^\d+-swish streak$/.test(k.t));
  assert.ok(ends.length >= 1, 'a pro put out a nova streak with a rim in 4 runs ' + info);
  for (const k of ends) {
    const n = parseInt(k.t, 10);
    assert.ok(n >= 5, 'only a nova streak (5+) is named as it ends: ' + k.t + ' ' + info);
    assert.equal(k.s, 'A rim ends it. Swish 3 in a row to light it again', info);
    assert.ok(k.streak < n, `shown once the streak is out (${k.streak} now) ` + info);
  }
  for (const k of all.filter((x) => x.t === 'Saved by the rim')) assert.equal(k.s, 'The green ring rattled in', info);
});
