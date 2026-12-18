// The winner check's settings (security round 161). A regular run counts at most SHARP_RUN_CAP x its bet toward the
// SHARP_RTP line, so a cap at or below the line turns the line off for regular runs: a steady 114% player (1.9x on 6
// runs in 10) was flagged at about 150 runs at the default cap of 2, and never in 600 runs at a cap of 1 or below. The
// other settings at 0 or below flag every account that is ahead at all. No server needed.
import { check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { createRequire } from 'node:module';
import { sharpAdd, sharpWhy, sharpResults } from '../lib/sharp.mjs';

const SOL = 1e9;
const err = (env) => loadConfig(env).errors.join(' | ');
check(!/SHARP_/.test(err({})), 'the defaults pass');
check(!/SHARP_/.test(err({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' })), '... on mainnet too');
for (const v of ['1.08', '1', '0.5', '-1']) check(/SHARP_RUN_CAP must be above SHARP_RTP/.test(err({ SHARP_RUN_CAP: v })), `a run cap of ${v} (not above the 1.08 line) is refused`);
check(/SHARP_RUN_CAP must be above SHARP_RTP/.test(err({ SHARP_RTP: '1.5', SHARP_RUN_CAP: '1.4' })), 'a cap below a raised line is refused');
check(!/SHARP_RUN_CAP/.test(err({ SHARP_RTP: '1.5', SHARP_RUN_CAP: '3' })), 'a cap above a raised line passes');
for (const v of ['1', '0.9', '-1']) check(/SHARP_RTP must be above 1/.test(err({ SHARP_RTP: v })), `a line of ${v} is refused`);
for (const v of ['0', '-1']) check(/SHARP_Z must be above 0/.test(err({ SHARP_Z: v })), `SHARP_Z at ${v} is refused`);
for (const k of ['SHARP_MIN_RUNS', 'SHARP_Z_MIN_RUNS']) check(/SHARP_MIN_RUNS and SHARP_Z_MIN_RUNS/.test(err({ [k]: '-1' })), `${k} below 1 is refused`);

// what the bound protects: the line flags this player at the default cap, and can't at a cap of 1
const flagAt = (env) => {
  const { CFG } = loadConfig(env), u = { wagered: 0, returned: 0, runs: 0 };
  let x = 3; const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let i = 0; i < 600; i++) {
    const bet = 0.1 * SOL, pay = rnd() < 0.6 ? 1.9 * bet : 0;
    u.wagered += bet; u.returned += pay; u.runs++; sharpAdd(u, bet, pay, true, CFG);
    const why = sharpWhy(u, CFG); if (why) return why;
  }
  return null;
};
check(flagAt({}) === 'high return', 'a steady 114% player is flagged by the line at the default cap: ' + flagAt({}));
check(flagAt({ SHARP_RUN_CAP: '1' }) !== 'high return', 'at a cap of 1 the line never flags them (why the cap must be above the line)');

// payouts round 27: a cash-out at checkpoint 1 that pays more than its bet counts as the winner check's evidence but
// not as a result for the new-account review. Hard's level 1, flown by the engine's own bots and cashed out (or lost)
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), PAY = require('../../src/paytable.cjs');
const HARD = E.DIFFS.length - 1;
const cp1Run = (skill, i) => {
  const st = E.createState(E.generateLevel('cp1w' + i, HARD, 1)), bot = B.createBot(skill, E.makeRng('cp1b' + i));
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); }
  return st.result === 'clear' ? E.applyLevel(PAY.PAYTABLE[HARD][0], st.outcomes, 1, E.DIFFS[HARD].maxWin, 0).total : 0;
};
const cp1Play = (skill, runs) => {
  const { CFG } = loadConfig({}), u = { wagered: 0, returned: 0, runs: 0 }, bet = 0.1 * SOL;
  for (let i = 0; i < runs; i++) {
    const pay = Math.floor(bet * cp1Run(skill, i));
    u.wagered += bet; u.returned += pay; u.runs++;
    if (pay > bet) sharpAdd(u, bet, pay, true, CFG, true); else if (pay < bet) sharpAdd(u, bet, pay, true, CFG);
    const why = sharpWhy(u, CFG); if (why) return { why, at: i + 1, results: sharpResults(u) };
  }
  return { why: null, at: runs, results: sharpResults(u), back: u.returned / u.wagered };
};
const bot = cp1Play('perfect', 300);
check(bot.why === 'steady winner' && bot.at === 75, 'a bot that cashes out every Hard level 1 it clears is limited as a steady winner at 75 results: ' + JSON.stringify(bot));
check(bot.results === 0, '... and none of those runs counted as results for the new-account review: ' + bot.results);
const pro = cp1Play('pro', 1500);
check(pro.why === null, 'a pro who always cashes out at Hard checkpoint 1 is not limited over 1500 runs: ' + JSON.stringify(pro));

console.log(failed() ? 'sharp slips: FAILED' : 'sharp slips: all checks passed');
process.exit(failed() ? 1 : 0);
