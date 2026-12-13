// A run parked at a checkpoint holds only what it would cash out for; going on takes its whole cover back under the
// same checks as a new bet. Round 135: every open run held 1000x its bet (Hard) until it ended, and a Hard level 1 pays
// at least 1x, so runs parked at checkpoint 1 cost nothing to keep. A few dozen minimum bets from fresh wallets on
// separate networks, parked there, stopped every bet on the site for ten minutes at a time, again and again.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, HARD = E.DIFFS.length - 1;

function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
function cli(url, ip) {
  const c = apiClient(url), base = c.api;
  c.api = (p, body) => base(p, body, { 'x-test-ip': ip });
  return c;
}

// a level left mid-flight holds its whole win of the cover until the sweep closes it, so it is closed as soon as no
// hand-in could still count (round 141: it waited 3 minutes, about twice as long; 196 s measured, now about 90 s)
{
  const C = loadConfig({}).CFG;
  const longest = E.MAX_TICKS * E.DT * 1000 * (1 + C.lateRatio) + C.maxLateMs; // the latest a regular level can be handed in
  check(C.playingTimeoutMs <= 60_000, 'a level left mid-flight is closed within about a minute past its last valid hand-in (' + C.playingTimeoutMs + ' ms)');
  check(longest < C.playingTimeoutMs, 'every valid hand-in of a regular level comes before that minute is up (' + Math.round(longest) + ' ms)');
}

try {
  // 40 SOL of cover: a Hard minimum bet (0.001 SOL) holds 1 SOL of it while open, and Hard bets stop once less than
  // 20 SOL is free (one bet's biggest win may use at most 5% of what's free)
  // (no per-network limit here, so the cover check itself refuses going on; the network limit is checked on going on below)
  const s = await bootServer({ MOCK_RESERVE_LAMPORTS: String(40 * SOL), IP_HEADER: 'x-test-ip', NETWORK: 'devnet', NET_COVER_SHARE: '0' });
  const N = 50, parked = [];
  for (let k = 0; k < N; k++) {
    const c = cli(s.url, `2001:db8:${(k + 1).toString(16)}:0::1`); // each wallet on its own network
    await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.02 * SOL });
    for (let tries = 0; tries < 8; tries++) {
      const r = await c.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'park' + k + 'x' + tries });
      if (!r.runId) { console.log('  start', k, r.error); break; }
      const l = await c.api('/api/run/level', { runId: r.runId, level: 1, taps: taps(r.levelSeed, HARD, 1, 'pro', 'p' + k + ':' + tries) });
      if (l.status === 'checkpoint') { parked.push({ c, runId: r.runId }); break; }
    }
  }
  check(parked.length === N, `all ${N} wallets parked a Hard run at checkpoint 1 (got ${parked.length})`);

  // someone else can still bet: the parked runs hold only what they'd cash out for
  const h = cli(s.url, '2001:db8:ffff:1::5'); await h.signIn(); await h.api('/api/dev/faucet', { lamports: 1 * SOL });
  const hr = await h.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'honest1' });
  check(!!hr.runId, 'a Hard bet still goes through with ' + N + ' runs parked at checkpoints (' + (hr.error || 'ok') + ')');
  if (hr.runId) await h.api('/api/run/level', { runId: hr.runId, level: 1, taps: [0] }); // lose it, closing the run

  // going on takes the cover back: 50 runs of 1 SOL each can't all go on with 40 SOL of cover
  let on = 0, refused = 0, msg = '';
  const stuck = [];
  for (const p of parked) {
    const n = await p.c.api('/api/run/continue', { runId: p.runId });
    if (n.level === 2) on++;
    else { refused++; msg = n.error; stuck.push(p); }
  }
  check(on >= 30 && on < N, `going on takes the run's whole cover back (${on} went on, ${refused} refused)`);
  check(/can’t cover more levels/.test(msg || ''), 'a refused run is told to cash out or try again (' + msg + ')');
  if (stuck.length) {
    const p = stuck[0];
    const co = await p.c.api('/api/run/cashout', { runId: p.runId });
    check(co.payoutLamports >= 0.001 * SOL, 'a run refused going on can still cash out (' + co.payoutLamports + ')');
    const again = await p.c.api('/api/run/continue', { runId: p.runId });
    check(!again.level, 'a cashed-out run cannot go on');
  }
  // and a new bet can't take cover the runs that went on now hold
  const h2 = await h.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'honest2' });
  check(!h2.runId, 'with the cover held again by runs that went on, a new Hard bet waits (' + (h2.error || 'started') + ')');

  // the per-network limit applies to going on too: one network parks many runs at checkpoints (cheap now), then
  // can't take them all on at once past its share
  const s2 = await bootServer({ MOCK_RESERVE_LAMPORTS: String(40 * SOL), IP_HEADER: 'x-test-ip', NETWORK: 'devnet' });
  const net = [];
  for (let k = 0; k < 12; k++) {
    const c = cli(s2.url, '2001:db8:aaaa:1::' + (k + 1).toString(16)); // one /64
    await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.02 * SOL });
    for (let tries = 0; tries < 8; tries++) {
      const r = await c.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'net' + k + 'x' + tries });
      if (!r.runId) break;
      const l = await c.api('/api/run/level', { runId: r.runId, level: 1, taps: taps(r.levelSeed, HARD, 1, 'pro', 'n' + k + ':' + tries) });
      if (l.status === 'checkpoint') { net.push({ c, runId: r.runId }); break; }
    }
  }
  check(net.length === 12, `one network parked 12 runs at checkpoints (${net.length})`);
  let nOn = 0, nMsg = '';
  for (const p of net) { const n = await p.c.api('/api/run/continue', { runId: p.runId }); if (n.level === 2) nOn++; else nMsg = n.error; }
  check(nOn >= 5 && nOn <= 8, `one network can take only its share of the cover on (${nOn} of 12 went on; 20% of 40 SOL is 8)`);
  check(/Too many open bets from your network/.test(nMsg), 'the rest are told the network has too many open bets (' + nMsg + ')');
} catch (e) { console.log('  FAIL', e.stack); check(false, 'threw'); }
await stopAll();
console.log(failed() ? `cover-park: ${failed()} FAILED` : 'cover-park: all passed');
process.exit(failed() ? 1 : 0);
