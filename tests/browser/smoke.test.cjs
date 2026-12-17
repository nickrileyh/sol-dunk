// Browser smoke tests: load the page GitHub Pages serves (the root index.html) in headless Chromium and play scripted runs with the
// game's own autopilot, checking the money moves the right way and nothing logs an error.
//   npm run test:browser          (needs `npx playwright install chromium` once)
//   HEADED=1 npm run test:browser (watch it play)
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, DESKTOP, launch, close, open, playRun, bal } = require('./lib.cjs');

test.before(launch);
test.after(close);

test('the demo loads on a phone with no errors and shows the lobby', { skip }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  assert.ok(await page.isVisible('#playBtn'), 'Play is on screen');
  assert.ok(await page.evaluate(() => document.querySelectorAll('canvas').length > 0), 'a canvas');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, 'no sideways scroll: ' + overflow);
  assert.ok((await bal(page)) > 0, 'demo balance');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a novice on Hard busts and loses exactly the bet', { skip, timeout: 120000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  const before = await bal(page);
  const { run } = await playRun(page, 1, 'novice', 8);
  const after = await bal(page);
  assert.ok(Math.abs(before - run.bet - after) < 1e-9, `balance ${before} -> ${after}, bet ${run.bet}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('perfect play on Easy reaches checkpoint 2 and cashing out pays bet x total', { skip, timeout: 180000 }, async () => {
  const { ctx, page, errors } = await open(PHONE);
  const before = await bal(page);
  const { seen, run } = await playRun(page, 0, 'perfect', 2);
  const after = await bal(page);
  assert.deepEqual(seen, [1, 2], 'stopped at checkpoints 1 and 2');
  assert.ok(run.total >= 1, 'two cleared levels pay at least the bet back: ' + run.total); // Easy levels 1 and 2 pay 1x a hoop since the 98% checkpoint 2 cap (payouts round 25)
  assert.ok(Math.abs(after - (before - run.bet + run.bet * run.total)) < 1e-6, `balance ${before} -> ${after}, bet ${run.bet} x ${run.total}`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the tabs open on a desktop with no errors', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(DESKTOP);
  const tabs = await page.evaluate(() => [...document.querySelectorAll('[data-tab]')].map((e) => e.getAttribute('data-tab')));
  for (const t of [...new Set(tabs)]) {
    await page.evaluate((id) => { const el = document.querySelector(`[data-tab="${id}"]`); if (el) el.click(); }, t);
    await page.waitForTimeout(250);
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, 'no sideways scroll: ' + overflow);
  assert.deepEqual(errors, []);
  await ctx.close();
});
