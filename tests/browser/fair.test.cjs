// A damaged run counter (2f2e11a) and a cash-out that only gives the bet back (9298623), seen through one Easy run
// cashed out at checkpoint 1: the card shows the bet, not a bare 0, and Odds & fairness names the run's counter as a
// whole number and verifies it. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, DESKTOP, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

// raw JSON on purpose: 1e999 reads back as Infinity
const seed = (nonce) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.nonce', ${JSON.stringify(nonce)});`;

async function cashAtOne(page) {
  const b0 = await page.evaluate(() => __solDunk.bal());
  await page.evaluate(() => document.querySelector('#diff0').click());
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 60000 });
  await page.evaluate(() => __solDunk.autoplay(null));
  if ((await page.evaluate(() => __solDunk.phase())) !== 'checkpoint') return null; // the perfect bot rarely loses level 1
  await page.waitForTimeout(1200); // past the card's arming delay
  await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
  await page.keyboard.press('KeyC');
  await page.waitForFunction(() => __solDunk.phase() === 'over' && document.getElementById('resTitle').textContent === 'Cashed out', null, { timeout: 10000 });
  await page.waitForTimeout(900); // the card's number is set as it shows
  return page.evaluate((b) => ({
    b0: b, bal: __solDunk.bal(), bet: __solDunk.run.bet, total: __solDunk.run.total,
    num: document.getElementById('resNum').textContent, sub: document.getElementById('resSub') ? document.getElementById('resSub').textContent : '',
    cls: document.getElementById('resAmount').className,
  }), b0);
}

async function fairness(page) {
  await page.click('#lobbyBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('#pBody button[data-page="odds"]');
  await page.waitForSelector('#fairVerify', { timeout: 5000 });
  const t = await page.evaluate(() => document.getElementById('pgBody').innerText);
  await page.click('#fairVerify');
  await page.waitForFunction(() => /good|bad/.test(document.getElementById('fairOut').className), null, { timeout: 5000 });
  return page.evaluate((t) => {
    const m = t.match(/nonce (\S+)/);
    return { bad: /Infinity|NaN|undefined/.test(t), nonce: m && m[1], out: document.getElementById('fairOut').className, lv1: /Level 1/.test(document.getElementById('fairOut').innerText) };
  }, t);
}

test('a damaged run counter: the next run counts from a whole number, and its fairness details show and verify', { skip, timeout: 300000 }, async () => {
  // saved counter -> the counter the next run uses
  for (const [saved, want] of [['1e999', '0'], ['-1e999', '0'], ['-5', '0'], ['"x"', '0'], ['2.5', '2'], ['7', '7']]) {
    let r = null;
    for (let i = 0; i < 3 && !r; i++) {
      const { ctx, page, errors } = await open(DESKTOP, seed(saved));
      try {
        r = await cashAtOne(page);
        if (!r) continue;
        const f = await fairness(page);
        assert.equal(f.bad, false, 'no NaN or Infinity in the fairness details (' + saved + ') ' + JSON.stringify(f));
        assert.equal(f.nonce, want, 'the run used a whole counter (' + saved + ')');
        assert.match(f.out, /good/, 'the run verifies (' + saved + ')');
        assert.ok(f.lv1, 'the verify lists level 1');
        const next = await page.evaluate(() => JSON.parse(localStorage.getItem('soldunk.nonce')));
        assert.equal(next, +want + 1, 'the saved counter moved on by one (' + saved + ')');
        assert.deepEqual(errors, []);
      } finally { await ctx.close(); }
    }
    assert.ok(r, 'a run reached checkpoint 1 (' + saved + ')');
  }
});

test('a cash-out that gives the bet back shows the bet on the card, not a bare 0', { skip, timeout: 180000 }, async () => {
  let r = null;
  for (let i = 0; i < 3 && !r; i++) {
    const { ctx, page, errors } = await open(DESKTOP, seed('0'));
    try {
      r = await cashAtOne(page);
      if (!r) continue;
      if (r.total !== 1) { r = null; continue; } // Easy's first level pays 1x; a card past it is the win card, tested elsewhere
      assert.notEqual(r.num.trim(), '0', 'not a bare 0 ' + JSON.stringify(r));
      assert.equal(parseFloat(r.num), r.bet, 'the card shows the bet that came back ' + JSON.stringify(r));
      assert.match(r.sub, /^Your bet back/, 'the line says the bet came back');
      assert.match(r.cls, /even/, 'the card is the even one, not a win');
      assert.ok(Math.abs(r.bal - r.b0) < 1e-9, 'the balance is where it was before the bet ' + JSON.stringify(r));
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
  assert.ok(r, 'an Easy run cashed out at 1x');
});

// Bug 38 (211c7d0): a daily pot attempt flies the day's one course, the same for everyone, so it has no hidden seed
// and hash: Odds & fairness says so and shows the course, never a blank hash or client seed
test('after a daily pot attempt, Odds & fairness names it and shows its course, with no blank hash', { skip, timeout: 240000 }, async () => {
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 30) return; // the pot stops taking attempts just before midnight UTC
  const { ctx, page, errors } = await open(DESKTOP, seed('3'));
  try {
    await page.click('#tabbar [data-tab="challenges"]');
    await page.waitForSelector('#chPot', { state: 'visible', timeout: 15000 });
    await page.click('#chPot');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 180000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const h = await page.evaluate(() => { const x = __solDunk.stats.history[0]; return { kind: x.kind, hash: x.seedHash || null, course: x.serverSeed }; });
    assert.equal(h.kind, 'pot');
    assert.equal(h.hash, null, 'a pot attempt keeps no hash');
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('#pBody button[data-page="odds"]');
    await page.waitForFunction(() => /Your last run/.test(document.getElementById('pgBody').innerText), null, { timeout: 5000 });
    const f = await page.evaluate(() => ({ t: document.getElementById('pgBody').innerText, verify: !!document.getElementById('fairVerify') }));
    assert.match(f.t, /A daily pot attempt: the day’s one course, the same for everyone/);
    if (h.course) assert.ok(f.t.includes('course ' + h.course), 'the course seed shows');
    assert.doesNotMatch(f.t, /hash undefined|hash null|client undefined|nonce undefined|seed revealed when the run ends/, 'no blank hash, client seed or counter');
    assert.equal(f.verify, false, 'nothing to verify against a hash');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
