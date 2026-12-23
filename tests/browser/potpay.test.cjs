// The daily pot's payout counts in the Stats totals. A pot entry counts as wagered when it's flown, and its history row
// pays nothing, because the pot pays at its close. Before Dec 23 the demo put a winner's share in the balance but never
// in stats.returned, so a pot winner's Return and Net SOL tiles read as if every entry had been lost. Now the first
// time the device sees the closed pot, its payout goes into the totals: once, not again after a reload. Demo only, with
// the demo's "Close this pot now".
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const PREFS = `if (!localStorage.getItem('soldunk.prefs')) localStorage.setItem('soldunk.prefs', '{"tour":1}');`;
const snap = (page) => page.evaluate(() => { const s = __solDunk.stats; return { bal: __solDunk.bal(), wagered: s.wagered, returned: s.returned, runs: s.runs, n: s.history.length }; });
const near = (a, b) => Math.abs(a - b) < 1e-9;
const toChallenges = async (page) => {
  if (await page.evaluate(() => __solDunk.phase()) !== 'lobby') { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); }
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chPot', { state: 'visible', timeout: 15000 });
};
// one pot attempt flown by the perfect bot
async function attempt(page) {
  await toChallenges(page);
  await page.click('#chPot');
  await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide'); }, null, { timeout: 240000, polling: 250 });
  await page.evaluate(() => __solDunk.autoplay(null));
  await page.waitForTimeout(600);
}
// the pot takes no attempt in its last minutes and closes just after midnight UTC: wait that out
const potWait = () => { const t = Date.now() % 864e5, from = 864e5 - 10 * 60000, to = 2 * 60000; return t >= from ? 864e5 - t + to : t < to ? to - t : 0; };

test('daily pot: a winning share goes into the balance and the Stats totals at the close, once', { skip, timeout: 1500000 }, async () => {
  if (potWait() > 0) await new Promise((r) => setTimeout(r, potWait()));
  const { ctx, page, errors } = await open(PHONE, PREFS);
  try {
    let won = 0, tag = '';
    // fly until in the top three, then close; the close counts the whole day's field, so try another pot if that drops us
    for (let pot = 0; pot < 3 && !(won > 0); pot++) {
      for (let k = 0; k < 4; k++) {
        await attempt(page);
        const me = await page.evaluate(() => __solDunk.pot().me);
        if (me && me.place && me.place <= 3) break;
      }
      await toChallenges(page);
      await page.click('.cc-open[data-page="pot"]');
      await page.waitForSelector('#pgBody #potClose', { timeout: 10000 });
      const key = await page.evaluate(() => __solDunk.pot().key), a = await snap(page);
      await page.click('#pgBody #potClose');
      await page.waitForFunction((k) => { const p = __solDunk.pot(); return p && p.last && p.last.key === k && p.key !== k; }, key, { timeout: 30000 });
      await page.waitForTimeout(1200); // the lobby's pot check sees the closed pot and says how it went
      const b = await snap(page), last = await page.evaluate(() => __solDunk.pot().last);
      won = (last.me && last.me.won) || 0;
      tag = JSON.stringify({ pot, a, b, me: last.me, results: last.results });
      assert.ok(last.me, 'the pot that closed had our entries: ' + tag);
      assert.ok(near(b.bal - a.bal, won), 'the balance grows by the share the results give us: ' + tag);
      assert.ok(near(b.returned - a.returned, won), 'and so does the Stats total returned: ' + tag);
      assert.ok(near(b.wagered, a.wagered) && b.runs === a.runs && b.n === a.n, 'the close wagers nothing and adds no run: ' + tag);
      if (last.me.place && last.me.place <= 3 && last.results.length >= last.me.place) assert.ok(won > 0, 'a top-three place pays a share: ' + tag);
      await page.click('#pgBack').catch(() => page.keyboard.press('Escape'));
      await page.waitForTimeout(400);
    }
    assert.ok(won > 0, 'a pot was won within three pots: ' + tag);

    // a reload: the payout is counted once, not again when the closed pot is seen on the next visit. Chromium on file://
    // can lose writes made just before a reload, so the save rides along in window.name (as dunk.test does)
    const before = await snap(page);
    await page.waitForFunction((r) => { try { return Math.abs(JSON.parse(localStorage.getItem('soldunk.stats')).returned - r) < 1e-9; } catch (e) { return false; } }, before.returned, { timeout: 5000 });
    await page.evaluate(() => { const o = {}; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith('soldunk.')) o[k] = localStorage.getItem(k); } window.name = 'soldunk.potpay=' + JSON.stringify(o); });
    await ctx.addInitScript(() => { if (window.name.startsWith('soldunk.potpay=')) { const o = JSON.parse(window.name.slice(15)); for (const k of Object.keys(o)) localStorage.setItem(k, o[k]); window.name = ''; } });
    await page.reload();
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await toChallenges(page);
    await page.waitForTimeout(2500);
    const after = await snap(page);
    assert.ok(near(after.returned, before.returned) && near(after.bal, before.bal), 'nothing is counted twice after a reload: ' + JSON.stringify({ before, after }));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
