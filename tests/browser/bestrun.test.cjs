// "Fly your best run again, free" (fun round 47, c710640): the regular run with the most rings keeps its course and
// each level's taps on the device (prefs.runBest), and Stats flies that course again as free practice with the run
// beside you. An old or edited save offers nothing and breaks nothing; flying the course again keeps nothing (no
// record, no stats, no practice best); only a regular run that beats the most-rings record replaces it, and what it
// keeps flies exactly the rings it got, level by level, on its own course (its nonce, not practice's 0).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { skip, PHONE, launch, close, open, playRun } = require('./lib.cjs');

test.before(launch);
test.after(close);

const S = 'a'.repeat(32) + '0123456789abcdef'.repeat(2), C = '0f1e2d3c4b5a6978';
const seedOf = (s, c, n, L) => crypto.createHmac('sha256', Buffer.from(s, 'utf8')).update(c + ':' + n + ':' + L).digest('hex');
const store = (prefs, stats) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify(Object.assign({ tour: 1 }, prefs)))});` + (stats ? ` localStorage.setItem('soldunk.stats', ${JSON.stringify(JSON.stringify(stats))});` : '');
const VERSION = () => require('../../src/engine.cjs').VERSION;
const good = (o) => Object.assign({ v: VERSION(), d: 1, s: S, c: C, n: 5, lv: [[30, 90, 150]], rings: 7 }, o);

async function stats(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('.recs .rec', { timeout: 5000 });
  return page.evaluate(() => { const b = document.querySelector('.best-run'); return { link: b ? b.textContent : null, injected: document.querySelectorAll('#pwned').length }; });
}

test('best run: an old or edited save offers no course and breaks nothing; a sound one is offered and flies its own course', { skip, timeout: 180000 }, async () => {
  const bad = {
    'old engine': good({ v: VERSION() - 1 }), 'no mode 2': good({ d: 2 }), 'mode as text': good({ d: '1' }), 'short seed': good({ s: 'ab' }),
    'capital client seed': good({ c: C.toUpperCase() }), 'markup seed': good({ s: '<img src=x id=pwned>' }), 'negative nonce': good({ n: -1 }), 'half nonce': good({ n: 1.5 }),
    'no levels': good({ lv: [] }), 'nine levels': good({ lv: new Array(9).fill([10]) }), 'taps out of order': good({ lv: [[10, 10]] }), 'negative tap': good({ lv: [[-4, 10]] }),
    'tap as text': good({ lv: [['10']] }), 'level not a list': good({ lv: ['10'] }), 'too many taps': good({ lv: [Array.from({ length: 4001 }, (_, i) => i)] }),
    'no rings': good({ rings: 0 }), 'rings as text': good({ rings: '7' }), 'markup rings': good({ rings: '<img src=x id=pwned>' }), 'not an object': 'x', 'a list': [1, 2],
  };
  for (const [why, rb] of Object.entries(bad)) {
    const { ctx, page, errors } = await open(PHONE, store({ runBest: rb }, { runs: 3, hoops: 20, ringRun: 7 }));
    try {
      const s = await stats(page);
      assert.equal(s.link, null, why + ': no course is offered');
      assert.equal(s.injected, 0, why);
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
  const { ctx, page, errors } = await open(PHONE, store({ runBest: good(), di: 0 }, { runs: 3, hoops: 20, ringRun: 7 }));
  try {
    const s = await stats(page);
    assert.equal(s.link, 'Fly your best run again, free (7 rings on Hard)');
    await page.click('.best-run');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const p = await page.evaluate(() => ({ mode: __solDunk.run.mode, di: __solDunk.run.di, pick: __solDunk.prefs.di, nonce: __solDunk.run.nonce, seed: __solDunk.run.levelSeed, of: __solDunk.run.bestOf && __solDunk.run.bestOf.rings, pracAt: __solDunk.run.pracAt }));
    assert.deepEqual(p, { mode: 'practice', di: 1, pick: 1, nonce: 5, seed: seedOf(S, C, 5, 1), of: 7, pracAt: 0 }, 'the kept course at its own nonce, on its own mode');
    assert.equal(await page.evaluate(() => __solDunk.ghost() && __solDunk.ghost().label), 'Your best run');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('best run: flying the course again keeps nothing, and every level is the kept run\'s own', { skip, timeout: 240000 }, async () => {
  const rb = good({ d: 0, rings: 40 });
  const { ctx, page, errors } = await open(PHONE, store({ runBest: rb, pracBest: [3, 0] }, { runs: 3, hoops: 20, swishes: 5, ringRun: 40, history: [] }));
  try {
    await stats(page);
    const before = await page.evaluate(() => JSON.stringify({ stats: __solDunk.stats, rb: __solDunk.prefs.runBest, pb: __solDunk.prefs.pracBest, pr: __solDunk.prefs.pracRec || null, xp: __solDunk.profile.xp }));
    await page.click('.best-run');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('pro'); __solDunk.tap(); });
    const seeds = {};
    for (let i = 0; i < 1500; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') {
        const L = await page.evaluate(() => __solDunk.run.level);
        if (L >= 2) { await page.evaluate(() => __solDunk.autoplay(null)); }
        await page.click('#goBtn'); await page.waitForTimeout(600);
        seeds[L + 1] = await page.evaluate(() => __solDunk.run.levelSeed);
        await page.evaluate(() => __solDunk.tap());
      } else if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 30000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    for (const [L, sd] of Object.entries(seeds)) assert.equal(sd, seedOf(S, C, 5, +L), 'level ' + L + ' is the best run\'s own course');
    const hoops = await page.evaluate(() => __solDunk.run.hoops);
    const hl = await page.textContent('#resHl');
    assert.ok(hl.includes('Your best run: 40 rings, you: ' + hoops), hl);
    const after = await page.evaluate(() => JSON.stringify({ stats: __solDunk.stats, rb: __solDunk.prefs.runBest, pb: __solDunk.prefs.pracBest, pr: __solDunk.prefs.pracRec || null, xp: __solDunk.profile.xp }));
    assert.equal(after, before, 'free practice on the best course sets no record, stat, practice best or XP');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('best run: a regular run keeps its course only when it beats the most rings, and what it keeps flies its rings', { skip, timeout: 240000 }, async () => {
  const rb = good({ d: 0, rings: 7 });
  const { ctx, page, errors } = await open(PHONE, store({ runBest: rb }, { runs: 3, hoops: 20, ringRun: 999 }));
  try {
    await playRun(page, 0, 'good', 1);
    assert.deepEqual(await page.evaluate(() => __solDunk.prefs.runBest), rb, 'a run short of the record keeps the old course');
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('arming'); }, null, { timeout: 10000 });
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.stats.ringRun = 0; });
    await playRun(page, 0, 'good', 2);
    const k = await page.evaluate(() => {
      const r = __solDunk.run, b = __solDunk.prefs.runBest, h = __solDunk.stats.history[0];
      return { hoops: r.hoops, level: r.level, b, h: { s: h.serverSeed, c: h.clientSeed, n: h.nonce }, ringRun: __solDunk.stats.ringRun };
    });
    assert.equal(k.ringRun, k.hoops);
    assert.ok(k.b && k.b.s === k.h.s && k.b.c === k.h.c && k.b.n === k.h.n && k.b.n > 0, 'the run\'s own revealed course: ' + JSON.stringify(k));
    assert.equal(k.b.d, 0); assert.equal(k.b.rings, k.hoops); assert.equal(k.b.lv.length, k.level);
    const flown = await page.evaluate(({ b, seeds }) => b.lv.map((t, i) => __solDunk.E.replay(__solDunk.E.generateLevel(seeds[i], b.d, i + 1), t).outcomes.length), { b: k.b, seeds: k.b.lv.map((_, i) => seedOf(k.b.s, k.b.c, k.b.n, i + 1)) });
    assert.equal(flown.reduce((a, x) => a + x, 0), k.hoops, 'each level\'s kept taps fly the same rings on that level: ' + flown);
    // ideas round 52: o keeps each level's rings as they went (S F N swishes, R rims, X the miss) for Stats' strip
    const said = await page.evaluate(({ b, seeds }) => b.lv.map((t, i) => __solDunk.E.replay(__solDunk.E.generateLevel(seeds[i], b.d, i + 1), t).outcomes.join('')), { b: k.b, seeds: k.b.lv.map((_, i) => seedOf(k.b.s, k.b.c, k.b.n, i + 1)) });
    const lost = await page.evaluate(() => !!__solDunk.run.lost);
    assert.ok(Array.isArray(k.b.o) && k.b.o.length === k.b.lv.length, 'a row a level: ' + JSON.stringify(k.b.o));
    assert.deepEqual(k.b.o.map((l) => l.replace(/X$/, '').replace(/[FN]/g, 'S')), said, 'each row is that level\'s own rings, swish for swish');
    assert.equal(k.b.o.join('').split('X').length - 1, lost ? 1 : 0, 'the miss is marked once, at the end, only on a lost run: ' + JSON.stringify(k.b.o));
    if (lost) assert.ok(k.b.o[k.b.o.length - 1].endsWith('X'));
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('arming'); }, null, { timeout: 10000 });
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await stats(page);
    const strip = await page.evaluate(() => { const s = document.querySelector('.best-strip'); return s ? { rows: s.querySelectorAll('div').length, dots: s.querySelectorAll('i').length, x: s.querySelectorAll('i.x').length } : null; });
    assert.deepEqual(strip, { rows: k.b.lv.length, dots: k.hoops + (lost ? 1 : 0), x: lost ? 1 : 0 }, 'Stats draws the kept run ring by ring');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// ideas round 52 (0e11be5): Stats draws the best run ring by ring from prefs.runBest.o. An edited o draws nothing and
// injects nothing (the course itself is still offered); a sound one draws a row a level and says the count in words.
test('best run strip: an edited ring list draws nothing; a sound one draws each ring and says the count', { skip, timeout: 180000 }, async () => {
  const strip = () => { const s = document.querySelector('.best-strip'); return s ? { label: s.getAttribute('aria-label'), rows: s.querySelectorAll('div').length, cls: [...s.querySelectorAll('i')].map((i) => i.className), key: s.querySelector('.bs-k').textContent } : null; };
  const bad = { 'unknown letter': ['SSQ'], 'markup': ['<img src=x id=pwned>'], 'nine rows': new Array(9).fill('S'), 'a 41-ring row': ['S'.repeat(41)], 'number row': [7], 'empty row': [''], 'empty list': [], 'text not a list': 'SSR', 'lower case': ['ssr'] };
  for (const [why, o] of Object.entries(bad)) {
    const { ctx, page, errors } = await open(PHONE, store({ runBest: good({ o }) }, { runs: 3, hoops: 20, ringRun: 7 }));
    try {
      const s = await stats(page);
      assert.equal(s.link, 'Fly your best run again, free (7 rings on Hard)', why + ': the course is still offered');
      assert.equal(await page.evaluate(strip), null, why + ': no strip');
      assert.equal(s.injected, 0, why);
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
  const { ctx, page, errors } = await open(PHONE, store({ runBest: good({ o: ['SFNRSS', 'RX'] }) }, { runs: 3, hoops: 20, ringRun: 7 }));
  try {
    await stats(page);
    assert.deepEqual(await page.evaluate(strip), { label: 'Your best run, ring by ring: 5 swishes and 2 rims', rows: 2, cls: ['s', 's f', 's n', 'r', 's', 's', 'r', 'x'], key: '5 swishes and 2 rims' });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
