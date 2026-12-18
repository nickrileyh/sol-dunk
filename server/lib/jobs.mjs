// The server's background jobs (the withdrawal queue, deposits, pot settlement, the books watch...), each on its own
// timer. A job that throws only wrote an error line before, so a job that failed every time (a pot that never settles,
// withdrawals that never send) went unnoticed until a player complained. Here every job keeps when it last finished,
// an alert goes out once it has failed a few times in a row (and again when it works), and health() names any job that
// hasn't finished for too long: failing, or stuck waiting. The heartbeat (server.mjs) pings the operator's uptime
// monitor only while health() is clear, so a crashed, frozen or cut-off server goes quiet and the monitor raises it.

// error text can carry an RPC or webhook address with its key in the query (?api-key=...): keep the address, drop the rest
// a key can also be a password in the address (https://user:KEY@host) or a part of its path (a provider's
// https://host/KEY/): the password is dropped here, and the server passes its redactor, which cuts its own RPC
// addresses to their host, so the error kept for GET /api/admin/jobs holds no key either (security round 261)
export const scrub = (s) => String(s == null ? '' : s).replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s\/@"'<>]+@/gi, '$1').replace(/(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/g, '$1?…').slice(0, 300);

const ago = (ms) => ms < 120_000 ? Math.round(ms / 1000) + ' s' : ms < 7_200_000 ? Math.round(ms / 60_000) + ' min' : Math.round(ms / 3_600_000) + ' h';

export function createJobs(log, { failAlertAfter = 5, stuckMs = 300_000, now = () => Date.now(), redact = (t) => t } = {}) {
  const jobs = new Map(), timers = [];
  const born = now();

  function every(ms, name, fn, { soon = false } = {}) {
    const j = { name, ms, since: now(), lastOk: null, lastErr: null, lastErrAt: null, fails: 0, runs: 0, busySince: null, alerted: false };
    jobs.set(name, j);
    const tick = async () => {
      if (j.busySince != null) return;
      j.busySince = now();
      try {
        await fn();
        j.lastOk = now(); j.runs++;
        if (j.alerted) log.alert('job-back-' + name, `The background job "${name}" works again after ${j.fails} failure(s) in a row.`, { level: 'info', everyMs: 0 });
        j.fails = 0; j.alerted = false;
      } catch (e) {
        j.fails++; j.lastErr = scrub(redact(String(e && e.message || e))); j.lastErrAt = now();
        log.error(name + ' failed', { err: e });
        if (j.fails >= failAlertAfter && !j.alerted) {
          j.alerted = true;
          log.alert('job-failing-' + name, `The background job "${name}" has failed ${j.fails} times in a row: ${j.lastErr}. Look at the server's logs: until it works, this job's work isn't being done.`, { level: 'error', everyMs: 60 * 60 * 1000 });
        }
      } finally { j.busySince = null; }
    };
    const h = setInterval(tick, ms); h.unref(); timers.push(h);
    if (soon) timers.push(setTimeout(tick, 200).unref());
    return tick;
  }

  // a job is unwell once it hasn't finished for max(5 of its rounds, stuckMs): failing every time, or stuck on one round
  function health() {
    const t = now(), bad = [];
    for (const j of jobs.values()) {
      const limit = Math.max(j.ms * 5, stuckMs);
      const since = j.lastOk != null ? j.lastOk : Math.max(j.since, born);
      if (t - since > limit) bad.push({ name: j.name, since: t - since, why: j.busySince != null ? 'stuck' : j.fails ? 'failing' : 'not running' });
    }
    return { ok: bad.length === 0, bad, text: bad.map((b) => `${b.name} (${b.why}, last finished ${b.since === t - born ? 'never' : ago(b.since) + ' ago'})`).join(', ') };
  }

  function list() {
    const t = now();
    return [...jobs.values()].map((j) => ({ name: j.name, everyMs: j.ms, runs: j.runs, lastOkAgoMs: j.lastOk == null ? null : t - j.lastOk,
      failsInARow: j.fails, lastError: j.lastErr, lastErrorAgoMs: j.lastErrAt == null ? null : t - j.lastErrAt, busyMs: j.busySince == null ? null : t - j.busySince }));
  }

  const stop = () => timers.splice(0).forEach((h) => { clearInterval(h); clearTimeout(h); });
  // after stop(): wait for rounds already running (a withdrawal being sent, a pot being settled) to finish, up to ms, so a
  // shutdown doesn't cut one off mid-way. Answers the names of any still running when the wait ran out.
  async function idle(ms) {
    const until = Date.now() + ms;
    for (;;) {
      const busy = [...jobs.values()].filter((j) => j.busySince != null).map((j) => j.name);
      if (!busy.length || Date.now() >= until) return busy;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  return { every, health, list, stop, idle };
}
