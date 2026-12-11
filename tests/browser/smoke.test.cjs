// Browser smoke tests: load the built demo (dist/index.html) in headless Chromium and play scripted runs with the
// game's own autopilot, checking the money moves the right way and nothing logs an error.
//   npm run test:browser          (needs `npx playwright install chromium` once)
//   HEADED=1 npm run test:browser (watch it play)
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { ROOT } = require('../helpers.cjs');

let chromium;
try { ({ chromium } = require('playwright')); } catch { /* not installed */ }
const PAGE = 'file://' + path.join(ROOT, 'dist', 'index.html') + '?notour';
const skip = !chromium ? 'playwright is not installed (npm install)' : !fs.existsSync(path.join(ROOT, 'dist', 'index.html')) ? 'no build (npm run build)' : false;

const PHONE = { viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { viewport: { width: 1440, height: 900 } };

let browser;
test.before(async () => { if (!skip) browser = await chromium.launch({ headless: !process.env.HEADED }); });
test.after(async () => { if (browser) await browser.close(); });

async function open(opts) {
  const ctx = await browser.newContext(opts);
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  await page.goto(PAGE);
  await page.waitForFunction(() => window.__solDunk && window.__solDunk.phase() === 'lobby', null, { timeout: 15000 });
  return { ctx, page, errors };
}

// start a run on a mode with a bot at the controls; go on until checkpoint `upto`, then cash out (or until it ends)
async function playRun(page, di, skill, upto) {
  await page.evaluate((d) => document.querySelector('#diff' + d).click(), di);
  await page.click('#playBtn');
  await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
  await page.evaluate((s) => { __solDunk.autoplay(s); __solDunk.tap(); }, skill);
  const seen = [];
  for (let i = 0; i < 1200; i++) {
    const ph = await page.evaluate(() => __solDunk.phase());
    if (ph === 'checkpoint') {
      const lvl = await page.evaluate(() => __solDunk.run.level);
      if (!seen.includes(lvl)) seen.push(lvl);
      if (lvl < upto) { await page.click('#goBtn'); await page.waitForTimeout(600); await page.evaluate(() => __solDunk.tap()); }
      else { await page.click('#cashBtn'); break; }
    } else if (ph === 'over') break;
    await page.waitForTimeout(100);
  }
  await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 15000 });
  await page.waitForTimeout(400);
  await page.evaluate(() => __solDunk.autoplay(null));
  return { seen, run: await page.evaluate(() => ({ total: __solDunk.run.total, level: __solDunk.run.level, bet: __solDunk.run.bet, lost: __solDunk.run.lost })) };
}

const bal = (page) => page.evaluate(() => __solDunk.bal());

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
  assert.ok(run.total > 1, 'level 2 pays more than 1x: ' + run.total);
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
