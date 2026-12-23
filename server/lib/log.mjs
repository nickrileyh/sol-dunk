// Structured logs (one JSON object per line), operator alerts (a Slack- or Discord-style webhook) and optional Sentry.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// Sentry events and breadcrumbs, cut down to what helps find a bug (security round 401): no headers, cookies, body,
// query string or player address, and outgoing requests by their host and path only (an RPC_URL can carry the
// provider's key in its query or path, so the path is dropped too).
const pathOnly = (u) => { try { const x = new URL(String(u)); return x.origin + x.pathname; } catch { return String(u).split('?')[0].split('#')[0]; } };
export function sentryScrub(ev) {
  if (ev && ev.request) {
    const r = ev.request;
    ev.request = { method: r.method, url: r.url ? pathOnly(r.url) : undefined };
  }
  if (ev && ev.user) ev.user = ev.user.id ? { id: ev.user.id } : undefined;
  if (ev && Array.isArray(ev.breadcrumbs)) ev.breadcrumbs = ev.breadcrumbs.map(sentryCrumb).filter(Boolean);
  if (ev && ev.contexts && ev.contexts.trace && ev.contexts.trace.data) {
    const d = ev.contexts.trace.data;
    for (const k of Object.keys(d)) if (/url|query|target|header|http\.(request|response)\./i.test(k)) delete d[k];
  }
  if (ev && Array.isArray(ev.spans)) for (const sp of ev.spans) if (sp && sp.data) for (const k of Object.keys(sp.data)) if (/url|query|target|header/i.test(k)) delete sp.data[k];
  return ev;
}
export function sentryCrumb(b) {
  if (!b) return b;
  if (b.data) {
    const d = { ...b.data };
    for (const k of Object.keys(d)) if (/url|query|fragment|header|body|authorization|cookie/i.test(k)) delete d[k];
    if (b.data.url) d.host = (() => { try { return new URL(String(b.data.url)).host; } catch { return undefined; } })();
    b = { ...b, data: d };
  }
  if (typeof b.message === 'string') b = { ...b, message: b.message.replace(/https?:\/\/[^\s]+/g, (m) => { try { return new URL(m).host; } catch { return '[address]'; } }) };
  return b;
}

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
  // Holds and limits have a budget of their own: with one budget, a limited account making one 0.01 SOL withdrawal in
  // review a minute (its own money) used it all, so every hold or limit after it came only as part of the count
  // (round 333). Raising a hold or limit takes cheating that the server catches, not a withdrawal.
  const PLAYER_KEY = /^(flag|hold|review|unmatched|deposit-over)-/, HOLD_KEY = /^(flag|hold)-/;
  const PLAYER_ALERTS = 10, PLAYER_WINDOW_MS = Number(CFG.alertWindowMs) || 10 * 60 * 1000;
  const wins = { hold: { start: 0, sent: 0, more: 0 }, other: { start: 0, sent: 0, more: 0 } };
  const what = { hold: 'holds or limits', other: 'withdrawal reviews or deposits to check' };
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
    const g = HOLD_KEY.test(key) ? 'hold' : 'other';
    if (now - wins[g].start >= PLAYER_WINDOW_MS) wins[g] = { start: now, sent: 0, more: 0 };
    const win = wins[g];
    if (win.sent < PLAYER_ALERTS) { win.sent++; return post(text); }
    if (!win.more++) {
      const w = win, mins = Math.max(1, Math.round(PLAYER_WINDOW_MS / 60_000));
      setTimeout(() => post(`${w.more} more ${what[g]} in the last ${mins} minute${mins === 1 ? '' : 's'} weren't sent one by one. They are in the review queue and the server log.`, 0, true), Math.max(0, w.start + PLAYER_WINDOW_MS - now)).unref();
    }
  };

  // Sentry is optional: install @sentry/node and set SENTRY_DSN. What it sends is cut down first (security round 401):
  // by default an event from a failed request carried the player's sign-in token (Authorization), cookies, the whole
  // request body (signatures, addresses, amounts) and their address, and its breadcrumbs the full address of every
  // request the server made, including an RPC provider's key in RPC_URL. Only the method and the path stay.
  log.initSentry = async () => {
    if (!CFG.sentryDsn) return;
    try {
      const S = await import('@sentry/node');
      S.init({ dsn: CFG.sentryDsn, environment: CFG.network, sendDefaultPii: false, beforeSend: sentryScrub, beforeSendTransaction: sentryScrub, beforeBreadcrumb: sentryCrumb });
      sentry = S;
      line('info', 'sentry on');
    } catch (e) { line('warn', 'SENTRY_DSN is set but @sentry/node is not installed', { err: e }); }
  };
  return log;
}
