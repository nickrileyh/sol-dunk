// HTTP hardening: security headers and a content security policy for the game page, rate limits, country blocking,
// the origin secret (only your proxy may reach the server) and request logs.
import crypto from 'node:crypto';
import { BlockList, isIP } from 'node:net';

export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// the page's inline scripts, by hash, so nothing else can run (an injected script would steal the sign-in token)
export function pagePolicy(html) {
  const hashes = [];
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] && /\bsrc\s*=/.test(m[1])) continue;
    hashes.push(`'sha256-${crypto.createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
  }
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')}`,
    "style-src 'self' 'unsafe-inline'", // the page sets inline style attributes; scripts are what matter
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'"
  ].join('; ');
}

export function securityHeaders(CFG) {
  const https = /^https:/.test(CFG.publicUrl);
  return (req, res, next) => {
    res.set({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()'
    });
    if (https) res.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

// fixed-window counters in memory. One server: enough. Several behind a balancer: each counts its own share, which
// still caps abuse; the per-player database rules (one open run, row locks) hold regardless.
// The network a request comes from, for everything counted per network (the rate limits, the cover share). An IPv6
// line gets a whole /64 (billions of addresses), so counting each address alone would let one person look like
// billions; an IPv4 address written as IPv6 (::ffff:a.b.c.d) is that IPv4 address.
export function netKey(ip) {
  let a = String(ip || '').trim().toLowerCase();
  const m = /^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (m) return m[1];
  if (!a.includes(':')) return a;
  a = a.replace(/%.*$/, '');
  const [head, tail = null] = a.split('::');
  const hs = head ? head.split(':') : [], ts = tail ? tail.split(':') : [];
  if (/\./.test(ts[ts.length - 1] || hs[hs.length - 1] || '')) return a; // an embedded IPv4 tail other than ::ffff: (rare): as is
  const full = tail === null ? hs : [...hs, ...Array(Math.max(0, 8 - hs.length - ts.length)).fill('0'), ...ts];
  if (full.length !== 8 || full.some((h) => !/^[0-9a-f]{1,4}$/.test(h))) return a;
  return full.slice(0, 4).map((h) => parseInt(h, 16).toString(16)).join(':') + '::/64';
}

// The /48 an IPv6 address is in (round 205), or null for IPv4. A /48 is the most one site is normally given, and a
// tunnel broker hands one out free to anyone, so counted by /64 alone one person had 65,536 networks. The cover share
// also counts each /48 as a whole, at a looser share, so honest neighbours on one carrier's /48 aren't held to one /64's.
export function net48Key(ip) {
  const k = netKey(ip);
  if (!k.endsWith('::/64')) return null;
  return k.split(':').slice(0, 3).join(':') + '::/48';
}

export function createLimiter(CFG) {
  const buckets = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k); }, 60_000).unref();
  const limit = (name, max, windowMs, keyOf = (req) => netKey(req.ip)) => (req, res, next) => {
    if (!CFG.rateLimit) return next();
    const key = name + ':' + keyOf(req), now = Date.now();
    let b = buckets.get(key);
    if (!b || b.reset < now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
    if (++b.n > max) {
      res.set('retry-after', String(Math.ceil((b.reset - now) / 1000)));
      return res.status(429).json({ error: 'Too many requests. Wait a moment and try again.' });
    }
    next();
  };
  // when a key's count is already at max in its current window: the ms left in it (0 if not full), without counting
  // this request (security round 693)
  limit.full = (name, key, max) => { if (!CFG.rateLimit) return 0; const b = buckets.get(name + ':' + key), now = Date.now(); return b && b.reset >= now && b.n >= max ? Math.max(1, b.reset - now) : 0; };
  return limit;
}

export function countryOf(CFG, req) { return String(req.get(CFG.geoHeader) || '').trim().toUpperCase(); }
// refuse play from blocked countries (and, with GEO_REQUIRED, from unknown ones). Signing in, the balance and
// withdrawals stay open everywhere, so nobody is cut off from their own money.
export function geoGate(CFG) {
  const blocked = new Set(CFG.blockedCountries);
  return (req, res, next) => {
    if (!blocked.size && !CFG.geoRequired) return next();
    const c = countryOf(CFG, req);
    if ((c && blocked.has(c)) || (!c && CFG.geoRequired) || c === 'XX' || c === 'T1') {
      return res.status(451).json({ error: 'SOL DUNK isn’t available where you are.', country: c || null });
    }
    next();
  };
}

