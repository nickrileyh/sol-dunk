// Free practice features from the fun branch, played in the browser with the game's autopilot: the retry ghost, the
// guided retry, practice from your furthest level and the practice record. Practice only: nothing here bets.
const test = require('node:test');
const assert = require('node:assert/strict');
const { PAGE, skip, PHONE } = require('./lib.cjs');

let chromium, browser;
try { ({ chromium } = require('playwright')); } catch { /* not installed: lib's skip says so */ }
test.before(async () => { if (!skip) browser = await chromium.launch({ headless: !process.env.HEADED }); });
test.after(async () => { if (browser) await browser.close(); });

// a page whose saved prefs are seeded before the game boots (prefs is merged over the game's defaults)
async function open(prefs) {
  const ctx = await browser.newContext(PHONE);
  if (prefs) await ctx.addInitScript((p) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify(p)); } catch { /* storage off */ } }, prefs);
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(PAGE);
  await page.waitForFunction(() => window.__solDunk && window.__solDunk.phase() === 'lobby', null, { timeout: 15000 });
  return { ctx, page, errors };
}
// fly the practice run in progress with a bot, keeping going at every checkpoint, until it ends
async function fly(page, skill) {
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate((s) => { __solDunk.autoplay(s); __solDunk.tap(); }, skill);
  // until the flight ends, by the clock: a busy CI machine draws fewer frames, so a try's game time can take several
  // times as long in real time (main 44656af ran out of time here)
  for (const end = Date.now() + 420000; Date.now() < end;) {
    const ph = await page.evaluate(() => __solDunk.phase());
    if (ph === 'checkpoint') { await page.waitForTimeout(700); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
    else if (ph === 'over') break;
    await page.waitForTimeout(100);
  }
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 15000 });
  await page.evaluate(() => __solDunk.autoplay(null));
  // the result card arms its buttons a moment after it shows; a press before that is ignored, so wait for it
  await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 15000 });
  await page.waitForTimeout(100);
}
const OPTS = { skip, timeout: 240000 };

test('fun: a practice miss can be retried against a ghost of the last try, on the same course', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 1, pracClears: 5 });
  await page.click('#practiceBtn');
  await fly(page, 'novice');
  const missed = await page.evaluate(() => ({ level: __solDunk.run.level, lost: __solDunk.run.lost }));
  assert.ok(missed.lost, 'a novice on Hard misses');
  await page.click('#againBtn'); // "Retry level N"
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  const r = await page.evaluate(() => ({ level: __solDunk.run.level, ghost: __solDunk.ghost() }));
  assert.equal(r.level, missed.level, 'the retry flies the level that was missed');
  assert.equal(r.ghost && r.ghost.label, 'Last try');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('fun: after a practice miss, "Retry with a guide ball" flies the level with the guide', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 1, pracClears: 5 });
  await page.click('#practiceBtn');
  await fly(page, 'novice');
  const level = await page.evaluate(() => __solDunk.run.level);
  assert.equal(await page.isVisible('#guideBtn'), true, 'the link shows once the new-player guide is done');
  await page.click('#guideBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  const r = await page.evaluate(() => ({ level: __solDunk.run.level, ghost: __solDunk.ghost(), sub: document.getElementById('promptSub').textContent }));
  assert.equal(r.level, level);
  assert.equal(r.ghost && r.ghost.label, 'Guide');
  assert.match(r.sub, /pale ball/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('fun: after a practice miss, "Watch it again" replays the missed try by itself', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 1, pracClears: 5 });
  await page.click('#practiceBtn');
  await fly(page, 'novice');
  const before = await page.evaluate(() => ({ level: __solDunk.run.level, taps: __solDunk.run.lastTry.taps.slice() }));
  assert.equal(await page.isVisible('#watchBtn'), true);
  await page.click('#watchBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 }); // it starts by itself
  await page.waitForFunction(() => __solDunk.phase() === 'over' && !document.getElementById('result').classList.contains('hide'), null, { timeout: 60000 });
  const after = await page.evaluate(() => ({ level: __solDunk.run.level, taps: __solDunk.run.lastTry.taps.slice() }));
  assert.equal(after.level, before.level);
  assert.deepEqual(after.taps, before.taps, 'the replay flies the missed try\'s own taps');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('fun: the lobby offers free practice from the furthest level reached', OPTS, async () => {
  const fresh = await open({ di: 0, pracClears: 5 });
  assert.equal(await fresh.page.isVisible('#practiceAtBtn'), false, 'a new player has no furthest level to offer');
  await fresh.ctx.close();
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5, pracReach: [4, 1] });
  assert.equal(await page.textContent('#practiceAtBtn'), 'Practice level 4, your furthest');
  await page.click('#practiceAtBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  const r = await page.evaluate(() => ({ mode: __solDunk.mode(), level: __solDunk.run.level, sub: document.getElementById('promptSub').textContent }));
  assert.equal(r.mode, 'practice');
  assert.equal(r.level, 4);
  assert.equal(r.sub, 'Free practice from level 4: nothing is at stake');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('fun: passing the practice record calls it out and leads the result card', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5, pracBest: [3, 0] });
  await page.click('#practiceBtn');
  await fly(page, 'pro');
  const r = await page.evaluate(() => ({ newBest: __solDunk.run.newPracBest, rings: __solDunk.run.hoops, chip: (document.querySelector('#resHl > *') || {}).textContent || '' }));
  assert.ok(r.rings > 3, 'a pro passes 3 rings');
  assert.equal(r.newBest, true);
  assert.match(r.chip, /^New practice best: \d+ rings/);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('soldunk.prefs')).pracBest[0]);
  assert.equal(stored, r.rings);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// Round 25 (ideas): a practice record keeps its course, and the result card offers that course again with the record
