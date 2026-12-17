// Bug 32 (39dc6bf): a practice record's or a drill best's course is kept in prefs so it can be sent from Stats. A
// damaged one crashed Stats; now it is simply not offered, and a sound one still is. Raw JSON on purpose. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const SOUND = '{"v":17,"s":"aa11","c":"bb22","rings":5,"lv":[[0.5,1.2]]}';
async function sends(rec) {
  const prefs = `{"tour":1,"pracBest":[5,0],"drill":{"amp":9},"pracRec":[${rec},null],"drillRec":{"amp":${rec}}}`;
  const { ctx, page, errors } = await open(PHONE, `localStorage.setItem('soldunk.prefs', ${JSON.stringify(prefs)}); localStorage.setItem('soldunk.stats', '{"runs":3,"hoops":20,"swishes":5}');`);
  try {
    await page.click('#tabbar [data-tab="profile"]');
    await page.click('.menu-list button:has-text("Stats")');
    await page.waitForSelector('.recs.pr', { timeout: 5000 });
    const r = await page.evaluate(() => ({ sends: [...document.querySelectorAll('#pgBody .rec-send')].map((b) => b.textContent), bad: /Infinity|NaN|undefined/.test(document.getElementById('pgBody').innerText) }));
    assert.deepEqual(errors, [], rec);
    return r;
  } finally { await ctx.close(); }
}

test('stats: a damaged kept course is not offered to send and breaks nothing; a sound one is', { skip, timeout: 180000 }, async () => {
  // a sound course carries the engine's version (17); when the engine moves on, the sound case below says so
  const sound = SOUND;
  for (const rec of [
    sound.replace('[[0.5,1.2]]', '[["x"]]'), sound.replace('[[0.5,1.2]]', '[[1e999]]'), sound.replace('[[0.5,1.2]]', '"x"'),
    sound.replace('[[0.5,1.2]]', '[1,2]'), sound.replace('[[0.5,1.2]]', '[[],[],[],[],[],[],[],[],[]]'),
    sound.replace('"rings":5', '"rings":1e999'), sound.replace('"rings":5', '"rings":-1'), sound.replace('"rings":5', '"rings":"5"'),
    sound.replace('"s":"aa11"', '"s":7'), sound.replace('"c":"bb22"', '"c":null'), '5', '"x"', '[1]', 'null',
  ]) assert.deepEqual(await sends(rec), { sends: [], bad: false }, rec);
  const ok = await sends(sound);
  assert.deepEqual({ sends: ok.sends.slice().sort(), bad: ok.bad }, { sends: ['Send your Easy record course', 'Send your moving rings drill'], bad: false }, 'a sound kept course is offered (engine still v17?)');
});
