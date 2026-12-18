// A run that is due is closed by the sweep even while many other levels are still open and could be handed in.
// Round 249: the sweep read one unordered page of 200 open runs, and a level the player may still hand in stays open, so
// 205 fresh wallets each starting a minimum bet and flying nothing kept a player's checkpoint from being cashed out for
// over 70 s (it was due after 10), and again for as long as the wallets kept starting runs. Anyone flying a long pot,
// duel or special course past its first minute is such a level too.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, HARD = E.DIFFS.length - 1, N = 205;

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

try {
  const s = await bootServer({ MOCK_RESERVE_LAMPORTS: String(5000 * SOL), IP_HEADER: 'x-test-ip', NETWORK: 'devnet', NET_COVER_SHARE: '0', CHECKPOINT_TIMEOUT_MS: '10000', PLAYING_TIMEOUT_MS: '1000' });
  let open = 0;
  await Promise.all(Array.from({ length: N }, async (_, k) => {
    const c = cli(s.url, `2001:db8:${(k >> 8) + 1}:${k & 255}::1`);
    await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.01 * SOL });
    const r = await c.api('/api/run/start', { difficulty: 0, lamports: 0.001 * SOL, clientSeed: 'leftalone' + k });
    if (r.runId) open++;
  }));
  check(open === N, `${N} wallets each left a level open that could still be handed in (${open})`);
  const h = cli(s.url, '2001:db8:ffff:1::5'); await h.signIn(); await h.api('/api/dev/faucet', { lamports: 1 * SOL });
  let id = null;
  for (let tries = 0; tries < 30 && !id; tries++) {
    const r = await h.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'parkedhere' + tries });
    const l = await h.api('/api/run/level', { runId: r.runId, level: 1, taps: taps(r.levelSeed, HARD, 1, 'pro', 'p' + tries) });
    if (l.status === 'checkpoint') id = r.runId;
  }
  check(!!id, 'a player reached checkpoint 1 and left');
  const at = Date.now();
  let st = null;
  while (Date.now() - at < 40_000) { await new Promise((r) => setTimeout(r, 1000)); st = (await h.api('/api/run/' + id)).status; if (st !== 'checkpoint') break; }
  check(st === 'cashout', `the checkpoint was cashed out within 40 s although it was due after 10 s (${st}, ${Date.now() - at} ms)`);
  const left = await cli(s.url, '2001:db8:1:0::1').api('/api/run/' + id);
  check(left.status === 'cashout', 'the run reads as cashed out to anyone');
} catch (e) {
  check(false, 'sweep page test threw: ' + (e.stack || e));
} finally {
  await stopAll();
}
console.log(failed() ? `sweep page: ${failed()} FAILED` : 'sweep page: all passed');
process.exit(failed() ? 1 : 0);
