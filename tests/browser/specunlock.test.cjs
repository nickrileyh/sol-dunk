// 82b1346 (security round 310): the demo opens the special levels on the same play as the server. A regular run's bet
// counts toward the specials when the run is over, and not when it was cashed out at checkpoint 1; a run lost on its
// first level counts in full. Seen through the specials card's unlock row on the Challenges tab, and after a reload.
// Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, playRun } = require('./lib.cjs');

test.before(launch);
test.after(close);

const PREFS = `if (!localStorage.getItem('soldunk.prefs')) localStorage.setItem('soldunk.prefs', '{"tour":1,"di":0,"bet":0.1}');`;
const back = async (page) => { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); };
// the unlock row on the Challenges tab, as the player reads it: "Bet 0.5 SOL in regular runs to unlock" and "0.1 / 0.5 SOL"
async function row(page) {
  await page.click('#tabbar [data-tab="challenges"]');
  await page.waitForSelector('.sp-unlock .mn-h b', { state: 'visible', timeout: 15000 });
  const r = await page.evaluate(() => {
    const b = document.querySelector('.sp-unlock .mn-h b'), bar = document.querySelector('.sp-unlock .bar i');
    const m = b.textContent.match(/([\d.]+)\s*\/\s*([\d.]+)\s*SOL/);
    return { text: b.textContent, shown: m ? +m[1] : NaN, need: m ? +m[2] : NaN, width: parseFloat(bar.style.width), played: __solDunk.stats.runPlayed || 0, cp1: __solDunk.stats.cp1 || 0 };
  });
  await page.click('#tabbar [data-tab="play"]');
  await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
  return r;
}

test('specials unlock: a checkpoint 1 cash-out leaves it where it was, a lost run counts its bet, and both stay after a reload', { skip, timeout: 300000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, PREFS);
  try {
    const r0 = await row(page);
    assert.equal(r0.shown, 0, 'a new player has bet nothing toward the specials: ' + r0.text);
    assert.ok(r0.need > 0 && r0.width === 0, 'the row asks for a bet and the bar is empty ' + JSON.stringify(r0));

    // Easy with the perfect bot, cashed out at checkpoint 1 (a miss before it is tried again)
    let r = null;
    for (let i = 0; i < 4 && !(r && r.run.level === 1 && !r.run.lost); i++) {
      if (i) await back(page);
      r = await playRun(page, 0, 'perfect', 1);
    }
    assert.ok(r && r.run.level === 1 && !r.run.lost, 'a run was cashed out at checkpoint 1 ' + JSON.stringify(r && r.run));
    const bet = r.run.bet;
    await back(page);
    const r1 = await row(page);
    assert.equal(r1.played, r0.played, 'a checkpoint 1 cash-out adds nothing toward the specials ' + JSON.stringify({ r0, r1 }));
    assert.equal(r1.shown, r0.shown, 'and the row still reads the same: ' + r1.text);
    assert.equal(r1.width, r0.width, 'and the bar hasn\'t moved');
    assert.ok(Math.abs(r1.cp1 - r0.cp1 - bet) < 1e-9, 'its bet is kept apart instead ' + JSON.stringify({ r0, r1, bet }));

    // the same bet lost on level 1: one tap and a fall
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    await page.evaluate(() => __solDunk.tap());
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000 });
    await page.waitForTimeout(400);
    const lost = await page.evaluate(() => ({ lost: __solDunk.run.lost, bet: __solDunk.run.bet }));
    assert.ok(lost.lost, 'one tap and a fall is a miss');
    await back(page);
    const r2 = await row(page);
    assert.ok(Math.abs(r2.played - r1.played - lost.bet) < 1e-9, 'a lost run counts its whole bet ' + JSON.stringify({ r1, r2, bet: lost.bet }));
    assert.ok(Math.abs(r2.shown - Math.floor(r2.played * 100 + 1e-6) / 100) < 1e-9, 'the row reads what was played: ' + r2.text);
    assert.ok(Math.abs(r2.width - Math.min(100, r2.played / r2.need * 100)) < 0.11, 'and the bar matches it ' + JSON.stringify(r2));
    assert.ok(Math.abs(r2.cp1 - r1.cp1) < 1e-9, 'a lost run isn\'t kept apart');

    // a reload keeps both. The stats must be in storage first: a count that never shows there is a save bug in the game.
    // Chromium on a file:// page can lose a localStorage write made just before a reload (dunk.test.cjs saw it Dec 11-12,
    // and this test on Dec 18: the reload read back an empty save). That is the test browser, not the game, so the saved
    // stats ride across the reload in window.name and go back before the game boots; the reload then checks that the
    // game reads back what it saved and draws the row from it.
    await page.waitForFunction((w) => { try { const s = JSON.parse(localStorage.getItem('soldunk.stats')); return Math.abs(s.runPlayed - w.played) < 1e-9 && Math.abs(s.cp1 - w.cp1) < 1e-9; } catch (e) { return false; } }, { played: r2.played, cp1: r2.cp1 }, { timeout: 3000 })
      .catch(async () => assert.fail('the unlock progress was never saved: ' + await page.evaluate(() => localStorage.getItem('soldunk.stats'))));
    await page.evaluate(() => { window.name = 'soldunk.stats=' + localStorage.getItem('soldunk.stats'); });
    await ctx.addInitScript(() => { if (window.name.startsWith('soldunk.stats=')) { localStorage.setItem('soldunk.stats', window.name.slice(14)); window.name = ''; } });
    await page.reload();
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    const r3 = await row(page);
    assert.ok(Math.abs(r3.played - r2.played) < 1e-9 && r3.shown === r2.shown, 'the unlock progress is kept after a reload ' + JSON.stringify({ r2, r3 }));
    assert.ok(Math.abs(r3.cp1 - r2.cp1) < 1e-9, 'and so is the bet kept apart');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Security round 306's other half: a cash-out that pays back no more than its bet is risk-free play too. Easy's levels 1
