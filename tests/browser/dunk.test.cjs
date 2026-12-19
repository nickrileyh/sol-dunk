// The Daily Dunk: one free course a UTC day, the same for everyone. The first try of the day counts (once the ball
// reaches a ring) and keeps a day streak; later tries are free and change nothing. Nothing is bet, paid or earned.
// A challenge link carries the taps, and the ghost's points come from replaying them, never from the link's word.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, bal } = require('./lib.cjs');

test.before(launch);
test.after(close);

const T = { skip, timeout: 240000 }; // room for a few warm-ups before a counted try
// Every test here is about today's course, and the day turns at midnight UTC: a test that starts in the last 10
// minutes of the day waits for the new one, or its try can land on tomorrow's course (two failed at 00:00 UTC on Dec 19)
test.beforeEach(async () => { const left = 864e5 - (Date.now() % 864e5); if (left < 10 * 60000) await new Promise((r) => setTimeout(r, left + 30000)); }, { timeout: 11 * 60000 });

async function toChallenges(page) {
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chDunk', { state: 'visible', timeout: 10000 });
}
// fly today's Daily Dunk: no bot means one tap and a fall (a warm-up); a bot flies it until the course ends the flight
async function fly(page, skill) {
  // flying again from a result card (a warm-up, then the counted try): back to the lobby and the card first
  if (!(await page.isVisible('#chDunk').catch(() => false))) {
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
  }
  await page.click('#chDunk');
  await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
  await page.evaluate((s) => { __solDunk.autoplay(s); __solDunk.tap(); }, skill || null);
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
  await page.evaluate(() => __solDunk.autoplay(null));
  await page.waitForSelector('#result:not(.hide)', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(300);
  return page.evaluate(() => { const d = __solDunk.dunk(); return { mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best }; });
}
// today's counted try: the autopilot's seed is random, so any flight can fall before ring 1 (a warm-up, not counted);
// fly again, up to 6 goes, and name what each go did if none counts
async function flyCounted(page, first, then) {
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const r = await fly(page, i ? then || first : first);
    if (r.mine) return r;
    seen.push(await page.evaluate(() => ({ title: document.getElementById('resTitle').textContent, warm: !!(__solDunk.run.dk && __solDunk.run.dk.warm) })));
  }
  throw new Error('no counted try ' + JSON.stringify(seen));
}
const money = (page) => page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs, wagered: __solDunk.stats.wagered, returned: __solDunk.stats.returned, xp: __solDunk.profile.xp }));
const code = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const today = () => new Date().toISOString().slice(0, 10);

