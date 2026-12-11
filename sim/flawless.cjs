// A flawless player at every special (round 17, payouts): the bot that never mistimes a tap (skill "perfect") plays
// each twist at each prize, its level moving after every attempt as a player's does (src/special.cjs addSpecial),
// starting at the top of the scale, on the course set for that level, and this prints what it gets back of everything
// staked. The level staircase brings any player's return to TARGET (90%) as long as the course at the top level is
// harder than they can clear TARGET / prize of the time; a twist whose hardest course is too easy for the flawless bot
// at a prize (HARDEST × prize over SP.DEALT_MAX, 80%) isn't dealt to that prize (queuesFor), and those rows print "not dealt".
//
//   START_D=5 node sim/flawless.cjs [attempts per row = 300] [--all]
// START_D: the level it starts at (by default D_MAX); --all plays the pairs that aren't dealt too. Round 17, 2000
// attempts from level 5: before the fix 105-310% at nearly every pair; after, at most 93% (Heartbeat 5x).
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const os = require('os');
const E = require('../src/engine.cjs'), B = require('../src/bot.cjs'), SP = require('../src/special.cjs');
function row(recipe, slot, n) {
  const x = SP.SLOTS[slot];
  let Rt = SP.blank(); Rt.d[slot] = Math.min(SP.D_MAX, +(process.env.START_D || SP.D_MAX)); Rt.n = SP.SLOTS.map(() => ({ e: SP.FAST_TRIES }));
  let won = 0, top = 0;
  for (let i = 0; i < n; i++) {
    const d = SP.levelAt(Rt, slot), c = SP.courseFor(d, recipe, x);
    if (c.g === SP.GRADES.length - 1 && c.n === SP.N_MAX) top++;
    const st = E.createState(SP.generate('flawless|' + recipe + '|' + x + '|' + i, recipe, c.g, c.n));
    const bot = B.createBot('perfect', E.makeRng('flawless-bot|' + recipe + '|' + x + '|' + i));
    let tap = true;
    while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); }
    const w = st.outcomes.length >= c.n && st.result === 'clear';
    if (w) won++;
    Rt = SP.addSpecial(Rt, slot, w, st.outcomes.length);
  }
  return { recipe, x, rtp: (won * x) / n, top: top / n, dealt: SP.dealt(recipe, x) };
}
if (!isMainThread) { parentPort.postMessage(workerData.jobs.map(([r, s]) => row(r, s, workerData.n))); return; }
(async () => {
  const args = process.argv.slice(2), N = +(args.find((a) => /^\d+$/.test(a)) || 300), all = args.includes('--all');
  const jobs = [];
  for (const R of SP.RECIPES) SP.SLOTS.forEach((x, s) => { if (all || SP.dealt(R.id, x)) jobs.push([R.id, s]); });
  const W = Math.max(1, Math.min(os.cpus().length, jobs.length));
  const parts = await Promise.all(Array.from({ length: W }, (_, w) => new Promise((res, rej) => {
    const wk = new Worker(__filename, { workerData: { jobs: jobs.filter((_, i) => i % W === w), n: N } });
    wk.on('message', res); wk.on('error', rej);
  })));
  const rows = parts.flat().sort((a, b) => b.rtp - a.rtp);
  console.log(`flawless bot, ${N} attempts per twist and prize, starting at the top level; return of what it staked`);
  for (const r of rows) console.log(`${r.recipe.padEnd(10)} ${String(r.x).padStart(2)}x  ${(100 * r.rtp).toFixed(1).padStart(6)}%  on the hardest course ${(100 * r.top).toFixed(0).padStart(3)}%${r.dealt ? '' : '  (not dealt)'}`);
  const worst = rows.filter((r) => r.dealt)[0];
  console.log(`\nworst dealt pair: ${worst.recipe} at ${worst.x}x, ${(100 * worst.rtp).toFixed(1)}%`);
})();