// flying beside as a ghost. Practice only: nothing is bet, and the wallet never moves.
test('practice: the record keeps its course, and racing it flies the same rings beside "Your record"', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5 });
  try {
    const bal0 = await page.evaluate(() => __solDunk.bal());
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const seed = await page.evaluate(() => __solDunk.run.levelSeed);
    await fly(page, 'casual');
    const a = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, rec: (JSON.parse(localStorage.getItem('soldunk.prefs')).pracRec || [])[0] }));
    const b = await page.evaluate(() => { const e = document.getElementById('recBtn'); return { hidden: e.hidden, text: e.textContent }; });
    if (a.hoops < 1) return; // went out before the first ring: no record to keep
    assert.equal(a.rec.rings, a.hoops, 'the record keeps its rings');
    assert.ok(a.rec.lv.length >= 1 && a.rec.s && a.rec.c, 'and its course and taps');
    assert.equal(b.hidden, false);
    assert.equal(b.text, 'Fly this course again, your record beside you');
    await page.click('#recBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const c = await page.evaluate(() => ({ seed: __solDunk.run.levelSeed, ghost: __solDunk.ghost(), prompt: document.getElementById('prompt').textContent }));
    assert.equal(c.seed, seed, 'the same course');
    assert.equal(c.ghost && c.ghost.label, 'Your record');
    assert.match(c.prompt, new RegExp('Your record flies beside you: ' + a.hoops + ' rings'));
    await fly(page, 'novice');
    const d = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, rec: JSON.parse(localStorage.getItem('soldunk.prefs')).pracRec[0], text: document.getElementById('recBtn').textContent }));
    assert.equal(d.rec.rings, Math.max(a.hoops, d.hoops), 'the record only goes up');
    assert.equal(d.text, d.hoops > a.hoops ? 'Fly this course again, your record beside you' : 'Race your record course, ' + a.hoops + ' rings');
    assert.equal(await page.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// two flights in a row, so it gets twice the room of one
test('practice: "Retry, swish only" retries the level where a rim ends the try, and toggles back', { skip, timeout: 480000 }, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5 });
  try {
    const bal0 = await page.evaluate(() => __solDunk.bal());
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await fly(page, 'novice');
    const a = await page.evaluate(() => { const e = document.getElementById('swPracBtn'); return { hidden: e.hidden, text: e.textContent, level: __solDunk.run.level }; });
    assert.equal(a.hidden, false);
    assert.equal(a.text, 'Retry, swish only');
    await page.waitForFunction(() => !document.getElementById('result').classList.contains('arming'), null, { timeout: 5000 });
    await page.click('#swPracBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const b = await page.evaluate(() => ({ sw: __solDunk.run.swPrac, level: __solDunk.run.level, prompt: document.getElementById('prompt').textContent }));
    assert.equal(b.sw, true);
    assert.equal(b.level, a.level, 'the same level');
    assert.match(b.prompt, /Swish only: a rim ends this try\./);
    await fly(page, 'casual');
    const c = await page.evaluate(() => ({ outs: __solDunk.run.st.outcomes.slice(), text: document.getElementById('swPracBtn').textContent, tip: document.getElementById('resTip').textContent }));
    const last = c.outs[c.outs.length - 1];
    if (last === 'R') assert.match(c.tip, /Swish only/, 'a rim hit ended it');
    assert.ok(c.outs.slice(0, -1).every((o) => o === 'S'), 'every ring before the end was a swish');
    assert.equal(c.text, 'Retry with rims allowed');
    // its own record: the most swishes in a row in one swish-only go, kept per difficulty and named on the card
    const r = await page.evaluate(() => ({ run: __solDunk.run.swRun, best: (JSON.parse(localStorage.getItem('soldunk.prefs') || '{}').pracSw || [])[0] || 0, hl: document.getElementById('resHl').textContent }));
    assert.ok(r.best >= r.run, 'the swish only best is kept');
    if (r.run > 0) assert.match(r.hl, /Swish only: \d+ in a row|New swish only best/);
    await page.waitForFunction(() => !document.getElementById('result').classList.contains('arming'), null, { timeout: 5000 });
    await page.click('#swPracBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => __solDunk.run.swPrac), false, 'toggled back');
    assert.equal(await page.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 31: Stats shows practice's own records per difficulty, the rings in a run and the swish only best, once either is set
test('stats: practice records show the most rings in a run and the swish only best', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5, pracBest: [15, 0], pracSw: [9, 4] });
  try {
    await page.evaluate(() => document.getElementById('tabProfile').click());
    await page.waitForSelector('[data-page="stats"]', { timeout: 5000 });
    await page.click('[data-page="stats"]');
    await page.waitForSelector('.tiles', { timeout: 5000 });
    const r = await page.evaluate(() => {
      const h = [...document.querySelectorAll('.sec-h')].find((e) => e.textContent.trim() === 'Practice');
      return h ? [...h.nextElementSibling.querySelectorAll('.rec-t')].map((t) => t.querySelector('b').textContent + ' ' + t.querySelector('span').textContent) : null;
    });
    assert.deepEqual(r, ['15 Easy, rings in a run', '– Hard, rings in a run', '9 Easy, swish only in a row', '4 Hard, swish only in a row']);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('practice: a record course shares as a #rec= link that a friend races beside the record, free', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5 });
  let link;
  try {
    await page.click('#practiceBtn');
    await fly(page, 'good');
    const a = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, share: __solDunk.run.share, cls: document.getElementById('result').classList.contains('recshare'), btn: document.getElementById('shareBtn').textContent.trim() }));
    if (a.hoops < 1) return; // went out before the first ring: no record to share
    assert.equal(a.cls, true); assert.equal(a.btn, 'Share course');
    assert.match(a.share, new RegExp('Practice record: ' + a.hoops + ' rings on Easy\\. Race my course, free: '));
    link = /https?:\/\/\S+#rec=[A-Za-z0-9_-]+/.exec(a.share)[0];
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
  // a friend opens it: the rings are counted again from the taps, and their flight flies beside as the ghost
  const ctx2 = await browser.newContext(PHONE), page2 = await ctx2.newPage(), errors2 = [];
  page2.on('pageerror', (e) => errors2.push('pageerror: ' + e.message));
  try {
    await page2.goto(PAGE + '#rec=' + link.split('#rec=')[1]);
    await page2.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page2.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page2.waitForSelector('#friendRecBtn:not([hidden])', { timeout: 5000 });
    assert.match(await page2.textContent('#friendRecBtn'), /^Race A friend’s practice course, \d+ rings$/);
    const bal0 = await page2.evaluate(() => __solDunk.bal());
    await page2.click('#friendRecBtn');
    await page2.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const c = await page2.evaluate(() => ({ ghost: __solDunk.ghost() && __solDunk.ghost().label, prompt: document.getElementById('prompt').textContent, mode: __solDunk.mode() }));
    assert.deepEqual({ ghost: c.ghost, mode: c.mode }, { ghost: 'A friend', mode: 'practice' });
    assert.match(c.prompt, /A friend’s practice course, free\. Their record flies beside you: \d+ rings\. Beat it\./);
    await fly(page2, 'novice');
    assert.match(await page2.textContent('#resHl'), /A friend’s record: \d+ rings, you: \d+|Beat A friend’s \d+ rings/);
    assert.equal(await page2.textContent('#recBtn'), 'Race A friend’s course again');
    assert.equal(await page2.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors2, []);
  } finally { await ctx2.close(); }
});

// Round 39: a new drill best keeps its course (prefs.drillRec) and shares as a #rec= link; a friend who opens it races
// that drill, its rings and kind replayed from the taps, with the sender's flight beside them as the ghost
test('practice: a new drill best shares as a #rec= link that a friend races as that drill, free', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open({ di: 1, pracClears: 5, met: { mov: 1 } });
  let link;
  try {
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.drill-r', { timeout: 5000 });
    await page.click('.drill-r[data-k="tilt"]');
    await fly(page, 'good');
    const a = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, share: __solDunk.run.share, cls: document.getElementById('result').classList.contains('recshare'), btn: document.getElementById('shareBtn').textContent.trim(), rec: JSON.stringify(__solDunk.prefs.pracRec || null) }));
    if (a.hoops < 1) return; // went out before the first ring: no best to share
    assert.equal(a.cls, true); assert.equal(a.btn, 'Share drill');
    assert.match(a.share, new RegExp('Tilted rims drill: ' + a.hoops + ' rings\\. Race my drill, free: '));
    assert.equal(a.rec, 'null', 'the practice record course is untouched');
    link = /https?:\/\/\S+#rec=[A-Za-z0-9_-]+/.exec(a.share)[0];
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
  // a friend on Easy opens it: the drill's rings don't depend on the difficulty, so it's offered there too
  const ctx2 = await browser.newContext(PHONE), page2 = await ctx2.newPage(), errors2 = [];
  page2.on('pageerror', (e) => errors2.push('pageerror: ' + e.message));
  try {
    await page2.goto(PAGE + '#rec=' + link.split('#rec=')[1]);
    await page2.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page2.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page2.waitForSelector('#friendRecBtn:not([hidden])', { timeout: 5000 });
    assert.match(await page2.textContent('#friendRecBtn'), /^Race A friend’s tilted rims drill, \d+ rings$/);
    const bal0 = await page2.evaluate(() => __solDunk.bal());
    await page2.click('#friendRecBtn');
    await page2.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const c = await page2.evaluate(() => ({ ghost: __solDunk.ghost() && __solDunk.ghost().label, drill: __solDunk.run.drill, tilted: __solDunk.run.st.hoops.every((h) => h.tilt !== 0), prompt: document.getElementById('prompt').textContent, mode: __solDunk.mode() }));
    assert.deepEqual({ ghost: c.ghost, drill: c.drill, tilted: c.tilted, mode: c.mode }, { ghost: 'A friend', drill: 'tilt', tilted: true, mode: 'practice' });
    assert.match(c.prompt, /A friend’s tilted rims drill, free\. Every rim is tilted\..* Their best flies beside you: \d+ rings\./);
    await fly(page2, 'novice');
    assert.match(await page2.textContent('#resHl'), /A friend’s drill best: \d+ rings, you: \d+|Beat A friend’s \d+ rings/);
    assert.equal(await page2.textContent('#recBtn'), 'Race A friend’s drill again');
    assert.equal(await page2.evaluate(() => JSON.stringify(__solDunk.prefs.pracBest || null)), 'null', 'a drill sets no practice record');
    // Round 40: beating the friend's drill turns Share into "Send it back", a link to the same drill with this flight
    await page2.click('#recBtn');
    await fly(page2, 'pro');
    const b = await page2.evaluate(() => ({ rings: __solDunk.run.hoops, theirs: __solDunk.run.recOf.rings, btn: document.getElementById('shareBtn').textContent.trim(), share: __solDunk.run.share }));
    if (b.rings > b.theirs) {
      assert.equal(b.btn, 'Send it back');
      assert.match(b.share, new RegExp('Tilted rims drill: ' + b.rings + ' rings, past A friend’s ' + b.theirs + '\\. Race it back, free: \\S+#rec='));
    } else assert.notEqual(b.btn, 'Send it back');
    assert.equal(await page2.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors2, []);
  } finally { await ctx2.close(); }
});

// Round 40: a locked locker item shows how close the player is, from their level, career, best streak or Daily Dunk streak
test('locker: a locked item shows how close you are to it', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try {
    localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 }));
    localStorage.setItem('soldunk.profile', JSON.stringify({ xp: 900, tot: { rbest: 3, swish: 40, streak: 3, perfect: 0 }, career: { ch: 1, p: [0, 0, 0, 0], done: [true, false, true, false] } }));
    localStorage.setItem('soldunk.dunk', JSON.stringify({ top: 2, streak: 0 }));
  } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Locker")');
    await page.waitForSelector('#lkGrid .item.locked', { timeout: 5000 });
    const read = async (id) => { await page.click(`#lkGrid .item[data-id="${id}"]`); return page.evaluate(() => { const p = document.querySelector('#lkInfo .li-p'); return p ? { t: p.textContent, on: p.querySelectorAll('i.on').length } : null; }); };
    assert.deepEqual(await read('galaxy'), { t: 'Best streak: 3 of 5 swishes', on: 3 });
    assert.deepEqual(await read('streak'), { t: 'Best streak: 2 of 3 days', on: 3 });
    assert.match((await read('chrome')).t, /^On chapter 2 of 3$/);
    assert.match((await read('camo')).t, /^Level \d+ of 10$/);
    assert.equal(await read('gold'), null, 'a one-moment trophy has no count');
    await page.click('#lkGrid .item[data-id="classic"]');
    assert.equal(await page.locator('#lkInfo .li-p').count(), 0, 'an owned item shows none');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 40: tries on the record's own course note the level they end at; once 3 have, the card offers the level that
