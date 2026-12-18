// 2b06ec1: on phones under 360 wide a mission row's ring is 30px (36 elsewhere) with smaller gaps, so a mission's
// name has room for "Swish a green ring" on one line. Measured on the Missions tab as the game draws it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open, PHONE } = require('./lib.cjs');

test.before(launch);
test.after(close);

async function rows(opts) {
  const { ctx, page, errors } = await open(opts, `localStorage.setItem('soldunk.prefs', '{"tour":1}');`);
  await page.click('#tabbar [data-tab="missions"]');
  await page.waitForFunction(() => [...document.querySelectorAll('.mrow')].some((e) => e.getBoundingClientRect().width > 0), null, { timeout: 8000 });
  await page.waitForTimeout(500);
  const m = await page.evaluate(() => {
    const vis = [...document.querySelectorAll('.mrow')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    const out = vis.map((row) => {
      const ring = row.querySelector('.mring').getBoundingClientRect(), mt = row.querySelector('.mt').getBoundingClientRect(), x = row.querySelector('.mxp'), xr = x ? x.getBoundingClientRect() : null, r = row.getBoundingClientRect();
      return { name: row.querySelector('.mt b').textContent, ring: Math.round(ring.width), ringH: Math.round(ring.height), mt: mt.width, clear: !xr || xr.width === 0 || mt.right <= xr.left + 0.5, fits: r.right <= innerWidth + 0.5 && (!xr || xr.right <= r.right + 0.5) };
    });
    // how wide "Swish a green ring" is in a mission name's own type, on one line
    const b = vis[0].querySelector('.mt b'), probe = document.createElement('b');
    probe.className = b.className; probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;display:inline-block'; probe.textContent = 'Swish a green ring';
    b.parentNode.appendChild(probe); const need = probe.getBoundingClientRect().width; probe.remove();
    return { n: vis.length, need, minMt: Math.min(...out.map((o) => o.mt)), rows: out };
  });
  await ctx.close();
  return { m, errors };
}

test('Missions on a 320 phone: a 30px ring leaves each name room for "Swish a green ring" on one line; 36px at 390', { skip, timeout: 90000 }, async () => {
  const small = await rows({ ...PHONE, viewport: { width: 320, height: 700 } });
  const wide = await rows(PHONE);
  const why = JSON.stringify({ small: small.m, wide: { n: wide.m.n, ring: wide.m.rows.map((r) => r.ring) } });
  assert.ok(small.m.n >= 3, 'mission rows show: ' + why);
  for (const r of small.m.rows) {
    assert.equal(r.ring, 30, why); assert.equal(r.ringH, 30, why);
    assert.ok(r.clear && r.fits, 'name and reward side by side, inside the screen: ' + JSON.stringify(r));
  }
  assert.ok(small.m.minMt >= small.m.need, '"Swish a green ring" fits every name column at 320: ' + why);
  for (const r of wide.m.rows) { assert.equal(r.ring, 36, why); assert.ok(r.clear && r.fits, JSON.stringify(r)); }
  assert.deepEqual(small.errors, []); assert.deepEqual(wide.errors, []);
});
