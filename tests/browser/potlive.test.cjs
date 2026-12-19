// The daily pot's board is live while the pot is open (fun round 61, Nick: "i want the leaders exact score too"), in the
// demo as on the server: everyone sees the board with exact scores, the leader's score and their own place, the HUD
// says your place and the points to the next place up, and the result line does the same. Closing the pot (the demo's
// "Close this pot now") shows the results (a flight within 5 points of 1st or the top three says how short it came,
// fun round 62), and the next pot opens with its board live too.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const toChallenges = async (page) => {
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chPot', { state: 'visible', timeout: 15000 });
};
const over = (page) => page.waitForFunction(() => { const r = document.getElementById('result'); return __solDunk.phase() === 'over' && r && !r.classList.contains('hide') && !r.classList.contains('armed'); }, null, { timeout: 180000 });
const ORD = '\\d+(st|nd|rd|th)';
const PTS = '\\d+ points?';
// the board as the view gives it: best first, and the leader is the top of it
const liveView = (v) => {
  assert.ok(!v.sealed, 'the open pot is not sealed');
  if (!v.entrants) return;
  assert.ok(v.board.length > 0 && v.marks.length > 0, 'the board and the marks show while the pot is open');
  assert.ok(v.leader && v.leader.score === v.board[0].score && v.leader.rings === v.board[0].rings, 'the leader\'s exact score shows: ' + JSON.stringify([v.leader, v.board[0]]));
  assert.ok(v.board.every((x, i, l) => i === 0 || l[i - 1].score >= x.score), 'the board is best first');
};

test('daily pot: the board is live, with the leader\'s score, your place and the points to the next place', { skip, timeout: 300000 }, async () => {
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 30) return; // the pot stops taking attempts just before midnight UTC
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    liveView(await page.evaluate(() => __solDunk.pot()));

    // first attempt: before the first ring the HUD gives the leader's score (or says you're first on the board)
    await page.click('#chPot');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
    const a = await page.evaluate(() => ({ others: __solDunk.run.others.map((o) => o.score), hud: document.getElementById('hudPot').textContent }));
    if (a.others.length) assert.equal(a.hud, 'Leader: ' + Math.max(...a.others) + (Math.max(...a.others) === 1 ? ' point' : ' points'));
    else assert.equal(a.hud, 'First on the board');
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await over(page);
    await page.evaluate(() => __solDunk.autoplay(null));
    const r = await page.evaluate(() => ({ sub: document.getElementById('resSub').textContent, hud: document.getElementById('hudPot').textContent, rings: __solDunk.run.hoops, v: __solDunk.pot() }));
    liveView(r.v);
    assert.ok(r.v.me && r.v.me.best && r.v.me.place >= 1, 'your own place shows while the pot is open: ' + JSON.stringify(r.v.me));
    const pl = r.v.me.place;
    if (pl === 1) assert.match(r.sub, /^1st place on today’s board( · |, up \d+$)|still leads$/, r.sub);
    else assert.match(r.sub, new RegExp('^(' + ORD + ' place(, up \\d+)?|Your best is ' + ORD + ')( · ' + PTS + ' (to ' + ORD + '|short of (' + ORD + '|the top three)))?$'), r.sub);
    if (r.rings > 0) assert.match(r.hud, new RegExp('^(' + ORD + ' place|' + ORD + ' · \\d+ to ' + ORD + ')$'), 'the HUD says your place and the gap: ' + r.hud);

    // the pot page: the board, your place and how far the next place is
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await toChallenges(page);
    await page.click('.cc-open[data-page="pot"]');
    await page.waitForSelector('#pgBody #potClose', { timeout: 10000 });
    const body = await page.textContent('#pgBody');
    assert.match(body, /Today’s board/);
    assert.match(body, new RegExp(ORD + ' place · ' + PTS));
    assert.match(body, /The board is live/);
    if (pl > 3) assert.match(body, new RegExp(PTS + ' more puts you in the top three and a share of the pot\\.'));
    else if (pl > 1) assert.match(body, new RegExp(PTS + ' more takes ' + ORD + '\\.'));

    // close it now (demo): the results show, and the next pot's board is live as well
    await page.click('#potClose');
    await page.waitForFunction(() => { const p = __solDunk.pot(); return p && p.last && p.last.results && p.last.results.length > 0; }, null, { timeout: 15000 });
    const c = await page.evaluate(() => __solDunk.pot());
    assert.ok(c.last.results[0].place === 1 && c.last.results.every((x, i, l) => i === 0 || l[i - 1].score >= x.score), 'the closed pot\'s board, best first');
    liveView(c);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Fun round 63: someone passing you while you hold a paying place on today's pot says so once, back in the lobby, with
// your new place and how far back it is. The save says you were 1st; a novice flight then places lower.
test('daily pot: being passed in the top three says where you stand now', { skip, timeout: 300000 }, async () => {
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 30) return; // the pot stops taking attempts just before midnight UTC
  const key = now.toISOString().slice(0, 10);
  const { ctx, page, errors } = await open(PHONE, `localStorage.setItem('soldunk.prefs', '{"tour":1,"potPlace":{"key":"${key}","place":1}}');`);
  try {
    await toChallenges(page);
    await page.click('#chPot');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
    await page.evaluate(() => { __solDunk.autoplay('novice'); __solDunk.tap(); });
    await over(page);
    await page.evaluate(() => __solDunk.autoplay(null));
    const pl = await page.evaluate(() => __solDunk.pot().me.place);
    await page.waitForTimeout(400);
    await page.evaluate(() => { window.__toasts = []; const t = document.getElementById('toast'); new MutationObserver(() => window.__toasts.push(t.textContent)).observe(t, { childList: true, subtree: true, characterData: true }); });
    await page.click('#lobbyBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    await page.click('#tabbar [data-tab="play"]');
    await toChallenges(page);
    if (pl > 1) {
      await page.waitForFunction(() => window.__toasts.some((x) => /Passed on today’s pot/.test(x)), null, { timeout: 10000 });
      const t = (await page.evaluate(() => window.__toasts)).find((x) => /Passed on today’s pot/.test(x));
      assert.match(t, new RegExp('^Passed on today’s pot: you’re ' + pl + '(st|nd|rd|th) now(, \\d+ points? off (the top three|\\d+(st|nd|rd|th)))?$'), t);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
