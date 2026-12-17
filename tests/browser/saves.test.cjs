// Bugs 28 to 31 (de72ace, a98dedd, e59168d, 7389915): the device's save is read back at boot, and an edited or damaged
// one must not show NaN, Infinity, ∞ or [object Object], stop the game starting, hide today's specials or crash
// practice. Each part that can't be read is put right or left to the game's own default. Raw JSON on purpose: 1e999
// reads back as Infinity. Demo only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { skip, PHONE, launch, close, open } = require('./lib.cjs');

test.before(launch);
test.after(close);

const today = () => new Date().toISOString().slice(0, 10);
const BAD = /NaN|Infinity|∞|\[object Object\]|undefined/;
const seed = (o) => Object.entries(Object.assign({ prefs: '{"tour":1}' }, o)).map(([k, v]) => `localStorage.setItem('soldunk.${k}', ${JSON.stringify(v)});`).join(' ');
const near = (s, re) => { const m = re.exec(s); return m ? s.slice(Math.max(0, m.index - 60), m.index + 40) : ''; };

async function lobby(page) { await page.reload(); await page.waitForFunction(() => __solDunk.phase() === 'lobby', null, { timeout: 15000 }); }
// the text of every view these saves feed: lobby, Missions, Challenges, Profile, and Profile's Stats and Trophies
async function sweep(page) {
  const out = [];
  const read = async (where) => out.push([where, await page.evaluate(() => document.body.innerText)]);
  await read('lobby');
  await page.click('#tabbar [data-tab="missions"]'); await page.waitForTimeout(400); await read('missions');
  await page.click('#tabbar [data-tab="challenges"]'); await page.waitForTimeout(600); await read('challenges');
  await page.click('#tabbar [data-tab="profile"]'); await page.waitForTimeout(400); await read('profile');
  for (const p of ['Stats', 'Trophies']) {
    await lobby(page);
    await page.click('#tabbar [data-tab="profile"]');
    await page.click(`.menu-list button:has-text("${p}")`); await page.waitForTimeout(500); await read(p);
  }
  return out;
}
function clean(views, why) { for (const [where, text] of views) assert.ok(!BAD.test(text), `${where} shows nothing broken (${why}): …${near(text, BAD)}…`); }

