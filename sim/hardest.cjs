// The hardest special course: how often a flawless player clears it (round 9, payouts).
//
// A level past the hardest full-length course (the last grade, N_MAX rings) still gets that course (src/special.cjs
// courseFor), and the fit's chance there runs past what the bots were measured on: for some twists it reads about
// 100% though the flawless bot (skill "perfect", which never mistimes a tap) clears only about 1 in 5, and some of
// these courses no bot can clear at all. So the specials show that course's chance as at most the flawless bot's.
// This plays it on N fixed seeds per twist and, with --write, puts the result in src/special.cjs (HARDEST).
// Re-run it when the physics, the bot, a twist or GRADES change, as for sim/special.cjs.
//
//   node sim/hardest.cjs [seeds per twist = 1000] [--write]
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const os = require('os'), fs = require('fs'), path = require('path');
const E = require('../src/engine.cjs'), B = require('../src/bot.cjs'), SP = require('../src/special.cjs');
const G = SP.GRADES.length - 1, NR = SP.N_MAX;
function clears(recipe, seed, skill, k) {
  const st = E.createState(SP.generate('hardest|' + recipe + '|' + seed, recipe, G, NR));
  const bot = B.createBot(skill, E.makeRng('hardest-bot|' + skill + '|' + recipe + '|' + seed + '|' + k));
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); }
  return st.outcomes.length >= NR;
}
if (!isMainThread) {
  const out = [];
  for (const recipe of workerData.recipes) {
    let pf = 0, pro = 0;
    for (let i = 0; i < workerData.n; i++) { if (clears(recipe, i, 'perfect', 0)) pf++; if (clears(recipe, i, 'pro', 0)) pro++; }
    out.push({ recipe, perfect: pf / workerData.n, pro: pro / workerData.n });
  }
  parentPort.postMessage(out);
  return;
}
(async () => {
  const args = process.argv.slice(2), write = args.includes('--write'), N = +(args.find((a) => /^\d+$/.test(a)) || 1000);
  const ids = SP.RECIPES.map((r) => r.id), W = Math.max(1, Math.min(os.cpus().length, ids.length)), t0 = Date.now();
  const parts = await Promise.all(Array.from({ length: W }, (_, w) => new Promise((res, rej) => {
    const wk = new Worker(__filename, { workerData: { recipes: ids.filter((_, i) => i % W === w), n: N } });
    wk.on('message', res); wk.on('error', rej);
  })));
  const rows = parts.flat().sort((a, b) => ids.indexOf(a.recipe) - ids.indexOf(b.recipe));
  console.log(`hardest special course (grade ${G}, ${NR} rings), engine v${E.VERSION}: ${N} seeds per twist`);
  console.log('twist        flawless   pro bot   fit at the top level (shown before)');
  for (const r of rows) console.log(`  ${r.recipe.padEnd(10)} ${(r.perfect * 100).toFixed(1).padStart(6)}%  ${(r.pro * 100).toFixed(1).padStart(6)}%   ${(SP.clearP(r.recipe, G, NR, SP.D_MAX) * 100).toFixed(1).padStart(6)}%`);
  if (write) {
    const file = path.join(__dirname, '../src/special.cjs'), src = fs.readFileSync(file, 'utf8');
    const re = /(\/\/ @@HARDEST@@[^\n]*\n(?:[^\n]*\n)*?  const HARDEST = )\{[^}]*\}(;)/;
    if (!re.test(src)) throw new Error('no HARDEST block in src/special.cjs');
    const body = '{ ' + rows.map((r) => `${r.recipe}: ${+r.perfect.toFixed(3)}`).join(', ') + ' }';
    fs.writeFileSync(file, src.replace(re, (m, a, c) => a + body + c));
    console.log('\nwrote HARDEST into src/special.cjs');
  }
  console.log(`time ${((Date.now() - t0) / 1000).toFixed(0)} s`);
})();