// ends most of them as free practice, with the record's own flight on that level beside you
test('practice: the record course offers its hardest level as free practice, the record beside you', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 9 });
  try {
    await page.click('#practiceBtn');
    await fly(page, 'good');
    const lv = await page.evaluate(() => { const r = __solDunk.prefs.pracRec && __solDunk.prefs.pracRec[0]; return r ? r.lv.length : 0; });
    if (lv < 2) return; // the record didn't reach level 2: nothing to offer there
    await page.evaluate(() => { __solDunk.prefs.pracRec[0].ends = [0, 3, 1, 0, 0, 0, 0, 0]; });
    await page.click('#recBtn');
    await fly(page, 'novice');
    const a = await page.evaluate(() => ({ L: __solDunk.run.level, ends: __solDunk.prefs.pracRec[0].ends.slice(), btn: document.getElementById('pracBtn').hidden ? null : document.getElementById('pracBtn').textContent }));
    const want = [0, 3, 1, 0, 0, 0, 0, 0]; want[a.L - 1]++; // the novice bot never flies the whole course
    assert.deepEqual(a.ends, want, 'the try that ended counted at its level');
    if (a.L !== 2) {
      assert.equal(a.btn, 'Practice level 2, where ' + want[1] + ' of your ' + want.reduce((x, y) => x + y, 0) + ' tries on this course ended');
      const bal0 = await page.evaluate(() => __solDunk.bal());
      await page.click('#pracBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      const b = await page.evaluate(() => ({ level: __solDunk.run.level, mode: __solDunk.mode(), ghost: __solDunk.ghost() && __solDunk.ghost().label, prompt: document.getElementById('prompt').textContent }));
      assert.deepEqual({ level: b.level, mode: b.mode, ghost: b.ghost }, { level: 2, mode: 'practice', ghost: 'Your record' });
      assert.match(b.prompt, /Level 2 of your record course, where most of your tries on it end\. Your record flies beside you\./);
      assert.equal(await page.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 41: a kept course (the practice record's, a drill best's) can be sent from Stats any time
test('stats: send your record course or a drill best to a friend from Stats', OPTS, async () => {
  const ctx = await browser.newContext(PHONE), A = 'a'.repeat(64), B = 'b'.repeat(16);
  await ctx.addInitScript(([a, b]) => { try {
    localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, met: { mov: 1 }, pracBest: [10, 0], pracRec: [{ v: 17, s: a, c: b, lv: [[10, 40]], rings: 10 }, null], drill: { amp: 7 }, drillRec: { amp: { v: 17, s: a, c: b, lv: [[5]], rings: 7 } } }));
    Object.defineProperty(navigator, 'share', { value: async (o) => { window.__shared = o.text; }, configurable: true });
  } catch { /* storage off */ } }, [A, B]);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.rec-send', { timeout: 5000 });
    assert.deepEqual(await page.$$eval('.rec-send', (bs) => bs.map((b) => b.textContent)), ['Send your Easy record course', 'Send your moving rings drill']);
    await page.click('.rec-send[data-t="prac"]');
    await page.waitForFunction(() => window.__shared, null, { timeout: 3000 });
    assert.match(await page.evaluate(() => window.__shared), /^SOL DUNK · Practice record: 10 rings on Easy\. Race my course, free: \S+#rec=/);
    await page.click('.rec-send[data-t="drill"]');
    await page.waitForFunction(() => /drill/.test(window.__shared), null, { timeout: 3000 });
    assert.match(await page.evaluate(() => window.__shared), /^SOL DUNK · Moving rings drill: 7 rings\. Race my drill, free: \S+#rec=/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 41: a drill best that reached level 3 or further puts that level a tap away on Stats; it keeps no best
test('stats: a drill best that got far starts that drill from its furthest level, keeping no best', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, met: { mov: 1 }, drill: { amp: 20, tilt: 8 } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.drill-from', { timeout: 5000 });
    assert.deepEqual(await page.$$eval('.drill-from', (bs) => bs.map((b) => b.textContent)), ['Drill moving rings from level 4'], 'tilted rims got only to level 2');
    await page.click('.drill-from');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.deepEqual(await page.evaluate(() => ({ mode: __solDunk.mode(), level: __solDunk.run.level, drill: __solDunk.run.drill, at: __solDunk.run.drillAt })), { mode: 'practice', level: 4, drill: 'amp', at: 4 });
    assert.match(await page.textContent('#prompt'), /Moving rings drill from level 4, free\./);
    await page.evaluate(() => __solDunk.autoplay('novice'));
    await page.evaluate(() => __solDunk.tap());
    await page.waitForFunction(() => /^(over|checkpoint)$/.test(__solDunk.phase()) && __solDunk.run.hoops > 0 || __solDunk.phase() === 'over', null, { timeout: 90000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    assert.deepEqual(await page.evaluate(() => __solDunk.prefs.drill), { amp: 20, tilt: 8 }, 'a drill from a later level keeps no best');
    assert.equal(await page.evaluate(() => !!(__solDunk.prefs.drillRec && __solDunk.prefs.drillRec.amp)), false);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 42: Stats compares the last 7 days with the 7 before (runs, rings, swishes; display only)
test('stats: the last 7 days against the 7 before, and a run adds to today', OPTS, async () => {
  const ctx = await browser.newContext(PHONE), day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const wk = { [day(0)]: [5, 40, 20], [day(1)]: [3, 30, 9], [day(9)]: [6, 50, 20], [day(20)]: [99, 99, 99] };
  await ctx.addInitScript((w) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 14, wk: w })); } catch { /* storage off */ } }, wk);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.wk', { timeout: 5000 });
    const rows = await page.$$eval('.wk-r', (rs) => rs.map((r) => r.textContent.replace(/\s+/g, ' ').trim()));
    assert.deepEqual(rows, ['Runs8up 2, was 6', 'Rings70up 20, was 50', 'Swishes29up 9, was 20', 'Swish rate41%up 1 point, was 40%'], 'the day 20 days back counts in neither week');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 42: heading back from practice after 3 tries from level 1 says how the visit went, once
test('practice: going back after 3 tries says how the visit went, once', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open({ tour: 1, pracClears: 9 });
  try {
    await page.click('#practiceBtn');
    await fly(page, 'novice');
    for (let i = 0; i < 2; i++) { await page.click('#newBtn'); await fly(page, 'novice'); }
    const best = await page.evaluate(() => __solDunk.prefs.pracBest[0]);
    assert.equal(await page.textContent('#lobbyBtn'), 'Back');
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => document.getElementById('toast').classList.contains('show'), null, { timeout: 3000 });
    assert.match(await page.textContent('#toast'), new RegExp('^Practice on Easy: 3 tries, best ' + best + ' rings?(, up from \\d+ on your first)?\\.$'));
    // the next visit to the lobby without new tries says nothing more
    await page.waitForFunction(() => !document.getElementById('toast').classList.contains('show'), null, { timeout: 5000 });
    await page.click('#practiceBtn'); await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 44: a play that first takes today past an earlier day's best (20 rings or more) says so on the result card
test('runs: passing your best day of rings leads to "Best day yet" on the result card', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => {
    const day = (t) => new Date(t).toISOString().slice(0, 10), wk = {};
    wk[day(Date.now() - 864e5)] = [5, 21, 9]; wk[day(Date.now())] = [3, 18, 5];
    try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 200, swishes: 70, wk })); } catch { /* storage off */ }
  });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const rings = await page.evaluate(() => __solDunk.run.hoops), t = 18 + rings;
    const hl = await page.evaluate(() => [...document.querySelectorAll('#resHl span')].map((e) => e.textContent));
    assert.equal(hl.includes('Best day yet: ' + t + ' rings today'), t > 21);
    await page.click('#lobbyBtn');
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.recs', { timeout: 5000 });
    const ts = await page.evaluate(() => __solDunk.stats.dayRun[3]); // Round 80: today's longest streak, once it's 3 or more
    const full = await page.textContent('.mile-l'), today = ' Today: 1 run, the best with ' + rings + (rings === 1 ? ' ring' : ' rings') + (ts >= 3 ? ', the longest streak ' + ts + ' in a row' : '') + '.', line = full.slice(0, full.length - today.length);
    assert.ok(full.endsWith(today), full); // Round 78: today's runs end the line
    assert.ok(line.endsWith(t > 21 ? 'Your best day was today, with ' + t + ' rings.' : ', with 21 rings.'), line);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 43: passing a round number of career rings (Stats' rings, not practice) leads the result card's highlights
test('runs: passing the 100th career ring leads the result card\'s highlights', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 99, swishes: 49, ringRun: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const rings = await page.evaluate(() => __solDunk.run.hoops);
    const first = await page.evaluate(() => { const e = document.querySelector('#resHl span'); return e ? e.textContent : ''; });
    if (rings > 0) assert.equal(first, 'Your 100th ring'); else assert.notEqual(first, 'Your 100th ring');
    // Round 44: the 50th career swish joins it
    const sws = await page.evaluate(() => __solDunk.run.swishes);
    const hl = await page.evaluate(() => [...document.querySelectorAll('#resHl span')].map((e) => e.textContent));
    assert.equal(hl.includes('Your 50th swish'), sws > 0);
    // and the shared run says it
    const sh = await page.evaluate(() => __solDunk.run.share);
    assert.equal(sh.includes('My 100th ring'), rings > 0);
    // Round 46: and a record the run set gets a line of its own (the save's best was 1 ring in a run)
    assert.equal(sh.split('\n').includes('New record: ' + rings + ' rings in a run'), rings > 1);
    await page.click('#lobbyBtn');
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.recs', { timeout: 5000 });
    const h = 99 + rings, m = h < 100 ? 100 : 250;
    const w = 49 + sws, ms = [50, 100, 250, 500].find((x) => x > w);
    // Round 45: a meter a milestone, rings then swishes
    const mm = await page.$$eval('.mile-m', (es) => es.map((e) => e.querySelector('span').textContent));
    assert.deepEqual(mm, [m + 'th ring', ms + 'th swish']);
    // and the most rings in one run is a record of its own
    const recs = await page.$$eval('.recs .rec', (es) => es.map((e) => e.textContent));
    assert.equal(recs.length, 6);
    assert.equal(recs[4], (rings > 1 ? String(rings) + 'Most rings in a runSet today' : '1Most rings in a run'));
    const ts = await page.evaluate(() => __solDunk.stats.dayRun[3]);
    assert.equal(await page.textContent('.mile-l'), (m - h) + ' more ' + (m - h === 1 ? 'ring' : 'rings') + ' to your ' + m + 'th, with ' + h + ' so far. And ' + (ms - w) + ' more ' + (ms - w === 1 ? 'swish' : 'swishes') + ' to your ' + ms + 'th swish.' + (rings > 0 ? ' Your best day was today, with ' + rings + (rings === 1 ? ' ring.' : ' rings.') : '') + ' Today: 1 run, the best with ' + rings + (rings === 1 ? ' ring' : ' rings') + (ts >= 3 ? ', the longest streak ' + ts + ' in a row' : '') + '.');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 47: the best regular run (the most rings) keeps its course and taps, and Stats flies that course again for free
test('stats: "Fly your best run again" flies the best run\'s own course, free, with that run beside you', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 120, ringRun: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const rings = await page.evaluate(() => __solDunk.run.hoops), level = await page.evaluate(() => __solDunk.run.level);
    const kept = await page.evaluate(() => { const b = __solDunk.prefs.runBest; return b ? { rings: b.rings, lv: b.lv.length, v: b.v === __solDunk.E.VERSION } : null; });
    if (rings <= 1) { assert.equal(kept, null, 'a run that sets no record keeps no course'); return; }
    assert.deepEqual(kept, { rings, lv: level, v: true });
    await page.click('#lobbyBtn');
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.best-run', { timeout: 5000 });
    assert.equal(await page.textContent('.best-run'), 'Fly your best run again, free (' + rings + ' rings on Easy)');
    await page.click('.best-run');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const p = await page.evaluate(() => { const r = __solDunk.run, E = __solDunk.E, b = __solDunk.prefs.runBest; const def = E.generateLevel(r.levelSeed, r.di, 1); return { mode: r.mode, of: r.bestOf && r.bestOf.rings, pracAt: r.pracAt, out: E.replay(def, b.lv[0]).outcomes.length, prompt: document.getElementById('prompt').textContent }; });
    assert.equal(p.mode, 'practice');
    assert.equal(p.of, rings);
    assert.equal(p.pracAt, 0, 'no practice record is set on it');
    assert.ok(p.out >= Math.min(rings, 6), 'the best run\'s own taps fly the same rings on this course: ' + p.out);
    assert.ok(p.prompt.includes('Your best run’s course, free. It flies beside you: ' + rings + ' rings.'), p.prompt);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 48: a regular run that ties or comes within two rings of the most rings in a run says so on its result card
test('result: a run a ring or two short of the rings record says how close it came', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.evaluate(() => { __solDunk.stats.ringRun = 7; __solDunk.profile.tot.streak = 99; });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForTimeout(3500);
    const rings = await page.evaluate(() => __solDunk.run.hoops);
    const hl = await page.evaluate(() => [...document.querySelectorAll('#resHl span')].map((e) => e.textContent));
    const want = rings === 7 ? 'Tied your record: 7 rings in a run' : rings === 6 ? 'One ring short of your record, 7 rings in a run' : rings === 5 ? 'Two rings short of your record, 7 rings in a run' : null;
    if (want) assert.ok(hl.includes(want), JSON.stringify(hl));
    else assert.ok(!hl.some((t) => /short of your record|Tied your record/.test(t)), JSON.stringify(hl));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 48: the Records heading counts the dated records set in the last 7 days
test('stats: the Records heading says how many records were set this week', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { const d = (ms) => new Date(Date.now() - ms).toISOString().slice(0, 10); localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 80, ringRun: 12, deepest: 3, best: 2, recAt: { r: d(0), d: d(3 * 864e5), m: d(9 * 864e5), s: 'bad' } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.rec-wk', { timeout: 5000 });
    assert.equal(await page.textContent('.rec-wk'), '2 set this week');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 49: a regular run calls out tying its rings record, then gives one notice on passing it
test('run: tying the most rings in a run is called out, and passing it gets a notice', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => {
      __solDunk.stats.ringRun = 5; __solDunk.profile.tot.streak = 99; window.__seen = new Set();
      new MutationObserver((ms) => { for (const m of ms) for (const n of [m.target, ...m.addedNodes]) { if (n.parentElement && n.parentElement.closest('script')) continue; const t = n.textContent || ''; if (t.includes('The next one beats it')) __seen.add('tie'); if (t.includes('Most rings in a run, past your 5')) __seen.add('beat'); } }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const rings = await page.evaluate(() => __solDunk.run.hoops), seen = await page.evaluate(() => [...__seen].sort());
    assert.deepEqual(seen, rings >= 6 ? ['beat', 'tie'] : rings === 5 ? ['tie'] : [], 'rings ' + rings);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 49: Stats' Records card shares the records that are set as text
test('stats: "Share your records" sends the records as text', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 80, ringRun: 12, deepest: 3, best: 2.5 })); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 9, swish: 1234 } })); } catch { /* storage off */ } window.__shared = null; Object.defineProperty(navigator, 'share', { value: async (o) => { window.__shared = o.text; }, configurable: true }); });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.click('.rec-share');
    await page.waitForFunction(() => window.__shared, null, { timeout: 5000 });
    const lines = (await page.evaluate(() => window.__shared)).split('\n');
    assert.deepEqual(lines.slice(0, 6), ['SOL DUNK · My records', 'Longest streak: 9 in a row', 'Best cash-out: 2.50×', 'Most rings in a run: 12', 'Deepest level: 3', 'Swishes in all: 1,234']);
    assert.ok(lines[6].startsWith('Beat them: http'), lines[6]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 76: where the phone takes files, "Share your records" sends a picture of them with the text
test('stats: "Share your records" sends a picture of the records where the phone takes files', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 80, ringRun: 12, deepest: 3, best: 2.5 })); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 9, swish: 1234 } })); } catch { /* storage off */ } window.__shared = null; Object.defineProperty(navigator, 'canShare', { value: (o) => !!(o && o.files), configurable: true }); Object.defineProperty(navigator, 'share', { value: async (o) => { window.__shared = o; }, configurable: true }); });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForTimeout(1800);
    await page.click('.rec-share');
    await page.waitForFunction(() => window.__shared, null, { timeout: 5000 });
    const p = await page.evaluate(async () => {
      const o = window.__shared, f = o.files && o.files[0]; if (!f) return { text: o.text };
      const b = await createImageBitmap(f), c = document.createElement('canvas'); c.width = b.width; c.height = b.height;
      const x = c.getContext('2d'); x.drawImage(b, 0, 0); const d = x.getImageData(110, 230, 1, 1).data;
      return { text: o.text, name: f.name, w: b.width, h: b.height, px: [d[0], d[1], d[2]] };
    });
    assert.ok(p.text.startsWith('SOL DUNK · My records'), p.text);
    assert.equal(p.name, 'sol-dunk-records.png'); assert.equal(p.w, 1200); assert.equal(p.h, 630);
    assert.ok(p.px[2] > p.px[1], 'a tile is a faint purple panel ' + p.px);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 77: a regular run that beats today's best run (after two runs today) says so among its highlights
