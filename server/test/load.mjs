// Load check: many players at once against one server and one database. Each signs in, gets test SOL, plays runs
// (bot taps, checked by the server's replay), cashes out, and withdraws, all at the same time; a few also try to
// cash out the same run twice at once. At the end: no server errors, every balance matches its ledger, nobody was
// paid twice, and how long requests took. Usage: node test/load.mjs [players=100] [runs each=4]
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, ADMIN = 'load-test-admin-token-' + 'z'.repeat(40);
const PLAYERS = Number(process.argv[2] || 100), RUNS = Number(process.argv[3] || 4);

function taps(seed, di, L, skill, salt) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick); }
  return out;
}
const lat = {}, netErr = [], inflight = new Map(); let errors5xx = 0, other = 0;
function timed(c) {
  return async (p, body) => {
    const t0 = performance.now();
    let r;
    const key = Symbol(); inflight.set(key, p);
    try { r = await c.api(p, body); } catch (e) { netErr.push(`${p}: ${e.cause && e.cause.code || e.message}`); return { status: 0 }; }
    finally { inflight.delete(key); }
    const ms = performance.now() - t0;
    const k = p.replace(/\/[0-9a-f-]{36}$/, '/:id'); (lat[k] ||= []).push(ms);
    if (r.status >= 500) errors5xx++;
    return r;
  };
}
const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

try {
  const srv = await bootServer({ ADMIN_TOKEN: ADMIN, RISK_FRACTION: '1' });
  const adm = adminClient(srv.url, ADMIN);
  const t0 = performance.now();
  // a progress line every 15 s: a stuck request shows here
  const tick = setInterval(() => { const by = {}; for (const p of inflight.values()) by[p] = (by[p] || 0) + 1; console.log(`  … ${((performance.now() - t0) / 1000).toFixed(0)} s, waiting on`, JSON.stringify(by)); }, 15_000);
  const results = await Promise.all(Array.from({ length: PLAYERS }, async (_, i) => {
    const c = apiClient(srv.url), api = timed(c);
    const { r } = await c.signIn();
    if (!r.token) { other++; return null; }
    await api('/api/dev/faucet', { lamports: 1 * SOL });
    let paid = 0, bet = 0, doubles = 0;
    for (let k = 0; k < RUNS; k++) {
      const di = (i + k) % E.DIFFS.length, stake = 0.01 * SOL;
      const s = await api('/api/run/start', { difficulty: di, lamports: stake, clientSeed: `load${i}x${k}` });
      if (s.status !== 200) { other++; continue; }
      bet += stake;
      let L = 1, seed = s.levelSeed;
      for (;;) {
        const lv = await api('/api/run/level', { runId: s.runId, level: L, taps: taps(seed, di, L, ['average', 'good', 'pro'][i % 3], `${i}:${k}:${L}`) });
        if (lv.status === 'checkpoint') {
          if (L < 2) { const n = await api('/api/run/continue', { runId: s.runId }); L = n.level; seed = n.levelSeed; continue; }
          // every tenth player tries to cash out twice at the same moment: exactly one pays, the other gets the same
          // answer marked as a repeat (it pays nothing); the balances at the end show nobody was paid twice
          const tries = i % 10 === 0 ? await Promise.all([api('/api/run/cashout', { runId: s.runId }), api('/api/run/cashout', { runId: s.runId })]) : [await api('/api/run/cashout', { runId: s.runId })];
          const good = tries.filter((x) => x.payoutLamports > 0 && !x.again);
          if (good.length > 1 || (tries.length > 1 && tries.filter((x) => x.again).length !== 1)) doubles++;
          paid += good.reduce((n, x) => n + x.payoutLamports, 0);
          break;
        }
        paid += lv.payoutLamports || 0; break;
      }
    }
    const me = await api('/api/me');
    const w = me.balance >= 0.05 * SOL ? await api('/api/withdraw', { lamports: 0.05 * SOL }) : null;
    const after = await api('/api/me');
    return { expect: 1 * SOL - bet + paid - (w && w.id ? 0.05 * SOL : 0), got: after.balance, doubles };
  }));
  clearInterval(tick);
  const secs = (performance.now() - t0) / 1000;
  const ok = results.filter(Boolean);
  check(ok.length === PLAYERS, `all ${PLAYERS} players signed in (${ok.length})`);
  check(errors5xx === 0, 'no server errors: ' + errors5xx);
  check(netErr.length === 0, 'no dropped connections: ' + netErr.length + ' ' + netErr.slice(0, 3).join(', '));
  check(other === 0, 'no refused starts or sign-ins: ' + other);
  check(ok.every((x) => x.doubles === 0), 'no run paid twice when cashed out twice at once');
  const off = ok.filter((x) => x.expect !== x.got);
  check(off.length === 0, 'every balance is what its bets, payouts and withdrawal say: ' + off.slice(0, 3).map((x) => x.expect + ' vs ' + x.got).join(', '));
  const lc = await adm('/ledger-check');
  check(lc.ok === true, 'every balance matches its ledger: ' + JSON.stringify(lc.mismatches || lc).slice(0, 200));
  const n = Object.values(lat).reduce((a, x) => a + x.length, 0);
  console.log(`load: ${PLAYERS} players × ${RUNS} runs, ${n} requests in ${secs.toFixed(1)} s (${(n / secs).toFixed(0)} a second)`);
  for (const [k, a] of Object.entries(lat).sort()) console.log(`  ${k.padEnd(22)} ${String(a.length).padStart(5)}  p50 ${pct(a, 0.5).toFixed(0).padStart(5)} ms  p95 ${pct(a, 0.95).toFixed(0).padStart(5)} ms  p99 ${pct(a, 0.99).toFixed(0).padStart(5)} ms`);
} finally {
  await stopAll();
}
if (failed()) { console.log(`load: ${failed()} check(s) failed`); process.exit(1); }
console.log('load: all checks passed');
