// The server's clock (lib/clock.mjs). A jump of the wall clock (time sync stepping it, a paused VM catching up)
// used to void every level in flight as handed in too late or too fast: an honest player's bet lost to the server's
// clock. Now a level's time is also measured on a clock that can't jump, and only voided when both clocks agree. A
// clock far from the chain's (the time on its latest block) raises an alert, and on mainnet stops the start.
import http from 'node:http';
import bs58 from 'bs58';
import { createRequire } from 'node:module';
import { Keypair } from '@solana/web3.js';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { createClock, driftText } from '../lib/clock.mjs';
import { loadConfig } from '../lib/config.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const POTS = require('../../src/pots.cjs');
const DU = require('../../src/duel.cjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rpc = null;
const servers = [];

try {
  // ---- the clock on its own, with clocks the test moves
  {
    let wall = 1_000_000, mono = 500;
    const alerts = [];
    const c = createClock({ alert: (k, m) => alerts.push(k) }, { now: () => wall, mono: () => mono });
    const m = c.mark(), start = wall;
    wall += 3000; mono += 3000;
    let e = c.elapsed(start, m);
    check(e.fast === 3000 && e.late === 3000, `with no jump both clocks agree ${JSON.stringify(e)}`);
    wall += 120_000; c.sample();
    e = c.elapsed(start, m);
    check(e.wall === 123_000 && e.late === 3000, `a jump forward doesn't make a level late ${JSON.stringify(e)}`);
    check(alerts.includes('clock-jump'), 'and is noticed');
    wall -= 240_000;
    e = c.elapsed(start, m);
    check(e.wall < 0 && e.fast === 3000, `a jump back doesn't make a level fast ${JSON.stringify(e)}`);
    check(c.elapsed(start, { boot: 'another process', at: 0 }).steady === c.elapsed(start, null).wall, 'a level from before a restart goes by the wall clock alone');
    check(driftText(10, 30) === null && /ahead of/.test(driftText(45, 30)) && /behind/.test(driftText(-400, 30)), 'a drift is only raised past the alert line, ahead or behind');
    const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
    check(cfg({}).CFG.clockDriftAlertS === 30 && cfg({}).CFG.clockDriftMaxS === 300, 'alert at 30 s off, and on mainnet refuse to start at 5 minutes');
  }

  // ---- a server whose clock jumps while levels are in flight (the mock chain; the test steps its wall clock)
  // the jumps below move the server's clock 4 minutes on, so a run started in the last minutes before midnight UTC lands
  // in the next day's pot (every check from the pot's on failed at 23:56 on Dec 23): wait for the new day first
  { const left = 864e5 - (Date.now() % 864e5); if (left < 12 * 60000) await sleep(left + 60000); }
  const s = await bootServer({ POT_THEME: 'doors', MIN_REALTIME: '0.9', MAX_LATE_MS: '1500', LATE_RATIO: '0', LOG_LEVEL: 'warn' });
  const A = apiClient(s.url);
  await A.signIn(); await A.api('/api/dev/faucet', { lamports: 2e9 });
  const seed = (await A.api('/api/pot')).seed, def = POTS.course(seed, 'doors');
  // a flight that lasts about two seconds of game time
  let taps = null, gameMs = 0;
  for (let gap = 30; gap < 90 && !taps; gap += 4) {
    const t = []; for (let k = 0; k * gap < 400; k++) t.push(k * gap);
    const f = DU.fly(def, t), ms = f.ticks * E.DT * 1000;
    if (ms > 1200 && ms < 3500) { taps = t; gameMs = ms; }
  }
  check(!!taps, 'a short flight to hand in');
  const attempt = async (before, shift, after) => {
    const st = await A.api('/api/pot/start', {});
    await sleep(before);
    if (shift) await A.api('/api/dev/clock', { shift });
    await sleep(after);
    return A.api('/api/pot/finish', { runId: st.runId, taps });
  };
  let r = await attempt(gameMs + 100, 120_000, 0);
  check(!r.voided, `the clock jumps 2 minutes forward during a level: it still counts ${JSON.stringify({ voided: r.voided, error: r.error })}`);
  r = await attempt(0, -240_000, gameMs + 100);
  check(!r.voided, `the clock jumps 4 minutes back during a level: it still counts ${JSON.stringify({ voided: r.voided, error: r.error })}`);
  check(/clock just jumped forward/.test(s.output()) && /clock just jumped back/.test(s.output()), 'both jumps raise an alert');
  {
    const st = await A.api('/api/pot/start', {});
    await A.api('/api/dev/clock', { shift: 240_000 });
    await A.api('/api/dev/runs/sweep', {});
    await sleep(gameMs + 100);
    const f = await A.api('/api/pot/finish', { runId: st.runId, taps });
    check(!f.error && !f.voided, `a level in flight when the clock jumps 4 minutes isn't closed as abandoned ${JSON.stringify({ error: f.error, voided: f.voided })}`);
  }
  r = await attempt(0, 0, 0);
  check(r.voided === 'timing', `a flight handed in faster than it could be flown is still void ${JSON.stringify({ voided: r.voided })}`);
  r = await attempt(gameMs + 1500 + 800, 0, 0);
  check(r.voided === 'timing', `and one handed in too late is still void ${JSON.stringify({ voided: r.voided })}`);
  r = await attempt(0, 120_000, gameMs + 1500 + 800);
  check(r.voided === 'timing', `a jump doesn't excuse a level that really was late ${JSON.stringify({ voided: r.voided })}`);

  // ---- the clock against the chain's (LiteSVM's block time, set off by the test)
  rpc = await startSvmRpc();
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r2) => hook.listen(0, '127.0.0.1', r2));
  const house = Keypair.generate();
  await rpc.ctl({ airdrop: { address: house.publicKey.toBase58(), lamports: 2e9 } });
  const env = { MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: Keypair.generate().publicKey.toBase58(), WATCH_DEPOSITS: '0', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` };
  const ok = await bootServer(env);
  await sleep(300);
  check(!got.some((t) => /clock is/.test(t)), `a clock in step with the chain raises nothing ${JSON.stringify(got)}`);
  ok.kill();
  await rpc.ctl({ skew: -120 }); // the chain's blocks are stamped 2 minutes before the server's time: its clock is ahead
  const off = await bootServer(env);
  await sleep(300);
  check(got.some((t) => /clock is 12\d s ahead of the time of the chain/.test(t)), `a clock 2 minutes ahead of the chain's raises an alert ${JSON.stringify(got.slice(-2))}`);
  off.kill();
} catch (e) {
  console.error(e); check(false, 'the test ran: ' + e.message);
} finally {
  await stopAll();
  for (const x of servers) x.close();
  if (rpc) await rpc.close();
  console.log(failed() ? `${failed()} check(s) failed` : 'clock: all checks passed');
  process.exitCode = failed() ? 1 : 0;
}