test('result: a run that beats today\'s best run says so', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { const day = new Date().toISOString().slice(0, 10); localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 100, ringRun: 50, dayRun: [day, 3, 2] })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    const r = await page.evaluate(() => ({ hl: [...document.querySelectorAll('#resHl > *')].map((e) => e.textContent), rings: __solDunk.run.hoops, day: __solDunk.stats.dayRun }));
    assert.ok(r.rings >= 5, 'the run passed rings ' + r.rings);
    assert.equal(r.hl[0], 'Best of today’s 3 runs: ' + r.rings + ' rings, up from 3');
    assert.deepEqual(r.day.slice(1, 3), [r.rings, 3]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 79: a regular run that beats today's longest streak (after two runs today), short of the all-time one, says so
test('result: a run that beats today\'s longest streak says so', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { const day = new Date().toISOString().slice(0, 10); localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 100, ringRun: 50, dayRun: [day, 60, 2, 1] })); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 99, rbest: 99 } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    const r = await page.evaluate(() => ({ hl: [...document.querySelectorAll('#resHl > *')].map((e) => e.textContent), best: __solDunk.run.best, day: __solDunk.stats.dayRun }));
    assert.ok(r.best >= 3, 'the run swished ' + r.best + ' in a row');
    assert.equal(r.hl[0], 'Longest streak of today’s 3 runs: ' + r.best + ' in a row, up from 1');
    assert.deepEqual(r.day.slice(2), [3, r.best]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 81: the last regular run on this difficulty went out on level 2, and this one gets through it: it says so
test('result: a run past the level where the last run went out says so', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, di: 0 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 100, ringRun: 60, history: [{ t: Date.now() - 60000, di: 0, bet: 0.01, payout: 0, level: 2, mult: 0, result: 'bust' }] })); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 99, rbest: 99 } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    let cps = 0;
    for (let i = 0; i < 2400; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { cps++; await page.waitForTimeout(500); await page.click(cps >= 2 ? '#cashBtn' : '#goBtn'); await page.waitForTimeout(300); }
      if (ph === 'ready' && cps === 1) await page.evaluate(() => __solDunk.tap()); // level 2 waits for a tap
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    const r = await page.evaluate(() => ({ hl: [...document.querySelectorAll('#resHl > *')].map((e) => e.textContent), level: __solDunk.run.level }));
    assert.ok(r.level >= 2, 'the run reached level ' + r.level);
    assert.ok(r.hl.includes('Past level 2, where your last run went out'), JSON.stringify(r.hl));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 50: "Watch your best run" flies the best run by itself from its own taps and ends where it did
test('stats: "Watch your best run" replays the best run by itself, ring for ring', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 120, ringRun: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const rings = await page.evaluate(() => __solDunk.run.hoops), level = await page.evaluate(() => __solDunk.run.level);
    if (rings <= 1) return; // no record set, nothing kept
    await page.click('#lobbyBtn');
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.click('.best-watch');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' || __solDunk.phase() === 'play', null, { timeout: 10000 });
    const p = await page.evaluate(() => ({ mode: __solDunk.run.mode, watch: !!__solDunk.run.watch, prompt: document.getElementById('prompt').textContent }));
    assert.equal(p.mode, 'practice');
    assert.ok(p.watch);
    assert.ok(p.prompt.includes('Your best run, flown again by itself: ' + rings + ' rings.'), p.prompt);
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 180000, polling: 250 });
    assert.deepEqual(await page.evaluate(() => [__solDunk.run.hoops, __solDunk.run.level]), [rings, level]);
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    assert.equal(await page.textContent('#resTitle'), 'Your best run, flown again'); // round 51: named as the best run, not a practice result
    assert.equal(await page.textContent('#resSub'), rings + ' rings on Easy, level ' + level + ', exactly as it flew');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 51: the player card names the longest swish streak and the most rings in one run, once set
