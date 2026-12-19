// Security round 134: a wallet move carried the old account's bets to the new one (round 128), and trophy SOL is paid out of
// a share of a player's bets (TR.RATE). The trophy SOL the old account had claimed on them didn't come along, so the new
// wallet claimed trophy SOL a second time on the same bets. Now that share counts as spent (u.trOff).
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs');
const SOL = 1e9, T = (c) => c.repeat(40);
const fly = (def, s) => { const st = E.createState(def), bot = B.createBot('good', E.makeRng(s)), tp = [0]; let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tp.push(st.tick); } return tp; };
let salt = 0;
async function play(c, n, bet) {
  for (let i = 0; i < n; i++) {
    const st = await c.api('/api/run/start', { difficulty: 0, lamports: bet, clientSeed: 'trophy' + (++salt) });
    if (!st.runId) { console.log('start', st.error); return; }
    let L = 1, seed = st.levelSeed;
    for (;;) { const r = await c.api('/api/run/level', { runId: st.runId, level: L, taps: fly(E.generateLevel(seed, 0, L), 'f' + salt + L) });
      if (r.status !== 'checkpoint') break; if (L >= 3) { await c.api('/api/run/cashout', { runId: st.runId }); break; }
      // cash out at checkpoint 3: since payouts round 26 (Dec 17) a cash-out for no more than the bet (Easy checkpoint 2 flown perfectly pays 1×) doesn't count as play
      const n2 = await c.api('/api/run/continue', { runId: st.runId }); L = n2.level; seed = n2.levelSeed; }
  }
}
async function claimAll(c, tag) {
  const v = (await c.api('/api/trophies')).trophies; let got = 0; const errs = {};
  for (const x of v.list.filter((x) => x.earned && !x.claimedLamports)) { const r = await c.api('/api/trophies/claim', { id: x.id }); if (r.lamports > 0) got += r.lamports; else errs[r.error] = (errs[r.error] || 0) + 1; }
  if (process.env.VERBOSE) console.log(tag, 'played', v.playedLamports / SOL, 'earned', v.list.filter((x) => x.earned).length, 'claimed now', got / SOL, JSON.stringify(errs).slice(0, 120));
  return { got, played: v.playedLamports };
}
try {
  const s = await bootServer({ LOG_LEVEL: 'error', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, MOVE_WAIT_HOURS: '0', NEW_WIN_RESULTS: '1' });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const a = apiClient(s.url), b = apiClient(s.url), ctl = apiClient(s.url);
  const A = (await a.signIn()).address, Bw = (await b.signIn()).address; await ctl.signIn();
  await a.api('/api/dev/faucet', { lamports: 20 * SOL }); await b.api('/api/dev/faucet', { lamports: 0.1 * SOL }); await ctl.api('/api/dev/faucet', { lamports: 0.1 * SOL });
  await play(a, 30, 0.5 * SOL);
  const old = await claimAll(a, 'old wallet');
  check(old.got > 0.01 * SOL, 'the old wallet claimed trophy SOL on its bets: ' + old.got);
  const body = { to: Bw, mode: 'lost', note: 'player proved it with their exchange records' };
  const ask = await alice(`/users/${A}/move`, body); await bob(`/users/${A}/move`, { ...body, approval: ask.approval });
  const mv = (await bob('/moves')).moves.find((m) => m.from === A); const fin = await alice(`/moves/${mv.id}/finish`, {});
  check(fin.ok, 'the move finished'); if (process.env.VERBOSE) console.log('move', fin.ok, 'claimed at move', JSON.stringify(fin.claimed));
  await claimAll(b, 'new wallet before playing');
  await play(b, 8, 0.01 * SOL); await play(ctl, 8, 0.01 * SOL);
  const nw = await claimAll(b, 'new wallet after 8 small runs');
  const both = old.got + nw.got, bets = 15 * SOL + 0.08 * SOL;
  check(both <= 0.002 * bets * 1.01, 'the two wallets together claimed no more than the share of all their bets (' + both / SOL + ' of ' + 0.002 * bets / SOL + ' SOL)');
  check((await claimAll(ctl, 'fresh wallet, same 8 runs')).got === 0, 'a fresh wallet with the same 8 small runs claims nothing yet');
} catch (e) { check(false, 'error: ' + e.stack); }
await stopAll();
console.log(failed() ? 'moved trophy SOL: FAILED' : 'moved trophy SOL: all checks passed');
process.exit(failed() ? 1 : 0);
