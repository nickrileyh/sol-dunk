// Ring drills (ideas round 37, 0eebbd1): free practice where every ring is the kind that keeps ending a player's runs.
// The card offers one only when the miss that ended the run was at that kind and 3 of the last 5 misses at a ring were;
// never for plain rings, after a replay, in the Daily Dunk, or inside a drill of that kind. A drill keeps its own best
// per kind (called out once, never by a replay), its misses don't feed the "kind that keeps ending runs" count, a retry
// stays in the drill, and nothing else (practice record, reach, swish only record, stats, wallet) moves.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const seedPrefs = (p) => `localStorage.setItem('soldunk.prefs', ${JSON.stringify(JSON.stringify(p))});`;
const prefsNow = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('soldunk.prefs') || '{}'));
const over = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 90000 });
const ready = (page) => page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
const watchCallouts = (page) => page.evaluate(() => {
  window.__calls = [];
  const t = document.getElementById('callT'), s = document.getElementById('callS');
  new MutationObserver(() => window.__calls.push({ t: t.textContent, s: s ? s.textContent : '', watch: !!__solDunk.run.watch })).observe(t, { childList: true, characterData: true, subtree: true });
});
// one tap and a fall: a practice miss, so the run is lost and the card is up
async function quickMiss(page) {
  await page.click('#practiceBtn');
  await ready(page);
  await page.evaluate(() => __solDunk.tap());
  await over(page);
}

