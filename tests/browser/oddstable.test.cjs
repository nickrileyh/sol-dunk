// 8e2976c: on phones under 375 wide the Odds & fairness table tightens its cells, so each level's total stands clear
// of the streak column and reads as one figure (Hard's "1.004 1.01–1.02×" ran together at 320); and a trophy's line
// under its name wraps balanced, never leaving one word alone ("Swish 3 / in a row", not "... a / row").
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, launch, close, open, PHONE } = require('./lib.cjs');

test.before(launch);
test.after(close);

const init = `localStorage.setItem('soldunk.prefs', '{"tour":1}');`;
async function page_(page, row) {
  await page.click('#tabbar [data-tab="profile"]');
  await page.click(`.menu-list button:has-text("${row}")`);
  await page.waitForTimeout(600);
}

test('Odds table under 375 wide: each total is one figure on one line, clear of the streak column, on Easy and Hard', { skip, timeout: 120000 }, async () => {
  for (const w of [320, 360]) {
    const { ctx, page, errors } = await open({ ...PHONE, viewport: { width: w, height: 760 } }, init);
    await page_(page, 'Odds');
    await page.waitForSelector('.tbl td.tot', { timeout: 5000 });
    for (let t = 0; t < 2; t++) {
      await page.click(`#oddsSeg button[data-t="${t}"]`);
      await page.waitForTimeout(500);
      const rows = await page.evaluate(() => {
        const txt = (td) => { const r = document.createRange(); r.selectNodeContents(td); const q = [...r.getClientRects()].filter((x) => x.width > 0); return { l: Math.min(...q.map((x) => x.left)), r: Math.max(...q.map((x) => x.right)), lines: new Set(q.map((x) => Math.round(x.top))).size }; };
        const tbl = document.querySelector('.tbl').getBoundingClientRect();
        return [...document.querySelectorAll('.tbl tbody tr')].filter((tr) => tr.getBoundingClientRect().width > 0).map((tr) => {
          const td = tr.children, st = txt(td[3]), tot = txt(td[4]);
          return { tot: td[4].textContent, lines: tot.lines, gap: Math.round(tot.l - st.r), over: [...td].some((c) => c.scrollWidth > c.clientWidth + 1), inside: tot.r <= tbl.right + 0.5 && tbl.right <= innerWidth + 0.5 };
        });
      });
      const why = w + ' tier ' + t + ' ' + JSON.stringify(rows);
      assert.equal(rows.length, 8, why);
      for (const r of rows) {
        assert.equal(r.lines, 1, 'total on one line: ' + why);
        assert.ok(r.gap >= 8, 'total clear of the streak figure: ' + why);
        assert.ok(!r.over && r.inside, 'nothing cut off, table on the screen: ' + why);
      }
    }
    assert.deepEqual(errors, [], String(w));
    await ctx.close();
  }
});

test('Trophies at 320: a line under a trophy name that wraps never leaves one word alone', { skip, timeout: 90000 }, async () => {
  const { ctx, page, errors } = await open({ ...PHONE, viewport: { width: 320, height: 700 } }, init);
  await page_(page, 'Trophies');
  await page.waitForSelector('.tro', { timeout: 5000 });
  const lines = await page.evaluate(() => [...document.querySelectorAll('.tro > b + span')].map((s) => {
    const node = s.firstChild, text = node && node.nodeType === 3 ? node.textContent : '', words = [], re = /\S+/g; let m;
    while ((m = re.exec(text))) { const r = document.createRange(); r.setStart(node, m.index); r.setEnd(node, m.index + m[0].length); words.push(Math.round(r.getBoundingClientRect().top)); }
    const tops = [...new Set(words)];
    return { text, lines: tops.length, last: words.filter((t) => t === tops[tops.length - 1]).length };
  }));
  const wrapped = lines.filter((l) => l.lines > 1);
  assert.ok(lines.length >= 10, JSON.stringify(lines));
  for (const l of wrapped) assert.ok(l.last >= 2, 'no word alone on the last line: ' + JSON.stringify(l));
  assert.deepEqual(errors, []);
  await ctx.close();
});
