// Bug 35 (08cd77f): a run cut off by a reload is settled at the next boot from its save. A damaged save must never set
// the balance to Infinity or NaN, pay a made-up amount or crash: a bet that can't be read settles nothing; a mode,
// multiplier or level that can't be read settles as a level left mid-flight (lost); a sound save waiting at a
// checkpoint is still cashed out for the player. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, PAGE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

// raw JSON on purpose: 1e999 reads back as Infinity
const seed = (run) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.balance', '10'); localStorage.setItem('soldunk.run', ${JSON.stringify(run)});`;
async function boot(run) {
  const { ctx, page, errors } = await open(PHONE, seed(run));
  await page.waitForTimeout(900); // the toast comes 400 ms after boot
  const r = await page.evaluate(() => {
    const s = __solDunk.stats, h = s.history[0] || null;
    return {
      bal: __solDunk.bal(), left: localStorage.getItem('soldunk.run'), toast: document.getElementById('toast').textContent,
      h: h && { payout: h.payout, result: h.result, level: h.level, mult: h.mult, nonce: h.nonce },
      bad: /Infinity|NaN/.test(JSON.stringify({ r: s.returned, b: s.best, d: s.deepest, h: s.history })) || !Number.isFinite(s.returned),
    };
  });
  return { ctx, page, errors, r };
}

