// An account closed to play at the player's request (self-exclusion, set by an operator): deposits and paid play stop,
// for some days or for good; withdrawals, claims and finishing a run already open go on. Reopening early needs a note,
// and ends the closure 24 hours later (security round 695).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const E = require(path.join(root, 'src/engine.cjs')), B = require(path.join(root, 'src/bot.cjs'));
// one level flown by the flawless bot: the taps it made
function perfectTaps(seed, di, L) {
  const st = E.createState(E.generateLevel(seed, di, L)), bot = B.createBot('perfect', E.makeRng('closed' + L));
  const taps = [0]; let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, result: st.result };
}

const SOL = 1e9, ADM = 'closed-test-admin-' + 'k'.repeat(40);
try {
  const s = await bootServer({ ADMIN_TOKEN: ADM });
  const op = admin(s.url, ADM);
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  check((await c.api('/api/me')).closed === null, 'an account starts open');

  // a run already open when the account closes can still be finished
  const run = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed0' });
  check(run.status === 200 && run.runId, 'a run starts');

  const cl = await op(`/users/${address}/close`, { days: 30, note: 'asked by email' });
  check(cl.ok && cl.closed && cl.closed.until > Date.now() + 29 * 86_400_000, 'the operator closes it for 30 days: ' + JSON.stringify(cl.closed));
  check((await c.api('/api/me')).closed.until === cl.closed.until, 'the player sees until when');
  check((await op(`/users/${address}/close`, { days: 0 })).status === 400, 'zero days is refused');
  check((await op(`/users/${address}/close`, { days: 1.5 })).status === 400, 'part days are refused');

  const lv = await c.api('/api/run/level', { runId: run.runId, level: 1, taps: [0] });
  check(!lv.error && typeof lv.status === 'string', 'the open run can still finish its level: ' + (lv.error || lv.status));
  const st = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed1' });
  check(st.status === 403 && st.code === 'closed' && /closed to play until \d{4}-\d\d-\d\d\. You can still withdraw/.test(st.error), 'a new bet is refused: ' + st.error);
  check((await c.api('/api/pot/start', {})).code === 'closed', 'a pot attempt is refused');
  check((await c.api('/api/duel/start', { clientSeed: 'closedduel1' })).code === 'closed', 'a duel is refused');
  check((await c.api('/api/special/start', { slot: 0, clientSeed: 'closedsp1' })).code === 'closed', 'a special is refused');
  check((await c.api('/api/deposit/prepare', { lamports: 0.1 * SOL })).code === 'closed', 'a deposit is refused');
  const bal = (await c.api('/api/me')).balance;
  const w = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!!w.signature, 'a withdrawal still goes: ' + w.error);
  check((await c.api('/api/me')).balance === bal - 0.1 * SOL, 'and comes off the balance');

  // reopening before the end needs a note; the audit log keeps who and why
  check((await op(`/users/${address}/reopen`, {})).status === 400, 'reopening early without a note is refused');
  const ro = await op(`/users/${address}/reopen`, { note: 'player showed a mistake in the dates' });
  // security round 695: lifted early, it ends 24 hours later, not at once (test/reopen-wait.mjs has the second admin)
  check(ro.ok && ro.closed && Math.abs(ro.closed.until - (Date.now() + 86_400_000)) < 60_000, 'with a note it ends in 24 hours: ' + JSON.stringify(ro.closed));
  check((await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed2' })).code === 'closed', 'and play waits until then');
  check((await op(`/users/${address}/reopen`, { note: 'again please now' })).status === 400, 'lifting it again while it counts down is refused');

  // for good: no end date, and the words say so
  const forGood = apiClient(s.url); const g = await forGood.signIn();
  await forGood.api('/api/dev/faucet', { lamports: 1 * SOL });
  const fg = await op(`/users/${g.address}/close`, {});
  // a run at a checkpoint when the account closes: the next level would stake its winnings again, so only cash out
  const k = apiClient(s.url); const kAddr = (await k.signIn()).address;
  await k.api('/api/dev/faucet', { lamports: 1 * SOL });
  let cpRun = null;
  for (let i = 0; i < 6 && !cpRun; i++) {
    const st = await k.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedcp' + i });
    const p = perfectTaps(st.levelSeed, 0, 1);
    const lv = await k.api('/api/run/level', { runId: st.runId, level: 1, taps: p.taps });
    if (lv.status === 'checkpoint') cpRun = { runId: st.runId, total: lv.total };
  }
  check(!!cpRun, 'a run reaches a checkpoint');
  if (cpRun) {
    await op(`/users/${kAddr}/close`, { days: 7 });
    const ct = await k.api('/api/run/continue', { runId: cpRun.runId, from: 1 });
    check(ct.status === 403 && ct.code === 'closed' && /can only be cashed out/.test(ct.error), 'once closed, Continue at the checkpoint is refused: ' + JSON.stringify(ct));
    const before = (await k.api('/api/me')).balance;
    const co = await k.api('/api/run/cashout', { runId: cpRun.runId });
    check(co.status === 200 && co.payoutLamports > 0 && (await k.api('/api/me')).balance === before + co.payoutLamports, 'and Cash out pays what it has won: ' + JSON.stringify(co).slice(0, 160));
  }
  // duel marks waiting for a rival when the account closes go back to it, and nobody is matched with them (round 72):
  // a rival taking one on afterwards would stake the player's SOL on a result decided after they asked to stop
  {
    const stake = 100_000_000, bal = async (a) => Number((await op('/users/' + a)).user.balance);
    const M = apiClient(s.url), mAddr = (await M.signIn()).address; await M.api('/api/dev/faucet', { lamports: 1 * SOL });
    const R = apiClient(s.url); await R.signIn(); await R.api('/api/dev/faucet', { lamports: 1 * SOL });
    const m1 = await M.api('/api/duel/start', { clientSeed: 'closedmark1', stakeLamports: stake });
    await M.api('/api/duel/finish', { runId: m1.runId, taps: [0] });
    const m2 = await M.api('/api/duel/start', { clientSeed: 'closedmark2', stakeLamports: stake });
    await M.api('/api/duel/finish', { runId: m2.runId, taps: [0] });
    check(((await R.api('/api/duel')).stakes || []).find((x) => x.stakeLamports === stake).waiting === 2, 'two marks wait for a rival');
    const before = await bal(mAddr);
    const cm = await op(`/users/${mAddr}/close`, { days: 30, note: 'asked in chat' });
    check(cm.ok && cm.marksRefunded === 2 && cm.marksRefundedLamports === 2 * stake, 'closing says its 2 waiting marks go back: ' + JSON.stringify([cm.marksRefunded, cm.marksRefundedLamports]));
    let back = 0;
    for (let i = 0; i < 30 && back < 2 * stake; i++) { back = await bal(mAddr) - before; if (back < 2 * stake) await new Promise((r) => setTimeout(r, 100)); }
    check(back === 2 * stake, 'and both entries are back in its balance at once: ' + back / SOL);
    check(((await R.api('/api/duel')).stakes || []).find((x) => x.stakeLamports === stake).waiting === 0, 'no mark is offered any more');
    const r = await R.api('/api/duel/start', { clientSeed: 'closedrival1', stakeLamports: stake });
    check(r.runId && !r.rival, 'a rival is not matched with a closed account\'s mark: ' + JSON.stringify([r.status, r.error, !!r.rival]));
    await R.api('/api/duel/finish', { runId: r.runId, taps: [0] });
    check(await bal(mAddr) - before === 2 * stake, 'and the closed account\'s balance stays as it was refunded');
  }
  // the same for an account held for review (round 73): it can't start a duel itself, and a rival's stake must not
  // go into it by racing a mark it left waiting; once released, its new marks are raced as usual
  {
    const stake = 200_000_000, bal = async (a) => Number((await op('/users/' + a)).user.balance);
    const waiting = async (c) => ((await c.api('/api/duel')).stakes || []).find((x) => x.stakeLamports === stake).waiting;
    const H = apiClient(s.url), hAddr = (await H.signIn()).address; await H.api('/api/dev/faucet', { lamports: 1 * SOL });
    const R = apiClient(s.url); await R.signIn(); await R.api('/api/dev/faucet', { lamports: 1 * SOL });
    const m1 = await H.api('/api/duel/start', { clientSeed: 'heldmark1', stakeLamports: stake });
    await H.api('/api/duel/finish', { runId: m1.runId, taps: [0] });
    check(await waiting(R) === 1, 'a mark waits for a rival');
    const before = await bal(hAddr);
    const hd = await op(`/users/${hAddr}/hold`, { reason: 'looks like a bot' });
    check(hd.ok && hd.marksRefunded === 1 && hd.marksRefundedLamports === stake, 'holding it says its waiting mark goes back: ' + JSON.stringify([hd.marksRefunded, hd.marksRefundedLamports]));
    let back = 0;
    for (let i = 0; i < 30 && back < stake; i++) { back = await bal(hAddr) - before; if (back < stake) await new Promise((r) => setTimeout(r, 100)); }
    check(back === stake, 'the entry is back in its (held) balance at once: ' + back / SOL);
    check(await waiting(R) === 0, 'its mark is no longer offered');
    const r = await R.api('/api/duel/start', { clientSeed: 'heldrival1', stakeLamports: stake });
    check(r.runId && !r.rival, 'a rival is not matched with a held account\'s mark: ' + JSON.stringify([r.status, r.error, !!r.rival]));
    await R.api('/api/duel/finish', { runId: r.runId, taps: [0] });
    check((await H.api('/api/duel/start', { clientSeed: 'heldmark2', stakeLamports: stake })).error, 'and the held account can\'t start a duel');
    await op(`/users/${hAddr}/release`, {});
    await apiClient(s.url).api('/api/dev/duel/sweep', {});
    const R2 = apiClient(s.url); await R2.signIn(); await R2.api('/api/dev/faucet', { lamports: 1 * SOL });
    const m2 = await H.api('/api/duel/start', { clientSeed: 'heldmark3', stakeLamports: stake });
    check(!!m2.runId && !!m2.rival, 'once released it plays again, and races the mark left waiting meanwhile: ' + (m2.error || ''));
    await H.api('/api/duel/finish', { runId: m2.runId, taps: [0] });
    const m3 = await H.api('/api/duel/start', { clientSeed: 'heldmark4', stakeLamports: stake });
    await H.api('/api/duel/finish', { runId: m3.runId, taps: [0] });
    const r2 = await R2.api('/api/duel/start', { clientSeed: 'heldrival2', stakeLamports: stake });
    check(!!r2.rival, 'and its new mark is raced as usual: ' + JSON.stringify([r2.status, r2.error]));
  }
  check(fg.ok && fg.closed && fg.closed.until === null, 'no days closes it for good');
  const r2 = await forGood.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'closedseed3' });
  check(r2.code === 'closed' && /closed to play\. You can still withdraw/.test(r2.error), 'with no date in the words: ' + r2.error);
  check((await op(`/users/${g.address}/close`, { days: 9999 })).status === 400, 'more than ten years is refused');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`closed: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('closed: all checks passed');
