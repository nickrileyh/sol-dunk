// Security round 582: round 558 for the pot: a bot that loses 75 runs at the smallest bet, then plans its pot flight against a
// field of 30 honest entrants and wins first place. Does its pot prize wait for a person?
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), POTS = require('../../src/pots.cjs'), DU = require('../../src/duel.cjs');
const SOL = 1e9, ADMIN = 'a'.repeat(40);
const sv = await bootServer({ ADMIN_TOKEN: ADMIN, YOUNG_DAYS: '0.00001', YOUNG_WAGERED_LAMPORTS: '0', RATE_LIMIT: '0' });
const A = adminClient(sv.url, ADMIN);
const fly = (def, sk, salt) => { const st = E.createState(def), b = B.createBot(sk, E.makeRng(salt)), tp = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(b, st); if (tap && !st.done) tp.push(st.tick); } return tp; };
const bot = apiClient(sv.url); await bot.signIn(); await bot.api('/api/dev/faucet', { lamports: 0.5 * SOL });
for (let i = 0; i < 75; i++) { const st = await bot.api('/api/run/start', { difficulty: 0, lamports: 0.001 * SOL, clientSeed: 'padzero' + i }); await bot.api('/api/run/level', { runId: st.runId, level: 1, taps: [0] }); }
for (let i = 0; i < 30; i++) { const st = await bot.api('/api/run/start', { difficulty: 0, lamports: 0.001 * SOL, clientSeed: 'padlost' + i }); const r = await bot.api('/api/run/level', { runId: st.runId, level: 1, taps: fly(E.generateLevel(st.levelSeed, 0, 1), 'casual', 'pc' + i) }); if (r.status === 'checkpoint') await bot.api('/api/run/cashout', { runId: st.runId }); }
const me0 = await bot.api('/api/me');
let fee = 0, best = 0;
for (let k = 0; k < 50; k++) { // the honest field: one average flight each
  const c = apiClient(sv.url); await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const q = await c.api('/api/pot/start', { clientSeed: 'field' + k }); fee = q.feeLamports;
  const def = POTS.course(q.seed, q.theme); const r = await c.api('/api/pot/finish', { runId: q.runId, taps: fly(def, 'average', 'f' + k) });
}
const q = await bot.api('/api/pot/start', { clientSeed: 'planner' });
const def = POTS.course(q.seed, q.theme); let bt = null, br = -1, bs = -1; // the pot ranks by score, then rings: plan for the score (it once took 2nd under load)
for (let j = 0; j < 200; j++) { const t = fly(def, j % 2 ? 'good' : 'pro', 'pl' + j), st = E.createState(def); let i = 0; while (!st.done) { const tap = t[i] === st.tick; if (tap) i++; E.step(st, tap); } const rings = st.outcomes.length, sc = DU.score(st.outcomes); if (sc > bs || (sc === bs && rings > br)) { bs = sc; br = rings; bt = t; } }
const fin = await bot.api('/api/pot/finish', { runId: q.runId, taps: bt });
await fetch(sv.url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
await new Promise((r) => setTimeout(r, 1500));
const me = await bot.api('/api/me');
const info = (await A('/users/' + me.address)).user || {};
const w = await bot.api('/api/withdraw', { lamports: me.balance });
const rv = (await A('/reviews')).reviews.find((x) => x.kind === 'withdrawal' && x.ref === w.id);
const pg = rv && rv.details.playerGames;
console.log('pot planner | rings', br, '| score', bs, '| balance', me.balance / SOL, '| withdrawal', w.status, JSON.stringify(rv && rv.details.reasons));
check(me.balance > 1.2 * SOL && w.status === 'review' && rv && JSON.stringify(rv.details.reasons) === '["player-game winnings ahead"]', 'a pot planner\'s prize past 0.5 SOL waits for a person, though 75 cheap results lifted the new-account review: ' + JSON.stringify([me.balance, w.status, rv && rv.details.reasons]));
check(pg && pg.potAttempts === 1 && pg.potWonLamports > 0.5 * SOL && pg.netLamports > 0.5 * SOL, 'the person deciding sees its pot record: ' + JSON.stringify(pg));
await stopAll();
console.log(failed() ? 'pvp pot review: ' + failed() + ' FAILED' : 'pvp pot review: all checks passed');
process.exit(failed() ? 1 : 0);