// with ORIGIN_SECRET set, every request must carry it (your CDN or proxy adds the header), so nobody can skip the
// proxy and fake the country header. /healthz stays open for the container's own health check.
export function originGuard(CFG) {
  return (req, res, next) => {
    if (!CFG.originSecret || req.path === '/healthz') return next();
    if (safeEqual(req.get('x-origin-secret') || '', CFG.originSecret)) return next();
    res.status(403).json({ error: 'Forbidden' });
  };
}

// Behind a CDN that names the visitor in its own header (Cloudflare's cf-connecting-ip), IP_HEADER makes that the
// player's address. The bundled Caddy replaces the X-Forwarded-For of any proxy it doesn't trust, so with Cloudflare in
// front, TRUST_PROXY alone gives every player one of Cloudflare's addresses: the rate limits, the network checks and
// the admin IP list would then count everyone on one Cloudflare edge as one player. It runs after originGuard, so with
// ORIGIN_SECRET only requests that came through the CDN are believed; a value that isn't an address is ignored.
export function clientIp(CFG) {
  return (req, res, next) => {
    if (CFG.ipHeader) {
      const v = String(req.get(CFG.ipHeader) || '').trim();
      if (isIP(v)) Object.defineProperty(req, 'ip', { value: v, configurable: true, enumerable: true });
    }
    next();
  };
}

// a request's address as the logs keep it: at most 200 characters, then its full length
export const fullPath = (req) => String(req.originalUrl || req.url || '').split('?')[0];
export const logPath = (req) => { const p = fullPath(req); return p.length > 200 ? p.slice(0, 200) + '…(' + p.length + ')' : p; };

export function requestLog(log) {
  return (req, res, next) => {
    const t0 = process.hrtime.bigint(), id = crypto.randomBytes(6).toString('hex');
    res.set('x-request-id', id);
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - t0) / 1e6, s = res.statusCode;
      // a made-up page address is noise (debug), and an address is cut to 200 characters: a request for a 15 KB address
      // wrote 15 KB to the log with no rate limit outside /api, so about 7,000 of them pushed every kept log (5 x 20 MB in
      // the deploy kit) out of rotation, the record of whatever came before (security round 233)
      const lvl = s >= 500 ? 'warn' : s >= 400 && s !== 401 && fullPath(req).startsWith('/api/') ? 'info' : 'debug';
      log[lvl]('http', { id, m: String(req.method).slice(0, 16), p: logPath(req), s, ms: Math.round(ms), ip: req.ip, who: res.locals.who });
    });
    next();
  };
}

