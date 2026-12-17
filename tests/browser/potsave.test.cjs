// Bug 34 (376fd28): the daily pot is read back from the device's save at boot. A damaged save must not show NaN or
// Infinity, stop entries or crash the pot screen: a day or course that can't be read starts a fresh pot, and any
// other part that can't be read is put right. Raw JSON on purpose: 1e999 reads back as Infinity. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const today = () => new Date().toISOString().slice(0, 10);
const seed = (pot) => `localStorage.setItem('soldunk.prefs', '{"tour":1}'); localStorage.setItem('soldunk.pot', ${JSON.stringify(pot)});`;

test('daily pot: a damaged save shows nothing broken and still takes an entry', { skip, timeout: 300000 }, async () => {
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 30) return; // the pot stops taking attempts just before midnight UTC
  const d = today(), S = '"seed":"0123456789abcdef"';
  const cases = [
    [`{"key":"<img src=x id=pwned>","open":1,${S},"me":{"attempts":2}}`, 'a day that isn\'t one'],
    [`{"key":"${d}","open":1,"seed":"zz","me":{"attempts":2}}`, 'a course that isn\'t hex'],
    [`{"key":"${d}","open":1,${S},"carryIn":1e999}`, 'an endless carried-in pool'],
    [`{"key":"${d}","open":1e999,${S}}`, 'an endless opening time'],
    [`{"key":"${d}","open":1,${S},"theme":"__proto__"}`, 'a theme that isn\'t one'],
    [`{"key":"${d}","open":1,${S},"me":{"attempts":1e999}}`, 'endless attempts'],
    [`{"key":"${d}","open":1,${S},"me":{"attempts":-3,"best":{"rings":1e999,"score":5,"taps":[1]}}}`, 'a best with endless rings'],
    [`{"key":"${d}","open":1,${S},"me":{"attempts":1,"best":{"rings":2,"score":5,"taps":["x"]}}}`, 'a best with taps in text'],
    [`{"key":"${d}","open":1,${S},"me":[1,2]}`, 'your entry as a list'],
  ];
  for (const [pot, why] of cases) {
    const { ctx, page, errors } = await open(PHONE, seed(pot));
    try {
      await page.click('#tabbar [data-tab="challenges"]');
      await page.waitForSelector('#chPot', { state: 'visible', timeout: 15000 });
      const v = await page.evaluate(() => {
        const p = __solDunk.pot(), card = document.getElementById('chPot').closest('.card, section, div').innerText;
        return {
          card: /Infinity|NaN|undefined/.test(card) || /Infinity|NaN|undefined/.test(document.getElementById('vChallenges').innerText),
          nums: [p.pool, p.entrants, p.fee].every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0),
          tries: p.me && p.me.attempts != null ? p.me.attempts : 0, best: p.me ? p.me.best : null, injected: document.querySelectorAll('#pwned').length,
        };
      });
      assert.equal(v.card, false, 'no NaN or Infinity on the pot (' + why + ')');
      assert.ok(v.nums, 'pool, entrants and entry are real amounts (' + why + ') ' + JSON.stringify(v));
      assert.ok(Number.isInteger(v.tries) && v.tries >= 0, 'attempts read as a whole number (' + why + ') ' + JSON.stringify(v));
      assert.equal(v.injected, 0, why);
      if (v.best) assert.ok(Number.isFinite(v.best.score) && Number.isFinite(v.best.rings), 'a best shown is a real one (' + why + ')');
      // entries still go through
      await page.click('#chPot');
      await page.waitForFunction(() => __solDunk.phase() === 'ready' && __solDunk.mode() === 'pot', null, { timeout: 15000 });
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});