test('ring drills: offered only for the kind of ring this miss was at, once 3 of the last 5 misses were', { skip, timeout: 120000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5 }));
  try {
    await quickMiss(page);
    const seq = await page.evaluate(() => {
      const S = {}, A = { amp: 30 }, T = { tilt: 0.3 }, V = { v: 1 }, out = [];
      const miss = (h) => { __solDunk.bustTip('rimout', h); return __solDunk.drillOffer(); };
      for (let i = 0; i < 5; i++) out.push(['still', miss(S)]); // plain rings: never a drill
      out.push(['amp', miss(A)], ['amp', miss(A)], ['amp', miss(A)]); // 2 of 5, then 3 of 5
      out.push(['still', miss(S)]); // 3 moving rings in the last 5, but this miss was at a plain ring
      out.push(['tilt', miss(T)], ['tilt', miss(T)], ['tilt', miss(T)]);
      out.push(['v', miss(V)], ['v', miss(V)], ['v', miss(V)]);
      // the same state, seen from a replay and from the Daily Dunk: nothing offered
      const r = __solDunk.run, w = r.watch, m = r.mode;
      r.watch = { taps: [], i: 0, end: Infinity }; const inWatch = __solDunk.drillOffer(); r.watch = w;
      r.mode = 'dunk'; const inDunk = __solDunk.drillOffer(); r.mode = m;
      return { out: out.map((x) => x[1]), inWatch, inDunk, after: __solDunk.drillOffer() };
    });
    assert.deepEqual(seq.out, [null, null, null, null, null, null, null, 'amp', null, null, null, 'tilt', null, null, 'v']);
    assert.equal(seq.inWatch, null, 'not after a replay');
    assert.equal(seq.inDunk, null, 'not in the Daily Dunk');
    assert.equal(seq.after, 'v', 'and the run itself still offers it');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('a tilted rim drill: every rim tilted, its own best called out once, a replay counts nothing, a retry stays a drill', { skip, timeout: 240000 }, async () => {
  const p0 = { di: 0, pracClears: 5, drill: { tilt: 1, amp: 4 }, pracBest: [999, 999], pracSw: [5, 6], pracReach: [3, 2] };
  const { ctx, page, errors } = await open(PHONE, seedPrefs(p0));
  try {
    const m0 = await page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs, lv: JSON.stringify(__solDunk.profile.lv) }));
    await watchCallouts(page);
    await quickMiss(page);
    // 3 tilted rims in the last 5 misses (no 4, so the "kind that keeps ending runs" line hasn't been said yet)
    const off = await page.evaluate(() => { for (let i = 0; i < 5; i++) __solDunk.bustTip('rimout', {}); for (let i = 0; i < 3; i++) __solDunk.bustTip('rimout', { tilt: 0.3 }); return __solDunk.drillOffer(); });
    assert.equal(off, 'tilt');
    await page.evaluate(() => { const b = document.getElementById('drillBtn'); b.dataset.k = 'tilt'; b.click(); });
    await ready(page);
    const a = await page.evaluate(() => ({ drill: __solDunk.run.drill, tilted: __solDunk.run.st.hoops.every((h) => h.tilt !== 0 && !h.v), n: __solDunk.run.st.hoops.length, prompt: document.getElementById('prompt').textContent, pot: document.getElementById('hudPot').textContent }));
    assert.equal(a.drill, 'tilt');
    assert.ok(a.tilted && a.n === 6, 'six rings, every one a tilted rim');
    assert.match(a.prompt, /Tilted rims drill, free\. Every rim is tilted\. Clear the high side, then drop through the middle\. Your best: 1 ring\./);
    assert.equal(a.pot, 'Drill');

    // pass the drill best of 1, then let the ball fall inside the level
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.run.hoops >= 3 || __solDunk.phase() !== 'play', null, { timeout: 60000, polling: 50 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await over(page);
    const r = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, newBest: __solDunk.run.newDrillBest, hl: document.getElementById('resHl').textContent, tip: document.getElementById('resTip').textContent, offer: document.getElementById('drillBtn').hidden, level: __solDunk.run.level, seed: __solDunk.run.levelSeed, xs: __solDunk.run.st.hoops.map((h) => h.x) }));
    assert.equal(r.hoops, 3, 'the perfect bot passed 3 rings before the fall');
    assert.equal(r.newBest, true);
    assert.match(r.hl, /New tilted rims drill best: 3 rings/);
    assert.equal((await prefsNow(page)).drill.tilt, 3, 'kept as the tilted rim drill best');
    assert.equal((await prefsNow(page)).drill.amp, 4, 'the moving ring drill best untouched');
    const said = (await page.evaluate(() => window.__calls)).filter((c) => c.t === 'New drill best');
    assert.deepEqual(said.map((c) => c.s), ['2 tilted rims, past your 1'], 'called out once, at the ring that passed it');
    assert.equal(r.offer, true, 'no tilted rim drill offered inside one');
    // a drill's misses count toward no "kind that keeps ending runs": a 4th tilted rim here would otherwise say it
    assert.doesNotMatch(r.tip, /ended \d+ of your last/);
    const line = await page.evaluate(() => __solDunk.bustTip('rimout', { tilt: 0.3 }));
    assert.doesNotMatch(line, /ended \d+ of your last/, 'a miss inside a drill adds nothing to the count: ' + line);

    // Watch it again: the same try, flown again; no best, no callout, no drill offered
    await page.waitForTimeout(150);
    await page.click('#watchBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'play' && __solDunk.run.watch, null, { timeout: 10000 });
    await over(page);
    const w = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, drill: __solDunk.run.drill, offer: __solDunk.drillOffer(), btn: document.getElementById('drillBtn').hidden }));
    assert.deepEqual(w, { hoops: 3, drill: 'tilt', offer: null, btn: true }, 'the replay goes out where the try did, still a drill');
    assert.equal((await prefsNow(page)).drill.tilt, 3, 'the replay changes no best');
    assert.deepEqual((await page.evaluate(() => window.__calls)).filter((c) => c.watch && c.t === 'New drill best'), []);

    // fly again: still the tilted rim drill (the same level when it's a retry of the missed one)
    await page.waitForTimeout(150);
    await page.click('#againBtn');
    await ready(page);
    const g = await page.evaluate(() => ({ drill: __solDunk.run.drill, tilted: __solDunk.run.st.hoops.every((h) => h.tilt !== 0 && !h.v), retry: !!__solDunk.run.retryOf, level: __solDunk.run.level, seed: __solDunk.run.levelSeed, xs: __solDunk.run.st.hoops.map((h) => h.x), pot: document.getElementById('hudPot').textContent }));
    assert.equal(g.drill, 'tilt');
    assert.ok(g.tilted, 'every rim tilted again');
    assert.equal(g.pot, 'Drill');
    if (g.retry) assert.deepEqual({ level: g.level, seed: g.seed, xs: g.xs }, { level: r.level, seed: r.seed, xs: r.xs }, 'a retry flies the same drill level');

    // nothing else moved: the practice record, reach and swish only record, the stats and the wallet
    const p1 = await prefsNow(page);
    assert.deepEqual({ pracBest: p1.pracBest, pracSw: p1.pracSw, pracReach: p1.pracReach }, { pracBest: p0.pracBest, pracSw: p0.pracSw, pracReach: p0.pracReach });
    assert.deepEqual(await page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs, lv: JSON.stringify(__solDunk.profile.lv) })), m0);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('a drill level carries on from the ring before: the next level starts where the last ring stood, and gets tighter', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5 }));
  try {
    const d = await page.evaluate(() => ['amp', 'tilt', 'v'].map((k) => {
      const L = [1, 2, 8].map((n) => __solDunk.drillDef('cont', k, n));
      const kind = (h) => (k === 'amp' ? h.amp > 0 && !h.tilt : k === 'tilt' ? h.tilt !== 0 && !h.v : !!h.v);
      return {
        k,
        six: L.every((x) => x.hoops.length === 6 && x.hoops[5].cp && x.hoops.every(kind)),
        // level 2 starts at ring 3 of the same course: the ball starts at ring 2's height, and the gap is kept
        startY: L[1].startY === L[0].hoops[2].y0,
        gap: Math.abs(L[1].hoops[0].x - (L[0].hoops[3].x - L[0].hoops[2].x)) < 1e-9,
        sameRing: L[1].hoops[0].y0 === L[0].hoops[3].y0 && L[1].hoops[0].w === L[0].hoops[3].w,
        tighter: L[2].hoops[0].w <= L[0].hoops[0].w,
        again: JSON.stringify(__solDunk.drillDef('cont', k, 8)) === JSON.stringify(L[2])
      };
    }));
    for (const x of d) assert.deepEqual(x, { k: x.k, six: true, startY: true, gap: true, sameRing: true, tighter: true, again: true });
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Ideas round 38 (438b8df): Stats lists the ring drills once moving rings have been met or a drill has a best, each row
// with its own best ("1 ring", not "1 rings"); the Practice records no longer carry drill tiles of their own.
async function openStats(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('#pgBody .sec-h', { timeout: 5000 });
}
test('stats: the ring drills card shows only once moving rings are met or a drill has a best, with each best', { skip, timeout: 60000 }, async () => {
  for (const [p, want] of [
    [{ di: 0 }, null],
    [{ di: 0, met: { mov: 1 } }, { amp: 'Not flown yet', tilt: 'Not flown yet', v: 'Not flown yet' }],
    [{ di: 0, drill: { tilt: 1, v: 12 } }, { amp: 'Not flown yet', tilt: 'Your best: 1 ring, to level 1. 5 more reaches level 2', v: 'Your best: 12 rings, to level 3. 6 more reaches level 4' }]
  ]) {
    const { ctx, page, errors } = await open(PHONE, seedPrefs(p));
    try {
      await openStats(page);
      const got = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('#pgBody .drill-r')];
        return { rows: rows.length ? Object.fromEntries(rows.map((b) => [b.dataset.k, b.querySelector('.drill-t span').textContent])) : null, tiles: /drill, rings/.test(document.getElementById('pgBody').textContent) };
      });
      assert.deepEqual(got.rows, want, JSON.stringify(p));
      assert.equal(got.tiles, false, 'no drill tiles among the practice records');
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

// Ideas round 39 (a7069e9): a drill best shares as a #rec= link. Its rings are counted again from the taps, so a link
// can't claim more than it flies; one whose drill kind isn't a real drill (an object key like __proto__ included), or
// whose difficulty or taps are malformed, opens nothing; and a sender's name can't put markup on the page.
test('a drill link opens only as a real drill, with its rings counted from the taps, and a name that is only text', { skip, timeout: 240000 }, async () => {
  let code;
  {
    const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5, met: { mov: 1 } }));
    try {
      await page.click('#tabbar [data-tab="profile"]');
      await page.click('.menu-list button:has-text("Stats")');
      await page.waitForSelector('.drill-r', { timeout: 5000 });
      await page.click('.drill-r[data-k="tilt"]');
      await ready(page);
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      await page.waitForFunction(() => __solDunk.run.hoops >= 2 || __solDunk.phase() !== 'play', null, { timeout: 60000, polling: 50 });
      await page.evaluate(() => __solDunk.autoplay(null));
      await over(page);
      const share = await page.evaluate(() => __solDunk.run.share);
      code = (/#rec=([A-Za-z0-9_-]+)/.exec(share || '') || [])[1];
      assert.ok(code, 'a new drill best shares a link: ' + share);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  const dec = (c) => JSON.parse(Buffer.from(c.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const enc = (j) => Buffer.from(JSON.stringify(j), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const j0 = dec(code);
  assert.equal(j0.k, 'tilt');
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5 }));
  try {
    // open a link on this page: what the toast says and what the Play tab offers
    const visit = async (c) => page.evaluate(async (h) => {
      const t = document.getElementById('toast'); t.textContent = '';
      location.hash = '#rec=' + h;
      await new Promise((r) => setTimeout(r, 400));
      const b = document.getElementById('friendRecBtn');
      return { toast: t.textContent, btn: b.hidden ? null : b.textContent, imgs: document.querySelectorAll('img[src="x"], #pwned').length };
    }, c);
    const ok = await visit(code);
    const m = /^Race (.+)’s tilted rims drill, (\d+) rings?$/.exec(ok.btn || '');
    assert.ok(m, 'the real link offers the drill: ' + JSON.stringify(ok));
    const rings = +m[2];
    assert.ok(rings >= 2, 'at least the 2 rings it flew');
    for (const [why, j] of [
      ['an object key as the kind', Object.assign({}, j0, { k: '__proto__' })],
      ['another object key', Object.assign({}, j0, { k: 'constructor' })],
      ['plain rings, not a drill', Object.assign({}, j0, { k: 'still' })],
      ['a difficulty that doesn\'t exist', Object.assign({}, j0, { d: 2 })],
      ['taps that aren\'t numbers', Object.assign({}, j0, { t: j0.t + '.!!' })],
      ['two taps on one tick', Object.assign({}, j0, { t: j0.t.split('~')[0] + '.0' })],
      ['a short seed', Object.assign({}, j0, { s: j0.s.slice(2) })]
    ]) {
      const r = await visit(enc(j));
      assert.equal(r.toast, 'That practice link didn’t work.', why + ': ' + JSON.stringify(r));
    }
    // a name with markup shows as plain text, cut to 16 characters
    const named = await visit(enc(Object.assign({}, j0, { n: '<img src=x id=pwned>' })));
    assert.equal(named.imgs, 0, 'no element made from the name');
    assert.ok(named.btn && !/[<>]/.test(named.btn) && /’s tilted rims drill, /.test(named.btn), JSON.stringify(named));
    // the rings come from the taps: the same taps sent as a doors drill are counted on the doors course instead
    const doors = await visit(enc(Object.assign({}, j0, { k: 'v' })));
    if (doors.toast !== 'That practice link didn’t work.') { // no ring passed on the doors course: nothing to race
      assert.match(doors.toast, /’s doors drill is on Play: \d+ rings to beat, free\.$/);
      assert.match(doors.btn, /’s doors drill, \d+ rings?$/);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// A drill's course (one kind of ring) is never a real run's, so its card and checkpoint say nothing was bet rather than
// what a bet "would have" paid (71d3fce). Plain practice keeps its "a real run would have" line.
test('a drill says nothing was bet: out, at a checkpoint, and cashed out; plain practice still says what a bet would have done', { skip, timeout: 240000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seedPrefs({ di: 0, pracClears: 5, pracBest: [999, 999], pracReach: [3, 2] }));
  try {
    await quickMiss(page);
    assert.match(await page.textContent('#resSub'), /^A real run would have lost its [\d.]+ SOL bet on level 1$/, 'plain practice');
    // a moving rings drill, out on level 1
    await page.evaluate(() => { const b = document.getElementById('drillBtn'); b.dataset.k = 'amp'; b.click(); });
    await ready(page);
    await page.evaluate(() => __solDunk.tap());
    await over(page);
    assert.equal(await page.textContent('#resSub'), 'Moving rings drill: out on level 1. Nothing was bet.');
    // again, through level 1: the checkpoint says it's a drill and that nothing is bet, and cashing out says so too
    await page.click('#againBtn');
    await ready(page);
    assert.equal(await page.evaluate(() => __solDunk.run.drill), 'amp', 'a retry stays the drill');
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 90000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    if (await page.evaluate(() => __solDunk.phase()) === 'checkpoint') {
      const cp = await page.evaluate(() => ({ k: document.getElementById('cpKicker').textContent, m: document.getElementById('cpMult').textContent }));
      assert.deepEqual(cp, { k: 'Drill · checkpoint 1 of 7', m: 'Moving rings drill: nothing is bet' });
      await page.click('#cashBtn');
      await over(page);
      assert.equal(await page.textContent('#resSub'), 'Moving rings drill: ended after level 1. Nothing was bet.');
    }
    assert.doesNotMatch(await page.textContent('#result'), /would have|would be/, 'no bet a drill never had');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
