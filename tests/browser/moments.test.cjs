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

test('practice: one ring before the record, "Tied your best" is called out once, and the banner line counts down to it; neither for a record under 5', T, async () => {
  for (const best of [8, 4]) {
    const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5, pracBest: [best, 0] }));
    try {
      await watch(page);
      const goals = [];
      await page.click('#practiceBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      for (let i = 0; i < 1200; i++) {
        const s = await page.evaluate(() => ({ ph: __solDunk.phase(), rings: __solDunk.run.hoops }));
        if (s.rings >= 13 || s.ph === 'over') break; // into level 3
        if (s.ph === 'checkpoint') { goals.push(await page.evaluate(() => ({ rings: __solDunk.run.hoops, g: __solDunk.goalLine() }))); await page.waitForTimeout(600); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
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
      // 7ac9ca9: from level 1, the line under each level's banner counts down to the record as the run began (plain
      // under 5 rings). A streak carried in or new ground takes the banner's line instead, so every other banner shows it
      const want = (r) => { const left = best + 1 - r; return best < 5 ? 'Practice · nothing is at stake' : left > 0 ? `Your best is ${best} rings · ${left} more to beat it` : 'Past your best · every ring is a new record'; };
      const ginfo = JSON.stringify({ best, goals });
      assert.ok(goals.length >= 2, 'two checkpoints ' + ginfo);
      for (const k of goals) assert.equal(k.g, want(k.rings), `at ${k.rings} rings ` + ginfo);
      const ban = await page.evaluate(() => window.__seen.filter((k) => k.kind === 'banner' && k.lvl >= 2));
      for (const k of ban) if (!/swish streak still going|^New ground/.test(k.s)) assert.equal(k.s, want(k.rings), 'a banner with no streak or new ground counts down ' + JSON.stringify(ban));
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
// ring that rattles in says "Saved by the rim". e30ed01: said twice a run at most, the second time without the way back. A pro on Easy streaks and rims often; up to 4 runs to see a nova end.
// Fun round 58: a green ring that rattles in and puts out a nova streak says both in one "Saved by the rim" callout
// ("... · it ends your 9-swish streak"), which counts as one of the two ends a run names.
const isEnd = (k) => /^\d+-swish streak$/.test(k.t) || (k.t === 'Saved by the rim' && / ends your \d+-swish streak$/.test(k.s));
test('a nova streak a rim puts out is named as it ends; a rattled-in green ring is Saved by the rim', { skip, timeout: 540000 }, async () => {
  const all = [];
  for (let n = 0; n < 4 && !all.some(isEnd); n++) {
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
      all.push(...(await page.evaluate(() => window.__calls)).map((k) => ({ ...k, run: n })));
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  const info = JSON.stringify(all.map((k) => `${k.lvl}:${k.streak}:${k.t}/${k.s}`));
  const ends = all.filter(isEnd);
  assert.ok(ends.length >= 1, 'a pro put out a nova streak with a rim in 4 runs ' + info);
  for (const k of ends) {
    const saved = k.t === 'Saved by the rim', n = parseInt(saved ? k.s.match(/(\d+)-swish/)[1] : k.t, 10), i = ends.filter((x) => x.run === k.run).indexOf(k);
    assert.ok(n >= 5, 'only a nova streak (5+) is named as it ends: ' + k.t + ' ' + info);
    assert.ok(i < 2, 'said twice a run at most ' + info);
    assert.equal(k.s, saved ? 'The green ring rattled in · it ends your ' + n + '-swish streak' : i === 0 ? 'A rim ends it. Swish 3 in a row to light it again' : 'A rim ends it', info);
    assert.ok(k.streak < n, `shown once the streak is out (${k.streak} now) ` + info);
  }
  for (const k of all.filter((x) => x.t === 'Saved by the rim')) assert.match(k.s, /^The green ring rattled in( · it ends your \d+-swish streak)?$/, info);
});

// 682460e: a replay (Watch it again, or today's Daily Dunk try flown again) shows its own miss's tip and counts toward
// neither the habit line nor the ring-kind line: the same miss watched three times is not three misses.
test('a miss watched again is not a new miss: no habit or ring-kind line builds up from replays', { skip, timeout: 60000 }, async () => {
  const AMP = { amp: 1 };
  const { ctx, page, errors } = await open(PHONE);
  try {
    const tips = (seq, watching) => page.evaluate(([q, w]) => {
      if (w) __solDunk.run.watch = { taps: [], i: 0, end: Infinity }; // as Watch it again sets it
      try { return q.map(([k, h]) => __solDunk.bustTip(k, h)); } finally { if (w) __solDunk.run.watch = null; }
    }, [seq, watching]);
    // four long misses through moving rings, watched: each says its own tip and nothing more
    let got = await tips([['over', AMP], ['over', AMP], ['over', AMP], ['over', AMP], ['over', AMP]], true);
    assert.ok(got.every((t) => t === 'It flew over the ring. Start dropping a little sooner.'), 'a replay says its own tip only ' + JSON.stringify(got));
    // the first two real ones after them are no habit yet, and moving rings aren't named: the replays counted for nothing
    got = await tips([['over', AMP], ['over', AMP]]);
    assert.ok(got.every((t) => !/^Your last|ended \d of your last/.test(t)), 'replays counted no misses ' + JSON.stringify(got));
    // the third real one in a row is the habit
    got = await tips([['over', AMP]]);
    assert.match(got[0], /^Your last 3 misses all went long\./, 'three real misses make the habit ' + JSON.stringify(got));
    // and a fourth moving-ring miss that breaks the habit names the ring kind: only real misses were counted (4 of 4)
    got = await tips([['under', AMP]]);
    assert.match(got[0], /^Moving rings ended 4 of your last 4 runs\./, 'four real moving-ring misses ' + JSON.stringify(got));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('practice: Watch it again three times shows the same tip each time, as the miss itself did', { skip, timeout: 300000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 1, pracClears: 5 }));
  const over = () => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 90000 });
  try {
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('novice'); __solDunk.tap(); });
    for (let i = 0; i < 2400; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(700); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
      else if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    await over();
    const tip0 = await page.$eval('#resTip', (e) => e.textContent);
    assert.ok(await page.evaluate(() => __solDunk.run.lost), 'a novice on Hard misses');
    for (let n = 1; n <= 3; n++) {
      await page.waitForTimeout(150);
      await page.click('#watchBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 });
      await over();
      const tip = await page.$eval('#resTip', (e) => e.textContent);
      assert.equal(tip, tip0, `replay ${n} shows the miss's own tip`);
      assert.doesNotMatch(tip, /^Your last \d|ended \d of your last/, `replay ${n} builds no habit`);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 26: the tip-off (5f0b359). The first tap of a run tips off, once; a replay (Watch it again) never does, though
// it flies the same first tap; the next run tips off again on its own first tap.
test('tip-off: once on a run\'s first tap, never on a replay, again on the next run', { skip, timeout: 240000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 1, pracClears: 5 }));
  const over = () => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 90000 });
  const tips = () => page.evaluate(() => __solDunk.tipOffs());
  try {
    assert.equal(await tips(), 0, 'none in the lobby');
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await tips(), 0, 'not before the first tap');
    await page.evaluate(() => { __solDunk.autoplay('novice'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 });
    assert.equal(await tips(), 1, 'the first tap tips off');
    assert.equal(await page.evaluate(() => __solDunk.run.tipped), true);
    for (let i = 0; i < 2400; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(700); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
      else if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    await over();
    assert.equal(await tips(), 1, 'once a run, whatever comes after the first tap');
    await page.waitForTimeout(150);
    await page.click('#watchBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'play' && __solDunk.run.watch, null, { timeout: 10000 });
    await over();
    assert.equal(await tips(), 1, 'a replay never tips off');
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => __solDunk.run.tipped), false, 'the next run starts fresh');
    await page.evaluate(() => __solDunk.tap());
    await page.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 });
    assert.equal(await tips(), 2, 'and tips off on its own first tap');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
