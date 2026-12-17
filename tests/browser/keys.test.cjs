// Keyboard at a checkpoint and in the lobby (7c6ebc1): Ctrl/Cmd/Alt+C is a copy, not a cash out, and Ctrl/Cmd+Enter
// doesn't go on; a plain C still cashes out. A held M flips the sound once, not on every repeat. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, DESKTOP, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const sound = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('soldunk.settings') || '{}').sound);

test('checkpoint keys: copying keeps the run, a plain C cashes it out', { skip, timeout: 120000 }, async () => {
  const { ctx, page, errors } = await open(DESKTOP);
  try {
    const b0 = await page.evaluate(() => __solDunk.bal()); // before the bet is taken
    await page.evaluate(() => document.querySelector('#diff0').click());
    await page.click('#playBtn');
    await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
    const b1 = await page.evaluate(() => __solDunk.bal());
    await page.evaluate(() => { __solDunk.autoplay('perfect'); __solDunk.tap(); });
    await page.waitForFunction(() => __solDunk.phase() === 'checkpoint' || __solDunk.phase() === 'over', null, { timeout: 60000 });
    await page.evaluate(() => __solDunk.autoplay(null));
    assert.equal(await page.evaluate(() => __solDunk.phase()), 'checkpoint', 'the perfect bot clears level 1');

    await page.waitForTimeout(1200); // past the card's arming delay
    await page.evaluate(() => { const a = document.activeElement; if (a && a.blur) a.blur(); });
    for (const k of ['Control+KeyC', 'Meta+KeyC', 'Alt+KeyC', 'Control+Enter', 'Meta+Enter']) {
      await page.keyboard.press(k);
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => __solDunk.phase()), 'checkpoint', k + ' keeps the run at the checkpoint');
    }
    assert.equal(await page.evaluate(() => __solDunk.bal()), b1, 'nothing paid out');
    await page.keyboard.press('KeyC');
    await page.waitForFunction(() => __solDunk.phase() === 'over' && document.getElementById('resTitle').textContent === 'Cashed out', null, { timeout: 10000 });
    const r = await page.evaluate(() => ({ bal: __solDunk.bal(), bet: __solDunk.run.bet, total: __solDunk.run.total, title: document.getElementById('resTitle').textContent }));
    assert.equal(r.title, 'Cashed out', 'a plain C cashes out');
    assert.ok(Math.abs(r.bal - b0 - (Math.round(r.bet * r.total * 1e9) / 1e9 - r.bet)) < 1e-6, 'paid at the checkpoint\'s multiplier: ' + JSON.stringify(r));
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test('a held M flips the sound once', { skip, timeout: 60000 }, async () => {
  const { ctx, page, errors } = await open(DESKTOP);
  try {
    const s0 = (await sound(page)) !== false;
    await page.keyboard.down('KeyM');
    // the browser's auto-repeat: keydowns with repeat set while the key stays down
    await page.evaluate(() => { for (let i = 0; i < 6; i++) window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyM', key: 'm', repeat: true, bubbles: true })); });
    await page.keyboard.up('KeyM');
    assert.equal(await sound(page), !s0, 'one flip for one press');
    await page.keyboard.press('KeyM');
    assert.equal(await sound(page), s0, 'the next press flips it back');
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
