// Demo claims pay what they show, once. Easy runs cashed out at checkpoint 3 earn mission SOL, a level up's rakeback
// and trophy SOL; none of it touches the balance until it's claimed. Then a tap on each Claim key (a mission on the
// Missions tab, rakeback on Profile, a trophy on the Trophies page) adds exactly that reward to the balance and to its
// Stats total, near what the key said, and nothing else moves: no run, no bet. After a reload the claims are still
// claimed, the balance is the same, and nothing can be claimed a second time. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, playRun } = require('./lib.cjs');

test.before(launch);
test.after(close);

const PREFS = `if (!localStorage.getItem('soldunk.prefs')) localStorage.setItem('soldunk.prefs', '{"tour":1,"di":0,"bet":0.5}');`;
// what this test watches: the balance, the totals that only a run moves, and each claim's own total
const snap = (page) => page.evaluate(() => {
  const s = __solDunk.stats, m = __solDunk.missions(), rb = __solDunk.rakeback(), tr = __solDunk.trophies();
  const ready = [].concat(m.all.day.map((x) => ['day', x]), m.all.week.map((x) => ['week', x])).filter(([, x]) => x.ready && !x.claimed).map(([w, x]) => ({ w, i: x.i, reward: x.reward }));
  return { bal: __solDunk.bal(), runs: s.runs, wagered: s.wagered, returned: s.returned, n: s.history.length,
    missionSol: s.missionSol || 0, rakeback: s.rakeback || 0, trophySol: s.trophySol || 0,
    msReady: m.readyAll || 0, ready, rbReady: rb.ready || 0, rbPaid: rb.paid || 0,
    trCan: tr.list.filter((x) => x.can).map((x) => ({ id: x.id, reward: x.reward })), trClaimed: tr.claimed || 0 };
});
const near = (a, b) => Math.abs(a - b) < 1e-9;
// a Claim key's amount, as text, against what was paid: four decimals, or two significant digits when that's smaller
const shownOk = (txt, x) => { const v = parseFloat(String(txt).replace(/[^0-9.]/g, '')); return Math.abs(v - x) <= Math.max(0.00005, 0.05 * x) + 1e-9; };
const sameRuns = (a, b, tag) => {
  assert.equal(b.runs, a.runs, 'no run counted: ' + tag);
  assert.ok(near(b.wagered, a.wagered) && near(b.returned, a.returned) && b.n === a.n, 'no bet and no payout added: ' + tag);
};
const tab = async (page, t) => { await page.click(`#tabbar [data-tab=${t}]`); await page.waitForTimeout(500); };