test('a damaged unfinished-run save settles nothing it can\'t read and never pays a made-up amount', { skip, timeout: 180000 }, async () => {
  const lost = (r, lv, why) => {
    assert.equal(r.bal, 10, 'nothing paid (' + why + ') ' + JSON.stringify(r));
    assert.deepEqual({ payout: r.h && r.h.payout, result: r.h && r.h.result }, { payout: 0, result: 'bust' }, 'settled as lost (' + why + ')');
    assert.equal(r.h.level, lv, 'on the level it can read (' + why + ')');
    assert.match(r.toast, new RegExp('Your last run ended when the page closed, on level ' + lv), why);
  };
  const nothing = (r, why) => {
    assert.equal(r.bal, 10, 'balance untouched (' + why + ') ' + JSON.stringify(r));
    assert.equal(r.h, null, 'nothing settled (' + why + ')');
    assert.doesNotMatch(r.toast, /Your last run/, why);
  };
  const cases = [
    // a bet that can't be read, or over Easy's limit: nothing to settle
    ['{"bet":1e999,"di":0,"level":2,"total":5,"at":"cp","levels":[]}', nothing, 'an endless bet'],
    ['{"bet":-1,"di":0,"level":2,"total":5,"at":"cp","levels":[]}', nothing, 'a negative bet'],
    ['{"bet":"0.1","di":0,"level":2,"total":5,"at":"cp","levels":[]}', nothing, 'a bet in text'],
    ['{"bet":1e6,"di":0,"level":2,"total":5,"at":"cp","levels":[]}', nothing, 'a bet past the mode\'s limit'],
    ['{"bet":0.1,"di":0,"level":2,"total":5,"at":"cp","levels":"x"}', nothing, 'levels that are not a list'],
    ['5', nothing, 'a save that is a number'],
    // a mode, multiplier or level that can't be read: lost
    ['{"bet":0.1,"di":0,"level":2,"total":1e999,"at":"cp","levels":[]}', (r, w) => lost(r, 2, w), 'an endless multiplier'],
    ['{"bet":0.1,"di":0,"level":2,"total":-3,"at":"cp","levels":[]}', (r, w) => lost(r, 2, w), 'a negative multiplier'],
    ['{"bet":0.1,"di":0,"level":2,"total":1e9,"at":"cp","levels":[]}', (r, w) => lost(r, 2, w), 'a multiplier past the mode\'s best win'],
    ['{"bet":0.1,"di":9,"level":2,"total":2,"at":"cp","levels":[]}', (r, w) => lost(r, 2, w), 'a mode that doesn\'t exist'],
    ['{"bet":0.1,"di":0,"level":99,"total":2,"at":"cp","levels":[]}', (r, w) => lost(r, 1, w), 'a level past the last'],
    ['{"bet":0.1,"di":0,"level":2.5,"total":2,"at":"cp","levels":[]}', (r, w) => lost(r, 1, w), 'a level that isn\'t whole'],
  ];
  for (const [run, check, why] of cases) {
    const { ctx, errors, r } = await boot(run);
    try {
      assert.equal(r.left, 'null', 'the save is cleared (' + why + ')');
      assert.equal(r.bad, false, 'no NaN or Infinity in Stats (' + why + ') ' + JSON.stringify(r));
      check(r, why);
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});

test('a sound save waiting at a checkpoint is cashed out for the player, damaged seeds and counter aside', { skip, timeout: 60000 }, async () => {
  const { ctx, errors, r } = await boot('{"bet":0.1,"di":0,"level":2,"total":1.5,"at":"cp","levels":[null,[1],5,{"a":1}],"serverSeed":5,"clientSeed":null,"nonce":1e999}');
  try {
    assert.equal(r.bad, false, JSON.stringify(r));
    assert.ok(Math.abs(r.bal - 10.15) < 1e-9, 'paid 0.1 x 1.5 ' + JSON.stringify(r));
    assert.deepEqual(r.h, { payout: 0.15, result: 'cashout', level: 2, mult: 1.5, nonce: 0 });
    assert.match(r.toast, /^Your last run was cashed out for you: 0\.15 SOL at 1\.5/);
    assert.equal(r.left, 'null');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// 7e888a3: a level's try is saved the moment it starts, and its clear the moment it's cleared, so a tab closed
// mid-level or at the checkpoint still has them when the next visit settles the run
async function startEasy(page) {
  await page.evaluate(() => document.querySelector('#diff0').click());
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
}
// what storage holds, read straight from it: the level-1 try and clear, the run left to settle, the game's key count
const RAW = () => { const g = (k) => { try { return JSON.parse(localStorage.getItem('soldunk.' + k)); } catch (e) { return 'bad'; } }; const p = g('profile'), r = g('run'); return { lv: p && p.lv ? p.lv[0][0].slice(0, 2) : null, run: r ? r.at || 'set' : null, keys: Object.keys(localStorage).filter((k) => k.startsWith('soldunk.')).length }; };
const raw = (pg) => pg.evaluate(RAW);
// the tab is closed and the game opened again in a new one, as a player coming back does. What storage held as the new
// tab began, before the game's own code ran, is kept as boot: in CI the browser has twice come back with none of what
// the closed page had stored (a file page; nothing of the game's at all), which is the browser's, not the game's, and
// such a try is flown again
async function reopen(ctx, page) {
  await page.close({ runBeforeUnload: true }); // a real close: pagehide runs
  await new Promise((r) => setTimeout(r, 3000)); // past the 2.5 s in which a tab still flying holds its run
  await ctx.addInitScript(`window.__boot = (${RAW})();`);
  const next = await ctx.newPage(), errors = [];
  next.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await next.goto(PAGE);
  await next.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
  await next.waitForTimeout(800);
  return { page: next, errors, boot: await next.evaluate(() => window.__boot) };
}
const settled = (page) => page.evaluate(() => ({ lv: __solDunk.profile.lv[0][0].slice(0, 2), h: (({ result, level }) => ({ result, level }))(__solDunk.stats.history[0] || {}), toast: document.getElementById('toast').textContent }));
// up to 3 tries, each in a fresh browser context; a try whose new tab began with none of the game's saves is flown again
async function tries(fly) {
  const lost = [];
  for (let i = 0; i < 3; i++) {
    const { ctx, page, errors } = await open(PHONE, `localStorage.setItem('soldunk.prefs', '{"tour":1}');`);
    try {
      const out = await fly(ctx, page);
      if (out.n.boot.lv === null && out.n.boot.run === null) { lost.push({ stored: out.stored, boot: out.n.boot }); continue; }
      return { ...out, errors: errors.concat(out.n.errors), lost };
    } finally { await ctx.close(); }
  }
  assert.fail('every new tab began with none of the game\'s saves ' + JSON.stringify(lost));
}

test('a tab closed mid-level keeps that level\'s try when the run is settled', { skip, timeout: 240000 }, async () => {
  const t = await tries(async (ctx, page) => {
    assert.deepEqual(await page.evaluate(() => __solDunk.profile.lv[0][0].slice(0, 2)), [0, 0], 'a fresh player');
    await startEasy(page);
    await page.waitForTimeout(1500); // mid-flight on level 1
    assert.notEqual(await page.evaluate(() => __solDunk.phase()), 'checkpoint');
    const stored = await raw(page);
    assert.deepEqual({ lv: stored.lv, run: stored.run }, { lv: [1, 0], run: 'fly' }, 'the try and the run are stored the moment the level starts ' + JSON.stringify(stored));
    const n = await reopen(ctx, page);
    return { stored, n, r: await settled(n.page) };
  });
  const why = JSON.stringify({ stored: t.stored, boot: t.n.boot, r: t.r, retried: t.lost });
  assert.deepEqual(t.r.lv, [1, 0], 'one try on level 1, no clear ' + why);
  assert.deepEqual(t.r.h, { result: 'bust', level: 1 }, 'the run ended on level 1 ' + why);
  assert.match(t.r.toast, /Your last run ended when the page closed, on level 1/);
  assert.deepEqual(t.errors, []);
});

test('a tab closed at the checkpoint keeps that level\'s clear, and the run is cashed out for the player', { skip, timeout: 360000 }, async () => {
  const t = await tries(async (ctx, page) => {
    let at = null;
    for (let i = 0; i < 3 && at !== 'checkpoint'; i++) { // the perfect bot rarely loses level 1
      if (i) { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); }
      await startEasy(page);
      await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 60000 });
      await page.evaluate(() => __solDunk.autoplay(null));
      at = await page.evaluate(() => __solDunk.phase());
    }
    assert.equal(at, 'checkpoint');
    const before = await page.evaluate(() => __solDunk.profile.lv[0][0].slice(0, 2));
    const stored = await raw(page);
    assert.deepEqual({ lv: stored.lv, run: stored.run }, { lv: before, run: 'cp' }, 'the clear and the run waiting at the checkpoint are in storage ' + JSON.stringify(stored));
    const n = await reopen(ctx, page);
    return { before, stored, n, r: await settled(n.page) };
  });
  const why = JSON.stringify({ before: t.before, stored: t.stored, boot: t.n.boot, r: t.r, retried: t.lost });
  assert.deepEqual(t.r.lv, t.before, 'the try and clear counted before the tab closed are all kept ' + why);
  assert.ok(t.r.lv[1] >= 1, 'level 1 has its clear');
  assert.deepEqual(t.r.h, { result: 'cashout', level: 1 }, 'cashed out at checkpoint 1 for the player ' + why);
  assert.match(t.r.toast, /^Your last run was cashed out for you/);
  assert.deepEqual(t.errors, []);
});
