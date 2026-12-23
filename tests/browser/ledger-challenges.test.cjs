// The demo's money adds up on the Challenges tab too: a duel, a special level and a daily pot attempt each take their
// stake from the balance and count it as wagered, pay what their history row says (a pot attempt pays nothing until
// the pot closes) and count that as returned. The specials are opened first with a save that has bet enough in
// regular runs. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

// a player who has bet 5 SOL in regular runs, so the specials are open (seeded on the first load only)
const SEED = `if (!localStorage.getItem('soldunk.prefs')) { localStorage.setItem('soldunk.prefs', '{"tour":1,"di":0,"bet":0.1}'); localStorage.setItem('soldunk.stats', '{"runs":20,"wagered":5,"returned":4,"runPlayed":5,"best":1,"history":[]}'); }`;
const snap = (page) => page.evaluate(() => { const s = __solDunk.stats; return { bal: __solDunk.bal(), runs: s.runs, wagered: s.wagered, returned: s.returned, n: s.history.length, h: s.history[0] || null }; });
const done = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('arming'); }, null, { timeout: 240000, polling: 250 });
const toChallenges = async (page) => {
  if (await page.evaluate(() => __solDunk.phase()) !== 'lobby') { await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }); }
  await page.click('#tabbar [data-tab="challenges"]');
};

async function play(page, sel, mode) {
  await toChallenges(page);
  await page.waitForSelector(sel, { state: 'visible', timeout: 15000 });
  const a = await snap(page);
  // what the card says a win pays: a special's row reads "Win X SOL" beside its Play key
  const shown = await page.evaluate((q) => { const b = document.querySelector(q); const w = b && b.closest('.spr') && b.closest('.spr').querySelector('.spr-win b'); return w ? w.textContent : null; }, sel);
  await page.click(sel);
  await page.waitForFunction((m) => __solDunk.phase() === 'ready' && __solDunk.mode() === m, mode, { timeout: 15000 });
  const stake = await page.evaluate(() => __solDunk.run.bet), prize = await page.evaluate(() => __solDunk.run.prize), mid = await snap(page);
  await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
  await done(page);
  await page.evaluate(() => __solDunk.autoplay(null));
  await page.waitForTimeout(400);
  return { a, mid, b: await snap(page), stake, shown, prize };
}

function adds(what, { a, mid, b, stake }, kind) { // the row's money, whatever the mode
  const tag = what + ' ' + JSON.stringify({ a: { ...a, h: undefined }, mid: { ...mid, h: undefined }, b: { ...b, h: undefined }, row: b.h, stake });
  assert.ok(stake > 0, 'a stake: ' + tag);
  assert.ok(Math.abs(a.bal - mid.bal - stake) < 1e-9, 'starting takes the stake from the balance: ' + tag);
  assert.ok(Math.abs(mid.wagered - a.wagered - stake) < 1e-9 && mid.runs === a.runs + 1, 'and counts it as wagered, one run more: ' + tag);
  assert.equal(b.n, a.n + 1, 'one history row more: ' + tag);
  assert.equal(b.h.kind, kind, 'the row is a ' + kind + ': ' + tag);
  assert.ok(Math.abs(b.h.bet - stake) < 1e-9, 'with the stake: ' + tag);
  const payout = b.h.payout;
  assert.ok(Number.isFinite(payout) && payout >= 0, 'and a payout: ' + tag);
  assert.ok(Math.abs(b.bal - a.bal - (payout - stake)) < 1e-9, 'the balance moved by payout − stake: ' + tag);
  assert.ok(Math.abs(b.returned - a.returned - payout) < 1e-9, 'returned grew by the payout: ' + tag);
  assert.ok(Math.abs(b.wagered - mid.wagered) < 1e-9 && b.runs === mid.runs, 'nothing more counted as wagered at the end: ' + tag);
  return b.h;
}

test('demo ledger on Challenges: a duel, a special and a pot attempt each take their stake and pay what their row says', { skip, timeout: 600000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, SEED);
  try {
    const d = adds('duel', await play(page, '#chDuel', 'duel'), 'duel');
    if (d.result === 'won') assert.ok(d.payout > d.bet, 'a won duel pays more than its stake');
    else if (d.result === 'lost') assert.equal(d.payout, 0, 'a lost duel pays nothing');

    const sp = await play(page, '#chSpPlay0', 'special'), s = adds('special', sp, 'special');
    assert.ok(s.result === 'won' ? s.payout > s.bet : s.payout === 0, 'a special pays its prize when cleared and nothing when missed ' + JSON.stringify(s));
    // the prize it plays for is the one its row showed, and a clear pays exactly that
    const tagS = JSON.stringify({ shown: sp.shown, prize: sp.prize, row: s });
    assert.ok(sp.shown != null && Math.abs(parseFloat(sp.shown) - sp.prize) < 0.00005 + 1e-9, 'the run plays for the prize its row showed: ' + tagS);
    if (s.result === 'won') assert.ok(Math.abs(s.payout - sp.prize) < 1e-9, 'a cleared special pays exactly its prize: ' + tagS);

    const now = new Date();
    if (!((now.getUTCHours() === 23 && now.getUTCMinutes() >= 30) || (now.getUTCHours() === 0 && now.getUTCMinutes() < 2))) { // the pot stops taking attempts just before midnight UTC and closes just after
      const p = adds('pot attempt', await play(page, '#chPot', 'pot'), 'pot');
      assert.equal(p.payout, 0, 'a pot attempt pays nothing until the pot closes');
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
