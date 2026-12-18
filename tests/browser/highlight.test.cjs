// 6ab1239: the result card's highlight chips. A chip that has to wrap now reads as two even lines with room between
// them (text-wrap balance, line-height 1.25), not a cramped line and an orphan word; one line is as tall as before;
// and the row gets 360px where the card has room, so the longest common highlight stays on one line on a wide screen.
// The chips here are set in the card the game really drew, after a real run, so the stylesheet is what is tested.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open, playRun, PHONE, DESKTOP } = require('./lib.cjs');

test.before(launch);
test.after(close);

const LONG = 'One swish short of your longest streak, 6 in a row';
const SHORT = '3 dead centers';

async function chips(opts) {
  const { ctx, page, errors } = await open(opts, `localStorage.setItem('soldunk.prefs', '{"tour":1}');`);
  await playRun(page, 0, 'perfect', 1);
  await page.waitForTimeout(700); // the card settles
  const m = await page.evaluate(([LONG, SHORT]) => {
    const hl = document.getElementById('resHl');
    hl.innerHTML = [SHORT, LONG].map((x) => '<span>' + x + '</span>').join('');
    const one = (el) => {
      const r = document.createRange(); r.selectNodeContents(el.firstChild);
      const rects = [...r.getClientRects()].filter((q) => q.width > 1), lines = [];
      for (const q of rects) { const l = lines.find((x) => Math.min(x.b, q.bottom) - Math.max(x.t, q.top) > q.height / 2); if (l) { l.w += q.width; } else lines.push({ t: q.top, b: q.bottom, w: q.width }); }
      lines.sort((a, b) => a.t - b.t);
      const b = el.getBoundingClientRect(), H = hl.getBoundingClientRect();
      return { lines: lines.length, widths: lines.map((l) => Math.round(l.w)), pitch: lines.length > 1 ? lines[1].t - lines[0].t : 0, h: b.height, inside: b.left >= H.left - 0.5 && b.right <= H.right + 0.5 && b.right <= innerWidth };
    };
    const [s, l] = [...hl.children];
    return { hlw: Math.round(hl.getBoundingClientRect().width), font: parseFloat(getComputedStyle(s).fontSize), short: one(s), long: one(l) };
  }, [LONG, SHORT]);
  await ctx.close();
  return { m, errors };
}

const even = (c) => Math.min(...c.widths) / Math.max(...c.widths);

test('result card highlights: on the smallest phone the long one wraps in two even lines with room between, one line stays its old height', { skip, timeout: 90000 }, async () => {
  const { m, errors } = await chips({ ...PHONE, viewport: { width: 320, height: 700 } });
  const why = JSON.stringify(m);
  assert.equal(m.short.lines, 1, why);
  assert.ok(m.short.h >= 24 && m.short.h <= 30, 'one-line chip about 26.5px tall, as before: ' + why);
  assert.equal(m.long.lines, 2, why);
  assert.ok(even(m.long) >= 0.6, 'the two lines are close in width, no orphan word: ' + why);
  assert.ok(m.long.pitch >= m.font * 1.2, 'room between the lines (line-height 1.25): ' + why);
  assert.ok(m.short.inside && m.long.inside, 'chips stay inside the row and the screen: ' + why);
  assert.deepEqual(errors, []);
});

test('result card highlights: on a 390 phone both chips keep to one line at the same height', { skip, timeout: 90000 }, async () => {
  const { m, errors } = await chips(PHONE);
  const why = JSON.stringify(m);
  assert.equal(m.short.lines, 1, why);
  assert.equal(m.long.lines, 1, why);
  assert.ok(Math.abs(m.short.h - m.long.h) < 1 && m.short.h >= 24 && m.short.h <= 30, why);
  assert.ok(m.short.inside && m.long.inside, why);
  assert.deepEqual(errors, []);
});

test('result card highlights: on a wide screen the row is 360 wide and the long highlight keeps to one line', { skip, timeout: 90000 }, async () => {
  const { m, errors } = await chips(DESKTOP);
  const why = JSON.stringify(m);
  assert.ok(m.hlw >= 355 && m.hlw <= 360, 'highlight row 360 wide where the card has room: ' + why);
  assert.equal(m.long.lines, 1, why);
  assert.equal(m.short.lines, 1, why);
  assert.ok(m.long.inside, why);
  assert.deepEqual(errors, []);
});