test('daily dunk: a fall before the first ring is a warm-up, and today\'s try is still to come', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const m0 = await money(page);
    const r = await fly(page);
    assert.equal(r.mine, null, 'the warm-up is not today\'s try');
    assert.equal(r.streak, 0, 'no streak from a warm-up');
    assert.equal(r.days, 0);
    assert.match(await page.textContent('#result'), /Warm-up/);
    assert.deepEqual(await money(page), m0, 'nothing is bet, paid or earned');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('daily dunk: the first flight past a ring counts, and a later try changes nothing', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const m0 = await money(page);
    const a = await fly(page, 'perfect');
    assert.ok(a.mine && a.mine.rings > 0, 'today\'s try is kept: ' + JSON.stringify(a.mine && { rings: a.mine.rings, score: a.mine.score }));
    assert.equal(a.streak, 1, 'day 1 of the streak');
    assert.equal(a.days, 1);
    assert.equal(a.best, a.mine.score);
    // a second try is free: the counted try, the streak and the day count stay as they were
    await page.click('#againBtn'); // Fly again, free
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('novice'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForTimeout(800);
    const b = await page.evaluate(() => { const d = __solDunk.dunk(); return { mine: d.today.mine, streak: d.store.streak, days: d.store.days }; });
    assert.equal(b.mine.score, a.mine.score, 'the counted try keeps its score');
    assert.equal(b.streak, 1);
    assert.equal(b.days, 1);
    assert.deepEqual(await money(page), m0, 'nothing is bet, paid or earned');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('daily dunk: a challenge link\'s points come from its taps, and a bad link is turned away', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    const base = page.url().split('#')[0];
    // no taps: a ghost that falls at once, whatever the link might want to claim
    await page.goto(base + '#beat=' + code({ v: 1, s: 'dailydunk|' + today(), n: '<b>Eve</b>', t: '', score: 999 }));
    await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    await page.waitForFunction(() => !!__solDunk.dunk().beat, null, { timeout: 5000 }).catch(() => {});
    const b = await page.evaluate(() => { const x = __solDunk.dunk().beat; return x && { name: x.name, score: x.flight.score, rings: x.flight.rings }; });
    assert.ok(b, 'the link is taken');
    assert.equal(b.score, 0, 'no taps, no points');
    assert.equal(b.rings, 0);
    assert.ok(!/[<>]/.test(b.name), 'the name carries no markup: ' + b.name);
    assert.ok(!(await page.evaluate(() => location.hash)), 'the link is cleared from the address bar');
    // a course that hasn't opened yet, and taps that aren't one a tick, are refused
    for (const bad of [{ v: 1, s: 'dailydunk|2999-01-01', n: 'Future', t: '' }, { v: 1, s: 'dailydunk|' + today(), n: 'Twice', t: '5.0' }, { v: 2, s: 'dailydunk|' + today(), n: 'V2', t: '' }]) {
      const p = await ctx.newPage(); // a fresh page, so the good challenge above isn't still held
      p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
      await p.goto(base + '#beat=' + code(bad));
      await p.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
      await p.waitForTimeout(300);
      assert.equal(await p.evaluate(() => __solDunk.dunk().beat), null, 'refused: ' + bad.n);
      await p.close();
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 7 of the Daily Dunk (claude/project-thread-1zjya2): a streak of two days or more that ends tonight shows a nudge
// on the card and a dot on the Challenges tab; the card's week row counts the medals won. Waits until that branch merges.
const { waitingFor } = require('../helpers.cjs');
const DD7 = { skip, todo: waitingFor('claude/project-thread-1zjya2', 'src/game.js', 'dunkAtRisk'), timeout: 180000 };
const dayAgo = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
// a saved streak, written once before the game loads (a reload keeps what the game saved since)
// seed the record on the page's first load only: on a reload of a file:// page, Chromium could read the key as missing
// at the moment the init script runs, and the seed then wrote over the saved record (the reload read back the seed)
const seed = (d) => `if (!sessionStorage.getItem('sd.seeded')) { sessionStorage.setItem('sd.seeded', '1'); if (!localStorage.getItem('soldunk.dunk')) localStorage.setItem('soldunk.dunk', ${JSON.stringify(JSON.stringify(d))}); }`;
const cardText = (page) => page.evaluate(() => ((document.querySelector('.cc.dunk') || {}).textContent || '').replace(/\u00a0/g, ' ')); // no-break spaces read as spaces
const toTab = (page, id) => page.evaluate((i) => document.getElementById(i).click(), id);
// The Challenges dot also lights for a new special until it's been seen on the tab. Today's special can arrive while a
// flight is on screen, and then nothing marks it seen; so before reading the dot, see the special on the tab, then go to
// Play, and the dot is down to the Daily Dunk alone.
async function onPlayTab(page) {
  await page.waitForFunction(() => !!__solDunk.special(), null, { timeout: 10000 }).catch(() => {});
  await toChallenges(page);
  await page.waitForFunction(() => { const s = __solDunk.special(); return !s || __solDunk.prefs.specSeen === s.day; }, null, { timeout: 10000 });
  await toTab(page, 'tabPlay');
  await page.waitForTimeout(200);
}
// The dot as the Daily Dunk alone lights it: on the Play tab, with today's special seen. A special can still land
// after the tab was left (a late reply refreshes it), so read again until none is unseen; the reading carries what
// the dot was made of, so a failure says which part lit it.
async function dunkDot(page) {
  let s;
  for (let i = 0; i < 4; i++) {
    await onPlayTab(page);
    s = await page.evaluate(() => { const sp = __solDunk.special(), d = __solDunk.dunk(); return { on: document.getElementById('badgeC').classList.contains('on'), unseen: !!sp && __solDunk.prefs.specSeen !== sp.day, special: sp && sp.day, seen: __solDunk.prefs.specSeen, tab: __solDunk.nav.tab, today: d.today.day, flown: !!d.today.mine, streak: d.store.streak, last: d.store.last }; });
    if (!s.unseen) return s;
  }
  return s;
}

test('daily dunk: a streak that ends tonight shows a nudge and a dot, and flying today clears both', DD7, async () => {
  const y = dayAgo(1), y2 = dayAgo(2), y3 = dayAgo(3);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 3, last: y, best: 40, days: 3, top: 3, saved: '', hist: { [y]: 40, [y2]: 30, [y3]: 20 }, mh: { [y]: 'gold', [y2]: 'silver', [y3]: 'silver' } }));
  try {
    await toChallenges(page); // also marks today's special as seen, so only the Dunk can light the dot
    const t = await cardText(page);
    assert.match(t, /Fly today to keep your 3-day streak/, 'the nudge names the streak');
    assert.doesNotMatch(t, /saver covers yesterday/, 'flown yesterday, so no saver is needed');
    assert.match(t, /Last 7 days · 1 gold, 2 silver/, 'the week row counts the medals, best first');
    const s1 = await dunkDot(page);
    assert.equal(s1.on, true, 'the Challenges tab shows a dot while the streak is at risk: ' + JSON.stringify(s1));
    await toChallenges(page);
    const r = await fly(page, 'perfect');
    assert.ok(r.mine && r.mine.rings > 0, 'a counted flight');
    assert.equal(r.streak, 4, 'the streak goes on');
    // the record must be in storage before the reload: once it shows there, a reload that reads it back older is a
    // storage problem, and a record that never shows there is a save bug in the game (it failed once this way, Dec 11)
    const saved = () => page.evaluate(() => { try { const d = JSON.parse(localStorage.getItem('soldunk.dunk')); return { streak: d.streak, last: d.last, day: d.day, mine: !!d.mine }; } catch (e) { return null; } });
    await page.waitForFunction((t) => { try { const d = JSON.parse(localStorage.getItem('soldunk.dunk')); return d.streak === 4 && d.last === t && !!d.mine; } catch (e) { return false; } }, dayAgo(0), { timeout: 3000 })
      .catch(async () => assert.fail('the counted try was never saved: ' + JSON.stringify(await saved())));
    // Chromium on a file:// page can lose a localStorage write made just before a reload (failed now and then on CI,
    // Dec 11-12: storage after the reload held the seed again). That is the test browser, not the game, so carry the
    // exact saved record across the reload in window.name and put it back before the game boots: the reload then
    // checks that the game reads back what it saved.
    await page.evaluate(() => { window.name = 'soldunk.dunk=' + localStorage.getItem('soldunk.dunk'); });
    await ctx.addInitScript(() => { if (window.name.startsWith('soldunk.dunk=')) { localStorage.setItem('soldunk.dunk', window.name.slice(13)); window.name = ''; } });
    await page.reload();
    await page.waitForFunction(() => typeof __solDunk !== 'undefined' && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
    const back = await page.evaluate(() => { const d = __solDunk.dunk(); return { streak: d.store.streak, last: d.store.last, flown: !!d.today.mine }; });
    assert.deepEqual(back, { streak: 4, last: dayAgo(0), flown: true }, 'the record read back after the reload (in storage: ' + JSON.stringify(await saved()) + ')');
    const s2 = await dunkDot(page);
    assert.equal(s2.on, false, 'no dot once today is flown: ' + JSON.stringify(s2));
    await toChallenges(page);
    assert.doesNotMatch(await cardText(page), /Fly today to keep/, 'no nudge once today is flown');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('daily dunk: a missed day the saver covers still nudges, and a one-day or broken streak does not', DD7, async () => {
  const cases = [
    { name: 'missed yesterday, saver ready', d: { streak: 2, last: dayAgo(2), saved: '' }, nudge: /Fly today to keep your 2-day streak \(your saver covers yesterday\)/ },
    { name: 'one day only', d: { streak: 1, last: dayAgo(1), saved: '' }, nudge: null },
    { name: 'missed yesterday, saver used', d: { streak: 5, last: dayAgo(2), saved: dayAgo(3) }, nudge: null },
    { name: 'missed two days', d: { streak: 6, last: dayAgo(3), saved: '' }, nudge: null }
  ];
  for (const c of cases) {
    const { ctx, page, errors } = await open(PHONE, seed(Object.assign({ day: c.d.last, mine: null, best: 10, days: c.d.streak, top: c.d.streak, hist: { [c.d.last]: 10 } }, c.d)));
    try {
      await toChallenges(page);
      const t = await cardText(page);
      if (c.nudge) assert.match(t, c.nudge, c.name); else assert.doesNotMatch(t, /Fly today to keep/, c.name);
      const s = await dunkDot(page);
      assert.equal(s.on, !!c.nudge, c.name + ': dot ' + JSON.stringify(s));
      assert.deepEqual(errors, [], c.name);
    } finally { await ctx.close(); }
  }
});

// Round 8 (the speed work on claude/project-thread-9309no): the Daily Dunk's share picture is drawn once the result card
// has settled, not during its fade-in, and the Challenges tab skips redraws that change nothing. Waits until it merges.
const SPEED8 = (text) => ({ skip, todo: waitingFor('claude/project-thread-9309no', 'src/game.js', text), timeout: 180000 });

test('daily dunk: the share picture is ready a moment after a counted flight, and a quick second flight never gets it', SPEED8('run.picT'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const r = await fly(page, 'perfect');
    assert.ok(r.mine && r.mine.rings > 0, 'a counted flight');
    await page.waitForFunction(() => !!__solDunk.run.pic, null, { timeout: 8000 });
    const pic = await page.evaluate(() => { const f = __solDunk.run.pic; return { name: f.name, type: f.type, size: f.size }; });
    assert.match(pic.name, /^daily-dunk-\d+\.png$/);
    assert.equal(pic.type, 'image/png');
    assert.ok(pic.size > 2000, 'a real picture, ' + pic.size + ' bytes');
    // fly again the moment the card's buttons go live, before the picture's timer is due, and hold the new flight at
    // its start: the first flight's picture must not land on it
    await page.evaluate(() => { __solDunk.run.pic = null; });
    await page.click('#againBtn').catch(() => {}); // the counted card: Fly again (free)
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.tap(); }); // one flap, then a fall: a free try with no share
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000 });
    await page.evaluate(() => new Promise((res) => {
      const el = document.getElementById('result');
      const go = () => { if (!el.classList.contains('hide') && !el.classList.contains('arming')) { mo.disconnect(); document.getElementById('againBtn').click(); res(); } };
      const mo = new MutationObserver(go); mo.observe(el, { attributes: true, attributeFilter: ['class'] }); go();
    }));
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => __solDunk.run.pic), null, 'no picture on a flight that has not flown');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('challenges: after every answer is in, the tab still works and shows today\'s try once it is flown', SPEED8('body._html === html'), async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    await page.waitForTimeout(2500); // the special, duel and pot answer and redraw (or now skip the redraw)
    await page.waitForFunction(() => { const s = __solDunk.special(); return !s || __solDunk.prefs.specSeen === s.day; }, null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => document.getElementById('badgeC').classList.contains('on')), false, 'today\'s special marked seen');
    await toTab(page, 'tabPlay');
    await toChallenges(page);
    await page.waitForTimeout(800);
    const r = await fly(page, 'perfect'); // the Fly button on a kept page still starts a flight
    assert.ok(r.mine && r.mine.rings > 0);
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    await page.waitForFunction(() => /Today’s try/.test((document.querySelector('.cc.dunk') || {}).textContent || ''), null, { timeout: 5000 });
    assert.ok(await page.$('#chDunkShare'), 'the Share button is on the card');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 9: the Daily Dunk card's sketch of today's course and yesterday's result (on main since 2ce0dcd)
test('daily dunk: the card sketches today\'s rings, names yesterday\'s result, and marks where today\'s try went out', T, async () => {
  const y = dayAgo(1);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 31, days: 1, top: 1, saved: '', hist: { [y]: 31 }, mh: { [y]: 'gold' } }));
  try {
    await toChallenges(page);
    assert.match(await cardText(page), /Yesterday: 31 points, gold medal\./, 'yesterday\'s counted try');
    const cap = () => page.evaluate(() => { const c = document.getElementById('ddCourse'), k = document.querySelector('.dd-cap'); return c && { w: c.width, h: c.height, cap: k ? k.textContent : '' }; });
    await page.waitForFunction(() => { const c = document.getElementById('ddCourse'); return c && c.width > 0; }, null, { timeout: 5000 });
    const a = await cap();
    assert.ok(a.w > 100 && a.h > 40, 'the sketch is drawn, ' + a.w + 'x' + a.h);
    assert.match(a.cap, /^(The first \d+ of today’s \d+ rings|Today’s \d+ rings)(\. Ring \d+ ended the most autopilot flights: \d+ of 40\.)?$/);
    const N = +a.cap.match(/(\d+) rings/)[1];
    // ring by ring (round 15): once the day's autopilot field is in, the caption names the ring that ended the most flights
    await page.waitForFunction(() => __solDunk.dunkOuts(), null, { timeout: 30000 });
    const fo = await page.evaluate(() => __solDunk.dunkOuts());
    assert.equal(fo.n, 40); assert.equal(fo.outs.length, N);
    if (fo.hard != null) {
      await page.waitForFunction(() => /autopilot/.test((document.querySelector('.dd-cap') || {}).textContent || ''), null, { timeout: 5000 });
      assert.match((await cap()).cap, new RegExp('Ring ' + (fo.hard + 1) + ' ended the most autopilot flights: ' + fo.outs[fo.hard] + ' of 40\\.$'));
    }
    const r = await fly(page, 'good');
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    await page.waitForFunction(() => { const c = document.getElementById('ddCourse'); return c && c.width > 0; }, null, { timeout: 5000 });
    const b = await cap();
    if (r.mine && r.mine.rings < N) {
      const at = 'Your try went out at ring ' + (r.mine.rings + 1) + ' of ' + N;
      assert.ok(b.cap.startsWith(at), b.cap);
      if (fo.hard == null) assert.equal(b.cap, at);
      else assert.match(b.cap, new RegExp('ring ' + (fo.hard + 1) + '|That ring ended', 'i'));
    } else if (r.mine) assert.match(b.cap, /^(The first \d+ of today’s \d+ rings|Today’s \d+ rings)/);
    if (r.mine) assert.doesNotMatch(await cardText(page), /Yesterday:/, 'yesterday gives way to today\'s try');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 17: the friends you raced today show their rings on the card's board, and a small circle on the sketch marks
// the ring where each went out
test('daily dunk: the friends you raced today show how far they got, on the board and on the sketch', T, async () => {
  const y = dayAgo(1), d = today();
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 10, days: 1, top: 1, saved: '', hist: { [y]: 10 }, rivals: { day: d, list: [{ name: 'Sam', score: 9, mine: 4, rings: 5 }, { name: 'Old', score: 3, mine: 2 }] } }));
  try {
    await toChallenges(page);
    await page.waitForFunction(() => { const c = document.getElementById('ddCourse'); return c && c.width > 0; }, null, { timeout: 5000 });
    const rows = await page.$$eval('.dd-riv li', (ls) => ls.map((l) => [l.querySelector('.who').textContent, l.querySelector('.sc').textContent, l.querySelector('b').textContent]));
    assert.deepEqual(rows[0], ['Sam', '5 rings', '9'], 'Sam\'s rings beside the points');
    assert.ok(rows.some((r) => r[0] === 'Old' && r[1] === ''), 'a friend saved before rings were kept shows none');
    assert.match(await page.$eval('.dd-cap', (e) => e.textContent), /Small circles mark where Sam went out\.$/);
    assert.equal(await page.locator('#chDunkBoard').count(), 0, 'no board to share before today\'s counted try');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 38: after today's counted try, the friends board has "Share today's board", which sends it as plain text
test('daily dunk: today\'s friends board shares as text, by points', T, async () => {
  const d = today();
  const { ctx, page, errors } = await open(PHONE, seed({ day: d, mine: { score: 7, rings: 4, swishes: 2, best: 1, taps: [], log: '' }, streak: 1, last: d, best: 7, days: 1, top: 1, saved: '', hist: { [d]: 7 }, rivals: { day: d, list: [{ name: 'Sam', score: 9, mine: 4, rings: 5 }, { name: 'Jo', score: 3, mine: 2 }] } }));
  try {
    await toChallenges(page);
    await page.waitForSelector('#chDunkBoard', { state: 'visible', timeout: 5000 });
    const lines = (await page.evaluate(() => __solDunk.dunkBoardText())).split('\n');
    assert.match(lines[0], /^SOL DUNK · Daily Dunk #\d+ · today’s board$/);
    assert.deepEqual(lines.slice(1, 4), ['1. Sam · 9 points', '2. You · 7 points', '3. Jo · 3 points']);
    assert.match(lines[4], /^Fly today’s course: http/);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 9: the checkpoint card's own record on the next level, from the third try on (on main since ecb917a)
test('checkpoint: the card shows your record on the next level from the third try, and nothing before', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    const at = async (rec) => {
      await page.evaluate((r) => { __solDunk.profile.lv[0][1] = r.slice(); }, rec);
      await page.evaluate(() => document.querySelector('#diff0').click());
      await page.click('#playBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 120000, polling: 200 });
      assert.equal(await page.evaluate(() => __solDunk.phase()), 'checkpoint', 'a perfect bot clears level 1 on Easy');
      const txt = await page.evaluate(() => document.getElementById('cpRec').textContent);
      await page.evaluate(() => __solDunk.autoplay(null));
      await page.waitForTimeout(700); // the card's buttons go live
      await page.click('#cashBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 15000 });
      await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
      await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
      return txt;
    };
    assert.equal(await at([4, 1]), 'You’ve cleared level 2 in 1 of 4 tries');
    assert.equal(await at([3, 0]), 'You haven’t cleared level 2 yet in 3 tries');
    assert.equal(await at([2, 2]), '', 'two tries are too few to show');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 10: race the gold pace after today's try, and the last 35 days on Stats (on main since 544ae04)
test('daily dunk: after today\'s try, a free race against the gold pace changes nothing and says so', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const r = await flyCounted(page, 'average', 'good'); // a warm-up (out before ring 1) doesn't count: fly again
    const before = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist, medals: d.store.medals }); });
    const m0 = await money(page);
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    // the field (and so the pace) is worked out between frames after the tab opens
    const has = await page.waitForSelector('#chDunkPace', { timeout: 8000 }).then(() => true).catch(() => false);
    if (!has) { // no pace offered: only right after a gold try
      assert.match(await cardText(page), /gold medal/, 'the pace is offered unless today\'s try is gold');
      return;
    }
    const label = await page.$eval('#chDunkPace', (b) => b.textContent);
    const want = +label.match(/(\d+) points?/)[1];
    await page.click('#chDunkPace');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    const g = await page.evaluate(() => ({ pace: __solDunk.run.dk.pace, counted: __solDunk.run.dk.counted, gh: __solDunk.run.ghostOf && { name: __solDunk.run.ghostOf.name, score: __solDunk.run.ghostOf.score, taps: __solDunk.run.ghostOf.taps.length } }));
    assert.equal(g.pace, true);
    assert.ok(!g.counted, 'the race is never the counted try');
    assert.equal(g.gh.name, 'Gold pace');
    assert.equal(g.gh.score, want, 'the button names the pace\'s points');
    assert.ok(g.gh.taps > 0);
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    assert.match(await page.$eval('#result', (e) => e.textContent), /A free race/);
    const after = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist, medals: d.store.medals }); });
    assert.equal(after, before, 'the race changes nothing on the record');
    // Round 19: "Watch the gold pace fly it" flies the pace by itself, to the pace's own points
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    await page.waitForSelector('#chDunkGold', { timeout: 8000 });
    await page.evaluate(() => document.getElementById('chDunkGold').click());
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    assert.match(await page.$eval('#prompt', (e) => e.textContent), /The gold pace, flown by the autopilot/);
    await page.evaluate(() => __solDunk.tap()); // it flies by itself
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    assert.equal(await page.$eval('#resTitle', (e) => e.textContent), 'The gold pace');
    assert.equal(parseInt(await page.$eval('#resAmount', (e) => e.textContent), 10), want, 'the pace\'s own points');
    const after2 = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist, medals: d.store.medals }); });
    assert.equal(after2, before, 'watching changes nothing on the record');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 16: after today's try, a free try from just before the ring that ended the most of the autopilot's flights
