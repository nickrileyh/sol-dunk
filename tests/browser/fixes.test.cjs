// Fixes waiting on other agents' branches, played in the browser so each shows as passing or failing the moment it
// merges. Until its code is on main a test runs as "todo": it is reported but can't fail the suite.
const test = require('node:test');
const assert = require('node:assert/strict');
const { waitingFor } = require('../helpers.cjs');
const { skip, PHONE, DESKTOP, launch, close, open, playRun, bal } = require('./lib.cjs');

const BUGS = (text, file = 'src/game.js') => ({ skip, todo: waitingFor('claude/bugfix-2026-12-11', file, text), timeout: 180000 });
const FUN = (text, file = 'src/game.js') => ({ skip, todo: waitingFor('claude/fun-2026-12-11', file, text), timeout: 180000 });

test.before(launch);
test.after(close);

test('bugs: Space after a crash flies or waits, it never places a second bet', BUGS('const canStart = ()'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  const before = await bal(page);
  await page.evaluate(() => document.querySelector('#diff1').click());
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  const focus = await page.evaluate(() => document.activeElement && document.activeElement.id);
  assert.notEqual(focus, 'playBtn', 'the Play button lets go of the keyboard once the run starts');
  await page.evaluate(() => __solDunk.tap()); // one flap, then nothing: the ball drops to the floor
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000 });
  for (let i = 0; i < 8; i++) { await page.keyboard.press('Space'); await page.waitForTimeout(50); } // mash Space as the run ends
  await page.waitForTimeout(1500);
  const bet = await page.evaluate(() => __solDunk.run.bet);
  const after = await bal(page);
  assert.ok(Math.abs(before - bet - after) < 1e-9, `one bet taken: balance ${before} -> ${after}, bet ${bet}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('bugs: reloading at a checkpoint cashes the run out instead of losing it', BUGS('recover()'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  const before = await bal(page);
  await page.evaluate(() => document.querySelector('#diff0').click());
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction(() => __solDunk.phase() === 'checkpoint', null, { timeout: 120000 });
  const run = await page.evaluate(() => ({ bet: __solDunk.run.bet, total: __solDunk.run.total }));
  await page.reload();
  await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
  const after = await bal(page);
  assert.ok(Math.abs(after - (before - run.bet + run.bet * run.total)) < 1e-6, `balance ${before} -> ${after}, bet ${run.bet} x ${run.total}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('bugs: a hidden button stays hidden', BUGS('.btn[hidden]', 'src/style.css'), async () => {
  const { ctx, page } = await open(PHONE);
  const display = await page.evaluate(() => { const b = document.querySelector('#againBtn'); b.hidden = true; return getComputedStyle(b).display; });
  assert.equal(display, 'none');
  await ctx.close();
});

test('fun: the result card lists the run\'s best moments', FUN('function highlights()'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  await playRun(page, 0, 'perfect', 1);
  await page.waitForSelector('#resHl span', { timeout: 10000 });
  const chips = await page.$$eval('#resHl span', (s) => s.map((x) => x.textContent));
  assert.ok(chips.length >= 1 && chips.length <= 4, 'one to four chips: ' + JSON.stringify(chips));
  assert.ok(chips.some((c) => /perfect level/.test(c)), 'a perfect level is a highlight: ' + JSON.stringify(chips));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('fun: after a missed ring the result card shows which ring it was', FUN('function ringStrip()'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  // the strip is for a run that ended on a missed ring (not the floor or the ceiling), so play until one does
  let lastLevel = '';
  for (let i = 0; i < 6 && !lastLevel.endsWith('X'); i++) {
    if (i) { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); }
    await playRun(page, 1, 'novice', 8);
    lastLevel = await page.evaluate(() => { const l = __solDunk.run.log; return l && l.length ? String(l[l.length - 1]) : ''; });
  }
  assert.ok(lastLevel.endsWith('X'), 'a run that ended on a missed ring: ' + lastLevel);
  await page.waitForTimeout(500);
  const text = await page.$eval('#resRings', (e) => e.textContent);
  assert.match(text, /Ring \d+ of \d+|checkpoint/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

const PERF = (text, file = 'src/game.js') => ({ skip, todo: waitingFor('claude/perf-2026-12-11', file, text), timeout: 180000 });

test('bugs: a damaged saved balance still opens the demo at its starting balance', BUGS("typeof wallet.balance !== 'number'"), async () => {
  // a NaN balance is saved as null; the game used to throw on every load after that
  const { ctx, page, errors } = await open(PHONE, () => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('soldunk.balance', 'null'); sessionStorage.setItem('seeded', '1'); } });
  const b = await bal(page);
  assert.ok(Number.isFinite(b) && b > 0, 'a real starting balance: ' + b);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('perf: without :has() (older iPhones) the game marks which card is up on the body', PERF('HAS_OK'), async () => {
  // pretend this browser has no :has(), the way iOS before 15.4 answers
  const { ctx, page, errors } = await open(PHONE, () => {
    const real = CSS.supports.bind(CSS);
    CSS.supports = (...a) => (String(a.join(' ')).includes(':has(') ? false : real(...a));
  });
  assert.ok(await page.evaluate(() => document.body.classList.contains('lobby-up')), 'lobby-up while the lobby shows');
  await playRun(page, 0, 'novice', 1);
  // the result card can come up a moment after the run ends
  await page.waitForFunction(() => !document.getElementById('result').classList.contains('hide'), null, { timeout: 10000 });
  await page.waitForTimeout(300);
  const cls = await page.evaluate(() => Array.from(document.body.classList));
  assert.ok(cls.includes('res-up') && cls.includes('card-up'), 'res-up and card-up with the result card up: ' + cls.join(' '));
  assert.ok(!cls.includes('lobby-up'), 'lobby-up is gone during the run');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('fun: free practice keeps the most rings passed in one run', FUN('function setPracBest'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  await page.evaluate(() => { __solDunk.prefs.pracBest = [1, 0]; });
  await page.click('#practiceBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('novice'); __solDunk.tap(); });
  for (let i = 0; i < 1200; i++) {
    const ph = await page.evaluate(() => __solDunk.phase());
    if (ph === 'over') break;
    if (ph === 'checkpoint') await page.click('#goBtn').then(() => page.waitForTimeout(600)).then(() => page.evaluate(() => __solDunk.tap()));
    await page.waitForTimeout(100);
  }
  await page.evaluate(() => __solDunk.autoplay(null));
  const r = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, mode: __solDunk.run.mode, best: __solDunk.prefs.pracBest }));
  assert.equal(r.mode, 'practice');
  assert.equal(r.best[0], Math.max(1, r.hoops), 'the record is the most rings in one run: ' + JSON.stringify(r));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('perf: when frames are capped at 30 a second (Low Power Mode), the canvas ends up sharp again', PERF('perf.keep'), async () => {
  // a phone that runs at 30 fps however little it draws: requestAnimationFrame fires every 33 ms, and its clock
  // says 33.3 ms passed whatever the test machine's real speed (a slow CI machine really does draw faster at a
  // lower resolution, and the game would rightly keep it, so the clock models the cap alone)
  const { ctx, page, errors } = await open(PHONE, () => {
    const raf = window.requestAnimationFrame.bind(window);
    let last = 0, clock = 0;
    window.requestAnimationFrame = (cb) => raf(function tick(t) { if (t - last < 32) return raf(tick); last = t; clock = clock ? clock + 1000 / 30 : t; cb(clock); });
  });
  const ratio = () => page.evaluate(() => { const c = document.getElementById('game'); return c.width / parseFloat(c.style.width); });
  const sharp = await ratio();
  await page.evaluate(() => document.querySelector('#diff0').click());
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  let lowest = sharp;
  const end = Date.now() + 25000; // the game tries lower resolutions 2 s at a time, then goes back when none helps
  while (Date.now() < end) {
    const ph = await page.evaluate(() => __solDunk.phase());
    if (ph === 'checkpoint') { await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
    if (ph === 'over') break;
    lowest = Math.min(lowest, await ratio());
    await page.waitForTimeout(250);
  }
  await page.evaluate(() => __solDunk.autoplay(null));
  const now = await ratio();
  assert.ok(lowest < sharp, `the game tried a lower resolution (${sharp} -> ${lowest})`);
  assert.equal(now, sharp, 'and went back to full sharpness, since a lower one ran no faster');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ---------------------------------------------------------------- round 5: the bug agent's newest fixes
test('bugs: two demo tabs share one wallet, so a run played in one shows in the other', BUGS('two tabs on one demo wallet'), async () => {
  const { ctx, page: a, errors } = await open(PHONE);
  try {
    const b = await ctx.newPage();
    b.on('pageerror', (e) => errors.push('pageerror (tab 2): ' + e.message));
    await b.goto(a.url());
    await b.waitForFunction(() => window.__solDunk && window.__solDunk.phase() === 'lobby', null, { timeout: 15000 });
    const runs0 = await a.evaluate(() => __solDunk.stats.runs);
    // a paid demo run in the first tab: one tap and the ball falls
    await a.evaluate(() => document.querySelector('#diff0').click());
    await a.click('#playBtn');
    await a.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await a.evaluate(() => __solDunk.tap());
    await a.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000 });
    const want = await bal(a);
    await b.waitForFunction((w) => Math.abs(__solDunk.bal() - w) < 1e-9, want, { timeout: 5000 }).catch(() => {});
    assert.equal(await bal(b), want, 'the second tab shows the first tab\'s balance');
    assert.equal(await b.evaluate(() => __solDunk.stats.runs), runs0 + 1, 'the second tab counts the run');
    // the second tab saving something of its own must not put the old balance back
    await b.evaluate(() => { __solDunk.prefs.sound = __solDunk.prefs.sound; localStorage.setItem('soldunk.touch', '1'); });
    await a.reload();
    await a.waitForFunction(() => window.__solDunk && window.__solDunk.phase() === 'lobby', null, { timeout: 15000 });
    assert.equal(await bal(a), want, 'the balance survives a reload with the second tab open');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('bugs: a demo duel cut off by a reload is finished at boot and kept in the history', BUGS('recoverLive() {'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
    await page.waitForSelector('#chDuel', { state: 'visible', timeout: 10000 });
    const h0 = await page.evaluate(() => __solDunk.stats.history.length);
    const before = await bal(page);
    await page.click('#chDuel');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'duel', null, { timeout: 10000 });
    const fee = await page.evaluate(() => __solDunk.run.bet);
    assert.ok(await page.evaluate(() => !!JSON.parse(localStorage.getItem('soldunk.live'))), 'the duel in flight is kept');
    await page.reload();
    await page.waitForFunction(() => window.__solDunk && window.__solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.waitForFunction((h) => __solDunk.stats.history.length > h, h0, { timeout: 5000 }).catch(() => {});
    const h = await page.evaluate(() => ({ n: __solDunk.stats.history.length, top: __solDunk.stats.history[0], live: JSON.parse(localStorage.getItem('soldunk.live')) }));
    assert.equal(h.n, h0 + 1, 'the cut-off duel is in the history');
    assert.equal(h.top.kind, 'duel');
    assert.equal(h.live, null, 'nothing is left in flight');
    const after = await bal(page);
    assert.ok(after >= before - fee - 1e-9 && after <= before - fee + h.top.payout + 1e-9, 'the balance is the fee out and the payout in: ' + [before, fee, h.top.payout, after].join(' '));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('bugs: demo play caps Easy bets at 0.5 SOL, like the server', BUGS('const demoCap = (di)'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await page.evaluate(() => document.querySelector('#diff1').click()); // Hard first, with a bet above Easy's cap
    await page.fill('#betInput', '2'); await page.dispatchEvent('#betInput', 'blur');
    assert.equal(await page.inputValue('#betInput'), '2', 'Hard takes 2 SOL');
    await page.evaluate(() => document.querySelector('#diff0').click());
    assert.equal(await page.inputValue('#betInput'), '0.5', 'switching to Easy brings the bet down to its cap');
    await page.fill('#betInput', '3'); await page.dispatchEvent('#betInput', 'input'); await page.dispatchEvent('#betInput', 'blur');
    assert.equal(await page.inputValue('#betInput'), '0.5', 'a typed bet above the cap comes back to it');
    assert.ok(await page.evaluate(() => document.querySelector('#betUp').disabled), 'the + button stops at the cap');
    const before = await bal(page);
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    assert.ok(Math.abs(before - await bal(page) - 0.5) < 1e-9, 'the run takes 0.5 SOL');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('bugs: a save that equips a ball the game doesn\'t have still opens the locker', BUGS('an equipped id the game doesn'), async () => {
  // the locker read the equipped ball's name and threw, leaving the whole locker blank
  const { ctx, page, errors } = await open(PHONE, () => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('soldunk.profile', JSON.stringify({ xp: 500, eq: { ball: 'nope', wing: 'zzz' } })); sessionStorage.setItem('seeded', '1'); } });
  try {
    await page.evaluate(() => document.querySelector('#tabbar [data-tab="profile"]').click());
    await page.evaluate(() => document.querySelector('#pfLocker').click());
    await page.waitForFunction(() => document.body.dataset.tab === 'locker', null, { timeout: 5000 });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('bugs: a damaged run history in the save still opens the game and its Stats', BUGS('the Runs list reads these'), async () => {
  // a history that wasn't a list threw at boot, before the lobby drew, on every load
  const { ctx, page, errors } = await open(PHONE, () => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('soldunk.stats', JSON.stringify({ runs: 2, best: [null], history: { x: 1 } })); sessionStorage.setItem('seeded', '1'); } });
  try {
    assert.ok(await page.evaluate(() => __solDunk.phase() === 'lobby'), 'the lobby opens');
    await page.evaluate(() => document.querySelector('#tabbar [data-tab="profile"]').click());
    await page.evaluate(() => document.querySelector('[data-page="stats"]').click());
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('bugs: leaving the window during the 3-2-1 after Resume keeps the run paused', BUGS("the 3-2-1 after Resume too"), async () => {
  // the countdown went on to play while the window was in the background, so the ball fell unseen
  const { ctx, page, errors } = await open(DESKTOP);
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    await page.waitForTimeout(400);
    await page.keyboard.press('KeyP');
    await page.waitForFunction(() => __solDunk.phase() === 'paused', null, { timeout: 5000 });
    await page.keyboard.press('KeyP'); // Resume: the 3-2-1 starts
    await page.waitForTimeout(100);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForTimeout(1600);
    assert.equal(await page.evaluate(() => __solDunk.phase()), 'paused');
    assert.ok(await page.evaluate(() => !document.querySelector('#pauseCard').classList.contains('hide')), 'the pause card is back');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('bugs: Space in the lobby with no demo SOL left keeps the Reset button', BUGS('keep the line with its Reset button'), async () => {
  // Space tried to start a run, and its error replaced the out-of-SOL line, Reset button and all
  const { ctx, page, errors } = await open(PHONE, () => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('soldunk.balance', '0'); sessionStorage.setItem('seeded', '1'); } });
  try {
    await page.keyboard.press('Space');
    await page.waitForTimeout(300);
    assert.ok(await page.evaluate(() => !!document.querySelector('#quickReset')), 'the Reset button is still there');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