test('profile: the player card shows the best streak and the most rings in a run', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 120, ringRun: 23 })); localStorage.setItem('soldunk.profile', JSON.stringify({ tot: { streak: 9 } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.waitForSelector('.pcard .pbest', { timeout: 5000 });
    assert.equal((await page.textContent('.pcard .pbest')).replace(/\u00a0/g, ' ').trim(), 'Best streak 9 · Most rings 23');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('stats: "Where runs end" bars each level\'s misses and practises the worst level free', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  const lv = [[[10, 9], [9, 7], [7, 2], [2, 1], [1, 0], [0, 0], [0, 0], [0, 0]], [[1, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]];
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.profile', JSON.stringify({ lv: v })); localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); } catch { /* storage off */ } }, lv);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.ends', { timeout: 5000 });
    assert.equal(await page.locator('.ends').count(), 1, 'Hard has too few misses to show');
    assert.match(await page.textContent('.ends .form-h'), /Easy\s*Most at level 3/);
    assert.match(await page.textContent('.ends-l'), /5 of 7 tries at level 3 ended there\./);
    const bal0 = await page.evaluate(() => __solDunk.bal());
    await page.click('.ends-go');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.deepEqual(await page.evaluate(() => ({ mode: __solDunk.mode(), level: __solDunk.run.level, di: __solDunk.run.di })), { mode: 'practice', level: 3, di: 0 });
    assert.equal(await page.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 38: Stats has a row per ring drill once moving rings have been met, each with its best, and a tap starts it
test('stats: the ring drills card lists each drill with its best and starts one free', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, met: { mov: 1 }, drill: { amp: 11 } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.evaluate(() => { const s = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Skip'); if (s) s.click(); });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.drill-r', { timeout: 5000 });
    assert.equal(await page.locator('.drill-r').count(), 3);
    assert.match(await page.textContent('.drill-r[data-k="amp"]'), /Moving rings\s*Your best: 11 rings, to level 2\. 1 more reaches level 3/);
    assert.equal(await page.locator('.drill-r[data-k="amp"] .deep i.on').count(), 2, 'a segment lit for each level reached');
    assert.match(await page.textContent('.drill-r[data-k="v"]'), /Doors\s*Not flown yet/);
    const bal0 = await page.evaluate(() => __solDunk.bal());
    await page.click('.drill-r[data-k="v"]');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.deepEqual(await page.evaluate(() => ({ mode: __solDunk.mode(), drill: __solDunk.run.drill, doors: __solDunk.run.st.hoops.every((h) => h.v) })), { mode: 'practice', drill: 'v', doors: true });
    assert.equal(await page.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 37: when 3 of the last 5 misses at a ring were at one kind (here moving rings), the result card offers a free
// drill where every ring is that kind; it keeps its own best and leaves the practice record and reach alone
test('practice: a ring drill flies only moving rings and keeps its own best, apart from the practice record', OPTS, async () => {
  const { ctx, page, errors } = await open({ di: 0, pracClears: 5 });
  try {
    const bal0 = await page.evaluate(() => __solDunk.bal());
    await page.click('#practiceBtn');
    await fly(page, 'novice');
    const before = await page.evaluate(() => ({ best: JSON.stringify(__solDunk.prefs.pracBest || null), reach: JSON.stringify(__solDunk.prefs.pracReach || null) }));
    const off = await page.evaluate(() => { for (let i = 0; i < 3; i++) __solDunk.bustTip('rimout', { amp: 30 }); return __solDunk.drillOffer(); });
    assert.equal(off, 'amp', 'three misses at moving rings offer the moving ring drill');
    await page.evaluate(() => { const b = document.getElementById('drillBtn'); b.dataset.k = 'amp'; b.click(); });
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const a = await page.evaluate(() => ({ drill: __solDunk.run.drill, all: __solDunk.run.st.hoops.every((h) => h.amp > 0 && !h.tilt), prompt: document.getElementById('prompt').textContent }));
    assert.equal(a.drill, 'amp');
    assert.ok(a.all, 'every ring moves, and none is tilted');
    assert.match(a.prompt, /Moving rings drill, free\./);
    await fly(page, 'good');
    const r = await page.evaluate(() => ({ rings: __solDunk.run.hoops, drill: JSON.parse(localStorage.getItem('soldunk.prefs') || '{}').drill || {}, hl: document.getElementById('resHl').textContent, offer: document.getElementById('drillBtn').hidden, best: JSON.stringify(__solDunk.prefs.pracBest || null), reach: JSON.stringify(__solDunk.prefs.pracReach || null) }));
    if (r.rings > 0) { assert.equal(r.drill.amp, r.rings, 'the drill keeps its own best'); assert.match(r.hl, /Moving rings drill: \d+ rings?|New moving rings drill best/); }
    assert.equal(r.offer, true, 'no drill offered inside the same drill');
    assert.deepEqual({ best: r.best, reach: r.reach }, before, 'the practice record and reach are untouched');
    // each level of a drill is the same kind, a little harder, ending on the green ring
    const d = await page.evaluate(() => [1, 8].map((L) => { const x = __solDunk.drillDef('t', 'v', L); return { n: x.hoops.length, doors: x.hoops.every((h) => h.v), cp: x.hoops[x.hoops.length - 1].cp, w: x.hoops[0].w }; }));
    assert.ok(d.every((x) => x.n === 6 && x.doors && x.cp), 'six doors a level, the last the green ring');
    assert.ok(d[1].w < d[0].w, 'level 8 is tighter than level 1');
    assert.equal(await page.evaluate(() => __solDunk.bal()), bal0, 'nothing in the wallet moves');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 52: Stats draws the best regular run ring by ring, a row of dots a level
test('stats: the best run shows ring by ring, a row a level', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  const rb = { v: 17, d: 0, s: 'a'.repeat(64), c: 'b'.repeat(16), n: 0, lv: [[10, 40, 80], [12, 50]], rings: 8, o: ['SSRSFN', 'SRX'] };
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, runBest: v })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 120, ringRun: 8 })); } catch { /* storage off */ } }, rb);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    if ((await page.evaluate(() => __solDunk.E.VERSION)) !== 17) return; // a kept run belongs to its engine version
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.best-strip', { timeout: 5000 });
    assert.equal(await page.getAttribute('.best-strip', 'aria-label'), 'Your best run, ring by ring: 6 swishes and 2 rims');
    assert.equal(await page.locator('.best-strip div').count(), 2);
    assert.equal(await page.locator('.best-strip i').count(), 9);
    assert.equal(await page.locator('.best-strip i.x').count(), 1);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 53: flying the best run's course, the result names your swishes against its swishes on the same rings
test('best run race: the result compares swishes with the best run, ring for ring', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 120, ringRun: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(500); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    if ((await page.evaluate(() => __solDunk.run.hoops)) < 3) return; // too short to compare
    await page.click('#lobbyBtn');
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.click('.best-run');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const o = await page.evaluate(() => __solDunk.run.bestOf.o);
    assert.ok(Array.isArray(o) && o.length >= 1, 'the best run keeps its rings');
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    for (let i = 0; i < 2400; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(400); await page.click('button:has-text("Keep going")'); await page.evaluate(() => __solDunk.tap()); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 20000 });
    await page.waitForTimeout(3500);
    const want = await page.evaluate(() => { // the same count, worked out here from both logs
      const b = __solDunk.run.bestOf.o, me = __solDunk.run.log, sw = (x) => 'SFN'.includes(x); let a = 0, c = 0, n = 0;
      me.forEach((l, i) => { const t = b[i] || ''; l.forEach((x, j) => { if (j >= t.length || x === 'X' || t[j] === 'X') return; n++; if (sw(x)) a++; if (sw(t[j])) c++; }); });
      return n < 3 ? null : a === c ? 'Swish for swish with your best run: ' + a + ' each' : a > c ? a + ' swishes to your best run’s ' + c + ' on the same rings' : 'Your best run swished ' + (c - a) + ' more of the same rings';
    });
    if (want) assert.ok((await page.textContent('#resHl')).includes(want), want);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 54: "Share your records" adds the best run, ring by ring, as a result shares its rings
test('stats: shared records end with the best run ring by ring', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  const rb = { v: 17, d: 1, s: 'a'.repeat(64), c: 'b'.repeat(16), n: 0, lv: [[10, 40, 80], [12, 50]], rings: 8, o: ['SSRSFN', 'SRX'] };
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, runBest: v })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 80, ringRun: 8 })); } catch { /* storage off */ } window.__shared = null; Object.defineProperty(navigator, 'share', { value: async (o) => { window.__shared = o.text; }, configurable: true }); }, rb);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    if ((await page.evaluate(() => __solDunk.E.VERSION)) !== 17) return; // a kept run belongs to its engine version
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.click('.rec-share');
    await page.waitForFunction(() => window.__shared, null, { timeout: 5000 });
    const lines = (await page.evaluate(() => window.__shared)).split('\n');
    assert.deepEqual(lines.slice(0, 5), ['SOL DUNK · My records', 'Most rings in a run: 8', 'My best run, ring by ring (Hard):', '🏀🏀⚪🏀🔥💥', '🏀⚪❌']);
    assert.ok(lines[5].startsWith('Beat them: http'), lines[5]);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 55: Stats offers free practice on the level the best run went out on, the best run's flight there beside you
