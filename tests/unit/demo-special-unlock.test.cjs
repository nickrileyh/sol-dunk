// The demo's special levels open on the same play as the server's (security round 306): a regular run's bet counts once
// the run is over, and not when it was cashed out at checkpoint 1 or for no more than its bet. Before, the demo counted
// every bet the moment the run started. The demo bank's _over() is pulled out of src/game.js and run with stand-ins.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'game.js'), 'utf8');
const m = src.match(/\n    _over\(paid, cashout\) \{\n([\s\S]*?)\n    \},\n/);
const round9 = (x) => Math.round(x * 1e9) / 1e9;
function over(cur, paid, cashout, stats) {
  const DemoRake = { add() {}, pay() {} }, DemoMissions = { play: () => [], run: () => ({ ready: [] }) }, wallet = { balance: 0 };
  const fn = new Function('paid', 'cashout', 'round9', 'stats', 'wallet', 'DemoRake', 'DemoMissions', 'saveAll', m[1]);
  fn.call({ cur }, paid, cashout, round9, stats, wallet, DemoRake, DemoMissions, () => {});
  return stats;
}

test('the demo bank\'s _over() can be found', () => assert.ok(m, 'no _over(paid, cashout) block in src/game.js'));

test('a run start doesn\'t count toward the specials', () => {
  const start = src.match(/\n    stats\.runs\+\+; stats\.wagered = round9\(stats\.wagered \+ bet\)[^\n]*\n/);
  assert.ok(start, 'the run start line moved');
  assert.ok(!/runPlayed/.test(start[0]), 'the run start still adds the bet to runPlayed: ' + start[0]);
});

test('only a run that ends with its bet at risk counts', () => {
  const run = (level, total) => ({ pc: 1, bet: 0.1, level, total, levels: [] });
  assert.strictEqual(over(run(1, 1.2), true, true, { runPlayed: 0 }).runPlayed, 0, 'checkpoint 1 cash-out');
  assert.strictEqual(over(run(3, 1), true, true, { runPlayed: 0 }).runPlayed, 0, 'cash-out for the bet back');
  assert.strictEqual(over(run(3, 1.5), true, true, { runPlayed: 0 }).runPlayed, 0.1, 'cash-out for more than the bet');
  assert.strictEqual(over(run(1, 1), false, false, { runPlayed: 0.2 }).runPlayed, 0.3, 'a bust');
  assert.strictEqual(over(run(4, 3), true, false, { runPlayed: 0 }).runPlayed, 0.1, 'a max win');
  assert.strictEqual(over({ bet: 0.1, level: 1, total: 1.2, levels: [] }, true, true, { runPlayed: 0.1 }).runPlayed, 0.1, 'a run from before this rule counted at its start');
});
