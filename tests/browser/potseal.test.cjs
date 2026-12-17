// The daily pot's board is sealed while the pot is open (303ec90), in the demo as on the server: nobody's score, rings
// or place shows, your own place included, and no other player's flight is raced; you race your own best, and the HUD
// says so. Closing the pot (the demo's "Close this pot now") shows the full results, and the next pot is sealed again.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const toChallenges = async (page) => {
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chPot', { state: 'visible', timeout: 15000 });
};
const over = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 180000, polling: 250 });
const sealedView = (v) => ({ sealed: v.sealed, board: v.board.length, marks: v.marks.length, leader: v.leader, place: v.me ? v.me.place : null });
const SEALED = { sealed: true, board: 0, marks: 0, leader: null, place: null };
// every pot notice ("In the lead", "Into 2nd place") as it is shown
const watchNotices = (page) => page.evaluate(() => {
  window.__seen = [];
  const t = document.querySelector('#notice .nt');
  new MutationObserver(() => window.__seen.push(t.textContent)).observe(t, { childList: true, subtree: true, characterData: true });
});

test('daily pot: while it is open nobody\'s score or place shows, you race your own best, and closing it shows the board', { skip, timeout: 300000 }, async () => {
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 30) return; // the pot stops taking attempts just before midnight UTC
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const v0 = await page.evaluate(() => __solDunk.pot());
    assert.deepEqual(sealedView(v0), SEALED, 'the open pot shows no board, marks, leader or place');
    assert.ok(v0.entrants >= 0 && v0.pool >= 0, 'how many are in and the pool still show');
    const bal0 = await page.evaluate(() => __solDunk.bal()), fee = v0.fee;
    await watchNotices(page);

    // first attempt: no best yet, so nothing to race and nothing to beat on the HUD
    await page.click('#chPot');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
    const a = await page.evaluate(() => ({ ghost: __solDunk.ghost(), others: __solDunk.run.others.length, sealed: __solDunk.run.sealed, hud: document.getElementById('hudPot').textContent }));
    assert.deepEqual(a, { ghost: null, others: 0, sealed: true, hud: 'Board sealed till close' });
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await over(page);
    await page.evaluate(() => __solDunk.autoplay(null));
    const r = await page.evaluate(() => ({ sub: document.getElementById('resSub').textContent, told: Object.keys(__solDunk.run.told || {}), score: __solDunk.run.score, rings: __solDunk.run.hoops, v: __solDunk.pot() }));
    assert.match(r.sub, /places show at midnight UTC/, 'the card says when places show: ' + r.sub);
    assert.doesNotMatch(r.sub, /\d+(st|nd|rd|th) place/);
    assert.deepEqual(r.told.filter((k) => /^pl/.test(k)), [], 'no place was said during the flight');
    assert.deepEqual(sealedView(r.v), SEALED, 'still sealed after a finish');
    assert.ok(r.v.me.best && r.v.me.best.score === r.score, 'your own best is yours to see');
    assert.ok(Math.abs((bal0 - fee) - await page.evaluate(() => __solDunk.bal())) < 1e-9, 'the entry was taken, nothing else');

    // second attempt: your own best flies beside you, and the HUD counts down to it
    await page.waitForTimeout(150);
    await page.click('#againBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
    const b = await page.evaluate(() => ({ ghost: __solDunk.ghost(), name: __solDunk.run.ghostOf && __solDunk.run.ghostOf.name, others: __solDunk.run.others.length, hud: document.getElementById('hudPot').textContent }));
    assert.equal(b.others, 0, 'no other player\'s mark to race');
    if (r.rings > 0) {
      assert.equal(b.name, 'Your best', 'the ghost is your own best, never the leader');
      assert.equal(b.hud, r.score + (r.score === 1 ? ' point' : ' points') + ' to beat');
    }
    await page.evaluate(() => __solDunk.tap());
    await over(page);
    assert.deepEqual((await page.evaluate(() => window.__seen)).filter((x) => /In the lead|Into \d+(st|nd|rd|th) place/.test(x)), [], 'no "In the lead" or place notice in a sealed pot');

    // the pot page: a sealed note, your best without a place, no board
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await toChallenges(page);
    await page.click('.cc-open[data-page="pot"]');
    await page.waitForSelector('#pgBody #potClose', { timeout: 10000 });
    const body = await page.textContent('#pgBody');
    assert.match(body, /Scores stay sealed until the pot closes/);
    assert.match(body, /Where it places shows when the pot closes\./);
    assert.doesNotMatch(body, /Today’s board|\d+(st|nd|rd|th) place ·/);

    // close it now (demo): the results show, places and all, and the next pot is sealed again
    await page.click('#potClose');
    await page.waitForFunction(() => { const p = __solDunk.pot(); return p && p.last && p.last.results && p.last.results.length > 0; }, null, { timeout: 15000 });
    const c = await page.evaluate(() => __solDunk.pot());
    assert.ok(c.last.results[0].place === 1 && c.last.results.every((x, i, l) => i === 0 || l[i - 1].score >= x.score), 'the closed pot\'s board, best first');
    assert.deepEqual(sealedView(c), SEALED, 'the next pot opens sealed');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Fun rounds 53-54 (a9f5b57, 6964b75): while the board is sealed, the result line compares the flight with your own best:
// "Your first flight today" on a first flight, "Up N points on your best" past it, "N points short" within 5, "Tied", or your best.
test('daily pot: a sealed result line compares the flight with your own best', { skip, timeout: 420000 }, async () => {
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 20) return; // the pot stops taking attempts just before midnight UTC
  const { ctx, page, errors } = await open(PHONE);
  const T = ' · places show at midnight UTC', pts = (n) => n + (n === 1 ? ' point' : ' points'), rings = (n) => n + (n === 1 ? ' ring' : ' rings');
  const fly = async (skill, first) => {
    if (first) { await toChallenges(page); await page.click('#chPot'); } else { await page.waitForTimeout(150); await page.click('#againBtn'); }
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
    const prev = await page.evaluate(() => (__solDunk.run.myBest ? __solDunk.run.myBest.score : null));
    await page.evaluate((s) => { if (s) __solDunk.autoplay(s); __solDunk.tap(); }, skill);
    await over(page);
    await page.evaluate(() => __solDunk.autoplay(null));
    return page.evaluate((p) => ({ prev: p, score: __solDunk.run.score, rings: __solDunk.run.hoops, sub: document.getElementById('resSub').textContent }), prev);
  };
  const want = (f, best) => {
    if (f.prev == null || f.score > f.prev) return (f.prev != null ? 'Up ' + pts(f.score - f.prev) + ' on your best' : 'Your first flight today') + ' · ' + rings(f.rings) + T;
    const d = best - f.score;
    return (d === 0 ? 'Tied your best of ' + pts(best) : d <= 5 ? pts(d) + ' short of your best of ' + best : 'Your best: ' + pts(best)) + T;
  };
  try {
    let best = null;
    for (const [skill, first] of [['good', true], [null, false], ['perfect', false]]) {
      const f = await fly(skill, first);
      if (f.score === 0 && f.prev == null) { best = null; continue; } // nothing scored, nothing kept to compare with
      assert.equal(f.sub, want(f, best == null ? f.score : best), JSON.stringify(f));
      best = Math.max(best || 0, f.score);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
