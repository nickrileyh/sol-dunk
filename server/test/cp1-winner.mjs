// The winner check sees cash-outs at checkpoint 1 that pay more than the bet (payouts round 27). Since round 24 a
// checkpoint 1 cash-out has counted for nothing: no mission play, rakeback or trophy SOL, and no results for a new
// account to work off. It was left out of the winner check too, and Hard's level 1 pays 1.001x a hoop or more, so a bot
// that clears it every time and cashes out gets about 101.9% back with nothing at risk. It swishes about 96% of rings,
// under the swish check's 97%, so nothing flagged it. Now those runs count as the winner check's evidence (not as
// results for the new-account review), and the account is limited as a steady winner once it has SHARP_Z_MIN_RUNS of
// them (10 here, with SHARP_Z at 3, so the test stays well under the swish check's 120 rings and is quick).
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, ADM = 'cp1-winner-admin-token-0123456789abcdef', HARD = E.DIFFS.length - 1, BET = 10_000_000, Z_RUNS = 10;
const taps = (seed, salt) => {
  const st = E.createState(E.generateLevel(seed, HARD, 1)), bot = B.createBot('perfect', E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
};
try {
  const s = await bootServer({ ADMIN_TOKEN: ADM, SHARP_Z_MIN_RUNS: String(Z_RUNS), SHARP_Z: '3' });
  const c = apiClient(s.url), A = admin(s.url, ADM);
  await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2 * SOL });
  let cashed = 0, lost = 0, ahead = 0, flaggedAt = null;
  for (let k = 0; k < Z_RUNS + 10 && flaggedAt == null; k++) {
    const r = await c.api('/api/run/start', { difficulty: HARD, lamports: BET, clientSeed: 'cp1win' + k });
    check(r.status === 200, 'a Hard run starts: ' + r.error);
    const l = await c.api('/api/run/level', { runId: r.runId, level: 1, taps: taps(r.levelSeed, 'w' + k) });
    if (l.status === 'checkpoint') {
      const co = await c.api('/api/run/cashout', { runId: r.runId });
      check(co.payoutLamports > BET, 'a Hard checkpoint 1 cash-out pays more than the bet: ' + co.payoutLamports);
      cashed++; ahead += co.payoutLamports - BET;
    } else lost++;
    if ((await c.api('/api/me')).flagged) flaggedAt = k + 1;
  }
  if (process.env.VERBOSE) console.log('cashed, lost, ahead, flagged at', cashed, lost, ahead, flaggedAt);
  check(cashed >= Z_RUNS && lost <= 2, 'the bot cleared level 1 nearly every time: ' + [cashed, lost]);
  check(ahead > 0, 'and came out ahead at no risk: ' + ahead);
  check(flaggedAt != null && flaggedAt < 20, 'the account is limited before the swish check could judge it (20 runs, 120 rings): ' + flaggedAt);
  const rv = (await A('/reviews')).reviews || [];
  const flag = rv.find((x) => x.kind === 'flag');
  check(flag && flag.details && flag.details.reason === 'steady winner', 'as a steady winner: ' + JSON.stringify(flag && flag.details && flag.details.reason));
  s.kill();
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
if (failed()) { console.log(`cp1-winner: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('cp1-winner: all checks passed');