test('demo claims: mission, rakeback and trophy SOL each pay what their Claim key shows, once, and nothing else moves', { skip, timeout: 900000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, PREFS);
  try {
    // earn: Easy runs with the perfect bot, cashed out at checkpoint 3. Easy's levels 1 and 2 pay 1x a ring, so a cash-out
    // at checkpoint 1 or 2 returns just the bet and, by design, counts as no play: no mission, rakeback or trophy SOL.
    const s0 = await snap(page);
    assert.ok(near(s0.msReady, 0) && near(s0.rbReady, 0) && s0.trCan.length === 0, 'a fresh player has nothing to claim: ' + JSON.stringify(s0));
    let k = 0, last = s0;
    for (; k < 12; k++) {
      const a = await snap(page), r = await playRun(page, 0, 'perfect', 3), b = await snap(page), payout = b.returned - a.returned;
      assert.ok(near(b.bal - a.bal, payout - r.run.bet), 'a run moves the balance by payout − bet only, whatever it earned: ' + JSON.stringify({ a, b, r }));
      assert.ok(near(b.missionSol, a.missionSol) && near(b.rakeback, a.rakeback) && near(b.trophySol, a.trophySol), 'nothing is claimed by a run');
      await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
      last = b;
      if (b.ready.length && b.rbReady > 0 && b.trCan.length) break;
    }
    assert.ok(last.ready.length && last.rbReady > 0 && last.trCan.length, 'after ' + (k + 1) + ' runs there is mission, rakeback and trophy SOL to claim: ' + JSON.stringify(last));
    console.log('to claim after', k + 1, 'runs:', JSON.stringify({ missions: last.ready, rakeback: last.rbReady, trophies: last.trCan }));

    // mission SOL on the Missions tab: a ready mission of the open round has its own Claim key; once all three of a
    // round are done the card shows the next round, and the "Unclaimed mission SOL" ticket claims everything ready
    await tab(page, 'missions');
    await page.waitForTimeout(600);
    let m = null;
    for (const x of last.ready) if (await page.locator(`[data-mclaim="${x.w}:${x.i}"]`).count()) { m = x; break; }
    const key = m ? page.locator(`[data-mclaim="${m.w}:${m.i}"]`) : page.locator('#msEarlier');
    await key.waitFor({ timeout: 10000 });
    const mShown = await (m ? key.textContent() : key.locator('em').textContent());
    let a = await snap(page);
    const mPay = m ? m.reward : a.msReady, mGone = m ? [m] : a.ready;
    await key.click(); await page.waitForTimeout(1200);
    let b = await snap(page), tag = JSON.stringify({ m, mShown, a, b });
    assert.ok(mPay > 0, 'there was mission SOL to claim: ' + tag);
    assert.ok(near(b.bal - a.bal, mPay), 'the balance grows by the mission SOL claimed: ' + tag);
    assert.ok(near(b.missionSol - a.missionSol, mPay), 'and so does the mission SOL total: ' + tag);
    assert.ok(near(a.msReady - b.msReady, mPay), 'what\'s ready to claim drops by it: ' + tag);
    assert.ok(!b.ready.some((x) => mGone.some((y) => y.w === x.w && y.i === x.i)), 'the missions claimed read as claimed: ' + tag);
    assert.ok(shownOk(mShown, mPay), 'the key showed the amount: ' + tag);
    sameRuns(a, b, 'mission claim');
    assert.ok(near(b.rbReady, a.rbReady) && near(b.trophySol, a.trophySol), 'the other rewards wait: ' + tag);

    // rakeback's Claim key on Profile
    await tab(page, 'profile');
    await page.locator('#rbBtn').waitFor({ timeout: 10000 });
    const rShown = await page.locator('.rake .rk-t .num').textContent();
    a = await snap(page);
    await page.click('#rbBtn'); await page.waitForTimeout(1200);
    b = await snap(page); tag = JSON.stringify({ rShown, a, b });
    assert.ok(near(b.bal - a.bal, a.rbReady), 'the balance grows by the rakeback that was ready: ' + tag);
    assert.ok(near(b.rakeback - a.rakeback, a.rbReady) && near(b.rbPaid - a.rbPaid, a.rbReady), 'the rakeback totals grow by it: ' + tag);
    assert.ok(near(b.rbReady, 0), 'nothing is left ready: ' + tag);
    assert.ok(shownOk(rShown, a.rbReady), 'Profile showed the amount: ' + tag);
    sameRuns(a, b, 'rakeback claim');

    // a trophy's Claim key on the Trophies page
    await page.click('.menu-list button:has-text("Trophies")');
    const t = a.trCan[0], tkey = page.locator(`#pgBody [data-claim="${t.id}"]`);
    await tkey.waitFor({ timeout: 10000 });
    const tShown = await tkey.textContent();
    a = await snap(page);
    await tkey.click(); await page.waitForTimeout(1500);
    b = await snap(page); tag = JSON.stringify({ t, tShown, a, b });
    assert.ok(near(b.bal - a.bal, t.reward), 'the balance grows by the trophy\'s SOL: ' + tag);
    assert.ok(near(b.trophySol - a.trophySol, t.reward) && near(b.trClaimed - a.trClaimed, t.reward), 'the trophy totals grow by it: ' + tag);
    assert.ok(!b.trCan.some((x) => x.id === t.id), 'the trophy can\'t be claimed again: ' + tag);
    assert.ok(shownOk(tShown, t.reward), 'the key showed the reward: ' + tag);
    sameRuns(a, b, 'trophy claim');
    assert.equal(await page.locator(`#pgBody [data-claim="${t.id}"]`).count(), 0, 'its Claim key is gone');

    // a reload keeps it all. Chromium on file:// can lose writes made just before a reload, so the saved values ride
    // along in window.name and go back before the game starts (as dunk.test does).
    const before = await snap(page);
    await page.waitForFunction((bal) => Math.abs(parseFloat(localStorage.getItem('soldunk.balance')) - bal) < 1e-9, before.bal, { timeout: 5000 });
    await page.evaluate(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('soldunk.')) o[k] = localStorage.getItem(k); } window.name = 'soldunk.claims=' + JSON.stringify(o); });
    await ctx.addInitScript(() => { if (window.name.startsWith('soldunk.claims=')) { const o = JSON.parse(window.name.slice(15)); for (const k of Object.keys(o)) localStorage.setItem(k, o[k]); window.name = ''; } });
    await page.reload();
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    const after = await snap(page); tag = JSON.stringify({ before, after });
    assert.ok(near(after.bal, before.bal), 'the balance is kept: ' + tag);
    assert.ok(near(after.missionSol, before.missionSol) && near(after.rakeback, before.rakeback) && near(after.trophySol, before.trophySol), 'the claim totals are kept: ' + tag);
    assert.ok(!after.ready.some((x) => mGone.some((y) => y.w === x.w && y.i === x.i)) && near(after.rbReady, 0) && !after.trCan.some((x) => x.id === t.id), 'nothing claimed comes back to claim: ' + tag);
    sameRuns(before, after, 'reload');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
