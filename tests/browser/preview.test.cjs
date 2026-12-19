// tools/preview.html, the page that frames a build with the autopilot flying it (29ad8ba added page=duel and page=pot):
// each way of opening it starts that kind of run in the frame and flies it, with no page errors. Served over http,
// since the preview reaches into its frame and file pages can't. Demo only: the demo's pretend SOL, never real SOL.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('../helpers.cjs');
const { skip, launch, close } = require('./lib.cjs');
let chromium;
try { ({ chromium } = require('playwright')); } catch { /* not installed */ }

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.cjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png' };
let server, base, browser;
test.before(async () => {
  await launch();
  if (skip) return;
  server = http.createServer((req, res) => {
    const p = path.normalize(path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true });
});
test.after(async () => { if (browser) await browser.close(); if (server) server.close(); await close(); });

async function preview(query, mode) {
  const ctx = await browser.newContext({ viewport: { width: 500, height: 900 } });
  const page = await ctx.newPage(), errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  try {
    await page.goto(base + '/tools/preview.html' + query);
    await page.waitForFunction(() => document.querySelector('iframe'), null, { timeout: 10000 });
    const frame = () => page.frames().find((f) => f !== page.mainFrame());
    await page.waitForFunction(() => { const w = document.querySelector('iframe').contentWindow; return w && w.__solDunk; }, null, { timeout: 15000 });
    // the frame starts that kind of run and the autopilot flies it past a ring
    await page.waitForFunction((m) => { const SD = document.querySelector('iframe').contentWindow.__solDunk; return SD.mode() === m && SD.phase() === 'play' && SD.run.st && SD.run.st.outcomes.length >= 1; }, mode, { timeout: 45000, polling: 200 });
    const got = await frame().evaluate(() => ({ mode: __solDunk.mode(), rings: __solDunk.run.st.outcomes.length }));
    return { got, errors };
  } finally { await ctx.close(); }
}

const cases = [['', 'practice'], ['?special=0', 'special'], ['?page=duel', 'duel'], ['?page=pot', 'pot']];
// The daily pot takes no new attempt in its last 4 minutes and closes just after midnight UTC, so a pot run started
// then never flies (it failed across midnight on Dec 18). From 23:55 to 00:02 UTC the pot case waits for the new day.
const potWait = () => { const t = Date.now() % 864e5, from = 864e5 - 5 * 60000, to = 2 * 60000; return t >= from ? 864e5 - t + to : t < to ? to - t : 0; };
for (const [q, mode] of cases) {
  test(`preview${q || ' (no query)'} flies a ${mode} run in its frame with no errors`, { skip, timeout: mode === 'pot' ? 90000 + 8 * 60000 : 90000 }, async () => {
    if (mode === 'pot' && potWait() > 0) await new Promise((r) => setTimeout(r, potWait()));
    const { got, errors } = await preview(q, mode);
    assert.equal(got.mode, mode);
    assert.ok(got.rings >= 1, 'the autopilot is flying it');
    assert.deepEqual(errors, []);
  });
}