test('daily dunk: "Practice today\'s hardest ring" starts just before that ring and changes nothing', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const r = await flyCounted(page, 'casual', 'good'); // a warm-up (out before ring 1) doesn't count: fly again
    await page.waitForFunction(() => __solDunk.dunkOuts(), null, { timeout: 30000 });
    const fo = await page.evaluate(() => __solDunk.dunkOuts());
    const mine = await page.evaluate(() => __solDunk.dunk().today.mine);
    const before = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist }); });
    const m0 = await money(page);
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    await page.waitForTimeout(500);
    const has = await page.$('#chDunkHard');
    if (fo.hard == null || mine.rings === fo.hard) { assert.ok(!has, 'no link without a hardest ring, or when it is where today\'s try fell'); return; }
    assert.ok(has, 'the link is on the card');
    assert.equal(await page.$eval('#chDunkHard', (b) => b.textContent), 'Practice ring ' + (fo.hard + 1) + ', today’s hardest');
    await page.click('#chDunkHard');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.waitForTimeout(400);
    const k = await page.evaluate(() => ({ from: __solDunk.run.dk.from && { ring: __solDunk.run.dk.from.ring, hard: __solDunk.run.dk.from.hard }, counted: __solDunk.run.dk.counted, hoops: __solDunk.run.hoops }));
    assert.deepEqual(k.from, { ring: fo.hard, hard: true });
    assert.ok(!k.counted, 'never the counted try');
    assert.equal(k.hoops, fo.hard, 'the rings before it are flown for you');
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    assert.match(await page.$eval('#result', (e) => e.textContent), new RegExp('Free practice from ring ' + (fo.hard + 1) + ', today’s hardest'));
    const after = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist }); });
    assert.equal(after, before, 'the practice changes nothing on the record');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 18: after today's try, "Watch today's try again" flies it again by itself from its own taps