test('bug 28: damaged special and duel saves keep today\'s specials and show whole counts', { skip, timeout: 300000 }, async () => {
  const d = today();
  const cases = [
    [{ special: `{"day":"${d}","wins":[0,0,0]}`, duel: `{"day":"${d}","w":1e999,"l":"x","d":-2,"lv":1e999}` }, 'no tries, endless duel wins'],
    [{ special: `{"day":"${d}","tries":"x","wins":["x",1e999,"2"]}`, duel: `{"day":"${d}","w":2.7,"l":null,"last":5}` }, 'tries as a word, endless wins'],
    [{ special: `{"day":"${d}","tries":[1e999,-1,2.5],"wins":7}`, duel: '[1,2]' }, 'endless tries, wins as a number, duel as a list'],
    [{ special: `{"day":"${d}","tries":{"0":3},"wins":null}`, duel: '"x"' }, 'tries as a record, duel as a word'],
  ];
  for (const [save, why] of cases) {
    const { ctx, page, errors } = await open(PHONE, seed(save));
    try {
      await page.waitForFunction(() => { const s = __solDunk.special(), u = __solDunk.duel(); return s && s.specials && u && u.today; }, null, { timeout: 15000 });
      const v = await page.evaluate(() => {
        const s = __solDunk.special(), u = __solDunk.duel(), whole = (x) => Number.isInteger(x) && x >= 0;
        return { n: s.specials.length, me: s.specials.map((c) => c.me), ok: s.specials.every((c) => whole(c.me.tries) && whole(c.me.wins)), today: u.today, duelOk: ['w', 'l', 'd'].every((k) => whole(u.today[k])) };
      });
      assert.ok(v.n > 0, 'today\'s specials are on offer (' + why + ')');
      assert.ok(v.ok, 'special tries and wins are whole numbers (' + why + ') ' + JSON.stringify(v.me));
      assert.ok(v.duelOk, 'duel counts are whole numbers (' + why + ') ' + JSON.stringify(v.today));
      clean(await sweep(page), why);
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});

test('bugs 29 and 30: damaged missions, rakeback, card name, totals and trophy claims show nothing broken', { skip, timeout: 300000 }, async () => {
  const cases = [
    ['{"ms":{"dp":"x","wp":1e999,"ready":-1,"wd":"y","wdd":5,"d":[null,"x",{"p":1e999,"done":1}],"w":[5]}}', 'missions with words, endless amounts and a mission that isn\'t one'],
    ['{"ms":[1,2],"rb":[3]}', 'missions and rakeback as lists'],
    ['{"rb":{"acc":"x","ready":1e999,"paid":null,"v":-3,"w":["a",1e999],"k":"z","rec":{"r":{"0":[1e999,"x"],"bad":5},"n":"x","nb":1e999}}}', 'rakeback with words and endless amounts'],
    ['{"card":{"name":{"a":1}},"tot":{"swish":1e999,"perfect":"x","streak":1e999,"rbest":2.5}}', 'a card name that is a record and endless totals'],
    ['{"card":{"name":5},"troc":{"swish1":1e999,"cp1":"x","nope":"y"}}', 'a card name that is a number and trophy claims that can\'t be read'],
  ];
  for (const [profile, why] of cases) {
    const { ctx, page, errors } = await open(PHONE, seed({ profile }));
    try {
      const v = await page.evaluate(() => {
        const p = __solDunk.profile, fin = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
        const ms = p.ms ? ['dp', 'wp', 'ready', 'wd'].every((k) => p.ms[k] == null || fin(p.ms[k])) && ['d', 'w'].every((k) => !Array.isArray(p.ms[k]) || p.ms[k].every((m) => m && typeof m === 'object' && fin(m.p))) : true;
        const rb = p.rb ? ['acc', 'ready', 'paid', 'v'].every((k) => p.rb[k] == null || fin(p.rb[k])) && (!Array.isArray(p.rb.w) || p.rb.w.every(fin)) : true;
        const tot = ['swish', 'perfect', 'streak', 'rbest'].every((k) => p.tot[k] == null || (fin(p.tot[k]) && Number.isInteger(p.tot[k])));
        const troc = Object.values(p.troc || {}).every(fin);
        return { ms, rb, tot, troc, name: typeof p.card.name, claimed: Object.keys(p.troc || {}) };
      });
      assert.ok(v.ms, 'missions read back as real amounts (' + why + ')');
      assert.ok(v.rb, 'rakeback reads back as real amounts (' + why + ')');
      assert.ok(v.tot, 'totals are whole numbers (' + why + ')');
      assert.ok(v.troc, 'trophy claims are real amounts (' + why + ')');
      assert.equal(v.name, 'string', why);
      if (/troc/.test(profile)) assert.ok(v.claimed.includes('swish1') && v.claimed.includes('cp1'), 'a trophy marked claimed stays claimed ' + JSON.stringify(v.claimed));
      clean(await sweep(page), why);
      // the game still starts
      await lobby(page);
      await page.click('#playBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});

test('bug 31: damaged play preferences show no NaN and still play and practise', { skip, timeout: 300000 }, async () => {
  const cases = [
    ['{"tour":1,"di":"x","bet":"y"}', 'a mode and bet that are words'],
    ['{"tour":1,"di":9,"bet":1e999,"pracReach":5,"pracBest":"x","pracSw":[1e999,"z"]}', 'a mode out of range, an endless bet, practice records that aren\'t lists'],
    ['{"tour":1,"di":0.5,"bet":-1,"pracRec":[5,"x"],"got":5,"met":[1],"drill":"x","drillRec":3,"pracClears":1e999}', 'a half mode, a negative bet, records that aren\'t records'],
    ['{"tour":1,"di":1,"bet":0.05,"pracReach":[1e999,-2],"pracBest":[1e999],"pracClears":"x"}', 'endless practice reach and best'],
  ];
  for (const [prefs, why] of cases) {
    const { ctx, page, errors } = await open(PHONE, seed({ prefs }));
    try {
      const v = await page.evaluate(() => { const p = __solDunk.prefs; return { di: p.di, bet: p.bet }; });
      assert.ok(Number.isInteger(v.di) && v.di >= 0 && v.di < 2, 'a mode the game has (' + why + ') ' + JSON.stringify(v));
      assert.ok(Number.isFinite(v.bet) && v.bet > 0, 'a real bet (' + why + ') ' + JSON.stringify(v));
      clean(await sweep(page), why);
      await lobby(page);
      await page.click('#playBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await lobby(page);
      await page.click('#practiceBtn');
      await page.waitForFunction(() => __solDunk.phase() === 'ready', null, { timeout: 10000 });
      await page.evaluate(() => __solDunk.tap());
      await page.waitForFunction(() => __solDunk.phase() === 'over', null, { timeout: 90000 });
      assert.deepEqual(errors, [], why);
    } finally { await ctx.close(); }
  }
});
