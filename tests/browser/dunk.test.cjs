// The Daily Dunk: one free course a UTC day, the same for everyone. The first try of the day counts (once the ball
// reaches a ring) and keeps a day streak; later tries are free and change nothing. Nothing is bet, paid or earned.
// A challenge link carries the taps, and the ghost's points come from replaying them, never from the link's word.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open, bal } = require('./lib.cjs');

test.before(launch);
test.after(close);

const T = { skip, timeout: 180000 };

async function toChallenges(page) {
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chDunk', { state: 'visible', timeout: 10000 });
}
// fly today's Daily Dunk: no bot means one tap and a fall (a warm-up); a bot flies it until the course ends the flight
async function fly(page, skill) {
  await page.click('#chDunk');
  await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
  await page.evaluate((s) => { __solDunk.autoplay(s); __solDunk.tap(); }, skill || null);
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
  await page.evaluate(() => __solDunk.autoplay(null));
  await page.waitForSelector('#result:not(.hide)', { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(300);
  return page.evaluate(() => { const d = __solDunk.dunk(); return { mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best }; });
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
