// a337753: the green ring's label. On a regular run it reads "Checkpoint", except on the last level, where the green
// ring ends the run and reads "Finish"; on the Daily Dunk's course (no checkpoints) it reads "Finish". The game draws
// each label once into a cached sprite, measuring the text first, so the test notes each label the first time it is
// measured, with the level and mode then.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open, playRun, PHONE } = require('./lib.cjs');

test.before(launch);
test.after(close);

const SPY = `localStorage.setItem('soldunk.prefs', '{"tour":1}');
  window.__labels = [];
  for (const P of [window.CanvasRenderingContext2D, window.OffscreenCanvasRenderingContext2D]) {
    if (!P) continue; const m = P.prototype.measureText;
    P.prototype.measureText = function (t) {
      if (t === 'Finish' || t === 'Checkpoint') { const s = window.__solDunk; window.__labels.push({ t, ph: s ? s.phase() : 'boot', lv: s && s.run ? s.run.level : 0, mode: s && s.mode ? s.mode() : '' }); }
      return m.call(this, t);
    };
  }`;
const labels = (page) => page.evaluate(() => window.__labels.slice());

test('a regular run: the green ring says Checkpoint, and Finish only on the last level', { skip, timeout: 700000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, SPY);
  // fly until a run reaches the end of level 8 (three tries at most): a perfect bot misses there now and then
  let r = await playRun(page, 0, 'perfect', 8);
  for (let k = 0; k < 2 && (r.run.level < 8 || r.run.lost); k++) {
    await page.click('#lobbyBtn'); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 10000 });
    r = await playRun(page, 0, 'perfect', 8);
  }
  const L = await labels(page), why = JSON.stringify({ seen: r.seen, level: r.run.level, lost: r.run.lost, L });
  assert.ok(L.some((x) => x.t === 'Checkpoint'), 'the checkpoint ring says Checkpoint: ' + why);
  const fin = L.filter((x) => x.t === 'Finish');
  assert.ok(fin.every((x) => x.lv >= 8), 'no Finish before the last level: ' + why);
  // the label is drawn when the finish ring comes into view, so it is owed only by a run that flew level 8 to its end
  // (main 06b31e2: a perfect bot missed early on level 8, before that ring showed, and this failed)
  if (r.run.level >= 8 && !r.run.lost) assert.ok(fin.length >= 1, 'the last level\'s green ring says Finish: ' + why);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Daily Dunk: the green ring at the course\'s end says Finish', { skip, timeout: 240000 }, async () => {
  const { ctx, page, errors } = await open(PHONE, SPY);
  await page.evaluate(() => { const t = [...document.querySelectorAll('[role=tab]')].find((e) => /Challenges/.test(e.textContent)); t.click(); });
  await page.waitForSelector('#chDunk', { state: 'visible', timeout: 10000 });
  await page.evaluate(() => { window.__labels.length = 0; });
  await page.click('#chDunk');
  await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'dunk', null, { timeout: 10000 });
  await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
  await page.waitForFunction(() => __solDunk.phase() === 'over' || window.__labels.some((x) => x.t === 'Finish'), null, { timeout: 150000, polling: 250 });
  const L = await labels(page);
  await page.evaluate(() => __solDunk.autoplay(null));
  const fin = L.filter((x) => x.t === 'Finish' && x.mode === 'dunk' && x.ph !== 'lobby');
  assert.ok(fin.length >= 1, 'Finish on the Daily Dunk\'s green ring: ' + JSON.stringify(L));
  assert.ok(!L.some((x) => x.t === 'Checkpoint' && x.mode === 'dunk' && x.ph !== 'lobby'), 'no Checkpoint label on the course: ' + JSON.stringify(L));
  assert.deepEqual(errors, []);
  await ctx.close();
});
