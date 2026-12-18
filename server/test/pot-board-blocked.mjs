// Security round 390: a wallet put on the blocked wallets list takes no place in the pot (potStandingsOf), so the live
// board leaves it out too. The live board came from main, which has no list, and counted it: a blocked wallet could show
// as the leader and push honest players down while the pot was open, though it was never paid.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), POTS = require('../../src/pots.cjs');
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fly = (def, skill, salt) => { const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0]; let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
const ADM = 'pot-board-blocked-' + 'k'.repeat(40);
try {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pot-board-blocked-')), file = path.join(dir, 'blocked.txt');
  fs.writeFileSync(file, '# test list\n11111111111111111111111111111112\n');
  const s = await bootServer({ ADMIN_TOKEN: ADM, LOG_LEVEL: 'warn', BLOCKED_WALLETS_FILE: file, POT_THEME: 'doors', MIN_REALTIME: '0' });
  const A = admin(s.url, ADM);
  const mk = async () => { const c = apiClient(s.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 2 * SOL }); return c; };
  const X = await mk(), H = await mk();
  const p0 = await X.api('/api/pot', null), def = POTS.course(p0.seed, p0.theme ? p0.theme.id || p0.theme : undefined);
  const fl = []; for (let i = 0; i < 40 && fl.length < 2; i++) { const t = fly(def, 'pro', 'b' + i); const r = require('../../src/duel.cjs').fly(def, t); if (r.rings >= 3 && !fl.some((x) => x.r.score === r.score)) fl.push({ t, r }); }
  fl.sort((a, b) => b.r.score - a.r.score);
  const enter = async (c, taps) => { const st = await c.api('/api/pot/start', {}); return c.api('/api/pot/finish', { runId: st.runId, taps }); };
  await enter(X, fl[0].t); await enter(H, fl[1].t);
  await sleep(1100);
  const before = await H.api('/api/pot', null);
  check(before.leader && !before.leader.me && before.me.place === 2, 'before the block, X leads and H is 2nd ' + JSON.stringify({ me: before.me && before.me.place }));
  fs.appendFileSync(file, X.address + '\n'); await A('/blocked-wallets/reload', {});
  await sleep(1100);
  const after = await H.api('/api/pot', null), anon = await apiClient(s.url).api('/api/pot', null);
  check(after.me.place === 1 && after.leader && after.leader.me, 'once X is blocked, H leads the live board ' + JSON.stringify({ place: after.me.place, leader: after.leader }));
  check(!(anon.board || []).some((b) => X.address.startsWith(b.who.split('…')[0]) && X.address.endsWith(b.who.split('…')[1])), 'and X is not on the board anyone reads ' + JSON.stringify(anon.board));
} catch (e) { console.error(e); check(false, 'crashed: ' + e.message); }
await stopAll();
console.log(failed() ? `pot board blocked: ${failed()} check(s) failed` : 'pot board blocked: all checks passed');
process.exit(failed() ? 1 : 0);
