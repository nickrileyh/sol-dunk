// Numbers for the operator's graphs, in the Prometheus text format (GET /metrics), for a scraper such as Grafana
// Alloy, Prometheus or Better Stack. Alerts fire when something has already gone past a line; graphs show it coming:
// withdrawals queueing for longer each hour, the cover over what players are owed thinning, answers slowing, errors
// climbing after a deploy. Nothing here names a player, a wallet or an address: requests are counted by route
// (the route's pattern, never the path a player asked for) and by status class, and the rest are totals.
//
// METRICS_TOKEN turns it on (without it /metrics answers 404); the scraper sends it as a Bearer token. It is its own
// token, never an operator's: it can only read these numbers.
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { safeEqual } from './http.mjs';

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const MAX_ROUTES = 200; // a route the server doesn't know (a scanner's guesses) is counted as "other", so this holds
const GAUGE_MS = 15_000; // the database and the chain are asked at most this often, however often the scraper asks

const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const lbl = (o) => { const k = Object.keys(o); return k.length ? '{' + k.map((x) => `${x}="${esc(o[x])}"`).join(',') + '}' : ''; };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : 'NaN');

export function createMetrics({ CFG, log, info = {} }) {
  const started = Date.now();
  const http = new Map(); // route|method|class -> count
  const hist = new Map(); // route -> { b: counts per bucket, sum, n }
  const counters = new Map(); // name -> count (db busy, db lost, alerts, ...)
  const lag = monitorEventLoopDelay({ resolution: 20 }); lag.enable();
  let source = null; // async () => gauges, set by the server once it has the database and the chain
  let cache = { at: 0, p: null };

  const route = (req) => {
    if (req.route && req.route.path) return (req.baseUrl || '') + req.route.path;
    return 'other';
  };
  // counts each answer once it has gone out (express sets req.route as the route runs)
  function middleware() {
    return (req, res, next) => {
      const t0 = process.hrtime.bigint();
      res.on('finish', () => {
        let r = route(req);
        if (!hist.has(r) && hist.size >= MAX_ROUTES) r = 'other';
        const k = r + '|' + req.method + '|' + Math.floor(res.statusCode / 100) + 'xx';
        http.set(k, (http.get(k) || 0) + 1);
        const s = Number(process.hrtime.bigint() - t0) / 1e9;
        let h = hist.get(r);
        if (!h) { h = { b: BUCKETS.map(() => 0), sum: 0, n: 0 }; hist.set(r, h); }
        for (let i = 0; i < BUCKETS.length; i++) if (s <= BUCKETS[i]) h.b[i]++;
        h.sum += s; h.n++;
      });
      next();
    };
  }
  const count = (name, n = 1) => counters.set(name, (counters.get(name) || 0) + n);

  async function gauges() {
    if (!source) return null;
    if (!cache.p || Date.now() - cache.at > GAUGE_MS) {
      cache.at = Date.now();
      cache.p = source().catch((e) => { log.warn('metrics: could not read the totals', { err: e }); cache.at = 0; return null; });
    }
    return cache.p;
  }

  async function text() {
    const out = [];
    const metric = (name, type, help, rows) => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [l, v] of rows) out.push(name + lbl(l) + ' ' + num(v));
    };
    metric('soldunk_info', 'gauge', 'The server: its network and the rules it plays by.', [[{ network: CFG.mock ? 'mock' : CFG.network, engine: info.engine || '', rules: info.rules || '' }, 1]]);
    metric('soldunk_uptime_seconds', 'gauge', 'Seconds since this server started.', [[{}, (Date.now() - started) / 1000]]);
    metric('soldunk_process_resident_bytes', 'gauge', 'Memory the server process holds.', [[{}, process.memoryUsage().rss]]);
    metric('soldunk_event_loop_delay_p99_seconds', 'gauge', 'How late the server ran its work (99th percentile since the last scrape): over a tenth of a second, players feel it.', [[{}, lag.percentile(99) / 1e9]]);
    lag.reset();
    metric('soldunk_http_requests_total', 'counter', 'Answers sent, by route pattern, method and status class.',
      [...http].map(([k, v]) => { const [r, m, c] = k.split('|'); return [{ route: r, method: m, status: c }, v]; }));
    out.push('# HELP soldunk_http_request_duration_seconds How long answers took, by route pattern.', '# TYPE soldunk_http_request_duration_seconds histogram');
    for (const [r, h] of hist) {
      BUCKETS.forEach((b, i) => out.push(`soldunk_http_request_duration_seconds_bucket${lbl({ route: r, le: b })} ${h.b[i]}`));
      out.push(`soldunk_http_request_duration_seconds_bucket${lbl({ route: r, le: '+Inf' })} ${h.n}`);
      out.push(`soldunk_http_request_duration_seconds_sum${lbl({ route: r })} ${num(h.sum)}`, `soldunk_http_request_duration_seconds_count${lbl({ route: r })} ${h.n}`);
    }
    metric('soldunk_events_total', 'counter', 'Things worth counting: requests the database turned away as busy (db_busy), lost database connections (db_lost), requests that waited on an RPC provider when none answered (rpc_down), alerts raised (alert).',
      [...counters].map(([k, v]) => [{ event: k }, v]));
    const g = await gauges();
    metric('soldunk_totals_ok', 'gauge', '1 when the totals below were read; 0 when the database or the chain could not be asked (the totals are then left out).', [[{}, g ? 1 : 0]]);
    if (g) {
      for (const [name, help, rows] of g) metric(name, 'gauge', help, rows);
    }
    return out.join('\n') + '\n';
  }

  function mount(app, limit) {
    app.get('/metrics', limit('metrics', 120, 60_000), (req, res) => {
      if (!CFG.metricsToken) return res.status(404).json({ error: 'Not found' });
      const h = req.get('authorization') || '';
      if (!h.startsWith('Bearer ') || !safeEqual(h.slice(7), CFG.metricsToken)) {
        log.warn('metrics: refused a scrape without the token', { ip: req.ip });
        return res.status(401).json({ error: 'Unauthorized' });
      }
      text().then((t) => res.status(200).type('text/plain; version=0.0.4').set('cache-control', 'no-store').send(t),
        (e) => { log.warn('metrics failed', { err: e }); if (!res.headersSent) res.status(500).json({ error: 'Server error' }); });
    });
  }

  return { middleware, count, setSource: (fn) => { source = fn; cache = { at: 0, p: null }; }, mount, text, stop: () => lag.disable() };
}
