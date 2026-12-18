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

// The player card's best moments (ideas round 51, b391514): "Best streak N" from 2 in a row, "Most rings N" from 1.
// An edited save (markup, text, a list, a negative) shows neither and puts nothing on the page.
test('player card: best streak and most rings show only real counts, and an edited save adds nothing', { skip, timeout: 90000 }, async () => {
  const card = async (stats, tot) => {
    const { ctx, page, errors } = await open(PHONE, seed(Object.assign({ runs: 5 }, stats), { tot }));
    try {
      await page.click('#tabbar [data-tab="profile"]');
      await page.waitForSelector('.pcard .pname', { timeout: 5000 });
      const r = await page.evaluate(() => { const b = document.querySelector('.pcard .pbest'); return { best: b ? b.textContent.trim() : null, injected: document.querySelectorAll('#pwned, .pcard img').length }; });
      assert.deepEqual(errors, []);
      return r;
    } finally { await ctx.close(); }
  };
  const M = '<img src=x id=pwned>';
  assert.deepEqual(await card({ ringRun: M }, { streak: M }), { best: null, injected: 0 }, 'markup');
  assert.deepEqual(await card({ ringRun: [M] }, { streak: { n: 9 } }), { best: null, injected: 0 }, 'a list and an object');
  assert.deepEqual(await card({ ringRun: -4 }, { streak: -9 }), { best: null, injected: 0 }, 'negatives');
  assert.deepEqual(await card({ ringRun: 0 }, { streak: 1 }), { best: null, injected: 0 }, 'one swish is no streak, no rings is no record');
  assert.deepEqual(await card({ ringRun: 4 }, { streak: 1 }), { best: 'Most rings 4', injected: 0 });
  assert.deepEqual(await card({ ringRun: 0 }, { streak: 2 }), { best: 'Best streak 2', injected: 0 });
});

// Stats' milestones line names the best day (stats.bday). A damaged save's day is left out rather than shown as
// "Invalid Date" or as another day (0170390); a real one is named.
test('stats: a damaged best-day date is left out, a real one is named', { skip, timeout: 90000 }, async () => {
  const line = async (bday) => {
    const { ctx, page, errors } = await open(PHONE, seed({ runs: 9, hoops: 140, swishes: 40, bday }));
    try {
      await page.click('#tabbar [data-tab="profile"]');
      await page.click('.menu-list button:has-text("Stats")');
      await page.waitForSelector('.mile-l', { timeout: 5000 });
      const r = await page.evaluate(() => { const t = document.getElementById('pgBody').innerText, m = /Your best day was [^.]*\./.exec(t); return { day: m ? m[0] : null, invalid: /Invalid Date/.test(t), injected: document.querySelectorAll('#pwned').length }; });
      assert.deepEqual(errors, []);
      return r;
    } finally { await ctx.close(); }
  };
  for (const d of ['2026-13-45', '2026-02-30', '<img src=x id=pwned>', 20261215, null]) assert.deepEqual(await line([d, 30]), { day: null, invalid: false, injected: 0 }, String(d));
  const d = day(2), dn = new Date(d + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  assert.deepEqual(await line([d, 30]), { day: 'Your best day was ' + dn + ', with 30 rings.', invalid: false, injected: 0 });
});

// Stats' "Today: N runs" line (stats.dayRun = [day, best rings, runs]). A damaged count is left out rather than shown
// as "Today: Infinity runs" (83d9cd6); a sound one reads in whole numbers. Raw JSON: 1e999 reads back as Infinity.
test('stats: a damaged count of today\'s runs is left out, a sound one is shown', { skip, timeout: 90000 }, async () => {
  const today = new Date().toISOString().slice(0, 10);
  const line = async (dayRun) => {
    const raw = `{"runs":9,"hoops":140,"swishes":40,"dayRun":${dayRun}}`;
    const { ctx, page, errors } = await open(PHONE, `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.stats', ${JSON.stringify(raw)});`);
    try {
      await page.click('#tabbar [data-tab="profile"]');
      await page.click('.menu-list button:has-text("Stats")');
      await page.waitForSelector('.mile-l', { timeout: 5000 });
      const r = await page.evaluate(() => { const t = document.getElementById('pgBody').innerText, m = /Today: [^.]*\./.exec(t); return { today: m ? m[0] : null, bad: /Infinity|NaN|undefined/.test(t) }; });
      assert.deepEqual(errors, []);
      return r;
    } finally { await ctx.close(); }
  };
  for (const dr of [`["${today}",4,1e999]`, `["${today}",1e999,3]`, `["${today}","x",3]`, `["${today}",4,"x"]`, `["${today}",4,0]`, `["2001-01-01",4,3]`])
    assert.deepEqual(await line(dr), { today: null, bad: false }, dr);
  assert.deepEqual(await line(`["${today}",4,3]`), { today: 'Today: 3 runs, the best with 4 rings.', bad: false });
  // Round 80: today's longest streak, once it's 3 or more; a damaged or small one is left out
  assert.deepEqual(await line(`["${today}",4,3,7]`), { today: 'Today: 3 runs, the best with 4 rings, the longest streak 7 in a row.', bad: false });
  for (const st of ['2', '"x"', '1e999']) assert.deepEqual(await line(`["${today}",4,3,${st}]`), { today: 'Today: 3 runs, the best with 4 rings.', bad: false }, st);
  assert.deepEqual(await line(`["${today}",4.7,2.9]`), { today: 'Today: 2 runs, the best with 4 rings.', bad: false }, 'whole numbers only');
});
