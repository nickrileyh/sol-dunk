// Shared pieces for the browser tests: the built page, a browser per file, and a scripted run with the game's autopilot.
const path = require('path');
const fs = require('fs');
const { ROOT } = require('../helpers.cjs');

let chromium;
try { ({ chromium } = require('playwright')); } catch { /* not installed */ }
const PAGE = 'file://' + path.join(ROOT, 'index.html') + '?notour';   // the page GitHub Pages serves (built without comments)
const skip = !chromium ? 'playwright is not installed (npm install)' : !fs.existsSync(path.join(ROOT, 'index.html')) ? 'no build (npm run build)' : false;

const PHONE = { viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { viewport: { width: 1440, height: 900 } };

let browser;
async function launch() { if (!skip) browser = await chromium.launch({ headless: !process.env.HEADED }); }
async function close() { if (browser) await browser.close(); }

async function open(opts, init) {
  const ctx = await browser.newContext(opts);
  if (init) await ctx.addInitScript(init); // runs before the game's own scripts, on every load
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

module.exports = { PAGE, skip, PHONE, DESKTOP, launch, close, open, playRun, bal };
