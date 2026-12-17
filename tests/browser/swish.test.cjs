// The Daily Dunk's Swish only once today's best has gone past the autopilot's (c928c42): the next go flies beside that
// best ("Your best"), kept with its taps and checked by replay. A best whose taps don't swish exactly that many, or
// whose taps are damaged, never flies as "Your best"; a best only level with the autopilot's leaves the autopilot beside you.
// Nothing here is bet, paid or earned.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

async function toChallenges(page) {
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chDunk', { state: 'visible', timeout: 10000 });
}
const money = (page) => page.evaluate(() => ({ bal: __solDunk.bal(), runs: __solDunk.stats.runs, wagered: __solDunk.stats.wagered, returned: __solDunk.stats.returned, xp: __solDunk.profile.xp }));

// today's counted try, flown by the autopilot (a fall before the first ring is only a warm-up, so fly again)
async function countedTry(page) {
  // the autopilot's seed is random, so even a 'good' flight can fall before ring 1 (a warm-up) now and then; allow several goes
  const seen = [];
  for (let i = 0; i < 6; i++) {
    if (!(await page.isVisible('#chDunk').catch(() => false))) {
      await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
      await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
      await toChallenges(page);
    }
    await page.click('#chDunk');
    await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
    await page.evaluate(() => { __solDunk.autoplay('good'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 150000, polling: 250 });
    await page.evaluate(() => __solDunk.autoplay(null));
    const got = await page.evaluate(() => ({ mine: !!__solDunk.dunk().today.mine, warm: !!(__solDunk.run.dk && __solDunk.run.dk.warm), counted: !!(__solDunk.run.dk && __solDunk.run.dk.counted), hoops: __solDunk.run.hoops }));
    if (got.mine) return;
    seen.push(got);
  }
  throw new Error('no counted try ' + JSON.stringify(seen));
}

// In the page, from the game's own engine: the day's autopilot field as the game builds it (seeded by the day), its
// best run of swishes from ring 1, and flights of our own that swish past it and exactly level with it.
function findFlights() {
  const E = window.DunkEngine, BOT = window.DunkBot, DU = window.DunkDuel;
  const day = __solDunk.dunk().today.day, def = DU.generate('dailydunk|' + day);
  const lead = (outs) => { let n = 0; while (n < outs.length && outs[n] === 'S') n++; return n; };
  const flyBot = (sk, seed) => { const st = E.createState(def), bot = BOT.createBot(sk, E.makeRng(seed)), taps = []; let tap = true; while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); } return taps; };
  const r = E.makeRng('ddfield|' + day), WT = [0.2, 0.3, 0.3, 0.15, 0.05], SK = ['novice', 'casual', 'average', 'good', 'pro'];
  let top = 0;
  for (let i = 0; i < 40; i++) {
    let u = r(), k = 0;
    while (k < 4 && u > WT[k]) { u -= WT[k]; k++; }
    top = Math.max(top, lead(DU.fly(def, flyBot(SK[k], 'ddbot|' + day + '|' + i)).outcomes));
  }
  let past = null, level = null;
  for (let i = 0; i < 300 && !(past && level); i++) {
    for (const sk of ['perfect', 'pro', 'good', 'average']) {
      const taps = flyBot(sk, 'swtest|' + sk + '|' + i), n = lead(DU.fly(def, taps).outcomes);
      if (!past && n > top) past = { taps, n };
      if (!level && n === top && top > 0) level = { taps, n };
    }
  }
  return { day, top, past, level };
}

// put a Swish only best in the device's Daily Dunk record, reload, and open Swish only to read how it is set up
async function swishWith(page, sw) {
  await page.evaluate((s) => { const d = JSON.parse(localStorage.getItem('soldunk.dunk')); d.sw = s; localStorage.setItem('soldunk.dunk', JSON.stringify(d)); }, sw);
  await page.reload();
  await page.waitForFunction(() => window.__solDunk && __solDunk.phase() === 'lobby', null, { timeout: 15000 });
  await toChallenges(page);
  // the Swish only rival is named once the day's autopilot field is in
  await page.waitForFunction(() => /The autopilot’s best/.test(document.body.textContent) || (__solDunk.dunkOuts && __solDunk.dunkOuts()), null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(500);
  await page.waitForSelector('#chDunkSwish', { timeout: 8000 });
  await page.click('#chDunkSwish');
  await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk' && __solDunk.run.dk.sw, null, { timeout: 10000 });
  return page.evaluate(() => { const r = __solDunk.run; return { swOwn: r.dk.swOwn, swPace: r.dk.swPace, swFrom: r.dk.swFrom, ghost: r.ghostOf ? { name: r.ghostOf.name, taps: r.ghostOf.taps } : null, prompt: document.getElementById('prompt').textContent, stored: __solDunk.dunk().store.sw }; });
}
// one tap and a fall: the go ends before the first ring with no swishes
async function fall(page) {
  await page.evaluate(() => __solDunk.tap());
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 30000, polling: 200 });
  await page.waitForSelector('#result:not(.hide)', { timeout: 10000 });
  await page.waitForTimeout(500);
  return page.evaluate(() => ({ n: __solDunk.run.swishes, tip: document.getElementById('resTip').textContent, res: document.getElementById('result').textContent, sw: __solDunk.dunk().store.sw }));
}
async function toLobby(page) {
  await page.click('#lobbyBtn').catch(() => page.keyboard.press('Escape'));
  await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 }).catch(() => {});
}

