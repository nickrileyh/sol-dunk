// Structured logs (one JSON object per line), operator alerts (a Slack- or Discord-style webhook) and optional Sentry.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
// the longest alert a Discord webhook takes (it refuses a longer one outright)
export const ALERT_MAX = 2000;
// A list too long for one alert, in as few alerts as fit under ALERT_MAX (with room for the network's prefix): each
// opens with the head (and which part it is), and no line is split between two. head(part, of) gives the opening.
export function alertParts(head, lines) {
  const room = ALERT_MAX - 60;
  const parts = [[]];
  for (const l of lines) {
    const cur = parts[parts.length - 1];
    if (cur.length && head(99, 99).length + cur.join(' ').length + 1 + l.length > room) parts.push([l]); else cur.push(l);
  }
  return parts.map((p, i) => head(i + 1, parts.length) + p.join(' '));
}

// An RPC provider's key lives in its address (a password, a path part or ?api-key=). Errors from fetch and web3.js name
// the whole address ("Request cannot be constructed from a URL that includes credentials: https://user:KEY@..."), and
// they go into the log and, through alerts, to the webhook channel; so the configured RPC addresses are cut to their
// host in every log line and alert, and a password in any address is dropped (security round 178)
export function redactor(CFG) {
  const urls = [CFG.rpc, ...(CFG.rpcBackup || [])].filter((u) => typeof u === 'string' && u.length > 8);
  const pairs = urls.map((u) => { let h; try { const x = new URL(u); h = x.protocol + '//' + x.host; } catch { h = 'the RPC address'; } return [u, h]; })
    .sort((a, b) => b[0].length - a[0].length);
  return (t) => {
    let s = String(t);
    for (const [u, h] of pairs) if (s.includes(u)) s = s.split(u).join(h);
    return s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s\/@"'<>]+@/gi, '$1');
  };
}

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
  const redact = redactor(CFG);
  let sentry = null;
  const line = (level, msg, extra) => {
    if (LEVELS[level] < min) return;
    const o = { t: new Date().toISOString(), level, msg, ...(extra || {}) };
    if (o.err instanceof Error) o.err = { message: o.err.message, stack: o.err.stack, code: o.err.code };
    const s = redact(JSON.stringify(o));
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

  // alerts: deduplicated per key, so a stuck condition pings at most once per `everyMs`. A webhook that answers with an
  // error (a mistyped or revoked address answers 404 or 403, and fetch doesn't count that as failing) or doesn't answer
  // is a failed delivery: the key isn't marked as told, so the next time the condition comes round it is sent again, and
  // one retry goes after ALERT_RETRY_MS. `log.alerts` keeps count; the heartbeat is held back while deliveries keep
  // failing (nobody would hear anything else), and the first one through says how many didn't arrive.
  // key -> the time until which it isn't sent again. Most keys name one signature, review or withdrawal and come once,
  // so an entry is kept only while its quiet time lasts and none for everyMs 0: kept forever, every distinct key cost
  // about 570 bytes for the server's life (a million alerts held 565 MB; security round 290)
  const last = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, until] of last) if (until <= now) last.delete(k); }, 10 * 60_000).unref();
  log.alertKeys = () => last.size;
  const st = log.alerts = { sent: 0, failed: 0, failRow: 0, lastOk: 0, lastFail: 0, lastStatus: null, lost: 0, lostSince: 0 };
  log.onAlertFail = null;
  const post = async (text) => {
    // Slack reads <...> as links and mentions (<!channel> pings everyone), so its text has &, < and > escaped as its
    // docs ask; Discord is told to ping nobody. An alert can carry text a player or a chain node wrote, and that
    // mustn't ping the channel or turn into a link (launch prep round 75)
    const full = redact(`SOL DUNK (${CFG.network}): ${text}`);
    // Discord refuses a message over 2000 characters (a 400, so the whole alert was lost); cut it there with a mark, and
    // keep long alerts in parts under that (launch prep round 91)
    const content = full.length > ALERT_MAX ? full.slice(0, ALERT_MAX - 1) + '…' : full;
    const body = JSON.stringify({ text: full.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'), content, allowed_mentions: { parse: [] } });
    try {
      const r = await fetch(CFG.alertWebhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
      if (r.body) await r.arrayBuffer().catch(() => {});
      return { ok: r.ok, status: r.status };
    } catch (e) { return { ok: false, status: null, err: e }; }
  };
  const failed = (key, text, r) => {
    st.failed++; st.failRow++; st.lastFail = Date.now(); st.lastStatus = r.status;
    if (!st.lost) st.lostSince = st.lastFail;
    st.lost++;
    line('error', 'alert webhook failed: this alert didn\'t reach anyone', { alert: key, status: r.status, err: r.err, failRow: st.failRow });
    if (log.onAlertFail) try { log.onAlertFail(); } catch {}
  };
  const deliver = async (key, text, retry) => {
    let r = await post(text);
    if (!r.ok && retry) {
      await new Promise((res) => setTimeout(res, CFG.alertRetryMs || 0).unref());
      r = await post(text);
    }
    if (!r.ok) { if (key) last.delete(key); failed(key, text, r); return r; }
    st.sent++; st.lastOk = Date.now(); st.lastStatus = r.status;
    if (st.lost) {
      const n = st.lost, since = new Date(st.lostSince).toISOString();
      st.lost = 0; st.failRow = 0;
      post(`${n} alert${n === 1 ? '' : 's'} since ${since} didn't reach this channel (the webhook failed). Look in the server's logs for lines with "ALERT" to see what they said.`).catch(() => {});
    }
    st.failRow = 0;
    return r;
  };
  // Alerts a player can cause (a hold, a limit, a review, a token or SOL from an unknown wallet, a pair of accounts)
  // share a budget: 35 wallets each handing in one planned pot flight raised 35 hold alerts, and at a Discord webhook's
  // 30 a minute the owner's alert that an admin released a hold was refused (security round 235; here a dust token
  // sent to the hot wallet costs a fee and raises one too). So at most PLAYER_ALERTS of them go one by one per
  // ALERT_WINDOW_MS, the rest as one count at the window's end; every other alert always goes
  // retired-house too (security round 279: 20 strangers each sending the minimum deposit to a retired hot wallet sent 20
  // alerts one by one; at the current hot wallet the same is already counted, as unmatched)
  // pot-copy too (security round 278: 20 wallets each handing in one account's best pot flight sent 20 alerts one by one)
  const PLAYER_KEY = /^(flag|hold|review|unmatched|deposit-over|over-balance|deposit-claim|unexplained|pot-pair|pot-copy|duel-pair|duel-fan-in|pot-fan-in|retired-house)-|^token-(?=[1-9A-HJ-NP-Za-km-z]{80})/;
  // Holds and limits have a budget of their own (security round 333): with one budget, a limited account making one 0.01
  // SOL withdrawal in review a minute (its own money) used it all, so every hold or limit after it came only as part of
  // the count. Raising a hold or limit takes cheating that the server catches, not a withdrawal.
  const HOLD_KEY = /^(flag|hold)-/;
  const PLAYER_ALERTS = 10, PLAYER_WINDOW_MS = Number(CFG.alertWindowMs) || 10 * 60 * 1000;
  const wins = { hold: { start: 0, sent: 0, more: 0 }, other: { start: 0, sent: 0, more: 0 } };
  const WHAT = { hold: 'holds or limits', other: 'withdrawal reviews or deposits to check, unknown transfers, or copied or paired flights' };
  log.alert = (key, text, { everyMs = 30 * 60 * 1000, level = 'warn', extra } = {}) => {
    line(level, 'ALERT ' + text, { alert: key, ...(extra || {}) });
    const now = Date.now();
    if (now < (last.get(key) || 0)) return;
    if (everyMs > 0) last.set(key, now + everyMs); else last.delete(key);
    if (!CFG.alertWebhook) return;
    if (PLAYER_KEY.test(key)) {
      const g = HOLD_KEY.test(key) ? 'hold' : 'other';
      if (now - wins[g].start >= PLAYER_WINDOW_MS) wins[g] = { start: now, sent: 0, more: 0 };
      const win = wins[g];
      if (win.sent >= PLAYER_ALERTS) {
        if (!win.more++) {
          const w = win, mins = Math.max(1, Math.round(PLAYER_WINDOW_MS / 60_000));
          setTimeout(() => deliver(null, `${w.more} more ${WHAT[g]} in the last ${mins} minute${mins === 1 ? '' : 's'} weren't sent one by one. They are in the review queue and in the server's logs (lines with "ALERT").`, true)
            .catch((e) => line('warn', 'alert webhook failed', { err: e })), Math.max(0, w.start + PLAYER_WINDOW_MS - now)).unref();
        }
        return;
      }
      win.sent++;
    }
    deliver(key, text, true).catch((e) => line('warn', 'alert webhook failed', { err: e }));
  };
  // a test from the operator: sent at once, no retry, and the answer says whether it arrived
  log.alertTest = async (text) => {
    if (!CFG.alertWebhook) return { ok: false, status: null, why: 'ALERT_WEBHOOK_URL is not set' };
    line('info', 'ALERT ' + text, { alert: 'alert-test' });
    const r = await deliver(null, text, false);
    return { ok: r.ok, status: r.status, ...(r.err ? { why: String(r.err.message || r.err).slice(0, 200) } : {}) };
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