// and 2 pay 1x a ring, so a checkpoint 2 cash-out returns just the bet and counts nothing toward the specials (it is kept
// apart with checkpoint 1's), while a checkpoint 3 cash-out pays more than the bet and counts in full.
test('specials unlock: an Easy checkpoint 2 cash-out (just the bet back) adds nothing, a checkpoint 3 cash-out counts its bet', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, PREFS);
  try {
    const cashAt = async (cp) => { // a perfect run cashed out at checkpoint cp (a miss before it is tried again)
      let r = null;
      for (let i = 0; i < 4 && !(r && r.run.level === cp && !r.run.lost); i++) {
        if (i) await back(page);
        r = await playRun(page, 0, 'perfect', cp);
      }
      assert.ok(r && r.run.level === cp && !r.run.lost, 'a run was cashed out at checkpoint ' + cp + ' ' + JSON.stringify(r && r.run));
      await back(page);
      return r.run;
    };
    const a = await row(page), r2 = await cashAt(2), b = await row(page);
    const tag2 = JSON.stringify({ a, b, run: r2 });
    assert.ok(Math.abs(r2.total - 1) < 1e-9, 'Easy pays 1x a ring through level 2: ' + tag2);
    assert.ok(Math.abs(b.played - a.played) < 1e-9 && b.shown === a.shown && b.width === a.width, 'a checkpoint 2 cash-out adds nothing toward the specials: ' + tag2);
    assert.ok(Math.abs(b.cp1 - a.cp1 - r2.bet) < 1e-9, 'its bet is kept apart with checkpoint 1\'s: ' + tag2);
    const r3 = await cashAt(3), c = await row(page);
    const tag3 = JSON.stringify({ b, c, run: r3 });
    assert.ok(r3.total > 1 + 1e-9, 'level 3 pays more than the bet: ' + tag3);
    assert.ok(Math.abs(c.played - b.played - r3.bet) < 1e-9, 'a checkpoint 3 cash-out counts its whole bet: ' + tag3);
    assert.ok(Math.abs(c.cp1 - b.cp1) < 1e-9, 'and isn\'t kept apart: ' + tag3);
    assert.ok(Math.abs(c.shown - Math.floor(c.played * 100 + 1e-6) / 100) < 1e-9, 'the row reads what was played: ' + c.text);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