test('stats: practice the level your best run went out on', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  const rb = { v: 17, d: 0, s: 'a'.repeat(64), c: 'b'.repeat(16), n: 3, lv: [[10, 40, 80], [12, 50]], rings: 8, o: ['SSRSFN', 'SRX'] };
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, runBest: v })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 80, ringRun: 8 })); } catch { /* storage off */ } }, rb);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    if ((await page.evaluate(() => __solDunk.E.VERSION)) !== 17) return; // a kept run belongs to its engine version
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    assert.equal(await page.textContent('.best-end'), 'Practice level 2, where it went out');
    await page.click('.best-end');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const p = await page.evaluate(() => { const r = __solDunk.run; return { mode: r.mode, level: r.level, at: r.bestOf.at, ringsAt: r.bestOf.ringsAt, pracAt: r.pracAt, prompt: document.getElementById('prompt').textContent }; });
    assert.deepEqual({ mode: p.mode, level: p.level, at: p.at, ringsAt: p.ringsAt, pracAt: p.pracAt }, { mode: 'practice', level: 2, at: 2, ringsAt: 2, pracAt: 0 });
    assert.ok(p.prompt.includes('Level 2 of your best run’s course. It went out at ring 3 here'), p.prompt);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 56: flying the best run's course, the HUD keeps your swishes against its on the rings you've both passed