test('daily dunk: "Watch today\'s try again" replays the try to the same score and changes nothing', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const r = await flyCounted(page, 'good', 'good'); // a warm-up (out before ring 1) doesn't count: fly again
    const mine = await page.evaluate(() => __solDunk.dunk().today.mine);
    const before = await page.evaluate(() => JSON.stringify(__solDunk.dunk().store));
    const m0 = await money(page);
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    // round 20: when the card offers the gold pace (the try didn't earn gold), the replay flies beside it as a ghost
    const side = await page.evaluate(() => !!document.getElementById('chDunkGold'));
    assert.match(await page.$eval('#chDunkWatch', (e) => e.textContent), side ? /beside the gold pace/ : /Watch today’s try again/);
    await page.evaluate(() => document.getElementById('chDunkWatch').click());
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    assert.match(await page.$eval('#prompt', (e) => e.textContent), side ? /Today’s try, flown again beside the gold pace/ : /Today’s try, flown again/);
    assert.equal(await page.evaluate(() => { const g = __solDunk.ghost(); return g && g.label; }), side ? 'Gold pace' : null, 'the gold pace flies beside the replay when offered');
    await page.evaluate(() => __solDunk.tap()); // the player's taps do nothing: it flies by itself
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    assert.match(await page.$eval('#resTitle', (e) => e.textContent), /^(Today’s try, again|Course cleared)$/);
    assert.equal(parseInt(await page.$eval('#resAmount', (e) => e.textContent), 10), mine.score, 'the same taps, the same score');
    assert.match(await page.$eval('#resSub', (e) => e.textContent), side ? /A replay · .* · the gold pace: \d+ points? · nothing counts/ : /A replay · .* nothing counts/);
    // round 21: beside the pace, the tip names the ring that cost the most against it (none when the try never fell behind)
    const tip = await page.$eval('#resTip', (e) => e.textContent);
    // (a try that never fell behind keeps the replay's own miss line, as any replay does: no pace line)
    if (side && /gold pace/.test(tip)) assert.match(tip, /^Ring \d+ cost the most against the gold pace: (your rim hit scored 1, its swish \d+|its swish scored \d+ on a longer streak, yours \d+)\.$/);
    else assert.doesNotMatch(tip, /gold pace/);
    if (side) {
      // round 21 (tests): the ring it names is the one where the try lost the most points to the pace, each flown on today's
      // course from its own taps; the first such ring on a tie, and no line when the try never fell behind on a ring
      const g = await page.evaluate((taps) => {
        const p = __solDunk.dunkPace(), DU = window.DunkDuel, def = DU.generate('dailydunk|' + p.day);
        const a = DU.fly(def, taps).outcomes, b = DU.fly(def, p.taps).outcomes, n = Math.min(a.length, b.length), rows = [];
        for (let i = 0; i < n; i++) rows.push({ a: a[i], b: b[i], da: DU.score(a.slice(0, i + 1)) - DU.score(a.slice(0, i)), db: DU.score(b.slice(0, i + 1)) - DU.score(b.slice(0, i)) });
        return rows;
      }, mine.taps);
      const lost = g.map((r) => r.db - r.da), most = Math.max(0, ...lost), at = lost.findIndex((d) => d === most);
      const info = JSON.stringify({ tip, g });
      if (most <= 0) assert.doesNotMatch(tip, /gold pace/, 'never behind on a ring: no pace line (the miss\'s own line may stay) ' + info);
      else {
        const r = g[at], ring = 'Ring ' + (at + 1) + ' cost the most against the gold pace: ';
        const want = ring + (r.a !== 'S' ? (r.b === 'S' ? 'your rim hit scored ' + r.da + ', its swish ' + r.db + '.' : 'your rim hit scored ' + r.da + ', its ' + r.db + '.') : 'its swish scored ' + r.db + ' on a longer streak, yours ' + r.da + '.');
        assert.equal(tip, want, 'the ring that cost the most, with its points ' + info);
      }
    }
    assert.equal(await page.evaluate(() => document.getElementById('result').classList.contains('noshare')), true, 'nothing to share');
    assert.equal(await page.evaluate(() => JSON.stringify(__solDunk.dunk().store)), before, 'the replay changes nothing on the record');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 22: after today's try, "Practice ring N, where the pace pulled ahead" starts a free try just before the ring
// that cost today's try the most points against the gold pace, with the pace flying beside you
test('daily dunk: practising the ring where the gold pace pulled ahead starts there, beside the pace, and changes nothing', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    const r = await flyCounted(page, 'casual', 'casual'); // a warm-up (out before ring 1) doesn't count: fly again
    const before = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist }); });
    const m0 = await money(page);
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    await page.waitForTimeout(500);
    const label = await page.$eval('#chDunkGap', (b) => b.textContent).catch(() => null);
    if (!label) return; // no gold pace offered (the try earned gold), or the pace never pulled ahead past ring 1
    const m = /^Practice ring (\d+), where the pace pulled ahead$/.exec(label);
    assert.ok(m, 'the link names the ring: ' + label);
    const ring = +m[1];
    await page.evaluate(() => document.getElementById('chDunkGap').click());
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.waitForTimeout(400);
    const k = await page.evaluate(() => ({ from: __solDunk.run.dk.from && { ring: __solDunk.run.dk.from.ring, gap: __solDunk.run.dk.from.gap }, counted: __solDunk.run.dk.counted, hoops: __solDunk.run.hoops, ghost: __solDunk.ghost() && __solDunk.ghost().label }));
    assert.deepEqual(k.from, { ring: ring - 1, gap: true });
    assert.ok(!k.counted, 'never the counted try');
    assert.equal(k.hoops, ring - 1, 'the rings before it are flown for you');
    assert.equal(k.ghost, 'Gold pace', 'the pace flies beside you');
    assert.match(await page.$eval('#prompt', (e) => e.textContent), new RegExp('pulled ahead most at ring ' + ring + ' today'));
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    assert.match(await page.$eval('#resSub', (e) => e.textContent), new RegExp('^Free practice from ring ' + ring + ', where the pace pulled ahead .*nothing counts$'));
    const after = await page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist }); });
    assert.equal(after, before, 'the practice changes nothing on the record');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 23: the week strip marks the week's best day, lit brightest, with a line naming it
