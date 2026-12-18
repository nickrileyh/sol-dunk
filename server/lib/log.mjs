// Structured logs (one JSON object per line), operator alerts (a Slack- or Discord-style webhook) and optional Sentry.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLog(CFG) {
  const min = LEVELS[CFG.logLevel] || 20;
  let sentry = null;
  const line = (level, msg, extra) => {
    if (LEVELS[level] < min) return;
    const o = { t: new Date().toISOString(), level, msg, ...(extra || {}) };
    if (o.err instanceof Error) o.err = { message: o.err.message, stack: o.err.stack, code: o.err.code };
    const s = JSON.stringify(o);
    (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(s + '\n');
  };
  const log = {
    debug: (m, x) => line('debug', m, x),
    info: (m, x) => line('info', m, x),
    warn: (m, x) => line('warn', m, x),
    error: (m, x) => {
      line('error', m, x);
      if (sentry && x && x.err instanceof Error) sentry.captureException(x.err, { extra: { msg: m } });
    }
  };

  // alerts: deduplicated per key, so a stuck condition pings at most once per `everyMs`
  const last = new Map(); // key -> when it may ping again
  // Alerts a player can cause (a hold, a limit, a review, a transfer from an unknown wallet) share a budget: 35 wallets
  // each handing in one planned pot flight raised 35 hold alerts, and at a Discord webhook's 30 a minute the owner's
  // alert that an admin released a hold was refused, unseen (security round 235). So at most PLAYER_ALERTS of them go
  // one by one per PLAYER_WINDOW_MS, the rest as one count at the window's end, and every other alert (admin changes,
  // the hot wallet, the breakers) always goes, retried when the webhook refuses it.
  const PLAYER_KEY = /^(flag|hold|review|unmatched|deposit-over)-/;
  const PLAYER_ALERTS = 10, PLAYER_WINDOW_MS = Number(CFG.alertWindowMs) || 10 * 60 * 1000;
  let win = { start: 0, sent: 0, more: 0, timer: null };
  const post = (text, tries = 0, urgent = false) => {
    const body = JSON.stringify({ text: `SOL DUNK (${CFG.network}): ${text}`, content: `SOL DUNK (${CFG.network}): ${text}` });
    fetch(CFG.alertWebhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'manual', signal: AbortSignal.timeout(5000) })
      .then(async (res) => {
        if (res.ok) return;
        let wait = Number(res.headers.get('retry-after')) * 1000;
        if (!(wait >= 0)) { const j = await res.json().catch(() => ({})); wait = Number(j.retry_after) * 1000; }
        line('warn', 'alert webhook refused', { status: res.status, alertText: text.slice(0, 120), retry: urgent && tries < 3 });
        if (urgent && tries < 3 && (res.status === 429 || res.status >= 500)) setTimeout(() => post(text, tries + 1, true), Math.min(Math.max(wait || 2000, 250), 60_000)).unref();
      })
      .catch((e) => line('warn', 'alert webhook failed', { err: e }));
  };
  log.alert = (key, text, { everyMs = 30 * 60 * 1000, level = 'warn', extra } = {}) => {
    line(level, 'ALERT ' + text, { alert: key, ...(extra || {}) });
    const now = Date.now();
    if (now < (last.get(key) || 0)) return;
    last.set(key, now + everyMs);
    if (last.size > 5000) for (const [k, until] of last) if (until <= now) last.delete(k); // one-off keys don't pile up
    if (!CFG.alertWebhook) return;
    if (!PLAYER_KEY.test(key)) return post(text, 0, true);
    if (now - win.start >= PLAYER_WINDOW_MS) win = { start: now, sent: 0, more: 0, timer: null };
    if (win.sent < PLAYER_ALERTS) { win.sent++; return post(text); }
    if (!win.more++) {
      const w = win;
      w.timer = setTimeout(() => post(`${w.more} more holds, limits or reviews in the last ${Math.round(PLAYER_WINDOW_MS / 60_000)} minutes weren't sent one by one. They are in the review queue and the server log.`, 0, true), Math.max(0, w.start + PLAYER_WINDOW_MS - now));
      w.timer.unref();
    }
  };

  // Sentry is optional: install @sentry/node and set SENTRY_DSN
  log.initSentry = async () => {
    if (!CFG.sentryDsn) return;
    try {
      const S = await import('@sentry/node');
      S.init({ dsn: CFG.sentryDsn, environment: CFG.network });
      sentry = S;
      line('info', 'sentry on');
    } catch (e) { line('warn', 'SENTRY_DSN is set but @sentry/node is not installed', { err: e }); }
  };
  return log;
}
