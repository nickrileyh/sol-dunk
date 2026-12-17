// Security round 165: players behind one public address (a phone carrier's, a campus's, a café's) share the address's
// request limit. A stranger with no account sent 650 quick requests and a signed-in player's level hand-in was refused
// for 20 seconds straight, long enough for the level to run out of time and the bet to be lost. A signed-in wallet's
// hand-ins now count only against that wallet's own limits.
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import E from '../../src/engine.cjs';
import B from '../../src/bot.cjs';

try {
  const srv = await bootServer({ RATE_LIMIT: '1' });
  const V = apiClient(srv.url); await V.signIn(); await V.api('/api/dev/faucet', { lamports: 1e9 });
  const st0 = await V.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'ipshare1' });
  const st = E.createState(E.generateLevel(st0.levelSeed, 0, 1)), bot = B.createBot('good', E.makeRng('ipshare')), taps = [0];
  let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  let n429 = 0;
  await Promise.all(Array.from({ length: 650 }, () => fetch(srv.url + '/api/config').then((r) => { if (r.status === 429) n429++; })));
  check(n429 > 0, 'a stranger with no account still meets the shared limit (' + n429 + ' of 650 refused)');
  check((await fetch(srv.url + '/api/run/level', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 429, 'and so does a hand-in with no sign-in');
  const r = await V.api('/api/run/level', { runId: st0.runId, level: 1, taps });
  check(r.status !== 429 && Array.isArray(r.outcomes), 'a signed-in player behind the same address still hands their level in: ' + JSON.stringify([r.status, r.error]));
  if (r.status === 'checkpoint') {
    const c = await V.api('/api/run/cashout', { runId: st0.runId });
    check(c.status !== 429, 'and cashes out: ' + c.status);
  }
  srv.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`ip share: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('ip share: all checks passed');
