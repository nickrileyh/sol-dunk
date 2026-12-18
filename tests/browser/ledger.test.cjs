// The demo's money adds up, run by run: Easy and Hard, cashed out at checkpoint 1 or 2 or lost. After each run the
// balance moved by exactly payout − bet, the run's history row and the Stats totals (runs, wagered, returned) moved by
// the same amounts, a cash-out paid what its Cash out button said, and a lost run paid nothing. At the end the Stats
// tiles show the run count and the net that the totals give. Mission, rakeback and trophy SOL only arrive when claimed,
// so nothing else moves the balance. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const PREFS = `if (!localStorage.getItem('soldunk.prefs')) localStorage.setItem('soldunk.prefs', '{"tour":1,"di":0,"bet":0.1}');`;
const snap = (page) => page.evaluate(() => { const s = __solDunk.stats; return { bal: __solDunk.bal(), runs: s.runs, wagered: s.wagered, returned: s.returned, n: s.history.length, h: s.history[0] || null }; });
const back = async (page) => { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); };
// tileAmt from src/game.js: four decimals under 10 SOL, two from 10, none from 1,000
const fmtSol = (x) => (Math.round(x * 1e4) / 1e4).toFixed(4);
const fmtAmt = (x) => { const [i, f = ''] = fmtSol(x).split('.'), t = f.replace(/0+$/, ''); return i + '.' + (t.length >= 2 ? t : (t + '00').slice(0, 2)); };
const tileAmt = (x) => x < 10 ? fmtAmt(x) : x < 1000 ? x.toFixed(2) : Math.round(x).toString();

// one run with a bot: cash out at checkpoint `upto` (reading the Cash out button first), or upto 0 to lose on level 1
async function fly(page, di, skill, upto) {
  await page.evaluate((d) => document.querySelector('#diff' + d).click(), di);
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  const bet = await page.evaluate(() => __solDunk.run.bet);
  let shown = null;
  if (upto === 0) await page.evaluate(() => __solDunk.tap()); // one tap and a fall
  else {
    await page.evaluate((s) => { __solDunk.autoplay(s); __solDunk.tap(); }, skill);
    for (let i = 0; i < 1200; i++) {
      const ph = await page.evaluate(() => __solDunk.phase());
      if (ph === 'checkpoint') {
        const lvl = await page.evaluate(() => __solDunk.run.level);
        if (lvl < upto) { await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
        else { await page.waitForTimeout(300); shown = await page.evaluate(() => document.getElementById('cashAmt').textContent); await page.click('#cashBtn'); break; }
      } else if (ph === 'over') break;
      await page.waitForTimeout(100);
    }
  }
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000 });
  await page.waitForTimeout(400);
  await page.evaluate(() => __solDunk.autoplay(null));
  const run = await page.evaluate(() => ({ total: __solDunk.run.total, level: __solDunk.run.level, lost: __solDunk.run.lost }));
  return { bet, shown, run };
}

test('demo ledger: each run moves the balance, its history row and the Stats totals by payout − bet, and the tiles agree', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, PREFS);
  try {
    const plan = [[0, 'perfect', 1, 'Easy, cashed out at checkpoint 1'], [0, 'perfect', 2, 'Easy, cashed out at checkpoint 2'], [0, null, 0, 'Easy, lost on level 1'],
      [1, 'pro', 1, 'Hard, cashed out at checkpoint 1 (or lost)'], [1, null, 0, 'Hard, lost on level 1']];
    let cashed = 0, lost = 0;
    for (const [di, skill, upto, what] of plan) {
      const a = await snap(page), r = await fly(page, di, skill, upto), b = await snap(page);
      const payout = b.h && b.h.payout, tag = what + ' ' + JSON.stringify({ a: { ...a, h: undefined }, b: { ...b, h: undefined }, row: b.h, r });
      assert.equal(b.n, a.n + 1, 'one history row more: ' + tag);
      assert.ok(Math.abs(b.h.bet - r.bet) < 1e-9, 'the row has the run\'s bet: ' + tag);
      assert.equal(b.runs, a.runs + 1, 'one run more: ' + tag);
      assert.ok(Math.abs(b.wagered - a.wagered - r.bet) < 1e-9, 'wagered grows by the bet: ' + tag);
      assert.ok(Math.abs(b.returned - a.returned - payout) < 1e-9, 'returned grows by the payout: ' + tag);
      assert.ok(Math.abs(b.bal - a.bal - (payout - r.bet)) < 1e-9, 'the balance moves by payout − bet: ' + tag);
      if (r.shown != null && !r.run.lost) {
        cashed++;
        assert.equal(b.h.result, 'cashout', 'a cash-out is kept as one: ' + tag);
        assert.ok(Math.abs(payout - r.bet * r.run.total) < 1e-9, 'a cash-out pays bet × the run\'s multiplier: ' + tag);
        assert.ok(Math.abs(payout - parseFloat(r.shown)) < 0.00005 + 1e-9, 'and what the Cash out button said (' + r.shown + '): ' + tag);
        assert.ok(payout >= r.bet - 1e-9, 'a cash-out pays at least the bet: ' + tag);
      } else {
        lost++;
        assert.ok(r.run.lost, 'a run that wasn\'t cashed out was lost: ' + tag);
        assert.equal(payout, 0, 'a lost run pays nothing: ' + tag);
        assert.notEqual(b.h.result, 'cashout', 'and isn\'t kept as a cash-out: ' + tag);
      }
      await back(page);
    }
    assert.ok(cashed >= 2 && lost >= 2, 'the plan cashed out and lost: ' + JSON.stringify({ cashed, lost }));

    // Profile > Stats: the run count and the net the totals give
    const s = await snap(page), net = s.returned - s.wagered;
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.tiles b', { timeout: 5000 });
    const t = await page.evaluate(() => { const ds = [...document.querySelector('.tiles').children]; return ds.map((d) => ({ v: d.querySelector('b').textContent, k: d.querySelector('span').textContent, cls: d.querySelector('b').className })); });
    const tile = (k) => t.find((x) => x.k === k) || assert.fail('no ' + k + ' tile: ' + JSON.stringify(t));
    assert.equal(tile('Runs').v, String(s.runs), 'the Runs tile counts every run');
    const want = Math.abs(net) < 0.00005 ? '0' : (net > 0 ? '+' : '−') + tileAmt(Math.abs(net));
    assert.equal(tile('Net SOL').v, want, 'the Net SOL tile shows returned − wagered ' + JSON.stringify({ net, s }));
    assert.equal(tile('Net SOL').cls, Math.abs(net) < 0.00005 ? '' : net > 0 ? 'pos' : 'neg', 'coloured by its sign');
    assert.equal(tile('Return').v, (s.returned / s.wagered * 100).toFixed(1) + '%', 'the Return tile is returned ÷ wagered');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