test('daily dunk Swish only: a best past the autopilot\'s flies beside the next go; a best that doesn\'t replay, or only ties, never does', { skip, timeout: 420000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  try {
    await countedTry(page);
    await toLobby(page);
    const f = await page.evaluate(findFlights);
    assert.ok(f.past, 'a flight that swishes past the autopilot\'s best of ' + f.top + ' was found');
    const L = f.past.n;
    const record = () => page.evaluate(() => { const d = __solDunk.dunk(); return JSON.stringify({ mine: d.today.mine, streak: d.store.streak, days: d.store.days, best: d.store.best, hist: d.store.hist }); });
    const rec0 = await record(), m0 = await money(page);

    // 1. today's best is past the autopilot's: it flies beside the next go, as itself
    const a = await swishWith(page, { day: f.day, best: L, taps: f.past.taps });
    assert.equal(a.swOwn, true, 'the go races today\'s best');
    assert.equal(a.swPace, L, 'its run is the line to beat');
    assert.equal(a.ghost && a.ghost.name, 'Your best');
    assert.deepEqual(a.ghost.taps, f.past.taps, 'flown from the best\'s own taps');
    assert.match(a.prompt, new RegExp('Your best today: ' + L + ' in a row\\.'));
    if (f.top > 0) assert.match(a.prompt, new RegExp('The autopilot’s best: ' + f.top + '\\.'), 'the autopilot\'s best is still named');
    assert.match(a.prompt, /Your best flies beside you\./);
    assert.doesNotMatch(a.prompt, / It flies beside you\./);
    const af = await fall(page);
    assert.equal(af.n, 0);
    assert.equal(af.tip, 'Your best ran to ring ' + (L + 1) + ', ' + (L === 1 ? 'one ring' : L + ' rings') + ' past this one.', 'the tip measures against your best, not the autopilot');
    assert.deepEqual(af.sw, { day: f.day, best: L, taps: f.past.taps }, 'a shorter go leaves today\'s best and its taps as they were');
    await toLobby(page);

    // 2. a best whose taps don't swish that many (here one more than they do) is not flown as "Your best"
    const b = await swishWith(page, { day: f.day, best: L + 1, taps: f.past.taps });
    assert.equal(b.swOwn, false, 'taps that don\'t replay to the best are not trusted');
    assert.notEqual(b.ghost && b.ghost.name, 'Your best');
    assert.doesNotMatch(b.prompt, /Your best flies beside you/);
    if (f.top > 0) { assert.equal(b.ghost && b.ghost.name, 'Autopilot'); assert.equal(b.swPace, f.top); assert.match(b.prompt, / It flies beside you\./); }
    await fall(page); await toLobby(page);

    // 3. damaged taps are dropped as the record loads: the best stays, with no taps, and it can't fly
    const c = await swishWith(page, { day: f.day, best: L, taps: [0, -5, 'x'] });
    assert.deepEqual(c.stored, { day: f.day, best: L }, 'the damaged taps are left out');
    assert.equal(c.swOwn, false);
    assert.notEqual(c.ghost && c.ghost.name, 'Your best');
    await fall(page); await toLobby(page);

    // 4. a best only level with the autopilot's: the autopilot still flies beside you
    if (f.level) {
      const d = await swishWith(page, { day: f.day, best: f.level.n, taps: f.level.taps });
      assert.equal(d.swOwn, false, 'level is not past');
      assert.equal(d.ghost && d.ghost.name, 'Autopilot');
      assert.equal(d.swPace, f.top);
      assert.match(d.prompt, / It flies beside you\./);
      await fall(page); await toLobby(page);
    } else test.diagnostic('no flight exactly level with the autopilot\'s ' + f.top + ' was found today; the tie case is skipped');

    // 5. yesterday's best never flies today
    const e = await swishWith(page, { day: '2000-01-01', best: L, taps: f.past.taps });
    assert.equal(e.swOwn, false);
    assert.equal(e.swFrom, 0, 'no best today');
    await fall(page); await toLobby(page);

    assert.equal(await record(), rec0, 'the Daily Dunk record is unchanged');
    assert.deepEqual(await money(page), m0, 'and nothing in the wallet');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