// Addresses that don't name one player's network: loopback, private and link-local ranges, and carrier-grade NAT
// (100.64.0.0/10, where a mobile carrier puts many customers behind one address). When the server sees one of these
// it is either behind a proxy that isn't trusted (TRUST_PROXY) or the player shares the address with many others, so
// a check that links players by network ignores it.
const SHARED = new BlockList();
for (const [a, n] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16], ['100.64.0.0', 10], ['0.0.0.0', 8]]) SHARED.addSubnet(a, n, 'ipv4');
for (const [a, n] of [['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10]]) SHARED.addSubnet(a, n, 'ipv6');
export function publicIp(ip) {
  let a = String(ip || '').trim().toLowerCase().replace(/%.*$/, '');
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (m) a = m[1];
  const v = isIP(a);
  return v === 4 ? !SHARED.check(a, 'ipv4') : v === 6 ? !SHARED.check(a, 'ipv6') : false;
}

// Tells the operator, once a day, when the proxy setup means the server sees the wrong addresses (launch prep round
// 103). Every limit counts by address (sign-ins, new wallets, requests, the cover a network may hold), so:
//  - behind a proxy with no TRUST_PROXY (requests come from a private address with X-Forwarded-For), every player
//    looks like the proxy and shares one count: the whole site gets 30 sign-ins and 15 new wallets a minute;
//  - behind Cloudflare with no IP_HEADER (requests carry CF-Connecting-IP), every player gets a Cloudflare address,
//    a few hundred shared by everyone.
// The startup warning only guesses at this; the requests show it. Nothing is refused: the fix is in the settings.
// Which hops' X-Forwarded-For the server believes (security round 270). A plain number trusted the connection's own
// address whatever it was, so with the app reachable straight from the internet (a published port, a deploy without
// the bundled Caddy) anyone could write their own address into X-Forwarded-For: pass ADMIN_IPS with a stolen operator
// token, and take a fresh address for every sign-in, new wallet and network cover limit. Now the header counts only
// when the connection comes from a private address, as a proxy on the same machine or network does.
export function trustProxyFn(CFG) {
  const n = CFG.trustProxy;
  if (n === true) return true; // refused on mainnet
  if (!n) return false;
  return (addr, i) => i < n && (i > 0 || !publicIp(addr));
}

export function proxyCheck(CFG, log) {
  const told = { xff: false, cf: false, pub: false };
  return (req, res, next) => {
    if (!told.pub && CFG.trustProxy && req.get('x-forwarded-for') && publicIp(req.socket.remoteAddress)) {
      told.pub = true;
      log.alert('proxy-public', 'A request with X-Forwarded-For came straight from a public address, not through the proxy, so its header was not believed. The app should be reachable only through the proxy: close its port to the internet.', { level: 'error', everyMs: 24 * 60 * 60_000 });
    }
    if (!told.xff && !CFG.trustProxy && !CFG.ipHeader && req.get('x-forwarded-for') && !publicIp(req.socket.remoteAddress)) {
      told.xff = true;
      log.alert('proxy-unseen', 'Requests reach the server through a proxy (they carry X-Forwarded-For from a private address), but TRUST_PROXY is not set, so every player looks like the proxy and shares one count: the whole site gets 30 sign-ins and 15 new wallets a minute, and the per-network cover limit is off. Set TRUST_PROXY to the number of proxies in front (1 for the bundled Caddy) and restart.', { level: 'error', everyMs: 24 * 60 * 60_000 });
    }
    if (!told.cf && !CFG.ipHeader && req.get('cf-connecting-ip')) {
      told.cf = true;
      log.alert('proxy-cloudflare', 'Requests come through Cloudflare (they carry CF-Connecting-IP), but IP_HEADER is not set, so every player gets a Cloudflare address and shares its limits with strangers. Set IP_HEADER=cf-connecting-ip with ORIGIN_SECRET (or ORIGIN_PRIVATE=1 behind a tunnel) and restart.', { level: 'error', everyMs: 24 * 60 * 60_000 });
    }
    next();
  };
}

// Request bodies nested deeper than any real one (the deepest is a list of taps or addresses, 2 levels) are turned
// away before any route sees them: a 64 KB body can nest 30,000 levels, and anything that walked it recursively
// (pg turning it into a query value, Array.join, JSON.stringify) ran out of stack, so 17 endpoints answered with a
// server error and logged it as one (security round 231). The walk here keeps its own list, so it can't run out.
export const MAX_BODY_DEPTH = 6;
export function tooDeep(v, max = MAX_BODY_DEPTH) {
  const stack = [[v, 1]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x === null || typeof x !== 'object') continue;
    if (d > max) return true;
    for (const k of Object.keys(x)) stack.push([x[k], d + 1]);
  }
  return false;
}
// An object in a body with its own toString or valueOf (JSON can carry {"runId": {"toString": "x"}}) made String() and
// Number() throw, so 12 endpoints answered with a server error and logged it as one (security round 359). No real body
// has such a key, so one is turned away here, with the same walk.
export function oddKeys(v) {
  const stack = [v];
  while (stack.length) {
    const x = stack.pop();
    if (x === null || typeof x !== 'object') continue;
    if (!Array.isArray(x) && (Object.hasOwn(x, 'toString') || Object.hasOwn(x, 'valueOf'))) return true;
    for (const k of Object.keys(x)) stack.push(x[k]);
  }
  return false;
}
export function bodyDepth(max = MAX_BODY_DEPTH) {
  return (req, res, next) => {
    if (!req.body || typeof req.body !== 'object') return next();
    if (tooDeep(req.body, max)) return res.status(400).json({ error: 'Request body is nested too deeply' });
    if (oddKeys(req.body)) return res.status(400).json({ error: 'Invalid request' });
    next();
  };
}
