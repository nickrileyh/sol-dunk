// A request whose answer was lost (a dropped connection, or the server restarting for an update) can be sent again:
// a level's taps, Continue and Cash out get the answer they already had, and nothing is played or paid twice. The page
// retries these for up to half a minute (ServerBank.send in src/game.js), so a blip or a restart doesn't lose a run.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9;
function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return { taps: out, result: st.result };
}
try {
  const s = await bootServer();
  const c = apiClient(s.url); await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 2 * SOL });
  const bal = async () => (await c.api('/api/me')).balance;

  // a level, a checkpoint, the same level again
  let run, p, k = 0;
  for (;;) { // a run whose first level a perfect bot clears
    run = await c.api('/api/run/start', { difficulty: 0, lamports: 0.1 * SOL, clientSeed: 'retryseed' + k++ });
    p = taps(run.levelSeed, 0, 1, 'perfect', 'r' + k);
    if (p.result === 'clear' || k > 20) break;
    await c.api('/api/run/level', { runId: run.runId, level: 1, taps: p.taps });
  }
  const l1 = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: p.taps });
  check(l1.status === 'checkpoint', 'level 1 cleared to a checkpoint: ' + l1.status + ' ' + (l1.error || ''));
  const l1b = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: p.taps });
  check(l1b.again === true && l1b.status === 'checkpoint' && l1b.total === l1.total && l1b.balance === l1.balance, 'the same level again gets the same answer');
  const other = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: [0] });
  check(other.status === 400, 'the same level with other taps is refused');

  // Continue twice: the same level and seed, opened once
  const n1 = await c.api('/api/run/continue', { runId: run.runId, from: 1 });
  const n2 = await c.api('/api/run/continue', { runId: run.runId, from: 1 });
  check(n1.level === 2 && n2.again === true && n2.level === 2 && n2.levelSeed === n1.levelSeed, 'Continue again opens the same level once');
  check((await c.api('/api/run/continue', { runId: run.runId })).status === 400, 'a Continue without saying from where is refused while a level is open');
  const late = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: p.taps });
  check(late.again === true && late.status === 'checkpoint', 'a late copy of level 1 still gets its own answer, not level 2');

  // the server restarts mid-level (an update): the page sends the level again and gets the answer it would have had
  const p2 = taps(n1.levelSeed, 0, 2, 'perfect', 'r2');
  s.kill();
  const s2 = await bootServer({ DATABASE_URL: s.dbUrl });
  const c2 = apiClient(s2.url); c2.setToken(c.token);
  const l2 = await c2.api('/api/run/level', { runId: run.runId, level: 2, taps: p2.taps });
  check(l2.status === (p2.result === 'clear' ? 'checkpoint' : 'bust'), 'after a restart the level is played as usual: ' + l2.status + ' ' + (l2.error || ''));
  const l2b = await c2.api('/api/run/level', { runId: run.runId, level: 2, taps: p2.taps });
  check(l2b.again === true && l2b.status === l2.status && l2b.balance === l2.balance, 'and asked again, the same answer');
  if (l2.status === 'checkpoint') {
    const b0 = (await c2.api('/api/me')).balance;
    const co = await c2.api('/api/run/cashout', { runId: run.runId });
    const co2 = await c2.api('/api/run/cashout', { runId: run.runId });
    check(co.payoutLamports > 0 && co2.again === true && co2.payoutLamports === co.payoutLamports, 'Cash out again gets the same payout');
    check((await c2.api('/api/me')).balance === b0 + co.payoutLamports, 'and pays it once');
  } else {
    check(l2b.serverSeed === l2.serverSeed, 'a bust asked again reveals the same seed');
  }

  // another player's run can't be answered from this one
  const d = apiClient(s2.url); await d.signIn();
  check((await d.api('/api/run/level', { runId: run.runId, level: 1, taps: p.taps })).status === 404, 'another account gets nothing from this run');
  s2.kill();
  // a run left open (the page was reloaded): /api/me shows it, nothing else starts and a withdrawal waits, with words
  // that say where to look; at a checkpoint it can be cashed out from there
  {
    const o = await bootServer();
    const q = apiClient(o.url); await q.signIn(); await q.api('/api/dev/faucet', { lamports: 1 * SOL });
    check((await q.api('/api/me')).open === null, 'nothing open: /api/me says so');
    let r2, pp, kk = 0;
    for (;;) {
      r2 = await q.api('/api/run/start', { difficulty: 0, lamports: 0.1 * SOL, clientSeed: 'openseed' + kk++ });
      const me0 = await q.api('/api/me');
      if (kk === 1) check(me0.open && me0.open.id === r2.runId && me0.open.status === 'playing' && me0.open.kind === 'run' && me0.open.endsAt > Date.now() + 60_000, 'a level in flight shows as open, with when it ends by itself');
      if (kk === 1) check(me0.open && me0.open.endsAt > Date.now() + 75_000, 'its end time is the sweep’s real close (the course’s own time, the late allowance and 30 s, then one sweep), not PLAYING_TIMEOUT_MS + 15 s');
      pp = taps(r2.levelSeed, 0, 1, 'perfect', 'o' + kk);
      const lv = await q.api('/api/run/level', { runId: r2.runId, level: 1, taps: pp.taps });
      if (lv.status === 'checkpoint' || kk > 20) break;
    }
    const me1 = await q.api('/api/me');
    check(me1.open && me1.open.status === 'checkpoint' && me1.open.level === 1 && me1.open.potLamports === Math.floor(0.1 * SOL * me1.open.total), 'at a checkpoint it shows what it’s worth');
    const st = await q.api('/api/run/start', { difficulty: 0, lamports: 0.1 * SOL, clientSeed: 'openseedz' });
    check(st.status === 400 && /still open.*Wallet page/.test(st.error || ''), 'a new run is refused with words that say where to look: ' + st.error);
    const wd = await q.api('/api/withdraw', { lamports: 0.1 * SOL });
    check(/still open/.test(wd.error || ''), 'a withdrawal waits for it too');
    const co = await q.api('/api/run/cashout', { runId: me1.open.id });
    check(co.payoutLamports === me1.open.potLamports && (await q.api('/api/me')).open === null, 'cashed out from the Wallet page: the amount shown, and nothing open after');
    o.kill();
  }

  // a level in flight while the server was down gets the downtime on top of the late allowance, so it isn't voided
  for (const grace of ['120000', '0']) {
    const env = { MAX_LATE_MS: '1000', LATE_RATIO: '0', RESTART_GRACE_MS: grace };
    const a = await bootServer(env);
    const g = apiClient(a.url); await g.signIn(); await g.api('/api/dev/faucet', { lamports: 1 * SOL });
    await new Promise((r) => setTimeout(r, 5600)); // the server has noted it's alive
    const rr = await g.api('/api/run/start', { difficulty: 0, lamports: 0.1 * SOL, clientSeed: 'downseed' + grace });
    a.kill();
    await new Promise((r) => setTimeout(r, 3000)); // down for a few seconds
    const b = await bootServer({ ...env, DATABASE_URL: a.dbUrl });
    const h = apiClient(b.url); h.setToken(g.token);
    const lv = await h.api('/api/run/level', { runId: rr.runId, level: 1, taps: [0] });
    if (grace !== '0') check(lv.status === 'bust' || lv.status === 'checkpoint', 'a level in flight across a restart is played, not voided: ' + (lv.status + ' ' + (lv.error || '')));
    else check(lv.status === 400 && /voided/.test(lv.error || ''), 'with no restart allowance the same level is too late: ' + (lv.error || lv.status));
    b.kill();
  }
  check(/RESTART_GRACE_MS/.test(JSON.stringify((await import('../lib/config.mjs')).loadConfig({ NETWORK: 'mainnet-beta', RESTART_GRACE_MS: '900000' }).errors)), 'mainnet refuses a restart allowance over 5 minutes');
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`retry: ${failed()} check(s) failed`); process.exit(1); }
if (process.exitCode) process.exit(1);
console.log('retry: all checks passed');
