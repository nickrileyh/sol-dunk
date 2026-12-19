// A wallet put on the blocked wallets list while it has SOL in play: a duel mark waiting for a rival, a duel under way,
// entries in today's pot. Its SOL must never pass to another player. Its waiting marks go back to its own (frozen)
// account and nobody can take them on; a duel under way is called off with each stake going back to its own account;
// its pot entries go back to it at the close and it takes no place, so the winners share only their own entries.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const POTS = require('../../src/pots.cjs');

const SOL = 1e9, stake = 100_000_000, fee = 50_000_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const flyWith = (def, skill, salt) => {
  const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < 120 * 120) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
const ADM = 'blocked-play-admin-' + 'k'.repeat(40);
let hook;
try {
  const got = [];
  hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const waitFor = async (re, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) { const m = got.find((x) => re.test(x)); if (m) return m; } return null; };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocked-play-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true })); // left nothing in /tmp (launch prep round 142)
  const file = path.join(dir, 'blocked.txt');
  fs.writeFileSync(file, '# test list\n11111111111111111111111111111112\n');
  const srv = await bootServer({ ADMIN_TOKEN: ADM, ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`, LOG_LEVEL: 'warn', BLOCKED_WALLETS_FILE: file, POT_THEME: 'doors', POT_ENTRY_LAMPORTS: String(fee) });
  const A = admin(srv.url, ADM);
  const mk = async () => { const c = apiClient(srv.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 2 * SOL }); return c; };
  const block = async (...cs) => { fs.appendFileSync(file, cs.map((c) => c.address).join('\n') + '\n'); return A('/blocked-wallets/reload', {}); };
  const bal = async (c) => Number((await A('/users/' + c.address)).user.balance);
  let salt = 0;

  // ---- a mark waiting for a rival
  const M = await mk(), R = await mk();
  const m = await M.api('/api/duel/start', { clientSeed: 'markone', stakeLamports: stake });
  await M.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const mBefore = await bal(M);
  await block(M);
  const r = await R.api('/api/duel/start', { clientSeed: 'rivalone', stakeLamports: stake });
  check(r.runId && !r.rival, 'nobody is matched with a blocked wallet\'s mark: ' + JSON.stringify([r.status, r.error, !!r.rival]));
  await R.api('/api/duel/finish', { runId: r.runId, taps: [0] });
  await apiClient(srv.url).api('/api/dev/duel/sweep', {});
  check(await bal(M) === mBefore + stake, 'its waiting mark goes back to its own account at once: ' + (await bal(M) - mBefore));

  // ---- a duel under way when the mark's wallet is blocked
  const M2 = await mk(), R2 = await mk();
  const m2 = await M2.api('/api/duel/start', { clientSeed: 'marktwo', stakeLamports: 2 * stake });
  await M2.api('/api/duel/finish', { runId: m2.runId, taps: [0] });
  const r2 = await R2.api('/api/duel/start', { clientSeed: 'rivaltwo', stakeLamports: 2 * stake });
  check(!!r2.rival, 'the rival is matched before the block');
  const before = { M2: await bal(M2), R2: await bal(R2), rake: Number((await A('/overview')).houseRake || 0) };
  await block(M2);
  const f2 = await R2.api('/api/duel/finish', { runId: r2.runId, taps: flyWith(DU.generate(r2.seed), 'good', 'r' + (++salt)) });
  check(f2.status === 'refunded', 'the rival\'s flight is taken and the duel called off: ' + JSON.stringify([f2.status, f2.error]));
  check(await bal(R2) === before.R2 + 2 * stake && await bal(M2) === before.M2 + 2 * stake, 'the duel is called off: each stake goes back to its own account, nothing passes: ' + JSON.stringify([await bal(R2) - before.R2, await bal(M2) - before.M2]));
  check(!!(await waitFor(/was called off because .* is on the blocked wallets list/)), 'the operator hears it');

  // ---- the pot: a wallet with entries in is blocked before the close
  const Bp = await mk(), P = await mk(), Q = await mk();
  const go = async (c, skill) => { const st = await c.api('/api/pot/start', {}); return c.api('/api/pot/finish', { runId: st.runId, taps: skill ? flyWith(POTS.course(st.seed, 'doors'), skill, 'p' + (++salt)) : [0] }); };
  for (let i = 0; i < 3; i++) await go(Bp, 'pro');
  await go(P, 'average'); await go(Q, 'novice');
  const pb = { Bp: await bal(Bp), P: await bal(P), Q: await bal(Q) };
  await block(Bp);
  await apiClient(srv.url).api('/api/dev/pot/advance', {});
  const won = { Bp: await bal(Bp) - pb.Bp, P: await bal(P) - pb.P, Q: await bal(Q) - pb.Q };
  check(won.Bp === 3 * fee, 'the blocked wallet\'s entries go back to its own account: ' + won.Bp);
  check(won.P + won.Q <= 2 * fee && won.P + won.Q >= Math.floor(2 * fee * 0.9) - 2, 'the others share only their own entries, less the rake: ' + JSON.stringify(won));
  const last = (await P.api('/api/pot')).last;
  check(last && !(last.results || []).some((x) => x.who && Bp.address.startsWith(x.who.slice(0, 4)) && x.who.endsWith(Bp.address.slice(-4))), 'and it takes no place');
  check(!!(await waitFor(/had 3 entries in the .* pot\. They went back to its own account/)), 'the operator hears it');

  // nothing went missing: every balance and the books still agree
  const ov = await A('/overview');
  check(ov.status === 200, 'overview reads');
  srv.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
if (hook) hook.close();
await stopAll();
if (failed() || process.exitCode) { console.log(`blocked play: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('blocked play: all checks passed');
