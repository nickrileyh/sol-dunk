// The server's clock. Two things go wrong with a computer's clock that cost players money here:
//
// - It's wrong. A new server whose time sync is off (or a VM restored from a snapshot) runs minutes away from real
//   time: the daily pot closes early or late, missions and specials roll over at the wrong moment, and sign-ins carry
//   the wrong times. checkDrift() compares it with the time of the chain's latest block (Solana stamps every block) and
//   alerts past CLOCK_DRIFT_ALERT_S; on mainnet the server won't start past CLOCK_DRIFT_MAX_S.
//
// - It jumps. When time sync steps a clock that drifted, or a paused VM catches up, the wall clock moves at once by
//   seconds or minutes. A level in flight across the jump would read as handed in far too late (or impossibly fast)
//   and be voided: an honest player's bet lost to the server's clock. So a level's time is also measured on the
//   process's monotonic clock, which never jumps, and the level is only judged too fast if both clocks say so, and too
//   late if both do (elapsed()). A player can't move either clock, so the leeway only appears when the server's clocks
//   disagree. watch() notices jumps and alerts, so the operator can look at the levels voided around one.
import { performance } from 'node:perf_hooks';
import crypto from 'node:crypto';

export function createClock(log, { now = () => Date.now(), mono = () => performance.now(), jumpMs = 5000 } = {}) {
  const boot = crypto.randomBytes(6).toString('hex'); // this process: a monotonic reading means nothing in another one
  let w0 = now(), m0 = mono();
  const jumps = [];

  // where a level's clock starts: kept on the run beside levelStartedAt
  const mark = () => ({ boot, at: mono() });
  // how long since a level started, as [wall clock ms, monotonic ms]; a level started before this process started
  // (a restart in between) has only the wall clock to go by, so both are the wall clock's
  function elapsed(startedAt, m) {
    const wall = now() - startedAt;
    const steady = m && m.boot === boot && Number.isFinite(m.at) ? mono() - m.at : wall;
    return { wall, steady, fast: Math.max(wall, steady), late: Math.min(wall, steady) };
  }
  // a jump of the wall clock against the monotonic one since the last look
  function sample() {
    const w = now(), m = mono(), by = (w - w0) - (m - m0);
    w0 = w; m0 = m;
    if (Math.abs(by) >= jumpMs) {
      jumps.push({ at: w, by: Math.round(by) });
      if (jumps.length > 20) jumps.shift();
      const s = Math.round(Math.abs(by) / 1000);
      log.alert('clock-jump', `The server's clock just jumped ${by > 0 ? 'forward' : 'back'} by ${s} s (time sync stepping it, or the machine was paused). Levels in flight are still judged on a clock that didn't jump, but check the time sync (timedatectl, chronyc tracking) and the void reviews from around ${new Date(w).toISOString()}.`, { level: 'warn', everyMs: 10 * 60 * 1000 });
    }
    return by;
  }
  let timer = null;
  const watch = (ms = 1000) => { if (!timer) { timer = setInterval(sample, ms); timer.unref(); } };
  const stop = () => { if (timer) clearInterval(timer); timer = null; };

  // the clock against the chain's: chainSeconds is a block's unix time (seconds). Block times are the validators'
  // stake-weighted view and lag the moment a block is read by a second or two, so only a large gap means anything.
  function drift(chainSeconds) { return Number.isFinite(chainSeconds) ? now() / 1000 - chainSeconds : null; }

  return { boot, mark, elapsed, sample, watch, stop, drift, jumps };
}

// what to say about a drift of d seconds (the server's clock minus the chain's): null while it is within alertS
export function driftText(d, alertS) {
  if (d == null || Math.abs(d) < alertS) return null;
  const s = Math.round(Math.abs(d));
  return `The server's clock is ${s} s ${d > 0 ? 'ahead of' : 'behind'} the time of the chain's latest block. The daily pot, missions and specials change over at midnight UTC by this clock, so they are ${s} s ${d > 0 ? 'early' : 'late'}. Turn on time sync on the host (timedatectl set-ntp true, or chrony). If the clock is right, the RPC provider may be far behind the chain.`;
}