test('daily dunk: the week strip names and lights the week\'s best day', T, async () => {
  const y = dayAgo(1), d3 = dayAgo(3), d6 = dayAgo(6), d9 = dayAgo(9);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 50, days: 4, top: 1, saved: '', hist: { [y]: 18, [d3]: 31, [d6]: 12, [d9]: 50 } }));
  try {
    await toChallenges(page);
    const w = await page.evaluate(() => { const el = document.querySelector('.dd-week'); const segs = [...el.querySelectorAll('.form-seg i')]; return { line: (el.querySelector('.dd-wbest') || {}).textContent || '', best: segs.map((i, k) => (i.classList.contains('best') ? k : -1)).filter((k) => k >= 0), on: segs.filter((i) => i.classList.contains('on')).length }; });
    const wd = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(d3 + 'T12:00:00Z').getUTCDay()];
    assert.equal(w.line, 'Best this week: 31 points, ' + wd, 'the best of the last 7 days, not the 50 from 9 days back');
    assert.deepEqual(w.best, [3], 'its segment is the lit one');
    assert.equal(w.on, 3, 'three days flown this week');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('daily dunk: the record keeps 35 days, and Stats shows them', T, async () => {
  const d30 = dayAgo(30), d40 = dayAgo(40), y = dayAgo(1);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 40, days: 3, top: 2, saved: '', hist: { [y]: 40, [d30]: 22, [d40]: 18 }, mh: { [d30]: 'silver', [d40]: 'bronze' } }));
  try {
    await toChallenges(page);
    const r = await flyCounted(page, 'good', 'pro'); // a warm-up (out before ring 1) doesn't count: fly again
    const h = await page.evaluate(() => ({ hist: Object.keys(__solDunk.dunk().store.hist), mh: Object.keys(__solDunk.dunk().store.mh || {}) }));
    assert.ok(h.hist.includes(d30) && h.mh.includes(d30), '30 days back is kept');
    assert.ok(!h.hist.includes(d40) && !h.mh.includes(d40), '40 days back is dropped');
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toTab(page, 'tabProfile');
    await page.waitForSelector('[data-page="stats"]', { timeout: 5000 });
    await page.click('[data-page="stats"]');
    await page.waitForSelector('.dd-month', { timeout: 5000 });
    const s = await page.$eval('.dd-month', (e) => ({ text: e.textContent, on: e.querySelectorAll('i.on').length, md: e.querySelectorAll('i.md').length, all: e.querySelectorAll('i').length }));
    assert.equal(s.all, 35);
    assert.equal(s.on, 3, 'yesterday, today and 30 days back');
    assert.match(s.text, /Last 35 days · the brighter days earned a medal/);
    assert.match(s.text, /3 flown/);
    assert.ok(s.md >= 1, 'the silver day is brighter');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 11: share the week as squares, and the Monday recap of last week (on main since 8eec6b1)
const catchShare = 'navigator.share = (d) => { window.__shared = d.text; return Promise.resolve(); };';
test('daily dunk: "Share" on the week row sends the week as squares, a medal for a medal day', T, async () => {
  const y = dayAgo(1), y2 = dayAgo(2), y3 = dayAgo(3);
  const { ctx, page, errors } = await open(PHONE, catchShare + seed({ day: y, mine: null, streak: 3, last: y, best: 40, days: 3, top: 3, saved: '', hist: { [y]: 40, [y2]: 30, [y3]: 20, [dayAgo(9)]: 90 }, mh: { [y]: 'gold', [y2]: 'silver' } }));
  try {
    await toChallenges(page);
    await page.waitForSelector('#chDunkWeek', { timeout: 5000 });
    await page.click('#chDunkWeek');
    await page.waitForFunction(() => !!window.__shared, null, { timeout: 5000 });
    const lines = (await page.evaluate(() => window.__shared)).split('\n');
    assert.equal(lines.length, 4);
    assert.equal(lines[0], 'SOL DUNK · my Daily Dunk week');
    assert.equal(lines[1], '⬛⬛⬛🟪🥈🥇⬛', 'oldest first: a day flown, silver, gold, and today not flown yet');
    assert.equal(lines[2], '3 of 7 days · 3-day streak · best 40 points', 'the 90 from 9 days back is not this week');
    assert.match(lines[3], /^Fly today’s course: https?:\/\//);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// the page's clock moved to noon UTC on a given day, before the game loads
const atTime = (ms) => `(() => { const RD = Date, off = ${ms} - RD.now(); class D extends RD { constructor(...a) { if (a.length) super(...a); else super(RD.now() + off); } static now() { return RD.now() + off; } } window.Date = D; })();`;
test('daily dunk: on a Monday the card sums up last week; on other days it shows yesterday', T, async () => {
  let mon = new Date(); mon.setUTCHours(12, 0, 0, 0);
  while (mon.getUTCDay() !== 1) mon = new Date(+mon + 864e5);
  for (const [name, at] of [['Monday', +mon], ['Tuesday', +mon + 864e5]]) {
    const ago = (n) => new Date(at - n * 864e5).toISOString().slice(0, 10), y = ago(1);
    // flown yesterday only after a gap, so the streak is 1 and nothing is at risk; a gold yesterday, a silver 3 days
    // back, and a 99 from 8 days back that Monday's "last week" leaves out
    const { ctx, page, errors } = await open(PHONE, atTime(at) + seed({ day: y, mine: null, streak: 1, last: y, best: 99, days: 4, top: 3, saved: '', hist: { [y]: 40, [ago(3)]: 30, [ago(6)]: 20, [ago(8)]: 99 }, mh: { [y]: 'gold', [ago(3)]: 'silver', [ago(8)]: 'gold' } }));
    try {
      assert.equal(await page.evaluate(() => new Date().getUTCDay()), name === 'Monday' ? 1 : 2, name + ': the page sees the moved clock');
      await toChallenges(page);
      const t = await cardText(page);
      if (name === 'Monday') {
        assert.match(t, /Last week: 3 of 7 days, best 40 points, 1 gold, 1 silver\. /);
        assert.doesNotMatch(t, /Yesterday:/);
      } else {
        assert.match(t, /Yesterday: 40 points, gold medal\. /);
        assert.doesNotMatch(t, /Last week:/);
      }
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  }
});

// Round 12: Swish only after today's try (fccdab7), and losing focus pauses a free run (cac9117)
const record = (page) => page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist, mh: d.store.mh }); });
async function flySwish(page) {
  await toChallenges(page);
  await page.waitForSelector('#chDunkSwish', { timeout: 8000 });
  await page.click('#chDunkSwish');
  await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
  const k = await page.evaluate(() => ({ sw: __solDunk.run.dk.sw, from: __solDunk.run.dk.swFrom, counted: __solDunk.run.dk.counted, ghost: __solDunk.run.ghostOf ? { name: __solDunk.run.ghostOf.name } : null, prompt: document.getElementById('prompt').textContent }));
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
  await page.evaluate(() => __solDunk.autoplay(null));
  await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
  await page.waitForTimeout(300);
  await page.waitForTimeout(400);
  const out = await page.evaluate(() => ({ n: __solDunk.run.swishes, res: document.getElementById('result').textContent, tip: document.getElementById('resTip').textContent, sw: __solDunk.dunk().store.sw, share: __solDunk.run.share, noshare: document.getElementById('result').classList.contains('noshare'), unit: document.querySelector('#resAmount .unit').textContent }));
  await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
  await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
  return { k, ...out };
}
test('daily dunk: Swish only, after today\'s try, keeps today\'s best swish run and changes nothing else', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await toChallenges(page);
    assert.equal(await page.$('#chDunkSwish'), null, 'no Swish only before today\'s try');
    const r = await flyCounted(page, 'good', 'good'); // a warm-up (out before ring 1) doesn't count: fly again
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    const before = await record(page), m0 = await money(page);
    const a = await flySwish(page);
    assert.equal(a.k.sw, true);
    assert.ok(!a.k.counted, 'never the counted try');
    // Round 26: the autopilot's best Swish only flies beside it, once the day's field is in
    assert.ok(a.k.ghost === null || a.k.ghost.name === 'Autopilot', 'the only ghost is the autopilot\'s best');
    if (a.k.ghost) { assert.match(a.k.prompt, /The autopilot’s best: \d+\. It flies beside you\./); assert.match(a.tip, /autopilot/); }
    assert.equal(a.k.from, 0, 'no swish best yet today');
    assert.match(a.res, /Swish only · free · /);
    // Round 24: the autopilot's best swish run today, named before and after
    const top = /The autopilot’s best: (\d+)\./.exec(a.k.prompt);
    if (top) assert.match(a.res, a.n > +top[1] ? new RegExp('past the autopilot’s best, ' + top[1]) : new RegExp('the autopilot’s best: ' + top[1]));
    if (a.n > 0) { assert.deepEqual({ day: a.sw.day, best: a.sw.best }, { day: dayAgo(0), best: a.n }, 'today\'s best is kept'); assert.ok(Array.isArray(a.sw.taps), 'with its taps'); }
    // Round 32: its count is in swishes, and a go with one shares it as text, with no link to race
    assert.equal(a.unit, a.n === 1 ? 'swish' : 'swishes');
    if (a.n > 0) { assert.equal(a.noshare, false); assert.match(a.share, /Daily Dunk #\d+ · Swish only\n\d+ swish(es)? in a row/); assert.doesNotMatch(a.share, /#beat=/); } else assert.equal(a.noshare, true);
    const b = await flySwish(page);
    assert.equal(b.k.from, a.n, 'the next go starts from today\'s best');
    // Round 27: once today's best has passed the autopilot's, that best flies beside the next go instead
    if (top && a.n > +top[1]) { assert.equal(b.k.ghost && b.k.ghost.name, 'Your best'); assert.match(b.k.prompt, /Your best flies beside you\./); assert.match(b.tip, /your best/i); }
    assert.equal(b.sw ? b.sw.best : 0, Math.max(a.n, b.n), 'the best only goes up');
    // Round 28: the best Swish only on this device is kept for Stats, with its day
    const rec = await page.evaluate(() => __solDunk.dunk().store.swRec || null);
    if (Math.max(a.n, b.n) > 0) assert.deepEqual(rec, { day: dayAgo(0), best: Math.max(a.n, b.n) });
    assert.equal(await record(page), before, 'the Daily Dunk record is unchanged');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('a free run pauses when the window loses focus: a practice run and a Daily Dunk', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    const blurWhilePlaying = async () => {
      await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
      await page.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 });
      await page.waitForTimeout(400);
      await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      await page.waitForFunction(() => __solDunk.phase() === 'paused', null, { timeout: 3000 });
      const s0 = await page.evaluate(() => __solDunk.run.score);
      await page.waitForTimeout(1000);
      return { phase: await page.evaluate(() => __solDunk.phase()), still: (await page.evaluate(() => __solDunk.run.score)) === s0 };
    };
    await page.click('#practiceBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const p = await blurWhilePlaying();
    assert.deepEqual(p, { phase: 'paused', still: true }, 'practice: paused and holding still');
    await ctx.close();
    const o = await open(PHONE);
    await toChallenges(o.page);
    await o.page.click('#chDunk');
    await o.page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    const page2 = o.page;
    await page2.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page2.waitForFunction(() => __solDunk.phase() === 'play', null, { timeout: 10000 });
    await page2.waitForTimeout(400);
    await page2.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page2.waitForFunction(() => __solDunk.phase() === 'paused', null, { timeout: 3000 });
    assert.deepEqual(errors.concat(o.errors), []);
    await o.ctx.close();
  } catch (e) { await ctx.close().catch(() => {}); throw e; }
});

// Round 33: yesterday's course, flown again for free after today's try, with yesterday's try beside it; nothing counts
test('daily dunk: fly yesterday\'s course again, free, against yesterday\'s try', T, async () => {
  const y = dayAgo(1), taps = Array.from({ length: 18 }, (_, i) => 20 + i * 40);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: { score: 12, rings: 6, swishes: 3, best: 2, taps, log: '' }, streak: 1, last: y, best: 12, days: 1, top: 1, saved: '', hist: { [y]: 12 } }));
  try {
    await toChallenges(page);
    assert.equal(await page.$('#chDunkYday'), null, 'not before today\'s try');
    const r = await flyCounted(page, 'good', 'good'); // a warm-up (out before ring 1) doesn't count: fly again
    const prev = await page.evaluate(() => __solDunk.dunk().store.prev);
    assert.deepEqual(prev, { day: y, score: 12, rings: 6, taps }, 'yesterday\'s try is kept once today\'s counts');
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    assert.equal(await page.textContent('#chDunkYday'), 'Fly yesterday’s course against your 12 points');
    const before = await page.evaluate(() => JSON.stringify(__solDunk.dunk().store.hist) + __solDunk.dunk().store.days), m0 = await money(page);
    await page.click('#chDunkYday');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    const k = await page.evaluate(() => ({ day: __solDunk.run.dk.day, counted: __solDunk.run.dk.counted, ghost: __solDunk.run.ghostOf && __solDunk.run.ghostOf.name, prompt: document.getElementById('prompt').textContent }));
    assert.deepEqual({ day: k.day, counted: k.counted, ghost: k.ghost }, { day: y, counted: false, ghost: 'Your try' });
    assert.match(k.prompt, /Yesterday’s course, free\. Your try that day: 12 points\. It flies beside you\./);
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    await page.waitForTimeout(400);
    const res = await page.evaluate(() => ({ sub: document.getElementById('resSub').textContent, noshare: document.getElementById('result').classList.contains('noshare') }));
    assert.match(res.sub, /^Yesterday’s course · free · your try that day: 12 points/);
    assert.equal(res.noshare, true, 'nothing to share');
    assert.equal(await page.evaluate(() => JSON.stringify(__solDunk.dunk().store.hist) + __solDunk.dunk().store.days), before, 'the Daily Dunk record is unchanged');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Round 34: the week's best day, when it's an earlier day, gets "Fly it again" after today's try: its course, free
test('daily dunk: the week\'s best day can be flown again, free, against its score', T, async () => {
  const y = dayAgo(1), d3 = dayAgo(3);
  const { ctx, page, errors } = await open(PHONE, seed({ day: y, mine: null, streak: 1, last: y, best: 99999, days: 2, top: 1, saved: '', hist: { [y]: 12, [d3]: 99999 } }));
  try {
    await toChallenges(page);
    assert.equal(await page.$('#chDunkBestDay'), null, 'not before today\'s try');
    const r = await flyCounted(page, 'casual', 'casual'); // a warm-up (out before ring 1) doesn't count: fly again
    await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
    await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
    await toChallenges(page);
    assert.equal(await page.getAttribute('#chDunkBestDay', 'data-day'), d3);
    const before = await page.evaluate(() => JSON.stringify(__solDunk.dunk().store.hist) + __solDunk.dunk().store.days);
    await page.click('#chDunkBestDay');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    const k = await page.evaluate(() => ({ day: __solDunk.run.dk.day, counted: __solDunk.run.dk.counted, ghost: __solDunk.run.ghostOf, prompt: document.getElementById('prompt').textContent }));
    assert.deepEqual({ day: k.day, counted: k.counted, ghost: k.ghost }, { day: d3, counted: false, ghost: null });
    assert.match(k.prompt, /’s course, free\. Your try that day: 99999 points\./);
    await page.evaluate(() => { __solDunk.autoplay('casual'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
    await page.waitForTimeout(400);
    assert.match(await page.textContent('#resSub'), /’s course · free · your try that day: 99999 points/);
    assert.equal(await page.evaluate(() => JSON.stringify(__solDunk.dunk().store.hist) + __solDunk.dunk().store.days), before, 'the Daily Dunk record is unchanged');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

// Security round 158 (f422068): a name from someone else's link loses control characters, < >, and characters that
// reorder or hide text (a right-to-left override could make "evE" read the other way round inside the line around it),
// keeps at most 16 characters, and is "A friend" when nothing is left. Checked on the page itself, not only the helper.
test('daily dunk: a challenge link\'s name can\'t reorder, hide or mark up the text around it', T, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    const base = page.url().split('#')[0], BAD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/; // the page's own line breaks and tabs aside
    const names = { '\u202eevE': 'evE', 'A\u200bn\u200dn\u2066a': 'Anna', '\u0007Bob\u0000': 'Bob', '  \u202a\u202c  ': 'A friend', '<img src=x id=pwned>': 'img src=x id=pwn', 'Zoë 🏀': 'Zoë 🏀' };
    for (const [n, want] of Object.entries(names)) {
      const p = await ctx.newPage();
      p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
      await p.goto(base + '#beat=' + code({ v: 1, s: 'dailydunk|' + today(), n, t: '' }));
      await p.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
      await p.waitForFunction(() => !!__solDunk.dunk().beat, null, { timeout: 5000 }).catch(() => {});
      const r = await p.evaluate(() => ({ name: __solDunk.dunk().beat && __solDunk.dunk().beat.name, text: document.body.innerText, injected: document.querySelectorAll('#pwned').length }));
      assert.equal(r.name, want, JSON.stringify(n));
      const at = r.text.search(BAD);
      assert.equal(at, -1, JSON.stringify(n) + ': nothing on the page reorders or hides text: ' + JSON.stringify(r.text.slice(Math.max(0, at - 30), at + 30)));
      assert.equal(r.injected, 0);
      await p.close();
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
