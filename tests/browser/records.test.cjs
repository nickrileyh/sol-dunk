// Stats' Records card says when each record was set (fun round 46, bb0ff69): "Set today" or "Set Nov 5" from
// stats.recAt. A save that is old or edited (a day that doesn't exist like Feb 30, a day ahead of today, markup, a
// number) shows no date and puts nothing on the page; a regular run moves a record's day only when it beats the record.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, playRun } = require('./lib.cjs');

test.before(launch);
test.after(close);

const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const seed = (stats, profile) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.stats', ${JSON.stringify(JSON.stringify(stats))});` + (profile ? ` localStorage.setItem('soldunk.profile', ${JSON.stringify(JSON.stringify(profile))});` : '');
async function records(page) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click('.menu-list button:has-text("Stats")');
  await page.waitForSelector('.recs .rec', { timeout: 5000 });
  return page.evaluate(() => {
    const out = {};
    for (const r of document.querySelectorAll('.recs .rec')) {
      const label = r.querySelector('.rec-t > span').textContent, at = r.querySelector('.rec-at');
      out[label] = { v: r.querySelector('b').textContent, at: at ? at.textContent : '' };
    }
    out.injected = document.querySelectorAll('#pwned, .recs img').length;
    return out;
  });
}

test('records: a saved day that isn\'t a real day before today shows no date, and nothing from it becomes markup', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, seed(
    { runs: 5, best: 2.5, ringRun: 7, deepest: 2, recAt: { s: '2026-02-30', m: '<img src=x id=pwned>', r: day(-3), d: '2025-11-05' } },
    { tot: { streak: 6, swish: 10, perfect: 1, rbest: 6 } }));
  try {
    const r = await records(page);
    assert.equal(r['Longest streak'].at, '', 'Feb 30 is no day: ' + JSON.stringify(r['Longest streak']));
    assert.equal(r['Best cash-out'].at, '', 'markup is no day');
    assert.equal(r['Most rings in a run'].at, '', 'a day ahead of today shows nothing');
    assert.equal(r['Deepest level'].at, 'Set Nov 5', 'a real past day reads as its date: ' + JSON.stringify(r));
    assert.equal(r.injected, 0);
    assert.ok(Object.values(r).every((x) => typeof x !== 'object' || !/Invalid|NaN|undefined/.test(x.at + x.v)), JSON.stringify(r));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('records: a run moves a record\'s day only when it beats the record', { skip, timeout: 180000 }, async (t) => {
  if (new Date().getUTCHours() === 23 && new Date().getUTCMinutes() >= 55) { t.skip('too close to midnight UTC'); return; }
  const { ctx, page, errors } = await open(PHONE, seed({ runs: 5, ringRun: 2, deepest: 1, best: 0, recAt: { r: '2025-11-05', d: '2025-11-05', m: '2025-11-05' } }));
  try {
    await playRun(page, 0, 'good', 1);
    const run = await page.evaluate(() => ({ hoops: __solDunk.run.hoops, level: __solDunk.run.level, total: __solDunk.run.total, lost: __solDunk.run.lost }));
    const at = await page.evaluate(() => JSON.parse(JSON.stringify(__solDunk.stats.recAt)));
    const today = day(0);
    assert.equal(at.r, run.hoops > 2 ? today : '2025-11-05', 'rings ' + JSON.stringify(run));
    assert.equal(at.d, run.level > 1 ? today : '2025-11-05', 'deepest ' + JSON.stringify(run));
    assert.equal(at.m, run.lost ? '2025-11-05' : today, 'a cash-out beats a best of 0; a lost run sets nothing ' + JSON.stringify(run));
    await page.waitForFunction(() => { const r = document.getElementById('result'); return r && !r.classList.contains('arming'); }, null, { timeout: 10000 });
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    const r = await records(page);
    assert.equal(r['Most rings in a run'].at, run.hoops > 2 ? 'Set today' : 'Set Nov 5');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