test('practice: the HUD counts swishes against the best run as you fly its course', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  const rb = { v: 17, d: 0, s: 'c'.repeat(64), c: 'd'.repeat(16), n: 2, lv: [[10, 40, 80], [12, 50]], rings: 8, o: ['SSSSSS', 'SRX'] };
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, runBest: v })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 80, ringRun: 8 })); } catch { /* storage off */ } }, rb);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    if ((await page.evaluate(() => __solDunk.E.VERSION)) !== 17) return; // a kept run belongs to its engine version
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.click('.best-run');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await page.textContent('#hudPot'), 'Practice');
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    await page.waitForFunction(() => (__solDunk.run.log[0] || []).some((x) => x !== 'X') || __solDunk.phase() === 'over', null, { timeout: 20000 });
    const t = await page.evaluate(() => { const l = __solDunk.run.log[0], sw = l.filter((x) => 'SFN'.includes(x)).length, n = l.filter((x) => x !== 'X').length, d = sw - n; return { text: document.getElementById('hudPot').textContent, n, d }; });
    await page.evaluate(() => __solDunk.autoplay(null));
    if (t.n >= 1) assert.ok(t.text.startsWith('Best run: ' + (t.d === 0 ? 'even' : '−')), t.text); // its first level was all swishes, so you can only be level with it or behind
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 57: Stats' Daily Dunk card draws the best day's counted try ring by ring
test('stats: the best Daily Dunk day shows ring by ring', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  const dk = { day: '2026-12-14', last: '2026-12-14', streak: 1, best: 9, days: 2, top: 1, hist: { '2026-12-14': 9 }, bo: { day: '2026-12-14', score: 9, o: 'SSRFRX' } };
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.dunk', JSON.stringify(v)); } catch { /* storage off */ } }, dk);
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.best-strip', { timeout: 5000 });
    const s = await page.evaluate(() => { const e = document.querySelector('.best-strip'); return { label: e.getAttribute('aria-label'), cls: [...e.querySelectorAll('i')].map((i) => i.className), key: e.querySelector('.bs-k').textContent }; });
    assert.deepEqual(s, { label: 'Your best Daily Dunk, Dec 14, ring by ring: 9 points, 3 swishes and 2 rims', cls: ['s', 's', 'r', 's f', 'r', 'x'], key: '9 points: 3 swishes and 2 rims' });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 58: after racing a friend's Daily Dunk link, the result card shows both flights ring by ring
test('daily dunk: racing a friend shows both flights ring by ring', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1 });
  try {
    await page.click('#tabbar [data-tab="challenges"]');
    await page.click('#chDunk');
    await fly(page, 'pro');
    const link = await page.evaluate(() => __solDunk.dunkLink(__solDunk.run.levelSeed, __solDunk.run.taps.slice(), 'Sam'));
    const p2 = await ctx.newPage(); // a fresh page opens the link, as a friend's tap would (same device storage)
    p2.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    await p2.goto(PAGE.split('#')[0] + '#beat=' + link.split('#beat=')[1]);
    await p2.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby' && !!__solDunk.dunk().beat, null, { timeout: 15000 });
    await p2.click('#tabbar [data-tab="challenges"]');
    await p2.click('#chBeat');
    await fly(p2, 'average');
    await p2.waitForSelector('#resRings .best-strip.race', { timeout: 5000 });
    const s = await p2.evaluate(() => { const e = document.querySelector('#resRings .best-strip.race'); return { names: [...e.querySelectorAll('b')].map((b) => b.textContent), rows: [...e.querySelectorAll('div span')].map((r) => r.querySelectorAll('i').length), key: e.querySelector('.bs-k').textContent }; });
    assert.deepEqual(s.names, ['You', 'Sam']);
    assert.equal(s.rows.length, 2);
    assert.ok(s.rows.every((n) => n >= 1), 'each flight has its dots');
    assert.match(s.key, /^You swished \d+ of \d+ rings?, Sam \d+ of \d+$/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 62: today's counted Daily Dunk try, short of gold, shows itself beside the gold pace ring by ring
test('daily dunk: a try short of gold shows the gold pace ring by ring', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1 });
  try {
    await page.click('#tabbar [data-tab="challenges"]');
    await page.waitForFunction(() => !!__solDunk.dunkPace(), null, { timeout: 30000 }); // the day's field, and its gold pace, are in
    await page.click('#chDunk');
    // a try that ends before the first ring is a warm-up: it isn't counted and has no strip, and today's try is still to
    // fly. The novice bot does that now and then, which made this test fail at random on main (ace4e41, b2d9d53)
    let warm = 0;
    for (;;) {
      await fly(page, 'novice');
      if ((await page.textContent('#resTitle')) !== 'Warm-up' || warm >= 5) break;
      warm++; // back to the lobby and the Daily Dunk card for today's try, as a player would
      await page.click('#lobbyBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
      await page.click('#tabbar [data-tab="challenges"]');
      await page.click('#chDunk');
    }
    // a try that itself gets gold has no gold pace to show beside it (k.medal 'gold'), so the strip is left off
    await page.waitForSelector('#resRings .best-strip.race', { timeout: 5000 }).catch(() => {});
    const got = await page.evaluate((w) => ({ warm: w, title: document.getElementById('resTitle').textContent, medal: __solDunk.run.dk && __solDunk.run.dk.medal, strip: !!document.querySelector('#resRings .best-strip.race'), score: __solDunk.run.score, pace: __solDunk.dunkPace() && __solDunk.dunkPace().score }), warm);
    if (got.medal === 'gold') { assert.equal(got.strip, false, 'a gold try has no gold pace strip ' + JSON.stringify(got)); assert.deepEqual(errors, []); return; }
    assert.ok(got.strip, 'a try short of gold shows the race strip ' + JSON.stringify(got));
    const s = await page.evaluate(() => { const e = document.querySelector('#resRings .best-strip.race'); return { names: [...e.querySelectorAll('b')].map((b) => b.textContent), rows: [...e.querySelectorAll('div span')].map((r) => r.querySelectorAll('i').length), gap: e.querySelectorAll('i.gap').length, key: e.querySelector('.bs-k').textContent }; });
    assert.deepEqual(s.names, ['You', 'Gold pace']);
    assert.ok(s.rows.every((n) => n >= 1), 'each flight has its dots');
    assert.ok(s.gap <= 1, 'at most one ring is marked');
    assert.match(s.key, /^You swished \d+ of \d+ rings?, the gold pace \d+ of \d+(\. Ring \d+ cost you the most points against it)?$/);
    if (s.gap) assert.match(s.key, /Ring \d+ cost/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 59: a practice retry that misses shows this try and the try it raced, ring by ring
test('practice: a missed retry shows this try beside the last one', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1, runs: 9, pracClears: 9 });
  try {
    await page.click('#practiceBtn');
    await fly(page, 'novice');
    let s = null;
    for (let t = 0; t < 8 && !s; t++) {
      await page.click('#againBtn'); // Retry level N
      await fly(page, 'novice');
      s = await page.evaluate(() => { const e = document.querySelector('#resRings .best-strip.race'); return e && { names: [...e.querySelectorAll('b')].map((b) => b.textContent), rows: [...e.querySelectorAll('div span')].map((r) => [...r.querySelectorAll('i')].map((i) => i.className.split(' ')[0])), key: e.querySelector('.bs-k').textContent }; });
    }
    assert.ok(s, 'a retry missed on the level it raced');
    assert.deepEqual(s.names, ['This try', 'Last try']);
    assert.equal(s.rows[0].length, s.rows[1].length, 'both rows show the level\'s rings');
    assert.ok(s.rows.every((r) => r.includes('x')), 'each row marks its miss');
    assert.match(s.key, /^(\d+ rings? further than your last try|Your last try got \d+ rings? further|Out at the same ring as your last try)$/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 60: once three of today's Daily Dunk tries have gone out at one ring, the result says so
test('daily dunk: the result names a ring that keeps ending today\'s tries', OPTS, async () => {
  const ctx = await browser.newContext(PHONE), day = new Date().toISOString().slice(0, 10), r = {};
  for (let i = 1; i <= 80; i++) r[i] = 2; // every ring has ended two tries already, so the next miss is the third
  await ctx.addInitScript((v) => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.dunk', JSON.stringify(v)); } catch { /* storage off */ } }, { ends: { day, t: 160, r } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="challenges"]');
    await page.click('#chDunk');
    let tip = '';
    for (let t = 0; t < 5 && !tip; t++) {
      if (t) await page.click('#againBtn');
      await fly(page, 'casual');
      await page.waitForTimeout(900);
      tip = await page.evaluate(() => (__solDunk.run.hoops > 0 && __solDunk.phase() === 'over' ? document.getElementById('resTip').textContent : ''));
    }
    assert.match(tip, /^Ring \d+ has ended 3 of your 16\d tries today\./);
    const ends = await page.evaluate(() => JSON.parse(localStorage.getItem('soldunk.dunk')).ends);
    assert.equal(ends.day, day);
    assert.ok(ends.t >= 161);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 61: Stats shows the swish rate on each kind of ring, with the weakest kind's drill a tap away
test('stats: swish rate by kind of ring, and the weakest kind\'s drill', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 9, hoops: 160, swishes: 100, kinds: { still: [100, 76], amp: [50, 25], tilt: [8, 2], v: 'x' } })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.kinds', { timeout: 5000 });
    const k = await page.evaluate(() => ({ rows: [...document.querySelectorAll('.kinds .kd-r')].map((r) => r.querySelector('span').textContent + ' ' + r.querySelector('b').textContent), lo: [...document.querySelectorAll('.kinds .kd-m i.lo')].length, line: document.querySelector('.kinds .ends-l').textContent }));
    assert.deepEqual(k.rows, ['Still rings 76%', 'Moving rings 50%'], 'tilted rims (8 rings) and a broken tally are left out');
    assert.equal(k.lo, 1);
    assert.equal(k.line, 'Moving rings are your hardest to swish: 50%, against 76% on still rings. Drill moving rings free');
    await page.click('.kinds-go');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => __solDunk.run.drill), 'amp');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 63: a regular run that swishes well above the player's usual rate says so among the result's highlights
test('result: a run swishing well above your usual rate says so', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 10, hoops: 300, swishes: 30, ringRun: 1 })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await fly(page, 'pro');
    const r = await page.evaluate(() => ({ h: __solDunk.run.hoops, s: __solDunk.run.swishes, hl: document.getElementById('resHl').textContent }));
    if (r.h < 8) return; // too short to compare
    const me = Math.round((100 * r.s) / r.h);
    if (me < 18) return; // not well above the usual 10%
    assert.ok(r.hl.includes('Swished ' + me + '% of rings, up from your usual 10%'), r.hl);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 64: Stats' swish rate by level in regular runs, with the hardest level's free practice a tap away
test('result: a cashed-out run offers the lowest level it reached that was never flown perfect', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1, perfLv: [1, 0] });
  try {
    let got = null;
    for (let tries = 0; tries < 3 && !got; tries++) {
      if (tries) { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); }
      await page.click('#playBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
      let cps = 0;
      for (let i = 0; i < 1600; i++) {
        const ph = await page.evaluate(() => __solDunk.phase());
        if (ph === 'checkpoint') { cps++; await page.waitForTimeout(600); if (cps >= 2) { await page.click('#cashBtn'); break; } await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
        if (ph === 'over') break;
        await page.waitForTimeout(100);
      }
      await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 15000 });
      await page.evaluate(() => __solDunk.autoplay(null));
      if (cps >= 2) got = await page.evaluate(() => ({ level: __solDunk.run.level, perf: __solDunk.prefs.perfLv[0], hidden: document.getElementById('pracBtn').hidden, text: document.getElementById('pracBtn').textContent }));
    }
    assert.ok(got, 'a pro reaches the second checkpoint in three runs');
    assert.equal(got.level, 2);
    if (got.perf & 2) assert.equal(got.hidden, true, 'both levels flown perfect: nothing to offer');
    else {
      assert.equal(got.hidden, false); assert.equal(got.text, 'Practice level 2 free, not yet flown perfect');
      await page.click('#pracBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      assert.deepEqual(await page.evaluate(() => [__solDunk.run.mode, __solDunk.run.level]), ['practice', 2]);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('share: a regular run shares a picture of its rings, a row of dots a level', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1 });
  try {
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('casual'); __solDunk.tap(); });
    for (let i = 0; i < 1600; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(600); await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForFunction(() => __solDunk.run.pic, null, { timeout: 10000 });
    const p = await page.evaluate(async () => {
      const f = __solDunk.run.pic, b = await createImageBitmap(f), c = document.createElement('canvas'); c.width = b.width; c.height = b.height;
      const x = c.getContext('2d'); x.drawImage(b, 0, 0);
      const log = __solDunk.run.log, gap = Math.min(44, (630 - 40 - 262) / Math.max(1, log.length)), r = Math.min(14, gap * 0.34);
      const d = x.getImageData(Math.round(70 + 56 + r), Math.round(262 + gap / 2), 1, 1).data;
      return { name: f.name, w: b.width, h: b.height, first: log[0][0], px: [d[0], d[1], d[2]] };
    });
    assert.equal(p.name, 'sol-dunk-run.png'); assert.equal(p.w, 1200); assert.equal(p.h, 630);
    if (p.first === 'R') assert.ok(p.px[2] > 200 && p.px[1] < 120, 'a rim is a purple dot ' + p.px);
    else if (p.first !== 'X') assert.ok(p.px[1] > 200 && p.px[0] < 80, 'a swish is a green dot ' + p.px);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('share: a level flown perfect says so after its dots on the run picture', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1 });
  try {
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    for (let i = 0; i < 1600; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') { await page.waitForTimeout(600); await page.click('#cashBtn'); }
      if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForFunction(() => __solDunk.run.pic, null, { timeout: 15000 });
    const p = await page.evaluate(async () => {
      const f = __solDunk.run.pic, b = await createImageBitmap(f), c = document.createElement('canvas'); c.width = b.width; c.height = b.height;
      const x = c.getContext('2d'); x.drawImage(b, 0, 0);
      const log = __solDunk.run.log, gap = Math.min(44, (630 - 40 - 262) / Math.max(1, log.length)), r = Math.min(14, gap * 0.34);
      const rows = log.map((lv, i) => {
        const perf = lv.length === 6 && lv.every((o) => o === 'S' || o === 'F' || o === 'N'), y = Math.round(262 + gap * i + gap / 2), x0 = Math.round(70 + 56 + 6 * r * 3.2 + r * 1.4);
        const d = x.getImageData(x0, y - Math.round(r), Math.round(r * 9), Math.round(r * 2)).data;
        let green = 0; for (let k = 0; k < d.length; k += 4) if (d[k + 1] > 180 && d[k] < 90) green++;
        return { perf, green };
      });
      return rows;
    });
    assert.ok(p.length >= 1);
    for (const r of p) { if (r.perf) assert.ok(r.green > 10, 'a perfect level is labelled ' + JSON.stringify(p)); else assert.equal(r.green, 0, 'only a perfect level is labelled ' + JSON.stringify(p)); }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('result: a first perfect level names the try it came on', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { const z = () => [0, 0], row = (a) => [a, z(), z(), z(), z(), z(), z(), z()]; localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, perfLv: [254, 0] })); localStorage.setItem('soldunk.profile', JSON.stringify({ lv: [row([6, 6]), row(z())] })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 60000 });
    await page.waitForTimeout(600);
    if (await page.evaluate(() => __solDunk.phase() === 'checkpoint')) await page.click('#cashBtn');
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 15000 });
    assert.match(await page.textContent('#resHl'), /First time perfect on level 1, on try 7 there/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('stats: a kept perfect flight flies beside you on its own course', OPTS, async () => {
  const { ctx, page, errors } = await open({ tour: 1 });
  try {
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 60000 });
    await page.waitForTimeout(600);
    if (await page.evaluate(() => __solDunk.phase() === 'checkpoint')) await page.click('#cashBtn');
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 15000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const kept = await page.evaluate(() => { const f = __solDunk.prefs.perfFly; return f && f.f[0] && f.f[0][1] ? [f.f[0][1].s.length, f.f[0][1].t.length > 0] : null; });
    assert.deepEqual(kept, [64, true], 'level 1 flown perfect keeps its course and taps');
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.perf-fly', { timeout: 5000 });
    assert.equal(await page.textContent('.perf-fly'), 'Fly level 1 beside your perfect flight');
    await page.click('.perf-fly');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.deepEqual(await page.evaluate(() => [__solDunk.run.mode, __solDunk.run.level, __solDunk.run.raced && __solDunk.run.raced.name]), ['practice', 1, 'Your perfect flight']);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('stats: perfect levels, a segment a level, and the next one\'s practice', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, perfLv: [11, 'x'], perfNew: [{ l: 4, d: '2026-12-17', t: 9 }, { l: 2, d: '2999-01-01', t: 1 }] })); } catch { /* storage off */ } window.__shared = null; Object.defineProperty(navigator, 'share', { value: async (o) => { window.__shared = o.text; }, configurable: true }); });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.perf-lv', { timeout: 5000 });
    const k = await page.evaluate(() => ({ n: document.querySelectorAll('.perf-lv').length, head: document.querySelector('.perf-lv .form-h').textContent, on: [...document.querySelectorAll('.perf-lv .perf-segs i')].map((i) => i.className), line: document.querySelector('.perf-lv .ends-l').textContent }));
    assert.equal(k.n, 1, 'a broken Hard entry shows nothing');
    assert.equal(k.head, 'Easy3 of 8');
    assert.deepEqual(k.on, ['on', 'on', '', 'on', '', '', '', '']);
    assert.equal(k.line, 'Level 3 hasn’t been flown perfect yet. Practice level 3 free');
    assert.match(await page.textContent('.perf-lv .perf-new'), /^Newest: level 4, flown perfect (today|[A-Z][a-z]{2} \d{1,2}), on try 9 there\.$/);
    await page.click('.perf-share');
    await page.waitForFunction(() => window.__shared, null, { timeout: 5000 });
    const sh = (await page.evaluate(() => window.__shared)).split('\n');
    assert.deepEqual(sh.slice(0, 2), ['SOL DUNK · My perfect levels', 'Easy 3/8 🟩🟩⬛🟩⬛⬛⬛⬛']);
    assert.match(sh[2], /^Swish every ring of a level: http/);
    await page.click('.perf-lv .ends-go');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => __solDunk.run.level), 3);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('stats: swish rate by level, and the hardest level\'s practice', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 9, hoops: 100, swishes: 64, lvsw: [[[40, 30], [30, 24], [20, 8], [6, 1], 'x'], [[5, 5]]] })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.lvsw', { timeout: 5000 });
    const k = await page.evaluate(() => ({ n: document.querySelectorAll('.lvsw').length, head: document.querySelector('.lvsw .form-h').textContent, on: [...document.querySelectorAll('.lvsw .ends-bars i')].map((i) => i.className), line: document.querySelector('.lvsw .ends-l').textContent }));
    assert.equal(k.n, 1, 'Hard has too few rings to show');
    assert.equal(k.head, 'EasyBest: level 2, 80%');
    assert.deepEqual(k.on, ['has', 'has', 'on', '', '', '', '', ''], 'level 4 (6 rings) and a broken tally are left out');
    assert.equal(k.line, 'Level 3 is your hardest to swish: 40%, against 80% on level 2. Practice level 3 free');
    await page.click('.lvsw .ends-go');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => __solDunk.run.level), 3);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 65: practice that swishes a level well above that level's rate in runs says so on its result card
test('practice: a level swished well above its rate in runs says so', OPTS, async () => {
  const ctx = await browser.newContext(PHONE);
  await ctx.addInitScript(() => { try { localStorage.setItem('soldunk.prefs', JSON.stringify({ tour: 1, pracClears: 9, runs: 9 })); localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 9, hoops: 100, swishes: 30, lvsw: [[[40, 10], [40, 10], [40, 10], [40, 10]]] })); } catch { /* storage off */ } });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(PAGE);
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.click('#practiceBtn');
    await fly(page, 'pro');
    const r = await page.evaluate(() => ({ plt: __solDunk.run.plt, hl: [...document.getElementById('resHl').children].map((c) => c.textContent) }));
    const lv = Object.entries(r.plt || {}).filter(([L, q]) => +L <= 4 && q[0] >= 5 && Math.round((100 * q[1]) / q[0]) >= 35);
    if (!lv.length) return; // no level well above 25% this time
    const want = lv.reduce((a, b) => (b[1][0] > a[1][0] ? b : a));
    assert.ok(r.hl.includes('Level ' + want[0] + ': ' + want[1][1] + ' of ' + want[1][0] + ' swished, against 25% in your runs') || r.hl.length === 4, r.hl.join(' / '));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
