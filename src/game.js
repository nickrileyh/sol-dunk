/* SOL DUNK — browser client. Rendering, input, audio, betting flow. */
(() => {
  'use strict';
  const E = window.DunkEngine, PAY = window.DunkPaytable, BOT = window.DunkBot, POTS = window.DunkPots, MS = window.DunkMissions, SP = window.DunkSpecial, DU = window.DunkDuel, LV = window.DunkLevels, TR = window.DunkTrophies;
  const CFG = Object.assign({ serverUrl: null, network: 'devnet', demoStart: 10, minBet: 0.001, maxBet: 100, solIconUrl: null }, window.SOL_DUNK_CONFIG || {});
  const W = E.WORLD, P = E.PHYS, DT = E.DT, NL = E.LEVELS, NH = E.HOOPS_PER_LEVEL, EV = E.EV;
  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const lerp = (a, b, t) => a + (b - a) * t;
  const rnd = (a, b) => a + Math.random() * (b - a);
  // Reduce Motion is read live: turning it on or off in the phone's settings applies at once, without a reload
  const RM = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)');
  let REDUCED = !!(RM && RM.matches);
  if (RM) { const f = (e) => { REDUCED = !!e.matches; }; if (RM.addEventListener) RM.addEventListener('change', f); else if (RM.addListener) RM.addListener(f); }
  const round9 = (x) => Math.round(x * 1e9) / 1e9;
  const FONT_ROUND = 'ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
  const FONT_DISPLAY = '"SD Display", ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif'; // canvas numbers and labels: the display face (style.css)

  // ---------------------------------------------------------------- format
  function fmtSol(x) { const a = Math.abs(x); return x.toFixed(a >= 100 ? 2 : a >= 10 ? 3 : 4); }
  function fmtBal(x) { return x >= 1 ? x.toFixed(2) : x.toFixed(4); }
  // a display amount: fmtSol's precision without the trailing zeros, but at least two decimals (0.13, 0.10, 0.1186)
  function fmtAmt(x) { const [i, f = ''] = fmtSol(x).split('.'), t = f.replace(/0+$/, ''); return i + '.' + (t.length >= 2 ? t : (t + '00').slice(0, 2)); }
  // an amount in a third-of-a-row tile: four decimals under 10 SOL, two from 10 and none from 1,000, so "+12.39" and "−1234" fit beside their neighbours at 320 ("+12.3885" ran into the next tile)
  function tileAmt(x) { return x < 10 ? fmtAmt(x) : x < 1000 ? x.toFixed(2) : Math.round(x).toString(); }
  function fmtBet(x) { return (Math.round(x * 1e4) / 1e4).toString(); }
  // an amount to claim: fmtBet, but one too small for four decimals keeps two significant digits (0.000043), never "0"
  // an amount and its unit kept on one line in running text ("1" alone at a line's end, "SOL" on the next, read badly)
  const nwSol = (x) => `<span class="nw">${x} SOL</span>`;
  function fmtClaim(x) { if (!(x > 0) || x >= 0.0001) return fmtBet(x); const d = Math.min(9, Math.ceil(-Math.log10(x)) + 1); return x.toFixed(d).replace(/0+$/, ''); }
  // a share as a percent, e.g. 0.05 -> "5%", 0.035 -> "3.5%"
  const pctTxt = (x) => (Math.round(x * 1000) / 10) + '%';
  function fmtMult(m) { return (m < 10 ? m.toFixed(2) : m < 100 ? m.toFixed(1) : Math.round(m).toString()) + '×'; }
  function fmtX(m) { return '×' + m.toFixed(3); }

  // ---------------------------------------------------------------- storage
  const store = {
    get(k, d) { try { const v = localStorage.getItem('soldunk.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('soldunk.' + k, JSON.stringify(v)); } catch (e) { /* storage unavailable */ } }
  };

  // ---------------------------------------------------------------- sha256 / hmac (sync, for provably-fair seeds)
  const K256 = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const ror = (x, n) => (x >>> n) | (x << (32 - n));
  function sha256(msg) {
    const l = msg.length, total = ((l + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total); buf.set(msg); buf[l] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(total - 4, (l * 8) >>> 0); dv.setUint32(total - 8, Math.floor(l / 536870912));
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a, h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    for (let off = 0; off < total; off += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (let i = 16; i < 64; i++) {
        const s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) | 0;
        const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    const out = new Uint8Array(32), od = new DataView(out.buffer);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => od.setUint32(i * 4, v >>> 0));
    return out;
  }
  function hmac256(key, msg) {
    if (key.length > 64) key = sha256(key);
    const k = new Uint8Array(64); k.set(key);
    const ip = new Uint8Array(64 + msg.length), op = new Uint8Array(96);
    for (let i = 0; i < 64; i++) { ip[i] = k[i] ^ 0x36; op[i] = k[i] ^ 0x5c; }
    ip.set(msg, 64); op.set(sha256(ip), 64);
    return sha256(op);
  }
  const utf8 = (s) => new TextEncoder().encode(s);
  const hex = (u) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');
  function randomHex(n) { const a = new Uint8Array(n); if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a); else for (let i = 0; i < n; i++) a[i] = (Math.random() * 256) | 0; return hex(a); }
  // Level seed = HMAC-SHA256(serverSeed, clientSeed:nonce:level). Same derivation on the server.
  function deriveLevelSeed(serverSeed, clientSeed, nonce, level) { return hex(hmac256(utf8(serverSeed), utf8(clientSeed + ':' + nonce + ':' + level))); }
  // The server shows the hash of the seed its next start will use (nextSeedHash) before the page picks its client seed,
  // and a start's answer names the seed it used (serverSeedHash): the page compares the two (security round 675). An
  // answer can arrive after a later one (a balance refresh sent before a start, answered after it) and carry a hash a
  // start has since used. A hash is only ever replaced by being used, so a used one is never taken back (round 677).
  function noteSeedHash(st, j) {
    if (!j) return;
    if ((typeof j.nextSeedHash === 'string' && !st.used.has(j.nextSeedHash)) || j.nextSeedHash === null) st.next = j.nextSeedHash;
    if (typeof j.serverSeedHash === 'string') st.used.add(j.serverSeedHash);
  }

  // ---------------------------------------------------------------- settings / stats / wallet
  const settings = Object.assign({ sound: true, haptics: true }, store.get('settings', {}));
  const stats = Object.assign({ runs: 0, wagered: 0, returned: 0, best: 0, hoops: 0, swishes: 0, deepest: 0, history: [] }, store.get('stats', {}));
  // a damaged field (a hand-edited save, or one cut off by a bug) mustn't stop the game from opening: the history is read
  // at boot, so a non-list there threw before the lobby drew, on every load after
  if (!Array.isArray(stats.history)) stats.history = [];
  stats.history = stats.history.filter((h) => h && typeof h === 'object' && Number.isInteger(h.di) && ['bet', 'payout', 'mult'].every((k) => Number.isFinite(h[k]))); // the Runs list reads these
  for (const k of ['runs', 'wagered', 'returned', 'best', 'hoops', 'swishes', 'deepest', 'ringRun', 'perfRun']) if (!Number.isFinite(stats[k])) stats[k] = 0;
  if (stats.runPlayed == null) stats.runPlayed = stats.wagered || 0;
  if (!Number.isFinite(stats.runPlayed)) stats.runPlayed = stats.wagered; // bets on regular runs (the specials open at SP.UNLOCK entries)
  const prefs = Object.assign({ di: 0, bet: 0.1 }, store.get('prefs', {}));
  const wallet = { balance: store.get('balance', CFG.demoStart), nonce: store.get('nonce', 0) };
  // a damaged counter (a hand-edited save) would show as NaN or Infinity in every run's fairness details from then on
  if (!(Number.isSafeInteger(wallet.nonce) && wallet.nonce >= 0)) wallet.nonce = Number.isFinite(wallet.nonce) && wallet.nonce > 0 && wallet.nonce < Number.MAX_SAFE_INTEGER ? Math.floor(wallet.nonce) : 0;
  function saveAll() {
    store.set('settings', settings); store.set('stats', stats); store.set('prefs', prefs);
    store.set('balance', wallet.balance); store.set('nonce', wallet.nonce);
    store.set('profile', profile);
  }

  // ---------------------------------------------------------------- progression
  // Score, XP, achievements, missions and cosmetics. All of it is presentation:
  // nothing here changes bets, ring layouts, physics or payouts, and XP never depends on bet size.
  const NT = E.DIFFS.length;
  const blankLv = () => E.DIFFS.map(() => Array.from({ length: NL }, () => [0, 0])); // [attempts, clears] per tier/level
  function fixProfile(p) {
    // engine v14 has two modes (the owner asked for Easy and Hard): Easy is the old Pro and Hard the old Legend, the
    // same rings, so their records carry over; Rookie's and All-Star's best score and deepest level join the nearest
    if (NT === 2) {
      if (Array.isArray(p.lv) && p.lv.length === 4) p.lv = [p.lv[1], p.lv[3]];
      for (const k of ['best', 'deep']) if (Array.isArray(p[k]) && p[k].length === 4) p[k] = [Math.max(p[k][0] || 0, p[k][1] || 0), Math.max(p[k][2] || 0, p[k][3] || 0)];
    }
    if (!Array.isArray(p.lv) || p.lv.length !== NT) p.lv = blankLv();
    if (!Array.isArray(p.best) || p.best.length !== NT) p.best = E.DIFFS.map(() => 0);
    if (!Array.isArray(p.deep) || p.deep.length !== NT) p.deep = E.DIFFS.map(() => 0);
    if (!Array.isArray(p.owned)) p.owned = [];
    // flames, rims and courts are no longer things you own: the game's colours are fixed (Solana's)
    p.owned = p.owned.filter((k) => /^(ball|wing|trail):/.test(k));
    for (const k of ['ball:classic', 'wing:angel', 'trail:classic', 'trail:none']) if (!p.owned.includes(k)) p.owned.push(k);
    if (!Array.isArray(p.fresh)) p.fresh = [];
    p.fresh = p.fresh.filter((k) => /^(ball|wing|trail):/.test(k));
    p.ach = p.ach || {}; p.tot = Object.assign({ swish: 0, perfect: 0 }, p.tot || {});
    if (p.tot.streak == null) p.tot.streak = p.ach.streak10 ? 10 : p.ach.nova5 ? 5 : p.ach.fire3 ? 3 : 0;
    if (p.tot.rbest == null) p.tot.rbest = p.ach.streak10 ? 10 : p.ach.nova5 ? 5 : p.ach.fire3 ? 3 : 0; // the same, in regular runs only (the streak trophies' progress) // the longest swish streak (records from before start at what their trophies show)
    p.eq = Object.assign({ ball: 'classic', wing: 'angel', trail: 'classic' }, p.eq || {});
    delete p.eq.flame; delete p.eq.rim; delete p.eq.court;
    p.card = Object.assign({ name: '', emblem: 'ball', color: 0, title: 'rookie' }, p.card || {});
    p.mNew = p.mNew | 0; // missions finished since the Missions tab was last opened
    // an edited save's missions and rakeback records: every amount and count read back as a real number of 0 or more,
    // and every mission as an object, or the Missions and Profile tabs show NaN and a mission that isn't an object
    // stops the game from starting (the rules files keep their own checks for the server)
    const num = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? x : 0; };
    // the same for the player card's name, the lifetime totals and the trophy SOL claimed: an edited save showed
    // [object Object] or ∞ on Profile, Stats and Trophies
    if (typeof p.card.name !== 'string') p.card.name = '';
    for (const k of ['swish', 'perfect', 'streak', 'rbest']) if (p.tot[k] != null) p.tot[k] = Math.floor(num(p.tot[k]));
    if (p.troc && typeof p.troc === 'object' && !Array.isArray(p.troc)) for (const k in p.troc) {
      const v = p.troc[k]; // a trophy marked claimed stays claimed, at its own reward when the amount can't be read
      p.troc[k] = num(v) || (v && Object.prototype.hasOwnProperty.call(TR.BY, k) ? TR.reward(TR.BY[k], TR.UNIT) : 0);
    }
    if (p.ms && typeof p.ms === 'object' && !Array.isArray(p.ms)) {
      const m = p.ms;
      m.dp = num(m.dp); m.wp = num(m.wp); m.ready = num(m.ready); m.wd = Math.floor(num(m.wd));
      if (typeof m.wdd !== 'string') m.wdd = '';
      for (const k of ['d', 'w']) if (Array.isArray(m[k])) m[k] = m[k].map((x) => {
        const o = x && typeof x === 'object' ? x : {}, c = { p: num(o.p), done: !!o.done, paid: !!o.paid };
        if (o.c === false) c.c = false; else if (o.c != null) c.c = true; // no c: released before claims existed (counts as claimed)
        if (o.r != null || (c.paid && c.c === false)) c.r = num(o.r); // a released reward always has its amount
        return c;
      });
    } else delete p.ms;
    if (p.rb && typeof p.rb === 'object' && !Array.isArray(p.rb)) {
      const r = p.rb;
      for (const k of ['acc', 'ready', 'paid', 'v']) if (k in r) r[k] = num(r[k]);
      if (Array.isArray(r.w)) r.w = r.w.map(num);
      if (!(Number.isFinite(r.k) && r.k >= 0)) delete r.k;
      if (r.rec && typeof r.rec === 'object' && r.rec.r && typeof r.rec.r === 'object' && !Array.isArray(r.rec.r)) {
        const out = {};
        for (const key in r.rec.r) { const v = r.rec.r[key]; if (Array.isArray(v) && v.length === 2) out[key] = [num(v[0]), num(v[1])]; }
        r.rec = { r: out, n: num(r.rec.n), nb: num(r.rec.nb) };
      } else delete r.rec;
    } else delete p.rb;
    return p;
  }
  // an edited save's play preferences: each read back in the shape the game uses, or left out for the game's own
  // default (a word or number where a list or record belongs crashed practice and the first-ring callouts, and a word
  // for the bet showed NaN in the lobby and blocked play)
  (function fixPrefs(p) {
    const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x), pos = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0;
    if (!(Number.isInteger(p.di) && p.di >= 0 && p.di < E.DIFFS.length)) p.di = 0;
    if (!pos(p.bet)) p.bet = 0.1;
    const perTier = (k, ok) => { if (p[k] == null) return; if (!Array.isArray(p[k])) { delete p[k]; return; } const a = p[k]; p[k] = E.DIFFS.map((_, i) => ok(a[i])); };
    perTier('pracReach', (x) => (Number.isInteger(x) && x >= 1 ? Math.min(x, NL) : 1));
    perTier('pracBest', (x) => (pos(x) ? x : 0));
    perTier('pracSw', (x) => (pos(x) ? Math.floor(x) : 0));
    perTier('pracRec', (x) => (isObj(x) ? x : null));
    for (const k of ['got', 'met', 'drill', 'drillRec']) if (p[k] != null && !isObj(p[k])) delete p[k];
    if (p.pracClears != null && !pos(p.pracClears)) p.pracClears = 0;
  })(prefs);
  const profile = fixProfile(Object.assign({ xp: 0 }, store.get('profile', {})));
  if (!prefs.met) { // a player who has already flown levels with moving or tilted rings (in a run or in practice) needs no first-meeting line (see NEW_KINDS)
    const tried = (di, L) => !!(profile.lv[di] && profile.lv[di][L - 1] && profile.lv[di][L - 1][0] > 0);
    const pr = prefs.pracReach || [1, 1]; // the furthest practice level reached on each tier
    prefs.met = {};
    if (tried(0, 2) || tried(1, 1) || pr[0] >= 2 || pr[1] >= 2) prefs.met.mov = 1;
    if (tried(0, 4) || tried(1, 2) || pr[0] >= 4 || pr[1] >= 2) prefs.met.tilt = 1;
  }
  if (!prefs.got) { // a player who has already cleared levels with moving or tilted rings gets no first-ring callout (see FIRST_GOT)
    const clearedFrom = (di, L) => !!(profile.lv[di] && profile.lv[di].some((r, k) => k >= L - 1 && r && r[1] > 0));
    const pr = prefs.pracReach || [1, 1]; // practice reach N means level N-1 was cleared
    prefs.got = {};
    if (clearedFrom(0, 2) || clearedFrom(1, 1) || pr[0] >= 3 || pr[1] >= 2) prefs.got.mov = 1;
    if (clearedFrom(0, 4) || clearedFrom(1, 2) || pr[0] >= 5 || pr[1] >= 3) prefs.got.tilt = 1;
  }
  if (profile.xpv !== 2) { // levels take more XP now: saved XP moves to the new curve at the same level, the same way through it
    profile.xp = profile.xp > 0 ? LV.fromOld(profile.xp) : 0; profile.xpv = 2; store.set('profile', profile);
  }
  if (store.get('modes', 0) < 2) { // the four old tiers become the two modes (see fixProfile)
    const M = [0, 0, 1, 1];
    prefs.di = M[prefs.di] || 0;
    for (const h of stats.history) if (h.di != null) h.di = M[h.di] || 0;
    store.set('modes', 2); saveAll();
  }
  if (!(prefs.di >= 0 && prefs.di < NT)) prefs.di = 0;
  stats.history = stats.history.filter((h) => E.DIFFS[h.di]); // after the old four tiers have become the two modes

  // Flappy-Dunk-style points: rim +1, swish +2, every swish in a row +1 more (up to +6). Perfect level +10.
  const ringPoints = (o, streak) => (o === 'S' ? 1 + Math.min(streak, 5) : 1);
  const PERFECT_BONUS = 10;
  const lvlOf = LV.lvlOf; // { l, into, need }: the level curve is in src/levels.cjs, shared with the server

  // Cosmetics. The ball is always drawn at its exact hitbox size whatever the skin, and rings at their exact
  // collision size. Three categories: ball, wings and trail. None of them changes the game. The game's colours are
  // Solana's and can't be changed (the owner asked for that): one flame, one rim colour and one court (below).
  const BALLS = {
    classic: { name: 'Classic', grad: ['#ffc27a', '#ff8a2a', '#d9620f', '#a8460a'], seam: 'rgba(52,18,2,0.85)', rim: 'rgba(160,200,255,0.35)', halo: '255,140,40' },
    retro: { name: 'Retro', grad: ['#ffffff', '#f2f2f5', '#d6d8e0', '#a7abb8'], seam: 'rgba(25,25,35,0.75)', rim: 'rgba(160,200,255,0.35)', halo: '255,255,255', panels: ['#e0302a', '#1f5fd6'] },
    street: { name: 'Street', grad: ['#c98552', '#9a5a2c', '#6e3c1c', '#3e210f'], seam: 'rgba(22,10,4,0.9)', rim: 'rgba(255,210,170,0.22)', halo: '214,130,70', dots: true },
    neon: { name: 'Neon', grad: ['#33467f', '#18224a', '#0b1128', '#05070f'], seam: '#5ff3ff', glow: '#3fd6ff', rim: 'rgba(95,243,255,0.45)', halo: '63,214,255' },
    tiger: { name: 'Tiger', grad: ['#ffd27a', '#ff9a1f', '#e06a00', '#9c4300'], seam: null, rim: 'rgba(255,230,190,0.4)', halo: '255,150,40', tiger: '#1d0f06' },
    frost: { name: 'Frost', grad: ['#ffffff', '#e2f5ff', '#a4dbff', '#5aa6e6'], seam: 'rgba(36,86,160,0.7)', rim: 'rgba(255,255,255,0.6)', halo: '160,220,255' },
    candy: { name: 'Candy', grad: ['#ffffff', '#fbf1f3', '#efd5db', '#c49aa4'], seam: null, rim: 'rgba(255,255,255,0.7)', halo: '255,110,140', swirl: '#e3263f' },
    lava: { name: 'Lava', grad: ['#5c1c0d', '#2c0b05', '#170402', '#0a0201'], seam: '#ff8a2a', glow: '#ff4d12', rim: 'rgba(255,120,40,0.4)', halo: '255,90,31' },
    camo: { name: 'Camo', grad: ['#a3ad75', '#83904f', '#5f6c38', '#3a4422'], seam: 'rgba(18,22,8,0.85)', rim: 'rgba(230,240,200,0.3)', halo: '150,170,95', camo: ['#55642f', '#2f3a1b', '#c2bd8e'] },
    melon: { name: 'Melon', grad: ['#86e889', '#45b552', '#26843c', '#145726'], seam: 'rgba(8,48,18,0.85)', rim: 'rgba(210,255,210,0.35)', halo: '90,220,110', stripes: 'rgba(16,92,36,0.85)' },
    planet: { name: 'Planet', grad: ['#86d6ff', '#2f88e2', '#1652aa', '#0a2a66'], seam: null, rim: 'rgba(170,225,255,0.75)', halo: '90,170,255', land: ['#5cc46f', '#2f8f4c', '#c9b27a'] },
    moon: { name: 'Moon', grad: ['#f4f4ef', '#d2d3ce', '#a3a49f', '#64655f'], seam: null, rim: 'rgba(255,255,255,0.5)', halo: '225,225,212', craters: true },
    eight: { name: '8-Ball', grad: ['#5b6070', '#23262f', '#0c0e13', '#000000'], seam: null, rim: 'rgba(200,210,255,0.38)', halo: '150,160,200', shine: true, eight: true },
    pixel: { name: 'Pixel', grad: ['#ffc27a', '#ff8a2a', '#d9620f', '#a8460a'], seam: null, rim: null, halo: '255,140,40', pixel: ['#ffe0a8', '#ffab52', '#f27a1c', '#c9530c', '#8a3606'], pseam: '#4a1a05' },
    chrome: { name: 'Chrome', grad: ['#ffffff', '#c9ced8', '#7d8494', '#3a3f4b'], seam: 'rgba(16,20,28,0.55)', rim: 'rgba(255,255,255,0.75)', halo: '205,214,232', chrome: true, shine: true },
    galaxy: { name: 'Galaxy', grad: ['#9a6cff', '#5230b0', '#24125a', '#0c0626'], seam: '#ff86e6', glow: '#d65cff', rim: 'rgba(210,170,255,0.45)', halo: '191,90,242', stars: true },
    diamond: { name: 'Diamond', grad: ['#ffffff', '#dcf7ff', '#93daf6', '#3f90c6'], seam: null, rim: 'rgba(255,255,255,0.85)', halo: '170,230,255', facets: true, shine: true },
    gold: { name: 'Gold', grad: ['#fff8d0', '#ffd84a', '#d9a300', '#7f5200'], seam: 'rgba(92,56,0,0.85)', rim: 'rgba(255,255,255,0.55)', halo: '255,214,10', shine: true },
    // Daily Dunk streak rewards, in Solana's purple and green
    streak: { name: 'Streak', grad: ['#d2adff', '#9945ff', '#5a1fc0', '#240a5a'], seam: '#14f195', glow: '#14f195', rim: 'rgba(210,173,255,0.5)', halo: '153,69,255' }
  };
  // shape: feather (default), bat, bfly (butterfly) or mech. Every shape sits in the same short, compact span.
  const WINGS = {
    angel: { name: 'Angel', near: ['#ffffff', '#f1f3f8', '#cfd5e2'], far: ['#c9cfdb', '#8e96a6'], hi: 'rgba(255,255,255,0.65)', vein: 'rgba(40,50,70,0.22)', edge: 'rgba(30,36,54,0.45)', farEdge: 'rgba(10,12,20,0.5)' },
    shadow: { name: 'Shadow', near: ['#626877', '#2d313b', '#16181e'], far: ['#3c404a', '#1a1c22'], hi: 'rgba(255,255,255,0.13)', vein: 'rgba(255,255,255,0.16)', edge: 'rgba(0,0,0,0.65)', farEdge: 'rgba(0,0,0,0.6)' },
    bat: { name: 'Bat', shape: 'bat', near: ['#8a68ab', '#52346f', '#28173b'], far: ['#4c3562', '#22142f'], hi: 'rgba(255,255,255,0.12)', vein: 'rgba(16,6,26,0.7)', edge: 'rgba(12,4,20,0.75)', farEdge: 'rgba(0,0,0,0.6)' },
    aqua: { name: 'Aqua', near: ['#f0fffd', '#9cf3ff', '#45b9ff'], far: ['#82d2e8', '#2f7fb0'], hi: 'rgba(255,255,255,0.6)', vein: 'rgba(10,80,120,0.25)', edge: 'rgba(10,60,100,0.5)', farEdge: 'rgba(5,30,60,0.5)' },
    butterfly: { name: 'Butterfly', shape: 'bfly', near: ['#fff1fb', '#ff9fd6', '#9b6bff'], far: ['#c987d6', '#6a4cb0'], hi: 'rgba(255,255,255,0.4)', vein: 'rgba(60,20,90,0.5)', edge: 'rgba(48,16,80,0.62)', farEdge: 'rgba(24,8,40,0.55)', spots: 'rgba(255,255,255,0.85)' },
    ember: { name: 'Ember', near: ['#ffe8c4', '#ff9a3c', '#e0451a'], far: ['#d4743a', '#7a2a10'], hi: 'rgba(255,255,255,0.45)', vein: 'rgba(120,30,0,0.3)', edge: 'rgba(90,20,0,0.5)', farEdge: 'rgba(60,10,0,0.5)' },
    mech: { name: 'Mech', shape: 'mech', near: ['#eef1f7', '#a3acbe', '#5d6678'], far: ['#7f8799', '#454c5c'], hi: 'rgba(255,255,255,0.42)', vein: 'rgba(18,24,38,0.55)', edge: 'rgba(12,16,26,0.78)', farEdge: 'rgba(0,0,0,0.55)', rivets: true },
    neon: { name: 'Neon', near: ['#22325a', '#141d3a', '#0a1024'], far: ['#16203a', '#0a0f1f'], hi: 'rgba(95,243,255,0.1)', vein: 'rgba(95,243,255,0.4)', edge: 'rgba(110,246,255,0.95)', farEdge: 'rgba(95,243,255,0.45)', glow: '63,214,255' },
    phoenix: { name: 'Phoenix', near: ['#fff6b8', '#ffa22e', '#e2321a'], far: ['#e07a2c', '#8a200e'], hi: 'rgba(255,255,220,0.55)', vein: 'rgba(150,34,0,0.35)', edge: 'rgba(120,24,0,0.55)', farEdge: 'rgba(70,10,0,0.5)', glow: '255,140,40' },
    gold: { name: 'Gold', near: ['#fff8d6', '#ffd84a', '#c99400'], far: ['#d6b04a', '#8a6a10'], hi: 'rgba(255,255,255,0.55)', vein: 'rgba(110,70,0,0.3)', edge: 'rgba(90,60,0,0.55)', farEdge: 'rgba(60,40,0,0.5)' },
    streak: { name: 'Streak', near: ['#e9dcff', '#9945ff', '#4b16a8'], far: ['#6a2fd0', '#2c0a70'], hi: 'rgba(255,255,255,0.4)', vein: 'rgba(20,241,149,0.45)', edge: 'rgba(20,241,149,0.85)', farEdge: 'rgba(20,241,149,0.4)', glow: '20,241,149' }
  };
  // The flame: a base palette (on fire, 3-4 in a row) and a hotter "nova" palette (5+), edge to white-hot core.
  // Solana's colours: it burns purple, then green at full heat.
  const FLAMES = {
    sol: { name: 'Solana', base: { outer: [88, 24, 196], mid: [153, 69, 255], inner: [206, 164, 255], core: [248, 242, 255] },
      nova: { outer: [0, 150, 98], mid: [20, 241, 149], inner: [160, 255, 214], core: [240, 255, 249] } }
  };
  // Trails follow the ball when it isn't burning. Classic is the soft streak in the flame's colour.
  const TRAILS = {
    classic: { name: 'Classic' },
    none: { name: 'Off' },
    comet: { name: 'Comet' },
    sparkle: { name: 'Sparkle' },
    bubbles: { name: 'Bubbles' },
    pixel: { name: 'Pixel' },
    rainbow: { name: 'Rainbow' },
    aurora: { name: 'Aurora' }
  };
  // The rings: Solana purple steel (the checkpoint ring is green and a missed ring grey, see RING_PAL).
  const RIMS = {
    sol: { name: 'Solana', pal: { edge: '#1a0638', body: '#6424c8', mid: '#9945ff', hi: '#d2adff', spec: '250,244,255', back: '#45188e', bounce: '20,241,149' } }
  };
  // The court: the backdrop and floor, the same on every level (see COURT_ART for how it's painted).
  const COURTS = { arena: { name: 'Arena' } };
  const hex3 = (c) => '#' + c.map((v) => v.toString(16).padStart(2, '0')).join('');
  const mix3 = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  for (const F of Object.values(FLAMES)) {
    F.trail = F.base.mid.join(',');
    F.hex = F.hex || [F.base.core, F.base.inner, F.base.mid, F.base.outer].map(hex3);
    F.novaHex = F.novaHex || [F.nova.inner, F.nova.mid, F.nova.outer, F.nova.core].map(hex3);
  }
  const COS = { ball: BALLS, wing: WINGS, trail: TRAILS };
  const CATS = ['ball', 'wing', 'trail'];
  const TNAME = { ball: 'Ball', wing: 'Wings', trail: 'Trail' };
  const DEF_EQ = { ball: 'classic', wing: 'angel', trail: 'classic' };
  // How each item unlocks: a player level (lvl), an achievement (ach) or a finished career chapter (ch, 0-based).
  // r: rarity, 0 common, 1 rare, 2 epic, 3 legendary. Order is the locker order.
  const UNLOCKS = [
    { t: 'ball', id: 'classic', lvl: 1, r: 0 }, { t: 'ball', id: 'retro', lvl: 2, r: 0 }, { t: 'ball', id: 'street', lvl: 3, r: 0 },
    { t: 'ball', id: 'neon', lvl: 4, r: 1 }, { t: 'ball', id: 'tiger', lvl: 5, r: 1 }, { t: 'ball', id: 'frost', lvl: 6, r: 1 },
    { t: 'ball', id: 'candy', lvl: 7, r: 1 }, { t: 'ball', id: 'lava', lvl: 8, r: 2 }, { t: 'ball', id: 'camo', lvl: 10, r: 1 },
    { t: 'ball', id: 'melon', lvl: 12, r: 1 }, { t: 'ball', id: 'planet', lvl: 14, r: 2 }, { t: 'ball', id: 'moon', lvl: 16, r: 2 },
    { t: 'ball', id: 'eight', lvl: 18, r: 2 }, { t: 'ball', id: 'pixel', lvl: 20, r: 2 }, { t: 'ball', id: 'chrome', ch: 2, r: 2 },
    { t: 'ball', id: 'galaxy', ach: 'nova5', r: 3 }, { t: 'ball', id: 'diamond', ch: 5, r: 3 }, { t: 'ball', id: 'gold', ach: 'champion', r: 3 },
    { t: 'wing', id: 'angel', lvl: 1, r: 0 }, { t: 'wing', id: 'shadow', lvl: 5, r: 1 }, { t: 'wing', id: 'bat', lvl: 7, r: 1 },
    { t: 'wing', id: 'aqua', lvl: 10, r: 1 }, { t: 'wing', id: 'butterfly', lvl: 13, r: 2 }, { t: 'wing', id: 'ember', lvl: 15, r: 1 },
    { t: 'wing', id: 'mech', lvl: 17, r: 2 }, { t: 'wing', id: 'neon', ch: 4, r: 3 }, { t: 'wing', id: 'phoenix', ch: 3, r: 3 },
    { t: 'wing', id: 'gold', ach: 'perfect', r: 3 },
    { t: 'trail', id: 'classic', lvl: 1, r: 0 }, { t: 'trail', id: 'none', lvl: 1, r: 0 }, { t: 'trail', id: 'sparkle', ch: 0, r: 1 },
    { t: 'trail', id: 'comet', ch: 1, r: 1 }, { t: 'trail', id: 'bubbles', lvl: 9, r: 1 }, { t: 'trail', id: 'pixel', lvl: 14, r: 2 },
    { t: 'trail', id: 'rainbow', lvl: 21, r: 2 },
    // Daily Dunk streaks (dd: days in a row, at best)
    { t: 'ball', id: 'streak', dd: 3, r: 1 }, { t: 'wing', id: 'streak', dd: 7, r: 2 }, { t: 'trail', id: 'aurora', dd: 30, r: 3 }
  ];
  const RARITY = ['Common', 'Rare', 'Epic', 'Legendary'];
  const UNLOCK_BY = Object.fromEntries(UNLOCKS.map((u) => [u.t + ':' + u.id, u]));
  // an equipped id the game doesn't have (a hand-edited or damaged save) falls back to the default: the locker reads its name
  for (const [t, d] of [['ball', 'classic'], ['wing', 'angel'], ['trail', 'classic']]) if (!Object.prototype.hasOwnProperty.call(COS[t], profile.eq[t])) profile.eq[t] = d;
  const itemName = (u) => COS[u.t][u.id].name + ' ' + TNAME[u.t].toLowerCase();
  const isOwned = (t, id) => profile.owned.includes(t + ':' + id);
  // what the game draws: the equipped item, or the one being tried on in the locker (nav.try)
  const wear = (t) => (nav.try && nav.try.t === t ? nav.try.id : profile.eq[t]);
  const eqBall = () => BALLS[wear('ball')] || BALLS.classic;
  const eqWing = () => WINGS[wear('wing')] || WINGS.angel;
  const eqFlame = () => FLAMES.sol;
  const eqTrail = () => (TRAILS[wear('trail')] ? wear('trail') : 'classic');
  const eqRim = () => 'sol';
  const eqCourt = () => 'arena';
  const flameHex = (nova) => (nova ? eqFlame().novaHex : eqFlame().hex);
  const heatHex = (nova, k) => hex3((nova ? eqFlame().nova : eqFlame().base)[k || 'mid']);
  const heatRgb = (nova, k) => (nova ? eqFlame().nova : eqFlame().base)[k || 'mid'].join(',');
  const heatText = (nova) => mix3((nova ? eqFlame().nova : eqFlame().base).inner, (nova ? eqFlame().nova : eqFlame().base).core, 0.45).join(',');
  // the multiplier, callouts and streak meter burn in the flame's colours (fixed: Solana purple, then green)
  function applyFlameTheme() {
    const F = eqFlame(), st = document.documentElement.style, j = (a) => a.join(',');
    for (const [k, P] of [['heat', F.base], ['nova', F.nova]]) {
      st.setProperty('--' + k, j(P.mid)); st.setProperty('--' + k + '-hi', j(P.inner));
      st.setProperty('--' + k + '-edge', j(P.outer)); st.setProperty('--' + k + '-text', j(mix3(P.inner, P.core, 0.45)));
    }
  }

  // r = what happened in the run (see runFacts)
  // Trophies: the goals, their XP and their SOL live in src/trophies.cjs, shared with the server. r: a run's facts.
  const ACH = TR.LIST.map((t) => ({ id: t.id, name: t.name, desc: t.desc, xp: t.xp, sol: TR.reward(t),
    test: (r) => t.test(Object.assign({}, r, { hard: r.di === NT - 1, totalSwish: profile.tot.swish, nl: NL })) }));
  const ACH_BY = Object.fromEntries(ACH.map((a) => [a.id, a]));
  const STREAK_TRO = { 3: 'fire3', 5: 'nova5', 10: 'streak10' }; // a streak's trophy, earned on the swish that reaches it
  const unlockReq = (u) => (u.lvl ? 'Level ' + u.lvl : u.dd ? u.dd + '-day Daily Dunk streak' : u.ach ? ACH_BY[u.ach].name : 'Chapter ' + (u.ch + 1));
  const unlockHow = (u) => (u.lvl ? 'Reach level ' + u.lvl : u.dd ? 'Fly the Daily Dunk ' + u.dd + ' days in a row' : u.ach ? ACH_BY[u.ach].desc : 'Finish career chapter ' + (u.ch + 1) + ', ' + CAREER[u.ch].name);

  // Daily missions: three a UTC day (easy, medium, hard), the same for everyone; weekly ones run from Monday 00:00
  // UTC. Their targets, XP and SOL rewards are in src/missions.cjs, shared with the server, which judges them from the
  // runs it verifies. Where they stand (progress, done, paid, SOL played) comes from the bank: the demo keeps it in the
  // profile, the server keeps the real one.
  const DTEXT = {
    swish: (n) => `Swish ${n} rings`, points: (n) => `Score ${n} points`, clears: (n) => `Clear ${n} levels`,
    best: (n) => `Swish ${n} in a row`, score: (n) => `Score ${n} in one run`, level: (n) => `Reach level ${n}`,
    mov: (n) => `Swish ${n} moving rings`, perfect: (n) => (n === 1 ? 'Swish every ring in a level' : `Swish every ring in ${n} levels`),
    greens: (n) => (n === 1 ? 'Swish a green ring' : `Swish ${n} green rings`), fires: (n) => (n === 1 ? 'Catch fire' : `Catch fire ${n} times`),
    runs: (n) => `Play ${n} runs`
  };
  // Missions come in rounds of three: finishing all three opens the next round (five a day, five a week), each paying
  // more SOL once more has been bet in the window.
  const mview = () => bank.missions.view(); // MS.view: { daily, weekly (the open round), round, need, played, paid, waiting, due, next, all, .. }
  const tview = () => bank.trophies.view(); // trophy SOL: { rate, played, claimed, open, list: [{ id, reward, earned, claimed, can, more }] }
  const dailySet = () => mview().daily;
  const dailyText = (c) => DTEXT[c.k](c.n);
  function leftOf(ms) {
    const mins = Math.max(1, Math.round(ms / 60000)), d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60);
    return d > 0 ? d + 'd ' + h + 'h' : h > 0 ? h + 'h ' + (mins % 60) + 'm' : mins + 'm';
  }
  const untilMidnight = () => leftOf(mview().dayEnds - Date.now());
  // ---------------------------------------------------------------- missions
  // Three kinds, all about how you play, whatever you bet:
  //   daily   3 a UTC day (easy, medium, hard), the same for everyone; XP, and SOL once the day's play reaches its need.
  //   weekly  3 a week with bigger totals, from Monday 00:00 UTC; XP, and SOL once the week's play reaches its need.
  //   career  6 chapters of 4 missions at your own pace. Each chapter ends in an item you can't get any other way.
  // "sum" missions add up across runs; the others have to happen within one run. Keys are run facts (runFacts).
  const MTEXT = {
    swish: (n) => (n === 1 ? 'Swish a ring' : `Swish ${n} rings`),
    points: (n) => `Score ${n} points`,
    clears: (n) => (n === 1 ? 'Clear a level' : `Clear ${n} levels`),
    best: (n) => `Swish ${n} in a row`,
    score: (n) => `Score ${n} in one run`,
    level: (n) => `Reach level ${n}`,
    mov: (n) => (n === 1 ? 'Swish a moving ring' : `Swish ${n} moving rings`),
    perfect: (n, sum) => (sum ? (n === 1 ? 'Get a perfect level' : `Get ${n} perfect levels`) : `Get ${n} perfect levels in one run`),
    fires: (n) => (n === 1 ? 'Catch fire' : `Catch fire ${n} times`),
    novas: (n) => (n === 1 ? 'Swish 5 in a row' : `Swish 5 in a row ${n} times`),
    greens: (n) => (n === 1 ? 'Swish a green ring' : `Swish ${n} green rings`),
    runs: (n) => `Play ${n} runs`
  };
  const weeklySet = () => mview().weekly;
  const weeklyText = (c) => MTEXT[c.k](c.n, true);
  const untilMonday = () => leftOf(mview().weekEnds - Date.now());
  // [key, target, XP, sum]
  const CAREER = [
    { name: 'First bounce', reward: 'trail:sparkle', m: [['swish', 10, 30, 1], ['clears', 2, 30, 1], ['score', 15, 30, 0], ['mov', 1, 30, 1]] },
    { name: 'Heating up', reward: 'trail:comet', m: [['fires', 3, 40, 1], ['best', 4, 40, 0], ['swish', 40, 40, 1], ['points', 120, 40, 1]] },
    { name: 'Swish city', reward: 'ball:chrome', m: [['perfect', 1, 60, 1], ['mov', 10, 50, 1], ['clears', 8, 50, 1], ['score', 30, 50, 0]] },
    { name: 'Supernova', reward: 'wing:phoenix', m: [['novas', 2, 70, 1], ['swish', 100, 60, 1], ['level', 3, 60, 0], ['points', 400, 60, 1]] },
    { name: 'Clutch', reward: 'wing:neon', m: [['perfect', 3, 80, 1], ['best', 7, 80, 0], ['clears', 20, 70, 1], ['mov', 30, 70, 1]] },
    { name: 'Hall of fame', reward: 'ball:diamond', title: 'hof', m: [['best', 10, 100, 0], ['perfect', 2, 100, 0], ['swish', 250, 90, 1], ['score', 50, 90, 0]] }
  ];
  const careerText = (m) => MTEXT[m[0]](m[1], !!m[3]);
  function careerState() {
    const c = profile.career;
    if (!c || typeof c.ch !== 'number' || !Array.isArray(c.p) || !Array.isArray(c.done)) profile.career = { ch: 0, p: [0, 0, 0, 0], done: [false, false, false, false] };
    return profile.career;
  }
  const careerDone = () => careerState().ch >= CAREER.length;
  // what a mission would stand at if the run ended now (r = runFacts)
  const sumNow = (p, n, v, sum) => Math.min(n, sum ? p + v : Math.max(p, v));

  // ---------------------------------------------------------------- player card: emblem, colour, name and title
  const EMBLEMS = {
    ball: '<circle cx="12" cy="12" r="8.6" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M3.6 12h16.8M12 3.4v17.2M6.1 5.9c2.4 1.6 3.4 3.8 3.4 6.1s-1 4.5-3.4 6.1M17.9 5.9c-2.4 1.6-3.4 3.8-3.4 6.1s1 4.5 3.4 6.1" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
    flame: '<path fill="currentColor" d="M12 22.5c-4.1 0-7.4-2.9-7.4-7 0-3.1 1.9-5.2 3.4-6.9.6-.6 1.5-.2 1.5.6 0 1.3.8 2.4 1.9 2.4 1 0 1.7-.8 1.7-1.9 0-2.1-1.1-3.9-1.1-6.1 0-.8.9-1.4 1.6-.9 3.4 2.3 6.2 6.5 6.2 12.2 0 4.7-3.4 7.6-7.8 7.6Z"/>',
    star: '<path fill="currentColor" d="M12 2.8l2.75 5.8 6.25.75-4.65 4.35 1.25 6.25L12 16.8l-5.6 3.15 1.25-6.25L3 9.35l6.25-.75z"/>',
    bolt: '<path fill="currentColor" d="M13.4 2.4 4.9 13.3h5.9l-1.6 8.3 8.9-11.4h-6z"/>',
    crown: '<path fill="currentColor" d="M3.2 8.2l4.6 3.6L12 5l4.2 6.8 4.6-3.6-1.7 10.3H4.9zM5 20h14v1.8H5z"/>',
    wing: '<path fill="currentColor" d="M20.5 5.2c-5.9-.4-11 1.6-14.1 5.6-1.3 1.7-2.1 3.6-2.6 5.8l1.9.6c.3-1 .8-2 1.4-2.9 1.1.5 2.5.6 3.8.2-1 .9-2.2 1.6-3.6 1.9 1.6 1 3.6 1.2 5.6.4C17.7 15.6 20 11.2 20.5 5.2Z"/>',
    diamond: '<path fill="currentColor" d="M7 3.5h10l4.3 5.4L12 20.8 2.7 8.9zm.8 1.8L5.5 8.2h3.6zm8.4 0-1.3 2.9h3.6zM10.9 5.3 9.6 8.2h4.8l-1.3-2.9zM5.6 10l5.1 6.6-2.3-6.6zm4.8 0L12 15.6l1.6-5.6zm5.2 0-2.3 6.6 5.1-6.6z"/>',
    rocket: '<path fill="currentColor" d="M14.6 3.1c2.9-.9 5.4-.6 6.3-.4.2.9.5 3.4-.4 6.3-.8 2.7-2.8 5.2-5.4 7.1l.3 3.5-3.2 2.3-.9-3.4-3.3-3.3-3.4-.9 2.3-3.2 3.5.3c1.9-2.6 4.4-4.6 7.1-5.4Zm1.1 3.6a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8ZM5.2 15.7c1.4 0 2.9 1.5 2.9 2.9 0 1.6-1.7 2.9-4.9 3 .1-3.2 1.4-5.9 2-5.9Z"/>',
    moon: '<path fill="currentColor" d="M14.9 2.6A9.6 9.6 0 1 0 21.4 15 7.8 7.8 0 0 1 14.9 2.6Z"/>',
    heart: '<path fill="currentColor" d="M12 21.2s-8.6-5.1-8.6-11.2A4.9 4.9 0 0 1 12 6.9 4.9 4.9 0 0 1 20.6 10c0 6.1-8.6 11.2-8.6 11.2Z"/>'
  };
  const CARD_COLORS = ['#9945ff']; // one colour theme: every player card's emblem sits on Solana purple
  const TITLES = [
    { id: 'rookie', name: 'Rookie' }, { id: 'hooper', name: 'Hooper', lvl: 5 }, { id: 'fire', name: 'Fire starter', ach: 'fire3' },
    { id: 'perfect', name: 'Perfectionist', ach: 'perfect' }, { id: 'nova', name: 'Supernova', ach: 'nova5' }, { id: 'collector', name: 'Swish collector', ach: 'swish100' },
    { id: 'diver', name: 'Deep diver', ach: 'deep6' }, { id: 'unstoppable', name: 'Unstoppable', ach: 'streak10' }, { id: 'veteran', name: 'Veteran', lvl: 20 },
    { id: 'champion', name: 'Champion', ach: 'champion' }, { id: 'hof', name: 'Hall of famer', ch: 5 }
  ];
  const TITLE_BY = Object.fromEntries(TITLES.map((t) => [t.id, t]));
  const titleOpen = (t) => (t.lvl ? lvlOf(profile.xp).l >= t.lvl : t.ach ? !!profile.ach[t.ach] : t.ch != null ? careerState().ch > t.ch : true);
  const titleReq = (t) => (t.lvl ? 'Reach level ' + t.lvl : t.ach ? ACH_BY[t.ach].desc : t.ch != null ? 'Finish career chapter ' + (t.ch + 1) : '');
  const emblemSvg = (id) => `<svg viewBox="0 0 24 24" aria-hidden="true">${EMBLEMS[id] || EMBLEMS.ball}</svg>`;
  const cardColor = () => CARD_COLORS[0];

  function grantUnlocks() {
    const L = lvlOf(profile.xp).l, got = [];
    for (const u of UNLOCKS) {
      const key = u.t + ':' + u.id;
      if (profile.owned.includes(key)) continue;
      if ((u.lvl && L >= u.lvl) || (u.ach && profile.ach[u.ach]) || (u.ch != null && careerState().ch > u.ch) || (u.dd && (dunk.top || 0) >= u.dd)) { profile.owned.push(key); profile.fresh.push(key); got.push(u); }
    }
    return got;
  }

  // ---------------------------------------------------------------- audio (synthesized, no assets)
  const Sound = (() => {
    let ac = null, master = null, noise = null;
    function ctx() {
      if (ac) return ac;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ac = new AC();
        master = ac.createGain(); master.gain.value = 0.55; master.connect(ac.destination);
        noise = ac.createBuffer(1, ac.sampleRate, ac.sampleRate);
        const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      } catch (e) { ac = null; }
      return ac;
    }
    // a running context keeps the phone's audio hardware awake even in silence, so it naps after
    // 30 s with no sound outside a run (and at once when the tab is hidden) and wakes on the next sound
    let napped = false, napTimer = 0;
    const NAP_OK = { lobby: 1, over: 1, paused: 1, checkpoint: 1 };
    function nap(now) {
      clearTimeout(napTimer);
      if (!ac || ac.state !== 'running') return;
      if (now || NAP_OK[phase]) { napped = true; ac.suspend().catch(() => {}); } else napTimer = setTimeout(nap, 30000);
    }
    function awake() { napped = false; clearTimeout(napTimer); napTimer = setTimeout(nap, 30000); }
    // a phone call, Siri or another app's audio stops the context from outside: Safari marks it 'interrupted' (or
    // 'suspended' with no nap of ours) and often doesn't start it again, so the sound stayed off until the next run,
    // or for good. A tap brings it back (Safari resumes a context inside a tap), without waking one of our naps.
    const stopped = () => ac && (ac.state === 'interrupted' || (ac.state === 'suspended' && !napped));
    function unlock() { const c = ctx(); if (c && (c.state === 'suspended' || c.state === 'interrupted')) c.resume().catch(() => {}); if (c) awake(); }
    const revive = () => { if (settings.sound && stopped()) ac.resume().catch(() => {}); };
    window.addEventListener('pointerdown', revive, { capture: true, passive: true }); window.addEventListener('keydown', revive, true);
    let rendering = false;
    function on() {
      if (rendering) return true;
      if (!settings.sound || !ctx()) return false;
      if (ac.state === 'running') { awake(); return true; }
      if (napped && ac.state === 'suspended') { ac.resume().catch(() => {}); awake(); return true; } // plays as it wakes
      return false;
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) nap(true); });
    // tests: play one sound into an offline context and resolve to its samples (mono, 44.1 kHz)
    function render(name, args, secs) {
      const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext, keep = [ac, master, noise];
      const off = new OAC(1, Math.ceil(44100 * (secs || 1)), 44100);
      ac = off; master = off.createGain(); master.gain.value = 0.55; master.connect(off.destination);
      noise = off.createBuffer(1, 44100, 44100);
      const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
      rendering = true;
      try { api[name].apply(null, args || []); } finally { rendering = false; [ac, master, noise] = keep; }
      return off.startRendering().then((b) => Array.from(b.getChannelData(0)));
    }
    function env(g, t, a, d, peak) {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(peak, t + a);
      g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    }
    function tone(freq, t, dur, type, peak, to) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = type || 'sine'; o.frequency.setValueAtTime(freq, t);
      if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
      env(g, t, 0.005, dur, peak); o.connect(g); g.connect(master); o.start(t); o.stop(t + dur + 0.05);
    }
    function hiss(t, dur, f0, f1, q, peak, type) {
      const s = ac.createBufferSource(); s.buffer = noise;
      const f = ac.createBiquadFilter(); f.type = type || 'bandpass'; f.Q.value = q || 1;
      f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + dur);
      const g = ac.createGain(); env(g, t, 0.01, dur, peak);
      s.connect(f); f.connect(g); g.connect(master); s.start(t, Math.random() * 0.5); s.stop(t + dur + 0.05);
    }
    const SCALE = [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.5, 1568, 1760];
    // The streak groove: a soft beat under play while a swish streak burns. 1 (3+ swishes): a kick and a bass line;
    // 2 (5+): offbeat hats join. Scheduled a little ahead of the clock; it stops at the end of the bar it's in.
    const GROOVE_BPM = 112, BASS = [110, 110, 130.81, 98];
    const gv = { want: 0, lvl: 0, next: 0, beat: 0, timer: 0, kicks: [] }; // kicks: when each kick sounds, for the board's pulse
    function grooveTick() {
      if (!ac || !on()) { gv.lvl = 0; return; }
      const spb = 60 / GROOVE_BPM;
      if (gv.lvl === 0) { if (!gv.want) return; gv.lvl = gv.want; gv.next = ac.currentTime + 0.05; gv.beat = 0; }
      while (gv.next < ac.currentTime + 0.12) {
        if (gv.beat % 4 === 0) { if (!gv.want) { gv.lvl = 0; return; } gv.lvl = gv.want; } // changes land on the bar
        const t = gv.next, b = gv.beat % 4, k = gv.lvl === 2 ? 1 : 0.8;
        tone(120, t, 0.16, 'sine', 0.085 * k, 44); gv.kicks.push(t, k); if (gv.kicks.length > 8) gv.kicks.splice(0, 2);
        if (b === 0 || b === 2) tone(BASS[(gv.beat >> 2) % 4], t, spb * 1.6, 'triangle', 0.03 * k);
        if (gv.lvl === 2) hiss(t + spb / 2, 0.05, 7000, 5200, 0.9, 0.028, 'bandpass');
        gv.next += spb; gv.beat++;
      }
    }
    const api = {
      unlock, render,
      // how hard the groove's last kick is still ringing, 0 to 1, as it's heard (after the output's latency)
      kick() {
        if (!ac || !gv.kicks.length) return 0;
        const now = ac.currentTime - (ac.outputLatency || ac.baseLatency || 0); let p = 0;
        for (let i = 0; i < gv.kicks.length; i += 2) if (gv.kicks[i] <= now) p = Math.max(p, gv.kicks[i + 1] * Math.exp(-(now - gv.kicks[i]) * 7));
        if (p < 0.01 && gv.kicks[gv.kicks.length - 2] < now) gv.kicks.length = 0;
        return p;
      },
      groove(lvl) {
        gv.want = lvl | 0;
        if (gv.want && !gv.timer) gv.timer = setInterval(grooveTick, 30);
        if (!gv.want && !gv.lvl && gv.timer) { clearInterval(gv.timer); gv.timer = 0; }
      },
      flap(fire) {
        // a soft wing beat: a breath of air that falls in pitch, never quite the same twice, and no tone
        if (!on()) return; const t = ac.currentTime, v = rnd(0.85, 1.05), k = rnd(0.88, 1.12);
        hiss(t, 0.11, 1500 * k, 520 * k, 0.5, 0.06 * v, 'lowpass');
        hiss(t, 0.06, 380 * k, 200, 0.7, 0.035 * v, 'lowpass');
        if (fire > 0.2) hiss(t + 0.01, 0.22, 700, 260, 0.7, 0.04 * fire, 'lowpass'); // the flame breathes with it
      },
      swish(streak) {
        if (!on()) return; const t = ac.currentTime;
        hiss(t, 0.26, 5200, 1800, 0.8, 0.2, 'bandpass');
        const n = SCALE[Math.min(SCALE.length - 1, Math.max(0, streak - 1))];
        tone(n, t + 0.02, 0.34, 'sine', 0.13); tone(n * 2, t + 0.02, 0.2, 'sine', 0.035);
      },
      rim(power) {
        if (!on()) return; const t = ac.currentTime, p = clamp(power / 500, 0.15, 1);
        [430, 1130, 1720].forEach((f, i) => tone(f * rnd(0.98, 1.02), t, 0.22 - i * 0.05, 'sine', 0.1 * p / (i + 1)));
      },
      score() { if (!on()) return; const t = ac.currentTime; tone(659.25, t, 0.16, 'sine', 0.09); tone(987.77, t + 0.05, 0.2, 'sine', 0.06); },
      fire() { if (!on()) return; const t = ac.currentTime; hiss(t, 0.5, 300, 2400, 0.7, 0.18, 'lowpass'); },
      douse() { if (!on()) return; const t = ac.currentTime; hiss(t, 0.4, 3000, 600, 0.6, 0.1, 'bandpass'); },
      checkpoint() { if (!on()) return; const t = ac.currentTime; [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, t + i * 0.085, 0.32, 'sine', 0.1)); },
      cash() { if (!on()) return; const t = ac.currentTime; for (let i = 0; i < 9; i++) tone(rnd(1700, 2600), t + i * 0.045, 0.09, 'sine', 0.05); tone(1046.5, t, 0.45, 'sine', 0.07); },
      bust() { if (!on()) return; const t = ac.currentTime; tone(300, t, 0.45, 'triangle', 0.09, 90); tone(110, t + 0.02, 0.25, 'sine', 0.12, 45); },
      click() { if (!on()) return; tone(1400, ac.currentTime, 0.025, 'sine', 0.035); },
      streakBreak() { if (!on()) return; const t = ac.currentTime; tone(392, t, 0.24, 'triangle', 0.05, 185); hiss(t, 0.2, 1400, 380, 0.7, 0.05, 'lowpass'); },
      // a swish straight through the middle of the ring: one clean, high ting over the swish
      center() { if (!on()) return; const t = ac.currentTime + 0.05; tone(2093, t, 0.55, 'sine', 0.05); tone(3135.96, t + 0.02, 0.4, 'sine', 0.02); },
      // a swish that only just missed the rim: a quick air rush past the ear
      shave() { if (!on()) return; const t = ac.currentTime + 0.03; hiss(t, 0.28, 2400, 900, 1.4, 0.07, 'bandpass'); tone(1318.5, t + 0.05, 0.22, 'triangle', 0.025); },
      best() { if (!on()) return; const t = ac.currentTime; [783.99, 1046.5, 1567.98].forEach((f, i) => { tone(f, t + i * 0.07, 0.36, 'sine', 0.08); tone(f * 2, t + i * 0.07, 0.2, 'sine', 0.02); }); },
      perfect() {
        if (!on()) return; const t = ac.currentTime;
        hiss(t, 1.1, 420, 1700, 0.45, 0.1, 'bandpass'); hiss(t + 0.05, 0.9, 900, 2600, 0.6, 0.05, 'bandpass'); // crowd swell
        [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, t + 0.04 + i * 0.03, 0.7, 'triangle', 0.045));
      },
      levelUp() { if (!on()) return; const t = ac.currentTime; [523.25, 659.25, 783.99, 1046.5, 1318.5].forEach((f, i) => { tone(f, t + i * 0.075, 0.32, 'triangle', 0.06); tone(f * 2, t + i * 0.075, 0.18, 'sine', 0.02); }); },
      unlockItem() { if (!on()) return; const t = ac.currentTime; tone(1318.5, t, 0.55, 'sine', 0.07); tone(1975.5, t + 0.09, 0.7, 'sine', 0.05); tone(2637, t + 0.18, 0.5, 'sine', 0.025); },
      // the level's last ring coming into view: a soft rising fifth
      lastRing() { if (!on()) return; const t = ac.currentTime; tone(783.99, t, 0.2, 'triangle', 0.035); tone(1174.66, t + 0.1, 0.34, 'sine', 0.045); },
      goal() { if (!on()) return; const t = ac.currentTime; tone(1567.98, t, 0.2, 'sine', 0.045); tone(2093, t + 0.09, 0.34, 'sine', 0.04); },
      // claiming SOL: a bright run up with a shimmer on top; then each coin that lands in the balance pings a step higher
      claim() {
        if (!on()) return; const t = ac.currentTime;
        [1046.5, 1318.5, 1568, 2093].forEach((f, i) => { tone(f, t + i * 0.055, 0.34, 'sine', 0.06); tone(f * 2, t + i * 0.055, 0.14, 'sine', 0.014); });
        hiss(t + 0.04, 0.4, 5200, 9500, 0.7, 0.025, 'highpass');
      },
      coin(k) { if (!on()) return; const t = ac.currentTime, f = 1975.5 * Math.pow(2, Math.min(12, k * 2) / 12); tone(f, t, 0.13, 'sine', 0.045); tone(f * 1.5, t + 0.014, 0.1, 'sine', 0.016); },
      // the arena: k from 0 (a murmur) to 1 (a roar)
      cheer(k) {
        if (!on()) return; const t = ac.currentTime, d = 0.6 + 0.8 * k;
        hiss(t, d, 650, 1400, 0.55, 0.035 + 0.06 * k, 'bandpass');
        hiss(t + 0.03, d * 0.85, 1500, 2700, 0.9, 0.018 + 0.035 * k, 'bandpass');
        hiss(t + 0.02, d * 0.8, 280, 520, 0.8, 0.025 + 0.035 * k, 'bandpass');
      },
      // the crowd draws its breath as the ball nears the green ring: a murmur that rises for most of a second, then lets go
      swell(k) {
        if (!on()) return; const t = ac.currentTime;
        const g = (f0, f1, q, peak, d) => {
          const s = ac.createBufferSource(); s.buffer = noise;
          const f = ac.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = q;
          f.frequency.setValueAtTime(f0, t); f.frequency.exponentialRampToValueAtTime(f1, t + d);
          const v = ac.createGain(); v.gain.setValueAtTime(0.0001, t);
          v.gain.exponentialRampToValueAtTime(peak, t + d * 0.8); v.gain.exponentialRampToValueAtTime(0.0001, t + d * 1.25);
          s.connect(f); f.connect(v); v.connect(master); s.start(t, Math.random() * 0.5); s.stop(t + d * 1.25 + 0.05);
        };
        g(420, 900, 0.6, 0.02 + 0.035 * k, 0.95); g(1100, 2100, 0.9, 0.01 + 0.02 * k, 0.9);
      },
      applause(k) {
        if (!on()) return; const t = ac.currentTime, n = Math.round(24 + 44 * k), span = 0.8 + 0.9 * k;
        for (let i = 0; i < n; i++) {
          const u = Math.random(), at = t + 0.05 + u * span, a = (0.016 + 0.026 * k) * (1 - 0.75 * u);
          hiss(at, 0.03 + Math.random() * 0.02, rnd(1000, 2600), rnd(650, 1300), 1.5, a, 'bandpass');
        }
      }
    };
    return api;
  })();
  function buzz(ms) { if (settings.haptics && navigator.vibrate) { try { navigator.vibrate(ms); } catch (e) { /* ignore */ } } }

  // ---------------------------------------------------------------- daily pot, demo (rules in src/pots.cjs)
  // The demo runs the same pot game on demo SOL: one course a day, attempts into the pot, the best three split it.
  // There are no other players in the demo, so the field is simulated, and labelled so: a few dozen of the game's own
  // autopilots, from novices to pros, each flying the day's course a few times at moments spread over the day (their
  // attempts come in as the day goes on). The real pot (ServerBank) has only real players.
  const DemoPot = {
    s: null, last: null, fee: POTS.ENTRY, cur: null, fld: null, busy: null,
    load() {
      if (this.s) return this.s;
      let s = store.get('pot', null);
      this.last = store.get('potLast', null);
      if (s && !s.seed) { // a challenge pot from before the pot was its own game: an entry in it comes back
        if (s.me) wallet.balance = round9(wallet.balance + this.fee);
        s = null; this.last = null;
      }
      const day = POTS.dayKey(Date.now());
      this.s = s && s.open != null ? this.fix(s, day) : this.fresh(day, POTS.dayStart(day), 0);
      this.save();
      return this.s;
    },
    // a pot read back from the device's save: a day key and seed it can fly, a known theme, real amounts and a best
    // with its taps, or the part that can't be read is put right (a pot whose day or course is unreadable starts fresh)
    fix(s, day) {
      const fin = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
      const carry = fin(s.carryIn) ? s.carryIn : 0;
      if (typeof s.key !== 'string' || !/^\d{4}-\d{2}-\d{2}(#\d+)?$/.test(s.key) || !Number.isFinite(POTS.dayStart(s.key)) || typeof s.seed !== 'string' || !/^[0-9a-f]{8,}$/.test(s.seed)) return this.fresh(day, POTS.dayStart(day), carry);
      if (!fin(s.open)) s.open = POTS.dayStart(s.key);
      if (typeof s.theme !== 'string' || !Object.prototype.hasOwnProperty.call(POTS.THEME_BY, s.theme)) s.theme = POTS.themeFor(s.key).id;
      s.carryIn = carry;
      const me = s.me && typeof s.me === 'object' && !Array.isArray(s.me) ? s.me : {};
      const b = me.best && typeof me.best === 'object' ? me.best : null;
      s.me = Object.assign({}, me, { attempts: fin(me.attempts) ? Math.floor(me.attempts) : 0,
        best: b && fin(b.rings) && fin(b.score) && Array.isArray(b.taps) && b.taps.every((x) => typeof x === 'number' && Number.isFinite(x)) ? b : null });
      return s;
    },
    fresh(key, open, carryIn) { return { key, open, seed: randomHex(16), theme: POTS.themeFor(key).id, carryIn, me: { attempts: 0, best: null } }; },
    save() { store.set('pot', this.s); store.set('potLast', this.last); },
    // the simulated field: each entrant's attempts and when they come in, flown once a pot (a few frames' work)
    async field() {
      const s = this.load();
      if (this.fld && this.fld.key === s.key) return this.fld.list;
      if (this.busy && this.busy.key === s.key) return this.busy.p;
      const key = s.key, p = (async () => {
        const r = POTS.rng('potfield|' + key + '|' + s.seed), close = POTS.closesAt(key), def = POTS.course(s.seed, s.theme), list = [];
        const n = 16 + Math.floor(r() * 26), SK = ['novice', 'casual', 'average', 'good', 'pro'], WT = [0.2, 0.3, 0.3, 0.15, 0.05];
        for (let i = 0; i < n; i++) {
          let u = r(), k = 0;
          while (k < 4 && u > WT[k]) { u -= WT[k]; k++; }
          const who = Array.from({ length: 8 }, () => B58[Math.floor(r() * 58)]).join(''), tries = 1 + Math.floor(r() * r() * 5), at = [];
          for (let j = 0; j < tries; j++) {
            const t = s.open + r() * (close - s.open) * 0.95, st = E.createState(def), bot = BOT.createBot(SK[k], E.makeRng('potbot|' + key + '|' + i + '|' + j)), taps = [];
            let tap = true;
            while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); }
            at.push({ t, rings: st.outcomes.length, score: DU.score(st.outcomes), taps });
          }
          list.push({ id: 'f' + i, who: who.slice(0, 4) + '…' + who.slice(4), at });
          if (i % 4 === 3) await new Promise((res) => setTimeout(res, 0));
        }
        this.fld = { key, list }; this.busy = null;
        return list;
      })();
      this.busy = { key, p };
      return p;
    },
    // everyone's best as it stands at `now` (the field's attempts come in through the day), and the player's
    entries(list, now) {
      const out = [];
      let n = 0;
      for (const f of list) {
        let best = null;
        for (const a of f.at) if (a.t <= now) { n++; if (POTS.better(a, best)) best = a; }
        if (best) out.push({ id: f.id, who: f.who, rings: best.rings, score: best.score, taps: best.taps });
      }
      const me = this.s.me;
      if (me.best) out.push({ id: 'me', who: 'You', rings: me.best.rings, score: me.best.score, taps: me.best.taps });
      return { list: POTS.standings(out), attempts: n + me.attempts };
    },
    async view() {
      await this.roll();
      const s = this.load(), list0 = await this.field(), { list, attempts } = this.entries(list0, Date.now()), T = POTS.THEME_BY[s.theme];
      const mine = list.find((e) => e.id === 'me'), top = list[0];
      return {
        key: s.key, seed: s.seed, theme: { id: T.id, name: T.name, blurb: T.blurb }, rings: POTS.RINGS, legacy: false,
        fee: this.fee, rake: POTS.RAKE, places: POTS.PLACES, pool: round9(POTS.poolOf(attempts * this.fee, s.carryIn)), carryIn: s.carryIn,
        entrants: list.length, attempts, closesAt: POTS.closesAt(s.key), cutoffMs: POTS.CUTOFF_MS, simulated: true,
        board: list.slice(0, 10).map((e) => ({ who: e.who, rings: e.rings, score: e.score, place: e.place, me: e.id === 'me' })),
        marks: list.map((e) => [e.rings, e.score]),
        leader: top ? { rings: top.rings, score: top.score, taps: top.taps, me: top.id === 'me' } : null,
        me: { attempts: s.me.attempts, best: s.me.best ? { rings: s.me.best.rings, score: s.me.best.score, taps: s.me.best.taps } : null, place: mine ? mine.place : null, blocked: false },
        last: this.last
      }; // the board is open all day, as on the server
    },
    async start() {
      const v = await this.view(), s = this.s;
      if (v.closesAt - Date.now() < POTS.CUTOFF_MS) throw new Error('This pot is about to close. The next one opens at midnight UTC.');
      if (wallet.balance + 1e-12 < this.fee) throw new Error('Not enough demo SOL for the entry.');
      wallet.balance = round9(wallet.balance - this.fee);
      DemoRake.add('pot', this.fee);
      const ready = DemoMissions.play(this.fee);
      s.me.attempts++;
      this.cur = { key: s.key, seed: s.seed, theme: s.theme };
      store.set('live', { kind: 'pot', cur: this.cur });
      this.save(); saveAll();
      const L = v.leader, ghost = L && !L.me ? { name: 'Leader', taps: L.taps, rings: L.rings, score: L.score } : v.me.best ? { name: 'Your best', taps: v.me.best.taps, rings: v.me.best.rings, score: v.me.best.score } : null;
      return { seed: s.seed, theme: s.theme, fee: this.fee, ghost, missions: { ready }, pot: await this.view() };
    },
    // an attempt's taps, replayed on the course it was flown on: the player's best if it beats it (and the pot's still open)
    async finish(taps) {
      const c = this.cur;
      if (!c) throw new Error('No attempt in progress');
      this.cur = null; store.set('live', null);
      await this.roll();
      const s = this.load(), f = DU.fly(POTS.course(c.seed, c.theme), taps), late = s.key !== c.key, improved = !late && POTS.better(f, s.me.best);
      if (improved) s.me.best = { rings: f.rings, score: f.score, taps: taps.slice(), at: Date.now() };
      this.save(); saveAll();
      const v = await this.view();
      return { you: { rings: f.rings, score: f.score, cleared: f.cleared }, improved, late, best: s.me.best ? { rings: s.me.best.rings, score: s.me.best.score } : null, place: v.me.place, pot: v, serverSeed: c.seed };
    },
    // close the pot once its day is over (or now, when the demo's "close now" asks, as if the day had ended), pay the
    // best three and open the next
    async roll(force) {
      const s = this.load(), now = Date.now(), close = POTS.closesAt(s.key);
      if (!force && now < close) return false;
      const list0 = await this.field();
      if (this.s !== s) return false; // closed meanwhile
      const { list, attempts } = this.entries(list0, force ? Infinity : close);
      const r = POTS.settle(attempts * this.fee, s.carryIn, list, false), mine = list.find((e) => e.id === 'me'), won = round9(r.pays.me || 0);
      if (won) { wallet.balance = round9(wallet.balance + won); DemoRake.pay('pot', won); }
      this.last = {
        key: s.key, theme: POTS.THEME_BY[s.theme].name, entrants: list.length, refunded: false, rolled: round9(r.carry),
        results: list.slice(0, POTS.PLACES.length).map((e) => ({ who: e.who, rings: e.rings, score: e.score, place: e.place, won: round9(r.pays[e.id] || 0) })),
        me: s.me.attempts ? { place: mine ? mine.place : null, rings: mine ? mine.rings : 0, score: mine ? mine.score : 0, won } : null
      };
      const today = POTS.dayKey(now), sameDay = String(s.key).slice(0, 10) === today;
      const key = force && sameDay ? today + '#' + ((+String(s.key).split('#')[1] || 0) + 1) : today;
      this.s = this.fresh(key, force && sameDay ? now : POTS.dayStart(today), round9(r.carry));
      this.fld = null;
      this.save(); saveAll();
      return true;
    }
  };

  // ---------------------------------------------------------------- missions, demo (rules in src/missions.cjs)
  // The same rules as the server, on demo SOL: progress from the levels the demo bank verifies, SOL released once the
  // window's play reaches its need and paid when it's claimed. The state lives in the profile.
  const DemoMissions = {
    need: MS.NEED,
    view() {
      if (!profile.ms) { // carry over today's and this week's progress from the old local-time missions, as already paid
        const now = Date.now(), old = (o, key) => (o && o[key] && Array.isArray(o.list) && o.list.length === 3 ? o.list.map((c) => ({ p: c.p | 0, done: !!c.done, paid: !!c.done })) : null);
        const ms = MS.roll(null, now), d = profile.daily && profile.daily.day === ms.day && old(profile.daily, 'day'), w = profile.weekly && profile.weekly.wk === ms.week && old(profile.weekly, 'wk');
        if (d) ms.d = d; if (w) ms.w = w;
        profile.ms = ms;
      }
      profile.ms = MS.roll(profile.ms, Date.now()); return MS.view(profile.ms, Date.now(), this.need);
    },
    play(amount) { const r = MS.play(profile.ms, amount, Date.now(), this.need); profile.ms = r.s; profile.ms.ready = round9(profile.ms.ready); return r.ready; },
    run(levels) { const r = MS.run(profile.ms, levels, Date.now(), this.need); profile.ms = r.s; profile.ms.ready = round9(profile.ms.ready); return { done: r.done, opened: r.opened, ready: r.ready }; },
    // claim released SOL: one mission (its window and place in that window's list) or, with no window, all of it
    claim(win, i) {
      this.view();
      const r = MS.claim(profile.ms, win, i);
      if (r.error) throw new Error(r.error === 'claimed' ? 'Already claimed.' : r.error === 'locked' ? 'Finish this mission and bet its round’s need first.' : 'Mission not found.');
      const x = round9(r.amount);
      profile.ms.ready = round9(profile.ms.ready);
      if (x > 0) { wallet.balance = round9(wallet.balance + x); stats.missionSol = round9((stats.missionSol || 0) + x); }
      saveAll();
      return x;
    }
  };
  // ---------------------------------------------------------------- rakeback, demo (rules in src/levels.cjs)
  // Each level up releases 5% of what was lost since the last one, net of wins (less of run losses for the strongest
  // players), plus 0.05% of every bet; the loss part is at most 2% of the level's bets.
  const DemoRake = {
    s() { profile.rb = LV.fix(profile.rb); return profile.rb; },
    view() { const s = this.s(), [rb, rp, gb, gp] = s.w; return { acc: round9(s.acc), ready: s.ready, paid: s.paid, loss: round9(Math.max(0, rb - rp) + Math.max(0, gb - gp)), bet: round9(rb + gb), share: s.k }; },
    add(kind, amount) { LV.add(this.s(), kind, amount); },
    pay(kind, amount) { if (amount > 0) LV.pay(this.s(), kind, amount); },
    // a verified regular level: its rings go into the rating, counted by the run's bet, and the share follows it
    rings(di, L, passes, missed, bet) { const s = LV.rings(this.s(), di, L, passes, missed, bet); LV.rate(s, SP.regular(LV.recOf(s)).m); },
    levelUp() { const s = this.s(), x = round9(LV.release(s, false)); s.ready = round9(s.ready); return x; },
    async claim() {
      const s = this.s(), x = round9(LV.claim(s));
      if (x > 0) { wallet.balance = round9(wallet.balance + x); s.paid = round9(s.paid); stats.rakeback = round9((stats.rakeback || 0) + x); saveAll(); }
      return x;
    }
  };
  // Trophy SOL on demo SOL, by the server's rule (src/trophies.cjs): a trophy earned in a run pays a little SOL, which
  // can be claimed once 0.2% of everything bet covers it. What's been claimed lives in the profile.
  const trBets = () => Math.max(0, stats.wagered - (stats.cp1 || 0)); // checkpoint 1 cash-outs left out, as on the server
  const DemoTrophies = {
    state() { if (!profile.troc || typeof profile.troc !== 'object') profile.troc = {}; return { e: profile.ach, c: profile.troc, sw: profile.tot.swish }; },
    view() { return TR.view(this.state(), trBets(), TR.UNIT); },
    claim(id) {
      const r = TR.claim(this.state(), id, trBets(), TR.UNIT);
      if (r.error) throw new Error(r.error === 'more' ? 'Bet ' + fmtBet(Math.ceil(r.more * 100) / 100) + ' SOL more to claim this.' : r.error === 'claimed' ? 'Already claimed.' : 'Earn this trophy first.');
      wallet.balance = round9(wallet.balance + r.amount); stats.trophySol = round9((stats.trophySol || 0) + r.amount); saveAll();
      return { amount: r.amount, view: this.view() };
    }
  };
  // a level as the banks verify it, for missions and the pot: only the rings that counted (a max win stops at the
  // capped ring, which isn't a clear), and which of them were moving
  function verifiedLevel(def, r, capIndex) {
    const n = capIndex >= 0 ? capIndex + 1 : r.outcomes.length, o = r.outcomes.slice(0, n);
    return { outcomes: o.join(''), clear: r.result === 'clear' && capIndex < 0, mov: o.map((x, k) => (def.hoops[k].amp ? '1' : '0')).join(''), tilt: o.map((x, k) => (def.hoops[k].tilt ? '1' : '0')).join('') };
  }

  // ---------------------------------------------------------------- special levels, demo (rules in src/special.cjs)
  // Three a day, each course set for the player's level in that special (kept in the profile: up after a clear, down
  // after a miss). One attempt at a time: a fresh course from its own seed (HMAC-SHA256(serverSeed, clientSeed:nonce:
  // special)), the entry up front and the prize for clearing every ring, checked by replaying the taps, as the server does.
  const DemoSpecial = {
    cur: null, fee: SP.ENTRY,
    tally() {
      // each count read back as a whole number of 0 or more: an edited save with a missing, word or endless count
      // would otherwise hide today's special levels or show them as cleared without end
      const day = SP.dayKey(Date.now()), t = store.get('special', null), cnt = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; };
      const three = (a) => [0, 1, 2].map((i) => cnt(Array.isArray(a) ? a[i] : 0));
      return t && t.day === day ? { day, tries: three(t.tries), wins: three(t.wins) } : { day, tries: [0, 0, 0], wins: [0, 0, 0] };
    },
    // the stakes on offer (the owner asked to pick how much to play with): each opens at SP.unlockFor of regular runs,
    // and each keeps its own level at each prize
    stakes() { return SP.STAKES.filter((x) => x <= SP.MAX_STAKE + 1e-9); },
    view() {
      const day = SP.dayKey(Date.now()), t = this.tally(), played = stats.runPlayed || 0;
      const unlock = { need: round9(SP.UNLOCK * this.fee), played }, list = this.stakes();
      return {
        day, fee: this.fee, closesAt: SP.closesAt(day), target: SP.TARGET, unlock,
        stakes: list.map((st) => ({ stake: st, need: SP.unlockFor(st), open: played + 1e-9 >= SP.unlockFor(st) })),
        // each prize is on the special after the ones cleared today; all cleared, it's done until tomorrow
        specials: SP.todayFor(profile.skill, day, t.wins, this.fee, list).map((c) => {
          const R = SP.BY[c.recipe], N = c.next && !c.done ? SP.BY[c.next] : null;
          return { slot: c.slot, x: c.x, prize: round9(this.fee * c.x), recipe: { id: R.id, name: R.name, blurb: R.blurb }, at: c.at, of: c.of, done: c.done, next: N ? { id: N.id, name: N.name } : null,
            course: { grade: c.g, rings: c.n, chance: c.chance, capped: c.capped, level: c.level, levelName: c.levelName }, me: { tries: t.tries[c.slot] || 0, wins: t.wins[c.slot] || 0 },
            tiers: c.tiers.map((k) => ({ stake: k.stake, prize: round9(k.stake * c.x), course: { grade: k.g, rings: k.n, chance: k.chance, capped: k.capped, level: k.level, levelName: k.levelName } })) };
        }),
        me: { blocked: false, skill: SP.rating(profile.skill), locked: unlock.played + 1e-9 < unlock.need }
      };
    },
    start(slot, stake) {
      const v = this.view(), sp = v.specials[slot], st = stake == null ? v.fee : stake, k = v.stakes.find((x) => Math.abs(x.stake - st) < 1e-9);
      if (!sp) throw new Error('There’s no such special level today');
      if (v.me.locked) throw new Error('Bet ' + fmtBet(v.unlock.need) + ' SOL in regular runs to unlock the special levels (a cash-out that only gives the bet back doesn’t count).');
      if (!k) throw new Error('Pick one of the stakes on offer.');
      if (!k.open) throw new Error('Bet ' + fmtBet(k.need) + ' SOL in regular runs to stake ' + fmtBet(st) + ' SOL.');
      if (sp.done) throw new Error(`You’ve cleared all ${sp.of} of today’s ${sp.x}× specials. New ones come at midnight UTC.`);
      if (wallet.balance + 1e-12 < st) throw new Error('Not enough demo SOL for that stake.');
      const tier = sp.tiers.find((x) => Math.abs(x.stake - st) < 1e-9);
      wallet.balance = round9(wallet.balance - st);
      DemoRake.add('special', st);
      const ready = DemoMissions.play(st);
      const t = this.tally(); t.tries[slot]++; store.set('special', t);
      const serverSeed = randomHex(32), clientSeed = randomHex(8), nonce = wallet.nonce++;
      const c = this.cur = { serverSeed, clientSeed, nonce, slot, recipe: sp.recipe.id, g: tier.course.grade, n: tier.course.rings, fee: st, prize: tier.prize, day: v.day, seed: deriveLevelSeed(serverSeed, clientSeed, nonce, 'special') };
      store.set('live', { kind: 'special', cur: c }); // a reload mid-flight is finished at boot, as the server does
      saveAll();
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce, seed: c.seed, slot, recipe: c.recipe, grade: c.g, rings: c.n, chance: tier.course.chance, x: sp.x, fee: st, prize: c.prize, missions: { ready }, special: this.view() };
    },
    finish(taps) {
      const c = this.cur;
      if (!c) throw new Error('No special level in progress');
      this.cur = null; store.set('live', null);
      const r = E.replay(SP.generate(c.seed, c.recipe, c.g, c.n), taps), won = r.result === 'clear';
      if (won) {
        wallet.balance = round9(wallet.balance + c.prize);
        DemoRake.pay('special', c.prize);
        const t = this.tally(); if (t.day === c.day) { t.wins[c.slot]++; store.set('special', t); }
      }
      profile.skill = SP.addSpecial(profile.skill, c.slot, won, r.outcomes.length, c.fee); // that special's level at that stake moves
      saveAll();
      return { status: won ? 'won' : 'lost', payout: won ? c.prize : 0, serverSeed: c.serverSeed, outcomes: r.outcomes, special: this.view() };
    }
  };

  // ---------------------------------------------------------------- duels, demo (rules in src/duel.cjs)
  // One course, two flights, further wins; the house keeps DU.RAKE of each entry. The demo has no other players, so
  // the rival is the game's autopilot, set near the player's level: a win raises the next rival a little, a loss
  // lowers it, as matching players by rating would. The flight is checked by replaying the taps, as the server does.
  const DemoDuel = {
    cur: null,
    tally() {
      const day = SP.dayKey(Date.now()), t0 = store.get('duel', null), t = t0 && typeof t0 === 'object' && !Array.isArray(t0) ? t0 : {};
      if (t.day !== day) { t.day = day; t.w = 0; t.l = 0; t.d = 0; }
      for (const k of ['w', 'l', 'd']) { const x = +t[k]; t[k] = Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; } // an edited save's counts
      if (typeof t.lv !== 'number' || !Number.isFinite(t.lv)) t.lv = 1.2;
      if (t.last && !(t.last.you && typeof t.last.you === 'object')) t.last = null; // a damaged last duel: the Duel page reads its rings
      return t;
    },
    view() {
      const t = this.tally(), fee = DU.ENTRY, pz = (x) => DU.pot(Math.round(x * 1e9)) / 1e9;
      return { demo: true, fee, prize: pz(fee), rake: DU.RAKE, rings: DU.RINGS, today: { w: t.w, l: t.l, d: t.d }, last: t.last || null, waiting: [],
        stakes: DU.STAKES.filter((x) => x <= DU.MAX_STAKE + 1e-9).map((st) => ({ stake: st, prize: pz(st), waiting: 0 })) };
    },
    start(stake) {
      const v0 = this.view(), want = stake == null ? v0.fee : stake, tier = v0.stakes.find((x) => Math.abs(x.stake - want) < 1e-9);
      if (!tier) throw new Error('Pick one of the stakes on offer.');
      if (wallet.balance + 1e-12 < want) throw new Error('Not enough demo SOL for that stake.');
      const v = { ...v0, fee: want, prize: tier.prize };
      wallet.balance = round9(wallet.balance - v.fee);
      DemoRake.add('duel', v.fee);
      const ready = DemoMissions.play(v.fee);
      const serverSeed = randomHex(32), clientSeed = randomHex(8), nonce = wallet.nonce++, seed = deriveLevelSeed(serverSeed, clientSeed, nonce, 'duel');
      // the rival's flight: the autopilot on the same course
      const t = this.tally(), rng = E.makeRng('rival|' + seed), k = Math.max(0, Math.min(SP.ANCHORS.length - 1, Math.round(t.lv + rng() - 0.5)));
      const st = E.createState(DU.generate(seed)), bot = BOT.createBot(SP.ANCHORS[k], rng), taps = [];
      let tap = true;
      while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); }
      const f = DU.flight(st);
      this.cur = { serverSeed, clientSeed, nonce, seed, fee: v.fee, rival: { name: 'Rival', taps, rings: f.rings, score: f.score, cleared: f.cleared } };
      store.set('live', { kind: 'duel', cur: this.cur });
      saveAll();
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce, seed, fee: v.fee, prize: v.prize, rival: this.cur.rival, missions: { ready }, duel: this.view() };
    },
    finish(taps, stop) {
      const c = this.cur;
      if (!c) throw new Error('No duel in progress');
      this.cur = null; store.set('live', null);
      const you = DU.fly(DU.generate(c.seed), taps, stop), cmp = DU.compare(you, c.rival);
      const payout = DU.payouts(Math.round(c.fee * 1e9), cmp).a / 1e9;
      wallet.balance = round9(wallet.balance + payout);
      DemoRake.pay('duel', payout);
      const t = this.tally();
      if (cmp > 0) { t.w++; t.lv = Math.min(4, t.lv + 0.3); } else if (cmp < 0) { t.l++; t.lv = Math.max(0, t.lv - 0.3); } else t.d++;
      t.last = { status: cmp > 0 ? 'won' : cmp < 0 ? 'lost' : 'draw', you: { rings: you.rings, score: you.score }, rival: { rings: c.rival.rings, score: c.rival.score }, payout, t: Date.now() };
      store.set('duel', t); saveAll();
      return { status: t.last.status, payout, you: t.last.you, rival: t.last.rival, serverSeed: c.serverSeed, duel: this.view() };
    }
  };

  // ---------------------------------------------------------------- bank: demo (local) and server (real SOL)
  // demo play's top bet on a mode: the build's limit, or lower where the mode has its own (Easy: the same cap the server uses)
  const demoCap = (di) => { const c = (E.DIFFS[di] || {}).betCap; return c >= CFG.minBet ? Math.min(CFG.maxBet, c) : CFG.maxBet; };
  const LocalBank = {
    real: false,
    cur: null,
    balance() { return wallet.balance; },
    async start(di, bet) {
      if (!(bet >= CFG.minBet)) throw new Error('Minimum bet is ' + CFG.minBet + ' SOL');
      if (bet > demoCap(di) + 1e-9) throw new Error('Maximum bet on ' + E.DIFFS[di].name + ' is ' + demoCap(di) + ' SOL');
      if (bet > wallet.balance + 1e-12) throw new Error('Not enough demo SOL for that bet.');
      wallet.balance = round9(wallet.balance - bet);
      // the bet counts as play (mission SOL, rakeback, trophy SOL) when the run is over, as on the server (_over)
      const serverSeed = randomHex(32), clientSeed = randomHex(8), nonce = wallet.nonce++;
      saveAll();
      this.cur = { di, bet, serverSeed, clientSeed, nonce, level: 1, total: 1, streak: 0, levels: [], at: 'fly', pc: 1 };
      this.keep();
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce, levelSeed: deriveLevelSeed(serverSeed, clientSeed, nonce, 1), missions: { ready: [] } };
    },
    // Re-verifies the level by replaying the taps, exactly as the server does.
    async level(L, taps) {
      const c = this.cur;
      const def = E.generateLevel(deriveLevelSeed(c.serverSeed, c.clientSeed, c.nonce, L), c.di, L);
      const r = E.replay(def, taps);
      const a = E.applyLevel(PAY.PAYTABLE[c.di][L - 1], r.outcomes, c.total, E.DIFFS[c.di].maxWin, c.streak);
      c.total = a.total; c.streak = a.streak; c.level = L;
      c.levels.push(verifiedLevel(def, r, a.capped ? a.capIndex : -1));
      profile.skill = SP.addLevel(profile.skill, c.di, L, a.capped ? a.capIndex + 1 : r.outcomes.length, !a.capped && r.result !== 'clear'); // rates the player for the special levels
      DemoRake.rings(c.di, L, a.capped ? a.capIndex + 1 : r.outcomes.length, !a.capped && r.result !== 'clear', c.bet); // and for rakeback, by the bet
      const status = a.capped ? 'maxwin' : r.result === 'clear' ? (L >= NL ? 'final' : 'checkpoint') : 'bust';
      let payout = 0, missions = null;
      if (status !== 'checkpoint') { missions = this._over(status === 'maxwin' || status === 'final', false); payout = this._paid; } // the run is over; a win's payout goes on the result card and into Stats
      c.at = 'cp'; this.keep(status === 'checkpoint');
      return { status, total: c.total, payout, serverSeed: status === 'checkpoint' ? null : c.serverSeed, missions };
    },
    async next() { const c = this.cur; c.level++; c.at = 'fly'; this.keep(); return { levelSeed: deriveLevelSeed(c.serverSeed, c.clientSeed, c.nonce, c.level) }; },
    async cashout() { const missions = this._over(true, true), payout = this._paid; this.keep(false); saveAll(); return { payout, serverSeed: this.cur.serverSeed, missions }; },
    // the run in progress is kept in storage, so a reload can settle it the way the server settles an abandoned run
    keep(on) { store.set('run', on === false ? null : this.cur); },
    // after a reload: a run waiting at a checkpoint is cashed out for the player, a level left mid-flight is lost
    recover() {
      const c = store.get('run', null);
      store.set('run', null);
      if (!c || typeof c !== 'object' || !Array.isArray(c.levels)) return null;
      // a damaged save: a bet that can't be read (or is over the mode's limit) has nothing to settle; a mode, multiplier
      // or level that can't be read settles as a level left mid-flight (lost), so a reload never pays a made-up amount
      const okDi = Number.isInteger(c.di) && c.di >= 0 && c.di < E.DIFFS.length, okL = Number.isInteger(c.level) && c.level >= 1 && c.level <= NL;
      if (!(typeof c.bet === 'number' && Number.isFinite(c.bet) && c.bet >= CFG.minBet && c.bet <= (okDi ? demoCap(c.di) : CFG.maxBet) + 1e-9)) return null;
      if (!(okDi && okL && typeof c.total === 'number' && Number.isFinite(c.total) && c.total >= 0 && c.total <= E.DIFFS[c.di].maxWin + 1e-9)) Object.assign(c, { di: okDi ? c.di : 0, level: okL ? c.level : 1, total: 0, at: 'fly' });
      for (const k of ['serverSeed', 'clientSeed']) if (typeof c[k] !== 'string') c[k] = '';
      if (!Number.isFinite(c.nonce)) c.nonce = 0;
      c.levels = c.levels.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
      this.cur = c;
      const cp = c.at === 'cp';
      DemoMissions.view(); this._over(cp, cp);
      const payout = this._paid; saveAll();
      this.cur = null;
      return { di: c.di, bet: c.bet, level: c.level, total: c.total, payout, cashed: cp, seedHash: hex(sha256(utf8(c.serverSeed))), serverSeed: c.serverSeed, clientSeed: c.clientSeed, nonce: c.nonce };
    },
    // a special, duel or pot flight cut off by a reload: the server finishes an abandoned one as a flight of no rings
    // (a special as a miss), so the demo does the same here, at boot, and says so
    async recoverLive() {
      const L = store.get('live', null);
      store.set('live', null);
      const c = L && L.cur;
      if (!c || typeof c !== 'object') return null;
      // a damaged save: an entry that can't be read was already paid and settles nothing (no replay: a made-up
      // course can hang the page); a duel whose rival can't be read settles as a loss, never a made-up win
      const fin = (x) => typeof x === 'number' && Number.isFinite(x), cnt = (x) => Number.isInteger(x) && x >= 0;
      if (L.kind === 'special' && !(typeof c.seed === 'string' && Object.prototype.hasOwnProperty.call(SP.BY, c.recipe) && Number.isInteger(c.g) && c.g >= 0 && c.g < SP.GRADES.length
        && Number.isInteger(c.n) && c.n >= SP.N_MIN && c.n <= SP.N_MAX && Number.isInteger(c.slot) && c.slot >= 0 && c.slot < SP.SLOTS.length
        && fin(c.fee) && c.fee > 0 && c.fee <= SP.MAX_STAKE + 1e-9 && fin(c.prize) && c.prize >= 0)) return null;
      if (L.kind === 'duel') {
        if (!(typeof c.seed === 'string' && fin(c.fee) && c.fee > 0 && c.fee <= DU.MAX_STAKE + 1e-9)) return null;
        const rv = c.rival;
        if (!(rv && typeof rv === 'object' && cnt(rv.rings) && rv.rings <= DU.RINGS && fin(rv.score) && rv.score >= 0)) {
          DemoDuel.cur = null;
          const t = DemoDuel.tally(); t.l++; t.lv = Math.max(0, t.lv - 0.3);
          t.last = { status: 'lost', you: { rings: 0, score: 0 }, rival: { rings: 0, score: 0 }, payout: 0, t: Date.now() };
          store.set('duel', t); saveAll();
          return { kind: 'duel', c: { serverSeed: typeof c.serverSeed === 'string' ? c.serverSeed : '', clientSeed: typeof c.clientSeed === 'string' ? c.clientSeed : '', nonce: fin(c.nonce) ? c.nonce : 0, fee: c.fee }, payout: 0, status: 'lost' };
        }
      }
      try {
        if (L.kind === 'special' && c.seed && c.recipe != null) { DemoSpecial.cur = c; const r = DemoSpecial.finish([]); return { kind: 'special', c, payout: r.payout, status: r.status }; }
        if (L.kind === 'duel' && c.seed && c.rival) { DemoDuel.cur = c; const r = DemoDuel.finish([], 0); return { kind: 'duel', c, payout: r.payout, status: r.status }; }
        if (L.kind === 'pot' && c.seed && c.key) { DemoPot.cur = c; const r = await DemoPot.finish([]); return { kind: 'pot', c, payout: 0, status: 'done', place: r.place, fee: DemoPot.fee }; }
      } catch (e) { DemoSpecial.cur = DemoDuel.cur = DemoPot.cur = null; }
      return null;
    },
    // The run is over: pay it if it paid, count its bet as play and move the missions on, as the server's settle does.
    // A run cashed out at checkpoint 1, or for no more than its bet, doesn't count as play (level 1 pays at least 1x, and
    // Easy's levels 1 and 2 pay 1x a hoop: no risk for a player who never misses there); its rings still count toward
    // missions. A run from before this rule counted its bet when it started.
    _over(paid, cashout) {
      const c = this.cur, counts = !c.pc || !(cashout && (c.level === 1 || c.total <= 1));
      let ready = [];
      // the specials open on play that was at risk, as on the server (security round 306): a run that's over and counted
      if (c.pc && counts) { DemoRake.add('run', c.bet); ready = DemoMissions.play(c.bet); stats.runPlayed = round9((stats.runPlayed || 0) + c.bet); }
      if (!counts) stats.cp1 = round9((stats.cp1 || 0) + c.bet);
      this._paid = 0;
      if (paid) { this._paid = round9(c.bet * c.total); wallet.balance = round9(wallet.balance + this._paid); if (counts) DemoRake.pay('run', this._paid); }
      const m = DemoMissions.run(c.levels); m.ready = ready.concat(m.ready);
      saveAll();
      return m;
    },
    pot: {
      async state() { return DemoPot.view(); },
      async start() { return DemoPot.start(); },
      async finish(taps) { return DemoPot.finish(taps); },
      async closeNow() { await DemoPot.roll(true); return DemoPot.view(); } // demo only
    },
    missions: { view: () => DemoMissions.view(), async state() { return DemoMissions.view(); }, async claim(win, i) { return DemoMissions.claim(win, i); } },
    rakeback: { view: () => DemoRake.view(), levelUp: () => DemoRake.levelUp(), claim: () => DemoRake.claim() },
    trophies: { view: () => DemoTrophies.view(), async state() { return DemoTrophies.view(); }, async claim(id) { return DemoTrophies.claim(id); } },
    special: {
      async state() { return DemoSpecial.view(); },
      async start(slot, stake) { return DemoSpecial.start(slot, stake); },
      async finish(taps) { return DemoSpecial.finish(taps); }
    },
    duel: { async state() { return DemoDuel.view(); }, async start(stake) { return DemoDuel.start(stake); }, async finish(taps, stop) { return DemoDuel.finish(taps, stop); } }
  };

  // Real SOL: talks to server/server.mjs. Only active when SOL_DUNK_CONFIG.serverUrl is set.
  const ServerBank = {
    real: true, token: null, address: null, bal: 0, runId: null, specId: null, mv: null, modeMax: null, rb: { acc: 0, ready: 0, paid: 0, loss: 0, bet: 0, share: LV.LOSS },
    // the most each mode takes right now: the server sets it from the house's bankroll
    async betLimits() { const c = await this.api('/api/config'); this.modeMax = (c.difficulties || []).map((d) => d.maxBet / 1e9); },
    // retry: for requests the server answers the same way twice (a level's taps, Continue, Cash out, a finish): when the
    // connection drops or the server is restarting, ask again for up to half a minute instead of losing the run
    async send(path, body, retry) {
      const go = () => fetch(CFG.serverUrl.replace(/\/$/, '') + path, {
        method: body ? 'POST' : 'GET',
        // x-rules: the game rules this page was served with; after an update the server asks it to reload before starting anything
        headers: Object.assign({ 'content-type': 'application/json' }, this.token ? { authorization: 'Bearer ' + this.token } : {}, CFG.rules ? { 'x-rules': CFG.rules } : {}),
        body: body ? JSON.stringify(body) : undefined
      });
      // "busy" (503, code busy) means the server changed nothing and asks again in a moment: every request is asked
      // again a few times then, whether or not it was marked as safe to repeat
      const busy = async (res) => res.status === 503 && (await res.clone().json().catch(() => ({}))).code === 'busy';
      if (!retry) {
        for (let n = 0; ; n++) {
          const res = await go();
          if (n >= 3 || !(await busy(res))) return res;
          await new Promise((r) => setTimeout(r, 1500 * (n + 1)));
        }
      }
      const t0 = Date.now();
      for (let n = 0; ; n++) {
        let res = null, err = null;
        try { res = await go(); } catch (e) { err = e; }
        // a pause (503, code paused) is an answer, not the server being down: say it at once rather than retry for 30 s
        const down = err ? err instanceof TypeError : (res.status === 502 || res.status === 503 || res.status === 504) && (await res.clone().json().catch(() => ({}))).code !== 'paused';
        if (!down || Date.now() - t0 > 30000) { if (err) throw new Error('Couldn’t reach the server. Check your connection and try again.'); return res; }
        if (n === 0) toast(res && (await busy(res)) ? 'The server is busy. Trying again…' : 'Connection lost. Trying again…');
        await new Promise((r) => setTimeout(r, Math.min(4000, 500 * 2 ** n)));
      }
    },
    async api(path, body, retry) {
      const res = await this.send(path, body, retry);
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        // the server asks for the age and terms tick first: it lives on the Wallet page
        if (j.code === 'terms') { if (this.me && this.me.terms) this.me.terms.accepted = false; throw Object.assign(new Error('Confirm your age and accept the terms on the Wallet page first.'), { code: 'terms' }); }
        throw Object.assign(new Error(j.error || ('Server error ' + res.status)), j.code ? { code: j.code } : {});
      }
      if (typeof j.balance === 'number') this.bal = j.balance / 1e9;
      // the hash of the seed the server holds for the next run, shown before the page picks its own (security round 675)
      noteSeedHash(this.seeds, j);
      if (j.rakeback) { const k = j.rakeback; this.rb = { acc: k.accLamports / 1e9, ready: k.readyLamports / 1e9, paid: k.paidLamports / 1e9, loss: (k.lossLamports || 0) / 1e9, bet: (k.betLamports || 0) / 1e9, share: k.share == null ? LV.LOSS : k.share }; }
      if (j.trophies && j.trophies.list) this.tv = this.tconv(j.trophies); // the server's word on trophy SOL, whenever it sends it
      return j;
    },
    // the player's Solana wallets (src/wallet.cjs): Wallet Standard ones and the older injected objects
    wallets: (typeof DunkWallet !== 'undefined' && CFG.serverUrl) ? DunkWallet.createRegistry(window) : null,
    w: null, me: null, unwatch: null, seeds: { next: null, used: new Set() },
    list() { return this.wallets ? this.wallets.list() : []; },
    // connect a wallet (the only one, or the one picked) and sign in with it
    async connect(id) {
      const all = this.list(), w = all.find((x) => x.id === id) || (all.length === 1 ? all[0] : null);
      if (!w) throw new Error(all.length ? 'Pick a wallet' : 'No Solana wallet found in this browser.');
      try {
        const address = await w.connect();
        const { message, txMessage, signIn } = await this.api('/api/auth/nonce', { address });
        let proof = null;
        // a wallet with Sign In With Solana checks that the sign-in is for the site the player is on, so a look-alike
        // site can't pass ours off; one that can't (or fails at it) signs the same message the usual way
        if (w.canSignIn && signIn) {
          try {
            const r = await w.signIn(signIn);
            if (r.address && r.address !== address) throw new Error('Your wallet signed in with another account. Pick ' + address.slice(0, 4) + '… in your wallet and try again.');
            proof = { signedMessage: DunkWallet.b58encode(r.signedMessage), signature: DunkWallet.b58encode(r.signature) };
          } catch (e) { if (DunkWallet.friendly(e) === 'You cancelled in your wallet.' || /another account/.test(e.message || '')) throw e; }
        }
        if (!proof) try { proof = { signature: DunkWallet.b58encode(await w.signMessage(utf8(message))) }; }
        catch (e) {
          // a wallet that can't sign a message (a Ledger behind Phantom or Solflare) signs a transaction that's never
          // sent instead; a player who said no in the wallet isn't asked twice
          if (!w.canSignTx || !txMessage || DunkWallet.friendly(e) === 'You cancelled in your wallet.') throw e;
          proof = { signedTx: DunkWallet.b58encode(await w.signTx(DunkWallet.b58decode(txMessage), DunkWallet.chainId(CFG.network))) };
        }
        const j = await this.api('/api/auth/verify', { address, ...proof });
        this.w = w; this.address = address; this.token = j.token;
      } catch (e) { throw new Error(DunkWallet.friendly(e)); }
      if (this.unwatch) this.unwatch();
      // a wallet that switches account or disconnects signs the page out: money only ever moves for the wallet that signed in
      this.unwatch = w.watch((addr) => { if (addr !== this.address) this.changed(addr ? 'Your wallet switched account, so you’ve been signed out. Connect again to play with that one.' : 'Your wallet disconnected, so you’ve been signed out.'); });
      await this.refresh();
    },
    // a run in progress finishes on the account it started with; the sign-out waits for the lobby
    changed(why) {
      if (phase !== 'lobby' && phase !== 'over') { this.pendingOut = why; return; }
      this.signOut(why);
    },
    // the server stops taking the token too (everywhere: every sign-in of this wallet), so a copy of it is no use;
    // the page signs out whether or not the server hears
    endToken(token, everywhere) {
      return fetch(CFG.serverUrl.replace(/\/$/, '') + '/api/auth/signout', { method: 'POST', keepalive: true,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ everywhere: !!everywhere }) }).catch(() => null);
    },
    signOut(why, everywhere) {
      if (this.token) this.endToken(this.token, everywhere);
      this.pendingOut = null;
      if (this.unwatch) { this.unwatch(); this.unwatch = null; }
      this.token = null; this.address = null; this.w = null; this.me = null;
      if (typeof onSignedOut === 'function') onSignedOut(why);
    },
    async refresh() { this.me = await this.api('/api/me'); return this.me; },
    // a start sends the seed hash it was shown; a seed already used in another window or on another device is refused
    // (nothing charged), so the page reads the current hash and starts again once, with a new client seed (round 679)
    async seeded(path, body) {
      for (let k = 0; ; k++) {
        const clientSeed = randomHex(8), told = this.seeds.next;
        try { return { j: await this.api(path, { ...body, clientSeed, seedHash: told || undefined }), clientSeed, told }; }
        catch (e) { if (e.code !== 'seed' || k) throw e; await this.refresh(); }
      }
    },
    // SOL sent from an exchange or another wallet lands under that sender: the player names its transaction and the
    // team checks it's theirs before crediting it (the server credits nothing on this alone)
    async claim(signature) { return this.api('/api/deposit/claim', { signature: String(signature || '').trim() }); },
    balance() { return this.bal; },
    // the server builds the transfer; the wallet signs and sends it; the server credits it from the chain
    async deposit(sol) {
      if (!this.w) throw new Error('Connect your wallet first.');
      const { message } = await this.api('/api/deposit/prepare', { lamports: Math.round(sol * 1e9) });
      let signature;
      try { signature = await this.w.signAndSend(DunkWallet.b58decode(message), DunkWallet.chainId(CFG.network)); }
      catch (e) { throw new Error(DunkWallet.friendly(e)); }
      // the SOL has left the wallet now: if the confirm call fails, the server's watcher still credits it
      try {
        const j = await this.api('/api/deposit/confirm', { signature });
        if (typeof j.balance !== 'number') this.pollBalance(); // credited, but the server was too busy to say the new balance
        return Object.assign(j, { signature });
      }
      catch (e) {
        if (/minimum|failed on chain|No transfer/i.test(e.message)) throw e;
        this.pollBalance();
        return { status: 'pending', signature, message: 'Deposit sent. It will show in your balance within a minute.' };
      }
    },
    // after a deposit the page couldn't confirm: look at the balance a few times while the watcher credits it
    pollBalance(tries = 8) {
      const before = this.bal;
      const step = (n) => setTimeout(async () => {
        try { await this.refresh(); } catch (e) { /* try again */ }
        if (this.bal !== before) { if (typeof onBankChanged === 'function') onBankChanged(); return; }
        if (n > 1) step(n - 1);
      }, 10_000);
      step(tries);
    },
    // one key per tap: if the answer is lost on the way back, asking again with it finds the first withdrawal, never a second
    async withdraw(sol) {
      const body = { lamports: Math.round(sol * 1e9), key: (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)) };
      // asked with retry: a dropped connection or a server restarting asks again with the same key for up to half a
      // minute, so the answer it finally gets is about this withdrawal, and never makes a second one
      const j = await this.api('/api/withdraw', body, true);
      await this.refresh().catch(() => null); return j;
    },
    async start(di, bet) {
      const { j, clientSeed, told } = await this.seeded('/api/run/start', { difficulty: di, lamports: Math.round(bet * 1e9) });
      this.runId = j.runId;
      return { seedHash: j.serverSeedHash, committed: told ? told === j.serverSeedHash : null, clientSeed, nonce: j.nonce, levelSeed: j.levelSeed, missions: this.mfrom(j.missions) };
    },
    async level(L, taps) {
      const j = await this.api('/api/run/level', { runId: this.runId, level: L, taps }, true);
      return { status: j.status, total: j.total, payout: (j.payoutLamports || 0) / 1e9, serverSeed: j.serverSeed || null, missions: this.mfrom(j.missions) };
    },
    async next(from) { return this.api('/api/run/continue', { runId: this.runId, from }, true); },
    async cashout() { const j = await this.api('/api/run/cashout', { runId: this.runId }, true); return { payout: j.payoutLamports / 1e9, serverSeed: j.serverSeed, missions: this.mfrom(j.missions) }; },
    // the server's missions in SOL; keeps its latest view for the Missions page
    mconv(v) {
      const L = 1e9, one = (m) => Object.assign({}, m, { reward: m.rewardLamports / L, need: m.needLamports / L }), sol = (o) => ({ day: o.day / L, week: o.week / L });
      return MS.shape({ day: v.day, week: v.week, dayEnds: v.dayEnds, weekEnds: v.weekEnds, base: sol(v.baseNeedLamports), played: sol(v.playedLamports), days: v.days | 0, readyAll: (v.readyLamports || 0) / L, all: { day: v.all.day.map(one), week: v.all.week.map(one) } });
    },
    mfrom(j) {
      if (!j) return null;
      if (j.view) this.mv = this.mconv(j.view);
      return { done: j.done || [], opened: j.opened || [], ready: (j.ready || []).map((p) => Object.assign({}, p, { amount: p.lamports / 1e9 })) };
    },
    // rakeback: the server sets it aside with every bet and releases it when its own count of your XP levels up
    rakeback: { view: () => ServerBank.rb, levelUp: () => 0, async claim() { return (await ServerBank.api('/api/rakeback/claim', {})).claimedLamports / 1e9; } },
    tconv(v) {
      const L = 1e9;
      return { rate: v.rate, played: v.playedLamports / L, claimed: v.claimedLamports / L, open: v.open,
        list: v.list.map((x) => ({ id: x.id, xp: x.xp, reward: x.rewardLamports / L, earned: x.earned, claimed: x.claimedLamports / L, can: x.can, more: x.moreLamports / L })) };
    },
    trophies: {
      view() { return ServerBank.tv || TR.view(null, 0, TR.UNIT); },
      async state() { await ServerBank.api('/api/trophies'); return this.view(); },
      async claim(id) { const j = await ServerBank.api('/api/trophies/claim', { id }); return { amount: j.lamports / 1e9, view: this.view() }; }
    },
    missions: {
      view() { return ServerBank.mv || MS.view(null, Date.now()); },
      async state() { ServerBank.mv = ServerBank.mconv(await ServerBank.api('/api/missions')); return ServerBank.mv; },
      async claim(win, i) {
        const j = await ServerBank.api('/api/missions/claim', win == null ? {} : { win, i });
        if (j.missions) ServerBank.mv = ServerBank.mconv(j.missions);
        return (j.claimedLamports || 0) / 1e9;
      }
    },
    special: {
      view(j) {
        const L = 1e9;
        return {
          day: j.day, fee: j.feeLamports / L, closesAt: j.closesAt, target: j.target,
          unlock: { need: (j.unlockLamports || 0) / L, played: ((j.me && j.me.playedLamports) || 0) / L },
          stakes: (j.stakes || [{ stakeLamports: j.feeLamports, unlockLamports: j.unlockLamports, open: true }]).map((x) => ({ stake: x.stakeLamports / L, need: x.unlockLamports / L, open: !!x.open })),
          specials: j.specials.map((x) => ({ slot: x.slot, x: x.x, prize: x.prizeLamports / L, recipe: x.recipe, course: x.course, me: x.me, at: x.at, of: x.of, done: x.done, next: x.next,
            tiers: (x.tiers || []).map((k) => ({ stake: k.stakeLamports / L, prize: k.prizeLamports / L, course: k.course })) })),
          me: j.me || { blocked: false, skill: null, locked: true }
        };
      },
      async state() { return this.view(await ServerBank.api('/api/special')); },
      async start(slot, stake) {
        const { j, clientSeed, told } = await ServerBank.seeded('/api/special/start', { slot, stakeLamports: stake == null ? undefined : Math.round(stake * 1e9) });
        ServerBank.specId = j.runId;
        return { seedHash: j.serverSeedHash, committed: told ? told === j.serverSeedHash : null, clientSeed, nonce: j.nonce, seed: j.seed, slot: j.slot, recipe: j.recipe, grade: j.grade, rings: j.rings, chance: j.chance, x: j.prizeLamports / j.feeLamports, fee: j.feeLamports / 1e9, prize: j.prizeLamports / 1e9, missions: ServerBank.mfrom(j.missions), special: this.view(j.special) };
      },
      async finish(taps) {
        const j = await ServerBank.api('/api/special/finish', { runId: ServerBank.specId, taps }, true);
        return { status: j.status, payout: j.payoutLamports / 1e9, serverSeed: j.serverSeed, outcomes: j.outcomes, special: this.view(j.special) };
      }
    },
    duel: {
      view(j) {
        const L = 1e9, f = (x) => (x ? { ...x, payout: (x.payoutLamports || 0) / L } : null);
        return { demo: false, fee: j.feeLamports / L, prize: j.prizeLamports / L, rake: j.rake, rings: j.rings, today: j.today || { w: 0, l: 0, d: 0 }, last: f(j.last), blocked: !!j.blocked,
          waiting: (j.waiting || []).map((w) => ({ ...w, stake: (w.stakeLamports || j.feeLamports) / L })),
          stakes: (j.stakes || [{ stakeLamports: j.feeLamports, prizeLamports: j.prizeLamports, waiting: 0 }]).map((x) => ({ stake: x.stakeLamports / L, prize: x.prizeLamports / L, waiting: x.waiting || 0 })) };
      },
      async state() { return this.view(await ServerBank.api('/api/duel')); },
      async start(stake) {
        const { j, told } = await ServerBank.seeded('/api/duel/start', { stakeLamports: stake == null ? undefined : Math.round(stake * 1e9) });
        ServerBank.duelId = j.runId;
        // racing a mark flies the mark's seeds, committed when its player set it; a new mark uses ours
        return { seedHash: j.serverSeedHash, committed: told && !j.rival ? told === j.serverSeedHash : null, clientSeed: j.clientSeed, nonce: j.nonce, seed: j.seed, fee: j.feeLamports / 1e9, prize: j.prizeLamports / 1e9, rival: j.rival || null, missions: ServerBank.mfrom(j.missions), duel: this.view(j.duel) };
      },
      async finish(taps, stop) {
        const j = await ServerBank.api('/api/duel/finish', { runId: ServerBank.duelId, taps, stop: stop == null ? undefined : stop }, true);
        return { status: j.status, payout: (j.payoutLamports || 0) / 1e9, you: j.you, rival: j.rival || null, serverSeed: j.serverSeed || '', duel: this.view(j.duel) };
      }
    },
    pot: {
      view(j) {
        const m = (x) => (x || 0) / 1e9, L = j.last;
        return {
          key: j.key, seed: j.seed, theme: j.theme, rings: j.rings, legacy: !!j.legacy, fee: m(j.feeLamports), rake: j.rake, places: j.places,
          pool: m(j.poolLamports), carryIn: m(j.carryInLamports), entrants: j.entrants, attempts: j.attempts, closesAt: j.closesAt, cutoffMs: j.cutoffMs, simulated: false,
          board: j.board || [], marks: j.marks || [], leader: j.leader || null, me: j.me || null,
          last: L ? { key: L.key, theme: L.theme, entrants: L.entrants, refunded: !!L.refunded, rolled: m(L.rolledLamports), results: (L.results || []).map((r) => ({ who: r.who, rings: r.rings, score: r.score, place: r.place, won: m(r.wonLamports) })), me: L.me ? { place: L.me.place, rings: L.me.rings, score: L.me.score || 0, won: m(L.me.wonLamports) } : null } : null
        };
      },
      async state() { return this.view(await ServerBank.api('/api/pot')); },
      async start() {
        const j = await ServerBank.api('/api/pot/start', {});
        ServerBank.potId = j.runId;
        return { seed: j.seed, theme: j.theme, fee: j.feeLamports / 1e9, ghost: j.ghost || null, missions: ServerBank.mfrom(j.missions), pot: this.view(j.pot) };
      },
      async finish(taps) {
        const j = await ServerBank.api('/api/pot/finish', { runId: ServerBank.potId, taps }, true);
        return { you: j.you, improved: !!j.improved, late: !!j.late, voided: j.voided || null, best: j.best || null, place: j.place, pot: this.view(j.pot), serverSeed: j.serverSeed || '' };
      }
    }
  };
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58encode(bytes) {
    const digits = [0];
    for (const byte of bytes) {
      let carry = byte;
      for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
      while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
    }
    let s = ''; for (const b of bytes) { if (b === 0) s += '1'; else break; }
    for (let i = digits.length - 1; i >= 0; i--) s += B58[digits[i]];
    return s;
  }
  let bank = LocalBank;
  // Practice: a free run on a real course. Nothing is at stake and nothing is recorded (no SOL, XP, missions, trophies,
  // stats, pot or special-level rating). Each level is checked by the same replay, so it plays exactly like a run.
  // Ring drills: free practice where every ring is the kind that keeps ending a player's runs (moving rings, tilted
  // rims or doors), offered on the result card once 3 of the last 5 misses at a ring were at that kind. Level L of a
  // drill is NH rings from ring (L-1)*NH/2 of the duel's escalating course built with that kind on every ring (its own
  // seed a level), so level 8 is about the duel's hardest settings, and the ball starts each level at the height of
  // the ring before. With the bots a pro clears 89 to 98% of level 1 and 63 to 73% of level 8, a casual player 43 to
  // 53% of level 1 (regular Easy: 100 / 64%, 78%).
  // Practice only: nothing is bet, recorded or earned, and a drill keeps its own best (prefs.drill) apart from the
  // practice record. The duel's and the pot's courses are untouched (their rings draw the same numbers either way).
  const DRILL = {
    amp: { name: 'Moving rings', short: 'moving rings', line: 'Every ring moves. Watch where it will be, not where it is.', feat: { prefix: 'drill', move: () => true, tilt: () => false } },
    tilt: { name: 'Tilted rims', short: 'tilted rims', line: 'Every rim is tilted. Clear the high side, then drop through the middle.', feat: { prefix: 'drill', tilt: () => true } },
    v: { name: 'Doors', short: 'doors', line: 'Every ring is a door. Fly straight through at its height.', feat: { prefix: 'drill', up: () => true } }
  };
  function drillDef(seed, k, L) {
    const a = Math.round((L - 1) * NH * 0.5), full = DU.generate(seed, a + NH, DRILL[k].feat), prev = a > 0 ? full.hoops[a - 1] : null, dx = prev ? prev.x : 0;
    const hoops = full.hoops.slice(a).map((h, j) => Object.assign({}, h, { i: j, x: h.x - dx, cp: j === NH - 1 }));
    return { seed: String(seed), di: 0, L, speed: full.speed, startY: prev ? prev.y0 : full.startY, hoops, endX: hoops[hoops.length - 1].x + 316 };
  }
  const drillBest = (k) => ((prefs.drill || {})[k] || 0);
  function setDrillBest(k, n) { const d = Object.assign({}, prefs.drill || {}); d[k] = n; prefs.drill = d; }
  const PracticeBank = {
    cur: null,
    async start(di) {
      const serverSeed = randomHex(32), clientSeed = randomHex(8);
      this.cur = { di, serverSeed, clientSeed, nonce: 0, level: 1, total: 1, streak: 0 };
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce: 0, levelSeed: deriveLevelSeed(serverSeed, clientSeed, 0, 1), missions: null };
    },
    // practice from level L on a fresh course (the lobby's "Practice level N" link): the levels after it are fresh too
    startFrom(di, L) {
      const serverSeed = randomHex(32), clientSeed = randomHex(8);
      this.cur = { di, serverSeed, clientSeed, nonce: 0, level: L, total: 1, streak: 0 };
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce: 0, levelSeed: deriveLevelSeed(serverSeed, clientSeed, 0, L) };
    },
    // practice from level L on a course already flown (a lost run's last level: its seed is spent, so nothing rides on it);
    // the levels after it are fresh practice courses
    startAt(di, L, levelSeed) {
      const serverSeed = randomHex(32), clientSeed = randomHex(8);
      this.cur = { di, serverSeed, clientSeed, nonce: 0, level: L, total: 1, streak: 0, fixed: { L, levelSeed } };
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce: 0, levelSeed };
    },
    // practice on the course of the player's practice record (its own seeds, kept on this device), from level 1
    startRec(di, rec, L = 1) { // rec.n: a regular run's nonce (the best run's course); practice courses are nonce 0. L: from that level (the best run's last)
      const n = Number.isInteger(rec.n) && rec.n >= 0 ? rec.n : 0;
      this.cur = { di, serverSeed: rec.s, clientSeed: rec.c, nonce: n, level: L, total: 1, streak: 0, drill: rec.k && DRILL[rec.k] ? rec.k : null };
      return { seedHash: hex(sha256(utf8(rec.s))), clientSeed: rec.c, nonce: n, levelSeed: deriveLevelSeed(rec.s, rec.c, n, L) };
    },
    // a ring drill (DRILL) from level 1 on a fresh course
    startDrill(di, k, L = 1) { // from level L (Stats' "from level N" link); the levels after it are fresh too
      const serverSeed = randomHex(32), clientSeed = randomHex(8);
      this.cur = { di, serverSeed, clientSeed, nonce: 0, level: L, total: 1, streak: 0, drill: k };
      return { seedHash: hex(sha256(utf8(serverSeed))), clientSeed, nonce: 0, levelSeed: deriveLevelSeed(serverSeed, clientSeed, 0, L) };
    },
    seedOf(L) { const c = this.cur; return c.fixed && c.fixed.L === L ? c.fixed.levelSeed : deriveLevelSeed(c.serverSeed, c.clientSeed, c.nonce, L); },
    defOf(L) { const c = this.cur; return c.drill ? drillDef(this.seedOf(L), c.drill, L) : E.generateLevel(this.seedOf(L), c.di, L); },
    async level(L, taps) {
      const c = this.cur, def = this.defOf(L), r = E.replay(def, taps);
      (c.taps || (c.taps = {}))[L] = taps.slice(); // the level's taps, so a record run can be kept with its course
      const a = E.applyLevel(PAY.PAYTABLE[c.di][L - 1], r.outcomes, c.total, E.DIFFS[c.di].maxWin, c.streak);
      c.total = a.total; c.streak = a.streak; c.level = L;
      const status = a.capped ? 'maxwin' : r.result === 'clear' ? (L >= NL ? 'final' : 'checkpoint') : 'bust';
      return { status, total: c.total, payout: 0, serverSeed: status === 'checkpoint' ? null : c.serverSeed, missions: null };
    },
    async next() { const c = this.cur; c.level++; return { levelSeed: this.seedOf(c.level) }; },
    async cashout() { return { payout: 0, serverSeed: this.cur.serverSeed, missions: null }; },
    // fly level L of this practice run again, from where the run stood when it began (the same course: its seed is the level's)
    retry(L, total, streak) { const c = this.cur; c.level = L; c.total = total; c.streak = streak; }
  };
  const runBank = () => (run.mode === 'practice' ? PracticeBank : bank); // the bank the run in progress talks to
  const practicing = () => run.mode === 'practice';
  const course = () => run.mode === 'special' || run.mode === 'duel' || run.mode === 'pot' || run.mode === 'dunk'; // one long course with no checkpoints

  // ---------------------------------------------------------------- canvas & view
  // The client shows a 352-unit-wide window of the 400-unit world (a little zoomed in),
  // world y from -10 to 680. Physics never depends on this.
  const VIEW_W = 352, VIEW_TOP = -10, VIEW_BOT = 680, VIEW_H = VIEW_BOT - VIEW_TOP, BALL_SX = 56; // the ball sits about 16% in, so more of the course shows ahead (76 before engine v13 spread the rings out)
  const RV = P.R; // drawn ball radius = collision radius
  const cv = $('game'), cx = cv.getContext('2d');
  let vw = 0, vh = 0, dpr = 1, scale = 1, offX = 0, offY = 0;
  // A run's window onto the court, in screen px: [runL, runR], with the ball at runBX. On a phone it's the play column
  // (VIEW_W wide). On a desktop it's wider (the owner asked for the play area to be wider than a phone's), but only
  // behind the ball: the window's right edge stays (VIEW_W - BALL_SX) * scale ahead of the ball, the same distance
  // ahead as a phone at every level, so nobody sees more of the course coming. The payout tables are priced for that
  // view. The extra width shows the rings already passed, and the ball sits DESK_BALL_F of the way across.
  const DESK_BALL_F = 0.44;
  let runL = 0, runR = 0, runBX = 0;
  // A desktop run from the Play tab plays inside that tab's window onto the arena (the owner asked to play in the
  // preview window instead of zooming into a run screen): the sidebar and the bet stay where they are, and the
  // stage (stL, stT, stW, stH) is the window instead of the screen. The view of the course is framed into it the same
  // way: its height holds the world from VIEW_TOP to VIEW_BOT, and its right edge is a phone's distance ahead of the
  // ball, so the ball sits up to WIN_BALL_F of the way across (past that the hall carries on at the sides, as above).
  // A window too small for the cards (WIN_MIN_W x WIN_MIN_H) keeps the screen-wide run.
  const WIN_BALL_F = 0.5, WIN_MIN_W = 440, WIN_MIN_H = 520;
  let inWin = false, stL = 0, stT = 0, stW = 0, stH = 0;
  // canvas sharpness: up to 2x, stepped down if a phone can't keep up during play (see frame)
  let dprCap = 2;
  // trial: steps down being tried (the cap and the frame time before the first, play time since the last); keep: going
  // all the way down didn't help, so the frame rate is capped rather than the phone struggling (iOS Low Power Mode and Safari's throttled
  // iframes run at 30 fps however little is drawn), and the canvas stays sharp
  const perf = { avg: 1 / 60, slow: 0, trial: null, keep: false };
  let bgEl = null;      // cached backdrop, rebuilt on resize
  let sheetTopC = -1, heroT = 0, heroB = 0, heroL = 0, heroR = 0;   // the page's window onto the arena, in screen px (layout read only when it changes)
  // Desktop: a window at least 1024 x 600 gets the desktop layout (a sidebar, the arena beside the controls, pages
  // in two columns). The run itself keeps the same window onto the court as a phone, so nobody sees further ahead.
  let desk = false;
  // a keyboard and mouse: prompts say "Press Space" and buttons show their keys
  const KB = !!(window.matchMedia && matchMedia('(hover: hover) and (pointer: fine)').matches);
  document.body.classList.toggle('kb', KB);
  const HUD_DIRTY = { on: true }; // the in-play HUD changed shape: measure it again at the start of the next frame
  function resize() {
    HUD_DIRTY.on = true;
    dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    bgEl = null; sheetTopC = -1;
    vw = window.innerWidth; vh = window.innerHeight;
    desk = vw >= 1024 && vh >= 600; document.body.classList.toggle('desk', desk);
    cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr);
    cv.style.width = vw + 'px'; cv.style.height = vh + 'px';
    document.documentElement.style.setProperty('--col', Math.round(VIEW_W * Math.min(vw / VIEW_W, vh / VIEW_H)) + 'px'); // the play column, for the HUD and the pages
    if (inWin && !desk) { leaveWin(); show(ui.lobby, false); } // too small for the desktop layout: the run carries on screen-wide
    else if (inWin) measureHero();
    layoutStage(inWin);
  }
  // the stage, the scale and the run's window onto the court (runL..runR, the ball at runBX) for the screen or the
  // Play tab's window; keep says to keep the picture where it is when the scale changes (going into or out of the window)
  function layoutStage(keep) {
    const was = scale;
    if (inWin) { stL = heroL; stT = heroT; stW = Math.max(1, heroR - heroL); stH = Math.max(1, heroB - heroT); }
    else { stL = 0; stT = 0; stW = vw; stH = vh; }
    scale = Math.min(stW / VIEW_W, stH / VIEW_H);
    offX = stL + (stW - VIEW_W * scale) / 2;
    offY = stT + (stH - VIEW_H * scale) / 2 - VIEW_TOP * scale;
    const ahead = (VIEW_W - BALL_SX) * scale, runW = inWin ? Math.min(stW, Math.max(VIEW_W * scale, ahead / (1 - WIN_BALL_F)))
      : desk ? Math.min(vw, Math.max(VIEW_W * scale, ahead / (1 - DESK_BALL_F))) : VIEW_W * scale;
    runL = stL + (stW - runW) / 2; runR = runL + runW; runBX = runR - ahead;
    if (keep && was && was !== scale) view.zoom *= was / scale; // S = scale * zoom stays put, then eases to the new framing
    if (was !== scale) bgEl = null; // the backdrop's spotlight is as wide as the view
    const css = document.documentElement.style, px = (v) => Math.round(v) + 'px';
    css.setProperty('--runw', px(runW)); // a run's window (wider on a desktop)
    css.setProperty('--runl', px(runL)); css.setProperty('--stt', px(stT)); css.setProperty('--sth', px(stH)); css.setProperty('--stb', px(vh - stT - stH));
    HUD_DIRTY.on = true;
  }
  // into the Play tab's window for a desktop run, if it's big enough for the cards; false keeps the screen-wide run
  function enterWin() {
    measureHero();
    if (!(heroR - heroL >= WIN_MIN_W && heroB - heroT >= WIN_MIN_H)) return false;
    inWin = true; document.body.classList.add('inwin');
    layoutStage(true);
    return true;
  }
  function leaveWin() {
    if (!inWin) return;
    inWin = false; document.body.classList.remove('inwin');
    layoutStage(true);
  }
  window.addEventListener('resize', resize);
  resize();

  // The court: one backdrop for every level (no per-level colours), painted once and cached: a sky painted in
  // screen space, the courtside crowd and LED board behind the court (drawArena), and a floor drawn each frame.
  // Black and Solana purple, and dark, so the rings and the ball carry the colour.
  const EDGE = '#06040b', EDGE0 = 'rgba(6,4,11,0)';
  function vignette(g, vw, vh, a) {
    const vg = g.createRadialGradient(vw / 2, vh * 0.45, Math.min(vw, vh) * 0.3, vw / 2, vh * 0.45, Math.max(vw, vh) * 0.78);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,' + (a || 0.5) + ')');
    g.fillStyle = vg; g.fillRect(0, 0, vw, vh);
  }
  function vgrad(g, vh, stops) { const l = g.createLinearGradient(0, 0, 0, vh); stops.forEach(([t, c]) => l.addColorStop(t, c)); return l; }
  // the floor: a lit edge fading into the court's colour, then into the dark
  function floorBase(c, x0, w, F, light, a, col) {
    const fg = c.createLinearGradient(0, F, 0, F + 150);
    fg.addColorStop(0, 'rgba(' + light + ',' + a + ')'); fg.addColorStop(0.07, col); fg.addColorStop(1, EDGE);
    c.fillStyle = fg; c.fillRect(x0, F, w, 4000);
  }
  function floorFade(c, x0, w, F) {
    const fade = c.createLinearGradient(0, F + 6, 0, F + 120);
    fade.addColorStop(0, EDGE0); fade.addColorStop(1, EDGE);
    c.fillStyle = fade; c.fillRect(x0, F + 6, w, 4000);
  }
  // boards (or seams) receding toward you, anchored to the court so they scroll with it
  function recede(c, x0, w, F, mid, step, col, S, spread) {
    c.strokeStyle = col; c.lineWidth = 1 / S; c.beginPath();
    for (let x = Math.floor(x0 / step) * step; x < x0 + w + step; x += step) { c.moveTo(x, F); c.lineTo(mid + (x - mid) * (spread || 2.4), F + 120); }
    c.stroke();
  }
  // the court's painted lines on the boards, scrolling with the court: a faint green sideline just past the
  // board's reflection, and every COURT_SP a half-court line receding toward you through a centre circle (seen
  // flat, so only a thin ellipse). All of it on the floor, far below every ring, and under the floor's fade.
  const COURT_SP = 720, COURT_CR = 62;
  function courtLines(c, x0, w, F, S, mid) {
    c.fillStyle = 'rgba(20,241,149,0.13)'; c.fillRect(x0, F + 13, w, 1.1 / S + 0.35);
    c.lineWidth = 1.2 / S; c.strokeStyle = 'rgba(176,138,255,0.16)';
    for (let j = Math.floor((x0 - COURT_CR * 2.4) / COURT_SP); j * COURT_SP < x0 + w + COURT_CR * 2.4; j++) {
      const cx = j * COURT_SP + COURT_SP / 2, cy = F + 26;
      c.beginPath();
      c.moveTo(cx, F + 13); c.lineTo(mid + (cx - mid) * 2.4, F + 120);
      const ex = cx + (cx - mid) * 1.4 * (13 / 107); // where the receding line crosses the circle's middle
      c.moveTo(ex + COURT_CR, cy); c.ellipse(ex, cy, COURT_CR, 8, 0, 0, Math.PI * 2);
      c.stroke();
    }
    if (CSWEEP.t >= 0) {
      // a perfect level sends a bar of green light along the sideline, left to right, like the board's sweep
      const q = CSWEEP.t / CSWEEP_T, a = Math.sin(Math.PI * q), x = x0 + q * w;
      c.globalCompositeOperation = 'lighter';
      softGlow(c, x, F + 13.5, 90, 4, '20,241,149', 0.6 * a, 0);
      c.globalAlpha = 0.5 * a; c.fillStyle = '#7dffc8'; c.fillRect(x - 36, F + 13, 72, 1.1 / S + 0.35); c.globalAlpha = 1;
      c.globalCompositeOperation = 'source-over';
    }
    if (ball.fire > 0.02 && !ball.hidden) {
      // a streak lights the painted lines too, faintly in the flame's colour: purple on fire, green at supernova,
      // going out with the flame (on the floor only, far below every ring)
      const nv = ball.nova, a = 0.2 * ball.fire;
      const rgb = Math.round(153 - 133 * nv) + ',' + Math.round(69 + 172 * nv) + ',' + Math.round(255 - 106 * nv);
      c.globalCompositeOperation = 'lighter';
      c.fillStyle = 'rgba(' + rgb + ',' + a.toFixed(3) + ')'; c.fillRect(x0, F + 13 - 0.3 / S, w, 1.7 / S + 0.35);
      c.strokeStyle = 'rgba(' + rgb + ',' + (a * 0.55).toFixed(3) + ')';
      for (let j = Math.floor((x0 - COURT_CR * 2.4) / COURT_SP); j * COURT_SP < x0 + w + COURT_CR * 2.4; j++) {
        const cx = j * COURT_SP + COURT_SP / 2, cy = F + 26, ex = cx + (cx - mid) * 1.4 * (13 / 107);
        c.beginPath(); c.moveTo(cx, F + 13); c.lineTo(mid + (cx - mid) * 2.4, F + 120);
        c.moveTo(ex + COURT_CR, cy); c.ellipse(ex, cy, COURT_CR, 8, 0, 0, Math.PI * 2); c.stroke();
      }
      c.globalCompositeOperation = 'source-over';
    }
  }
  // a perfect level's bar of light along the court's sideline (courtLines); none with reduced motion
  const CSWEEP = { t: -1 }, CSWEEP_T = 0.9;
  function courtSweep() { if (!REDUCED) CSWEEP.t = 0; }
  const COURT_ART = {
    arena: {
      light: '153,69,255', edge: 'rgba(255,255,255,0.32)',
      sky(g, vw, vh, playW) {
        const rgb = this.light;
        // night above, and the hall's haze gathering low over the court: the top stays near black, so the ball,
        // the rings and the HUD's numbers are what's lit
        g.fillStyle = vgrad(g, vh, [[0, '#030207'], [0.38, '#06040d'], [0.74, '#0c0719'], [0.9, '#120a26'], [1, EDGE]]); g.fillRect(0, 0, vw, vh);
        // one spotlight from above: a narrow, soft violet beam down the middle of the play area
        const bh = vh * 0.98;
        g.save(); g.translate(vw / 2, -vh * 0.08); g.scale(Math.min(1, 0.5 * playW / bh), 1);
        const bm = g.createRadialGradient(0, 0, 0, 0, 0, bh);
        bm.addColorStop(0, 'rgba(196,168,255,0.2)'); bm.addColorStop(0.5, 'rgba(170,130,255,0.06)'); bm.addColorStop(1, 'rgba(170,130,255,0)');
        g.fillStyle = bm; g.beginPath(); g.arc(0, 0, bh, 0, Math.PI * 2); g.fill(); g.restore();
        // where the beam lands: a wide pool of violet light on the far side of the court
        g.save(); g.translate(vw / 2, vh * 0.9); g.scale(1, Math.min(0.42, 0.46 * vh / vw));
        const rg = g.createRadialGradient(0, 0, 0, 0, 0, vw * 0.9);
        rg.addColorStop(0, 'rgba(' + rgb + ',0.3)'); rg.addColorStop(0.5, 'rgba(' + rgb + ',0.09)'); rg.addColorStop(1, 'rgba(' + rgb + ',0)');
        g.fillStyle = rg; g.beginPath(); g.arc(0, 0, vw * 0.9, 0, Math.PI * 2); g.fill(); g.restore();
        vignette(g, vw, vh, 0.42);
      },
      // behind the court: the courtside crowd and the LED board (drawArena)
      farDraw: (c, left, width) => drawArena(c, left, width),
      floor(c, x0, w, F, S, mid, width) {
        floorBase(c, x0, w, F, this.light, 0.34, 'rgba(20,12,38,0.98)');
        recede(c, x0, w, F, mid, 34, 'rgba(190,160,255,0.085)', S);
        courtLines(c, x0, w, F, S, mid);
        floorFade(c, x0, w, F);
        // the spotlight's reflection on the polished boards, under the middle of the view
        c.save(); c.beginPath(); c.rect(x0, F, w, 200); c.clip();
        c.translate(mid, F + 16); c.scale(1, 0.12);
        const sr = width * 0.44, sheen = c.createRadialGradient(0, 0, 0, 0, 0, sr);
        sheen.addColorStop(0, 'rgba(206,176,255,0.2)'); sheen.addColorStop(1, 'rgba(206,176,255,0)');
        c.fillStyle = sheen; c.beginPath(); c.arc(0, 0, sr, 0, Math.PI * 2); c.fill(); c.restore();
      }
    }
  };
  const courtArt = () => COURT_ART[eqCourt()];
  const glowRgb = () => courtArt().light;
  function backdrop() {
    if (bgEl) return bgEl;
    const el = document.createElement('canvas'), A = courtArt(), k = 0.5; // soft gradients only: half resolution is enough
    el.width = Math.max(2, Math.round(vw * k)); el.height = Math.max(2, Math.round(vh * k));
    const g = el.getContext('2d');
    g.scale(el.width / vw, el.height / vh);
    A.sky(g, vw, vh, Math.min(vw, VIEW_W * scale));
    return (bgEl = el);
  }
  // behind the court: the courtside crowd and the LED board
  function drawFar(c, left, width) { courtArt().farDraw(c, left, width); }
  // Text drawn on the canvas during play (ring labels, the checkpoint label, BEST, the LED board, the 8-ball) is
  // rasterised once per string, size and colour and then just stamped, so a frame never sets a canvas font:
  // setting one can make the browser recompute the page's styles in the middle of the frame, and on a phone that
  // shows up as a hitch right when something scores.
  const TXT = new Map();
  const newCanvas = (w, h) => { const el = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) : document.createElement('canvas'); el.width = w; el.height = h; return el; };
  function textSprite(text, weight, px, family, color, halo) { // px: font size in device pixels; halo: a soft dark shadow behind it
    px = Math.max(4, Math.round(px));
    const key = text + '|' + weight + '|' + px + '|' + color + '|' + family + '|' + (halo || '');
    let t = TXT.get(key);
    if (t) return t;
    const font = weight + ' ' + px + 'px ' + family, pad = Math.ceil(px * 0.25) + 2;
    let el = newCanvas(8, 8), g = el.getContext('2d');
    g.font = font;
    const tw = g.measureText(text).width, w = Math.ceil(tw) + pad * 2, h = Math.ceil(px * 1.3) + pad * 2;
    el.width = w; el.height = h; g = el.getContext('2d'); // resizing resets the context
    g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = color;
    if (halo) { g.shadowColor = halo; g.shadowBlur = px * 0.32; g.fillText(text, w / 2, h / 2); g.shadowBlur = 0; g.shadowColor = 'transparent'; }
    g.fillText(text, w / 2, h / 2);
    t = { el, w, h, tw, px };
    if (TXT.size > 96) TXT.delete(TXT.keys().next().value); // the oldest goes first
    TXT.set(key, t);
    return t;
  }
  // stamp a text sprite centred on (x, y) in the current space, where k device pixels make one unit
  function drawText(c, t, x, y, k, s) {
    const sc = (s || 1) / k;
    c.drawImage(t.el, x - t.w * sc / 2, y - t.h * sc / 2, t.w * sc, t.h * sc);
  }
  // the big multiplier behind play, rasterised once per value instead of every frame
  const mult = { key: '', el: null, w: 0, h: 0 };
  function multSprite(text, col) {
    const px = 91 * scale * dpr; // largest drawn size (with pulse), in device pixels
    const key = text + '|' + col + '|' + px.toFixed(1);
    if (mult.key === key) return mult;
    const el = mult.el || document.createElement('canvas');
    const font = '800 ' + px.toFixed(1) + 'px ' + FONT_DISPLAY;
    let g = el.getContext('2d');
    g.font = font;
    const w = Math.ceil(g.measureText(text).width + px * 0.25), h = Math.ceil(px * 1.35);
    el.width = w; el.height = h;
    g = el.getContext('2d');
    g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillStyle = 'rgb(' + col + ')'; g.fillText(text, w / 2, h / 2);
    Object.assign(mult, { key, el, w: w / dpr, h: h / dpr });
    return mult;
  }
  // The display face is inlined in style.css. Canvas text stamped before it has loaded would come out in a fallback
  // face and stay cached, so once it's in, everything is stamped again.
  if (document.fonts && document.fonts.load) document.fonts.load('800 16px "SD Display"').then(() => { TXT.clear(); mult.key = ''; }).catch(() => {});

  // ---------------------------------------------------------------- fire palette
  // Fire runs from a near-white core out to its edge colour; a 5+ swish streak burns in the flame's hotter "nova"
  // palette (Solana green after purple). The flame brings both palettes (FLAMES).
  // Going from the base palette to the full-heat one, the fire burns through white-hot on the way (orange, then
  // white-hot, then green), the way heating up looks. A straight mix of the two
  // palettes passed through a muddy grey-pink halfway.
  const palMix = { outer: [0, 0, 0], mid: [0, 0, 0], inner: [0, 0, 0], core: [0, 0, 0] };
  const HOT = { outer: 0.75, mid: 0.8, inner: 0.85, core: 1 }; // how far each layer goes toward white-hot halfway
  function flamePal(n) {
    const F = eqFlame(), A = F.base, B = F.nova;
    const lo = n < 0.5, u = lo ? n * 2 : (n - 0.5) * 2, e = u * u * (3 - 2 * u);
    for (const k in palMix) {
      const a = A[k], b = B[k], o = palMix[k], h = F.dark ? 0 : HOT[k]; // a dark flame stays dark
      for (let i = 0; i < 3; i++) {
        const w = (a[i] + b[i]) / 2 + ((A.core[i] + B.core[i]) / 2 - (a[i] + b[i]) / 2) * h; // the white-hot midpoint
        o[i] = Math.round(lo ? a[i] + (w - a[i]) * e : w + (b[i] - w) * e);
      }
    }
    return palMix;
  }
  function rgba(c3, a) { return 'rgba(' + c3[0] + ',' + c3[1] + ',' + c3[2] + ',' + clamp(a, 0, 1).toFixed(3) + ')'; }
  // Soft round glows (the fire's light, its pool on the floor, the rings' shadows): one gradient per colour, made
  // for a unit circle and drawn scaled, with the strength in globalAlpha, instead of a new gradient every frame.
  const GLOWS = new Map();
  function softGlow(c, x, y, rx, ry, c3, a, inner) {
    if (!(a > 0.002) || !(rx > 0) || !(ry > 0)) return;
    const key = (typeof c3 === 'string' ? c3 : c3.join(',')) + '|' + (inner || 0);
    let g = GLOWS.get(key);
    if (!g) {
      g = c.createRadialGradient(0, 0, inner || 0, 0, 0, 1);
      g.addColorStop(0, 'rgba(' + key.split('|')[0] + ',1)'); g.addColorStop(1, 'rgba(' + key.split('|')[0] + ',0)');
      if (GLOWS.size > 32) GLOWS.delete(GLOWS.keys().next().value);
      GLOWS.set(key, g);
    }
    c.save(); c.translate(x, y); c.scale(rx, ry);
    c.globalAlpha = Math.min(1, a); c.fillStyle = g;
    c.beginPath(); c.arc(0, 0, 1, 0, Math.PI * 2); c.fill();
    c.restore();
  }
  // colour of a flame lick by age: t = 1 when born (hot) down to 0 (cool red edge)
  function lickRgba(n, t, a) {
    const P = flamePal(n), hot = t > 0.5;
    const A = hot ? P.mid : P.outer, B = hot ? P.inner : P.mid, u = hot ? (t - 0.5) * 2 : t * 2;
    return 'rgba(' + Math.round(A[0] + (B[0] - A[0]) * u) + ',' + Math.round(A[1] + (B[1] - A[1]) * u) + ',' + Math.round(A[2] + (B[2] - A[2]) * u) + ',' + clamp(a, 0, 1).toFixed(3) + ')';
  }
  let smokeEl = null; // one soft round sprite, reused for every puff of smoke
  function smokeSprite() {
    if (smokeEl) return smokeEl;
    smokeEl = document.createElement('canvas'); smokeEl.width = smokeEl.height = 64;
    const g = smokeEl.getContext('2d'), rg = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    rg.addColorStop(0, 'rgba(158,150,188,0.9)'); rg.addColorStop(0.5, 'rgba(126,118,158,0.4)'); rg.addColorStop(1, 'rgba(114,106,146,0)'); // grey, faintly violet in the hall's light
    g.fillStyle = rg; g.fillRect(0, 0, 64, 64);
    return smokeEl;
  }

  // The trail behind the ball (world space), hidden while it burns. Classic is a short soft streak in the flame's
  // colour, Comet a longer bright one with sparks, Rainbow a striped ribbon; Sparkle, Bubbles and Pixel leave
  // particles behind instead (trailFx).
  const trail = [];
  const trailT = () => { const k = eqTrail(); return k === 'comet' ? 0.26 : k === 'rainbow' || k === 'aurora' ? 0.24 : 0.16; };
  function pushTrail(x, y) {
    if (ball.hidden || ball.glide || REDUCED) { trail.length = 0; return; } // no streak while gliding into place
    const lastP = trail[trail.length - 1];
    if (lastP && Math.abs(lastP.x - x) + Math.abs(lastP.y - y) > 80) trail.length = 0; // teleports leave no streak
    trail.push({ x, y, t: view.time });
    const T = trailT();
    while (trail.length > 2 && view.time - trail[0].t > T) trail.shift();
  }
  const RAINBOW = ['255,77,77', '255,160,40', '255,226,60', '70,214,110', '64,150,255', '160,90,255'];
  function drawTrail(c) {
    const kind = eqTrail(), n = trail.length;
    if (kind !== 'classic' && kind !== 'comet' && kind !== 'rainbow' && kind !== 'aurora') return;
    if (n < 3 || ball.fire > 0.35) return;
    const head = trail[n - 1], tail = trail[0];
    const len = Math.hypot(head.x - tail.x, head.y - tail.y);
    if (len < 6) return;
    const wk = kind === 'classic' ? 0.9 : 0.95, L = [], Rt = [];
    for (let i = 0; i < n; i++) {
      const a = trail[Math.max(0, i - 1)], b = trail[Math.min(n - 1, i + 1)], p = trail[i];
      let dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy) || 1; dx /= d; dy /= d;
      const w = RV * wk * Math.pow(i / (n - 1), 0.6);
      L.push(p.x - dy * w, p.y + dx * w); Rt.push(p.x + dy * w, p.y - dx * w);
    }
    const fadeIn = Math.min(1, len / 36) * Math.max(0, 1 - ball.fire * 2.5);
    const band = (u0, u1, col, a) => { // the strip between two fractions of the ribbon's width
      c.beginPath();
      for (let i = 0; i < n; i++) { const x = L[2 * i] + (Rt[2 * i] - L[2 * i]) * u0, y = L[2 * i + 1] + (Rt[2 * i + 1] - L[2 * i + 1]) * u0; i ? c.lineTo(x, y) : c.moveTo(x, y); }
      for (let i = n - 1; i >= 0; i--) c.lineTo(L[2 * i] + (Rt[2 * i] - L[2 * i]) * u1, L[2 * i + 1] + (Rt[2 * i + 1] - L[2 * i + 1]) * u1);
      c.closePath();
      const g = c.createLinearGradient(tail.x, tail.y, head.x, head.y);
      g.addColorStop(0, 'rgba(' + col + ',0)'); g.addColorStop(1, 'rgba(' + col + ',' + (a * fadeIn).toFixed(3) + ')');
      c.fillStyle = g; c.fill();
    };
    if (kind === 'rainbow') { for (let k = 0; k < 6; k++) band(k / 6, (k + 1) / 6 + 0.01, RAINBOW[k], 0.5); return; }
    if (kind === 'comet') { band(0, 1, '150,200,255', 0.34); band(0.28, 0.72, '235,246,255', 0.7); return; }
    if (kind === 'aurora') { band(0, 1, '153,69,255', 0.4); band(0.3, 0.7, '20,241,149', 0.6); return; }
    band(0, 1, eqFlame().trail, 0.26);
  }
  const TFX = { acc: 0, lx: null, ly: null };
  function trailFx(x, y) {
    const kind = eqTrail(), parts0 = kind === 'sparkle' || kind === 'bubbles' || kind === 'pixel' || kind === 'comet';
    if (!parts0 || ball.hidden || ball.glide || REDUCED) { TFX.lx = null; return; }
    if (TFX.lx == null) { TFX.lx = x; TFX.ly = y; return; }
    const d = Math.hypot(x - TFX.lx, y - TFX.ly); TFX.lx = x; TFX.ly = y;
    if (d > 80) return; // a teleport
    TFX.acc += d * Math.max(0, 1 - ball.fire * 1.6);
    const step = kind === 'sparkle' ? 10 : kind === 'bubbles' ? 13 : kind === 'pixel' ? 6 : 15;
    while (TFX.acc >= step) {
      TFX.acc -= step;
      const bx = x - ball.vx * 0.03 + rnd(-3, 3), by = y + rnd(-RV * 0.55, RV * 0.55);
      if (kind === 'sparkle') spawn({ x: bx, y: by, vx: rnd(-18, 18), vy: rnd(-26, 8), life: rnd(0.45, 0.8), max: 0.8, size: rnd(2.4, 4.4), color: Math.random() < 0.3 ? '#ffe08a' : '#ffffff', kind: 9, rot: rnd(0, 1), vr: rnd(-3, 3) });
      else if (kind === 'bubbles') spawn({ x: bx, y: by, vx: rnd(-14, 14), vy: rnd(-55, -20), g: -40, life: rnd(0.6, 1.05), max: 1.05, size: rnd(2.2, 4.8), color: '#c4ecff', kind: 10, drag: 1.5 });
      else if (kind === 'pixel') spawn({ x: Math.round(bx / 4) * 4, y: Math.round(by / 4) * 4, life: rnd(0.28, 0.48), max: 0.48, size: rnd(2.8, 4.2), color: ['#ffe0a8', '#ffab52', '#f27a1c', '#ffffff'][(Math.random() * 4) | 0], kind: 11 });
      else spawn({ x: bx, y: by, vx: rnd(-30, 30) - ball.vx * 0.2, vy: rnd(-30, 30), life: rnd(0.25, 0.45), max: 0.45, size: rnd(0.9, 1.6), color: '#d8ecff', kind: 0, drag: 2 });
    }
  }

  // ---------------------------------------------------------------- particles & texts
  const parts = [];
  function spawn(o) { if (parts.length > 420) parts.shift(); parts.push(Object.assign({ x: 0, y: 0, vx: 0, vy: 0, g: 0, life: 0.6, max: 0.6, size: 3, color: '#fff', kind: 0, rot: 0, vr: 0, drag: 0 }, o)); }
  const texts = [];
  function floatText(x, y, text, sub, color, size, glow) { texts.push({ x, y, text, sub, color, size: size || 20, life: 1.0, max: 1.0, glow }); }

  // ---------------------------------------------------------------- game state
  const ball = {
    x: 0, y: 300, px: 0, py: 300, ox: 0, oy: 0, rot: 0, rv: 0, flap: 0, flapV: 0, vy: 0, vx: 160, glide: null, fall: null, hidden: false,
    fire: 0, nova: 0, fdx: -0.3, fdy: -0.95, lickAcc: 0, emberAcc: 0, lastVis: 0, // the flame on swish streaks
    flare: 0, flick: 1, // the flame's flare (a flap or a swish fans it) and flicker
    tilt: 0, tiltV: 0,        // whole ball + wings lean: kicks back on a flap, noses down as it falls
    st: 0, stV: 0,            // takeoff stretch (springy)
    sq: 0, sqV: 0, sqX: 0, sqY: -1, // impact squash along the contact normal
    lastRim: -1
  };
  const view = { st: null, offset: 0, prevHoops: [], camX: 0, camY: 0, camV: 0, camT: null, zoom: 1, shake: 0, time: 0, pulse: 0, flash: 0, flashCol: '255,255,255' };
  let phase = 'lobby'; // lobby | ready | play | clearing | checkpoint | over | paused
  let pendingTap = false, acc = 0;
  const run = { mode: 'run', recipe: null, prize: 0, di: 1, bet: 0.1, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, taps: [], seedHash: '', committed: null, clientSeed: '', nonce: 0, serverSeed: '', levelSeed: '', st: null, busy: false,
    score: 0, cleared: 0, perfect: 0, perfRow: 0, greens: 0, mov: 0, tilt: 0, fires: 0, novas: 0, lvlSw: 0, newBest: false, prog: null, lost: false, lvlSnap: null, lastTry: null, retryOf: null, raced: null, kt: null, lt: null, plt: null, newPerf: null, perfTry: 0, dayBest: null, dayStreak: null, vsUsual: null, beat: null };
  const RUN_FRESH = { ringFrom: null, near: null, lvTaps: null, bestOf: null, mile: 0, smile: 0, bday: 0, tipped: false, watch: null, cRow: 0, slow: false, swPrac: false, swRun: 0, swFrom: null, newSwBest: false, rattles: 0, centers: 0, shaves: 0, newPracBest: false, tiedPrac: false, lineSaid: false, endSaid: 0, pracFrom: null, pracAt: 1, recHard: 0, drill: null, drillAt: 1, drillFrom: null, newDrillBest: false, drillSet: false, showGuide: false, recOf: null, score: 0, cleared: 0, perfect: 0, perfRow: 0, greens: 0, mov: 0, tilt: 0, fires: 0, novas: 0, lvlSw: 0, newBest: false, prog: null, lost: false, lvlSnap: null, lastTry: null, retryOf: null, raced: null, kt: null, lt: null, plt: null, newPerf: null, perfTry: 0, dayBest: null, dayStreak: null, vsUsual: null, beat: null };
  const attract = { st: null, bot: null, wait: 0, level: 1, streak: 0, acc: 0, tap: false };
  // navigation: which tab is open, the page pushed over it (if any), which page Challenges shows (ch), and what the
  // locker's live preview should show (fx: force a flame streak)
  const nav = { tab: 'play', page: null, cat: 'ball', fx: null, cover: false, try: null, sp: 0, seg: 'day' }; // sp: the special whose page is open
  // rings from the level just played that are already behind the ball (never the unplayed ones ahead)
  function keepBehind(st) {
    if (!st) return [];
    return st.hoops.filter((h) => view.offset + h.x + h.w < ball.x - 4 && h.st !== 0).map((h) => ({ h, off: view.offset, t: st.tick * DT }));
  }
  function hoopVis(h) { return h.vis || (h.vis = { flash: 0 }); }

  // ---------------------------------------------------------------- HUD / DOM
  const ui = {
    pot: $('hudPot'), level: $('hudLevel'), pips: $('pips'), bal: $('balTxt'), balTag: $('balTag'),
    prompt: $('prompt'), promptT: $('promptText'), promptS: $('promptSub'),
    banner: $('banner'), bannerT: $('bannerT'), bannerS: $('bannerS'),
    lobby: $('lobby'), cp: $('checkpoint'), res: $('result'), panel: $('panel'), scrim: $('scrim'), toast: $('toast'),
    potCap: $('potCap'), mult: $('hudMult'), delta: $('potDelta')
  };
  const ICON = {
    versus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="12" r="5.2" fill="currentColor"/><circle cx="16.4" cy="12" r="5.2"/></svg>', // a duel: your ball and the rival's
    shirt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8.6 3.4c.5 1.9 1.8 3 3.4 3s2.9-1.1 3.4-3l2.8.9c-.4 2.6.1 4.8 1.4 6.4v9.8H4.4v-9.8c1.3-1.6 1.8-3.8 1.4-6.4z"/><path d="M9.6 13.6h4.8"/></svg>',
    trophy: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 2.5h10V4h3.5v2.6a4.6 4.6 0 0 1-4.3 4.6A5.6 5.6 0 0 1 13.2 14v3h3.3v4.5h-9V17h3.3v-3a5.6 5.6 0 0 1-3-2.8 4.6 4.6 0 0 1-4.3-4.6V4H7V2.5Zm10 3.4v3.4a2.6 2.6 0 0 0 1.5-2.4v-1H17ZM7 5.9H5.5v1a2.6 2.6 0 0 0 1.5 2.4V5.9Z"/></svg>',
    flame: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 23c-4.4 0-8-3.1-8-7.5 0-3.3 2-5.6 3.7-7.4.6-.6 1.6-.2 1.6.7 0 1.4.9 2.6 2.1 2.6 1.1 0 1.8-.9 1.8-2.1 0-2.3-1.2-4.2-1.2-6.6 0-.9 1-1.5 1.7-1C17 3.9 20 8.4 20 14.5 20 19.6 16.4 23 12 23Z"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    medal: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.5 1.5h4l2.2 5-2.1 2.6H9.4L6.5 1.5Zm11 0h-4l-1.3 3 2.1 4.6 3.2-7.6Z" opacity=".55"/><circle cx="12" cy="15.5" r="7"/><path d="M12 11.6l1.15 2.35 2.6.38-1.88 1.83.44 2.59L12 17.53l-2.31 1.22.44-2.59-1.88-1.83 2.6-.38z" fill="#000" opacity=".3"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z"/></svg>',
    spark: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 1.5l2.4 7.1 7.1 2.4-7.1 2.4L12 20.5l-2.4-7.1L2.5 11l7.1-2.4z"/></svg>',
    target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 10V7.5a5 5 0 0 1 10 0V10h1a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h1Zm2 0h6V7.5a3 3 0 0 0-6 0V10Z"/></svg>',
    flag: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 2.8a1 1 0 0 1 1 1v.6c1.5-.8 3.3-1 5.2-.2 1.9.8 3.6.7 5.6-.3a.9.9 0 0 1 1.3.8v8.6a1 1 0 0 1-.5.9c-2.4 1.3-4.7 1.4-7 .4-1.6-.7-3.1-.6-4.6.3v6.3a1 1 0 0 1-2 0V3.8a1 1 0 0 1 1-1Z"/></svg>',
    chev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 5.5 6.5 6.5L9 18.5"/></svg>',
    pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15.2 4.8a2.4 2.4 0 0 1 3.4 3.4L8.4 18.4 4 19.6l1.2-4.4z"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6.5C10.3 5 7.6 4.3 4 4.5v13c3.6-.2 6.3.5 8 2 1.7-1.5 4.4-2.2 8-2v-13c-3.6-.2-6.3.5-8 2Zm0 0v13"/></svg>',
    chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10m6 10V4m6 16v-7m4 7H3"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 5.8v5.5c0 4.4 2.9 8.1 7 9.7 4.1-1.6 7-5.3 7-9.7V5.8z"/><path d="m8.8 12 2.2 2.2 4.2-4.4"/></svg>',
    gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.1"/><path d="M19.4 13.5a7.7 7.7 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.6 7.6 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.7 7.7 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.6 7.6 0 0 0 2.6-1.5l2.4 1 2-3.4z"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    wallet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="6.5" width="17" height="13" rx="2.6"/><path d="M6.5 6.5 15 4a1.6 1.6 0 0 1 2 1.2l.3 1.3"/><path d="M20.5 10.6h-3.6a2.4 2.4 0 0 0 0 4.8h3.6"/></svg>',
    sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 9.5a4 4 0 0 1 0 5"/><path d="M18.5 7a7.5 7.5 0 0 1 0 10"/></svg>',
    buzz: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="3.5" width="8" height="17" rx="2.2"/><path d="M4.6 9v6M19.4 9v6M2 10.8v2.4M22 10.8v2.4"/></svg>',
    gift: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 11h7v10H5a1 1 0 0 1-1-1zm9 0h7v9a1 1 0 0 1-1 1h-6zM3 7.5A1.5 1.5 0 0 1 4.5 6h15A1.5 1.5 0 0 1 21 7.5v1A1.5 1.5 0 0 1 19.5 10H13V6h-2v4H4.5A1.5 1.5 0 0 1 3 8.5zM8.6 2.6c1.4-.4 2.6.8 3.4 2.9.8-2.1 2-3.3 3.4-2.9 1.6.5 1.6 2.6-.3 3.4H8.9C7 5.2 7 3.1 8.6 2.6Z"/></svg>'
  };
  // Each trophy has its own glyph (original line drawings on the 24-unit grid, like the How to play ones), so the
  // trophy case reads at a glance instead of fifteen identical medals.
  const TRO_ICON = {
    swish1: '<ellipse cx="12" cy="16" rx="8.5" ry="3"/><path d="M12 3v11M8.6 10.6 12 14l3.4-3.4"/>',
    cp1: '<path d="M6 21.5V3.2M6 4.4c4-2.1 6.4 1.9 11.4-.1v8.2c-5 2-7.4-2-11.4.1"/>',
    fire3: '<g stroke="none">' + EMBLEMS.flame + '</g>',
    moving: '<ellipse cx="12" cy="12" rx="8.2" ry="2.9"/><path d="M12 6.2V2.4M9.9 4.3 12 2.2l2.1 2.1M12 17.8v3.8M9.9 19.7l2.1 2.1 2.1-2.1"/>',
    nova5: '<path fill="currentColor" stroke="none" d="M12 1.5l2.4 7.1 7.1 2.4-7.1 2.4L12 20.5l-2.4-7.1L2.5 11l7.1-2.4z"/>',
    perfect: '<g stroke="none">' + EMBLEMS.star + '</g>',
    tilted: '<ellipse cx="12" cy="13" rx="9" ry="3.2" transform="rotate(-24 12 13)"/><circle cx="6.2" cy="5.6" r="2.3" fill="currentColor" stroke="none"/>',
    deep4: '<path d="m6.5 6.2 5.5 5.5 5.5-5.5M6.5 12.8l5.5 5.5 5.5-5.5"/>',
    score50: '<path d="M12 19V4.2M6.2 10 12 4.2 17.8 10"/><path d="M5.5 21.6h13" opacity=".5"/>',
    double: '<text x="12" y="16.4" text-anchor="middle" font-family="SD Display, ui-rounded, sans-serif" font-weight="700" font-size="12" fill="currentColor" stroke="none">2×</text>',
    legend: '<g stroke="none">' + EMBLEMS.crown + '</g>',
    deep6: '<path d="m6.5 3.4 5.5 5.5 5.5-5.5M6.5 9.4l5.5 5.5 5.5-5.5M6.5 15.4l5.5 5.5 5.5-5.5"/>',
    streak10: '<g stroke="none">' + EMBLEMS.bolt + '</g>',
    swish100: '<ellipse cx="12" cy="6.4" rx="8" ry="2.6"/><ellipse cx="12" cy="12" rx="8" ry="2.6"/><ellipse cx="12" cy="17.6" rx="8" ry="2.6"/>'
  };
  const TRO_SVG = {};
  const troIcon = (id) => TRO_SVG[id] || (TRO_SVG[id] = TRO_ICON[id]
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + TRO_ICON[id] + '</svg>'
    : id === 'champion' ? ICON.trophy : ICON.medal);
  // numbers roll to their new value instead of jumping
  // Numbers that count up (the pot, the checkpoint pot, a win) tick in the game's own frame, after the canvas is
  // drawn, so their writes to the page come last in the frame instead of landing before the next frame's work.
  const COUNTS = [];
  function countUp(el, from, to, fmt, ms) {
    const id = (el._cu = (el._cu || 0) + 1);
    if (REDUCED || !(Math.abs(to - from) > 1e-12)) { el.textContent = fmt(to); busy(el, false); return; }
    COUNTS.push({ el, id, from, to, fmt, ms, t0: performance.now() });
    el.textContent = fmt(from); busy(el, true);
  }
  // a number rolling inside a live region (the pot in the HUD) changes every frame: the region is marked busy
  // while it rolls, so a screen reader reads the number once it lands instead of queueing twenty readings of it
  function busy(el, on) { const r = el._live !== undefined ? el._live : (el._live = el.closest('[aria-live]')); if (!r) return; if (on) { r.setAttribute('aria-busy', 'true'); clearTimeout(r._bt); r._bt = setTimeout(() => r.removeAttribute('aria-busy'), 2500); /* never left busy if frames stop */ } else if (!COUNTS.some((u) => u.el._live === r && u.el._cu === u.id)) r.removeAttribute('aria-busy'); }
  function tickCounts(now) {
    for (let i = COUNTS.length - 1; i >= 0; i--) {
      const u = COUNTS[i];
      if (u.el._cu !== u.id) { COUNTS.splice(i, 1); busy(u.el, false); continue; } // replaced by a newer count, or set directly
      const k = clamp((now - u.t0) / u.ms, 0, 1), e = 1 - Math.pow(1 - k, 3), txt = u.fmt(u.from + (u.to - u.from) * e);
      if (u.el.textContent !== txt) u.el.textContent = txt;
      if (k >= 1) { COUNTS.splice(i, 1); busy(u.el, false); }
    }
  }
  let potShown = 0, potUpTimer = 0, multShown = null;
  // the big number in the HUD (the multiplier, or the points on a score course) rolls up to a gain on a ring instead
  // of jumping, in the same short roll as the pot; anything else (a new run, a loss, rings against rings) is set
  const fmtPts = (v) => String(Math.round(v));
  function setMult(v, fmt, animate) {
    if (animate && multShown != null && multShown.f === fmt && v > multShown.v) countUp(ui.mult, multShown.v, v, fmt, 320);
    else { ui.mult._cu = (ui.mult._cu || 0) + 1; ui.mult.textContent = fmt(v); }
    multShown = { v, f: fmt };
  }
  function setMultText(t) { ui.mult._cu = (ui.mult._cu || 0) + 1; ui.mult.textContent = t; multShown = null; }
  function fmtDelta(d) { return d >= 0.0001 ? fmtSol(d) : d >= 0.000001 ? d.toFixed(6) : '0'; }
  function setPot(animate) {
    const lostRun = !!run.lost && (run.mode === 'run' || run.mode === 'practice'); // a lost run's numbers go grey (a pot or Dunk attempt's score still counts)
    ui.mult.classList.toggle('lost', lostRun); ui.potCap.classList.toggle('lost', lostRun);
    ui.potCap.classList.toggle('prize', course() && run.mode !== 'pot' && run.mode !== 'dunk');
    ui.potCap.classList.toggle('rank', run.mode === 'pot' || run.mode === 'dunk'); // a pot attempt shows where it would place, not an amount
    ui.potCap.classList.toggle('practice', practicing());
    if (practicing()) { const bt = !run.slow && run.bestOf && !run.watch && run.bestOf.o ? swishTally() : null; setMult(run.total, fmtMult, animate); ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = bt && bt.n ? 'Best run: ' + (bt.a > bt.b ? '+' + (bt.a - bt.b) : bt.a < bt.b ? '−' + (bt.b - bt.a) : 'even') + (bt.a === bt.b ? '' : Math.abs(bt.a - bt.b) === 1 ? ' swish' : ' swishes') : (run.drill ? 'Drill' : 'Practice') + (run.slow ? ' · 3/4 speed' : ''); potShown = 0; return; } // flying the best run's course: swishes against its, ring for ring // a slowed retry says so all the way through, not only on its prompt
    if (run.mode === 'pot') { // points so far, and where that would place on today's board
      const pl = run.place || potPlace();
      setMult(run.score, fmtPts, animate);
      ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = run.hoops ? potChaseText(pl) : potLeadText(); potShown = 0;
      return;
    }
    if (run.mode === 'dunk') { // a free score course: points so far, and the ghost's points to beat
      const g = run.ghostOf, d = g ? run.score - g.score : 0;
      setMult(run.score, fmtPts, animate);
      if (run.dk.sw) { const pl = run.dk.swPace; ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = pl == null ? 'Swish only' : run.swishes > pl ? (run.dk.swOwn ? 'Past your best' : 'Past the autopilot') : pl + ' in a row to beat'; potShown = 0; return; } // Swish only: the autopilot's best run of swishes
      if (run.dk.yday && !g) { const ys = (dunk.hist || {})[run.dk.day]; ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = ys == null ? dunkDayName(run.dk.day) : run.score > ys ? 'Past your ' + ys : pointsText(ys) + ' to beat'; potShown = 0; return; } // yesterday's course with no try kept: its score that day
      const nm = g ? null : dunkNextMedal(run.dk.day, run.score), won = !g && !nm && dunkMedalAt(run.dk.day);
      ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = g ? (d > 0 ? d + ' ahead' : pointsText(g.score) + ' to beat') : nm ? medalName(nm[0]) + ' at ' + nm[1] : won ? 'Gold' : run.dk.counted ? 'Today’s try' : 'Free'; potShown = 0;
      return;
    }
    if (run.mode === 'duel') { // rings against rings: yours, then the rival's so far
      setMultText(run.hoops + (ghost ? '–' + ghost.st.outcomes.length : ''));
      ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = fmtAmt(run.prize); potShown = run.prize;
      return;
    }
    if (run.mode === 'special') { // the special pays only for clearing every ring: count the rings, show the prize
      const st = run.st;
      setMultText((st ? st.outcomes.length : 0) + '/' + (st ? st.hoops.length : 0));
      ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = fmtAmt(run.prize); potShown = run.prize;
      return;
    }
    const v = run.bet * run.total;
    setMult(run.total, fmtMult, animate);
    if (animate && v > potShown + 1e-12) { // a green "+gain" under the pot and a brief glow
      ui.delta.textContent = '+' + fmtDelta(v - potShown) + ' SOL';
      if (!REDUCED) hudAnim(ui.delta, 'up', [
        { opacity: 0, transform: 'translateY(-8px)', easing: 'ease-out' }, { opacity: 1, transform: 'none', offset: 0.15, easing: 'ease-out' },
        { opacity: 1, offset: 0.7, easing: 'ease-out' }, { opacity: 0, transform: 'translateY(8px)' }], { duration: 1000 });
      ui.potCap.classList.add('up'); clearTimeout(potUpTimer); potUpTimer = setTimeout(() => ui.potCap.classList.remove('up'), 700);
    }
    if (animate) countUp(ui.pot, potShown, v, fmtSol, 320); else { ui.pot._cu = (ui.pot._cu || 0) + 1; ui.pot.textContent = fmtSol(v); }
    potShown = v;
  }

  // the big multiplier warms with the swish streak, like the ball, and bumps on every ring
  function setHeat(streak) {
    ui.mult.classList.toggle('warm', streak === 2); // a double: pale violet, like the streak meter
    ui.mult.classList.toggle('hot', streak >= 3 && streak < 5); ui.mult.classList.toggle('nova', streak >= 5);
    const f = $('heatFrame'); // the screen's edges glow with the flame while a streak burns
    if (f) { f.classList.toggle('hot', streak >= 3 && streak < 5); f.classList.toggle('nova', streak >= 5); }
  }
  // each swish on a streak flares the frame (its own layer, so the flare never fights the steady glow's fade)
  function pulseHeat(k) { const f = $('heatPulse'); if (f && !REDUCED) { f.className = run.streak >= 5 ? 'nova' : ''; hudAnim(f, 'pulse', [{ opacity: 0.35 + 0.65 * k }, { opacity: 0 }], { duration: 750, easing: 'cubic-bezier(.2,.7,.3,1)' }); } }
  // (Re)start a short HUD animation with the Web Animations API. Restarting a CSS animation by removing its class,
  // reading offsetWidth and adding it back makes the browser lay out the whole page in the middle of a frame,
  // which on a phone can drop a frame right as the ball goes through a ring. This runs on the compositor instead.
  function hudAnim(el, name, frames, opts) {
    if (!el.animate) return null;
    const a = el._anims || (el._anims = {});
    if (a[name]) a[name].cancel();
    return (a[name] = el.animate(frames, opts));
  }
  const EASE_OUT = 'cubic-bezier(.2, .9, .2, 1)';
  function bumpScore(big) { if (!REDUCED) hudAnim(ui.mult, 'bump', [{ transform: 'scale(' + (big ? 1.34 : 1.2) + ')' }, { transform: 'scale(0.97)', offset: 0.55 }, { transform: 'scale(1)' }], { duration: big ? 560 : 450, easing: EASE_OUT }); }

  // streak meter: flame, count, five heat bars (the swish pay tiers) and what the next swish pays
  const STK = { el: $('streak'), n: $('stkN'), t: $('stkT'), next: $('stkNext'), heat: $('streak').querySelectorAll('.heat i'), timer: 0, rect: null, k: 0, under: false };
  const streakName = (s) => (s >= 10 ? 'Unstoppable' : s >= 5 ? 'Supernova' : s === 4 ? 'Blazing' : s === 3 ? 'On fire' : s === 2 ? 'Double' : 'Swish');
  // the streak meter fades out of the way while the ball flies behind it
  function streakDodge() {
    const el = STK.el;
    let under = false;
    if (phase === 'play' && !ball.hidden && el.classList.contains('on') && view.bsr && STK.rect) {
      const R = STK.rect, r = view.bsr + 8;
      under = view.bsx + r > R.left && view.bsx - r < R.right && view.bsy + r > R.top && view.bsy - r < R.bottom;
    }
    if (under !== STK.under) { STK.under = under; el.classList.toggle('under', under); }
  }
  function setStreakHud(mode) {
    const s = run.streak, el = STK.el;
    clearTimeout(STK.timer);
    if (mode === 'broke') { // a different animation from the pump, so switching classes starts it without a reflow
      el.classList.remove('pump'); el.classList.add('broke');
      STK.timer = setTimeout(() => el.classList.remove('broke', 'on'), 650);
      return;
    }
    el.classList.remove('broke');
    STK.dirty = true; HUD_DIRTY.on = true;
    if (s <= 1) { el.classList.remove('on', 'pump'); return; }
    el.classList.add('on');
    el.classList.toggle('t3', s >= 3 && s < 5); el.classList.toggle('t5', s >= 5);
    STK.n.textContent = s; STK.t.textContent = streakName(s);
    STK.heat.forEach((i, k) => i.classList.toggle('f', k < Math.min(s, 5)));
    STK.next.textContent = 'Next swish ' + fmtX(E.hoopMultiplier(PAY.PAYTABLE[run.di][run.level - 1], 'S', s + 1));
    if (mode === 'pump' && !REDUCED) hudAnim(el, 'pump', [{ transform: 'scale(1)' }, { transform: 'scale(1.09)', offset: 0.4 }, { transform: 'scale(1)' }], { duration: 350, easing: 'ease-out' });
  }

  function hideStreak() { clearTimeout(STK.timer); STK.el.classList.remove('on', 'pump', 'broke', 'tuck'); }

  // big moments (streak tiers, perfect level, new best): one at a time, newest wins if they pile up
  const CALL = { el: $('callout'), t: $('callT'), s: $('callS'), q: [], busy: false };
  const GOT_PENDING = {}; // FIRST_GOT callouts queued but not yet shown
  // keep: a once-ever moment (FIRST_GOT), a function run when it is actually shown; a pile-up must not drop it, so the
  // oldest other one goes instead. One cleared away unseen by a miss (clearCallouts) stays unspent for next time.
  function callout(t, s, cls, keep) {
    CALL.q.push({ t, s, cls, keep });
    while (CALL.q.length > 2) { const i = CALL.q.findIndex((c) => !c.keep); CALL.q.splice(i < 0 ? 0 : i, 1); }
    if (!CALL.busy) nextCallout();
  }
  function nextCallout() {
    const c = CALL.q.shift();
    if (!c) { CALL.busy = false; return; }
    CALL.busy = true;
    if (c.keep) c.keep();
    CALL.t.textContent = c.t; CALL.s.textContent = c.s || '';
    CALL.el.className = c.cls || '';
    const e = EASE_OUT;
    hudAnim(CALL.el, 'pop', REDUCED
      ? [{ opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.8 }, { opacity: 0 }]
      : [{ opacity: 0, transform: 'scale(0.55)', easing: e }, { opacity: 1, transform: 'scale(1.1)', offset: 0.14, easing: e },
        { transform: 'scale(1)', offset: 0.26, easing: e }, { opacity: 1, transform: 'none', offset: 0.76, easing: e },
        { opacity: 0, transform: 'translateY(-16px) scale(0.98)' }], { duration: 1300 });
    setTimeout(nextCallout, 800);
  }
  function clearCallouts() { CALL.q.length = 0; for (const k in GOT_PENDING) delete GOT_PENDING[k]; }

  // Goals reached during a run (missions, achievements) get a small notice at the bottom the moment
  // they happen. They are awarded when the run ends, whatever happens next, as before.
  // One at a time. A pot notice (money) goes to the front and cuts the current one short; when several goals land
  // together each one shows for less time, so they don't trail on long after the moment.
  const NOTE = { el: $('notice'), q: [], busy: false, timer: 0, cur: null, parts: null, icons: new Map() };
  // A notice arrives in the middle of a frame (a ring scored), so it fills in text and reuses each icon, parsed once:
  // setting innerHTML there makes the browser restyle the page on the spot.
  function noteIcon(svg) {
    let n = NOTE.icons.get(svg);
    if (!n) { const t = document.createElement('template'); t.innerHTML = svg; n = t.content.firstElementChild || t.content; NOTE.icons.set(svg, n); }
    return n;
  }
  NOTE.el.innerHTML = '<span class="ni"></span><span class="nb"><span class="nt"></span><span class="ns"></span></span>';
  NOTE.parts = ['.ni', '.nt', '.ns'].map((q) => NOTE.el.querySelector(q));
  [ICON.check, ICON.flag, ICON.medal, ICON.trophy, ICON.gift, ICON.target].concat(ACH.map((a) => troIcon(a.id))).forEach((i) => { if (i) noteIcon(i); }); // parsed now, not mid-run
  function notice(kind, icon, title, sub, first) {
    const n = { kind, icon, title, sub, first: !!first };
    if (first) NOTE.q.unshift(n); else NOTE.q.push(n);
    if (!NOTE.busy) nextNotice();
    else if (first && NOTE.cur && !NOTE.cur.first) { clearTimeout(NOTE.timer); NOTE.el.classList.remove('show'); NOTE.timer = setTimeout(nextNotice, 260); }
  }
  function nextNotice() {
    const n = NOTE.q.shift(), el = NOTE.el;
    NOTE.cur = n || null;
    if (!n) { NOTE.busy = false; return; }
    NOTE.busy = true;
    const [ni, nt, ns] = NOTE.parts;
    el.className = n.kind;
    if (ni.firstChild !== noteIcon(n.icon)) ni.replaceChildren(noteIcon(n.icon));
    nt.textContent = n.title; ns.textContent = n.sub;
    el.classList.add('show'); // it has been hidden since the last one left, so its transition starts from there
    Sound.goal(); buzz(8);
    NOTE.timer = setTimeout(() => { el.classList.remove('show'); NOTE.timer = setTimeout(nextNotice, 320); }, n.first ? 2600 : NOTE.q.length ? 1500 : 2200);
  }
  function clearNotices() { NOTE.q.length = 0; clearTimeout(NOTE.timer); NOTE.el.classList.remove('show'); NOTE.busy = false; NOTE.cur = null; }
  // what a daily mission would stand at if the run ended now
  function dailyNow(c, r) { const v = r[c.k] || 0; return Math.min(c.n, c.sum ? c.p + v : Math.max(c.p, v)); }
  // every unfinished mission with where it would stand if the run ended now: daily first, then weekly, then career
  function openMissions(r) {
    const out = [];
    for (const c of dailySet()) if (!c.done) out.push({ id: 'd:' + c.round + c.k, k: c.k, kind: 'daily', text: dailyText(c), p: dailyNow(c, r), p0: c.p, n: c.n, xp: c.xp, sol: c.reward });
    for (const c of weeklySet()) if (!c.done) out.push({ id: 'w:' + c.round + c.k, k: c.k, kind: 'weekly', text: weeklyText(c), p: sumNow(c.p, c.n, r[c.k] || 0, c.sum), p0: c.p, n: c.n, xp: c.xp, sol: c.reward });
    const cs = careerState(), C = CAREER[cs.ch];
    if (C) C.m.forEach((m, i) => { if (!cs.done[i]) out.push({ id: 'c:' + cs.ch + ':' + i, k: m[0], kind: 'career', text: careerText(m), p: sumNow(cs.p[i], m[1], r[m[0]] || 0, m[3]), p0: cs.p[i], n: m[1], xp: m[2] }); });
    return out;
  }
  // the mission to chase: of those still open, the one nearest done; a daily or weekly one (they pay SOL) before a career one
  function nearestMission(r) {
    let best = null;
    for (const m of openMissions(r)) {
      if (m.p >= m.n || (run.told && run.told[m.id])) continue;
      const v = (m.sol ? 1 : 0) + m.p / m.n;
      if (!best || v > best.v + 1e-9) best = Object.assign({ v }, m);
    }
    return best;
  }
  // close enough to say so: most of the way there and only a ring or two (or a few points) short
  const nearDone = (m) => m.n > 2 && m.p < m.n && m.p / m.n >= 0.6 && m.n - m.p <= (m.n >= 40 ? 6 : m.n >= 12 ? 2 : 1);
  const KIND_NAME = { daily: 'Daily mission', weekly: 'Weekly mission', career: 'Career mission' };
  function liveGoals() {
    if (!run.told || phase === 'lobby' || run.mode !== 'run') return; // specials and practice runs don't count toward goals
    const r = runFacts(0);
    const mv = mview(), met = { daily: mv.played.day >= mv.need.day - 1e-9, weekly: mv.played.week >= mv.need.week - 1e-9 };
    const done = [];
    for (const m of openMissions(r)) {
      if (run.told[m.id]) continue;
      if (m.p < m.n) { // nearly done, and this run moved it: one nudge per mission (not "Play N runs": nothing in the
        // flight can move it further, and the result card shows it)
        if (m.sol && m.k !== 'runs' && !run.told['~' + m.id] && m.p > m.p0 && nearDone(m)) { run.told['~' + m.id] = 1; notice('n-near', ICON.target, 'Almost there', m.text + ' · ' + m.p + '/' + m.n + ' · ' + fmtBet(m.sol) + ' SOL'); }
        continue;
      }
      run.told[m.id] = 1; done.push(m);
    }
    // Goals finished by the same ring share one notice: a daily and a career mission often ask for the same thing
    // ("Swish a moving ring"), an achievement can too ("Moving target"), and a stack of popups mid-flight pulls the eye
    // off the next ring (each one stays up 1.5 to 2.2 s). Same goals, same rewards; only how many popups say so.
    const solOf = (ms) => ms.reduce((t, m) => t + (m.sol && met[m.kind] ? m.sol : 0), 0);
    const tail = (xp, sol) => ' · +' + xp + ' XP' + (sol > 0 ? ' · +' + fmtBet(sol) + ' SOL' : '');
    for (const a of ACH) {
      if (profile.ach[a.id] || run.told[a.id] || a.id === 'double' || a.id === 'swish100' || !a.test(r)) continue;
      run.told[a.id] = 1;
      const same = done.filter((m) => m.text === a.desc); // the missions that asked for exactly this ride along
      for (const m of same) done.splice(done.indexOf(m), 1);
      notice('n-ach', troIcon(a.id), a.name, a.desc + tail(a.xp + same.reduce((t, m) => t + m.xp, 0), solOf(same)));
    }
    if (done.length === 1) {
      const m = done[0];
      notice('n-' + m.kind, m.kind === 'career' ? ICON.flag : ICON.check, KIND_NAME[m.kind] + ' done', m.text + tail(m.xp, solOf(done)));
    } else if (done.length > 1) {
      const lead = done.find((m) => m.kind !== 'career') || done[0];
      notice('n-' + lead.kind, lead.kind === 'career' ? ICON.flag : ICON.check, done.length + ' missions done',
        [...new Set(done.map((m) => m.text))].join(', ') + tail(done.reduce((t, m) => t + m.xp, 0), solOf(done)));
    }
    // passing the longest swish streak on record (Stats lists it); not on a first run, which has no record to pass, nor
    // past a record of 1, which every run passes; when a streak callout fires on that swish it says so instead
    if (!run.told.rec && profile.tot.streak > 1 && run.best > profile.tot.streak) { run.told.rec = 1; notice('n-rec', ICON.star, 'New record', run.best + ' swishes in a row, past your ' + profile.tot.streak); }
  }
  // A regular run's mission line goes under a level's prompt or banner only when it says something new: the same
  // "Catch fire 6 times · 3/6" level after level, with nothing moved, was noise (the checkpoint card shows it too). It
  // comes back once a ring moves it or another mission is nearer done. Practice lines count down, so they always show.
  function freshGoal() {
    const g = goalLine();
    if (!g || practicing() || !run.told) return g;
    if (run.told.gl === g) return '';
    run.told.gl = g; return g;
  }
  // the next goal, shown under each level's banner: the mission nearest done
  // rings still to pass to beat the practice record (the record as this practice run began), or null where the
  // record line doesn't apply: a drill from a later level, a replay, or a record under 5 rings
  function pracLeft() {
    if (!practicing() || run.pracAt !== 1 || run.watch) return null;
    const b = run.pracFrom != null ? run.pracFrom : pracBest();
    return b < 5 ? null : b + 1 - run.hoops;
  }
  function goalLine() {
    if (course()) return '';
    if (practicing() && run.drill && run.drillAt > 1) return 'Drill · ' + DRILL[run.drill].short + ' · from level ' + run.drillAt;
    if (practicing() && run.drill) { const b = run.drillFrom != null ? run.drillFrom : drillBest(run.drill); return 'Drill · ' + DRILL[run.drill].short + (b > 0 ? (run.hoops > b ? ' · past your best' : ' · your best is ' + ringsText(b)) : ''); }
    if (practicing()) {
      // a practice run from level 1 is chasing the practice record, so each level's banner says how far off it is
      // (the record as this run began: one already passed reads as passed). A drill from a later level, a replay or a
      // record under 5 rings keeps the plain line. Display only.
      const left = pracLeft(), b = left == null ? 0 : left + run.hoops - 1;
      if (left == null) return 'Practice · nothing is at stake';
      return left > 0 ? 'Your best is ' + b + ' rings · ' + left + ' more to beat it' : 'Past your best · every ring is a new record';
    }
    const m = nearestMission(runFacts(0));
    return m ? m.text + ' · ' + m.p + '/' + m.n : '';
  }

  const SHARE_EM = { S: '🏀', F: '🔥', N: '💥', R: '⚪', X: '❌' };
  const shareBase = () => CFG.shareUrl || (/^https?:/.test(location.protocol) && !/claude|usercontent|localhost/.test(location.host) ? location.origin + location.pathname : 'https://nickrileyh.github.io/sol-dunk/');
  // the career moments the result card leads with, said in the shared run too (one line, none in practice)
  function shareMiles() {
    if (practicing()) return [];
    const f = (v) => v.toLocaleString('en-US'), xs = [run.mile && 'My ' + f(run.mile) + 'th ring', run.smile && 'My ' + f(run.smile) + 'th swish', run.bday && 'My best day yet: ' + ringsText(run.bday)].filter(Boolean);
    // a record the run set rides on a line of its own ("New record: 24 rings in a run"); regular runs only
    const rc = run.mode === 'run' && run.prog && Array.isArray(run.prog.records) && run.prog.records[0];
    return [...(xs.length ? [xs.join(' · ')] : []), ...(rc ? [rc.replace(' · ', ': ')] : [])];
  }
  function shareText(head) {
    const em = SHARE_EM;
    const url = shareBase();
    return [run.mode === 'pot' ? 'SOL DUNK · Daily pot: ' + (POTS.THEME_BY[run.theme] ? POTS.THEME_BY[run.theme].name : '') : run.mode === 'duel' ? 'SOL DUNK · Duel' : run.mode === 'special' ? `SOL DUNK · Special: ${SP.BY[run.recipe].name}` : `SOL DUNK · ${E.DIFFS[run.di].name}`, head, ...shareMiles(), `Score ${run.score} · best streak ${run.best}`, ...(run.log || []).map((lv) => lv.map((o) => em[o]).join('')), url].join('\n');
  }
  async function copyText(t) {
    try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(t); return true; } } catch (e) { /* fall back */ }
    try {
      const ta = document.createElement('textarea'); ta.value = t; ta.setAttribute('readonly', '');
      Object.assign(ta.style, { position: 'fixed', top: '0', left: '0', opacity: '0', userSelect: 'text', webkitUserSelect: 'text' });
      document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch (e) { return false; }
  }
  async function shareRun() {
    if (!run.share || !armed(ui.res)) return;
    Sound.click();
    if (navigator.share && (run.mode === 'dunk' || run.mode === 'run') && run.pic && navigator.canShare && navigator.canShare({ files: [run.pic] })) {
      try { await navigator.share({ text: run.share, files: [run.pic] }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    if (navigator.share) { try { await navigator.share({ text: run.share }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(run.share)) ? 'Run copied. Paste it anywhere to share.' : 'Sharing isn\'t available here.');
  }
  function flash(col, a) { if (REDUCED) return; view.flashCol = col; view.flash = Math.max(view.flash, a); }

  // progress changed: the tab bar's dots follow it (the Profile and Missions tabs show the rest)
  function refreshProfileHud() { syncBadges(); }
  // no run under way: every mission at its saved progress
  const runFacts0 = () => ({});
  // The ring pips are built once per level; after that a ring scored only changes classes on the existing ones,
  // so each pip eases to its new colour (rebuilding them every ring made them snap, and re-parsed HTML mid-frame).
  function setPips(st) {
    const n = st ? st.hoops.length : NH;
    if (ui.pips.children.length !== n) {
      let h = '';
      for (let i = 0; i < n; i++) h += '<span class="seg-i' + (i === n - 1 ? ' cp' : '') + '"></span>';
      ui.pips.innerHTML = h;
      // a special has more rings: thinner segments in about the same width
      ui.pips.style.gridTemplateColumns = n === NH ? '' : 'repeat(' + n + ', ' + Math.max(3, Math.floor((128 - (n - 1) * 2) / n)) + 'px)';
      ui.pips.style.gap = n === NH ? '' : '2px';
    }
    for (let i = 0; i < n; i++) {
      const o = st ? st.outcomes[i] : null, el = ui.pips.children[i], cl = el.classList;
      if (cl.contains('on') !== !!o) {
        cl.toggle('on', !!o);
        // a ring passed: its segment lights with a small pop (taller for a swish)
        if (o && !REDUCED) hudAnim(el, 'pop', [{ transform: 'scaleY(' + (o === 'S' ? 2.4 : 1.8) + ')' }, { transform: 'scaleY(1)' }], { duration: 320, easing: EASE_OUT });
      }
      if (cl.contains('sw') !== (o === 'S')) cl.toggle('sw', o === 'S');
      const now = !!(st && !st.done && i === st.next);
      if (cl.contains('now') !== now) cl.toggle('now', now);
    }
    const lv = run.mode === 'dunk' ? 'Daily Dunk #' + run.dk.n : run.mode === 'pot' ? (POTS.THEME_BY[run.theme] ? POTS.THEME_BY[run.theme].name : 'Daily pot') : run.mode === 'duel' ? (ghost ? 'You – Rival' : 'Duel') : run.mode === 'special' ? SP.BY[run.recipe].name : 'Level ' + run.level;
    if (ui.level.textContent !== lv) {
      // a new level of the same run: its name rises in and its empty segments come back in from the left, so the HUD
      // turns over with the level rather than just switching (none on a run's first level or with reduced motion)
      const turn = !REDUCED && /^Level \d/.test(ui.level.textContent) && /^Level \d/.test(lv);
      ui.level.textContent = lv; HUD_DIRTY.on = true;
      if (turn) {
        hudAnim(ui.level, 'turn', [{ opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'none' }], { duration: 340, easing: EASE_OUT });
        const k = ui.pips.children;
        for (let i = 0; i < k.length; i++) hudAnim(k[i], 'pop', [{ opacity: 0, transform: 'scaleX(0.2)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay: 80 + i * 45, easing: EASE_OUT, fill: 'backwards' });
      }
    }
  }
  // a perfect level: a wave of light runs across the level's ring segments, left to right, each lifting and
  // brightening in turn (none with reduced motion)
  function pipWave() {
    if (REDUCED) return;
    const k = ui.pips.children;
    for (let i = 0; i < k.length; i++) hudAnim(k[i], 'pop', [{ transform: 'scaleY(1)', filter: 'brightness(1)' }, { transform: 'scaleY(2.2)', filter: 'brightness(2.1)', offset: 0.4 }, { transform: 'scaleY(1)', filter: 'brightness(1)' }], { duration: 460, delay: 120 + i * 60, easing: EASE_OUT });
  }
  function setBalance() {
    ui.bal.textContent = fmtBal(bank.balance());
    ui.balTag.textContent = bank.real ? (CFG.network === 'mainnet-beta' ? '' : 'Devnet') : 'Demo';
  }
  function showPrompt(t, s) { ui.promptT.textContent = t; ui.promptS.textContent = s || ''; ui.prompt.classList.add('show'); }
  function hidePrompt() { ui.prompt.classList.remove('show'); }
  let bannerTimer = 0, bannerUntil = 0;
  function banner(t, s, ms) {
    ui.bannerT.textContent = t; ui.bannerS.textContent = s || '';
    ui.banner.classList.add('show'); clearTimeout(bannerTimer);
    bannerUntil = performance.now() + (ms || 1300) + 350; // until it has faded out
    bannerTimer = setTimeout(() => ui.banner.classList.remove('show'), ms || 1300);
  }
  let toastTimer = 0;
  function toast(msg) { ui.toast.textContent = msg; ui.toast.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 2600); }
  // optional SOL token icon next to amounts: set SOL_DUNK_CONFIG.solIconUrl to the official asset
  if (CFG.solIconUrl) document.querySelectorAll('.sol-ico').forEach((el) => { const im = new Image(); im.alt = ''; im.src = CFG.solIconUrl; el.appendChild(im); });
  function setHudMode(play) { document.body.classList.toggle('hud-play', play); document.body.classList.toggle('hud-lobby', !play); HUD_DIRTY.on = true; }
  // a hidden card, sheet or page fades out but stays in the page, so its buttons could still take the keyboard's focus
  // and a screen reader would read them: inert takes them out of both while hidden (browsers without it are unchanged)
  let pageOver = false; // a page is open: the Play sheet, the Locker, the pause card and the tab under it are covered
  function show(el, on) { el.classList.toggle('hide', !on); el.inert = !on || (pageOver && UNDER_PAGE().includes(el)); }
  const UNDER_PAGE = () => [ui.lobby, $('vLocker'), $('pauseCard'), $('vProfile'), $('vChallenges'), $('vMissions')].filter(Boolean);
  function coverUnder(on) { pageOver = on; UNDER_PAGE().forEach((el) => { el.inert = on || el.classList.contains('hide'); }); }
  [ui.cp, ui.res, ui.panel, $('tour'), ...UNDER_PAGE()].forEach((el) => { if (el && el.classList.contains('hide')) el.inert = true; }); // hidden from the start
  function armCard(el, ms) {
    el.classList.add('arming'); clearTimeout(el._arm);
    el._arm = setTimeout(() => el.classList.remove('arming'), REDUCED ? 250 : ms);
  }
  const armed = (el) => !el.classList.contains('hide') && !el.classList.contains('arming');

  // ---------------------------------------------------------------- lobby
  const LADDER = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100]; // the bet stepper's steps
  function stepBet(dir) {
    const b = prefs.bet, up = LADDER.find((x) => x > b + 1e-9), down = LADDER.filter((x) => x < b - 1e-9).pop();
    setBet(dir > 0 ? (up != null ? up : b) : (down != null ? down : CFG.minBet));
  }
  // the most a run can really pay on each tier: every ring a swish through all 8 levels, or the tier's cap if that's lower
  const TOP = PAY.PAYTABLE.map((rows, di) => {
    let m = 1, st = 0;
    for (const t of rows) for (let i = 0; i < NH; i++) { st = Math.min(t.swish.length, st + 1); m *= t.swish[st - 1]; }
    return Math.min(E.DIFFS[di].maxWin, Math.floor(m));
  });
  // each mode's colour (Easy blue, Hard gold) and the ink that reads on it when its tile is picked
  function bumpBet() { const f = document.querySelector('.bet-field'); if (f && !REDUCED) hudAnim(f, 'bump', [{ transform: 'scale(0.9)' }, { transform: 'scale(1)' }], { duration: 300, easing: 'cubic-bezier(.34, 1.56, .64, 1)' }); }
  function buildLobby() {
    const d = $('diffs');
    d.innerHTML = E.DIFFS.map((D, i) => `<button role="radio" id="diff${i}" data-di="${i}" aria-checked="${i === prefs.di}" aria-label="${D.name}, wins up to ${TOP[i]}×"><span class="tn">${D.name}</span><span class="tx">${TOP[i]}×</span></button>`).join('');
    d.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { if (prefs.di === +b.dataset.di) return; prefs.di = +b.dataset.di; Sound.click(); buzz(6); refreshLobby(); saveAll(); }));
    $('betDown').addEventListener('click', () => { const b = prefs.bet; stepBet(-1); Sound.click(); if (prefs.bet !== b) bumpBet(); });
    $('betUp').addEventListener('click', () => { const b = prefs.bet; stepBet(1); Sound.click(); if (prefs.bet !== b) bumpBet(); });
    const inp = $('betInput');
    inp.addEventListener('input', () => { const v = parseFloat(inp.value.replace(',', '.')); if (v > 0) { prefs.bet = v; refreshLobby(true); } else fitBet(); });
    inp.addEventListener('blur', () => { setBet(prefs.bet); });
    inp.addEventListener('focus', () => { try { inp.select(); } catch (e) { /* ignore */ } });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { inp.blur(); startRun(); } });
    $('playBtn').addEventListener('click', () => startRun());
    $('practiceBtn').addEventListener('click', () => { Sound.click(); startPractice(); });
    $('practiceAtBtn').addEventListener('click', (e) => { Sound.click(); startPracticeAt(+e.currentTarget.dataset.level); });
    $('friendRecBtn').addEventListener('click', () => { if (!friendRec) return; Sound.click(); startRecCourse(friendRec); });
  }
  // the amount's field is as wide as its digits, so the amount and its "SOL" sit centred as one
  function fitBet() { const inp = $('betInput'), v = inp.value, dots = (v.match(/[.,]/g) || []).length; inp.style.width = (Math.max(1, v.length - dots) * 1.04 + dots * 0.5 + 0.2).toFixed(2) + 'ch'; }
  // the biggest bet the picked mode takes: the build's limit, or with a server its live limit for that mode
  const betCap = () => (bank.modeMax && bank.modeMax[prefs.di] >= CFG.minBet ? Math.min(CFG.maxBet, bank.modeMax[prefs.di]) : demoCap(prefs.di));
  function setBet(v) {
    const max = Math.min(betCap(), Math.max(CFG.minBet, bank.balance()));
    prefs.bet = clamp(Math.round(v * 1e4) / 1e4, CFG.minBet, max);
    refreshLobby(); saveAll();
  }
  // the real-SOL wallet signed out (switched account, disconnected, or Sign out): back to the demo balance
  function onSignedOut(why) {
    if (bank === ServerBank) bank = LocalBank;
    ServerBank.signedOutWhy = why || null;
    setBalance(); refreshLobby();
    if (nav.page === 'wallet') renderPage(true);
    if (why) toast(why);
  }
  function onBankChanged() { setBalance(); if (nav.page === 'wallet') renderPage(true); }
  function refreshLobby(keepInput) {
    if (ServerBank.pendingOut && (phase === 'lobby' || phase === 'over')) { ServerBank.signOut(ServerBank.pendingOut); return; }
    sheetTopC = -1;
    const di = prefs.di, D = E.DIFFS[di];
    document.querySelectorAll('#diffs button').forEach((b) => b.setAttribute('aria-checked', String(+b.dataset.di === di)));
    $('diffInfo').innerHTML = D.blurb + (profile.best[di] ? `\u00a0<span class="dim">·\u00a0Best\u00a0${profile.best[di]}</span>` : ''); // "Best 169" kept whole and tied to the line before it, never "169" alone
    const wl = $('winLine'); wl.innerHTML = `Win up to <b>${fmtBet(prefs.bet * TOP[di])} SOL</b>`;
    refreshProfileHud();
    if (!keepInput) $('betInput').value = fmtBet(prefs.bet);
    fitBet();
    $('playAmt').textContent = fmtBet(prefs.bet) + ' SOL';
    const far = furthest(di), pa = $('practiceAtBtn');
    pa.hidden = far < 2; pa.dataset.level = far; pa.textContent = 'Practice level ' + far + ', your furthest';
    const fb = $('friendRecBtn'); fb.hidden = !friendRec || (!friendRec.rec.k && friendRec.di !== di); if (friendRec) fb.textContent = 'Race ' + friendRec.name + '’s ' + (friendRec.rec.k ? DRILL[friendRec.rec.k].short + ' drill' : 'practice course') + ', ' + friendRec.rec.rings + ' rings'; // a drill's rings don't depend on the difficulty
    const short = prefs.bet > bank.balance() + 1e-12, broke = bank.balance() < CFG.minBet;
    const top = Math.min(betCap(), Math.max(CFG.minBet, bank.balance()));
    if (prefs.bet > betCap() + 1e-9) { prefs.bet = Math.max(CFG.minBet, Math.floor(betCap() * 1e4) / 1e4); return refreshLobby(keepInput); } // this mode takes less
    $('betDown').disabled = prefs.bet <= CFG.minBet + 1e-9; $('betUp').disabled = prefs.bet >= top - 1e-9;
    $('playBtn').disabled = short;
    const err = $('lobbyErr');
    if (broke && !bank.real) err.innerHTML = 'You\u2019re out of demo SOL. <button class="link" id="quickReset">Reset to ' + CFG.demoStart + ' SOL</button>';
    else err.textContent = short ? 'That bet is more than your balance.' : '';
    const qr = $('quickReset');
    if (qr) qr.addEventListener('click', () => { wallet.balance = CFG.demoStart; saveAll(); setBet(Math.min(prefs.bet, CFG.demoStart)); toast('Demo balance reset to ' + CFG.demoStart + ' SOL'); });
    setBalance();
  }

  // ---------------------------------------------------------------- the daily pot: its card, its page and its runs
  // A game of its own (rules in src/pots.cjs): the day's course, the same for everyone; every attempt goes into the
  // pot and the best one counts; the best three split it when the day ends.
  let potState = null, potBusy = false;
  const ordinal = (n) => n + ((n % 100 >= 11 && n % 100 <= 13) ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  const ringsText = (n) => n + (n === 1 ? ' ring' : ' rings');
  const pointsText = (n) => n + (n === 1 ? ' point' : ' points');
  // the points that would put a flight in the top three: past the lowest entry that holds a paying place
  function potTop3Gap(best, marks) {
    const third = marks.filter((o) => POTS.placeOf(o, marks) <= 3).reduce((a, o) => (!a || POTS.cmp(o, a) > 0 ? o : a), null);
    return third && POTS.cmp(third, best) < 0 ? third.score - best.score + 1 : 0;
  }
  // the pot page: how far your best is from the next place up, or from the paying places (fun round 61)
  function potGapText(best, p) {
    const marks = (p.marks || []).map(([rings, score]) => ({ rings, score })), place = p.me && p.me.place;
    if (!best || !place || place === 1) return place === 1 && marks.length > 1 ? ' You lead the board.' : '';
    const c = POTS.chase(best, marks);
    if (!c) return '';
    if (place > 3) { const n = potTop3Gap(best, marks); if (n) return ' ' + pointsText(n) + ' more puts you in the top three and a share of the pot.'; }
    return ' ' + pointsText(c.points) + ' more takes ' + ordinal(c.place) + '.';
  }
  async function refreshPot() {
    if (potBusy) return;
    potBusy = true;
    try { const last = potState && potState.last; potState = await bank.pot.state(); if (!potState.last && last) potState.last = last; } catch (e) { potState = potState || null; }
    potBusy = false;
    renderPotRow();
    // a pot you played has closed since you last looked: say how it went
    const L = potState && potState.last;
    if (L && L.me && prefs.potSeen !== L.key) {
      prefs.potSeen = L.key; saveAll();
      if (L.me.won > 0) { toast('Pot closed: you came ' + ordinal(L.me.place) + ' and won ' + fmtAmt(L.me.won) + ' SOL'); Sound.cash(); setBalance(); celebrate(130); }
      else if (L.refunded) toast('The old challenge pot closed: your entry came back');
      else toast('Pot closed: you came ' + (L.me.place ? ordinal(L.me.place) : 'in') + ' of ' + L.entrants);
    }
    potPassed();
  }
  // someone passed you on today's open pot while you were in the top three: say where you stand now and how far back
  // the place is (fun round 63). Once for each drop, in the lobby only; your own improvements just move the mark.
  function potPassed() {
    const p = potState, me = p && p.me;
    if (!p || p.legacy || !me || !me.best || !me.place || phase !== 'lobby' || p.closesAt - Date.now() < (p.cutoffMs || POTS.CUTOFF_MS)) return;
    const prev = prefs.potPlace;
    if (prev && prev.key === p.key && prev.place === me.place) return;
    prefs.potPlace = { key: p.key, place: me.place }; saveAll();
    if (!prev || prev.key !== p.key || me.place <= prev.place || prev.place > 3) return;
    const marks = (p.marks || []).map(([rings, score]) => ({ rings, score }));
    const c = me.place > 3 ? null : POTS.chase(me.best, marks), n = c ? c.points : me.place > 3 ? potTop3Gap(me.best, marks) : 0;
    const back = c ? ordinal(c.place) : 'the top three';
    toast('Passed on today’s pot: you’re ' + ordinal(me.place) + ' now' + (n ? ', ' + pointsText(n) + ' off ' + back : ''));
  }
  const leftText = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); return m >= 60 ? Math.floor(m / 60) + ' h ' + (m % 60) + ' min' : m + ' min'; };
  // the same in a tile, its units small and grey like the tiles' other units ("20 h 33 min" in full size ran past a third of a small phone)
  const leftTile = (ms) => leftText(ms).replace(/ (h|min)\b/g, '<i> $1</i>');
  // the pot's card on the Challenges tab and its page, kept current while they're open
  function renderPotRow() {
    if (phase !== 'lobby') return;
    if (nav.page === 'pot') renderPage(true);
    if (nav.tab === 'challenges') renderChallenges(true);
  }
  // the board: the best ten (and you, if you're further down)
  function potBoard(p, n) {
    const rows = p.board.slice(0, n), mine = p.me && p.me.best && !rows.some((b) => b.me) ? { who: 'You', rings: p.me.best.rings, score: p.me.best.score, place: p.me.place, me: true } : null;
    const li = (b) => `<li class="${b.me ? 'me' : ''}${b.place <= 3 ? ' top' : ''}"><span class="pl">${ordinal(b.place)}</span><span class="who">${b.me ? 'You' : esc(b.who)}</span><span class="sc">${ringsText(b.rings)}</span><b class="num">${b.score}</b></li>`;
    return rows.length ? `<ol class="pboard">${rows.map(li).join('')}${mine ? '<li class="gap" aria-hidden="true">···</li>' + li(mine) : ''}</ol>` : '';
  }
  function potHtml() {
    const p = potState;
    if (!p) return '<p>The pot isn’t available right now. Try again in a moment.</p>';
    if (p.legacy) return `<div class="empty">Today’s pot is the old challenge pot. It closes at midnight UTC and every entry in it comes back. The new pot starts then.</div>`;
    const left = p.closesAt - Date.now(), T = p.theme, me = p.me || { attempts: 0 }, pays = POTS.placePays(p.pool);
    const play = me.blocked ? '<div class="empty">The pot isn’t available on this account.</div>'
      : left < (p.cutoffMs || POTS.CUTOFF_MS) ? '<div class="empty">This pot is about to close. The next one opens at midnight UTC.</div>'
      : `<button class="btn btn-primary" id="potPlay">${me.attempts ? 'Fly again' : 'Fly'} for ${fmtBet(p.fee)} SOL</button><div class="err" id="potErr" role="alert"></div>`;
    const mine = me.best ? `<div class="pot-me${me.place <= 3 ? ' done' : ''}">${me.place <= 3 ? ICON.check : ICON.target}<div><b>${ordinal(me.place)} place · ${pointsText(me.best.score)}</b><span>Your best of ${me.attempts} ${me.attempts === 1 ? 'attempt' : 'attempts'}, ${ringsText(me.best.rings)}. ${me.place <= 3 ? 'If it closed now, you’d take ' + fmtAmt(pays[me.place - 1]) + ' SOL.' + potGapText(me.best, p) : potGapText(me.best, p).trim() || 'Get into the top three to win a share.'}</span></div></div>` : '';
    const L = p.last;
    const last = L ? `<div class="pot-last"><span class="k">Last pot${L.theme ? ' · ' + esc(L.theme) : ''}</span><span>${L.refunded ? 'Every entry came back' : L.results.length ? L.results.map((r) => ordinal(r.place) + ' ' + esc(r.who) + ' · ' + pointsText(r.score) + ' · ' + fmtAmt(r.won) + ' SOL').join('<br>') : 'Nobody played it · ' + fmtAmt(L.rolled) + ' SOL rolled over'}${L.me ? (L.me.won > 0 ? '<br><b class="won">You came ' + ordinal(L.me.place) + ' and won ' + fmtAmt(L.me.won) + ' SOL</b>' : L.me.place ? '<br>You came ' + ordinal(L.me.place) : '') : ''}</span></div>` : '';
    return `<div class="pot-goal"><span class="pot-ic">${ICON.trophy}</span><div><b>${T ? T.name : 'Today’s course'}</b><span>${T ? T.blurb + '. ' : ''}${p.rings}\u00a0rings long</span></div></div>
      <div class="sp-card"><canvas class="sp-course" id="potCourse" aria-hidden="true"></canvas><div class="sp-cap">The first 16 rings of today’s course. It’s the same for everyone, all day.</div></div>
      <div class="sp-prize pot"><span class="k">In the pot</span><div class="big"><span class="num">${fmtAmt(p.pool)}</span><span class="unit">SOL</span></div></div>
      <div class="tiles places">${pays.map((v, i) => `<div><b>${tileAmt(v)}</b><span>${ordinal(i + 1)} · ${Math.round(p.places[i] * 100)}%</span></div>`).join('')}</div>
      ${play}
      ${mine}
      ${p.board.length ? `<div class="sec-h"><h3>Today’s board</h3><span class="sec-k">Points</span></div>${potBoard(p, 10)}` : '<div class="empty">Nobody has flown today’s course yet.</div>'}
      <div class="tiles"><div><b>${p.entrants}</b><span>Players</span></div><div><b>${p.attempts}</b><span>Attempts</span></div><div><b class="sm">${left > 0 ? leftTile(left) : 'Closing'}</b><span>Left</span></div></div>
      ${rulesHtml([
        ['swish', `Fly today’s course as often as you like. Each attempt costs ${nwSol(fmtBet(p.fee))} and goes into the pot.`],
        ['star', 'Your best attempt counts: the highest score, then the most rings.'],
        ['fire', 'A rim hit scores 1. A swish scores 2, and each swish in a row 1 more, up to 6.'],
        ['split', `At midnight UTC the best three split the pot: ${p.places.map((x) => Math.round(x * 100) + '%').join(', ')}.` + (p.carryIn > 0 ? ' This pot includes ' + fmtAmt(p.carryIn) + ' SOL rolled over.' : '')],
        ['rival', !p.simulated ? 'You race your own best flight as a pale ball.' : 'You race the leader’s best flight as a pale ball.'],
        ['clock', 'The board is live: everyone sees every score and place as the day goes on.'],
        ['cut', `The house keeps ${Math.round(p.rake * 100)}% of each entry.`]])}
      ${last}
      ${p.simulated ? `<div class="pot-demo"><p>Demo: the other players are simulated. They’re the game’s autopilot, from novice to pro, flying today’s course through the day.</p><button class="btn btn-plain" id="potClose">Close this pot now</button></div>` : ''}`;
  }
  // a pot attempt: the entry goes into the pot, and the leader's best flight (or your own, if you lead) flies beside you
  async function startPot() {
    if (!canStart()) return;
    Sound.unlock();
    run.busy = true;
    let r;
    try {
      r = await bank.pot.start();
      const others = (r.pot.marks || []).map(([rings, score]) => ({ rings, score })), me = r.pot.me && r.pot.me.best;
      if (me) { const i = others.findIndex((o) => o.rings === me.rings && o.score === me.score); if (i >= 0) others.splice(i, 1); } // race the others, not your own best
      Object.assign(run, { mode: 'pot', recipe: null, theme: r.theme, potSeed: r.seed, ghostOf: r.ghost, others, myBest: me || null, potFrom: (r.pot.me && r.pot.me.place) || 0, prize: 0, di: 0, bet: r.fee, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: '', clientSeed: '', nonce: 0, serverSeed: r.seed, levelSeed: r.seed, place: 0 }, RUN_FRESH);
      run.log = []; run.told = {}; run.share = '';
      potState = Object.assign(r.pot, { last: potState && potState.last });
    } catch (e) {
      run.busy = false;
      const el = nav.page === 'pot' ? $('potErr') : null;
      if (el && phase === 'lobby') el.textContent = e.message; else toast(e.message);
      if (phase === 'over') { backToLobby(); setTab('challenges'); }
      return;
    }
    run.busy = false;
    stats.runs++; stats.wagered = round9(stats.wagered + run.bet); saveAll();
    enterRun(r.missions);
  }
  // where this flight would place now, among everyone else's best; said out loud as it climbs into the top three
  function potPlace() { return POTS.placeOf({ rings: run.hoops, score: run.score }, run.others || []); }
  // the live board is open (fun round 61): the HUD says your place and the points to the next place up
  function potChaseText(pl) {
    // a flight still behind your own best can't move you on the board: it races your best first (fun round 65)
    if (run.myBest && run.score <= run.myBest.score) return (run.myBest.score - run.score + 1) + ' to your best';
    const c = pl > 1 ? POTS.chase({ rings: run.hoops, score: run.score }, run.others || []) : null;
    return c ? ordinal(pl) + ' · ' + c.points + ' to ' + ordinal(c.place) : ordinal(pl) + ' place';
  }
  const potTop = () => (run.others || []).reduce((a, o) => Math.max(a, o.score), -1);
  // the HUD before the first ring: the leader's score, or yours when you lead (fun round 65: it showed the runner-up's
  // score as the leader's when the leader was you, since your own best isn't among the others)
  function potLeadText() {
    const top = potTop(), mine = run.myBest ? run.myBest.score : -1;
    if (mine >= 0 && mine >= top) return 'You lead · ' + pointsText(mine);
    return top >= 0 ? 'Leader: ' + pointsText(top) : run.ghostOf ? pointsText(run.ghostOf.score) + ' to beat' : 'First on the board';
  }
  // before the first tap: the leader's score to beat, or your own best when you lead
  function potPrompt() {
    const top = potTop(), mine = run.myBest ? run.myBest.score : -1;
    if (top > mine) return 'The leader has ' + pointsText(top) + '. Beat it.';
    if (run.myBest) return 'You lead with ' + pointsText(mine) + '. Beat your best.';
    return 'Nobody has flown it yet. Set the mark.';
  }
  function potLive() {
    const pl = potPlace();
    if (pl < run.place || !run.place) {
      if (run.place && pl <= 3 && !run.told['pl' + pl]) { run.told['pl' + pl] = 1; notice('n-pot', ICON.trophy, pl === 1 ? 'In the lead' : 'Into ' + ordinal(pl) + ' place', pl === 1 ? 'Best flight on today’s course so far' : 'In the money if it holds', true); }
      run.place = pl;
    }
    const b = run.myBest;
    if (b && !run.told.pb && run.score > b.score) { run.told.pb = 1; notice('n-pot', ICON.check, 'New best', 'Past your best of ' + pointsText(b.score), true); }
    setPot();
  }
  // the attempt is over: the bank replays it and says whether it's the player's best and where it stands
  function potFinish(how, kind) {
    phase = 'over';
    clearCallouts(); clearNotices();
    if (how === 'clear') {
      hideStreak();
      if (!REDUCED) view.shake = Math.max(view.shake, 2);
      greenLight(); Sound.checkpoint(); buzz([12, 40, 12]);
      ball.glide = null; ball.fall = { vx: Math.max(120, run.st.ball.vx), vy: -240, hover: true, t: 0 };
    }
    bank.pot.finish(run.taps.slice()).then((r) => {
      potState = Object.assign(r.pot, { last: potState && potState.last });
      run.serverSeed = r.serverSeed || run.potSeed;
      recordPot(r);
      const you = r.you, best = r.best, wait = bustWait(), top = r.place && r.place <= 3;
      const sub = r.late ? 'The pot had closed before this flight came in' : r.voided === 'copy' ? 'This flight repeats another player’s, so it doesn’t count' : r.voided ? 'This flight came in too fast or too slow to count' : potSub(r, you, best);
      const title = r.improved && (you.score > 0 || run.myBest) ? (r.place === 1 ? 'In the lead' : 'New best') : how === 'clear' ? 'Course cleared' : BUST_TITLES[kind] || 'Missed';
      const beat = !top && r.improved && run.myBest && you.score > run.myBest.score; // a new best outside the top three gets a smaller cheer
      if (r.improved && top) { confetti(ball.x, ball.y - 30, 40); winFx(0.8); } else if (beat) { confetti(ball.x, ball.y - 30, 18); winFx(0.4); }
      setTimeout(() => showResult(title, String(you.score), r.improved && top ? 'win' : '', sub), r.improved && top || beat ? 700 : wait);
    }).catch(netFail);
  }
  // the result line: where your best stands on the live board and the points to the next place up (fun round 61)
  const POT_CLOSE = 5;
  function potSub(r, you, best) {
    if (!r.place || !best) return '';
    const marks = ((r.pot && r.pot.marks) || []).map(([rings, score]) => ({ rings, score })), c = r.place > 1 ? POTS.chase(best, marks) : null;
    // a flight that ends within a few points of first or of the paying places says how close it came (fun round 62)
    const t3 = r.place > 3 ? potTop3Gap(best, marks) : 0;
    const gap = t3 && t3 <= POT_CLOSE ? pointsText(t3) + ' short of the top three' : c && c.points <= POT_CLOSE && c.place <= 3 ? pointsText(c.points) + ' short of ' + ordinal(c.place) : c ? pointsText(c.points) + ' to ' + ordinal(c.place) : '';
    // how many places a new best climbed since the attempt began (fun round 64)
    const up = run.potFrom > r.place ? ', up ' + (run.potFrom - r.place) : '';
    if (r.improved) return r.place === 1 ? '1st place on today’s board' + (up ? up : ' · ' + ringsText(you.rings)) : ordinal(r.place) + ' place' + up + (gap ? ' · ' + gap : '');
    return r.place === 1 ? 'Your best of ' + pointsText(best.score) + ' still leads' : 'Your best is ' + ordinal(r.place) + (gap ? ' · ' + gap : '');
  }
  function recordPot(r) {
    stats.hoops += run.hoops; stats.swishes += run.swishes; noteWeek();
    stats.history.unshift({ t: Date.now(), kind: 'pot', theme: run.theme, di: 0, bet: run.bet, payout: 0, level: 1, mult: 0, result: r.improved ? 'best' : 'done', rings: r.you.rings, score: r.you.score, place: r.place, seedHash: '', serverSeed: run.serverSeed, clientSeed: '', nonce: 0 });
    stats.history.length = Math.min(stats.history.length, 30);
    // XP for the points, as in a special; the pot doesn't count toward missions or trophies (its entry counts as play)
    const before = lvlOf(profile.xp), steps = LV.stepsOf(profile.xp), xp = LV.specialXp(run.score, false);
    profile.tot.swish += run.swishes; bumpStreak(run.best); profile.xp += xp;
    if (LV.stepsOf(profile.xp) > steps) bank.rakeback.levelUp();
    run.prog = { xp, runXp: xp, before, after: lvlOf(profile.xp), newBest: false, prevBest: 0, achs: [], dailies: [], weeklies: [], careers: [], chapter: null, unlocks: grantUnlocks(), paid: [] };
    saveAll(); setBalance();
  }

  // ---------------------------------------------------------------- Daily Dunk and challenge links: free score courses
  // (ideas prototype) One free course a UTC day, the same for everyone: the duel's escalating course from the day's
  // seed, so it ends everyone. The first try of the day counts and keeps a day streak; later tries are free and change
  // nothing. Nothing is bet, paid or earned here (no SOL, XP, missions, trophies, rakeback or stats). A result can be
  // shared as a link that carries the course's seed, the player card's name and the flight's taps: whoever opens it flies
  // the same course for free with that flight beside them as a ghost. The ghost's points come from replaying its taps
  // here, never from the link's word, so a link can't claim a score its taps don't fly.
  const DD_EPOCH = Date.UTC(2026, 11, 1), DD_RE = /^dailydunk\|(\d{4}-\d\d-\d\d)$/;
  const ddDay = (t) => new Date(t == null ? Date.now() : t).toISOString().slice(0, 10);
  const ddNum = (day) => Math.floor((Date.parse(day + 'T00:00:00Z') - DD_EPOCH) / 864e5) + 1;
  const ddSeed = (day) => 'dailydunk|' + day;
  const ddPrev = (day) => ddDay(Date.parse(day + 'T00:00:00Z') - 864e5);
  // a saved Daily Dunk record, made safe to use: a damaged or hand-edited save can't stop the game from opening or
  // Challenges from drawing (fields of the wrong kind go back to empty; fields it doesn't know are kept)
  function dunkClean(v) {
    const o = v && typeof v === 'object' && !Array.isArray(v) ? v : {}, obj = (x) => x && typeof x === 'object' && !Array.isArray(x);
    const n = (x) => (typeof x === 'number' && isFinite(x) && x >= 0 ? Math.floor(x) : 0), day = (x) => typeof x === 'string' && /^\d{4}-\d\d-\d\d$/.test(x);
    const map = (x, ok) => { const r = {}; if (obj(x)) for (const k of Object.keys(x)) if (day(k) && ok(x[k])) r[k] = x[k]; return r; };
    for (const k of ['day', 'last', 'saved']) if (!day(o[k])) o[k] = '';
    for (const k of ['streak', 'best', 'days', 'top']) o[k] = n(o[k]);
    const m = o.mine;
    if (obj(m) && typeof m.score === 'number' && isFinite(m.score)) {
      for (const k of ['score', 'rings', 'swishes', 'best']) m[k] = n(m[k]);
      if (!Array.isArray(m.taps) || !m.taps.every((t, i) => Number.isInteger(t) && t >= 0 && (!i || t > m.taps[i - 1]))) m.taps = [];
      if (typeof m.log !== 'string') m.log = '';
    } else o.mine = null;
    if ('hist' in o) o.hist = map(o.hist, (x) => typeof x === 'number' && isFinite(x));
    if ('mh' in o) o.mh = map(o.mh, (x) => x === 'bronze' || x === 'silver' || x === 'gold');
    if ('medals' in o) { const md = {}; if (obj(o.medals)) for (const k of ['bronze', 'silver', 'gold']) if (n(o.medals[k])) md[k] = n(o.medals[k]); o.medals = md; }
    if ('swRec' in o) o.swRec = obj(o.swRec) && day(o.swRec.day) && n(o.swRec.best) > 0 ? { day: o.swRec.day, best: n(o.swRec.best) } : null;
    if ('sw' in o) o.sw = obj(o.sw) && day(o.sw.day) ? Object.assign({ day: o.sw.day, best: n(o.sw.best) }, Array.isArray(o.sw.taps) && o.sw.taps.length <= 4000 && o.sw.taps.every((x) => Number.isInteger(x) && x >= 0) ? { taps: o.sw.taps.slice() } : {}) : null;
    if ('prev' in o) o.prev = obj(o.prev) && day(o.prev.day) && Array.isArray(o.prev.taps) && o.prev.taps.length <= 4000 && o.prev.taps.every((t, i) => Number.isInteger(t) && t >= 0 && (!i || t > o.prev.taps[i - 1])) ? { day: o.prev.day, score: n(o.prev.score), rings: n(o.prev.rings), taps: o.prev.taps.slice() } : null;
    // the best day's strip names its day, so it has to be a real day up to today (an edited Feb 30 read "Mar 2", a month 13 "Invalid Date")
    if ('bo' in o) o.bo = obj(o.bo) && day(o.bo.day) && ddDay(Date.parse(o.bo.day + 'T12:00:00Z') || 0) === o.bo.day && o.bo.day <= ddDay() && n(o.bo.score) > 0 && typeof o.bo.o === 'string' && /^[SFNRX]{1,200}$/.test(o.bo.o) ? { day: o.bo.day, score: n(o.bo.score), o: o.bo.o } : null;
    if ('ends' in o) o.ends = obj(o.ends) && day(o.ends.day) && n(o.ends.t) > 0 && obj(o.ends.r) ? { day: o.ends.day, t: n(o.ends.t), r: Object.fromEntries(Object.entries(o.ends.r).filter(([k, v]) => /^\d{1,3}$/.test(k) && n(v) > 0).map(([k, v]) => [k, n(v)])) } : null;
    if ('medal' in o && !(obj(o.medal) && day(o.medal.day) && typeof o.medal.m === 'string')) o.medal = null;
    if ('rivals' in o) o.rivals = obj(o.rivals) && day(o.rivals.day) && Array.isArray(o.rivals.list)
      ? { day: o.rivals.day, list: o.rivals.list.filter((r) => obj(r) && typeof r.name === 'string').map((r) => Object.assign({ name: r.name.slice(0, 40), score: n(r.score), mine: n(r.mine) }, Number.isInteger(r.rings) && r.rings >= 0 ? { rings: r.rings } : {})).slice(-8) } : null;
    return o;
  }
  const dunk = Object.assign({ day: '', mine: null, streak: 0, last: '', best: 0, days: 0, top: 0, saved: '' }, dunkClean(store.get('dunk', null)));
  if (dunk.streak > (dunk.top || 0)) dunk.top = dunk.streak;
  if (!dunk.hist) { // the days played, by score: filled in from the streak for saves made before it was kept
    dunk.hist = {};
    if (dunk.last) { let d = dunk.last; for (let i = 0; i < Math.min(dunk.streak, 14); i++) { dunk.hist[d] = 0; d = ddPrev(d); } }
    if (dunk.day && dunk.mine) dunk.hist[dunk.day] = dunk.mine.score;
  }
  let dunkBeat = null; // a challenge from a link: { seed, day, name, taps, flight }
  const dunkSave = () => store.set('dunk', dunk);
  // another tab may have flown today's counted try since this one loaded: take its saved state (never go backwards)
  const dunkLoad = (v) => { if (v && typeof v === 'object' && !Array.isArray(v)) { v = dunkClean(v); if (v.days >= (dunk.days || 0)) Object.assign(dunk, v); } };
  // Yesterday's course, flown again for free: yesterday's own counted try (kept as dunk.mine until today's is counted,
  // then as dunk.prev) flies beside it as a ghost, and the score it set that day is the one to beat; nothing counts
  // a day of the last week, before today, whose course can be flown again (true means yesterday), else null
  const dunkPastDay = (d) => { const t = ddDay(), day = d === true ? ddPrev(t) : typeof d === 'string' && /^\d{4}-\d\d-\d\d$/.test(d) ? d : null; return day && day < t && ddNum(t) - ddNum(day) <= 6 ? day : null; };
  const dunkDayName = (d) => (d === ddPrev(ddDay()) ? 'Yesterday' : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(d + 'T12:00:00Z').getUTCDay()]);
  function dunkYdayTry() {
    const yd = ddPrev(ddDay()), m = dunk.day === yd ? dunk.mine : dunk.prev && dunk.prev.day === yd ? dunk.prev : null;
    return m && Array.isArray(m.taps) && m.taps.length ? { name: 'Your try', mine: true, yday: true, taps: m.taps, rings: m.rings, score: m.score } : null;
  }
  function dunkToday() { const d = ddDay(); return { day: d, n: ddNum(d), mine: dunk.day === d ? dunk.mine : null }; }
  // The streak saver: one missed day a week doesn't break a streak. It's ready again 7 days after it was last used.
  const saverReady = (day) => !dunk.saved || ddNum(day) - ddNum(dunk.saved) >= 7;
  const dunkStreak = () => {
    const d = ddDay();
    if (dunk.last === d || dunk.last === ddPrev(d)) return dunk.streak;
    return dunk.last === ddPrev(ddPrev(d)) && saverReady(d) ? dunk.streak : 0; // one missed day, still savable today
  };
  // a streak of two days or more that ends tonight unless today's Dunk is flown
  const dunkAtRisk = () => { const t = dunkToday(); return !t.mine && dunk.last !== t.day && dunkStreak() >= 2; };
  // the next streak reward not owned yet
  const dunkNextReward = () => UNLOCKS.filter((u) => u.dd && !isOwned(u.t, u.id)).sort((a, b) => a.dd - b.dd)[0] || null;
  // a challenge as a short code: the taps as gaps in base 36
  function dunkPack(seed, taps, name) {
    let p = 0;
    const t = taps.map((x) => { const d = x - p; p = x; return d.toString(36); }).join('.');
    const j = JSON.stringify({ v: 1, s: seed, n: String(name || '').slice(0, 16), t });
    return btoa(unescape(encodeURIComponent(j))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  // a name from someone else's link: no control characters, no < or >, and no characters that reorder or hide text
  // (right-to-left overrides and the like), which could make a name read as part of the line around it (security round 158)
  const friendName = (n) => String(n || '').replace(/[\u0000-\u001f\u007f-\u009f<>\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '').trim().slice(0, 16) || 'A friend';
  function dunkUnpack(code) {
    try {
      if (code.length > 8000) return null;
      const j = JSON.parse(decodeURIComponent(escape(atob(code.replace(/-/g, '+').replace(/_/g, '/')))));
      if (!j || j.v !== 1 || typeof j.s !== 'string' || typeof j.t !== 'string') return null;
      const m = DD_RE.exec(j.s);
      if (!m || !(ddNum(m[1]) >= 1) || m[1] > ddDay()) return null; // a Daily Dunk that has opened
      const def = DU.generate(j.s), taps = [];
      let p = 0;
      for (const x of j.t ? j.t.split('.') : []) {
        if (!/^[0-9a-z]{1,4}$/.test(x)) return null;
        const d = parseInt(x, 36);
        if (taps.length && d === 0) return null; // one tap a tick
        p += d; if (p > def.maxTicks) return null;
        taps.push(p);
      }
      const name = friendName(j.n);
      return { seed: j.s, day: m[1], name, taps, flight: DU.fly(def, taps) };
    } catch (e) { return null; }
  }
  function dunkFromHash() {
    const m = /[#&]beat=([A-Za-z0-9_-]+)/.exec(location.hash || '');
    if (!m) return;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* the link stays in the bar */ }
    const b = dunkUnpack(m[1]);
    if (!b) { toast('That challenge link didn’t work.'); return; }
    dunkBeat = b;
    if (phase === 'lobby') { closePage(true); setTab('challenges'); }
  }
  // the best Swish only run today (a free try where any rim hit ends it): kept for the day, on this device
  // the most swishes in a row in any Swish only on this device (today's best counts too, for saves made before it was kept)
  const dunkSwRec = () => { const r = dunk.swRec || null, t = dunk.sw && dunk.sw.best > 0 ? { day: dunk.sw.day, best: dunk.sw.best } : null; return r && (!t || r.best >= t.best) ? r : t; };
  const dunkSwBest = (day) => (dunk.sw && dunk.sw.day === day ? dunk.sw.best : 0);
  // today's best Swish only as a ghost: its own taps, checked to swish exactly that many in a row on today's course
  function dunkSwOwn(day) {
    const b = dunk.sw && dunk.sw.day === day && dunk.sw.best > 0 && Array.isArray(dunk.sw.taps) ? dunk.sw : null;
    if (!b || leadSwishes(DU.fly(DU.generate(ddSeed(day)), b.taps).outcomes) !== b.best) return null;
    return { name: 'Your best', taps: b.taps.slice(), lead: b.best, score: 0, swOnly: true, own: true };
  }
  function startDunk(beat, fell, pace, swish, watch, yday) {
    if (run.busy || (phase !== 'lobby' && phase !== 'over')) return;
    Sound.unlock();
    dunkLoad(store.get('dunk', null));
    const bt = store.get('beat', null);
    if (!(bt && bt.id !== TAB && Date.now() - bt.t < 2500)) { const dk = dunkRecover(); if (dk) { toast('Your last Daily Dunk #' + dk.n + ' try counts: ' + pointsText(dk.score)); renderChallenges(true); return; } } // a try cut off when no other tab was flying
    if (yday) { beat = null; fell = pace = swish = watch = false; yday = dunkPastDay(yday); if (!yday) return; } // an earlier day's course: yesterday's, or the week's best day
    const fa = !beat && fell ? (fell === 'hard' ? dunkHardAt() : fell === 'gap' ? dunkGapAt() : dunkFellAt()) : null; // a free try that starts just past the last ring today's try passed, or just before the day's hardest ring
    const t = dunkToday(), seed = beat ? beat.seed : yday ? ddSeed(yday) : ddSeed(t.day), day = DD_RE.exec(seed)[1], counted = !fa && day === t.day && !t.mine;
    const sw = !beat && !fa && !pace && !!swish && !!t.mine; // after today's try: Swish only, a rim ends it
    const pc = !beat && !fa && pace && t.mine ? dunkPace(t.day) : null; // after today's try: a free race against the gold pace
    const wg = !beat && !fa && !pc && !sw && watch === 'gold' && t.mine ? dunkPace(t.day) : null; // after today's try: the gold pace flies by itself
    const wt = !beat && !fa && !pc && !sw && (wg ? true : watch === true && !!(t.mine && Array.isArray(t.mine.taps))); // after today's try: it flies again by itself
    const wsrc = wg || (wt ? t.mine : null);
    const side = wt && !wg && !(dunk.medal && dunk.medal.day === t.day && dunk.medal.m === 'gold') ? dunkPace(t.day) : null; // today's try flies again beside the gold pace, unless it earned gold itself
    // Swish only beside the autopilot's best Swish only flight; once today's best has passed it, beside that best instead
    const swa = sw ? dunkSwFlight(t.day) : null, swo = sw ? dunkSwOwn(t.day) : null;
    const swp = swo && (!swa || swo.lead > swa.lead) ? swo : swa, swLead = swp ? swp.lead : null;
    const gh = yday ? (yday === ddPrev(t.day) ? dunkYdayTry() : null) : sw ? swp : wg ? null : wt ? side : fa && fa.gap ? dunkPace(t.day) : beat ? { name: beat.name, taps: beat.taps, rings: beat.flight.rings, score: beat.flight.score } : pc ? pc
      : !counted && t.mine && t.mine.taps ? { name: 'Your try', mine: true, taps: t.mine.taps, rings: t.mine.rings, score: t.mine.score } : null;
    Object.assign(run, { mode: 'dunk', dk: { day, n: ddNum(day), counted, yday: yday || null, beat: beat || null, from: fa, pace: !!pc, sw, swFrom: sw ? dunkSwBest(t.day) : 0, swPace: swLead, swOwn: !!(swp && swp.own), watch: wt ? { score: wsrc.score, rings: wsrc.rings, gold: !!wg, side: side ? side.score : null } : null }, recipe: null, theme: null, ghostOf: gh, others: [], myBest: null, prize: 0, di: 0, bet: 0, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: '', clientSeed: '', nonce: 0, serverSeed: seed, levelSeed: seed, place: 0 }, RUN_FRESH);
    run.log = []; run.told = {}; run.share = '';
    if (wt) run.watch = { taps: wsrc.taps.slice(), i: 0, end: Infinity }; // the try's own taps on the same course: it goes exactly as it did
    enterRun(null);
  }
  // Where today's counted try went out: the ring it missed and the tick just after it passed the ring before, so a free
  // try can start there with the ball where it was (null when the try cleared the course or there is none)
  function dunkFellAt() {
    const t = dunkToday(), m = t.mine;
    if (!m || !Array.isArray(m.taps) || !(m.rings >= 1)) return null;
    const def = DU.generate(ddSeed(t.day));
    if (m.rings >= def.hoops.length) return null;
    const st = E.createState(def), taps = [];
    let i = 0;
    while (!st.done && st.outcomes.length < m.rings && st.tick <= def.maxTicks) { const tap = i < m.taps.length && m.taps[i] === st.tick; if (tap) { taps.push(st.tick); i++; } E.step(st, tap); }
    if (st.done || st.outcomes.length < m.rings) return null;
    return { ring: m.rings, tick: st.tick, taps };
  }
  // Today's hardest ring: the ring that ended the most of the day's autopilot flights (dunkOuts), and a way to get there,
  // flown by the strongest field flight that got past it, so a free try can start just before it (null until the field is
  // in, when no ring ended two or more, or when it is the ring today's try went out at, which "where you fell" covers)
  function dunkHardAt() {
    const t = dunkToday(), m = t.mine, def = DU.generate(ddSeed(t.day)), fo = dunkOuts(t.day, def.hoops.length), f = ddField;
    if (!m || !fo || fo.hard == null || (m.rings === fo.hard && m.rings < def.hoops.length) || !f.ks) return null;
    const h = fo.hard;
    if (f.hardAt && f.hardAt.ring === h) return f.hardAt;
    let i = -1;
    f.rings.forEach((r, j) => { if ((r < 0 || r > h) && (i < 0 || f.ks[j] > f.ks[i])) i = j; });
    if (i < 0) return null;
    const st = E.createState(def), bot = BOT.createBot(DD_SK[f.ks[i]], E.makeRng('ddbot|' + t.day + '|' + i)), taps = [];
    let tap = true;
    while (!st.done && st.outcomes.length < h) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); }
    if (st.done || st.outcomes.length < h) return null;
    return (f.hardAt = { ring: h, tick: st.tick, taps, hard: true });
  }
  // the free try from where you fell: the course is flown silently up to that tick with your own taps, then the ball is
  // yours (your counted try flies on beside you as the ghost). Display only: it counts for nothing.
  function dunkSkip() {
    const f = run.dk.from, st = run.st, log = run.log[run.log.length - 1];
    let i = 0;
    while (!st.done && st.tick < f.tick) { const tap = i < f.taps.length && f.taps[i] === st.tick; if (tap) i++; E.step(st, tap); }
    run.taps = f.taps.slice();
    for (const o of st.outcomes) {
      run.hoops++; run.streak = o === 'S' ? run.streak + 1 : 0;
      if (o === 'S') run.swishes++; else run.rims++;
      run.best = Math.max(run.best, run.streak); run.score += ringPoints(o, run.streak);
      log.push(o === 'S' ? (run.streak >= 5 ? 'N' : run.streak >= 3 ? 'F' : 'S') : 'R');
    }
    if (ghost) { const g = ghost; while (!g.st.done && g.st.tick < f.tick) { const tap = g.ti < g.taps.length && g.taps[g.ti] === g.st.tick; if (tap) g.ti++; E.step(g.st, tap); } g.x = g.px = g.st.ball.x; g.y = g.py = g.st.ball.y; }
    ball.glide = glideTo(view.offset + st.ball.x, st.ball.y, 0.9, 0, 0);
  }
  function dunkPrompt() {
    const g = run.ghostOf, k = run.dk;
    if (k.from && k.from.gap) return 'The gold pace pulled ahead most at ring ' + (k.from.ring + 1) + ' today. Fly it from here beside the pace, free.';
    if (k.from) return k.from.hard ? 'Ring ' + (k.from.ring + 1) + ' ended the most autopilot flights today. Fly it from here, free.' : 'Today’s try went out at ring ' + (k.from.ring + 1) + '. Fly it from here, free.';
    if (k.yday) { const ys = g ? g.score : (dunk.hist || {})[k.day]; return dunkDayName(k.day) + '’s course, free.' + (ys != null ? ' Your try that day: ' + pointsText(ys) + '.' + (g ? ' It flies beside you.' : '') : ' Nothing counts.'); }
    if (k.sw) { const top = dunkSwTop(k.day); return 'Swish only: one rim hit ends it.' + (k.swFrom ? ' Your best today: ' + k.swFrom + ' in a row.' : '') + (top ? ' The autopilot’s best: ' + top + '.' : '') + (k.swPace != null ? (k.swOwn ? ' Your best flies beside you.' : ' It flies beside you.') : ''); }
    if (g) return g.mine ? 'A free try. Today’s counted try: ' + pointsText(g.score) + '.' : g.name + ' scored ' + pointsText(g.score) + '. Beat it.' + (k.counted ? ' This is today’s try.' : '');
    return k.counted ? 'Today’s try counts from the first ring' : 'Daily Dunk #' + k.n + ' · free';
  }
  function dunkLive() {
    const g = run.ghostOf;
    if (run.dk.counted) store.set('dunkFly', { day: run.dk.day, seed: run.levelSeed, taps: run.taps.slice(), swishes: run.swishes, best: run.best });
    const fr = run.dk.from;
    if (run.dk.sw && !run.told.swTop) { const top = dunkSwTop(run.dk.day); if (top && run.swishes > top) { run.told.swTop = 1; notice('n-pot', ICON.star, 'Past the autopilot', 'Its best today: ' + top + ' in a row', true); } }
    if (run.dk.sw && !run.told.sw && run.dk.swFrom && run.swishes > run.dk.swFrom) { run.told.sw = 1; notice('n-pot', ICON.check, 'New swish best', 'Past ' + run.dk.swFrom + ' in a row', true); }
    if (fr && !run.told.fell && run.hoops > fr.ring) { run.told.fell = 1; notice('n-pot', ICON.check, fr.gap ? (run.st.outcomes[fr.ring] === 'S' ? 'Swished it this time' : 'Through ring ' + (fr.ring + 1)) : fr.hard ? 'Past today’s hardest' : 'Past where you fell', 'Ring ' + (fr.ring + 1) + ' done', true); }
    if (g && !run.dk.sw && !run.told.past && run.score > g.score) { run.told.past = 1; notice('n-pot', ICON.check, g.yday ? 'Past yesterday’s try' : g.mine ? 'Past today’s try' : 'Past ' + g.name, 'Beat ' + pointsText(g.score), true); }
    const pc = g || run.dk.sw || run.dk.watch || run.dk.yday ? null : dunkPct(run.dk.day, run.score), m = pc == null ? null : medalOf(pc);
    // a medal won mid-flight: the board's bars name it (one to three, drawSweep) and the crowd cheers
    if (m && run.told.medal !== m) { run.told.medal = m; const mi = MEDALS.findIndex(([k]) => k === m); sweep(mi + 1); boardSay(medalName(m)); cheer(0.32 + 0.14 * mi, 5); const nx = dunkNextMedal(run.dk.day, run.score); notice('n-pot', ICON.star, medalName(m), nx ? medalName(nx[0]) + ' at ' + pointsText(nx[1]) : 'Better than 9 in 10 of the autopilot’s flights', true); }
    setPot();
  }
  // today's counted try, kept: the streak (with its saver), the best, and the flight itself for the ghost
  function dunkCount(k, you, f) {
    const skip = dunk.last === ddPrev(ddPrev(k.day)) && dunk.streak > 0 && saverReady(k.day);
    if (skip) dunk.saved = k.day;
    dunk.streak = dunk.last === ddPrev(k.day) || skip ? dunk.streak + 1 : dunk.last === k.day ? dunk.streak : 1;
    dunk.top = Math.max(dunk.top || 0, dunk.streak); k.saved = skip;
    k.newBest = dunk.days > 0 && you.score > dunk.best;
    if (dunk.day && dunk.day !== k.day && dunk.mine && dunk.mine.taps && dunk.mine.taps.length) dunk.prev = { day: dunk.day, score: dunk.mine.score, rings: dunk.mine.rings, taps: dunk.mine.taps.slice() }; // the day before's try, for its course flown again
    dunk.last = k.day; dunk.day = k.day; dunk.days++; dunk.best = Math.max(dunk.best, you.score);
    dunk.hist[k.day] = you.score;
    // the medal needs the day's field; a try counted before it's ready (one a closed page cut off, counted at the
    // next boot) gets its medal once the field is in, so the medal kept matches the one the card shows
    const award = (pcm) => {
      k.medal = medalOf(pcm);
      if (k.medal) { dunk.medals = dunk.medals || {}; dunk.medals[k.medal] = (dunk.medals[k.medal] || 0) + 1; }
      dunk.medal = k.medal ? { day: k.day, m: k.medal } : null;
      dunk.mh = dunk.mh || {}; if (k.medal) dunk.mh[k.day] = k.medal;
    };
    const pcm = dunkPct(k.day, you.score); k.medal = null; dunk.medal = null;
    if (pcm != null) award(pcm);
    else dunkField(k.day).then(() => {
      dunkLoad(store.get('dunk', null));
      if (dunk.day !== k.day || !dunk.mine || dunk.mine.score !== you.score || (dunk.medal && dunk.medal.day === k.day)) return;
      const p = dunkPct(k.day, you.score);
      if (p != null) { award(p); dunkSave(); if (phase === 'lobby' && nav.tab === 'challenges') renderChallenges(true); }
    });
    dunk.mh = dunk.mh || {};
    for (const d of Object.keys(dunk.mh)) if (ddNum(k.day) - ddNum(d) > 34) delete dunk.mh[d];
    for (const d of Object.keys(dunk.hist)) if (ddNum(k.day) - ddNum(d) > 34) delete dunk.hist[d];
    dunk.mine = { score: you.score, rings: you.rings, swishes: f.swishes || 0, best: f.best || 0, taps: f.taps, log: f.log || '' };
    if (you.score > 0 && you.score >= dunk.best && /^[SFNRX]{1,200}$/.test(f.log || '')) dunk.bo = { day: k.day, score: you.score, o: f.log }; // the best day's rings as they went, for Stats' strip (a tie keeps the newer)
    dunkSave();
    const got = grantUnlocks();
    if (got.length) { saveAll(); setTimeout(() => toast('New in the Locker: ' + got.map(itemName).join(', ')), 1400); }
  }
  // A counted try that has reached a ring is kept as it flies, so closing the page can't take it back for a fresh
  // one: the next boot counts it as flown so far, the way an abandoned duel or pot counts as flown.
  function dunkRecover() {
    const f = store.get('dunkFly', null);
    store.set('dunkFly', null);
    try {
      if (!f || typeof f.seed !== 'string' || !Array.isArray(f.taps)) return null;
      const m = DD_RE.exec(f.seed);
      if (!m || m[1] !== f.day || (dunk.day === f.day && dunk.mine)) return null; // already counted
      const def = DU.generate(f.seed), taps = [];
      for (const x of f.taps) { if (!Number.isInteger(x) || x < 0 || x > def.maxTicks || (taps.length && x <= taps[taps.length - 1])) return null; taps.push(x); }
      const you = DU.fly(def, taps);
      if (!(you.rings >= 1)) return null; // a warm-up: nothing counted yet
      const k = { day: f.day, n: ddNum(f.day) };
      dunkCount(k, you, { swishes: f.swishes, best: f.best, taps });
      return { n: k.n, score: you.score, streak: dunk.streak };
    } catch (e) { return null; }
  }
  function dunkFinish(how, kind) {
    phase = 'over';
    store.set('dunkFly', null);
    clearCallouts(); clearNotices();
    if (how === 'clear') {
      hideStreak();
      if (!REDUCED) view.shake = Math.max(view.shake, 2);
      greenLight(); Sound.checkpoint(); buzz([12, 40, 12]);
      ball.glide = null; ball.fall = { vx: Math.max(120, run.st.ball.vx), vy: -240, hover: true, t: 0 };
    }
    const k = run.dk, g = run.ghostOf, you = DU.fly(DU.generate(run.levelSeed), run.taps.slice());
    run.prog = null;
    if (k.sw) { // Swish only: the swishes in a row before a rim hit or a miss; nothing counts but today's best on this device
      const n = run.swishes, prev = k.swFrom, up = n > prev;
      const rec = dunkSwRec(), ever = n > 0 && rec && rec.day !== k.day && n > rec.best; // past every earlier day's best too
      if (up) { dunkLoad(store.get('dunk', null)); if (n > dunkSwBest(k.day)) { const r0 = dunkSwRec(); if (!r0 || n > r0.best) dunk.swRec = { day: k.day, best: n }; dunk.sw = { day: k.day, best: n, taps: run.taps.slice() }; dunkSave(); } }
      const title = how === 'clear' ? 'Every ring a swish' : ever ? 'Your best ever' : up && prev ? 'New swish best' : kind === 'rimhit' ? 'Rim hit' : BUST_TITLES[kind] || 'Missed';
      const cls = how === 'clear' || ever || (up && prev) ? 'win' : '';
      const cnt = n === 1 ? '1 swish in a row' : n ? n + ' swishes in a row' : 'no swish this time';
      const top = dunkSwTop(k.day), sub = 'Swish only · free · ' + cnt + (up ? (ever ? ', your best ever' : prev ? ', up from ' + prev : ', your best today') : prev ? ' · your best today: ' + prev : '') + (top ? (n > top ? ' · past the autopilot’s best, ' + top : ' · the autopilot’s best: ' + top) : '');
      if (cls) { confetti(ball.x, ball.y - 30, 40); winFx(0.8); }
      const pl = k.swPace; // the autopilot's best Swish only beside it: where its run of swishes ended, against yours
      const tip = pl == null ? '' : k.swOwn ? (n > pl ? 'You passed your best: it ended at ring ' + (pl + 1) + '.' : n === pl ? 'Level with your best: it ended at ring ' + (pl + 1) + ' too.' : 'Your best ran to ring ' + (pl + 1) + ', ' + (pl - n === 1 ? 'one ring' : (pl - n) + ' rings') + ' past this one.') : n > pl ? 'You out-swished the autopilot: its best run ended at ring ' + (pl + 1) + '.' : n === pl ? 'Level with the autopilot: its best run ended at ring ' + (pl + 1) + ' too.' : 'The autopilot’s best run ended at ring ' + (pl + 1) + ', ' + (pl - n === 1 ? 'one ring' : (pl - n) + ' rings') + ' past yours.';
      setTimeout(() => { showResult(title, String(n), cls, sub); if (tip) $('resTip').textContent = tip; }, cls ? 700 : REDUCED ? 200 : 650);
      return;
    }
    if (k.watch) { // the replay of today's try: it scores what the try did, and nothing counts
      const title = k.watch.gold ? 'The gold pace' : how === 'clear' ? 'Course cleared' : 'Today’s try, again';
      const sub = (k.watch.gold ? 'The autopilot’s cheapest gold flight today · ' : 'A replay · ') + ringsText(you.rings) + (how === 'clear' ? ', the whole course' : ' · it went out at ring ' + (you.rings + 1)) + (k.watch.side != null ? ' · the gold pace: ' + pointsText(k.watch.side) : '') + ' · nothing counts';
      const gap = k.watch.side != null ? paceGap(you.outcomes, dunkPace(k.day)) : '';
      setTimeout(() => { showResult(title, String(you.score), '', sub); if (gap) $('resTip').textContent = gap; }, REDUCED ? 200 : 650);
      return;
    }
    if (k.counted) { // another tab counted today's try while this flight was in the air: this one is a free try
      dunkLoad(store.get('dunk', null));
      if (dunk.day === k.day && dunk.mine) k.counted = false;
    }
    // a try that ends before the first ring is a warm-up: today's try counts only once the ball reaches a ring
    const warm = k.counted && you.rings === 0 && how !== 'clear';
    if (warm) { k.warm = true; setTimeout(() => showResult('Warm-up', '0', '', 'Today’s try counts once you reach the first ring'), REDUCED ? 200 : 650); return; }
    if (k.counted) dunkCount(k, you, { swishes: run.swishes, best: run.best, taps: run.taps.slice(), log: (run.log[0] || []).join('') });
    let title = how === 'clear' ? 'Course cleared' : k.counted ? 'Daily Dunk #' + k.n : BUST_TITLES[kind] || 'Missed', cls = '', sub = k.counted ? 'Today’s try' : 'A free try';
    if (g && !g.mine) {
      if (k.beat) dunkRival(g.name, g.score, you.score, k.day, g.rings);
      if (k.beat && Array.isArray(g.taps)) { const th = DU.fly(DU.generate(run.levelSeed), g.taps); k.race = { name: g.name, me: you.outcomes.join(''), them: th.outcomes.join(''), meOut: !you.cleared, themOut: !th.cleared }; } // both flights ring by ring, for the result card
      const d = you.score - g.score;
      title = d > 0 ? 'You beat ' + g.name : d === 0 ? 'Level with ' + g.name : g.name + ' wins this one';
      cls = d > 0 ? 'win' : ''; sub = 'You ' + pointsText(you.score) + ' · ' + g.name + ' ' + pointsText(g.score);
    } else if (g) sub = 'A free try · today’s counted try: ' + pointsText(g.score);
    if (k.yday) { // yesterday's course: against the score yesterday's try set
      const ys = g ? g.score : (dunk.hist || {})[k.day], d = ys == null ? null : you.score - ys;
      if (d != null && d > 0 && how !== 'clear') title = 'Past yesterday’s try';
      cls = d != null && d > 0 ? 'win' : '';
      sub = dunkDayName(k.day) + '’s course · free · ' + (ys == null ? 'nothing counts' : 'your try that day: ' + pointsText(ys) + (d > 0 ? ', beaten by ' + pointsText(d) : d === 0 ? ', level with it' : ''));
    }
    if (k.pace) sub = 'A free race · ' + sub + (you.score >= g.score ? ' · as good as gold today' : ''); // the pace is the day's lowest gold score, so a tie is gold too
    if (k.from && k.from.gap) { const past = you.rings > k.from.ring, sw2 = past && you.outcomes[k.from.ring] === 'S'; title = how === 'clear' ? 'Course cleared' : sw2 ? 'Swished it this time' : past ? 'Through ring ' + (k.from.ring + 1) : BUST_TITLES[kind] || 'Missed'; cls = past ? 'win' : ''; sub = 'Free practice from ring ' + (k.from.ring + 1) + ', where the pace pulled ahead' + (past ? ' · ' + ringsText(you.rings - k.from.ring) + ' from there' : '') + ' · nothing counts'; }
    else if (k.from) { const past = you.rings > k.from.ring, hd = k.from.hard; title = how === 'clear' ? 'Course cleared' : past ? (hd ? 'Past the hardest ring' : 'Past where you fell') : BUST_TITLES[kind] || 'Missed'; cls = past ? 'win' : ''; sub = 'Free practice from ring ' + (k.from.ring + 1) + (hd ? ', today’s hardest' : '') + (past ? ' · ' + ringsText(you.rings - k.from.ring) + (hd ? ' past it' : ' further than today’s try') : ' · nothing counts'); }
    const pc = dunkPct(k.day, you.score);
    const gp = !k.race && !k.yday && !k.from && k.day === ddDay() && (k.counted || k.pace) && k.medal !== 'gold' ? (k.pace && g && Array.isArray(g.taps) ? g : dunkPace(k.day)) : null; // today's try, or a race against the gold pace: both flights ring by ring
    if (gp) { const th = DU.fly(DU.generate(run.levelSeed), gp.taps), gr = paceGapRing(you.outcomes, gp); k.race = { name: 'Gold pace', pace: true, me: you.outcomes.join(''), them: th.outcomes.join(''), meOut: !you.cleared, themOut: !th.cleared, gap: gr ? gr.ring : 0 }; }
    const outs = how !== 'clear' && k.day === ddDay() ? dunkEnd(k.day, you.rings + 1) : null; // where today's tries go out: once 3 have at this ring, the result says so
    if (outs) setTimeout(() => { const t = $('resTip'); if (t) t.textContent = 'Ring ' + outs.ring + ' has ended ' + outs.n + ' of your ' + outs.t + ' tries today.' + (t.textContent ? ' ' + t.textContent : ''); }, (cls ? 700 : REDUCED ? 200 : 650) + 50);
    if (k.counted) sub = (k.newBest ? 'Your best yet · ' : '') + sub + ' · ' + (dunk.streak > 1 ? dunk.streak + '-day streak' : 'day 1 of your streak') + (k.saved ? ', kept by your streak saver' : '') + ' · ' + (pc != null ? (k.medal ? medalName(k.medal) + ' medal, ' : '') + pctText(pc) : 'share it to challenge a friend');
    if (cls) { confetti(ball.x, ball.y - 30, 40); winFx(0.8); }
    setTimeout(() => showResult(title, String(you.score), cls, sub), cls ? 700 : REDUCED ? 200 : 650);
  }
  // today's Daily Dunk tries that went out, by the ring they went out at (on this device; display only)
  function dunkEnd(day, ring) {
    dunkLoad(store.get('dunk', null));
    const e = dunk.ends && dunk.ends.day === day ? dunk.ends : { day, t: 0, r: {} };
    e.t++; e.r[ring] = (e.r[ring] || 0) + 1; dunk.ends = e; dunkSave();
    return e.r[ring] >= 3 ? { ring, n: e.r[ring], t: e.t } : null;
  }
  // vs: the friend whose link this flight raced, so the share goes back to them as a reply
  function dunkLines(day, score, rings, log, taps, vs) {
    const st = day === ddDay() ? dunkStreak() : 0, link = shareBase() + '#beat=' + dunkPack(ddSeed(day), taps, playerName());
    const pc = dunkPct(day, score), md = pc == null ? null : medalOf(pc);
    const head = vs ? 'I flew your Daily Dunk #' + ddNum(day) + ': ' + pointsText(score) + ' to your ' + vs.score : pointsText(score) + ' · ' + ringsText(rings) + (md ? ' · ' + medalName(md) + ' medal' : '') + (st > 1 ? ' · ' + st + '-day streak' : '');
    return ['SOL DUNK · Daily Dunk #' + ddNum(day), head, log.map((o) => SHARE_EM[o] || '').join(''),
      (vs ? (score > vs.score ? 'Your move: ' : 'Watch me fly it: ') : 'Beat my score: ') + link].join('\n');
  }
  // Swish only's share: the count as text (no link to race: a swish-only go isn't a flight anyone else can fly against)
  function dunkSwShareText(n) {
    const day = run.dk.day, top = dunkSwTop(day);
    return ['SOL DUNK · Daily Dunk #' + ddNum(day) + ' · Swish only', (n === 1 ? '1 swish in a row' : n + ' swishes in a row') + (top ? (n > top ? ' · past the autopilot’s best, ' + top : ' · the autopilot’s best: ' + top) : ''),
      SHARE_EM.S.repeat(Math.min(n, 30)) + (n > 30 ? ' +' + (n - 30) : ''), 'A rim ends it. Fly today’s course: ' + shareBase()].join('\n');
  }
  const dunkShareText = (score) => { const g = run.ghostOf; return dunkLines(run.dk.day, score, run.hoops, run.log[0] || [], run.taps, run.dk.beat && g && !g.mine ? { score: g.score } : null); };
  // rivals: the friends whose links you raced today, with their score and your best against them (kept on this device)
  const dunkRivals = () => (dunk.rivals && dunk.rivals.day === ddDay() ? dunk.rivals.list : []);
  function dunkRival(name, theirs, mine, day, rings) {
    if (!dunk.rivals || dunk.rivals.day !== day) dunk.rivals = { day, list: [] };
    const L = dunk.rivals.list, key = String(name).toLowerCase(), r = L.find((x) => x.name.toLowerCase() === key), rg = Number.isInteger(rings) && rings >= 0 ? { rings } : {};
    if (r) { if (theirs >= r.score) Object.assign(r, rg); r.score = Math.max(r.score, theirs); r.mine = Math.max(r.mine, mine); } else L.push(Object.assign({ name, score: theirs, mine }, rg)); // their rings go with their best flight
    if (L.length > 8) L.splice(0, L.length - 8);
    dunkSave();
  }
  // the last seven days, oldest first: a lit segment for each day with a counted try
  // The day's field: the autopilot flies today's course 40 times, at the mix of skills the pot's field uses, so a
  // score means something before any friend has flown it. Same for everyone on the day, worked out once, in steps.
  let ddField = null;
  function dunkField(day) {
    if (ddField && ddField.day === day) return ddField.p;
    const p = (async () => {
      const r = E.makeRng('ddfield|' + day), def = DU.generate(ddSeed(day)), WT = [0.2, 0.3, 0.3, 0.15, 0.05], out = [], ks = [], rs = [], lead = [];
      // in small steps between frames, starting after the call: run in one go on the tab's first open, five flights took
      // ~30 ms there and each later five another ~30 ms, while the tab's blocks were rising in (the result is the same)
      const gap = () => new Promise((res) => (window.requestIdleCallback ? requestIdleCallback(() => res(), { timeout: 250 }) : setTimeout(res, 16)));
      for (let i = 0; i < 40; i++) {
        if (i % 2 === 0) await gap();
        let u = r(), k = 0;
        while (k < 4 && u > WT[k]) { u -= WT[k]; k++; }
        ks.push(k);
        const st = E.createState(def), bot = BOT.createBot(DD_SK[k], E.makeRng('ddbot|' + day + '|' + i));
        let tap = true;
        while (!st.done) { E.step(st, tap); tap = BOT.decide(bot, st); }
        out.push(DU.score(st.outcomes)); rs.push(st.result === 'clear' ? -1 : st.outcomes.length);
        let n = 0; while (n < st.outcomes.length && st.outcomes[n] === 'S') n++; lead.push(n); // its Swish only: the swishes in a row from ring 1
      }
      ddField.list = out; ddField.ks = ks; ddField.rings = rs; ddField.lead = lead;
      if (phase === 'lobby' && nav.tab === 'challenges' && !nav.page) renderChallenges(true);
      return out;
    })();
    ddField = { day, p, list: null };
    return p;
  }
  const DD_SK = ['novice', 'casual', 'average', 'good', 'pro'];
  // the streak to beat in Swish only: the most swishes in a row from ring 1 among the day's autopilot flights (null until the field is in)
  const dunkSwTop = (day) => (ddField && ddField.day === day && ddField.lead ? Math.max(0, ...ddField.lead) : null);
  // Ring by ring: how many of the day's autopilot flights went out at each ring (cleared flights count nowhere), and the
  // ring that ended the most of them (the first such, and only once it ended two or more), or null until the field is in
  function dunkOuts(day, N) {
    const f = ddField && ddField.day === day ? ddField : null;
    if (!f || !f.rings) return null;
    const outs = new Array(N).fill(0);
    for (const r of f.rings) if (r >= 0 && r < N) outs[r]++;
    let hard = -1;
    outs.forEach((c, i) => { if (c >= 2 && (hard < 0 || c > outs[hard])) hard = i; });
    return { outs, hard: hard < 0 ? null : hard, n: f.rings.length };
  }
  // The gold pace: the day's autopilot flight that scored the least while still earning gold, flown again for its taps
  // (each field flight is seeded by its place in the field, so it flies the same every time). Null until the field is in.
  const leadSwishes = (outs) => { let n = 0; while (n < outs.length && outs[n] === 'S') n++; return n; }; // swishes in a row from ring 1
  // Swish only's rival: the day's autopilot flight with the most swishes in a row from ring 1 (the first such), flown
  // again for its taps, and gone at its first rim like a Swish only try; null until the field is in, or if none swished
  function dunkSwFlight(day) {
    const f = ddField && ddField.day === day ? ddField : null;
    if (!f || !f.lead || !f.ks) return null;
    if (f.swf !== undefined) return f.swf;
    const top = Math.max(0, ...f.lead), i = f.lead.indexOf(top);
    if (top < 1) return (f.swf = null);
    const def = DU.generate(ddSeed(day)), st = E.createState(def), bot = BOT.createBot(DD_SK[f.ks[i]], E.makeRng('ddbot|' + day + '|' + i)), taps = [];
    let tap = true;
    while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); }
    return (f.swf = leadSwishes(DU.fly(def, taps).outcomes) === top ? { name: 'Autopilot', taps, lead: top, score: 0, swOnly: true } : null);
  }
  function dunkPace(day) {
    const f = ddField && ddField.day === day ? ddField : null, at = dunkMedalAt(day);
    if (!f || !f.list || !f.ks || !at) return null;
    if (f.pace !== undefined) return f.pace;
    let i = -1;
    f.list.forEach((x, j) => { if (x >= at.gold && (i < 0 || x < f.list[i])) i = j; });
    if (i < 0) return (f.pace = null);
    const def = DU.generate(ddSeed(day)), st = E.createState(def), bot = BOT.createBot(DD_SK[f.ks[i]], E.makeRng('ddbot|' + day + '|' + i)), taps = [];
    let tap = true;
    while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); }
    const fl = DU.fly(def, taps);
    return (f.pace = fl.score === f.list[i] ? { name: 'Gold pace', taps, rings: fl.rings, score: fl.score } : null);
  }
  // Beside the gold pace: the ring where today's try lost the most points to it (a rim hit against its swish, or a
  // swish on a shorter streak), over the rings both passed; '' when the try never fell behind on a ring
  function paceGap(mine, pace) {
    const best = paceGapRing(mine, pace);
    if (!best) return '';
    const head = 'Ring ' + best.ring + ' cost the most against the gold pace: ';
    return head + (best.rim ? 'your rim hit scored 1, its swish ' + best.db + '.' : 'its swish scored ' + best.db + ' on a longer streak, yours ' + best.da + '.');
  }
  function paceGapRing(mine, pace) {
    if (!pace || !Array.isArray(mine)) return null;
    const b = DU.fly(DU.generate(ddSeed(dunkToday().day)), pace.taps).outcomes, n = Math.min(mine.length, b.length);
    let best = null, ca = 0, cb = 0;
    for (let i = 0; i < n; i++) {
      const sa = DU.score(mine.slice(0, i + 1)), sb = DU.score(b.slice(0, i + 1)), da = sa - ca, db = sb - cb;
      if (db - da > (best ? best.d : 0)) best = { ring: i + 1, d: db - da, da, db, rim: mine[i] !== 'S', its: b[i] === 'S' };
      ca = sa; cb = sb;
    }
    return best;
  }
  // Practice the ring that cost today's try the most against the gold pace: today's try's own taps fly the course to just
  // past the ring before it, then the ball is yours, with the pace beside you (null with no pace or no such ring)
  function dunkGapAt() {
    const t = dunkToday(), m = t.mine, pace = m && (!dunk.medal || dunk.medal.day !== t.day || dunk.medal.m !== 'gold') ? dunkPace(t.day) : null;
    if (!pace || !Array.isArray(m.taps)) return null;
    const def = DU.generate(ddSeed(t.day)), g = paceGapRing(DU.fly(def, m.taps).outcomes, pace);
    if (!g || g.ring < 2) return null; // ring 1 is the start: "Race the gold pace" already flies that
    const st = E.createState(def), taps = [], r = g.ring - 1;
    let i = 0;
    while (!st.done && st.outcomes.length < r && st.tick <= def.maxTicks) { const tap = i < m.taps.length && m.taps[i] === st.tick; if (tap) { taps.push(st.tick); i++; } E.step(st, tap); }
    if (st.done || st.outcomes.length < r) return null;
    return { ring: r, tick: st.tick, taps, gap: true };
  }
  // the share of the day's autopilot flights a score beats (a tie counts half), or null until the field is ready
  function dunkPct(day, score) {
    const f = ddField && ddField.day === day ? ddField.list : null;
    if (!f) { dunkField(day); return null; }
    let n = 0;
    for (const x of f) n += x < score ? 1 : x === score ? 0.5 : 0;
    return Math.round((100 * n) / f.length);
  }
  const pctText = (p) => 'better than ' + p + '% of the autopilot’s flights';
  // Medals: beat half of the day's autopilot flights for bronze, three quarters for silver, nine in ten for gold.
  const MEDALS = [['bronze', 50], ['silver', 75], ['gold', 90]];
  const medalOf = (pc) => { let m = null; for (const [k, v] of MEDALS) if (pc >= v) m = k; return m; };
  const medalName = (m) => m[0].toUpperCase() + m.slice(1);
  // the points each medal takes today, or null until the field is ready
  function dunkMedalAt(day) {
    const f = ddField && ddField.day === day ? ddField.list : null;
    if (!f) return null;
    if (ddField.at) return ddField.at;
    const top = Math.max(...f) + 1, at = {};
    for (const [k, v] of MEDALS) { let x = 0; while (x <= top && dunkPct(day, x) < v) x++; at[k] = x; }
    return (ddField.at = at);
  }
  // the next medal a flight is going for, as [name, points], or null once it has gold (or the field isn't ready)
  function dunkNextMedal(day, score) {
    const at = dunkMedalAt(day);
    if (!at) return null;
    for (const [k] of MEDALS) if (score < at[k]) return [k, at[k]];
    return null;
  }
  function dunkWeekHtml() {
    const days = []; let d = ddDay();
    for (let i = 0; i < 7; i++) { days.unshift(d); d = ddPrev(d); }
    const n = days.filter((x) => x in dunk.hist).length;
    if (!n) return '';
    const mc = {}; for (const x of days) { const m = dunk.mh && dunk.mh[x]; if (m) mc[m] = (mc[m] || 0) + 1; }
    const ml = MEDALS.slice().reverse().filter(([k]) => mc[k]).map(([k]) => mc[k] + '\u00a0' + k).join(', '); // "1 silver" kept whole, never a "1" ending a line
    // the week's best day (the latest of a tie): its segment lit brightest and a line naming it, once two days are flown
    let bd = null; for (const x of days) if (x in dunk.hist && (bd == null || dunk.hist[x] >= dunk.hist[bd])) bd = x;
    const wd = bd == null || n < 2 ? '' : bd === days[6] ? 'today' : bd === days[5] ? 'yesterday' : ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][new Date(bd + 'T12:00:00Z').getUTCDay()];
    const again = wd && bd !== days[6] && dunkToday().mine ? ` <button class="link dd-wfly" id="chDunkBestDay" data-day="${bd}">Fly it again</button>` : ''; // after today's try: that day's course, free
    const best = wd ? `<p class="dd-wbest">Best this week: <b>${pointsText(dunk.hist[bd])}</b>, ${wd}${again}</p>` : '';
    return `<div class="form dd-week${wd ? ' has-best' : ''}"><div class="form-h"><span>Last 7 days${ml ? '\u00a0· ' + ml : ''}</span><span class="dd-wr"><b>${n} of 7</b><button class="link dd-wshare" id="chDunkWeek" aria-label="Share your Daily Dunk week">Share week</button></span></div><span class="form-seg" aria-hidden="true">${days.map((x) => `<i${x in dunk.hist ? ' class="on' + (wd && x === bd ? ' best' : '') + '"' : ''}></i>`).join('')}</span>${best}</div>`;
  }
  // A picture of a flight for sharing: the course squeezed into a card, each ring marked by how it went, the
  // ball's path through them and the score. Drawn once, off screen, when the result card opens.
  // a regular run's share picture: its headline and score over its rings, a row of dots a level (green a swish, purple
  // a rim, a hollow grey ring the miss), like the share text's emoji rows. Drawn once the card has settled; display only
  function runPicture(head) {
    const W = 1200, H = 630, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const c = cv.getContext('2d'), F = '"SD Display", -apple-system, "Segoe UI", Roboto, Arial, sans-serif', log = run.log.slice(0, NL);
    c.fillStyle = '#07040f'; c.fillRect(0, 0, W, H);
    const gl = c.createRadialGradient(W / 2, -80, 40, W / 2, -80, 700); gl.addColorStop(0, 'rgba(153,69,255,0.28)'); gl.addColorStop(1, 'rgba(153,69,255,0)'); c.fillStyle = gl; c.fillRect(0, 0, W, H);
    const L = 70, R = W - 70;
    c.textBaseline = 'alphabetic'; c.fillStyle = '#b98aff'; c.font = '700 34px ' + F; c.fillText(E.DIFFS[run.di].name, L, 92);
    c.textAlign = 'right'; c.fillStyle = '#14f195'; c.font = '800 34px ' + F; c.fillText('SOL DUNK', R, 92); c.textAlign = 'left';
    let hs = 64; c.font = '700 ' + hs + 'px ' + F; while (hs > 34 && c.measureText(head).width > R - L) { hs -= 4; c.font = '700 ' + hs + 'px ' + F; }
    c.fillStyle = '#ffffff'; c.fillText(head, L, 172);
    // a level flown perfect (every ring a swish) gets a green "Perfect" after its dots, and the count joins the line
    const perf = (lv) => lv.length === NH && lv.every((o) => o === 'S' || o === 'F' || o === 'N'), nP = log.filter(perf).length;
    c.fillStyle = 'rgba(231,226,248,0.7)'; c.font = '600 30px ' + F; c.fillText(`Score ${run.score} · best streak ${run.best}` + (nP ? ` · ${nP} perfect ${nP === 1 ? 'level' : 'levels'}` : ''), L, 222);
    const top = 262, gap = Math.min(44, (H - 40 - top) / Math.max(1, log.length)), r = Math.min(14, gap * 0.34);
    log.forEach((lv, i) => {
      const y = top + gap * i + gap / 2;
      c.fillStyle = 'rgba(231,226,248,0.45)'; c.font = '600 ' + Math.round(r * 1.6) + 'px ' + F; c.textBaseline = 'middle'; c.fillText(String(i + 1), L, y);
      lv.forEach((o, k) => {
        const x = L + 56 + k * (r * 3.2) + r;
        c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2);
        if (o === 'X') { c.strokeStyle = 'rgba(231,226,248,0.45)'; c.lineWidth = 3; c.stroke(); } else { c.fillStyle = o === 'R' ? '#9945ff' : '#14f195'; c.fill(); }
      });
      if (perf(lv)) { c.fillStyle = '#14f195'; c.font = '700 ' + Math.round(r * 1.6) + 'px ' + F; c.fillText('Perfect', L + 56 + NH * (r * 3.2) + r * 1.4, y); }
    });
    return new Promise((res) => cv.toBlob((b) => res(b ? new File([b], 'sol-dunk-run.png', { type: 'image/png' }) : null), 'image/png'));
  }
  function dunkPicture() {
    const k = run.dk, def = DU.generate(run.levelSeed), st = E.createState(def), taps = run.taps, pts = [];
    let ti = 0;
    while (!st.done && st.tick < 60000) { let tap = false; if (ti < taps.length && taps[ti] === st.tick) { tap = true; ti++; } E.step(st, tap); if (st.tick % 3 === 0) pts.push(st.ball.x, st.ball.y); }
    pts.push(st.ball.x, st.ball.y);
    const W = 1200, H = 630, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const c = cv.getContext('2d'), score = DU.score(st.outcomes), n = st.outcomes.length;
    c.fillStyle = '#07040f'; c.fillRect(0, 0, W, H);
    const gl = c.createRadialGradient(W / 2, -80, 40, W / 2, -80, 700); gl.addColorStop(0, 'rgba(153,69,255,0.28)'); gl.addColorStop(1, 'rgba(153,69,255,0)'); c.fillStyle = gl; c.fillRect(0, 0, W, H);
    const x1 = Math.max(st.ball.x, 400), L = 70, R = W - 70, T = 230, B = H - 70, sx = (x) => L + (x / x1) * (R - L), sy = (y) => T + (y / E.WORLD.FLOOR) * (B - T);
    c.strokeStyle = 'rgba(153,69,255,0.35)'; c.lineWidth = 2; c.beginPath(); c.moveTo(L, B); c.lineTo(R, B); c.stroke();
    for (let i = 0; i < st.hoops.length && st.hoops[i].x <= x1 + 1; i++) {
      const h = st.hoops[i], o = st.outcomes[i], hw = Math.max(5, (h.w / x1) * (R - L) / 2);
      c.strokeStyle = o === 'S' || o === 'F' || o === 'N' ? '#14f195' : o ? '#9945ff' : 'rgba(231,226,248,0.35)';
      c.lineWidth = 6; c.lineCap = 'round'; c.beginPath(); c.moveTo(sx(h.x) - hw, sy(h.y0)); c.lineTo(sx(h.x) + hw, sy(h.y0)); c.stroke();
    }
    c.strokeStyle = 'rgba(255,255,255,0.85)'; c.lineWidth = 2.5; c.lineJoin = 'round'; c.beginPath();
    for (let i = 0; i < pts.length; i += 2) i ? c.lineTo(sx(pts[i]), sy(pts[i + 1])) : c.moveTo(sx(pts[i]), sy(pts[i + 1]));
    c.stroke();
    c.fillStyle = '#ffffff'; c.beginPath(); c.arc(sx(st.ball.x), sy(st.ball.y), 9, 0, Math.PI * 2); c.fill();
    const F = '"SD Display", -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
    c.textBaseline = 'alphabetic'; c.fillStyle = '#b98aff'; c.font = '700 34px ' + F; c.fillText('Daily Dunk #' + k.n, L, 92);
    c.fillStyle = '#ffffff'; c.font = '700 96px ' + F; c.fillText(String(score), L, 190);
    const wN = c.measureText(String(score)).width; c.fillStyle = 'rgba(231,226,248,0.7)'; c.font = '600 34px ' + F; c.fillText((score === 1 ? 'point' : 'points') + ' · ' + ringsText(n), L + wN + 18, 190);
    c.textAlign = 'right'; c.fillStyle = '#14f195'; c.font = '800 34px ' + F; c.fillText('SOL DUNK', R, 92);
    const stk = k.counted ? dunk.streak : 0;
    if (stk > 1) { c.fillStyle = 'rgba(231,226,248,0.7)'; c.font = '600 28px ' + F; c.fillText(stk + '-day streak', R, 190); }
    return new Promise((res) => cv.toBlob((b) => res(b ? new File([b], 'daily-dunk-' + k.n + '.png', { type: 'image/png' }) : null), 'image/png'));
  }
  function rivalsHtml() {
    const L = dunkRivals();
    if (!L.length) return '';
    const m = dunkToday().mine, me = Math.max(m ? m.score : 0, ...L.map((r) => r.mine));
    const rows = L.map((r) => ({ who: esc(r.name), score: r.score, rings: r.rings })).concat([{ who: 'You', score: me, me: true, rings: m && m.score === me ? m.rings : undefined }]).sort((a, b) => b.score - a.score || (a.me ? -1 : 1)).slice(0, 4);
    return `<ol class="pboard mini dd-riv" aria-label="Rivals today">${rows.map((b, i) => `<li class="${b.me ? 'me' : ''}${i < 3 ? ' top' : ''}"><span class="pl">${ordinal(i + 1)}</span><span class="who">${b.who}</span><span class="sc">${b.rings != null ? ringsText(b.rings) : ''}</span><b class="num">${b.score}</b></li>`).join('')}</ol>${m ? '<p class="dd-rshare"><button class="link dd-wshare" id="chDunkBoard">Share today’s board</button></p>' : ''}`;
  }
  // today's friends board as text to send to the group: every friend raced today and you, by points (kept on this
  // device, so it reads what this player has raced; names were cut and checked when their links were opened)
  function dunkBoardText() {
    const L = dunkRivals(), m = dunkToday().mine;
    if (!L.length || !m) return '';
    const me = Math.max(m.score, ...L.map((r) => r.mine)), rows = L.map((r) => ({ who: r.name, score: r.score })).concat([{ who: 'You', score: me, me: true }]).sort((a, b) => b.score - a.score || (a.me ? -1 : 1));
    return ['SOL DUNK · Daily Dunk #' + ddNum(ddDay()) + ' · today’s board', ...rows.map((b, i) => (i + 1) + '. ' + b.who + ' · ' + pointsText(b.score)), 'Fly today’s course: ' + shareBase()].join('\n');
  }
  async function dunkShareBoard() {
    const text = dunkBoardText();
    if (!text) return;
    Sound.click();
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(text)) ? 'Copied today’s board. Paste it to the group.' : 'Sharing isn’t available here.');
  }
  // the week as a row of squares to send: a medal for a medal day, purple for a day flown, black for a day missed
  const WEEK_EM = { gold: '🥇', silver: '🥈', bronze: '🥉' };
  function dunkWeekText() {
    const days = []; let d = ddDay();
    for (let i = 0; i < 7; i++) { days.unshift(d); d = ddPrev(d); }
    const hist = dunk.hist || {}, mh = dunk.mh || {}, n = days.filter((x) => x in hist).length;
    const best = Math.max(0, ...days.map((x) => hist[x] || 0)), st = dunkStreak();
    return ['SOL DUNK · my Daily Dunk week', days.map((x) => WEEK_EM[mh[x]] || (x in hist ? '🟪' : '⬛')).join(''),
      n + ' of 7 days' + (st > 1 ? ' · ' + st + '-day streak' : '') + (best ? ' · best ' + pointsText(best) : ''), 'Fly today’s course: ' + shareBase()].join('\n');
  }
  async function dunkShareWeek() {
    Sound.click();
    const text = dunkWeekText();
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(text)) ? 'Copied your week. Paste it anywhere.' : 'Sharing isn’t available here.');
  }
  async function dunkShareMine() {
    const t = dunkToday(), m = t.mine;
    if (!m) return;
    Sound.click();
    const text = dunkLines(t.day, m.score, m.rings, (m.log || '').split(''), m.taps || []);
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(text)) ? 'Copied. Paste it anywhere to send the challenge.' : 'Sharing isn’t available here.');
  }
  // the Daily Dunk's card on Challenges, and a challenge from a link above the specials
  function dunkCard() {
    const t = dunkToday(), m = t.mine, st = dunkStreak(), next = Date.parse(t.day + 'T00:00:00Z') + 864e5;
    const big = m ? `<span class="num">${m.score}</span><span class="unit">${m.score === 1 ? 'point' : 'points'}</span>` : `<span class="num">#${t.n}</span>`;
    const swb = m ? dunkSwBest(t.day) : 0, yt = m ? dunkYdayTry() : null;
    const nr = dunkNextReward(), sv = saverReady(t.day), fell = m ? dunkFellAt() : null, hard = m ? dunkHardAt() : null, gap = m ? dunkGapAt() : null, pace = m && (!dunk.medal || dunk.medal.day !== t.day || dunk.medal.m !== 'gold') ? dunkPace(t.day) : null;
    const risk = dunkAtRisk() ? `Fly today to keep your ${st}-day streak${dunk.last === ddPrev(t.day) ? '' : ' (your saver covers yesterday)'}. ` : '';
    const reward = nr ? ` ${nr.dd}-day streak: the ${itemName(nr)}.` : '';
    const pc = m ? dunkPct(t.day, m.score) : (dunkField(t.day), null);
    const md = pc != null ? medalOf(pc) : null;
    const sk = (() => { try { return dunkSketch(); } catch (e) { return null; } })();
    const cap = sk ? `<canvas class="sp-course dd-course" id="ddCourse" aria-hidden="true"></canvas><div class="sp-cap dd-cap">${dunkCap(sk)}</div>` : '';
    const line = m ? `Today’s try: ${ringsText(m.rings)}${pc != null ? ', ' + (md ? md + ' medal, ' : '') + pctText(pc) : ''}. Share it as a challenge.${reward}` : `${risk}${risk ? '' : dunkYesterday(t)}One course for everyone today. Your first try to reach a ring counts.${reward}${st && !risk ? (sv ? ' Miss a day and your weekly saver keeps the streak.' : ' Your saver is used this week.') : ''}`;
    const v = st ? `${ICON.flame}${st}-day streak` : m ? 'Back tomorrow' : 'Free · no SOL';
    const act = m ? `<button class="pill" id="chDunkShare">Share</button><button class="pill go" id="chDunk" aria-label="Fly today’s Daily Dunk again, free">Fly free</button>` : `<button class="pill go" id="chDunk" aria-label="Fly today’s Daily Dunk, free">Fly</button>`;
    return `<div class="cc dunk"><div class="cc-h"><span class="cc-k">${ICON.spark}Daily Dunk</span><span class="cc-t">New in ${leftOf(next - Date.now())}</span></div><div class="cc-open dd-open"><span class="cc-big">${big}</span><span class="cc-g">${m ? 'Daily Dunk #' + t.n : 'Today’s course'}</span><span class="cc-s">${line}</span></div>${cap}${dunkWeekHtml()}${rivalsHtml()}<div class="cc-act"><span class="cc-v">${v}</span><span class="dd-acts">${act}</span></div>${m ? `<div class="dd-links">${fell ? `<button class="link dd-fell" id="chDunkFell">Practice ring ${fell.ring + 1}, where you fell</button>` : ''}${hard ? `<button class="link dd-fell" id="chDunkHard">Practice ring ${hard.ring + 1}, today’s hardest</button>` : ''}${gap && !(hard && hard.ring === gap.ring) ? `<button class="link dd-fell" id="chDunkGap">Practice ring ${gap.ring + 1}, where the pace pulled ahead</button>` : ''}${pace ? `<button class="link dd-fell" id="chDunkPace">Race the gold pace, ${pointsText(pace.score)}</button><button class="link dd-fell" id="chDunkGold">Watch the gold pace fly it</button>` : ''}<button class="link dd-fell" id="chDunkWatch">${pace ? 'Watch today’s try beside the gold pace' : 'Watch today’s try again'}</button><button class="link dd-fell" id="chDunkSwish">${swb ? 'Swish only, your best ' + swb + ' in a row' : 'Swish only: a rim ends it'}</button><button class="link dd-fell" id="chDunkYday">${yt ? 'Fly yesterday’s course against your ' + pointsText(yt.score) : 'Fly yesterday’s course'}</button></div>` : ''}</div>`;
  }
  // the Daily Dunk card's sketch: today's first rings, or, once today's try is in, the rings up to a little past where it
  // went out, with that ring marked (display only)
  function dunkSketch() {
    const t = dunkToday(), m = t.mine, full = DU.generate(ddSeed(t.day)), N = full.hoops.length, fo = dunkOuts(t.day, N);
    const out = m && m.rings < N ? m.rings : null, fr = dunkRivals().filter((r) => r.rings != null && r.rings < N).map((r) => ({ name: r.name, ring: r.rings }));
    const far = Math.max(out != null ? out : -1, fo && fo.hard != null ? fo.hard : -1, ...fr.map((r) => Math.min(r.ring, 21)));
    const n = Math.min(N, far >= 0 ? Math.max(out != null ? 10 : 12, Math.min(24, far + 3)) : 12);
    const hs = full.hoops.slice(0, n), end = hs[hs.length - 1].x;
    return { def: Object.assign({}, full, { hoops: hs, walls: full.walls ? full.walls.filter((w) => w.x1 < end) : full.walls }), n, N, out, fo, fr: fr.filter((r) => r.ring < n) };
  }
  // the sketch's caption: where today's try went out, and, once the field is in, the ring that ended the most of the
  // autopilot's flights (the bars under the rings show where they went out)
  function dunkCap(sk) {
    const fq = sk.fr && sk.fr.length ? ' Small circles mark where ' + (sk.fr.length === 1 ? esc(sk.fr[0].name) : 'your friends') + ' went out.' : '';
    return dunkCap0(sk) + fq;
  }
  function dunkCap0(sk) {
    const h = sk.fo ? sk.fo.hard : null, hn = h != null ? sk.fo.outs[h] + ' of the autopilot’s ' + sk.fo.n + ' flights' : '';
    if (sk.out != null) {
      const at = 'Your try went out at ring ' + (sk.out + 1) + ' of ' + sk.N;
      return h == null ? at : h === sk.out ? at + '. That ring ended ' + hn + ' too.' : h < sk.out ? at + ', past ring ' + (h + 1) + ', which ended ' + hn + '.' : at + '. Ring ' + (h + 1) + ' ended ' + hn + '.';
    }
    const base = sk.n < sk.N ? 'The first ' + sk.n + ' of today’s ' + sk.N + ' rings' : 'Today’s ' + sk.N + ' rings';
    return h == null ? base : base + '. Ring ' + (h + 1) + ' ended the most autopilot flights: ' + sk.fo.outs[h] + ' of ' + sk.fo.n + '.';
  }
  function drawDunkSketch() {
    const el = $('ddCourse');
    if (!el) return;
    try { const k = dunkSketch(); drawCourse(el, k.def, k.out, k.fo, k.fr); } catch (e) { el.remove(); }
  }
  // yesterday's counted try, for the card before today's is flown: its score and medal
  function dunkYesterday(t) {
    if (new Date(t.day + 'T00:00:00Z').getUTCDay() === 1) { // a Monday: last week, Monday to Sunday
      const hist = dunk.hist || {}, mh = dunk.mh || {}, days = []; let d = ddPrev(t.day);
      for (let i = 0; i < 7; i++) { days.push(d); d = ddPrev(d); }
      const n = days.filter((x) => x in hist).length;
      if (n) {
        const best = Math.max(0, ...days.map((x) => hist[x] || 0)), mc = {}; for (const x of days) if (mh[x]) mc[mh[x]] = (mc[mh[x]] || 0) + 1;
        const ml = MEDALS.slice().reverse().filter(([k]) => mc[k]).map(([k]) => mc[k] + ' ' + k).join(', ');
        return `Last week: ${n} of 7 days${best ? ', best ' + pointsText(best) : ''}${ml ? ', ' + ml : ''}. `;
      }
    }
    const y = ddPrev(t.day), sc = dunk.hist ? dunk.hist[y] : null;
    if (!sc) return ''; // a counted try scores at least 1; 0 marks a day filled in from an old save, score unknown
    const md = dunk.mh ? dunk.mh[y] : null;
    return `Yesterday: ${pointsText(sc)}${md ? ', ' + md + ' medal' : ''}. `;
  }
  function beatCard() {
    const b = dunkBeat;
    if (!b) return '';
    const t = dunkToday(), counts = b.day === t.day && !t.mine, f = b.flight;
    return `<div class="cc beat"><div class="cc-h"><span class="cc-k">${ICON.versus}Challenge</span><button class="dd-x" id="chBeatX" aria-label="Dismiss the challenge">×</button></div><div class="cc-open dd-open"><span class="cc-big"><span class="num">${f.score}</span><span class="unit">${f.score === 1 ? 'point' : 'points'} to beat</span></span><span class="cc-g">${esc(b.name)} challenged you</span><span class="cc-s">Daily Dunk #${ddNum(b.day)} · ${ringsText(f.rings)}. Their flight flies beside yours.${counts ? ' This is your try that counts today.' : ' Free, and nothing counts.'}</span></div><div class="cc-act"><span class="cc-v">Free · no SOL</span><button class="pill go" id="chBeat">Take it on</button></div></div>`;
  }

  // ---------------------------------------------------------------- duels: one course, two flights, further wins (rules in src/duel.cjs)
  let duelState = null;
  async function refreshDuel() {
    try { duelState = await bank.duel.state(); } catch (e) { duelState = duelState || null; }
    if (phase === 'lobby') { if (nav.page === 'duel') renderPage(true); if (nav.tab === 'challenges') renderChallenges(true); }
  }
  function duelHtml() {
    const d = duelState;
    if (!d) return '<p>Duels aren’t available right now. Try again in a moment.</p>';
    if (d.blocked) return '<div class="empty">Duels aren’t available on this account.</div>';
    const t = d.today, L = d.last, rings = (n) => n + (n === 1 ? ' ring' : ' rings');
    const how = (x) => (x.status === 'won' ? `<b class="won">you won ${fmtSol(x.payout)} SOL</b>` : x.status === 'draw' ? 'a draw, the pot was split' : x.status === 'refunded' ? 'nobody took it on, so the entry came back' : 'your rival got further');
    const last = L ? `<div class="pot-last"><span class="k">Last duel</span><span>You ${rings(L.you.rings)}${L.rival ? ' · rival ' + L.rival.rings : ''} · ${how(L)}</span></div>` : '';
    const st = duStake(), k = duTier(st);
    const wait = d.waiting && d.waiting.length ? `<div class="pot-me">${ICON.target}<div><b>${d.waiting.length === 1 ? 'Your mark is waiting' : d.waiting.length + ' marks are waiting'}</b><span>${d.waiting.map((w) => rings(w.rings) + (w.stake ? ' at ' + fmtBet(w.stake) + ' SOL' : '')).join(', ')}. The next player to enter at that stake races it. If nobody does within 24 hours, the stake comes back.</span></div></div>` : '';
    return `<div class="pot-goal"><span class="pot-ic">${ICON.versus}</span><div><b>Race a rival over the same rings</b><span>Whoever gets further takes the pot</span></div></div>
      <div class="du-vs" aria-hidden="true"><span class="du-b you"></span><span class="du-n">You</span><span class="du-line"></span><span class="du-n">Rival</span><span class="du-b"></span></div>
      <div class="sp-prize pot"><span class="k">The winner takes</span><div class="big"><span class="num">${fmtAmt(k.prize)}</span><span class="unit">SOL</span></div><span class="x">${xText(k.prize / st)}× your ${fmtBet(st)} SOL stake${k.waiting ? ` · ${k.waiting === 1 ? 'a rival is' : k.waiting + ' rivals are'} waiting at it` : ''}</span></div>
      ${stakeHtml('du', st, duStakes())}<button class="btn btn-primary" id="duPlay">Play for ${fmtBet(st)} SOL</button><div class="err" id="duErr" role="alert"></div>
      ${wait}
      <div class="tiles"><div><b>${t.w}</b><span>Won today</span></div><div><b>${t.l}</b><span>Lost today</span></div><div><b>${d.rings}</b><span>Rings</span></div></div>
      ${rulesHtml([
        ['stake', 'Pick your stake. You both stake the same and fly the same course. It gets harder with every ring.'],
        ['star', 'More rings wins. Level on rings, the better score wins; level on both, the pot is split.'],
        ['rival', 'Your rival flies beside you as a pale ball.'],
        ['cut', `The winner takes ${xText(2 * (1 - d.rake))}× their stake: the house keeps ${Math.round(d.rake * 100)}% of each.`]])}
      ${last}
      ${d.demo ? '<div class="pot-demo"><p>Demo: your rival is the game’s autopilot, set near your level. With real SOL you race another player’s flight.</p></div>' : ''}`;
  }

  // ---------------------------------------------------------------- Challenges tab: today's specials and the daily pot (the missions have their own tab)
  // One short page: a card for each challenge with its name, prize and button (the details are on its page, a tap
  // away), then today's missions, with this week's and the career a tap away.
  let specState = null, specBusy = false;
  async function refreshSpecial() {
    if (specBusy) return;
    specBusy = true;
    try { specState = await bank.special.state(); } catch (e) { specState = specState || null; }
    specBusy = false;
    syncBadges();
    if (phase === 'lobby') { if (nav.page === 'special') renderPage(true); if (nav.tab === 'challenges') renderChallenges(true); }
  }
  const oneIn = (p) => (p > 0 ? 'about\u00a01\u00a0in\u00a0' + Math.max(1, Math.round(1 / p)) : '–'); // kept whole: on a small phone "about 1 in" left its number alone on the next line
  // Stakes (the owner asked for the challenges to be multipliers of a stake the player picks): the specials' stake and
  // the duel's are kept in prefs. A special's stake has to be open (bet enough in regular runs) and each keeps its own
  // level, so each has its own course; a duel is raced against a mark at the same stake.
  const near = (a, b) => Math.abs(a - b) < 1e-9, xText = (m) => String(+m.toFixed(2));
  function spStakes() { return (specState && specState.stakes && specState.stakes.length && specState.stakes) || [{ stake: (specState && specState.fee) || SP.ENTRY, need: 0, open: true }]; }
  function spStake() { // the picked stake, or the biggest open one under it
    const L = spStakes(), want = prefs.spStake || (specState && specState.fee) || SP.ENTRY, ok = L.filter((x) => x.open);
    return (ok.filter((x) => x.stake <= want + 1e-9).pop() || ok[0] || L[0]).stake;
  }
  const spTier = (c, st) => (c.tiers || []).find((k) => near(k.stake, st)) || { stake: st, prize: c.prize, course: c.course };
  function duStakes() { return (duelState && duelState.stakes && duelState.stakes.length && duelState.stakes) || [{ stake: (duelState && duelState.fee) || DU.ENTRY, prize: (duelState && duelState.prize) || 0, waiting: 0 }]; }
  function duStake() { const L = duStakes(), want = prefs.duStake || (duelState && duelState.fee) || DU.ENTRY; return (L.filter((x) => x.stake <= want + 1e-9).pop() || L[0]).stake; }
  const duTier = (st) => duStakes().find((k) => near(k.stake, st)) || duStakes()[0];
  // the stake stepper: − amount +, through the stakes on offer (a locked one, or one over the balance, stops it)
  function stakeHtml(kind, st, list, small) {
    const i = list.findIndex((k) => near(k.stake, st)), up = list[i + 1], bal = bank.balance();
    const canUp = !!up && up.open !== false && up.stake <= bal + 1e-9;
    const note = up && up.open === false ? `Bet ${nwSol(fmtBet(up.need))} in regular runs to stake ${nwSol(fmtBet(up.stake))}` : '';
    return `<div class="stake${small ? ' sm' : ''}" data-stake="${kind}"><span class="stake-k">Stake</span><span class="stake-c"><button class="round stake-b" data-d="-1" aria-label="Smaller stake"${i > 0 ? '' : ' disabled'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg></button><span class="stake-v"><b class="num">${fmtBet(st)}</b><span class="unit">SOL</span></span><button class="round stake-b" data-d="1" aria-label="Bigger stake"${canUp ? '' : ' disabled'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12M12 6v12"/></svg></button></span></div>${note && !small ? `<p class="stake-note">${note}</p>` : ''}`;
  }
  function wireStakes(root, redraw) {
    root.querySelectorAll('[data-stake] .stake-b').forEach((b) => b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const kind = b.closest('[data-stake]').dataset.stake, d = +b.dataset.d;
      const L = kind === 'du' ? duStakes() : spStakes().filter((k) => k.open !== false), cur = kind === 'du' ? duStake() : spStake();
      const i = L.findIndex((k) => near(k.stake, cur)), nx = L[Math.max(0, Math.min(L.length - 1, i + d))];
      if (!nx || (d > 0 && nx.stake > bank.balance() + 1e-9)) return;
      if (kind === 'du') prefs.duStake = nx.stake; else prefs.spStake = nx.stake;
      saveAll(); Sound.click(); redraw();
    }));
  }
  // a special's page (nav.sp): a sketch of the course set for the player, the prize, Play, today's tallies, the level
  // it's set for and the rules
  function specialHtml() {
    const s = specState;
    const c = s && s.specials ? s.specials[nav.sp] || s.specials[0] : null;
    if (!c) return '<div class="empty">The special levels aren’t available right now. Try again in a moment.</div>';
    const left = s.closesAt - Date.now(), pct = Math.round((s.target || SP.TARGET) * 100);
    const st = spStake(), k = spTier(c, st), locked = s.me && s.me.locked;
    const play = s.me && s.me.blocked ? '<div class="empty">The special levels aren’t available on this account.</div>'
      : c.done ? `<div class="group sp-lock sp-done"><b>All ${c.of} cleared today</b><p>You’ve cleared every ${c.x}× special for today. New ones come in ${left > 0 ? leftText(left) : 'a moment'}.</p></div>`
      : locked ? `<div class="group sp-lock">${unlockRow(s)}<p>Your regular runs also set the level you start at.</p></div>`
      : `${stakeHtml('sp', st, spStakes())}<button class="btn btn-primary" id="spPlay">Play for ${fmtBet(st)} SOL</button><div class="err" id="spErr" role="alert"></div>`;
    return `<div class="sp-card">
        <div class="sp-head"><div class="sp-blurb">${c.recipe.blurb} · ${k.course.rings} rings</div></div>
        <canvas class="sp-course" id="spCourse" aria-hidden="true"></canvas>
        <div class="sp-cap">A sample course. Every attempt gets a new one from its own seed.</div>
      </div>
      <div class="sp-prize"><span class="k">Clear every ring to win</span><div class="big"><span class="num">${fmtAmt(k.prize)}</span><span class="unit">SOL</span></div><span class="x">${c.x}× your ${fmtBet(st)} SOL stake</span></div>
      ${play}
      <div class="tiles"><div><b>${c.me.tries}</b><span>Tries today</span></div><div><b>${Math.min(c.me.wins, c.of || c.me.wins)}<i> / ${c.of || 1}</i></b><span>Cleared today</span></div><div><b class="sm">${left > 0 ? leftTile(left) : 'Soon'}</b><span>New specials</span></div></div>
      <div class="sec-h"><h3>Set for you</h3></div>
      <div class="group sp-odds">
        <div class="row"><span>Your level at ${fmtBet(st)} SOL</span><b>${k.course.levelName || SP.levelName(k.course.level)}</b></div>
        <div class="row"><span>${k.course.capped ? 'Our hardest course: perfect play clears it, at most' : 'Players at your level clear it'}</span><b>${oneIn(k.course.chance)}</b></div>
      </div>
      <p class="foot">Clear it and the next course is harder. Miss and it gets a little easier.</p>
      ${rulesHtml([
        ['swish', `Pick your stake and win ${c.x}× it for clearing every ring. Miss one and the stake is gone.`],
        ['stake', 'Each stake keeps its own level, so a big stake’s course is set by how you play at that stake.'],
        SP.BY[c.recipe.id] && SP.BY[c.recipe.id].ob ? ['wall', 'Touch a wall and the attempt ends.'] : null,
        ['next', `Clear it and a new special takes its place${c.next ? ` (next: <span class="nw">${c.next.name}</span>)` : ''}: ${c.of || SP.PER_SLOT} a day for each prize.`],
        ['level', `Your level settles where you clear it ${oneIn(SP.TARGET / c.x)}, so over time you get back about ${pct}% of your stakes.`],
        ['clock', 'New specials every day at midnight UTC.'],
        ['mission', `They open once you’ve bet ${nwSol(fmtBet((s.unlock && s.unlock.need) || SP.UNLOCK * s.fee))} in regular runs, and bigger stakes as you bet more. Their rings don’t count toward missions.`]])}`;
  }
  // a sketch of a course: the rings in order, how wide each is, how far it bobs, and the green finish
  function drawCourse(el, def, miss, fo, fr) {
    const k = Math.min(window.devicePixelRatio || 1, 2), w = el.clientWidth || 340, ht = el.clientHeight || 132;
    el.width = Math.round(w * k); el.height = Math.round(ht * k);
    const g = el.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, w, ht);
    const hs = def.hoops, x0 = -30, x1 = hs[hs.length - 1].x + 50, pad = 18, yT = E.Y_MIN - 70, yB = E.Y_MAX + 70;
    const sx = (x) => pad + (x - x0) / (x1 - x0) * (w - pad * 2), sy = (y) => 10 + (y - yT) / (yB - yT) * (ht - 20);
    g.lineCap = 'round';
    // the way through: a dotted line from the ball to each ring in turn
    g.strokeStyle = 'rgba(185,140,255,0.3)'; g.lineWidth = 1.4; g.setLineDash([1.5, 5]);
    g.beginPath(); g.moveTo(sx(0), sy(def.startY)); for (const h of hs) g.lineTo(sx(h.x), sy(h.y0)); g.stroke(); g.setLineDash([]);
    if (def.walls) { // walls: slabs from their top down to the floor of the sketch, with the game's purple cap
      for (const wl of def.walls) {
        const wx = sx((wl.x0 + wl.x1) / 2), wy = Math.max(6, sy(wl.y0));
        g.fillStyle = 'rgba(90,69,160,0.55)'; g.fillRect(wx - 1.8, wy, 3.6, ht - 4 - wy);
        g.fillStyle = '#9945ff'; g.fillRect(wx - 3, wy, 6, 2);
      }
    }
    const half0 = Math.max(5.5, Math.min(10, (w - pad * 2) / hs.length * 0.34)), wMax = Math.max(...hs.map((h) => h.w));
    for (const h of hs) { // how far each ring bobs: a soft track behind it
      if (!h.amp) continue;
      const cx = sx(h.x);
      g.strokeStyle = 'rgba(185,140,255,0.16)'; g.lineWidth = 3; g.beginPath(); g.moveTo(cx, sy(h.y0 - h.amp)); g.lineTo(cx, sy(h.y0 + h.amp)); g.stroke();
    }
    // the rings as the game draws them: purple hoops seen from a little above, the finish in green, each in its own light
    for (const h of hs) {
      const cx = sx(h.x), cy = sy(h.y0), half = Math.max(3, half0 * Math.pow(h.w / wMax, 2.4)); // a tighter ring reads as clearly smaller
      const ry = Math.max(1.5, half * 0.36), a = h.v ? -Math.PI / 2 : h.tilt * 1.8, rgb = h.cp ? '20,241,149' : '153,69,255';
      g.save(); g.translate(cx, cy); g.rotate(a);
      g.shadowColor = 'rgba(' + rgb + ',0.75)'; g.shadowBlur = h.cp ? 9 : 6;
      g.strokeStyle = h.cp ? '#14f195' : '#b98cff'; g.lineWidth = 2;
      g.beginPath(); g.ellipse(0, 0, half, ry, 0, 0, Math.PI * 2); g.stroke();
      if (h.pw) { g.shadowBlur = 0; g.globalAlpha = 0.45; g.setLineDash([2, 3]); g.lineWidth = 1.2; const k = 1 + h.pw / h.w * 1.6; g.beginPath(); g.ellipse(0, 0, half * k, ry * k, 0, 0, Math.PI * 2); g.stroke(); g.setLineDash([]); g.globalAlpha = 1; }
      g.restore();
    }
    if (fo) { // ring by ring: a bar under each ring for the autopilot flights that went out there, the most-ended one brighter
      const top = Math.max(1, ...fo.outs.slice(0, hs.length));
      hs.forEach((h, i) => {
        const c = fo.outs[i];
        if (!c) return;
        const bh = 2 + (c / top) * 12, hard = i === fo.hard;
        g.fillStyle = hard ? 'rgba(185,140,255,0.85)' : 'rgba(153,69,255,0.4)';
        g.fillRect(Math.round(sx(h.x) - 1.5), ht - 3 - bh, 3, bh);
      });
    }
    if (miss != null && hs[miss]) { // where a try went out: a small white cross on that ring
      const cx = sx(hs[miss].x), cy = sy(hs[miss].y0) - 11;
      g.strokeStyle = 'rgba(255,255,255,0.85)'; g.lineWidth = 1.6;
      g.beginPath(); g.moveTo(cx - 3.5, cy - 3.5); g.lineTo(cx + 3.5, cy + 3.5); g.moveTo(cx + 3.5, cy - 3.5); g.lineTo(cx - 3.5, cy + 3.5); g.stroke();
    }
    if (fr && fr.length) { // where the friends you raced today went out: a small hollow ring above that ring, stacked over yours
      const up = {};
      if (miss != null) up[miss] = 1;
      g.strokeStyle = 'rgba(185,140,255,0.95)'; g.lineWidth = 1.5;
      for (const r of fr) {
        if (!hs[r.ring]) continue;
        const k = up[r.ring] || 0; up[r.ring] = k + 1;
        g.beginPath(); g.arc(sx(hs[r.ring].x), sy(hs[r.ring].y0) - 11 - k * 9, 3.2, 0, Math.PI * 2); g.stroke();
      }
    }
    g.shadowColor = 'rgba(255,255,255,0.6)'; g.shadowBlur = 8;
    g.fillStyle = '#ffffff'; g.beginPath(); g.arc(sx(0), sy(def.startY), 4, 0, Math.PI * 2); g.fill();
    g.shadowBlur = 0; g.shadowColor = 'transparent';
  }
  // today's three specials in one card: a row each with its prize multiple, twist, length, prize and Play; tap a row for its page
  function specialCard() {
    const s = specState;
    if (!s || !s.specials) return '';
    const left = s.closesAt - Date.now(), blocked = s.me && s.me.blocked, locked = !blocked && s.me && s.me.locked, st = spStake();
    const act = (c) => (blocked ? '<span class="pill off">Not available</span>' : locked ? `<span class="pill off">${ICON.lock}Locked</span>` : c.done ? `<span class="pill ok">${ICON.check}Cleared</span>`
      : `<button class="pill go" data-slot="${c.slot}" id="chSpPlay${c.slot}" aria-label="Play ${c.recipe.name} for ${fmtBet(st)} SOL">Play ${fmtBet(st)}</button>`);
    const rows = s.specials.map((c) => { const k = spTier(c, st); return `<div class="spr"><button class="spr-open" data-page="special" data-slot="${c.slot}" aria-label="${c.recipe.name}, win ${fmtAmt(k.prize)} SOL, ${c.done ? c.of : c.at} of ${c.of} cleared today. Details"><span class="spr-k"><span class="spr-x">${c.x}×</span><span class="spr-dots" aria-hidden="true">${Array.from({ length: c.of || 0 }, (x, i) => `<i${i < (c.done ? c.of : c.at) ? ' class="on"' : ''}></i>`).join('')}</span></span><span class="spr-t"><b>${c.recipe.name}</b><span>${k.course.rings} rings · ${c.recipe.blurb}</span></span></button>
      <div class="spr-act"><span class="spr-win">${c.done ? `All ${c.of} cleared today` : `Win <b class="num">${fmtAmt(k.prize)}</b> SOL`}</span>${act(c)}</div></div>`; }).join('');
    return `<div class="cc sp sp-cc"><div class="cc-h"><span class="cc-k">${ICON.star}Today’s specials</span><span class="cc-t">${left > 0 ? 'New in ' + leftOf(left) : 'New soon'}</span></div>${locked ? unlockRow(s) : blocked ? '' : stakeHtml('sp', st, spStakes(), true)}${rows}</div>`;
  }
  // the specials open once the player has bet SP.UNLOCK entries in regular runs: how far along they are
  function unlockRow(s) {
    const u = s.unlock || { need: 0, played: 0 }, shown = Math.min(u.need, Math.floor(u.played * 100 + 1e-6) / 100);
    return `<div class="sp-unlock"><div class="mn-h"><span>Bet ${fmtBet(u.need)} SOL in regular runs to unlock</span><b>${fmtBet(shown)} / ${fmtBet(u.need)} SOL</b></div>
      <div class="bar"><i style="width:${(Math.min(1, u.need ? u.played / u.need : 1) * 100).toFixed(1)}%"></i></div></div>`;
  }
  // the duel in one card: what it is, what the winner takes and Play; tap the row for its page
  function duelCard() {
    const d = duelState;
    if (!d || d.blocked) return '';
    const t = d.today, rec = t.w + t.l + t.d ? `${t.w} won · ${t.l} lost today` : 'One on one', st = duStake(), k = duTier(st);
    return `<div class="cc du"><div class="cc-h"><span class="cc-k">${ICON.versus}Duel</span><span class="cc-t">${rec}</span></div>${stakeHtml('du', st, duStakes(), true)}
      <div class="spr"><button class="spr-open" data-page="duel" aria-label="Duel: race a rival over the same rings, win ${fmtAmt(k.prize)} SOL. Details"><span class="spr-x">${xText(k.prize / st)}×</span><span class="spr-t"><b>Race a rival</b><span>${k.waiting ? (k.waiting === 1 ? 'A rival is waiting' : k.waiting + ' rivals waiting') + ' at this stake' : 'Same rings · further wins'}</span></span></button>
      <div class="spr-act"><span class="spr-win">Win <b class="num">${fmtAmt(k.prize)}</b> SOL</span><button class="pill go" id="chDuel" aria-label="Play a duel for ${fmtBet(st)} SOL">Play ${fmtBet(st)}</button></div></div></div>`;
  }
  function potCard() {
    const p = potState;
    if (!p) return '';
    const T = p.theme, me = p.me || {}, open = !p.legacy && p.closesAt - Date.now() >= (p.cutoffMs || POTS.CUTOFF_MS);
    const act = me.blocked ? '<span class="pill off">Not available</span>' : !open ? '<span class="pill off">Closed</span>' : `<button class="pill go" id="chPot" aria-label="Fly today’s pot course for ${fmtBet(p.fee)} SOL">Fly ${fmtBet(p.fee)}</button>`;
    const you = me.best ? `You: ${ordinal(me.place)} · ${pointsText(me.best.score)}` : p.entrants ? p.entrants + (p.entrants === 1 ? ' player' : ' players') + ' in' : 'Nobody in yet';
    return `<div class="cc pot"><div class="cc-h"><span class="cc-k">${ICON.trophy}Daily pot</span><span class="cc-t">Closes in ${leftOf(p.closesAt - Date.now())}<span class="chev">${ICON.chev}</span></span></div><button class="cc-open" data-page="pot" aria-label="Daily pot: ${fmtAmt(p.pool)} SOL. ${T ? T.name : ''}. Details"><span class="cc-big"><span class="num" data-count="${p.pool}">${fmtAmt(p.pool)}</span><span class="unit">SOL</span></span><span class="cc-g">${T ? T.name : 'Today’s course'}</span><span class="cc-s">${T ? T.blurb : ''} · the best three split it</span></button>
      ${p.board.length ? potBoard({ board: p.board.slice(0, 3), me: null }, 3).replace('class="pboard"', 'class="pboard mini"') : ''}
      <div class="cc-act"><span class="cc-v">${you}</span>${act}</div></div>`;
  }
  let potCountAt = 0; // when the pot card's count-up started
  function potCount(fresh) {
    const n = document.querySelector('#cBody .cc-big .num[data-count]');
    if (!n || REDUCED || document.hidden) return; // a hidden tab draws no frames: a count started there would sit at 0.00
    const to = +n.dataset.count, now = performance.now();
    if (fresh) potCountAt = now;
    const k = (now - potCountAt) / 800;
    if (k < 1) countUp(n, to * (1 - Math.pow(1 - k, 3)), to, fmtAmt, 800 * (1 - k));
  }
  // a tab's blocks rise in one after another when you open it; if the tab redraws while they rise (fresh data for
  // the special or the pot), the new blocks pick the rise up where it was instead of starting it again
  let riseAt = { el: null, t0: 0 };
  function riseIn(view, fresh) {
    if (REDUCED || !view || !view.animate) return;
    const now = performance.now();
    if (fresh) riseAt = { el: view, t0: now };
    else if (riseAt.el !== view || now - riseAt.t0 > 760) return;
    const off = now - riseAt.t0;
    view.querySelectorAll('.vcol > :not(.vtitle):not(.dk-cols), .dk-col > *').forEach((c, i) => c.animate([{ opacity: 0, transform: 'translateY(16px)' }, { opacity: 1, transform: 'none' }],
      { duration: 550, delay: Math.min(i, 4) * 40 - off, easing: 'cubic-bezier(.34, 1.56, .64, 1)', fill: 'backwards' }));
  }
  function renderChallenges(keep) {
    const body = $('cBody'), y = body.scrollTop;
    const html = `<div class="vcol"><h2 class="vtitle">Challenges</h2><div class="dk-cols"><div class="dk-col">${beatCard()}${dunkCard()}${specialCard()}</div><div class="dk-col">${duelCard()}${potCard()}</div></div></div>`;
    // the special, the duel and the pot each answer after the tab opens and each redraws it: when an answer changes
    // nothing on the page, keep the page as it is (rebuilding it cost 7 to 20 ms a time on a phone-sized screen, three
    // or four times per open, and restarted the blocks' rise)
    if (keep && body._html === html && body.firstElementChild) { if (specState && prefs.specSeen !== specState.day) { prefs.specSeen = specState.day; saveAll(); syncBadges(); } return; }
    body.innerHTML = body._html = html;
    if (keep) body.scrollTop = y;
    wireChallenges(); potCount(!keep); if (keep) riseIn($('vChallenges'), false);
    requestAnimationFrame(drawDunkSketch);
    if (specState && prefs.specSeen !== specState.day) { prefs.specSeen = specState.day; saveAll(); syncBadges(); }
  }
  function wireChallenges() {
    const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
    document.querySelectorAll('#cBody .spr .pill[data-slot]').forEach((b) => b.addEventListener('click', () => startSpecial(+b.dataset.slot)));
    on('chPot', () => startPot());
    on('chDuel', () => startDuel());
    on('chDunk', () => startDunk(null));
    on('chBeat', () => startDunk(dunkBeat));
    on('chDunkFell', () => startDunk(null, true));
    on('chDunkHard', () => startDunk(null, 'hard'));
    on('chDunkGap', () => startDunk(null, 'gap'));
    on('chDunkPace', () => startDunk(null, false, true));
    on('chDunkSwish', () => startDunk(null, false, false, true));
    on('chDunkYday', () => startDunk(null, false, false, false, false, true));
    on('chDunkBestDay', (e) => startDunk(null, false, false, false, false, e && e.currentTarget ? e.currentTarget.dataset.day : null));
    on('chDunkWatch', () => startDunk(null, false, false, false, true));
    on('chDunkGold', () => startDunk(null, false, false, false, 'gold'));
    on('chBeatX', () => { dunkBeat = null; Sound.click(); renderChallenges(true); });
    on('chDunkShare', () => dunkShareMine());
    on('chDunkWeek', () => dunkShareWeek());
    on('chDunkBoard', () => dunkShareBoard());
    wireStakes($('cBody'), () => renderChallenges(true));
  }

  // ---------------------------------------------------------------- run flow
  // a new run, special, duel, pot attempt or practice starts only from the lobby, or from the last run's result card once
  // it's up: while a run that just ended settles (phase 'over', no card yet) nothing starts behind it
  let resultUp = false;
  const canStart = () => !run.busy && (phase === 'lobby' || (phase === 'over' && resultUp));
  async function startRun() {
    if (!canStart()) return;
    Sound.unlock();
    const bet = prefs.bet;
    run.busy = true;
    let r;
    try {
      r = await bank.start(prefs.di, bet);
      Object.assign(run, { mode: 'run', recipe: null, prize: 0, di: prefs.di, bet, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH);
      run.log = []; run.told = {}; run.share = ''; // every ring of the run, and the goals already announced
      $('lobbyErr').textContent = '';
    } catch (e) {
      $('lobbyErr').textContent = e.message; run.busy = false;
      if (!bank.real && bank.balance() < CFG.minBet) refreshLobby(true); // out of demo SOL: keep the line with its Reset button, not just the error
      if (ui.lobby.classList.contains('hide') || inWin) { toast(e.message); backToLobby(); }
      return;
    }
    run.busy = false;
    stats.runs++; stats.wagered = round9(stats.wagered + bet); saveAll(); // the bet counts toward the specials once the run is over (DemoBank._over)
    enterRun(r.missions);
  }
  // a special level attempt: the entry up front, one long level, the prize for clearing every ring
  async function startSpecial(slot) {
    if (!canStart()) return;
    Sound.unlock();
    run.busy = true;
    let r;
    try {
      r = await bank.special.start(slot, spStake());
      Object.assign(run, { mode: 'special', slot: r.slot, recipe: r.recipe, g: r.grade, n: r.rings, x: r.x, prize: r.prize, di: SP.GRADES[r.grade][0], bet: r.fee, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.seed }, RUN_FRESH);
      run.log = []; run.told = {}; run.share = '';
      if (r.special) specState = r.special;
    } catch (e) {
      run.busy = false;
      const el = nav.page === 'special' ? $('spErr') : null;
      if (el && phase === 'lobby') el.textContent = e.message; else toast(e.message);
      if (phase === 'over') { backToLobby(); setTab('challenges'); }
      return;
    }
    run.busy = false;
    stats.runs++; stats.wagered = round9(stats.wagered + run.bet); saveAll();
    enterRun(r.missions);
  }
  // a duel: the entry up front, one course that gets harder ring by ring, and the rival's flight on it as a ghost
  async function startDuel() {
    if (!canStart()) return;
    Sound.unlock();
    run.busy = true;
    let r;
    try {
      r = await bank.duel.start(duStake());
      Object.assign(run, { mode: 'duel', recipe: null, rival: r.rival, prize: r.prize, di: 0, bet: r.fee, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.seed }, RUN_FRESH);
      run.log = []; run.told = {}; run.share = '';
      if (r.duel) duelState = r.duel;
    } catch (e) {
      run.busy = false;
      const el = nav.page === 'duel' ? $('duErr') : null;
      if (el && phase === 'lobby') el.textContent = e.message; else toast(e.message);
      if (phase === 'over') { backToLobby(); setTab('challenges'); }
      return;
    }
    run.busy = false;
    stats.runs++; stats.wagered = round9(stats.wagered + run.bet); saveAll();
    enterRun(r.missions);
  }
  // a free practice run on the picked mode: the bet is only there to show what a real run would have paid
  async function startPractice() {
    if (!canStart()) return;
    Sound.unlock();
    const r = await PracticeBank.start(prefs.di);
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di: prefs.di, bet: prefs.bet, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH);
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  // The furthest level a player has reached on this difficulty, in a real run or in practice. From level 2 on, the lobby
  // offers free practice from there, so a player stuck on a later level can work on it without flying the ones before
  // it each time. A fresh course every time; practice only, so nothing at stake changes.
  function furthest(di) {
    const lv = (profile.lv && profile.lv[di]) || [];
    let n = 1;
    for (let L = 1; L <= lv.length; L++) if (lv[L - 1] && lv[L - 1][0] > 0) n = L;
    return clamp(Math.max(n, (prefs.pracReach || [])[di] || 1), 1, NL);
  }
  function startPracticeAt(L) {
    if (run.busy || (phase !== 'lobby' && phase !== 'over') || L < 2) return;
    Sound.unlock();
    const di = prefs.di, r = PracticeBank.startFrom(di, L);
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di, bet: prefs.bet, level: L, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { pracAt: L });
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  // a drill from level L (L > 1: Stats' link under the drills, for a best that got that far) keeps no best and no course:
  // the best is the most rings in a drill from level 1
  function startDrill(k, L = 1) {
    if (!DRILL[k] || run.busy || (phase !== 'lobby' && phase !== 'over')) return;
    L = Math.max(1, Math.min(NL, L | 0 || 1));
    Sound.unlock();
    const di = prefs.di, r = PracticeBank.startDrill(di, k, L);
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di, bet: prefs.bet, level: L, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { pracAt: 0, drill: k, drillAt: L });
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  // the kind of ring a drill is offered for after this miss: the ring it ended at, once 3 of the last 5 misses at a
  // ring were at that kind (MISS_KIND, counted by bustTip). Not after a replay, nor in a drill of that kind already.
  function drillOffer() {
    const l = MISS_KIND.last, k = run.lost && !run.watch && run.mode !== 'dunk' ? MISS_KIND.cur : null;
    if (!k || !DRILL[k] || (practicing() && run.drill === k)) return null;
    return l.filter((x) => x === k).length >= 3 ? k : null;
  }
  // Practice, after a miss: fly the same level again, from where the run stood when it began, racing the try before
  // as a pale ghost (the same course, so its taps fly the same path). Free practice only: nothing is at stake.
  const LVL_KEYS = ['level', 'total', 'streak', 'best', 'hoops', 'swishes', 'rims', 'score', 'cleared', 'perfect', 'greens', 'rattles', 'centers', 'shaves', 'mov', 'tilt', 'fires', 'novas', 'levelSeed'];
  const canRetry = () => practicing() && run.lost && !!run.lvlSnap && !!run.lastTry;
  // Practice slowed down: the clock runs at 3/4 speed, so a player can learn a level's timing and then build up to it.
  // The engine, its ticks and the taps are the same (the ball covers the same path, only more slowly); practice only.
  const SLOW_K = 0.75;
  // Watch it again: after a practice miss, the level flies again by itself from the missed try's own taps (the engine
  // is deterministic, so it goes exactly as before), slowing to WATCH_K for the last WATCH_SLOW ticks before the miss,
  // so the player sees what went wrong. The player's taps do nothing while it plays; it counts as no try. Practice only.
  const WATCH_K = 0.4, WATCH_SLOW = 100;
  function watchAgain() {
    if (run.busy || phase !== 'over' || !canRetry()) return;
    Sound.unlock();
    const s = run.lvlSnap, last = run.lastTry;
    Object.assign(run, s, { lost: false, prog: null, tip: '', share: '', lastTry: null, retryOf: null, showGuide: false, watch: { taps: last.taps.slice(), i: 0, end: Infinity } });
    PracticeBank.retry(run.level, run.total, run.streak);
    if (run.log && run.log.length) run.log.pop();
    enterRun(null);
  }
  // where the replay ends: the missed try flown again on a copy of the level (display only)
  function watchEnd(def, taps) {
    const st = E.createState(def);
    let i = 0;
    while (!st.done) { const tap = i < taps.length && taps[i] === st.tick; if (tap) i++; E.step(st, tap); } // the engine ends every level by its own limit
    return st.tick;
  }
  function retryPractice(guide) {
    if (run.busy || phase !== 'over' || !canRetry()) return;
    Sound.unlock();
    const s = run.lvlSnap, last = run.lastTry;
    Object.assign(run, s, { lost: false, prog: null, tip: '', share: '', lastTry: null, retryOf: guide ? null : last, showGuide: !!guide, watch: null, swRun: 0, swFrom: null, newSwBest: false });
    if (run.told) delete run.told.guide; // a retry with a guide ball says what it's for again
    PracticeBank.retry(run.level, run.total, run.streak);
    if (run.log && run.log.length) run.log.pop(); // the missed try's rings: the retry flies the level again
    enterRun(null);
  }
  // After a lost run: fly its last level again for free, racing the try that lost it. The run is settled and its seed
  // spent, so nothing rides on the course; it's practice from that level on (no SOL, XP, missions or trophies).
  const canPracticeLost = () => run.mode === 'run' && run.lost && !!run.lastTry && !!run.levelSeed;
  function practiceLost() {
    if (run.busy || phase !== 'over' || !canPracticeLost()) return;
    Sound.unlock();
    const L = run.level, di = run.di, last = run.lastTry, r = PracticeBank.startAt(di, L, run.levelSeed);
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di, bet: run.bet, level: L, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { retryOf: last, pracAt: L });
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  // A guide for someone new: on free practice levels, until they've cleared GUIDE_UNTIL practice levels (and only
  // while they've played few runs, so players from before this don't get it), a pale "Guide" ball flies a strong bot's
  // path through the same course, in step with theirs. Practice only, so nothing at stake changes; real runs, duels,
  // pots and specials never show it.
  const GUIDE_UNTIL = 3;
  // the most rings passed in one free practice run, per difficulty (prefs, so it stays on this device)
  const pracBest = () => ((prefs.pracBest || [])[run.di] || 0);
  // This visit's practice from level 1, per difficulty (kept in memory only, so a reload starts a new session): how
  // many tries, the first try's rings and the best. Once 3 tries in it has improved, the card says by how much.
  const pracSess = [{ tries: 0, first: 0, best: 0 }, { tries: 0, first: 0, best: 0 }];
  function noteSession() {
    const p = pracSess[run.di]; if (!p) return;
    p.tries++; if (p.tries === 1) p.first = run.hoops; // each miss ends a try, a retry's included (it counts from the run's start)
    p.best = Math.max(p.best, run.hoops);
  }
  // leaving practice for the lobby after 3 or more tries from level 1 since the last word on it: one line on the visit
  function sessionSum() {
    const p = pracSess[run.di];
    if (!p || p.tries < 3 || !p.best || p.tries === p.said) return '';
    p.said = p.tries;
    return 'Practice on ' + E.DIFFS[run.di].name + ': ' + p.tries + ' tries, best ' + ringsText(p.best) + (p.best > p.first ? ', up from ' + p.first + ' on your first' : '') + '.';
  }
  function sessionLine() {
    const p = pracSess[run.di];
    return p && p.tries >= 3 && p.best > p.first ? 'This session: best ' + p.best + ' rings, up from ' + p.first + ' on your first try' : '';
  }
  // The practice record's course: when a practice run from level 1 sets the record, its seeds and each level's taps are
  // kept (prefs.pracRec, per difficulty), so the result card can offer the same course again with the record flying
  // beside as a ghost ("Your record"). Practice only: the seeds are the device's own, nothing is at stake, and a course
  // from another engine version isn't offered (its rings would differ).
  // a kept course read back from the device's save: seeds, a flight per level (taps as numbers) and a ring count, or it isn't offered
  const okRec = (r) => !!r && r.v === E.VERSION && typeof r.s === 'string' && !!r.s && typeof r.c === 'string' && Number.isInteger(r.rings) && r.rings >= 0
    && Array.isArray(r.lv) && r.lv.length <= NL && r.lv.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'number' && Number.isFinite(x)));
  const pracRec = (di) => { const r = (prefs.pracRec || [])[di]; return okRec(r) ? r : null; };
  function keepPracRec() {
    const c = PracticeBank.cur, old = pracRec(run.di);
    if (!practicing() || run.pracAt !== 1 || run.watch || !c || c.fixed || !c.taps || run.hoops < 1 || run.hoops < pracBest() || (old && run.hoops <= old.rings)) return false;
    const lv = []; for (let L = 1; L <= run.level; L++) lv.push((c.taps[L] || []).slice());
    const ends = old && old.s === c.serverSeed && Array.isArray(old.ends) ? old.ends.slice() : undefined; // the same course keeps where its tries ended
    const all = (prefs.pracRec || [null, null]).slice(); all[run.di] = Object.assign({ v: E.VERSION, s: c.serverSeed, c: c.clientSeed, lv, rings: run.hoops }, ends ? { ends } : {});
    prefs.pracRec = all;
    return true;
  }
  // Where tries on the record's own course end: a lost try from level 1 on it adds one at its level (rec.ends), so after
  // 3 tries the card can offer the level that ends most of them as free practice, the record's flight beside it
  function noteRecEnd() {
    const c = PracticeBank.cur, rec = pracRec(run.di);
    if (!practicing() || !run.lost || run.watch || run.drill || run.pracAt !== 1 || !rec || !c || c.serverSeed !== rec.s || c.clientSeed !== rec.c) return;
    const ends = Array.isArray(rec.ends) && rec.ends.length === NL ? rec.ends.slice() : new Array(NL).fill(0);
    ends[run.level - 1]++;
    const all = (prefs.pracRec || [null, null]).slice(); all[run.di] = Object.assign({}, rec, { ends }); prefs.pracRec = all;
  }
  function recHardLevel() {
    const rec = pracRec(run.di), e = rec && Array.isArray(rec.ends) ? rec.ends : null;
    if (!e) return null;
    const total = e.reduce((a, b) => a + (b || 0), 0); let L = 0;
    for (let i = 0; i < e.length; i++) if ((e[i] || 0) > (L ? e[L - 1] : 0)) L = i + 1;
    return total >= 3 && L && e[L - 1] >= 2 && rec.lv[L - 1] ? { L, n: e[L - 1], total } : null;
  }
  // free practice of one level of the record's course, the record's own flight on it beside you; later levels are fresh
  function practiceRecLevel(L) {
    const rec = pracRec(run.di);
    if (!rec || !rec.lv[L - 1] || run.busy || phase !== 'over') return;
    Sound.unlock();
    const di = run.di, r = PracticeBank.startAt(di, L, deriveLevelSeed(rec.s, rec.c, 0, L)), lv = new Array(NL).fill(null); lv[L - 1] = rec.lv[L - 1].slice();
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di, bet: run.bet, level: L, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { pracAt: L, recHard: L, recOf: { lv, rings: rec.rings, friend: null } });
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  let recHardOffer = null; // the record course's hardest level, offered on the result card
  let perfOffer = 0; // the lowest level this run reached that's never been flown perfect (Stats' Perfect levels)
  // a ring drill's best keeps its course the same way (prefs.drillRec, per kind), so it can be sent as a link
  const drillRec = (k) => { const r = Object.prototype.hasOwnProperty.call(prefs.drillRec || {}, k) ? prefs.drillRec[k] : null; return okRec(r) ? r : null; };
  function keepDrillRec() {
    const c = PracticeBank.cur;
    if (!practicing() || !run.drill || run.drillAt > 1 || !(run.hoops > (run.drillFrom || 0)) || run.watch || !c || !c.drill || !c.taps) return false;
    prefs.drillRec = Object.assign({}, prefs.drillRec, { [run.drill]: curDrillRec() });
    return true;
  }
  // this drill run's own course and flight, as a record (a drill best, or a friend's drill beaten to send back)
  function curDrillRec() {
    const c = PracticeBank.cur, lv = [];
    for (let L = 1; L <= run.level; L++) lv.push(((c.taps || {})[L] || []).slice());
    return { v: E.VERSION, s: c.serverSeed, c: c.clientSeed, lv, rings: run.hoops };
  }
  async function startRecCourse(fr) {
    const rec = fr ? fr.rec : pracRec(prefs.di);
    if (!rec || !canStart()) return;
    Sound.unlock();
    if (fr) prefs.di = fr.di;
    const r = PracticeBank.startRec(prefs.di, rec), dk = rec.k && DRILL[rec.k] ? rec.k : null; // a friend's drill flies as that drill (pracAt 0: no practice record)
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di: prefs.di, bet: prefs.bet, level: 1, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { recOf: { lv: rec.lv.map((t) => t.slice()), rings: rec.rings, friend: fr ? fr.name : null } }, dk ? { pracAt: 0, drill: dk } : {});
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  // A practice record's course as a link (#rec=): the difficulty, the engine version, the course's seeds and each
  // level's taps, so a friend can fly the same rings with the record beside them as a ghost. The seeds are the sender's
  // own practice seeds, so nothing rides on them; the rings are counted again from the taps, never taken from the link.
  let friendRec = null; // a friend's record course opened from a link this visit: { di, rec, name }
  function pracRecPack(rec, di, name, k) {
    const t = rec.lv.map((taps) => { let p = 0; return taps.map((x) => { const d = x - p; p = x; return d.toString(36); }).join('.'); }).join('~');
    const j = JSON.stringify(Object.assign({ v: 1, d: di, e: E.VERSION, s: rec.s, c: rec.c, n: String(name || '').slice(0, 16), t }, k ? { k } : {})); // k: a ring drill's course
    return btoa(unescape(encodeURIComponent(j))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function pracRecUnpack(code) {
    try {
      if (code.length > 12000) return null;
      const j = JSON.parse(decodeURIComponent(escape(atob(code.replace(/-/g, '+').replace(/_/g, '/')))));
      if (!j || j.v !== 1 || (j.d !== 0 && j.d !== 1) || j.e !== E.VERSION || typeof j.t !== 'string') return null;
      if (!/^[0-9a-f]{64}$/.test(j.s) || !/^[0-9a-f]{16}$/.test(j.c)) return null;
      const k = j.k == null ? null : Object.prototype.hasOwnProperty.call(DRILL, j.k) ? j.k : undefined;
      if (k === undefined) return null;
      const parts = j.t.split('~'), lv = [];
      if (!parts.length || parts.length > NL) return null;
      let rings = 0;
      for (let L = 1; L <= parts.length; L++) {
        const def = k ? drillDef(deriveLevelSeed(j.s, j.c, 0, L), k, L) : E.generateLevel(deriveLevelSeed(j.s, j.c, 0, L), j.d, L), taps = [];
        let p = 0;
        for (const x of parts[L - 1] ? parts[L - 1].split('.') : []) {
          if (!/^[0-9a-z]{1,4}$/.test(x)) return null;
          const d = parseInt(x, 36);
          if (taps.length && d === 0) return null; // one tap a tick
          p += d; if (p > def.maxTicks) return null;
          taps.push(p);
        }
        const r = E.replay(def, taps);
        rings += r.outcomes.length; lv.push(taps);
        if (r.result !== 'clear') break; // the level the record ended on
      }
      if (rings < 1) return null;
      const name = friendName(j.n);
      return { di: j.d, name, rec: Object.assign({ v: E.VERSION, s: j.s, c: j.c, lv, rings }, k ? { k } : {}) };
    } catch (e) { return null; }
  }
  function pracRecFromHash() {
    const m = /[#&]rec=([A-Za-z0-9_-]+)/.exec(location.hash || '');
    if (!m) return;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* the link stays in the bar */ }
    const f = pracRecUnpack(m[1]);
    if (!f) { toast('That practice link didn’t work.'); return; }
    friendRec = f; prefs.di = f.di; saveAll();
    if (phase === 'lobby') { closePage(true); setTab('play'); refreshLobby(); }
    toast(f.name + '’s ' + (f.rec.k ? DRILL[f.rec.k].short + ' drill' : 'practice course') + ' is on Play: ' + f.rec.rings + ' rings to beat, free.');
  }
  const drillRecShareText = (rec, k) => 'SOL DUNK · ' + DRILL[k].name + ' drill: ' + rec.rings + ' rings. Race my drill, free: ' + shareBase() + '#rec=' + pracRecPack(rec, 0, profile.card.name || '', k);
  const drillBackShareText = (rec, k, of) => 'SOL DUNK · ' + DRILL[k].name + ' drill: ' + rec.rings + ' rings, past ' + of.friend + '’s ' + of.rings + '. Race it back, free: ' + shareBase() + '#rec=' + pracRecPack(rec, 0, profile.card.name || '', k);
  const pracRecShareText = (rec, di) => 'SOL DUNK · Practice record: ' + rec.rings + ' rings on ' + E.DIFFS[di].name + '. Race my course, free: ' + shareBase() + '#rec=' + pracRecPack(rec, di, profile.card.name || '');
  function setPracBest(n) { const b = (prefs.pracBest || [0, 0]).slice(); b[run.di] = n; prefs.pracBest = b; }
  // Practice, swish only, keeps its own record per difficulty: the most swishes in a row in one swish-only go (from the
  // retry that turned it on, through the levels it clears, to the rim that ends it). Display only.
  const pracSwBest = () => ((prefs.pracSw || [])[run.di] || 0);
  function setPracSw(n) { const b = (prefs.pracSw || [0, 0]).slice(); b[run.di] = n; prefs.pracSw = b; }
  const guideOn = () => practicing() && (prefs.pracClears || 0) < GUIDE_UNTIL && stats.runs < 5;
  function guideTaps(def) {
    let best = null;
    for (let k = 0; k < 6; k++) { // the first try that clears the level; otherwise the one that got furthest
      const st = E.createState(def), bot = BOT.createBot('pro', E.makeRng('guide|' + k + '|' + run.levelSeed)), taps = [];
      let tap = true;
      while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = BOT.decide(bot, st); }
      if (st.result === 'clear') return taps;
      if (!best || st.outcomes.length > best.n) best = { taps, n: st.outcomes.length };
    }
    return best.taps;
  }
  // the line under the prompt on a retry: how far the try before got
  // the rings a practice try passed; in a swish-only retry the rim that ended it doesn't count
  const tryRings = () => { const o = run.st ? run.st.outcomes : []; return run.swPrac && o.length && o[o.length - 1] !== 'S' ? o.length - 1 : o.length; };
  function lastTryLine(re, def) {
    const n = re.rings, of = def.hoops.length;
    return n <= 0 ? 'Your last try missed the first ring. The pale ball shows its path.' : 'Your last try passed ' + n + ' of ' + of + ' rings. Beat it.';
  }
  function enterRun(missions) {
    resultUp = false;
    // the button that started the run keeps the keyboard's focus otherwise: Space and Enter would press it again (a
    // second bet, behind the first run's result card) instead of flying, and C and Enter wouldn't reach the checkpoint
    const ae = document.activeElement; if (ae && ae !== document.body && ae.blur) ae.blur();
    closePage(true); endTry(); show(ui.res, false); show(ui.cp, false);
    // on a desktop a run from the Play tab plays in its window, with the sidebar and the bet left in place (quiet);
    // specials and duels, and a window too small for the cards, take the screen
    let win = false;
    if (desk && (run.mode === 'run' || run.mode === 'practice')) {
      if (nav.tab !== 'play') { nav.tab = 'play'; document.body.dataset.tab = 'play'; document.querySelectorAll('#tabbar [data-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === 'play'))); }
      show(ui.lobby, true); sheetTopC = -1;
      win = inWin || enterWin();
    }
    if (!win) { leaveWin(); show(ui.lobby, false); }
    show(vL, false); show(vP, false); show(vC, false); show(vM, false); nav.cover = false;
    ball.lastVis = 0; // a new run lets the old flame die down quietly
    setHudMode(true); setBalance();
    clearCallouts(); clearNotices(); potShown = run.bet; setStreakHud();
    beginLevel(true);
    readyNote(missions);
  }
  // mission SOL that a bet has just released: it waits on the Missions tab (and the result card) for a claim
  function readyNote(m) {
    const sum = m && m.ready ? m.ready.reduce((a, p) => a + p.amount, 0) : 0;
    if (sum > 0) { notice('n-pot', ICON.gift, 'Mission SOL ready', fmtBet(sum) + ' SOL to claim after this run', true); syncBadges(); }
  }

  function beginLevel(first) {
    const sp = course(), du = run.mode === 'duel', pt = run.mode === 'pot', dk = run.mode === 'dunk';
    const def = pt ? POTS.course(run.potSeed, run.theme) : du || dk ? DU.generate(run.levelSeed) : sp ? SP.generate(run.levelSeed, run.recipe, run.g, run.n) : practicing() && run.drill ? drillDef(run.levelSeed, run.drill, run.level) : E.generateLevel(run.levelSeed, run.di, run.level);
    const prev = view.st;
    view.prevHoops = keepBehind(prev);
    view.offset = first && prev ? ball.x + 140 : ball.x + 24;
    run.st = E.createState(def); view.st = run.st; run.taps = []; run.lvlStart = run.total; run.touch = null; run.tip = ''; run.swell = false; run.lastPing = null;
    warmRings(def);
    if (practicing() && run.bestOf && run.bestOf.watch) run.watch = { taps: (run.bestOf.lv[run.level - 1] || []).slice(), i: 0, end: Infinity }; // watching the best run: that level's own taps
    const wa = (practicing() || dk) && run.watch; // watching the missed try again (or today's Daily Dunk try): no ghost, no guide
    if (wa) wa.end = run.bestOf && run.bestOf.watch && run.bestOf.lv[run.level] ? Infinity : watchEnd(def, wa.taps); // the best run slows only on its last level
    const re = !wa && practicing() && run.retryOf; // a practice retry races the try before it on the same course
    const rc = !wa && !re && practicing() && run.recOf && run.recOf.lv[run.level - 1] ? run.recOf.lv[run.level - 1] : null; // the record's own flight on its own course
    const bo = !wa && !re && practicing() && run.bestOf && run.bestOf.lv[run.level - 1] ? run.bestOf.lv[run.level - 1] : null; // the best run's own flight on its course
    const gd = !wa && !re && !rc && (guideOn() || (practicing() && run.showGuide)); // a new player's first practice levels, or a retry that asked for it: a guide ball flies a good path alongside
    const gdSay = gd && !(run.told && run.told.guide); // its line is said on the first level it flies, not again on every level after
    if (gdSay && run.told) run.told.guide = 1;
    run.showGuide = false;
    ghost = du && run.rival ? newGhost(def, run.rival.taps, 'Rival') : (pt || dk) && run.ghostOf ? newGhost(def, run.ghostOf.taps, run.ghostOf.name, run.ghostOf.swOnly) : re ? newGhost(def, re.taps, re.name || 'Last try', re.sw) : rc ? newGhost(def, rc, run.recOf.friend || 'Your record') : bo ? newGhost(def, bo, 'Your best run') : gd ? newGhost(def, guideTaps(def), 'Guide') : null;
    run.beat = re ? re.rings : null; // the ring count to pass to beat the last try
    run.raced = re || null; run.retryOf = null; // the try it raced stays for the result card's strip
    if (practicing()) run.lvlSnap = LVL_KEYS.reduce((o, k) => ((o[k] = run[k]), o), {}); // where the run stood, for a retry
    if (autoBot) autoBot = BOT.createBot(autoBot.p, E.makeRng('auto' + Math.random()));
    settleOffset();
    ball.glide = glideTo(view.offset, def.startY, 0.45, 0, 0);
    ball.fall = null; ball.hidden = false;
    phase = 'ready'; run.goN = 0;
    $('pauseBtn').style.display = noPause() ? 'none' : '';
    run.lvlSw = 0; run.log.push([]);
    // new ground: a regular-run level this player has never reached before on this difficulty (no tries yet) says so on
    // its banner, after the checkpoint choice is made, so it marks the moment without weighing on cashing out
    const fresh = run.mode === 'run' && run.level > 1 && profile.lv[run.di][run.level - 1][0] === 0;
    // practice gets its own: a level past both the furthest practice reach and anything a real run has reached
    const pracFresh = practicing() && !run.drill && !run.watch && run.level > 1 && run.level > ((prefs.pracReach || [])[run.di] || 1) && profile.lv[run.di][run.level - 1][0] === 0;
    // saved at once: a tab closed mid-level settles the run on the next visit (recover), and its try has to be there too
    if (run.mode === 'run') { profile.lv[run.di][run.level - 1][0]++; store.set('profile', profile); }
    else if (practicing() && !run.drill && !run.watch && run.level > ((prefs.pracReach || [])[run.di] || 1)) { const pr = (prefs.pracReach || [1, 1]).slice(); pr[run.di] = run.level; prefs.pracReach = pr; saveAll(); }
    if (dk && run.dk.from) dunkSkip();
    setPips(run.st); setPot(); setStreakHud(); setHeat(run.streak);
    // a level's banner: a streak still burning from the level before says so (it carries on, and the next swish adds to it)
    const hot = !course() && run.streak >= 2 ? run.streak + '-swish streak still going' : '';
    // the last level of a regular run or free practice says so on its banner (after the checkpoint choice is made)
    const lastLvl = !course() && (run.mode === 'run' || practicing()) && !run.watch && run.level === NL;
    // a practice record this level can beat is said ahead of a streak still going: it's the closer goal
    const pl = pracLeft(), nearRec = pl != null && pl > 0 && pl <= NH;
    if (run.level > 1) { banner('Level ' + run.level, fresh ? 'New ground: your first run this far on ' + E.DIFFS[run.di].name : pracFresh ? 'New ground: the furthest you’ve flown on ' + E.DIFFS[run.di].name : lastLvl ? 'Last level: clear it to finish all ' + NL : nearRec ? goalLine() : hot || freshGoal(), fresh || pracFresh ? 1800 : 1400); liveGoals(); sweep(1); boardSay('Level ' + run.level); }
    const nk = sp || du || pt || dk || re || run.drill || (practicing() && run.pracAt > 1 && run.level === run.pracAt) ? '' : newKindLine(def); // a practice drill's first level keeps its own line
    showPrompt(KB ? (run.level === 1 ? 'Press Space to fly' : 'Press Space to go') : run.level === 1 ? 'Tap to fly' : 'Tap to go', dk ? dunkPrompt() : pt ? potPrompt() : du ? (run.rival ? 'Get further than your rival to win ' + fmtAmt(run.prize) + ' SOL' : 'Fly as far as you can. The next player races your mark.') : sp ? 'Clear all ' + def.hoops.length + ' rings to win ' + fmtAmt(run.prize) + ' SOL'
      : re ? lastTryLine(re, def) : bo && run.bestOf.at > 1 && run.level === run.bestOf.at ? 'Level ' + run.level + ' of your best run’s course. It went out at ring ' + (run.bestOf.ringsAt + 1) + ' here, and it flies beside you. Get past it.' : bo && run.level === 1 ? 'Your best run’s course, free. It flies beside you: ' + ringsText(run.bestOf.rings) + '. Beat it.' : rc && run.recHard && run.level === run.recHard ? 'Level ' + run.level + ' of your record course, where most of your tries on it end. Your record flies beside you.' : rc && run.level === 1 && run.drill && run.recOf.friend ? run.recOf.friend + '’s ' + DRILL[run.drill].short + ' drill, free. ' + DRILL[run.drill].line + ' Their best flies beside you: ' + run.recOf.rings + ' rings.' : rc && run.level === 1 ? (run.recOf.friend ? run.recOf.friend + '’s practice course, free. Their record flies beside you: ' + run.recOf.rings + ' rings. Beat it.' : 'Your record course. Your record flies beside you: ' + run.recOf.rings + ' rings. Beat it.') : run.drill && run.drillAt > 1 && run.level === run.drillAt ? DRILL[run.drill].name + ' drill from level ' + run.level + ', free. ' + DRILL[run.drill].line : run.drill && run.level === 1 ? DRILL[run.drill].name + ' drill, free. ' + DRILL[run.drill].line + (drillBest(run.drill) > 0 ? ' Your best: ' + ringsText(drillBest(run.drill)) + '.' : '') : nk ? nk : gdSay ? 'Free practice. Follow the pale ball: it shows a good path through the rings.' : practicing() && run.pracAt > 1 && run.level === run.pracAt ? 'Free practice from level ' + run.level + ': nothing is at stake' : run.level === 1 ? (practicing() ? (pracBest() > 0 ? 'Free practice. Your best: ' + pracBest() + ' rings in a run. Beat it.' : 'Free practice: nothing is at stake') : newPlayer() ? 'Drop down through each ring' : freshGoal()) : '');
    if (practicing() && run.slow && !wa) ui.promptS.textContent = 'Slowed down to 3/4 speed. ' + ui.promptS.textContent;
    if (practicing() && run.swPrac && !wa) ui.promptS.textContent = 'Swish only: a rim ends this try. ' + (run.swRun === 0 && !run.drill && pracSwBest() > 0 ? 'Your best: ' + pracSwBest() + ' in a row. ' : '') + ui.promptS.textContent;
    if (wa) { const w = dk && run.dk.watch, who = w && w.gold ? 'The gold pace, flown by the autopilot.' : w && w.side != null ? 'Today’s try, flown again beside the gold pace.' : 'Today’s try, flown again.'; showPrompt('Replay', run.bestOf && run.bestOf.watch ? (run.level === 1 ? 'Your best run, flown again by itself: ' + ringsText(run.bestOf.rings) + '.' : 'Your best run, level ' + run.level + '.') : w ? who + (w.rings >= run.st.hoops.length ? ' It slows down near the end.' : ' It slows down near ring ' + (w.rings + 1) + ', where it went out.') : 'Your last try, flown again. It slows down near the miss.'); }
    ui.prompt.classList.toggle('watch', !!wa); // a replay flies by itself: no tap hint
  }

  // The first level with a kind of ring the player hasn't met yet (moving rings: Easy from level 2, Hard from 1; tilted
  // rims: Easy from 4, Hard from 2) says what it is, once ever, on the prompt before the first tap. With the bots those
  // rings end two to five times as many tries as still ones (casual: still 6%, moving 15%, tilted 22% of the rings
  // reached), and nothing told a new player they had changed. Regular runs and practice only; display only.
  const NEW_KINDS = [
    ['mov', (h) => h.amp > 0, 'New here: moving rings. Each one rides up and down, so time your drop for where it will be.'],
    ['tilt', (h) => !!h.tilt, 'New here: tilted rims. One side sits higher, so clear it and drop through the middle.']
  ];
  function newKindLine(def) {
    const met = prefs.met || (prefs.met = {});
    for (const [k, has, line] of NEW_KINDS) if (!met[k] && def.hoops.some(has)) { met[k] = 1; saveAll(); return line; }
    return '';
  }
  function settleOffset() { ball.x += ball.ox; ball.y += ball.oy; ball.ox = 0; ball.oy = 0; }
  // A glide carries the ball to the start of a level. It leaves with the ball's own motion and arrives with the
  // motion that comes next (at rest for a run, already flying for the lobby's demo), on a cubic Hermite curve, so
  // there is no jolt at either end. Its speed along the way is the ball's speed, so the flame, lean and spin follow.
  function glideTo(tx, ty, d, v1x, v1y) {
    let vx = ball.vx || 0, vy = ball.vy || 0;
    const vmax = 2 * Math.hypot(tx - ball.x, ty - ball.y) / d + 60, v = Math.hypot(vx, vy);
    if (v > vmax) { vx *= vmax / v; vy *= vmax / v; } // a fast fall bends the path a little, never loops it
    return { fx: ball.x, fy: ball.y, tx, ty, t: 0, d, v0x: vx, v0y: vy, v1x, v1y };
  }
  const AUTO_GO = 6; // seconds a real-money level waits for the first tap
  function beginPlay() {
    hidePrompt();
    const fx = ball.x + ball.ox, fy = ball.y + ball.oy; // where the ball is drawn right now
    ball.glide = null;
    ball.x = view.offset + run.st.ball.x; ball.y = run.st.ball.y; ball.px = ball.x; ball.py = ball.y;
    ball.ox = fx - ball.x; ball.oy = fy - ball.y;
    phase = 'play'; pendingTap = true; acc = DT;
    if (!run.tipped && run.level === 1 && !run.watch) { run.tipped = true; tipOffs++; tipOff(fx, fy); }
  }
  let tipOffs = 0; // how many tip-offs this page has started, for tests
  // The tip-off: the first tap of a run sends a ring of violet light out from the ball (the rings' own violet: a paler
  // tint read grey-lavender on the dark court), a bar of light runs along the LED board and the crowd stirs, with a
  // few phone flashes. Drawn only; none with reduced motion.
  function tipOff(x, y) {
    if (REDUCED) return;
    spawn({ x, y, kind: 3, life: 0.6, max: 0.6, size: RV, grow: 48, ry: 1, lw: 2.2, a: 0.46, color: '#b28aff' });
    spawn({ x, y, kind: 13, life: 0.45, max: 0.45, size: RV, grow: 34, a: 0.2, color: '190,150,255' });
    sweep(1); cheer(0.3, 4);
  }

  const SWELL_SECS = 0.85; // how long before the green ring the crowd starts to murmur
  let autoBot = null; // test hook: window.__solDunk.autoplay('pro')
  const dbg = { freezeOnRim: false, frozen: false, fx: null, hold: false }; // test hooks: freeze on a rim contact, force a flame, hold the frame
  function physicsTick() {
    const st = run.st, b = st.ball;
    ball.px = view.offset + b.x; ball.py = b.y;
    if (autoBot && st.tick > 0 && BOT.decide(autoBot, st)) pendingTap = true;
    const w = run.watch, tap = w ? w.i < w.taps.length && w.taps[w.i] === st.tick && ++w.i > 0 : pendingTap; pendingTap = false;
    if (tap) run.taps.push(st.tick);
    const hi = st.next;
    const ev = E.step(st, tap);
    ball.x = view.offset + b.x; ball.y = b.y; ball.vy = b.vy; ball.vx = b.vx;
    // the green ring coming up: the crowd starts to murmur (the roar comes with the clear, in onClear)
    const nx = st.hoops[st.next];
    if (!run.swell && nx && nx.cp && !st.done && (nx.x - b.x) / Math.max(1, st.speed) < SWELL_SECS) { run.swell = true; Sound.swell(clamp(0.25 + 0.1 * run.level, 0.25, 0.85)); }
    if (ev) handleEvents(ev, st, hi);
    if (ghost && !ghost.st.done && phase === 'play') stepGhost();
  }

  function handleEvents(ev, st, hi) {
    const h = st.hoops[hi];
    if (ev & EV.FLAP) { hopFx(); Sound.flap(ball.fire); }
    if (ev & EV.RIM) { if (h) noteTouch(h, st); rimFx(h, st); if (dbg.freezeOnRim) { dbg.freezeOnRim = false; dbg.frozen = true; phase = 'paused'; acc = 0; } }
    if (ev & EV.SCORE) {
      const o = st.outcomes[st.outcomes.length - 1];
      if (onScore(o, h, st)) return;
    }
    if (ev & EV.CLEAR) { onClear(); return; }
    if (ev & (EV.MISS | EV.FLOOR | EV.BLOCK)) onBust(st.result === 'floor' || st.result === 'wall' ? st.result : st.missKind, h);
  }

  // The first time the ball touches a ring: where along the rim it came down, for the "Rattled in" and "So close"
  // moments and the tip after a miss. m is how far the ball's centre was past the end of the opening (below 0: over
  // the opening). Read only for what the player is shown; the engine never sees it.
  function noteTouch(h, st) {
    if (run.touch && run.touch.h === h) return;
    const t = st.tick * DT, b = st.ball, dx = b.x - h.x, dy = b.y - E.hoopY(h, t), lx = dx * h.c + dy * h.s;
    run.touch = { h, tick: st.tick, m: Math.abs(lx) - E.hoopW(h, t) / 2, far: lx > 0 };
  }
  // a rim hit that still went in after a scare: it came down right at the end of the opening, or sat on the rim a while
  const RATTLE_EDGE = 4, RATTLE_SECS = 0.9, HAIR_EDGE = 3, CENTER_EDGE = 1.5, CLOSE_EDGE = 2;
  const rattled = (h, st) => !!(run.touch && run.touch.h === h && !h.v && (Math.abs(run.touch.m) < RATTLE_EDGE || (st.tick - run.touch.tick) * DT > RATTLE_SECS));

  function onScore(o, h, st) {
    if (o !== 'S' && ((run.mode === 'dunk' && run.dk && run.dk.sw) || (run.swPrac && practicing() && !run.watch))) { onBust('rimhit', h); return true; } // Swish only (and a swish-only practice retry): a rim ends it
    run.hoops++;
    const was = run.streak;
    run.streak = o === 'S' ? run.streak + 1 : 0;
    if (o === 'S') { run.swishes++; run.lvlSw++; if (h.amp) run.mov++; if (h.tilt) run.tilt++; } else run.rims++;
    if (practicing() && !run.watch && !run.drill && !run.swPrac) { const pl = run.plt || (run.plt = {}), q = pl[run.level] || (pl[run.level] = [0, 0]); q[0]++; if (o === 'S') q[1]++; } // practice's swishes by level, against the same level's rate in runs (display only)
    if (!practicing() && !run.watch) { const kt = run.kt || (run.kt = {}), kk = h.v ? 'v' : h.amp > 0 ? 'amp' : h.tilt ? 'tilt' : 'still', t = kt[kk] || (kt[kk] = [0, 0]); t[0]++; if (o === 'S') t[1]++; if (run.mode === 'run') { const lt = run.lt || (run.lt = {}), q = lt[run.level] || (lt[run.level] = [0, 0]); q[0]++; if (o === 'S') q[1]++; } } // rings passed and swished, by kind and, in regular runs, by level (Stats' swish rates; display only)
    run.best = Math.max(run.best, run.streak);
    if (run.streak === 3) run.fires++; else if (run.streak === 5) run.novas++;
    const sp = course();
    const m = sp ? 1 : E.hoopMultiplier(PAY.PAYTABLE[run.di][run.level - 1], o, run.streak);
    const cap = E.DIFFS[run.di].maxWin;
    let capped = false;
    if (!sp) { run.total = run.total * m; if (run.total >= cap) { run.total = cap; capped = true; } }
    const pts = ringPoints(o, run.streak);
    run.log[run.log.length - 1].push(o === 'S' ? (run.streak >= 5 ? 'N' : run.streak >= 3 ? 'F' : 'S') : 'R');
    // past the third fire (or second nova) of a run the callout steps aside: the ring's label names it instead, and the
    // flash, cheer and buzz still play, so a good player's run isn't a stream of the same popup
    run.quietCall = o === 'S' && ((run.streak === 3 && run.fires > 3) || (run.streak === 5 && run.novas > 2));
    run.ends = o !== 'S' && was >= 5 ? was : 0; // a nova streak this rim puts out: scoreFx can fold it into "Saved by the rim"
    scoreFx(o, h, st, m, run.streak, pts);
    view.pulse = 1;
    setPot(true); setPips(st); setHeat(run.streak); bumpScore(o === 'S' && run.streak >= 3);
    if (o === 'S') {
      setStreakHud('pump');
      const s = run.streak;
      if (s >= 3) pulseHeat(s === 3 || s === 5 || s % 5 === 0 ? 1 : 0.35);
      // a streak record broken on the same swish as a streak callout rides on that callout, not on a second popup
      const rec = (s === 3 || s === 5 || (s >= 10 && s % 5 === 0)) && run.mode === 'run' && run.told && !run.told.rec && profile.tot.streak > 1 && s > profile.tot.streak;
      if (rec) run.told.rec = 1;
      // the streak trophy earned on this very swish (Heating up at 3, Supernova at 5, at 10 its own) rides along too:
      // "Supernova" as a callout and then again as a trophy notice read as the game saying it twice
      const tro = run.mode === 'run' && run.told && STREAK_TRO[s], trophy = tro && !profile.ach[tro] && !run.told[tro];
      if (trophy) run.told[tro] = 1;
      const nr = rec || trophy ? ' · ' + [rec && 'new record', trophy && 'new trophy +' + ACH_BY[tro].xp + ' XP'].filter(Boolean).join(', ') : '';
      // a second fire or nova in the same run reads as a comeback, not the same popup again (run.fires and run.novas
      // already count this one)
      const quiet = run.quietCall && !nr;
      if (s === 3) { if (!quiet) callout(run.fires > 1 ? 'Back on fire' : 'On fire', 'Swish streak ×3' + (run.fires > 2 ? ' · fire ' + run.fires + ' this run' : '') + nr, 'fire'); boardSay('On fire'); flash(heatRgb(0), 0.1); buzz([10, 25, 14]); Sound.cheer(0.25); }
      else if (s === 5) { if (!quiet) callout(run.novas > 1 ? 'Supernova again' : 'Supernova', 'Max streak bonus' + nr, 'nova'); boardSay('Supernova'); flash(heatRgb(1), 0.13); buzz([12, 25, 12, 25, 18]); Sound.cheer(0.55); if (run.novas === 1) crowdWave(); }
      else if (s >= 10 && s % 5 === 0) { callout(s === 10 ? 'Unstoppable' : s + ' in a row', s + ' swishes in a row' + nr, 'nova'); boardSay(s === 10 ? 'Unstoppable' : s + ' in a row'); flash(heatRgb(1), 0.14); Sound.cheer(0.85); crowdWave(); }
    } else if (was > 1) { // a 2+ streak was burning: douse() plays the hiss
      setStreakHud('broke');
      // a nova streak (5+) that a rim puts out is named once more as it ends, with the way back, so the loss of the
      // flame reads and the next fire has a target (regular runs and practice; display only)
      // twice a run at most: by the third a player knows how it works, and the hiss and the HUD still mark it
      if (run.endFold) run.endFold = 0; // already said on the green ring's "Saved by the rim"
      else if (was >= 5 && (run.mode === 'run' || practicing()) && (run.endSaid = (run.endSaid || 0) + 1) <= 2) callout(was + '-swish streak', run.endSaid > 1 ? 'A rim ends it' : 'A rim ends it. Swish 3 in a row to light it again');
    }
    addPoints(pts);
    if (capped) { endWin('maxwin'); return true; }
    if (duelClinched()) { duelFinish('clinch'); return true; }
    if (run.mode === 'pot') potLive();
    if (run.mode === 'dunk') dunkLive();
    // a practice retry: past the ring where the last try went out
    let calledBeat = false;
    if (practicing() && run.bestOf && run.bestOf.at > 1 && !run.told.bo && run.hoops > run.bestOf.ringsAt) { run.told.bo = 1; notice('n-pot', ICON.check, 'Past where your best run ended', 'It went out at ring ' + (run.bestOf.ringsAt + 1) + ' of level ' + run.bestOf.at, true); }
    else if (practicing() && run.bestOf && !(run.bestOf.at > 1) && !run.told.bo && run.hoops > run.bestOf.rings) { run.told.bo = 1; notice('n-pot', ICON.check, 'Past your best run', 'Your best regular run got ' + ringsText(run.bestOf.rings), true); }
    if (practicing() && run.recOf && run.recOf.friend && !run.told.fr && run.hoops > run.recOf.rings) { run.told.fr = 1; notice('n-pot', ICON.check, 'Past ' + run.recOf.friend, run.recOf.friend + '’s record was ' + run.recOf.rings + ' rings', true); }
    if (run.beat != null && st.outcomes.length > run.beat && !st.done) { run.beat = null; calledBeat = true; callout('Past your last try', 'Ring ' + st.outcomes.length + ' of ' + st.hoops.length, 'gold'); Sound.best(); buzz([8, 30, 8]); }
    // free practice keeps a record per difficulty: the most rings passed in one practice run. Passing it is called
    // out once (not on a first practice, which has no record to pass), and the card says so after
    if (practicing() && run.pracAt === 1) { // the record is for a run from level 1; one started further on is a drill
      if (run.pracFrom == null) run.pracFrom = pracBest(); // the record as this practice run began
      if (run.hoops > pracBest()) setPracBest(run.hoops);
      // one ring from the record: a tie is called out once, so the next ring is felt as the one that beats it
      if (run.pracFrom >= 5 && run.hoops === run.pracFrom && !run.tiedPrac && !calledBeat && !st.done) { run.tiedPrac = true; callout('Tied your best', run.hoops + ' rings. The next one beats it', 'gold'); }
      if (run.pracFrom > 0 && run.hoops > run.pracFrom && !run.newPracBest) {
        run.newPracBest = true;
        if (!calledBeat) { callout('New practice best', run.hoops + ' rings, past your ' + run.pracFrom, 'gold'); Sound.best(); buzz([8, 30, 8]); }
      }
    }
    // a regular run chasing the most rings in a run (stats.ringRun, set only when the run ends): tying it is called
    // out once, so the next ring is felt as the one that beats it, and passing it gets one notice. Records of 5 or more
    if (run.mode === 'run') {
      if (run.ringFrom == null) run.ringFrom = stats.ringRun || 0; // the record as this run began
      if (run.ringFrom >= 5 && run.hoops === run.ringFrom && !run.told.rt && !st.done) { run.told.rt = 1; callout('Tied your record', run.hoops + ' rings in a run. The next one beats it', 'gold'); }
      if (run.ringFrom >= 5 && run.hoops > run.ringFrom && !run.told.rb) { run.told.rb = 1; notice('n-pot', ICON.check, 'New record', 'Most rings in a run, past your ' + run.ringFrom, true); Sound.best(); buzz([8, 30, 8]); }
    }
    // a ring drill keeps its own best, the most rings in one drill run of that kind; passing it is called out once
    if (practicing() && run.drill && run.drillAt === 1 && !run.watch) {
      if (run.drillFrom == null) run.drillFrom = drillBest(run.drill);
      if (run.hoops > drillBest(run.drill)) setDrillBest(run.drill, run.hoops);
      if (run.drillFrom > 0 && run.hoops > run.drillFrom && !run.newDrillBest) {
        run.newDrillBest = true;
        if (!calledBeat) { callout('New drill best', run.hoops + ' ' + DRILL[run.drill].short + ', past your ' + run.drillFrom, 'gold'); Sound.best(); buzz([8, 30, 8]); }
      }
    }
    // practice, swish only: its own record, the most swishes in a row in one go; passing it is called out once (a
    // drill's swish-only go keeps no record: its rings are all of one kind)
    if (run.swPrac && practicing() && !run.watch) {
      if (run.swFrom == null) run.swFrom = pracSwBest();
      run.swRun++;
      if (!run.drill && run.swRun > pracSwBest()) setPracSw(run.swRun);
      if (!run.drill && run.swFrom > 0 && run.swRun > run.swFrom && !run.newSwBest) {
        run.newSwBest = true;
        if (!calledBeat && !run.newPracBest) { callout('New swish only best', run.swRun + ' in a row, past your ' + run.swFrom, 'gold'); Sound.best(); buzz([8, 30, 8]); }
      }
    }
    firstGot(h);
    // one ring left in the level: the green ring pings once as it comes into view, with a soft rising two-note cue,
    // so the finish is felt coming (display and sound only)
    if (st.hoops.length >= 3 && st.hoops.length - st.outcomes.length === 1) run.lastPing = st.hoops[st.outcomes.length];
    liveGoals();
    return false;
  }
  // The first moving ring and the first tilted rim a player ever gets through are called out once each, closing the
  // loop on the first-meeting line (NEW_KINDS): those rings end far more tries than still ones (casual bot: 15% and 22%
  // of moving and tilted rings reached, against 6%), so getting one is worth a moment. Display and sound only.
  // A swish through that first ring in a regular run usually earns its trophy too (Moving target, Angles): the trophy
  // rides on this callout (" · new trophy +15 XP"), so the same moment isn't said again as a notice a beat later.
  const FIRST_GOT = [
    ['mov', (h) => h.amp > 0, 'Timed it', 'Your first moving ring', 'moving'],
    ['tilt', (h) => !!h.tilt && !h.v, 'Over the high side', 'Your first tilted rim', 'tilted'] // an upright ring's tilt is its standing up, not a raised side
  ];
  function firstGot(h) {
    const got = prefs.got || (prefs.got = {});
    for (const [k, has, t, s, tro] of FIRST_GOT) if (!got[k] && !GOT_PENDING[k] && has(h)) {
      GOT_PENDING[k] = 1; // spent once it is on screen, not when queued
      const trophy = run.mode === 'run' && run.told && run.streak > 0 && !profile.ach[tro] && !run.told[tro]; // run.streak > 0: this ring was a swish
      if (trophy) run.told[tro] = 1;
      callout(t, s + (trophy ? ' · new trophy +' + ACH_BY[tro].xp + ' XP' : ''), 'gold', () => { delete GOT_PENDING[k]; got[k] = 1; saveAll(); Sound.cheer(0.3); buzz([8, 30, 8]); });
      return;
    }
  }
  function addPoints(n) {
    run.score += n;
    const b = profile.best[run.di];
    if (run.mode === 'run' && !run.newBest && b > 0 && run.score > b) {
      run.newBest = true;
      // says it's points: a rings record ("New record", "past your 11") can come up seconds before
      callout('New best score', 'Past your best of ' + pointsText(b), 'gold'); Sound.best(); Sound.cheer(0.4); cheer(0.55); buzz([8, 30, 8]);
    }
  }

  function onClear() {
    phase = 'clearing';
    run.cleared++;
    if (run.streak > 0) run.greens++; // the level's last ring, the green one, was a swish
    if (run.mode === 'special') { specialFinish(true); return; }
    if (run.mode === 'duel') { duelFinish('clear'); return; }
    if (run.mode === 'pot') { potFinish('clear'); return; }
    if (run.mode === 'dunk') { dunkFinish('clear'); return; }
    if (run.mode === 'run') {
      const rec = profile.lv[run.di][run.level - 1];
      // a level that had beaten every earlier try (3 or more) is finally cleared: the checkpoint's record has been
      // saying "You haven't cleared level N yet in M tries", so the moment it falls gets said. Display only.
      if (rec[1] === 0 && rec[0] >= 3 && run.level < NL) callout('Finally', 'Level ' + run.level + ' cleared on try ' + rec[0], 'gold');
      rec[1]++; store.set('profile', profile); // kept even if the tab closes before the checkpoint is answered
    }
    if (practicing() && !run.watch) { prefs.pracClears = (prefs.pracClears || 0) + 1; saveAll(); } // counts toward a new player's guide (guideOn)
    if (practicing() && !run.watch) {
      const pk = (run.drill ? run.drill + ':' : '') + run.di + ':' + run.level, n = PRAC_MISS[pk] || 0; PRAC_MISS[pk] = 0;
      if (n >= 3 && run.level < NL) callout('Finally', 'Level ' + run.level + ' cleared after ' + n + ' misses', 'gold');
      // a level cleared slowed down has been learned: the next one flies at full speed, the build-up slowing is for
      // (SLOW_K). Another miss offers "Retry slowed down" again. Practice only, so nothing at stake changes.
      if (run.slow && run.level < NL) { run.slow = false; callout('Cleared at 3/4 speed', 'Level ' + (run.level + 1) + ' is back to full speed', 'gold'); }
    }
    if (!REDUCED) view.shake = Math.max(view.shake, 2);
    greenLight();
    confetti(ball.x, ball.y - 30, 56);
    cheer(0.75);
    Sound.checkpoint(); buzz([12, 40, 12]);
    if (run.swell) Sound.cheer(clamp(0.2 + 0.08 * run.level, 0.2, 0.7)); // the murmur breaks into a cheer
    // perfect levels back to back are counted on the callout ("2 in a row"): a pro bot strings two on about 1 Easy
    // level in 14, a good one 1 in 100. Display only.
    run.perfRow = run.lvlSw === NH ? (run.perfRow || 0) + 1 : 0;
    if (run.lvlSw === NH) {
      run.perfect++;
      // the levels ever flown perfect, a bit a level per difficulty (Stats' Perfect levels card; regular runs and
      // free practice, not drills or watching a try again). Display only
      let pc = 0;
      if ((run.mode === 'run' || practicing()) && !run.watch && !run.drill) {
        const pl = Array.isArray(prefs.perfLv) ? prefs.perfLv.slice(0, E.DIFFS.length) : [], b = 1 << (run.level - 1);
        while (pl.length < E.DIFFS.length) pl.push(0);
        if (!((pl[run.di] | 0) & b)) { pl[run.di] = (pl[run.di] | 0) | b; prefs.perfLv = pl; (run.newPerf || (run.newPerf = [])).push(run.level); if (run.mode === 'run') { const lr = profile.lv[run.di] && profile.lv[run.di][run.level - 1]; run.perfTry = lr ? lr[0] | 0 : 0; } notePerfNew(run.di, run.level, run.mode === 'run' ? run.perfTry : 0); saveAll(); for (let m = pl[run.di] & ((1 << NL) - 1); m; m &= m - 1) pc++; }
        keepPerfFlight(run.di, run.level, run.levelSeed, run.taps);
      }
      // a level flown perfect for the first time, once two or more are collected, says how many of the eight are in
      // the Perfect level trophy earned on this very level rides on the callout, as a streak's trophy does on its own:
      // "Perfect level" as a callout and again as a trophy notice a moment later read as the game saying it twice
      const ptro = run.mode === 'run' && run.told && !profile.ach.perfect && !run.told.perfect;
      if (ptro) run.told.perfect = 1;
      callout(run.perfRow >= 2 ? run.perfRow + ' perfect in a row' : 'Perfect level', (pc >= 2 ? `${pc} of ${NL} levels now flown perfect · +${PERFECT_BONUS}` : `${NH} of ${NH} swishes · +${PERFECT_BONUS}`) + (ptro ? ' · new trophy +' + ACH_BY.perfect.xp + ' XP' : ''), 'gold');
      flash('20,241,149', 0.14); Sound.perfect(); Sound.applause(0.45); confetti(ball.x, ball.y - 30, 40);
      addPoints(PERFECT_BONUS); view.pulse = 1; cheer(1, 10); crowdWave(); courtSweep(); boardSay(run.perfRow >= 2 ? run.perfRow + ' perfect in a row' : 'Perfect level');
      pipWave();
    }
    if (run.level < NL) liveGoals();
    ball.glide = null;
    ball.fall = { vx: Math.max(120, run.st.ball.vx), vy: -240, hover: true, t: 0 };
    if (run.level >= NL) { endWin('final'); return; }
    const L = run.level;
    keepLvTaps(L, run.taps);
    runBank().level(L, run.taps.slice()).then((r) => {
      if (r.status !== 'checkpoint' || Math.abs(r.total - run.total) > 1e-9) return verifyFail();
      setTimeout(() => showCheckpoint(), REDUCED ? 100 : CALL.busy ? 900 : 450);
    }).catch(netFail);
  }

  // After a miss, one short line on which way to adjust, so a miss reads as something to fix rather than bad luck.
  // Shown while a player is new (and in practice), and whenever the miss was close. Worked out from what the ball
  // did; it changes nothing in the run.
  const TIP_RUNS = 40;
  // A ball that flew over a ring: how far above the ring's plane it passed the far side, in ball radii. Casual bots put
  // the middle of these at about 2.6 radii; about 1 in 6 pass within 0.8 (a "So close") and 1 in 4 beyond 5. Read only for
  // what the player is shown; the engine never sees it.
  const OVER_CLOSE = 0.8, OVER_JUST = 1.5, OVER_WELL = 5;
  function overBy(h, st) {
    const b = st.ball, dx = b.x - h.x, dy = b.y - E.hoopY(h, st.tick * DT);
    return Math.abs(-dx * h.s + dy * h.c) / E.PHYS.R;
  }
  // The same kind of miss again and again is a habit, and worth naming even after the first TIP_RUNS runs, when tips
  // otherwise go quiet: "long" (the back of the rim, or over), "short" (the front of the rim) and "under" are counted
  // across runs in this visit, and from the third in a row the tip leads with it. Any other miss resets the count.
  const MISS_RUN = { k: '', n: 0 };
  // practice misses at each level since it was last cleared, this visit only (practice keeps no per-level record):
  // a level that ended 3 or more practice tries in a row is finally cleared, and that moment gets said. Display only.
  const PRAC_MISS = {};
  // Stuck on a practice level (its 3rd try in a row ended there this visit, see PRAC_MISS): the tip points to the
  // retry that helps most, once per level a visit: slowed down to learn the timing, or, already slowed, the guide ball
  // to see a way through. The buttons are on the card already; this says which one to try. Practice only.
  const STUCK_TOLD = {};
  function stuckTip(tip) {
    if (!practicing() || run.watch || !tip) return tip;
    const pk = (run.drill ? run.drill + ':' : '') + run.di + ':' + run.level;
    if ((PRAC_MISS[pk] || 0) < 3 || STUCK_TOLD[pk] === (run.slow ? 2 : 1)) return tip;
    if (!run.slow && !STUCK_TOLD[pk]) { STUCK_TOLD[pk] = 1; return tip + ' Stuck here? Retry slowed down to learn its timing.'; }
    if (run.slow && !run.showGuide && !guideOn()) { STUCK_TOLD[pk] = 2; return tip + ' Still stuck? Retry with a guide ball to see a way through.'; }
    return tip;
  }
  const MISS_KIND = { last: [], cur: '', told: {}, name: { amp: 'Moving rings', tilt: 'Tilted rims', v: 'Doors' } };
  const MISS_HABIT = { long: 'went long', short: 'fell short', under: 'went under' };
  function bustTip(kind, h, hair, over) {
    // a replay (Watch it again, or today's Daily Dunk try flown again) shows its own miss's tip, and counts toward no
    // habit or ring kind: the same miss watched three times is not three misses
    if (run.watch) { MISS_KIND.cur = ''; return missTip(kind, h, hair, over); }
    const up = h && h.v, far = run.touch && run.touch.h === h ? run.touch.far : true;
    const k = up ? '' : kind === 'rimout' ? (far ? 'long' : 'short') : kind === 'over' ? 'long' : kind === 'under' ? 'under' : '';
    MISS_RUN.n = k && k === MISS_RUN.k ? MISS_RUN.n + 1 : k ? 1 : 0; MISS_RUN.k = k;
    const tip = missTip(kind, h, hair, over);
    // the kind of ring that keeps ending runs: from 4 of the last 5 misses at a ring, said once a visit for each kind
    // (every miss is counted, also one the habit line below speaks for, so "your last 5 runs" are the last 5)
    const rk = h ? (h.v ? 'v' : h.amp ? 'amp' : h.tilt ? 'tilt' : 'still') : '';
    MISS_KIND.cur = rk; // this miss's kind of ring, for the drill the result card offers (drillOffer)
    // a ring drill's misses are all at its one kind of ring, so they count toward no "kind that keeps ending runs"
    const drill = practicing() && !!run.drill;
    if (rk && !drill) { MISS_KIND.last.push(rk); if (MISS_KIND.last.length > 5) MISS_KIND.last.shift(); }
    if (MISS_RUN.n >= 3 && tip) return 'Your last ' + Math.min(MISS_RUN.n, 9) + ' misses all ' + MISS_HABIT[k] + '. ' + tip;
    const same = MISS_KIND.last.filter((x) => x === rk).length;
    if (tip && rk && rk !== 'still' && !drill && same >= 4 && !MISS_KIND.told[rk]) { MISS_KIND.told[rk] = 1; return MISS_KIND.name[rk] + ' ended ' + same + ' of your last ' + MISS_KIND.last.length + ' runs. ' + tip; }
    return hair || practicing() || stats.runs <= TIP_RUNS ? tip : '';
  }
  function missTip(kind, h, hair, over) {
    if (kind === 'rimhit') return 'Swish only: that ring went in off the rim. Aim for the middle and keep the ball off the rim.';
    const up = h && h.v; // an upright ring is a gate: over and under are about height
    if (kind === 'rimout') {
      if (up) return 'It clipped the edge of the gate. Aim for the middle of it.';
      const far = run.touch && run.touch.h === h ? run.touch.far : true;
      // on a tilted rim, say which end it was, the raised one or the low one, so the tilt reads as the thing to learn
      const end = h && h.tilt ? ((far ? 1 : -1) * h.s < 0 ? 'raised ' : 'low ') : '';
      const rim = h && h.tilt ? ' of the tilted rim' : ' of the rim';
      return 'It caught the ' + end + (far ? 'back' : 'front') + rim + (hair ? ', by a hair. ' : '. ') + (far ? 'Drop a touch sooner.' : 'Drop a touch later.');
    }
    if (kind === 'over' && !up && over != null && over < OVER_JUST) return 'It skimmed just over the ring. Start dropping a touch sooner.';
    if (kind === 'over' && !up && over != null && over > OVER_WELL) return 'It flew well over the ring. Stop tapping sooner and let it fall.';
    if (kind === 'over') return up ? 'It went over the gate. Fly a little lower.' : 'It flew over the ring. Start dropping a little sooner.';
    if (kind === 'under') return up ? 'It went under the gate. Fly a little higher.' : 'It went under the ring. Stay a little higher.';
    if (kind === 'floor') return 'It fell to the floor. Tap a little more often.';
    if (kind === 'wall') return 'It touched a wall. Keep a little more height over them.';
    return '';
  }
  // The death cam: after a miss the ball doesn't drop on a made-up path. A copy of the level carries on from the moment
  // of the miss with no more taps, so the ball really bounces off the rim or sails on past the ring, in slow motion at
  // first so the player sees what happened. The copy is only drawn: the run, its taps and its payout are already
  // settled and never see it. A floor or wall miss keeps the plain fall.
  function deathCam(kind) {
    if (REDUCED || kind === 'floor' || kind === 'wall' || !run.st || typeof structuredClone !== 'function') return null;
    let sim;
    try { sim = structuredClone(run.st); } catch (e) { return null; }
    view.st = sim; // the rings move on with the copy's clock
    return { sim, acc: 0, t: 0, ts: CAM_SLOW, hover: false };
  }
  const CAM_SLOW = 0.22, CAM_HOLD = 0.32, CAM_EASE = 0.75, CAM_MAX = 2.4;
  const camScale = (t) => t < CAM_HOLD ? CAM_SLOW : t > CAM_HOLD + CAM_EASE ? 1 : CAM_SLOW + (1 - CAM_SLOW) * (1 - Math.cos(Math.PI * (t - CAM_HOLD) / CAM_EASE)) / 2;
  const bustWait = () => REDUCED ? 200 : ball.fall && ball.fall.sim ? 900 : 650;
  const BUST_TITLES = { rimhit: 'Rim hit', rimout: 'Rimmed out', over: 'Over the rim', under: 'Under the rim', floor: 'Hit the floor', wall: 'Hit a wall', timeout: 'Out of time' };
  function onBust(kind, h) {
    phase = 'over';
    run.lost = true; run.lastPing = null; setHeat(0); // the flame goes out with the run
    if (run.mode === 'run' || run.mode === 'practice') { ui.mult.classList.add('lost'); ui.potCap.classList.add('lost'); }
    clearCallouts(); clearNotices();
    if (run.log && run.log.length) run.log[run.log.length - 1].push('X');
    if (practicing() && !run.watch) { const pk = (run.drill ? run.drill + ':' : '') + run.di + ':' + run.level; PRAC_MISS[pk] = (PRAC_MISS[pk] || 0) + 1; }
    if (run.streak > 1) setStreakHud('broke');
    const lostPot = run.bet * run.total;
    if (h && kind !== 'wall') hoopVis(h).flash = -1;
    const hair = kind === 'rimout' && run.touch && run.touch.h === h && !h.v && Math.abs(run.touch.m) < HAIR_EDGE;
    const over = kind === 'over' && h && !h.v && run.st ? overBy(h, run.st) : null;
    run.tip = bustTip(kind, h, hair, over);
    run.tip = stuckTip(run.tip);
    ball.fall = deathCam(kind) || { vx: run.st.ball.vx * 0.6, vy: Math.min(run.st.ball.vy, 200), hover: false, t: 0 };
    const close = hair || (over != null && over < OVER_CLOSE);
    if (close) floatText(view.offset + h.x - 10, E.hoopY(h, run.st.tick * DT) - 70, 'So close', null, '#ffffff', 19);
    if (close || (h && h.cp && kind !== 'wall')) crowdGroan(); // a near miss, or the green ring itself missed: the stands groan
    // a rim-out marks the end of the rim the ball came down on, so the eye goes to what decided it
    if (kind === 'rimout' && !REDUCED && h && !h.v && run.touch && run.touch.h === h) {
      const t = run.st.tick * DT, sd = run.touch.far ? 1 : -1, half = E.hoopW(h, t) / 2;
      const px = view.offset + h.x + sd * half * h.c, py = E.hoopY(h, t) + sd * half * h.s;
      spawn({ x: px, y: py, kind: 3, life: 0.9, max: 0.9, size: P.RP + 2, grow: 26, lw: 3, a: 0.7, ry: 1, color: '#ffffff' });
      spawn({ x: px, y: py, kind: 13, life: 0.7, max: 0.7, size: 14, grow: 30, a: 0.35, color: '255,255,255' });
    }
    if (!REDUCED) {
      view.shake = 7;
      const floor = kind === 'floor', ix = ball.x, iy = floor ? W.FLOOR - 2 : ball.y;
      spawn({ x: ix, y: iy, kind: 13, life: 0.45, max: 0.45, size: RV * 1.5, grow: 90, ry: floor ? 0.35 : 1, a: 0.34, color: '226,214,255' });
      spawn({ x: ix, y: iy, kind: 3, life: 0.55, max: 0.55, size: RV, grow: 70, lw: 4, a: 0.4, ry: floor ? 0.2 : RING_RY, color: '#d6c8f5' });
      for (let i = 0; i < 12; i++) { const a = floor ? rnd(-Math.PI, 0) : rnd(0, Math.PI * 2), sp = rnd(90, 260); spawn({ x: ix, y: iy, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp * (floor ? 0.8 : 1), g: 700, life: rnd(0.35, 0.6), max: 0.6, size: rnd(1.5, 3), color: i % 3 ? '#b9a7e6' : '#ffffff', kind: 0, drag: 1.6 }); }
      if (floor) for (let i = 0; i < 5; i++) spawn({ x: ix + rnd(-14, 14), y: iy - 2, vx: rnd(-60, 60), vy: rnd(-70, -20), life: rnd(0.5, 0.8), max: 0.8, size: RV * rnd(0.5, 0.8), kind: 7, drag: 2 });
    }
    Sound.bust(); buzz([30, 60, 50]);
    if (run.mode === 'special') { specialFinish(false, kind); return; }
    if (run.mode === 'duel') { duelFinish('bust', kind); return; }
    if (run.mode === 'pot') { potFinish('bust', kind); return; }
    if (run.mode === 'dunk') { dunkFinish('bust', kind); return; }
    const L = run.level, taps = run.taps.slice();
    keepLvTaps(L, taps);
    runBank().level(L, taps).then((r) => {
      if (r.status !== 'bust') return verifyFail();
      if (practicing()) {
        run.prog = null; run.lastTry = { taps, rings: tryRings(), of: run.st ? run.st.hoops.length : 0, sw: !!run.swPrac, o: logRow() };
        setTimeout(() => showResult('Practice: ' + (BUST_TITLES[kind] || 'Missed').toLowerCase(), 'Out', 'loss', run.drill ? `${DRILL[run.drill].name} drill: out on level ${L}. Nothing was bet.` : `A real run would have lost its ${fmtBet(run.bet)} SOL bet on level ${L}`), bustWait()); return;
      }
      run.serverSeed = r.serverSeed || '';
      run.lastTry = { taps, rings: tryRings(), of: run.st ? run.st.hoops.length : 0, sw: !!run.swPrac };
      record(0, 'bust', r.missions);
      setTimeout(() => showResult(BUST_TITLES[kind] || 'Missed', '−' + fmtBet(run.bet), 'loss', run.total > 1 + 1e-9 ? `Your run was worth ${fmtAmt(lostPot)} SOL on level ${L}` : `You lost your ${fmtBet(run.bet)} SOL bet on level ${L}`), bustWait()); // before the pot grows it's only the bet
    }).catch(netFail);
  }

  async function cashOut() {
    if (phase !== 'checkpoint' || run.busy || !armed(ui.cp)) return;
    run.busy = true;
    try {
      const r = await runBank().cashout();
      run.serverSeed = r.serverSeed || '';
      run.busy = false;
      phase = 'over';
      hideStreak(); clearNotices();
      winFx(1);
      show(ui.cp, false);
      if (practicing()) { run.prog = null; showResult('Practice: cashed out', fmtMult(run.total), 'even', run.drill ? `${DRILL[run.drill].name} drill: ended after level ${run.level}. Nothing was bet.` : `A ${fmtBet(run.bet)} SOL bet would have paid ${fmtAmt(run.bet * run.total)} SOL`); return; }
      record(r.payout, 'cashout', r.missions);
      const profit = r.payout - run.bet; // cashing out at 1.00× gives the bet back: no green +0
      if (profit < 0.00005) showResult('Cashed out', fmtAmt(r.payout), 'even', `Your bet back · ${fmtMult(run.total)} after level ${run.level}`); // the bet itself, not a bare 0: Easy's first two levels pay 1x, so this card is common
      else showResult('Cashed out', '+' + fmtSol(profit), 'win', `${fmtAmt(r.payout)} SOL · ${fmtMult(run.total)} after level ${run.level}`, profit);
    } catch (e) { run.busy = false; netFail(e); }
  }

  function endWin(kind) {
    phase = 'over';
    clearCallouts(); clearNotices(); hideStreak();
    const L = run.level;
    keepLvTaps(L, run.taps);
    runBank().level(L, run.taps.slice()).then((r) => {
      if (r.status !== kind || Math.abs(r.total - run.total) > 1e-9) return verifyFail();
      if (practicing()) { run.prog = null; winFx(1.3); setTimeout(() => showResult(kind === 'maxwin' ? 'Practice: max win' : 'Practice: all ' + NL + ' levels', fmtMult(run.total), 'even', run.drill ? `${DRILL[run.drill].name} drill: all ${NL} levels. Nothing was bet.` : `A ${fmtBet(run.bet)} SOL bet would have paid ${fmtAmt(run.bet * run.total)} SOL`), 700); return; }
      run.serverSeed = r.serverSeed || '';
      winFx(kind === 'maxwin' ? 1.6 : 1.3);
      record(r.payout, kind, r.missions);
      const t = kind === 'maxwin' ? 'Max win' : 'Champion';
      const s = kind === 'maxwin' ? `${E.DIFFS[run.di].maxWin}× cap · ${fmtAmt(r.payout)} SOL` : `All ${NL} levels · ${fmtAmt(r.payout)} SOL`;
      setTimeout(() => showResult(t, '+' + fmtSol(r.payout - run.bet), 'win', s, r.payout - run.bet), 700);
    }).catch(netFail);
  }

  function verifyFail() {
    phase = 'over';
    toast('That run could not be verified. Your balance was refreshed.');
    setBalance(); backToLobby();
  }
  function netFail(e) { toast(e && e.message ? e.message : 'Connection problem. Try again.'); phase = 'over'; setBalance(); backToLobby(); }

  // ---------------------------------------------------------------- duels: the rival's flight as a ghost, and the finish
  // The rival's taps are replayed on the same course, tick for tick beside the player's own, and drawn as a pale ball
  // at the ball's own size. It only shows where the rival was: the two never touch.
  let ghost = null;
  function newGhost(def, taps, label, swOnly) { const st = E.createState(def); return { st, taps, label: label || 'Rival', swOnly: !!swOnly, ti: 0, x: st.ball.x, y: st.ball.y, px: st.ball.x, py: st.ball.y, a: 1 }; }
  function stepGhost() {
    const g = ghost, s = g.st, was = s.outcomes.length;
    g.px = s.ball.x; g.py = s.ball.y;
    const tap = g.ti < g.taps.length && g.taps[g.ti] === s.tick;
    if (tap) { g.ti++; g.kick = 1; } // its wings beat on its own taps (drawGhost)
    E.step(s, tap);
    g.x = s.ball.x; g.y = s.ball.y;
    if (g.swOnly && s.outcomes.length !== was && s.outcomes[s.outcomes.length - 1] !== 'S') s.done = true; // Swish only: its rim ends it too
    if (s.outcomes.length !== was) setPot();
    if (s.done) ghostGone(g);
    if (s.done && run.mode === 'duel') rivalOut();
  }
  // the ghost's flight ends: where it went out, its light breaks into a faint ring and a few motes that drift up and
  // fade (pale green if it flew the whole course), so you see where it stopped. Display only; none with reduced motion.
  function ghostGone(g) {
    if (REDUCED) return;
    const x = view.offset + g.x, y = g.y, clear = g.st.result === 'clear', col = clear ? '#a6ffd6' : '#c4a6ff';
    spawn({ x, y, kind: 3, life: 0.6, max: 0.6, size: P.R, grow: 26, ry: 1, lw: 2, a: 0.45, color: col });
    spawn({ x, y, kind: 13, life: 0.5, max: 0.5, size: P.R, grow: 20, a: 0.16, color: clear ? RING_GLOW.cp : '190,150,255' });
    for (let i = 0; i < 6; i++) { const a = rnd(0, Math.PI * 2), sp = rnd(25, 60); spawn({ x: x + Math.cos(a) * P.R * 0.6, y: y + Math.sin(a) * P.R * 0.6, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 40, life: rnd(0.5, 0.8), max: 0.8, size: rnd(1, 1.8), color: col, kind: 0, drag: 1.6 }); }
  }
  function rivalOut() {
    const n = ghost.st.outcomes.length;
    if (ghost.st.result === 'clear') { notice('n-pot', ICON.versus, 'Your rival cleared the course', 'Clear it with a better score to win', true); return; }
    if (duelClinched()) { duelFinish('clinch'); return; }
    notice('n-pot', ICON.versus, 'Your rival is out', run.hoops === n ? 'Pass the next ring to win' : 'Pass ring ' + (n + 1) + ' to win', true);
  }
  // past a rival who's out: the duel is won, and there's nothing left to fly for
  const duelClinched = () => !!(run.mode === 'duel' && ghost && ghost.st.done && ghost.st.result !== 'clear' && run.hoops > ghost.st.outcomes.length);
  function drawGhost(c, alpha, dt) {
    const g = ghost;
    if (g.st.done || phase === 'over') g.a = Math.max(0, g.a - dt * 1.6); // out, or the player's own flight is over
    if (g.a <= 0.01 || g.st.tick === 0) return;
    const x = view.offset + g.px + (g.x - g.px) * alpha, y = g.py + (g.y - g.py) * alpha, R = P.R - 1;
    c.save();
    // a faint violet halo (the rings' violet: the old lavender read as grey), so the ghost reads as a light flying beside you, not a grey disc (outside the ball's outline only adds light)
    c.globalCompositeOperation = 'lighter'; softGlow(c, x, y, R * 2.4, R * 2.4, '190,150,255', 0.1 * g.a, 0.25); c.globalCompositeOperation = 'source-over';
    // its wings, as pale outlines of light like the ball: a beat on each of its own taps, on the same spring as yours,
    // leaning with its climb and fall (drawn only; the ghost never touches anything)
    if (g.kick) { g.fv = -20; g.kick = 0; }
    g.fv = (g.fv || 0) + (-200 * (g.fl || 0) - 16 * g.fv) * dt; g.fl = (g.fl || 0) + g.fv * dt;
    g.tl = (g.tl || 0) + (clamp(g.st.ball.vy / P.VMAX, -1, 1) * 0.2 - (g.tl || 0)) * (1 - Math.exp(-dt * 12));
    const wa = clamp(g.fl, -0.95, 0.6) + clamp(g.st.ball.vy / 900, -0.4, 0.6) * 0.45;
    c.save(); c.translate(x, y); c.rotate(g.tl);
    ghostWing(c, R, wa, true, g.a);
    c.restore();
    c.globalAlpha = 0.62 * g.a; c.fillStyle = 'rgba(190,150,255,0.2)'; c.strokeStyle = '#c9adff'; c.lineWidth = 2;
    c.beginPath(); c.arc(x, y, R, 0, Math.PI * 2); c.fill(); c.stroke();
    // a ball's seams, faint: one across and a curve either side
    c.lineWidth = 1.2; c.globalAlpha = 0.34 * g.a;
    c.beginPath(); c.moveTo(x - R, y); c.lineTo(x + R, y);
    c.moveTo(x - R * 0.5, y - R * 0.86); c.quadraticCurveTo(x - R * 0.05, y, x - R * 0.5, y + R * 0.86);
    c.moveTo(x + R * 0.5, y - R * 0.86); c.quadraticCurveTo(x + R * 0.05, y, x + R * 0.5, y + R * 0.86); c.stroke();
    c.save(); c.translate(x, y); c.rotate(g.tl);
    ghostWing(c, R, wa, false, g.a);
    c.restore();
    c.globalAlpha = 0.85 * g.a;
    drawText(c, textSprite(g.label, 700, 11 * scale * dpr, FONT_DISPLAY, '#cdb4ff'), x, y - P.R - 22, scale * dpr);
    c.restore();
  }
  // a ghost's wing: the feathered wing's outline in the ghost's pale violet, faintly filled (the far one fainter, behind the ball)
  function ghostWing(c, r, a, far, ga) {
    const s = r * (far ? 1.1 : 1.22), ang = far ? a * 0.9 + 0.08 : a, fold = 1 - clamp(-ang, 0, 1) * 0.22;
    c.save();
    if (far) c.translate(r * 0.18, -r * 0.55); else c.translate(-r * 0.16, -r * 0.42);
    c.rotate(ang); c.scale(1, fold);
    wingPath(c, s, null);
    c.globalAlpha = (ga === undefined ? c.globalAlpha : ga) * (far ? 0.3 : 0.55);
    c.fillStyle = 'rgba(190,150,255,0.16)'; c.fill();
    c.strokeStyle = '#c9adff'; c.lineWidth = 1.3; c.lineJoin = 'round'; c.stroke();
    c.restore();
  }
  // the duel is over (out, the course cleared, or past a rival who's out): the bank replays the flight and settles it
  function duelFinish(how, kind) {
    phase = 'over';
    clearCallouts(); clearNotices();
    const stop = how === 'clinch' ? run.st.tick : null;
    if (how !== 'bust') {
      hideStreak();
      if (!REDUCED) view.shake = Math.max(view.shake, 2);
      if (how === 'clear') greenLight(); Sound.checkpoint(); buzz([12, 40, 12]);
      ball.glide = null; ball.fall = { vx: Math.max(120, run.st.ball.vx), vy: -240, hover: true, t: 0 };
    }
    bank.duel.finish(run.taps.slice(), stop).then((r) => {
      if (r.duel) duelState = r.duel;
      run.serverSeed = r.serverSeed || '';
      recordDuel(r);
      const you = r.you, rv = r.rival, rings = (n) => n + (n === 1 ? ' ring' : ' rings');
      const line = rv ? `You ${rings(you.rings)} · rival ${rv.rings}` + (you.rings === rv.rings ? ` · score ${you.score} to ${rv.score}` : '') : `Your mark: ${rings(you.rings)} · score ${you.score}`;
      const wait = bustWait(), net = r.payout - run.bet;
      if (rv) setMultText(you.rings + '–' + rv.rings); // the rival's whole flight, not only as far as the ghost had got
      if (r.status === 'won') { confetti(ball.x, ball.y - 30, 56); winFx(1.2); setTimeout(() => showResult('Duel won', '+' + fmtSol(net), 'win', line, net), 700); }
      else if (r.status === 'draw') setTimeout(() => showResult('A draw', '−' + fmtBet(-net), 'loss', line + ' · the pot is split'), wait);
      else if (r.status === 'waiting') setTimeout(() => showResult('Mark set', fmtBet(run.bet), 'loss', line + ' · the next player races it'), wait);
      else if (r.status === 'refunded') setTimeout(() => showResult('Duel called off', fmtBet(run.bet), 'loss', line + ' · your stake came back'), wait); // the other wallet is on the blocked wallets list
      else setTimeout(() => showResult(how === 'bust' ? BUST_TITLES[kind] || 'Missed' : 'Duel lost', '−' + fmtBet(run.bet), 'loss', line), wait);
    }).catch(netFail);
  }
  function recordDuel(r) {
    stats.returned = round9(stats.returned + r.payout);
    stats.hoops += run.hoops; stats.swishes += run.swishes; noteWeek();
    stats.history.unshift({ t: Date.now(), kind: 'duel', di: 0, bet: run.bet, payout: r.payout, level: 1, mult: r.payout / run.bet, result: r.status, rings: r.you.rings, seedHash: run.seedHash, committed: run.committed, serverSeed: run.serverSeed, clientSeed: run.clientSeed, nonce: run.nonce });
    stats.history.length = Math.min(stats.history.length, 30);
    // XP for the points, as in a special; a duel doesn't count toward missions, trophies or the pot
    const before = lvlOf(profile.xp), steps = LV.stepsOf(profile.xp), xp = LV.specialXp(run.score, r.status === 'won');
    profile.tot.swish += run.swishes; bumpStreak(run.best); profile.xp += xp;
    if (LV.stepsOf(profile.xp) > steps) bank.rakeback.levelUp();
    run.prog = { xp, runXp: xp, before, after: lvlOf(profile.xp), newBest: false, prevBest: 0, achs: [], dailies: [], weeklies: [], careers: [], chapter: null, unlocks: grantUnlocks(), paid: [] };
    saveAll(); setBalance();
  }

  // the special level is over: the bank replays the taps and says whether it was cleared
  function specialFinish(won, kind) {
    phase = 'over';
    clearCallouts(); clearNotices();
    if (won) {
      hideStreak();
      if (!REDUCED) view.shake = Math.max(view.shake, 2);
      greenLight(); confetti(ball.x, ball.y - 30, 56); Sound.checkpoint(); buzz([12, 40, 12]);
      ball.glide = null; ball.fall = { vx: Math.max(120, run.st.ball.vx), vy: -240, hover: true, t: 0 };
    }
    const R = SP.BY[run.recipe], n = run.st.hoops.length, at = Math.min(n, run.hoops + 1);
    bank.special.finish(run.taps.slice()).then((r) => {
      if (r.status !== (won ? 'won' : 'lost')) return verifyFail();
      if (r.special) specState = r.special;
      run.serverSeed = r.serverSeed || '';
      recordSpecial(r.payout, won);
      if (won) { winFx(1.4); setTimeout(() => showResult('Special cleared', '+' + fmtSol(r.payout - run.bet), 'win', `${R.name} · all ${n} rings · ${fmtAmt(r.payout)} SOL`, r.payout - run.bet), 700); }
      else setTimeout(() => showResult(BUST_TITLES[kind] || 'Missed', '−' + fmtBet(run.bet), 'loss', `${R.name} · out at ring ${at} of ${n}`), bustWait());
    }).catch(netFail);
  }
  function recordSpecial(payout, won) {
    stats.returned = round9(stats.returned + payout);
    stats.hoops += run.hoops; stats.swishes += run.swishes; noteWeek();
    stats.history.unshift({ t: Date.now(), kind: 'special', slot: run.slot, recipe: run.recipe, g: run.g, n: run.n, di: run.di, bet: run.bet, payout, level: 1, mult: won ? run.prize / run.bet : 0, result: won ? 'won' : 'lost', seedHash: run.seedHash, committed: run.committed, serverSeed: run.serverSeed, clientSeed: run.clientSeed, nonce: run.nonce });
    stats.history.length = Math.min(stats.history.length, 30);
    // XP for the points; the special doesn't count toward missions, trophies or the pot
    const before = lvlOf(profile.xp), steps = LV.stepsOf(profile.xp), xp = LV.specialXp(run.score, won);
    profile.tot.swish += run.swishes; bumpStreak(run.best); profile.xp += xp;
    if (LV.stepsOf(profile.xp) > steps) bank.rakeback.levelUp();
    run.prog = { xp, runXp: xp, before, after: lvlOf(profile.xp), newBest: false, prevBest: 0, achs: [], dailies: [], weeklies: [], careers: [], chapter: null, unlocks: grantUnlocks(), paid: [] };
    saveAll(); setBalance();
  }
  // the day a record on Stats' Records card was last set (UTC, YYYY-MM-DD): s streak, m cash-out, r rings in a run, d deepest
  // The best regular run (the most rings, Stats' record): its course (its revealed seeds) and each level's taps, kept on
  // this device so Stats can offer its course again as free practice with that run beside you (prefs.runBest). The run
  // is settled and its seeds spent, so nothing rides on flying it again; it is never shared (its nonce isn't 0).
  function keepLvTaps(L, taps) { if (run.mode === 'run') (run.lvTaps || (run.lvTaps = {}))[L] = taps.slice(); }
  const runBest = () => { const r = prefs.runBest; return r && typeof r === 'object' && r.v === E.VERSION && (r.d === 0 || r.d === 1) && /^[0-9a-f]{64}$/.test(r.s) && /^[0-9a-f]{16}$/.test(r.c) && Number.isInteger(r.n) && r.n >= 0 && Array.isArray(r.lv) && r.lv.length >= 1 && r.lv.length <= NL && r.lv.every((t) => Array.isArray(t) && t.length <= 4000 && t.every((x, i) => Number.isInteger(x) && x >= 0 && (!i || x > t[i - 1]))) && Number.isInteger(r.rings) && r.rings > 0 ? r : null; };
  // the level the best run went out on (a miss ends its last level), when that's past level 1; 0 otherwise (it cashed out,
  // or went out on level 1, which "Fly your best run again" already starts)
  const bestEnd = (r) => (r && Array.isArray(r.o) && r.o.length === r.lv.length && r.o.length >= 2 && r.o.every((l) => typeof l === 'string' && /^[SFNRX]{1,40}$/.test(l)) && /X$/.test(r.o[r.o.length - 1]) ? r.o.length : 0);
  function keepRunBest() {
    if (run.mode !== 'run' || !run.lvTaps || !/^[0-9a-f]{64}$/.test(run.serverSeed || '') || !/^[0-9a-f]{16}$/.test(run.clientSeed || '') || !Number.isInteger(run.nonce)) return;
    const lv = []; for (let L = 1; L <= run.level; L++) { if (!run.lvTaps[L]) return; lv.push(run.lvTaps[L].slice()); }
    prefs.runBest = { v: E.VERSION, d: run.di, s: run.serverSeed, c: run.clientSeed, n: run.nonce, lv, rings: run.hoops, o: (run.log || []).map((l) => l.join('')) }; // o: each level's rings as it went (S F N swishes, R rims, X the miss)
  }
  // startBestRun(true): the best run flies by itself from its own taps, level by level, as practice's Watch it again
  // does (run.bestOf.watch); it goes exactly as it did and slows near its end. Nothing is counted or kept
  // startBestRun(false, L): free practice from level L of the best run's course, the level it went out on (bestEnd()),
  // with the best run's own flight on that level beside you (run.bestOf.at)
  async function startBestRun(watch, at) {
    const rec = runBest();
    if (!rec || run.busy || (phase !== 'lobby' && phase !== 'over')) return;
    const L = !watch && at > 1 && at === bestEnd(rec) ? at : 1;
    Sound.unlock();
    prefs.di = rec.d;
    const r = PracticeBank.startRec(rec.d, rec, L), o = Array.isArray(rec.o) && rec.o.every((l) => typeof l === 'string') ? rec.o.slice() : null;
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di: rec.d, bet: prefs.bet, level: L, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { pracAt: 0, bestOf: { lv: rec.lv.map((t) => t.slice()), rings: rec.rings, watch: !!watch, o, at: L, ringsAt: L > 1 && o ? o[L - 1].replace(/X/g, '').length : 0 } });
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  function recDay(k) { const a = stats.recAt && typeof stats.recAt === 'object' ? stats.recAt : (stats.recAt = {}); a[k] = ddDay(Date.now()); }
  function bumpStreak(b) { if (b > profile.tot.streak) { profile.tot.streak = b; recDay('s'); } }
  function record(payout, result, missions) {
    const was = { streak: profile.tot.streak, mult: stats.best, rings: stats.ringRun || 0, perf: stats.perfRun || 0 }; // the records this run may beat (Stats lists them)
    stats.returned = round9(stats.returned + payout);
    stats.hoops += run.hoops; stats.swishes += run.swishes; noteWeek();
    if (run.level > stats.deepest) { stats.deepest = run.level; recDay('d'); }
    if ((run.hoops || 0) > was.rings) { stats.ringRun = run.hoops; recDay('r'); keepRunBest(); } else stats.ringRun = was.rings; // the most rings in one regular run
    // the most rings in a regular run today (UTC): a run that beats today's earlier best, with two runs or more before
    // it, says so among its highlights; a new rings record says it on its ticket instead. Display only
    const nn = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; }, dr = Array.isArray(stats.dayRun) && stats.dayRun[0] === ddDay() ? stats.dayRun : [ddDay(), 0, 0], hh = run.hoops || 0;
    run.dayBest = run.mode === 'run' && nn(dr[2]) >= 2 && hh > nn(dr[1]) && hh >= 5 && hh <= was.rings ? [hh, nn(dr[1]), nn(dr[2]) + 1] : null;
    // the longest swish streak in a regular run today, the same way: a run that beats today's earlier longest (3 or more),
    // with two runs or more before it and short of the all-time streak (a record or a tie says so on its own), says so
    const bs = run.best || 0;
    run.dayStreak = run.mode === 'run' && nn(dr[2]) >= 2 && bs > nn(dr[3]) && bs >= 3 && bs < was.streak ? [bs, nn(dr[3]), nn(dr[2]) + 1] : null;
    stats.dayRun = [dr[0], Math.max(nn(dr[1]), hh), nn(dr[2]) + 1, Math.max(nn(dr[3]), bs)];
    if (payout > 0 && run.total > stats.best) { stats.best = run.total; recDay('m'); }
    if ((run.perfect || 0) > was.perf) { stats.perfRun = run.perfect; recDay('p'); } // the most perfect levels in one regular run
    stats.history.unshift({ t: Date.now(), di: run.di, bet: run.bet, payout, level: run.level, mult: payout > 0 ? run.total : 0, result, seedHash: run.seedHash, committed: run.committed, serverSeed: run.serverSeed, clientSeed: run.clientSeed, nonce: run.nonce });
    stats.history.length = Math.min(stats.history.length, 30);
    run.prog = progress(payout, missions);
    // a new record gets a ticket on the result card (not a first one: every first run would set them all)
    const rec = [];
    if (was.streak > 0 && run.best > was.streak) rec.push(run.best + ' in a row');
    if (was.mult > 0 && payout > 0 && run.total > was.mult) rec.push(fmtMult(run.total) + ' cash-out');
    if (was.rings > 0 && run.hoops > was.rings) rec.push(ringsText(run.hoops) + ' in a run');
    if (was.perf > 0 && run.perfect > was.perf) rec.push(run.perfect + ' perfect levels in a run');
    run.near = nearRecord(was, payout);
    run.prog.records = rec.length === 1 ? ['New record · ' + rec[0].replace(' in a row', ' swishes in a row')] : rec.length ? ['New records · ' + rec.join(' · ')] : [];
    saveAll(); setBalance();
  }

  // A regular run that came within a ring or a swish of a record without beating it: one line on the result card
  // ("Tied your record: 14 rings in a run", "One swish short of your longest streak, 6"), so a near thing reads as one.
  // Only records worth chasing (5 rings or more, a streak of 3 or more); display only.
  function nearRecord(was, payout) {
    const r = run.hoops || 0, b = run.best || 0;
    if (was.rings >= 5 && r === was.rings) return 'Tied your record: ' + ringsText(r) + ' in a run';
    if (was.streak >= 3 && b === was.streak) return 'Tied your longest streak: ' + b + ' in a row';
    if (was.rings >= 5 && r > 0 && was.rings - r <= 2 && r < was.rings) return (was.rings - r === 1 ? 'One ring' : 'Two rings') + ' short of your record, ' + ringsText(was.rings) + ' in a run';
    if (was.streak >= 3 && b > 0 && b === was.streak - 1) return 'One swish short of your longest streak, ' + was.streak + ' in a row';
    return null;
  }
  // What the run earned outside the bet: personal best, XP, achievements, missions, unlocks.
  function runFacts(payout) {
    return { di: run.di, score: run.score, points: run.score, swish: run.swishes, best: run.best, perfect: run.perfect,
      clears: run.cleared, level: run.level, mov: run.mov, tilt: run.tilt, fires: run.fires, novas: run.novas, greens: run.greens, runs: 1, paid: payout > 0, total: run.total };
  }
  function progress(payout, mres) {
    const r = runFacts(payout), di = run.di, before = lvlOf(profile.xp), steps = LV.stepsOf(profile.xp);
    const prevBest = profile.best[di], newBest = run.score > prevBest;
    if (newBest) profile.best[di] = run.score;
    profile.deep[di] = Math.max(profile.deep[di], run.level);
    profile.tot.swish += run.swishes; bumpStreak(run.best); profile.tot.rbest = Math.max(profile.tot.rbest, run.best); profile.tot.perfect += run.perfect;
    const runXp = LV.runXp(r);
    let xp = runXp;
    const achs = ACH.filter((a) => !profile.ach[a.id] && a.test(r));
    for (const a of achs) { profile.ach[a.id] = Date.now(); xp += a.xp; }
    const dailies = [], weeklies = [], careers = [];
    // daily and weekly missions: the bank moved them on with this run's verified levels and says what it finished
    const mv = mview();
    for (const d of (mres && mres.done) || []) {
      // by its round and place: a run that finishes a whole round has already opened the next one, so the open
      // round's slot holds a different mission (looking there dropped the finished three, their XP and the chips)
      const all = mv.all && mv.all[d.win], c = (all && d.round != null && all[d.round * 3 + d.slot]) || (d.win === 'day' ? mv.daily : mv.weekly)[d.slot];
      if (!c || c.k !== d.k) continue;
      (d.win === 'day' ? dailies : weeklies).push(c); xp += d.xp;
    }
    // career: the current chapter's missions; finishing all four opens the next chapter and its reward
    const cs = careerState(), C = CAREER[cs.ch];
    let chapter = null;
    if (C) {
      C.m.forEach((m, i) => {
        if (cs.done[i]) return;
        cs.p[i] = sumNow(cs.p[i], m[1], r[m[0]] || 0, m[3]);
        if (cs.p[i] >= m[1]) { cs.done[i] = true; careers.push(m); xp += m[2]; }
      });
      if (cs.done.every(Boolean)) { chapter = cs.ch; cs.ch++; cs.p = [0, 0, 0, 0]; cs.done = [false, false, false, false]; }
    }
    profile.mNew += dailies.length + weeklies.length + careers.length;
    profile.xp += xp;
    if (LV.stepsOf(profile.xp) > steps) bank.rakeback.levelUp(); // a level up releases the rakeback built up since the last one
    const unlocks = grantUnlocks();
    return { xp, runXp, before, after: lvlOf(profile.xp), newBest, prevBest, achs, dailies, weeklies, careers, chapter, unlocks, ready: (mres && mres.ready) || [], opened: (mres && mres.opened) || [] };
  }

  function showCheckpoint() {
    phase = 'checkpoint';
    const L = run.level, pot = run.bet * run.total, pr = practicing();
    ui.cp.classList.toggle('practice', pr);
    $('cpKicker').textContent = (pr ? (run.drill ? 'Drill' : 'Practice') + ' · checkpoint ' : 'Checkpoint ') + L + ' of ' + (NL - 1);
    $('cpTitle').innerHTML = 'Level ' + L + ' cleared' + (run.lvlSw === NH ? '<span class="cp-badge">Perfect</span>' : '');
    const profit = pot - run.bet;
    if (pr) { // practice: the multiplier, and what a real run at your bet would have now
      countUp($('cpPot'), run.lvlStart || 1, run.total, fmtMult, 750);
      // a ring drill's course (one kind of ring) is never a real run's, so there is no bet to say it would be worth
      $('cpMult').textContent = run.drill ? DRILL[run.drill].name + ' drill: nothing is bet' : 'A ' + fmtBet(run.bet) + ' SOL bet would be ' + fmtAmt(pot) + ' SOL now';
      $('cpMult').classList.add('flat');
    } else {
      countUp($('cpPot'), run.bet * (run.lvlStart || 1), pot, fmtAmt, 750);
      $('cpMult').textContent = fmtMult(run.total) + (profit >= 0.00005 ? ' · +' + (profit >= 0.0001 ? fmtAmt(profit) : fmtDelta(profit)) + ' SOL profit' : ' · your bet back');
      $('cpMult').classList.toggle('flat', profit < 0.00005);
    }
    // what the next level can pay (every ring swished, streak carried) and whether the streak carries over
    const nx = L + 1, di = run.di, pt = PAY.PAYTABLE[di][nx - 1];
    let up = run.total, s = run.streak;
    for (let i = 0; i < NH; i++) { s++; up *= E.hoopMultiplier(pt, 'S', s); }
    up = Math.min(up, E.DIFFS[di].maxWin);
    $('cpNextL').textContent = 'After level ' + nx + ', up to';
    $('cpUpTo').textContent = fmtMult(up);
    $('cpUpTo').setAttribute('title', 'If you swish all ' + NH + ' rings: ' + fmtSol(run.bet * up) + ' SOL');
    $('cpRec').textContent = pr ? '' : clearRecord(di, nx);
    const sk = $('cpStreak');
    sk.className = 'nx-s' + (run.streak >= 5 ? ' nova' : '');
    sk.innerHTML = run.streak > 1 ? ICON.flame + `Your ${run.streak}-swish streak carries over` : '';
    const gm = pr ? null : nearestMission(runFacts(0)); // counted when the run ends, cash out or not
    $('cpGoal').innerHTML = gm ? ICON.target + `<span>${gm.text}</span><b>${gm.p}/${gm.n}</b>` : '';
    $('cashAmt').textContent = pr ? 'Ends practice' : fmtAmt(pot) + ' SOL';
    $('goSub').textContent = 'Level ' + nx;
    show(ui.cp, true); armCard(ui.cp, 600); STK.el.classList.add('tuck');
    // focus the card, not a button: a Space meant as a flap must never press "Keep going"
    setTimeout(() => ui.cp.focus({ preventScroll: true }), 60);
    // watching the best run: it goes on to the next level it flew, or cashes out where it did
    if (pr && run.bestOf && run.bestOf.watch) { const lv = run.level; setTimeout(() => { if (phase === 'checkpoint' && run.level === lv && run.bestOf && run.bestOf.watch) (run.bestOf.lv[lv] ? keepGoing : cashOut)(); }, REDUCED ? 900 : 1700); }
  }

  // The player's own record on the next level, from their real runs on this difficulty (tries begun, clears), so the
  // choice to cash out or keep going rests on how that level has gone for them, not only on what it could pay.
  // Shown from the third try on; display only.
  function clearRecord(di, L) {
    const r = profile.lv && profile.lv[di] && profile.lv[di][L - 1];
    if (!r || r[0] < 3) return '';
    return r[1] > 0 ? 'You’ve cleared level ' + L + ' in ' + r[1] + ' of ' + r[0] + ' tries' : 'You haven’t cleared level ' + L + ' yet in ' + r[0] + ' tries';
  }
  async function keepGoing() {
    if (phase !== 'checkpoint' || run.busy || !armed(ui.cp)) return;
    run.busy = true;
    try {
      const r = await runBank().next(run.level);
      run.levelSeed = r.levelSeed;
      run.busy = false;
    } catch (e) { run.busy = false; netFail(e); return; }
    Sound.click(); show(ui.cp, false); STK.el.classList.remove('tuck');
    run.level++;
    beginLevel(false);
  }

  function showResult(title, amount, cls, sub, rollTo) {
    const pr = run.prog, nb = !!(pr && pr.newBest && run.score > 0);
    resultUp = true;
    if (practicing() && run.bestOf && run.bestOf.watch) { // the best run, flown by itself: name it, not as a practice result
      title = 'Your best run, flown again';
      sub = ringsText(run.hoops) + ' on ' + E.DIFFS[run.di].name + ', level ' + run.level + ', exactly as it flew';
    }
    $('resTitle').textContent = title;
    if (rollTo != null) countUp($('resNum'), 0, rollTo, (x) => '+' + fmtAmt(x), 800); else { $('resNum')._cu = ($('resNum')._cu || 0) + 1; $('resNum').textContent = amount; }
    $('resAmount').className = 'big ' + cls;
    $('resAmount').querySelector('.unit').textContent = run.mode === 'dunk' && run.dk && run.dk.sw ? (amount === '1' ? 'swish' : 'swishes') : run.mode === 'pot' || run.mode === 'dunk' ? (amount === '1' ? 'point' : 'points') : 'SOL'; // Swish only counts swishes in a row // a pot attempt's number is its score: the money comes at midnight
    $('resSub').textContent = sub;
    $('resTip').textContent = run.lost && run.tip ? run.tip : ''; // after a miss: which way to adjust (bustTip)
    ringStrip();
    const sp = run.mode === 'special', du = run.mode === 'duel', dk = run.mode === 'dunk', pt = run.mode === 'pot' || dk, prac = practicing();
    ui.res.classList.toggle('practice', prac);
    const head = pt ? pointsText(+amount) + (sub ? ' · ' + sub : '') : du ? title + (sub ? ' · ' + sub : '') : sp ? (cls === 'win' ? 'Cleared it' : title + ' at ring ' + Math.min(run.st ? run.st.hoops.length : 0, run.hoops + 1)) : cls !== 'loss' ? title + ' at ' + fmtMult(run.total) : title + ' on level ' + run.level;
    run.share = prac ? '' : dk && run.dk.sw ? dunkSwShareText(+amount) : dk ? dunkShareText(+amount) : shareText(head);
    const nosh = !!(dk && (run.dk.warm || run.dk.from || run.dk.watch || run.dk.yday || (run.dk.sw && !(+amount > 0)))); // Swish only shares its count as text, once it has one // a warm-up, or a try that started part way: nothing to challenge anyone with
    ui.res.classList.toggle('noshare', nosh); if (nosh) run.share = '';
    // the share picture replays the whole flight and draws a 1200x630 image (70 to 90 ms): build it once the card has
    // settled and its buttons are live (armCard below), not in the middle of the card's fade-in, where it showed as a hitch
    run.pic = null; clearTimeout(run.picT);
    if (run.mode === 'run' && run.share && !run.watch && Array.isArray(run.log) && run.log.length) { const want = run.log; run.picT = setTimeout(() => { const go = () => { if (run.log !== want || run.mode !== 'run' || run.pic) return; Promise.resolve().then(() => runPicture(head)).then((f) => { if (run.log === want && run.mode === 'run') run.pic = f; }).catch(() => {}); }; window.requestIdleCallback ? requestIdleCallback(go, { timeout: 400 }) : go(); }, 650); }
    if (dk && run.share && !run.dk.sw) { const want = run.taps; run.picT = setTimeout(() => { const go = () => { if (run.taps !== want || run.mode !== 'dunk' || run.pic) return; Promise.resolve().then(dunkPicture).then((f) => { if (run.taps === want && run.mode === 'dunk') run.pic = f; }).catch(() => {}); }; window.requestIdleCallback ? requestIdleCallback(go, { timeout: 400 }) : go(); }, 650); }
    $('shareBtn').lastChild.textContent = dk && run.dk.beat && run.ghostOf && !run.ghostOf.mine ? 'Send it back' : 'Share';
    $('resStats').innerHTML = (pt ? [[run.hoops, 'Rings'], [run.swishes, 'Swishes'], [run.best, 'Best streak']] : [[run.score, nb ? 'New best' : 'Score', nb], [run.hoops, 'Rings'], [run.best, 'Best streak']])
      .map(([v, k, hi]) => `<div${hi ? ' class="hi"' : ''}><b>${v}</b><span>${k}</span></div>`).join('');
    if (prac) { run.recSet = keepPracRec(); noteRecEnd(); run.drillSet = keepDrillRec(); saveAll(); } // keeps the practice record (pracBest) and its course, or a drill best's
    const back = prac && !run.watch && run.drill && run.recOf && run.recOf.friend && run.hoops > run.recOf.rings && PracticeBank.cur && PracticeBank.cur.taps ? curDrillRec() : null; // a friend's drill beaten: send it back
    const drSh = !back && prac && run.drillSet ? drillRec(run.drill) : null; // a new drill best: its course to send a friend
    const recSh = !drSh && prac && !run.watch && !run.drill && (run.recSet || (run.recOf && !run.recOf.friend)) ? pracRec(run.di) : null; // a practice record's course to send a friend
    ui.res.classList.toggle('recshare', !!(recSh || drSh || back)); if (back) { run.share = drillBackShareText(back, run.drill, run.recOf); $('shareBtn').lastChild.textContent = 'Send it back'; } else if (drSh) { run.share = drillRecShareText(drSh, run.drill); $('shareBtn').lastChild.textContent = 'Share drill'; } else if (recSh) { run.share = pracRecShareText(recSh, run.di); $('shareBtn').lastChild.textContent = 'Share course'; }
    if (prac && run.lost && run.pracAt === 1 && !run.watch) noteSession(); // a replay is no try
    $('resHl').innerHTML = highlights().map((x) => `<span>${esc(x)}</span>`).join(''); // the run's best moments, win or lose (escaped: some name a friend from a link)
    const spNow = sp && specState && specState.specials ? specState.specials[run.slot] : null;
    $('againT').textContent = prac ? (canRetry() ? 'Retry level ' + run.level : 'Practice again') : dk ? (run.dk.watch ? 'Watch again' : run.dk.beat ? 'Race again' : 'Fly again') : pt ? 'Fly again' : du ? 'Duel again' : sp ? (cls === 'win' ? 'Play next' : 'Try again') : 'Play again';
    $('againBtn').hidden = !!(spNow && spNow.done) || !!(pt && !dk && potState && potState.closesAt - Date.now() < (potState.cutoffMs || POTS.CUTOFF_MS)); // every special at that prize is cleared, or the pot's about to close
    $('againAmt').textContent = prac ? '' : dk ? 'free' : fmtBet(sp || du || pt ? run.bet : prefs.bet) + ' SOL';
    $('lobbyBtn').textContent = sp || du || pt || prac ? 'Back' : 'Change bet';
    const fell = dk && !run.dk.beat && !run.dk.warm && run.dk.day === ddDay() && (run.dk.counted || run.dk.from) && run.lost ? dunkFellAt() : null; // a Daily Dunk miss: fly again from where today's try went out
    $('pracBtn').hidden = !canPracticeLost() && !fell; $('pracBtn').textContent = fell ? 'Practice ring ' + (fell.ring + 1) + ', where you fell' : 'Practice level ' + run.level + ' free';
    const rh = prac && !run.watch && !run.drill && run.recOf && !run.recOf.friend ? recHardLevel() : null; // the record course's hardest level, unless it's the one a retry already flies
    recHardOffer = rh && !(run.lost && canRetry() && run.level === rh.L) && !(run.recHard === rh.L) ? rh : null;
    if (recHardOffer) { $('pracBtn').hidden = false; $('pracBtn').textContent = 'Practice level ' + rh.L + ', where ' + rh.n + ' of your ' + rh.total + ' tries on this course ended'; }
    $('watchBtn').hidden = !canRetry();
    const rec = prac && !run.watch && !run.drill ? pracRec(run.di) : null; // the practice record's course, to fly again beside the record
    const fRec = prac && !run.watch && run.recOf && run.recOf.friend && friendRec ? friendRec : null;
    $('recBtn').hidden = !rec && !fRec; if (fRec) $('recBtn').textContent = 'Race ' + fRec.name + '’s ' + (fRec.rec.k ? 'drill' : 'course') + ' again'; else if (rec) $('recBtn').textContent = run.recSet ? 'Fly this course again, your record beside you' : 'Race your record course, ' + rec.rings + ' rings';
    const dko = drillOffer(); $('drillBtn').hidden = !dko; if (dko) { $('drillBtn').dataset.k = dko; $('drillBtn').textContent = 'Practice ' + DRILL[dko].short + ' only, free'; } // the kind of ring that keeps ending runs (drillOffer)
    // a regular run with nothing else to practise offers the lowest level it reached that's never been flown perfect,
    // once one level on this difficulty has been (level 1 aside: practice starts there anyway). Display only
    perfOffer = 0;
    if (run.mode === 'run' && $('pracBtn').hidden && !dko && Array.isArray(prefs.perfLv)) {
      const m = Math.floor(+prefs.perfLv[run.di] || 0) & ((1 << NL) - 1);
      let L = 0; if (m) for (let k = 1; k <= run.level; k++) if (!(m & (1 << (k - 1)))) { L = k; break; }
      if (L >= 2) { perfOffer = L; $('pracBtn').hidden = false; $('pracBtn').textContent = 'Practice level ' + L + ' free, not yet flown perfect'; }
    }
    $('slowBtn').hidden = !canRetry(); $('slowBtn').textContent = run.slow ? 'Retry at full speed' : 'Retry slowed down';
    $('swPracBtn').hidden = !canRetry(); $('swPracBtn').textContent = run.swPrac ? 'Retry with rims allowed' : 'Retry, swish only';
    $('guideBtn').hidden = !canRetry() || guideOn(); // a practice miss (once the new-player guide is done): fly the level again with a guide ball showing a way through
    $('newBtn').hidden = !(prac && canRetry()); ui.res.classList.toggle('retry', prac && canRetry()); // a practice miss: retry the level, or a new course
    showProgress(pr);
    show(ui.res, true); armCard(ui.res, 600); if (!pt) refreshPot(); if (sp) refreshSpecial(); if (du) refreshDuel();
    if (cls === 'win') setTimeout(() => celebrate(run.total >= 5 || sp ? 150 : 100, ui.res), 140);
    setTimeout(() => ui.res.focus({ preventScroll: true }), 60);
    refreshLobby();
  }
  // The run's best moments as small chips on the result card, so even a run that ended early leaves something to
  // remember. Counts only, from what the player was shown; the engine and the payouts never see them.
  function highlights() {
    const n = (k, one, many) => (k === 1 ? '1 ' + one : k + ' ' + many), out = [];
    if (practicing() && run.drill && run.drillAt > 1 && !run.watch && run.hoops > 0) out.push(DRILL[run.drill].name + ' drill from level ' + run.drillAt + ': ' + ringsText(run.hoops));
    else if (practicing() && run.drill && !run.watch && run.hoops > 0) out.push(run.newDrillBest ? 'New ' + DRILL[run.drill].short + ' drill best: ' + ringsText(run.hoops) : DRILL[run.drill].name + ' drill: ' + ringsText(run.hoops) + (drillBest(run.drill) > run.hoops ? ', your best is ' + drillBest(run.drill) : ''));
    if (practicing() && run.newSwBest) out.push('New swish only best: ' + pracSwBest() + ' in a row');
    else if (practicing() && run.swPrac && run.swRun > 0 && !run.watch) out.push('Swish only: ' + run.swRun + ' in a row' + (pracSwBest() > run.swRun ? ', your best is ' + pracSwBest() : ''));
    if (practicing() && run.bestOf && run.bestOf.at > 1 && !run.watch) out.push(run.hoops > run.bestOf.ringsAt ? 'Past where your best run went out on level ' + run.bestOf.at : 'Your best run got ' + ringsText(run.bestOf.ringsAt) + ' on level ' + run.bestOf.at + ', you: ' + run.hoops);
    else if (practicing() && run.bestOf && !run.watch) out.push(run.hoops > run.bestOf.rings ? 'Past your best run’s ' + ringsText(run.bestOf.rings) : 'Your best run: ' + ringsText(run.bestOf.rings) + ', you: ' + run.hoops);
    if (practicing() && run.bestOf && !run.watch && run.bestOf.o) { const c = swishVsBest(); if (c) out.push(c); } // swishes against the best run's, ring for ring
    if (practicing() && run.recOf && run.recOf.friend && !run.watch) out.push(run.hoops > run.recOf.rings ? 'Beat ' + run.recOf.friend + '’s ' + run.recOf.rings + ' rings' : run.recOf.friend + (run.drill ? '’s drill best: ' : '’s record: ') + run.recOf.rings + ' rings, you: ' + run.hoops);
    if (practicing() && run.newPracBest) out.push('New practice best: ' + pracBest() + ' rings');
    else if (practicing() && run.tiedPrac && !run.watch) out.push('Tied your practice best: ' + pracBest() + ' rings'); // a tie the next ring didn't beat
    else if (practicing() && sessionLine()) out.push(sessionLine());
    if (run.perfect) out.push(n(run.perfect, 'perfect level', 'perfect levels'));
    if (run.perfect && Array.isArray(run.newPerf) && run.newPerf.length && !run.watch) out.push('First time perfect on level' + (run.newPerf.length > 1 ? 's ' + run.newPerf.slice(0, -1).join(', ') + ' and ' + run.newPerf[run.newPerf.length - 1] : ' ' + run.newPerf[0] + (run.mode === 'run' && run.perfTry >= 3 ? ', on try ' + run.perfTry + ' there' : '')));
    if (run.vsUsual && !practicing()) out.push(run.vsUsual);
    if (practicing() && run.plt && !run.watch) { const c = pracVsRuns(); if (c) out.push(c); }
    if (run.novas) out.push(run.novas === 1 ? 'Hit a nova streak' : run.novas + ' nova streaks');
    else if (run.fires) out.push(run.fires === 1 ? 'Caught fire' : 'Caught fire ' + run.fires + ' times');
    if (run.centers) out.push(n(run.centers, 'dead center', 'dead centers'));
    if (run.rattles) out.push(n(run.rattles, 'rattled in', 'rattled in'));
    if (run.shaves) out.push(n(run.shaves, 'close shave', 'close shaves'));
    if (run.dayBest && !run.near && !practicing() && run.mode === 'run') out.unshift('Best of today’s ' + run.dayBest[2] + ' runs: ' + ringsText(run.dayBest[0]) + ', up from ' + run.dayBest[1]);
    else if (run.dayStreak && !run.near && !practicing() && run.mode === 'run') out.unshift('Longest streak of today’s ' + run.dayStreak[2] + ' runs: ' + run.dayStreak[0] + ' in a row, up from ' + run.dayStreak[1]);
    if (run.near && !practicing() && run.mode === 'run') out.unshift(run.near);
    if (run.bday && !practicing()) out.unshift('Best day yet: ' + ringsText(run.bday) + ' today');
    if (run.smile && !practicing()) out.unshift('Your ' + run.smile.toLocaleString('en-US') + 'th swish');
    if (run.mile && !practicing()) out.unshift('Your ' + run.mile.toLocaleString('en-US') + 'th ring');
    return out.slice(0, 4);
  }
  // After a miss on a run or in practice: the level's rings in a row, how each went and where it ended, so a near
  // thing reads as near ("one ring from the checkpoint").
  // flying the best run's course: swishes against the best run's on the rings both passed (display only)
  // your swishes (a) and the best run's (b) on the n rings both passed so far; the HUD keeps the difference as you fly
  function swishTally() {
    const o = run.bestOf.o, me = run.log || [], sw = (x) => x === 'S' || x === 'F' || x === 'N', off = (run.bestOf.at || 1) - 1;
    let a = 0, b = 0, n = 0;
    me.forEach((l, i) => { const t = o[i + off] || ''; l.forEach((x, j) => { if (j >= t.length || x === 'X' || t[j] === 'X') return; n++; if (sw(x)) a++; if (sw(t[j])) b++; }); });
    return { a, b, n };
  }
  // practice against runs: the practised level (5 rings or more) where this practice swished 10 points or more above that
  // level's rate in regular runs on this difficulty (10 rings or more there), the most rings first. Display only
  function pracVsRuns() {
    const all = Array.isArray(stats.lvsw) && Array.isArray(stats.lvsw[run.di]) ? stats.lvsw[run.di] : [], pc = (p) => Math.round(p * 100);
    let best = null;
    for (const L of Object.keys(run.plt || {})) {
      const q = run.plt[L], a = Array.isArray(all[L - 1]) ? all[L - 1] : [], cnt = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; }, n = cnt(a[0]), sw = Math.min(n, cnt(a[1]));
      if (q[0] < 5 || n < 10 || pc(q[1] / q[0]) - pc(sw / n) < 10) continue;
      if (!best || q[0] > best.q[0]) best = { L, q, r: pc(sw / n) };
    }
    return best ? 'Level ' + best.L + ': ' + best.q[1] + ' of ' + best.q[0] + ' swished, against ' + best.r + '% in your runs' : null;
  }
  function swishVsBest() {
    const { a, b, n } = swishTally();
    if (n < 3) return null;
    if (a === b) return 'Swish for swish with your best run: ' + a + ' each';
    return a > b ? a + ' swishes to your best run’s ' + b + ' on the same rings' : 'Your best run swished ' + (b - a) + ' more of the same rings';
  }
  function logRow() { const x = run.log && run.log[run.log.length - 1]; return Array.isArray(x) ? x.join('') : String(x || ''); }
  function ringStrip() {
    const el = $('resRings'), lv = run.log && run.log[run.log.length - 1], n = run.st ? run.st.hoops.length : 0;
    if (!el) return;
    if (run.mode === 'dunk' && run.dk && run.dk.race) { const R = run.dk.race, sw = (o) => (o.match(/S/g) || []).length; // racing a friend's flight: yours and theirs, ring by ring
      const row = (who, o, out, gap) => `<div><b>${esc(who)}</b><span>${[...o].map((x, i) => `<i class="${x === 'S' ? 's' : 'r'}${i + 1 === gap ? ' gap' : ''}"></i>`).join('')}${out ? '<i class="x"></i>' : ''}</span></div>`;
      const words = 'You swished ' + sw(R.me) + ' of ' + ringsText(R.me.length) + ', ' + (R.pace ? 'the gold pace' : R.name) + ' ' + sw(R.them) + ' of ' + R.them.length + (R.gap ? '. Ring ' + R.gap + ' cost you the most points against it' : '');
      el.innerHTML = `<div class="best-strip race">${row('You', R.me, R.meOut, R.gap)}${row(R.name, R.them, R.themOut)}<p class="bs-k">${esc(words)}</p></div>`;
      el.setAttribute('aria-label', 'Ring by ring: ' + words); return; }
    if (!run.lost || course() || !lv || !n || lv[lv.length - 1] !== 'X') { el.innerHTML = ''; el.removeAttribute('aria-label'); return; }
    const k = lv.length; // the ring missed, counted from 1
    const cls = { S: 's', F: 's f', N: 's n', R: 'r', X: 'x' };
    const H = run.st.hoops, last = H[n - 1] && H[n - 1].cp; // a level ends on its green checkpoint ring
    const re = practicing() && run.raced && typeof run.raced.o === 'string' && /X$/.test(run.raced.o) ? run.raced.o : ''; // a practice retry that missed: this try beside the one it raced
    if (re) {
      const row = (who, o) => `<div><b>${who}</b><span>${H.map((h, i) => `<i class="${i < o.length ? cls[o[i]] || 'r' : 'o'}${h.cp ? ' cp' : ''}"></i>`).join('')}</span></div>`;
      const a = k - 1, b = re.length - 1, d = a - b; // rings passed: this try, the last
      const words = d > 0 ? ringsText(d) + ' further than your last try' : d < 0 ? 'Your last try got ' + ringsText(-d) + ' further' : 'Out at the same ring as your last try';
      el.innerHTML = `<div class="best-strip race">${row('This try', lv.join ? lv.join('') : String(lv))}${row('Last try', re)}<p class="bs-k">${words}</p></div>`;
      el.setAttribute('aria-label', 'Missed ring ' + k + ' of ' + n + ' on level ' + run.level + '. ' + words); return;
    }
    el.innerHTML = H.map((h, i) => `<i class="${i < k ? cls[lv[i]] || 'r' : 'o'}${h.cp ? ' cp' : ''}"></i>`).join('') +
      `<span>${last && k === n ? 'Missed the checkpoint ring' : last && k === n - 1 ? 'One ring from the checkpoint' : 'Ring ' + k + ' of ' + n}</span>`;
    el.setAttribute('aria-label', 'Missed ring ' + k + ' of ' + n + ' on level ' + run.level);
  }
  function gainChip(cls, icon, text, i) { return `<span class="gain ${cls}" style="animation-delay:${(0.35 + i * 0.09).toFixed(2)}s">${icon}<span>${text}</span></span>`; }
  // a new ball, wing or flame: its picture, and one tap to use it
  function unlockChip(u, i) {
    const on = profile.eq[u.t] === u.id;
    return `<button class="gain unlock${on ? ' on' : ''}" data-t="${u.t}" data-id="${u.id}" style="animation-delay:${(0.35 + i * 0.09).toFixed(2)}s" aria-label="Use the new ${itemName(u)}"><canvas width="48" height="48"></canvas><span>New ${itemName(u)}</span><em>${on ? 'In use' : 'Use'}</em></button>`;
  }
  function wireUnlockChips() {
    document.querySelectorAll('#resGains .gain.unlock').forEach((b) => {
      const t = b.dataset.t, id = b.dataset.id;
      drawThumb(b.querySelector('canvas'), t, id);
      b.addEventListener('click', () => {
        if (!armed(ui.res)) return;
        profile.eq[t] = id; saveAll(); Sound.click(); buzz(8);
        profile.fresh = profile.fresh.filter((k) => k !== t + ':' + id); syncBadges();
        document.querySelectorAll(`#resGains .gain.unlock[data-t="${t}"]`).forEach((x) => { const on = x.dataset.id === id; x.classList.toggle('on', on); x.querySelector('em').textContent = on ? 'In use' : 'Use'; });
      });
    });
  }
  // Rakeback: released by a level up, claimed with one tap (on the result card or on Profile).
  const rakeChip = (x) => `<button class="gain claim" id="rbChip" style="animation-delay:0.3s" aria-label="Claim ${fmtClaim(x)} SOL of rakeback">${ICON.gift}<span>Level-up rakeback</span><em>Claim ${fmtClaim(x)}<i> SOL</i></em></button>`;
  let rbBusy = false;
  async function claimRakeback(el) {
    if (rbBusy) return;
    rbBusy = true;
    const before = bank.balance();
    let x = 0;
    try { x = await bank.rakeback.claim(); } catch (e) { rbBusy = false; toast(e.message || 'Couldn\'t claim that. Try again.'); return; }
    rbBusy = false;
    if (!(x > 0)) return;
    const fx = claimFx(el, x, before); syncBadges();
    if (el && el.id === 'rbChip') { el.classList.add('on'); el.disabled = true; el.querySelector('span').textContent = 'Rakeback claimed'; el.querySelector('em').textContent = '+' + fmtClaim(x) + ' SOL'; }
    else {
      if (!fx) toast('+' + fmtClaim(x) + ' SOL rakeback claimed');
      if (el) { el.disabled = true; el.classList.add('got'); el.textContent = '+' + fmtBet(x); }
      setTimeout(() => { if (nav.tab === 'profile' && !nav.page) renderProfileView(); }, fx ? 900 : 0);
    }
  }
  // Mission SOL: released when a round's need is played, claimed with a tap (a mission's Claim key on the Missions tab,
  // or the result card's ticket, which claims everything ready)
  const missionChip = (x) => `<button class="gain claim" id="msChip" style="animation-delay:0.35s" aria-label="Claim ${fmtClaim(x)} SOL of mission rewards">${ICON.gift}<span>Mission SOL ready</span><em>Claim ${fmtClaim(x)}<i> SOL</i></em></button>`;
  let msBusy = false;
  async function claimMission(win, i, el) {
    if (msBusy) return;
    msBusy = true;
    const before = bank.balance();
    let x = 0;
    try { x = await bank.missions.claim(win, i); }
    catch (e) { msBusy = false; toast(e.message || 'Couldn’t claim that. Try again.'); if (nav.tab === 'missions' && !nav.page) renderMissions(true); return; }
    msBusy = false;
    syncBadges();
    if (!(x > 0)) { if (nav.tab === 'missions' && !nav.page) renderMissions(true); return; }
    const fx = claimFx(el, x, before);
    if (el && el.id === 'msChip') { el.classList.add('on'); el.disabled = true; el.querySelector('span').textContent = 'Mission SOL claimed'; el.querySelector('em').textContent = '+' + fmtClaim(x) + ' SOL'; return; }
    if (!fx) toast('+' + fmtClaim(x) + ' SOL claimed');
    if (el) { el.disabled = true; el.classList.add('got'); el.innerHTML = ICON.check + '<span>+' + fmtBet(x) + '</span>'; }
    setTimeout(() => { if (nav.tab === 'missions' && !nav.page) renderMissions(true); }, fx ? 950 : 0);
  }
  let xpTimers = [];
  function showProgress(pr) {
    const box = $('resXp'), fill = $('xpFill');
    xpTimers.forEach(clearTimeout); xpTimers = [];
    if (!pr) { box.style.display = 'none'; $('resGains').innerHTML = ''; $('resNext').innerHTML = ''; return; }
    box.style.display = '';
    const b = pr.before, a = pr.after, up = a.l > b.l;
    $('xpGain').textContent = '+' + pr.xp + ' XP';
    $('xpLvl').textContent = 'Level ' + b.l;
    box.classList.remove('up');
    if (fill._anims && fill._anims.fill) fill._anims.fill.cancel();
    fill.style.transition = 'none'; fill.style.width = (b.into / b.need * 100).toFixed(1) + '%'; // applied at the next frame, before the timer below
    xpTimers.push(setTimeout(() => {
      fill.style.transition = 'width 0.8s cubic-bezier(.2,.9,.2,1)';
      fill.style.width = (up ? 100 : a.into / a.need * 100).toFixed(1) + '%';
    }, 250));
    if (up) xpTimers.push(setTimeout(() => {
      box.classList.add('up'); $('xpLvl').textContent = 'Level up! You\'re level ' + a.l;
      hudAnim($('xpLvl'), 'pop', [{ transform: 'scale(1)' }, { transform: 'scale(1.14)', offset: 0.35 }, { transform: 'scale(1)' }], { duration: REDUCED ? 1 : 520, easing: 'cubic-bezier(.3,1.5,.5,1)' });
      const w = (a.into / a.need * 100).toFixed(1) + '%';
      fill.style.transition = 'none'; fill.style.width = w;
      hudAnim(fill, 'fill', [{ width: '0%' }, { width: w }], { duration: REDUCED ? 1 : 600, easing: EASE_OUT });
      Sound.levelUp(); buzz([10, 40, 10]); celebrate(60, ui.res); // from the card's top corners, clear of its text
    }, 1100));
    const g = [], rbReady = bank.rakeback.view().ready, msReady = mview().readyAll, tix = (rbReady > 0 ? 1 : 0) + (msReady > 0 ? 1 : 0);
    const released = (pr.ready || []).length;
    // mission SOL earned but waiting for the window's play: say how much more unlocks it
    if (run.mode !== 'special' && (pr.dailies.length || pr.weeklies.length)) {
      const mv = mview();
      for (const [win, when] of [['day', 'today'], ['week', 'this week']]) {
        const wait = mv.waiting[win], more = (mv.due[win] || 0) - mv.played[win];
        if (wait > 0 && more > 0) g.push(['', ICON.gift, `${fmtBet(wait)} SOL waiting · bet ${fmtBet(Math.ceil(more * 100) / 100)} SOL more ${when}`]);
      }
      // a round finished: the next one is open, or the window's missions are all done
      for (const o of pr.opened || []) g.push(['pot', ICON.spark, `${o.win === 'day' ? 'Daily' : 'Weekly'} round ${o.round + 1} open · ${fmtBet(roundSol(mv, o.win))} SOL more`]);
      if (pr.dailies.length && mv.daily.every((c) => c.done)) g.push(['daily', ICON.check, 'All of today\'s missions done']);
      if (pr.weeklies.length && mv.weekly.every((c) => c.done)) g.push(['daily', ICON.check, 'All of this week\'s missions done']);
    }
    g.unshift(...(pr.records || []).map((t) => ['ach', ICON.star, t])); // a new record leads: it's this run's moment
    pr.unlocks.forEach((u) => g.push(['unlock', '', 'New ' + itemName(u), u]));
    pr.achs.forEach((x) => g.push(['ach', troIcon(x.id), x.name + ' · +' + x.xp + ' XP · ' + fmtBet(x.sol) + ' SOL to claim']));
    if (pr.chapter != null) g.push(['ach', ICON.flag, 'Chapter ' + (pr.chapter + 1) + ' done · ' + CAREER[pr.chapter].name]);
    pr.dailies.forEach((c) => g.push(['daily', ICON.check, dailyText(c) + ' · +' + c.xp + ' XP']));
    pr.weeklies.forEach((c) => g.push(['daily', ICON.check, weeklyText(c) + ' · +' + c.xp + ' XP']));
    pr.careers.forEach((m) => g.push(['daily', ICON.flag, careerText(m) + ' · +' + m[2] + ' XP']));
    const sNow = run.mode === 'special' && specState && specState.specials ? specState.specials[run.slot] : null;
    // after a special: what's next at that prize (clearing one brings up a new one), or how many are cleared today
    if (sNow && !run.lost) g.unshift(['', ICON.trophy, sNow.done ? `All ${sNow.of} of today’s ${sNow.x}× specials cleared` : `Next up: ${sNow.recipe.name} · ${sNow.at + 1} of ${sNow.of} today`]);
    else if (!g.length && sNow) g.push(['', ICON.trophy, `${sNow.at} of ${sNow.of} cleared today at ${sNow.x}×`]);
    // the mission to go for next, with where it stands and what it pays: there's always a goal for the next run
    const nm = run.mode === 'run' && !(vh < 720 && tix > 0) ? nearestMission(runFacts0()) : null, nx = $('resNext'); // a short screen shows the claim instead
    nx.innerHTML = nm ? `<div class="rn-h">${ICON.target}<span>${nm.text}</span><b>${nm.p}/${nm.n}${nm.sol ? ' · ' + fmtBet(nm.sol) + ' SOL' : ' · ' + nm.xp + ' XP'}</b></div><div class="rn-bar"><i style="width:${(nm.p / nm.n * 100).toFixed(1)}%"></i></div>` : '';
    // at least one gain always shows: with room for one, "+12 more" alone hid even a new item the run unlocked
    const room = Math.max(1, (vh < 720 ? 3 : 4) - (pr.unlocks.length ? 1 : 0) - (nm && vh < 720 ? 1 : 0) - tix), shown = g.length > room ? Math.max(1, room - 1) : g.length, more = g.length - shown;
    $('resGains').innerHTML = (rbReady > 0 ? rakeChip(rbReady) : '') + (msReady > 0 ? missionChip(msReady) : '') + g.slice(0, shown).map((x, i) => (x[3] ? unlockChip(x[3], i) : gainChip(x[0], x[1], x[2], i))).join('') +
      (more ? gainChip('more', '', '+' + more + ' more', shown) : '');
    wireUnlockChips();
    const rc = $('rbChip');
    if (rc) rc.addEventListener('click', () => { if (armed(ui.res)) claimRakeback(rc); });
    const mc = $('msChip');
    if (mc) mc.addEventListener('click', () => { if (armed(ui.res)) claimMission(null, null, mc); });
    if (pr.achs.length || pr.unlocks.length || pr.dailies.length || pr.weeklies.length || pr.careers.length || released > 0) xpTimers.push(setTimeout(() => Sound.unlockItem(), up ? 1500 : 500));
  }
  function backToLobby() {
    if (ball.fall && ball.fall.sim) ball.fall = { vx: ball.vx || 0, vy: ball.vy || 0, hover: false, t: 0 }; // the death cam ends with the run
    show(ui.res, false); show(ui.cp, false); hidePrompt(); clearNotices();
    setHudMode(false);
    phase = 'lobby';
    leaveWin();
    run.st = null; run.streak = 0; view.st = null; view.prevHoops = []; ball.lastVis = 0; ghost = null;
    attract.wait = 0.3; attract.st = null;
    setTab('play', true); refreshLobby(); refreshPot();
    if (bank.betLimits) bank.betLimits().then(() => { if (phase === 'lobby') refreshLobby(true); }).catch(() => null);
  }
  if (window.ResizeObserver) { try { const ro = new ResizeObserver(() => { sheetTopC = -1; if (inWin) { measureHero(); layoutStage(true); } }); ro.observe(ui.lobby); ro.observe($('vLocker')); } catch (e) { /* optional */ } }

  // ---------------------------------------------------------------- guidance for new players
  const newPlayer = () => stats.runs <= 2;
  // a dotted path from the ball to the first ring, shown before the first few runs start
  // Walls (special courses): a slab standing on the court, drawn at exactly its collision size. A dark purple body
  // with its near side catching the light, a bright cap, and a soft light over its top so it reads against the dark
  // hall; the one the ball hit flashes white.
  // A wall is a lit panel of the hall, drawn at exactly its collision size: a purple cap on top with a bright edge,
  // a body that darkens toward the floor in faint panel seams, light down its near edge, shade down the far one, and a
  // soft contact shadow and the cap's light on the boards at its foot. Touched, the cap goes white and flares.
  const WALL_G = { body: null, edge: null };
  function drawWalls(c, st, left, width) {
    if (!WALL_G.body) { // unit gradients, top (0) to the floor (1), stretched to each wall's height
      WALL_G.body = c.createLinearGradient(0, 0, 0, 1);
      WALL_G.body.addColorStop(0, '#3b2b6e'); WALL_G.body.addColorStop(0.35, '#2a1d50'); WALL_G.body.addColorStop(1, '#130c27');
      WALL_G.edge = c.createLinearGradient(0, 0, 0, 1);
      WALL_G.edge.addColorStop(0, '#7a5fd0'); WALL_G.edge.addColorStop(1, '#2c2052');
    }
    const F = W.FLOOR;
    for (let i = 0; i < st.walls.length; i++) {
      const w = st.walls[i], x = view.offset + w.x0, wd = w.x1 - w.x0, hgt = F - w.y0;
      if (i < st.wi && !w.hit && w.vt == null) w.vt = view.time; // the ball has just cleared it
      if (x + wd < left - 60 || x > left + width + 60) continue;
      const clr = w.vt == null ? 0 : clamp(1 - (view.time - w.vt) / 0.6, 0, 1); // and its cap lights up as it does
      softGlow(c, x + wd / 2, F + 3, wd * 0.9 + 10, 5, '0,0,0', 0.5, 0); // where it stands on the boards
      c.globalCompositeOperation = 'lighter';
      softGlow(c, x + wd / 2, w.y0, 44, 30, w.hit ? '255,255,255' : RING_GLOW.ring, w.hit ? 0.5 : 0.15, 0.3);
      softGlow(c, x + wd / 2, F + 4, wd * 0.8 + 8, 4, w.hit ? '255,255,255' : RING_GLOW.ring, w.hit ? 0.3 : 0.1, 0); // the cap's light on the floor
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
      c.save(); c.translate(x, w.y0); c.scale(1, hgt);
      c.fillStyle = WALL_G.body; c.fillRect(0, 0, wd, 1);
      c.fillStyle = WALL_G.edge; c.fillRect(0, 0, 3, 1);
      c.restore();
      c.fillStyle = 'rgba(255,255,255,0.035)'; // panel seams
      for (let y = w.y0 + 30; y < F - 8; y += 30) c.fillRect(x + 3, y, wd - 7, 1);
      c.fillStyle = 'rgba(0,0,0,0.32)'; c.fillRect(x + wd - 4, w.y0, 4, hgt);
      c.fillStyle = w.hit ? '#ffffff' : '#9945ff'; c.fillRect(x, w.y0, wd, 5);
      c.fillStyle = 'rgba(255,255,255,0.4)'; c.fillRect(x, w.y0, wd, 1.2);
      if (!w.hit) { c.fillStyle = 'rgba(214,196,255,0.22)'; c.fillRect(x, w.y0 + 5, wd, 1); } // the cap's lit underside
      if (clr > 0) { // a wall the ball has just cleared: its cap flashes pale violet and a soft light rises off it
        const k = clr * clr;
        c.fillStyle = 'rgba(232,220,255,' + (0.75 * k).toFixed(3) + ')'; c.fillRect(x, w.y0, wd, 5);
        c.globalCompositeOperation = 'lighter';
        softGlow(c, x + wd / 2, w.y0 - 4, wd * 0.9 + 24, 22, '214,196,255', 0.32 * k, 0.25);
        c.globalCompositeOperation = 'source-over';
      }
    }
  }
  function drawGuide(c, bx, by) {
    if (phase !== 'ready' || run.level !== 1 || !newPlayer() || !run.st || ball.glide) return;
    const h = run.st.hoops[0], hx = view.offset + h.x, hy = E.hoopY(h, 0);
    const tx = hx - 6, ty = hy - 4, mx = (bx + tx) / 2, my = Math.min(by, hy) - 90;
    const a = 0.32 + 0.1 * Math.sin(view.time * 3);
    c.save();
    c.strokeStyle = 'rgba(255,255,255,' + a.toFixed(3) + ')'; c.lineWidth = 2.2; c.lineCap = 'round';
    c.setLineDash([0.1, 9]); c.lineDashOffset = -view.time * 22;
    c.beginPath(); c.moveTo(bx + 14, by - 10); c.quadraticCurveTo(mx, my, tx, ty - 26); c.stroke();
    c.setLineDash([]);
    // a small down-chevron just above the ring
    c.lineWidth = 2.4; c.strokeStyle = 'rgba(255,255,255,' + (a + 0.15).toFixed(3) + ')';
    const cy = ty - 22 + Math.sin(view.time * 4) * 2;
    c.beginPath(); c.moveTo(tx - 7, cy - 4); c.lineTo(tx, cy + 3); c.lineTo(tx + 7, cy - 4); c.stroke();
    c.restore();
  }

  // ---------------------------------------------------------------- effects
  function hopFx() {
    ball.flapV = -20;
    if (REDUCED) return;
    ball.flareT = Math.max(ball.flareT || 0, 1); // a flap fans the flame (it throws off a few more wisps)...
    if (ball.fire > 0.1) ball.lickAcc += 1.5 * ball.fire;
    // ...and pushes a puff of air down from the wings
    spawn({ x: ball.x - RV * 0.35, y: ball.y + RV * 0.8, vx: ball.vx * 0.25, vy: 140, life: 0.28, max: 0.28, size: RV * 0.62, kind: 8, drag: 5 });
    ball.tiltV -= 6.2;   // lean back on the push...
    ball.stV += 1.7;     // ...stretch up a touch...
    ball.rv -= 4.2;      // ...and a little back-spin
  }
  function feathers(n, nx) {
    const wg = eqWing();
    if (REDUCED || wg.shape) return; // bat, butterfly and mech wings have no feathers
    ball.lastFeather = view.time;
    for (let i = 0; i < n; i++) { const lf = rnd(1.2, 1.6); spawn({ x: ball.x - RV * rnd(0.3, 0.7), y: ball.y - RV * rnd(0.5, 0.9), vx: rnd(-40, 25) - nx * 30, vy: rnd(-70, -30), g: 150, drag: 2.4, life: lf, max: lf, size: RV * rnd(0.3, 0.38), kind: 14, rot: rnd(-0.6, 0.6), sw: rnd(0, 6.28), color: wg.near[1], vein: wg.vein }); }
  }
  function rimFx(h, st) {
    const p = st.impact;
    // contact normal from the nearer rim end, so the squash flattens the ball against that end
    const t = st.tick * DT, hy = E.hoopY(h, t), half = E.hoopW(h, t) / 2;
    let nx = 0, ny = -1, best = Infinity;
    for (let sd = -1; sd <= 1; sd += 2) {
      const px = view.offset + h.x + sd * half * h.c, py = hy + sd * half * h.s;
      const dx = ball.x - px, dy = ball.y - py, d = Math.hypot(dx, dy);
      if (d < best) { best = d; nx = dx / (d || 1); ny = dy / (d || 1); }
    }
    if (!REDUCED) { ball.sqX = nx; ball.sqY = ny; ball.sq = clamp(p / 2600, 0.03, 0.13); ball.sqV = 0; ball.st = 0; ball.stV = 0; }
    ball.rv += (nx > 0 ? 1 : -1) * clamp(p / 70, 1, 7);
    // knocks closer together than this are one sound and one spray
    if (view.time - ball.lastRim < 0.07) return;
    ball.lastRim = view.time;
    // sparks off the rim in the rim's own light (white and its colour), and a small flash of light where it was hit
    const cx = ball.x - nx * P.R, cy = ball.y - ny * P.R, sc = h.cp ? '#aaffdc' : '#c9a8ff';
    for (let i = 0; i < 6; i++) spawn({ x: cx + rnd(-3, 3), y: cy + rnd(-3, 3), vx: nx * rnd(40, 140) + rnd(-60, 60), vy: ny * rnd(40, 140) - rnd(20, 90), g: 900, life: 0.32, max: 0.32, size: 1.7, color: i % 2 ? '#ffffff' : sc, kind: 0 });
    if (!REDUCED) spawn({ x: cx, y: cy, kind: 13, life: 0.26, max: 0.26, size: 3, grow: 16 + clamp(p / 60, 0, 12), a: clamp(p / 1200, 0.18, 0.42), color: h.cp ? RING_GLOW.cp : '214,196,255' });
    if (!REDUCED) view.shake = Math.max(view.shake, clamp(p / 260, 0.5, 1.3));
    // a hard knock shakes a feather or two loose from feathered wings: they rock and drift down in the wing's own
    // colours, small and faint, and are gone in a second and a half. Drawn only; none with reduced motion.
    if (p > 200 && view.time - (ball.lastFeather || -9) > 1.2) feathers(p > 300 ? 2 : 1, nx);
    Sound.rim(p); buzz(8);
  }
  function scoreFx(o, h, st, m, streak, pts) {
    const v = hoopVis(h), rat = o !== 'S' && rattled(h, st);
    if (rat) run.rattles = (run.rattles || 0) + 1;
    // the green ring rattling in is the level saved at the last moment: said once as a callout, not only on the label
    // when that rattle also puts out a nova streak (5+), the one callout says both: a sad "9-swish streak, a rim ends it"
    // and a glad "Saved by the rim" a moment apart for the same ring read as the game changing its mind
    if (rat && h.cp && (run.mode === 'run' || practicing())) {
      const ends = run.ends && (run.endSaid || 0) < 2;
      if (ends) { run.endSaid = (run.endSaid || 0) + 1; run.endFold = 1; }
      callout('Saved by the rim', ends ? 'The green ring rattled in · it ends your ' + run.ends + '-swish streak' : 'The green ring rattled in');
    }
    v.flash = 1; v.pop = o === 'S' ? 1 : 0.45;
    if (ball.fire > 0.3) v.heat = 1;
    const hx = view.offset + h.x, hy = E.hoopY(h, st.tick * DT);
    // a ring the ball knocked on its way in rocks for a moment once it's through, tipping toward the side that was
    // hit and settling (harder after a rattle). Drawn only, and only once the ring is passed, so the rings in play
    // keep their exact collision shape. None with reduced motion.
    if (o !== 'S' && !REDUCED) { const sx = (st.ball.x - h.x) * h.c + (st.ball.y - hy) * h.s; v.wob = rat ? 1 : 0.6; v.wt = 0; v.wd = sx < 0 ? -1 : 1; }
    // dead center: the ball's middle went through within CENTER_EDGE px of the ring's middle (about 1 swish in 10).
    // Read only for what the player is shown, like the rattle; the engine and the payouts never see it.
    const b = st.ball, lx = Math.abs((b.x - h.x) * h.c + (b.y - hy) * h.s), center = o === 'S' && lx < CENTER_EDGE;
    // a close shave: a swish that passed within CLOSE_EDGE px of the rim without touching it (about 1 swish in 20)
    const shave = o === 'S' && !center && E.hoopW(h, st.tick * DT) / 2 - P.R - P.RP - lx < CLOSE_EDGE;
    if (shave) run.shaves = (run.shaves || 0) + 1;
    if (center) run.centers = (run.centers || 0) + 1;
    // dead centers back to back (about 1 swish pair in 100) count up on the ring's label: "Dead center ×2"
    run.cRow = center ? (run.cRow || 0) + 1 : 0;
    const dc = run.cRow >= 2 ? 'Dead center ×' + run.cRow : 'Dead center';
    if (o === 'S') {
      const nova = streak >= 5, hot = streak >= 3, pal = hot ? flameHex(nova) : null;
      for (let i = 0; i < 16; i++) { const a = rnd(0, Math.PI * 2), s = rnd(60, 230); spawn({ x: hx, y: hy + 6, vx: Math.cos(a) * s, vy: Math.sin(a) * s * 0.55 - 30, life: 0.55, max: 0.55, size: rnd(1.4, 2.8), color: pal ? pal[i % 4] : '#ffffff', kind: 0, drag: 2.2 }); }
      // the ripples ring out in the ring's own light: pale violet, pale green off the checkpoint ring, the flame's
      // colours on a streak; the wider second ripple is the deeper tone, so it reads as light, not a grey line (the
      // first is tinted enough to read as violet too: a near-white #ebe2ff looked like a thin grey line on the court)
      const rc = nova ? heatHex(1, 'inner') : hot ? heatHex(0, 'inner') : h.cp ? '#a6ffd6' : '#cdb0ff';
      const rc2 = hot ? rc : h.cp ? '#4cf0ae' : '#b28aff', lc = h.cp ? RING_GLOW.cp : nova ? heatRgb(1) : hot ? heatRgb(0) : '214,196,255';
      const hw = E.hoopW(h, st.tick * DT), rot = h.v ? -Math.PI / 2 : 0; // an upright ring's ripple stands up with it
      spawn({ x: hx, y: hy, kind: 3, life: 0.5, max: 0.5, size: hw / 2 + P.RP, color: rc, rot });
      if (!REDUCED) {
        // a wider, softer ripple after the first, and a shaft of light dropping through the ring (or, through an
        // upright one, a burst of light out the far side)
        spawn({ x: hx, y: hy, kind: 3, life: 0.75, max: 0.75, size: hw / 2 + P.RP, grow: 64 + 8 * Math.min(streak, 5), lw: 5, a: 0.34, color: rc2, rot });
        if (h.v) spawn({ x: hx + 30, y: hy, kind: 13, life: 0.5, max: 0.5, size: 26, grow: 46 + 6 * Math.min(streak, 5), ry: 0.45, a: 0.24 + 0.035 * Math.min(streak, 5), color: lc });
        else spawn({ x: hx, y: hy, kind: 12, life: 0.5, max: 0.5, size: 46 + 6 * Math.min(streak, 5), w: hw * 0.36, a: 0.2 + 0.035 * Math.min(streak, 5), color: lc });
      }
      cheer(streak >= 10 ? 1 : streak >= 5 ? 0.85 : streak >= 3 ? 0.6 : 0.18 * streak, streak >= 3 ? null : 0);
      boardRipple(hx);
      if (streak === 3 || streak === 5) { ignite(nova ? 1 : 0); if (!REDUCED) spawn({ x: ball.x, y: ball.y, kind: 13, life: 0.55, max: 0.55, size: RV * 2, grow: 150, a: 0.5, color: heatRgb(nova ? 1 : 0) }); }
      if (!REDUCED && streak >= 2) ball.flareT = Math.max(ball.flareT || 0, streak === 3 || streak === 5 ? 1.6 : 0.9); // each swish feeds the fire
      Sound.swish(streak); buzz(10);
      if (shave) { Sound.shave(); buzz([4, 20, 4]); }
      if (center) {
        Sound.center();
        if (!REDUCED) for (let i = 0; i < 8; i++) { const a = i / 8 * Math.PI * 2; spawn({ x: hx, y: hy, vx: Math.cos(a) * 150, vy: Math.sin(a) * 150, life: 0.45, max: 0.45, size: 1.8, color: '#ffffff', kind: 0, drag: 3 }); }
      }
    } else {
      Sound.score();
      for (let i = 0; i < (rat ? 12 : 6); i++) { const a = rnd(0, Math.PI * 2), sp = rnd(40, rat ? 190 : 130); spawn({ x: hx, y: hy + 4, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp * 0.5 - 20, life: 0.4, max: 0.4, size: rnd(1.2, 2.2), color: rat && i % 2 ? '#ffffff' : '#cdbcf2', kind: 0, drag: 2.4 }); }
      // it rattled in: the crowd lets its breath out
      // it rattled in: the crowd lets its breath out, and the ring lets the ball through in its own light, a quieter
      // swish: a ripple in the ring's violet (green off the checkpoint ring) that stands up with an upright ring, and a
      // faint shaft of light dropping through it (a soft burst out the far side of an upright one)
      if (rat) {
        Sound.cheer(0.18); buzz([6, 30, 10]);
        if (!REDUCED) {
          const hw = E.hoopW(h, st.tick * DT), rot = h.v ? -Math.PI / 2 : 0, lc = h.cp ? RING_GLOW.cp : '214,196,255';
          spawn({ x: hx, y: hy, kind: 3, life: 0.55, max: 0.55, size: hw / 2 + P.RP, grow: 40, lw: 4, a: 0.4, color: h.cp ? '#4cf0ae' : '#b28aff', rot });
          if (h.v) spawn({ x: hx + 24, y: hy, kind: 13, life: 0.45, max: 0.45, size: 20, grow: 34, ry: 0.45, a: 0.16, color: lc });
          else spawn({ x: hx, y: hy, kind: 12, life: 0.45, max: 0.45, size: 38, w: hw * 0.3, a: 0.13, color: lc });
        }
      }
    }
    if (m != null) {
      // a ring that sets off a callout (3, 5, every 5th from 10) shows only its points: the callout says the rest
      const called = o === 'S' && !run.quietCall && (streak === 3 || streak === 5 || (streak >= 10 && streak % 5 === 0));
      // a lone swish through a moving ring or over a tilted rim names the ring it beat, in the words of its first-time callout
      // and a swish through a breathing ring near the narrowest point of its breath (before the streak is on fire) says so
      const narrow = o === 'S' && streak < 3 && h.pw > 0 && E.hoopW(h, st.tick * DT) < h.w - h.pw * 0.7;
      const kindSw = narrow ? 'Caught it narrow' : o === 'S' && streak === 1 ? (h.amp ? 'Timed it' : h.tilt && !h.v ? 'High side' : null) : null;
      const label = called ? '+' + pts : (center ? dc : shave ? 'Close shave' : kindSw || (o === 'S' ? streakName(streak) : rat ? 'Rattled in' : 'Rim')) + (pts ? ' +' + pts : '');
      // a swish's label takes the ring's own light, like its ripples: pale violet, pale green off the checkpoint ring, the flame's
      // colours on a streak (tinted enough to read as that light: a near-white #ebe2ff read as grey once the label faded)
      const col = o === 'S' ? (streak >= 5 ? heatHex(1, 'inner') : streak >= 3 ? heatHex(0, 'inner') : h.cp ? '#b6ffdc' : '#d9c4ff') : rat ? '#ffffff' : 'rgba(222,230,255,0.75)';
      const glow = o === 'S' ? (streak >= 5 ? heatRgb(1) : streak >= 3 ? heatRgb(0) : h.cp ? RING_GLOW.cp : RING_GLOW.ring) : null;
      // up and behind the ball's path, so the label never sits on the ball
      floatText(hx - 10, hy - 70, label, called && center ? dc : called && shave ? 'Close shave' : null, col, o === 'S' ? 19 + Math.min(streak, 5) * 1.1 : 17, glow);
      if (o === 'S' && (streak === 3 || streak === 5 || streak === 10)) Sound.fire();
    }
  }
  // the moment the ball catches fire: a ring of flame bursts off it
  function ignite(n) {
    const N = REDUCED ? 5 : 12;
    for (let i = 0; i < N; i++) {
      const a = (i + rnd(-0.4, 0.4)) / N * Math.PI * 2, sp = rnd(90, 210);
      spawn({ x: ball.x + Math.cos(a) * RV * 0.6, y: ball.y + Math.sin(a) * RV * 0.6, vx: Math.cos(a) * sp + ball.vx * 0.6, vy: Math.sin(a) * sp - 40, life: rnd(0.24, 0.4), max: 0.4, size: RV * rnd(0.35, 0.6), kind: 6, n, burst: true, drag: 4, sw: rnd(-1, 1) });
    }
    spawn({ x: ball.x, y: ball.y, kind: 3, life: 0.4, max: 0.4, size: RV * 1.1, color: heatHex(n ? 1 : 0, 'inner') });
  }
  // the streak broke: the flame goes out in a puff of smoke, with a few last embers of its colour rising in it
  function douse(x, y) {
    for (let i = 0; i < (REDUCED ? 3 : 9); i++) spawn({ x: x + rnd(-8, 8), y: y + rnd(-8, 4), vx: rnd(-40, 20) + ball.vx * 0.2, vy: rnd(-150, -70), life: rnd(0.7, 1.1), max: 1.1, size: RV * rnd(0.6, 1.05), kind: 7, drag: 1.2 });
    if (!REDUCED) {
      const col = heatHex(ball.nova > 0.5 ? 1 : 0, 'inner');
      for (let i = 0; i < 6; i++) spawn({ x: x + rnd(-10, 10), y: y + rnd(-8, 6), vx: rnd(-30, 25) + ball.vx * 0.2, vy: rnd(-120, -50), life: rnd(0.45, 0.8), max: 0.8, size: rnd(1, 1.9), color: col, kind: 0, drag: 1.6 });
    }
    Sound.douse();
  }
  function confetti(x, y, n) {
    const cols = ['#9945ff', '#14f195', '#ffffff', '#c39bff', '#8dffcf'];
    for (let i = 0; i < n; i++) spawn({ x: x + rnd(-30, 30), y: y + rnd(-10, 10), vx: rnd(-260, 260), vy: rnd(-520, -160), g: 900, drag: 1.2, life: rnd(1.1, 1.8), max: 1.8, size: rnd(4, 7), color: cols[i % cols.length], kind: 1, rot: rnd(0, 6), vr: rnd(-12, 12), fl: rnd(0, 6.28), vf: rnd(7, 15) });
    // and a few streamers among it, in purple and green, slower to fall
    for (let i = 0, m = Math.floor(n / 9); i < m; i++) spawn({ x: x + rnd(-24, 24), y: y + rnd(-8, 8), vx: rnd(-180, 180), vy: rnd(-460, -200), g: 560, drag: 1.7, life: rnd(1.4, 2.0), max: 2.0, size: rnd(18, 26), color: i % 2 ? '#14f195' : '#b48aff', kind: 15, rot: rnd(0, 6.28), vr: rnd(-3, 3), ph: rnd(0, 6.28) });
  }
  // celebrations: a burst of flat confetti over the cards (wins, level-ups, special clears, pot wins)
  const FX_COLS = ['#9945ff', '#14f195', '#ffffff', '#c39bff', '#8dffcf', '#9945ff', '#14f195']; // Solana purple and green, and white
  let fxParts = [], fxRaf = 0, fxLast = 0, fxW = 0, fxH = 0;
  function fxPrep() {
    const el = $('fxLayer');
    if (REDUCED || !el) return null;
    const W = (fxW = innerWidth), H = (fxH = innerHeight), k = Math.min(window.devicePixelRatio || 1, 2);
    if (el.width !== Math.round(W * k) || el.height !== Math.round(H * k)) { el.width = Math.round(W * k); el.height = Math.round(H * k); }
    return el;
  }
  function fxStart() { if (!fxRaf) { fxLast = performance.now(); fxRaf = requestAnimationFrame(fxTick); } }
  const fxPiece = (x, y, vx, vy, i, max) => ({ x, y, vx, vy, w: 5 + Math.random() * 5, h: 8 + Math.random() * 6, rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 14,
    flip: Math.random() * 6.28, vf: 6 + Math.random() * 8, c: FX_COLS[i % FX_COLS.length], life: 0, max, dot: Math.random() < 0.22 });
  // a small burst from a point (a Claim key), up and out
  function burstFx(x, y, n) {
    if (!fxPrep()) return;
    for (let i = 0; i < n; i++) { const a = -Math.PI / 2 + (Math.random() - 0.5) * 2.6, sp = 260 + Math.random() * 380; fxParts.push(fxPiece(x, y, Math.cos(a) * sp, Math.sin(a) * sp, i, 0.8 + Math.random() * 0.6)); }
    fxStart();
  }
  // a SOL coin: green, turning as it flies, on an arc from (x0, y0) to (x1, y1) after a delay; land() when it gets
  // there. fade: it fades out on the way instead (nowhere to land)
  function coinFx(x0, y0, x1, y1, delay, land, fade) {
    if (!fxPrep()) return;
    fxParts.push({ coin: true, x0, y0, x1, y1, cx: (x0 + x1) / 2 + (Math.random() - 0.5) * 90, cy: Math.min(y0, y1) - 60 - Math.random() * 70, life: -delay, dur: 0.5 + Math.random() * 0.16,
      r: 6 + Math.random() * 2, spin: Math.random() * 6.28, land, fade, x: x0, y: y0 });
    fxStart();
  }
  function celebrate(n, from) {
    const el = fxPrep();
    if (!el) return;
    const W = fxW, H = fxH;
    const r = from && from.getBoundingClientRect ? from.getBoundingClientRect() : { left: W / 2 - 120, right: W / 2 + 120, top: H * 0.38 };
    for (let i = 0; i < (n || 90); i++) {
      const side = i % 2 ? 1 : -1, ang = -Math.PI / 2 - side * (0.12 + Math.random() * 0.6), sp = 520 + Math.random() * 520; // two cannons at the card's top corners, aimed up and in
      fxParts.push(fxPiece(side < 0 ? r.left + 28 : r.right - 28, r.top + 24, Math.cos(ang) * sp, Math.sin(ang) * sp, i, 1.7 + Math.random() * 0.9));
    }
    fxStart();
  }
  function fxTick(t) {
    const el = $('fxLayer'), dt = Math.min(0.05, Math.max(0, (t - fxLast) / 1000)), k = el.width / Math.max(1, fxW), g = el.getContext('2d');
    fxLast = t;
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, el.width, el.height); g.setTransform(k, 0, 0, k, 0, 0);
    fxParts = fxParts.filter((p) => {
      p.life += dt;
      if (!p.coin) return p.life < p.max && p.y < fxH + 40;
      if (p.life < p.dur) return true;
      if (p.land) p.land();
      return false;
    });
    for (const p of fxParts) {
      if (p.coin) { if (p.life >= 0) drawCoin(g, p); continue; }
      p.vy += 1300 * dt; p.vx *= Math.exp(-2.4 * dt); p.vy *= Math.exp((p.vy > 0 ? -3.4 : -2.2) * dt); // pieces flutter down slowly
      p.x += p.vx * dt + Math.sin(p.flip) * 14 * dt; p.y += p.vy * dt; p.rot += p.vr * dt; p.flip += p.vf * dt;
      g.globalAlpha = Math.min(1, (p.max - p.life) / 0.45); g.fillStyle = p.c;
      g.save(); g.translate(p.x, p.y); g.rotate(p.rot); g.scale(1, Math.cos(p.flip));
      if (p.dot) { g.beginPath(); g.arc(0, 0, p.w * 0.55, 0, 6.2832); g.fill(); } else g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      g.restore();
    }
    g.globalAlpha = 1;
    if (fxParts.length) fxRaf = requestAnimationFrame(fxTick);
    else { fxRaf = 0; g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, el.width, el.height); }
  }
  function drawCoin(g, p) {
    const k = p.life / p.dur, e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2, u = 1 - e;
    const x = u * u * p.x0 + 2 * u * e * p.cx + e * e * p.x1, y = u * u * p.y0 + 2 * u * e * p.cy + e * e * p.y1;
    const r = p.r * (1 + 0.3 * Math.sin(Math.PI * k)) * (1 - 0.3 * k), turn = Math.max(0.3, Math.abs(Math.cos(p.spin + p.life * 11)));
    g.globalAlpha = Math.min(1, p.life / 0.08) * (p.fade ? Math.min(1, (1 - k) / 0.35) : 1);
    g.save(); g.translate(x, y); g.scale(turn, 1);
    g.shadowColor = 'rgba(20, 241, 149, 0.65)'; g.shadowBlur = 10;
    g.fillStyle = '#0a9e62'; g.beginPath(); g.arc(0, 0, r, 0, 6.2832); g.fill(); // the coin's edge
    g.shadowBlur = 0;
    g.fillStyle = '#14f195'; g.beginPath(); g.arc(0, -0.7, r * 0.8, 0, 6.2832); g.fill(); // its face
    g.fillStyle = 'rgba(255, 255, 255, 0.7)'; g.beginPath(); g.ellipse(-r * 0.25, -r * 0.38, r * 0.32, r * 0.15, -0.5, 0, 6.2832); g.fill(); // a glint
    g.restore();
  }
  // The moment SOL is claimed (a mission, a trophy, rakeback): the key pops, a burst of confetti leaves it, and SOL
  // coins arc from it into the balance one after another, each pinging a step higher, while the balance counts up and
  // a green "+0.002 SOL" rises under it. Where the balance isn't on screen (a page, the result card's run) the coins
  // fountain up from the key and fade. On a card the confetti comes from the card's corners, behind it, as for any
  // win. before: the balance before the claim. Returns whether it played (not with reduced motion).
  let gainEl = null;
  function claimFx(el, amount, before) {
    Sound.claim(); buzz([12, 40, 12, 40, 18]);
    const after = bank.balance();
    if (REDUCED || !el || !el.isConnected) { setBalance(); return false; }
    hudAnim(el, 'claim', [{ transform: 'scale(1)' }, { transform: 'scale(1.16)', offset: 0.3 }, { transform: 'scale(0.95)', offset: 0.65 }, { transform: 'scale(1)' }], { duration: 560, easing: EASE_OUT });
    const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, card = el.closest('.card');
    const n = clamp(Math.round(5 + 1.4 * Math.log10(Math.max(1, amount * 1000))), 5, 9);
    if (card) { // the coins would fly behind the card: confetti from its corners, and the coins' pings
      celebrate(46, card); setBalance();
      for (let i = 0; i < n; i++) setTimeout(() => Sound.coin(i), 520 + i * 65);
      return true;
    }
    burstFx(cx, cy, 28);
    const bal = $('balBtn'), b = bal && phase === 'lobby' && !nav.page && bal.offsetParent !== null ? bal.getBoundingClientRect() : null, to = b && b.width ? b : null;
    // the balance counts up with enough decimals to see the claim land (10.000 to 10.001), then settles back
    const dp = Math.max(after >= 1 ? 2 : 4, [2, 3, 4].find((d) => Math.abs(amount * 10 ** d - Math.round(amount * 10 ** d)) < 1e-6) || 4), fmtC = (v) => v.toFixed(dp);
    let landed = 0;
    for (let i = 0; i < n; i++) {
      const tx = to ? to.left + to.width * 0.3 : cx + (Math.random() - 0.5) * 140, ty = to ? to.top + to.height / 2 : cy - 130 - Math.random() * 50;
      coinFx(cx + (Math.random() - 0.5) * 16, cy + (Math.random() - 0.5) * 8, tx, ty, i * 0.065, () => {
        Sound.coin(landed);
        if (to) {
          if (!landed) { ui.bal.textContent = fmtC(before); countUp(ui.bal, before, after, fmtC, 120 + n * 65); }
          hudAnim(bal, 'bump', [{ transform: 'scale(1.07)' }, { transform: 'scale(1)' }], { duration: 260, easing: EASE_OUT });
        }
        if (++landed === n) { if (to) gainUnder(to, amount); setTimeout(() => { if (ui.bal.textContent === fmtC(after)) setBalance(); }, to ? 1900 : 0); }
      }, !to);
    }
    if (!to) setBalance();
    return true;
  }
  // a green "+0.002 SOL" that rises under the balance and fades
  function gainUnder(r, amount) {
    if (!gainEl) { gainEl = document.createElement('div'); gainEl.className = 'claim-gain'; gainEl.setAttribute('aria-hidden', 'true'); document.body.appendChild(gainEl); }
    gainEl.textContent = '+' + fmtClaim(amount) + ' SOL';
    gainEl.style.left = (r.left + r.width / 2) + 'px'; gainEl.style.top = (r.bottom + 6) + 'px';
    hudAnim(gainEl, 'up', [{ opacity: 0, transform: 'translate(-50%, -6px) scale(0.9)' }, { opacity: 1, transform: 'translate(-50%, 0) scale(1.05)', offset: 0.18 },
      { opacity: 1, transform: 'translate(-50%, 2px) scale(1)', offset: 0.7 }, { opacity: 0, transform: 'translate(-50%, 10px) scale(1)' }], { duration: 1500, easing: 'ease-out' });
  }
  function winFx(k) {
    Sound.cash(); buzz([10, 30, 10, 30, 60]);
    const big = clamp(Math.log(Math.max(1, run.total)) / Math.log(20), 0, 1); // 1× murmur, 20×+ a roar
    Sound.applause(Math.max(0.25, big, (k || 1) - 1)); if (big > 0.3 || k > 1) Sound.cheer(Math.max(big, 0.5));
    cheer(Math.max(0.45, big, (k || 1) - 1), Math.round(4 + 10 * big));
    // the LED board says how big it was: a bar of light runs along it once for a win, twice from 5×, three times
    // from 20× (the Daily Dunk's medal language; none for the bet back, none with reduced motion)
    const bars = run.total >= 20 ? 3 : run.total >= 5 ? 2 : run.total > 1.0001 ? 1 : 0;
    if (bars) { sweep(bars); boardSay(fmtMult(run.total)); pyro(bars - 1); }
    const n = Math.round(26 * (k || 1));
    for (let i = 0; i < n; i++) spawn({ x: ball.x + rnd(-20, 20), y: ball.y + rnd(-20, 10), vx: rnd(-220, 220), vy: rnd(-560, -220), g: 1000, life: rnd(1.2, 1.9), max: 1.9, size: rnd(7, 10), color: i % 2 ? '#14f195' : '#b98cff', kind: 4, rot: rnd(0, 6), vr: rnd(-8, 8) });
    confetti(ball.x, ball.y - 40, Math.round(36 * (k || 1)));
  }

  // ---------------------------------------------------------------- attract mode (lobby background)
  function attractStep(dt) {
    if (!attract.st) {
      attract.wait -= dt;
      if (attract.wait > 0) return;
      attract.level = 1 + Math.floor(Math.random() * 3);
      const def = E.generateLevel('demo-' + Math.random().toString(36).slice(2), 1, attract.level);
      view.prevHoops = keepBehind(view.st);
      view.offset = ball.x + 40;
      attract.st = E.createState(def); view.st = attract.st;
      attract.bot = BOT.createBot('perfect', E.makeRng('a' + Math.random()));
      attract.tap = true; attract.acc = 0; attract.streak = 0;
      settleOffset();
      ball.glide = glideTo(view.offset, def.startY, 0.5, def.speed, 0); // arrives already flying at the level's speed
      return;
    }
    if (ball.glide) return;
    attract.acc += dt;
    let n = 0;
    while (attract.acc >= DT && n++ < 10) {
      attract.acc -= DT;
      const st = attract.st, b = st.ball;
      ball.px = view.offset + b.x; ball.py = b.y;
      const hi = st.next;
      const ev = E.step(st, attract.tap);
      ball.x = view.offset + b.x; ball.y = b.y; ball.vy = b.vy; ball.vx = b.vx;
      if (ev & EV.FLAP) hopFx();
      if (ev & EV.SCORE) {
        const o = st.outcomes[st.outcomes.length - 1];
        attract.streak = o === 'S' ? attract.streak + 1 : 0;
        const v = hoopVis(st.hoops[hi]); v.flash = 1;
        // the lobby's swishes ring out in the ring's pale violet too (pale green off the checkpoint ring), as in a run
        if (o === 'S') spawn({ x: view.offset + st.hoops[hi].x, y: E.hoopY(st.hoops[hi], st.tick * DT), kind: 3, life: 0.5, max: 0.5, size: st.hoops[hi].w / 2 + P.RP, color: st.hoops[hi].cp ? '#a6ffd6' : '#cdb0ff', rot: st.hoops[hi].v ? -Math.PI / 2 : 0 });
      }
      if (st.done) {
        attract.st = null; attract.wait = 0.15;
        ball.fall = { vx: b.vx, vy: -200, hover: true, t: 0 };
        break;
      }
      attract.tap = BOT.decide(attract.bot, st);
    }
  }

  // ---------------------------------------------------------------- main loop
  // The page's layout is read only here, at the start of a frame, before anything in the frame writes to the page:
  // the browser has just laid it out to paint the last frame, so the read costs nothing. Reading it after a write
  // (a ring scored, the pot ticking up) would make the browser lay the page out again in the middle of the frame.
  const HUD_Q = ['#hud .hud-left .lvl', '#streak.on', '#hud .hud-mid'];
  function measureHero() { // the page's window onto the arena, in screen px: measured after the page changes (a tab, a resize)
    const lk = nav.tab === 'locker', sheet = lk ? vL : ui.lobby;
    if (sheet.classList.contains('hide')) return;
    const h = lk ? $('lkHero') : $('hero');
    heroT = sheet.offsetTop + h.offsetTop; heroB = heroT + h.offsetHeight; sheetTopC = heroT;
    heroL = sheet.offsetLeft + h.offsetLeft; heroR = heroL + h.offsetWidth;
  }
  function readLayout() {
    if (phase === 'lobby') { view.hudBot = 0; STK.rect = null; if (sheetTopC < 0) measureHero(); return; }
    // the streak meter, so it can fade while the ball flies behind it: measured after it changes (its name grows
    // from "Double" to "Unstoppable"), and once a second in case the page moved
    if (STK.el.classList.contains('on') && (!STK.rect || STK.dirty || HUD_DIRTY.on || ++STK.k % 60 === 0)) { STK.rect = STK.el.getBoundingClientRect(); STK.dirty = false; }
    if (HUD_DIRTY.on || !(view.time - view.hudAt < 2)) { // where the HUD ends, so ring labels float below it (small phones)
      view.hudAt = view.time; HUD_DIRTY.on = false;
      let b = 0;
      for (const q of HUD_Q) { const e = document.querySelector(q), r = e && e.getBoundingClientRect(); if (r && r.height && r.right > runL && r.left < runR) b = Math.max(b, r.bottom); }
      view.hudBot = b;
    }
  }
  let last = performance.now();
  // Sitting in the Play tab with nobody touching it, the demo flight was drawn at the screen's full rate (60 or 120 a
  // second) for as long as the page stayed open. After 20 s with no input it draws about 30 a second; any touch, key
  // or mouse move brings the full rate back at once.
  let lastInput = performance.now();
  const touched = () => { lastInput = performance.now(); };
  ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'].forEach((n) => window.addEventListener(n, touched, { capture: true, passive: true }));
  const IDLE_PHASES = { lobby: 1, ready: 1, paused: 1, over: 1, checkpoint: 1 }; // phases where nothing runs on its own clock, so drawing at half rate when idle saves battery
  function frame(tNow) {
    if (IDLE_PHASES[phase] && !dbg.hold && tNow - last < 30 && tNow - lastInput > 20000) { requestAnimationFrame(frame); return; } // nobody has touched it for 20 s outside a run (lobby demo, waiting for the first tap, paused, a result or checkpoint card): about 30 a second
    let dt = (tNow - last) / 1000; last = tNow;
    if (dbg.hold) { // frozen for tests; step(n) plays n more frames of 1/60 s
      if (!(dbg.steps > 0)) { tickCounts(tNow); requestAnimationFrame(frame); return; }
      dbg.steps--; dt = dbg.stepDt || 1 / 60;
    }
    if (dt > 0.1) dt = 0.1;
    Sound.groove(phase === 'play' && !run.lost && !document.hidden ? (run.streak >= 5 ? 2 : run.streak >= 3 ? 1 : 0) : 0); // the streak groove
    if (dt < 0) dt = 0;
    if (nav.cover && phase === 'lobby') { tickCounts(tNow); requestAnimationFrame(frame); return; } // a full page covers the arena
    readLayout();
    view.time += dt;
    // a phone that can't hold about 40 fps during play for 2 s draws at a lower resolution, so the game stays smooth
    if (!dbg.hold && dt > 0 && dt < 0.1) {
      perf.avg += (dt - perf.avg) * 0.05;
      if (phase === 'play' && perf.trial) { // 2 s of play after each step down: faster frames keep it; if none, even at 1x, undo it
        if ((perf.trial.t += dt) > 2) {
          if (perf.avg < perf.trial.avg * 0.88) perf.trial = null;
          else if (dprCap > 1) { dprCap = Math.max(1, dprCap - 0.5); perf.trial.t = 0; resize(); }
          else { dprCap = perf.trial.cap; perf.keep = true; perf.trial = null; resize(); }
          perf.slow = 0;
        }
      } else if (phase === 'play' && perf.avg > 0.025 && !perf.keep) {
        perf.slow += dt;
        if (perf.slow > 2 && dprCap > 1 && (window.devicePixelRatio || 1) > 1) { perf.trial = { cap: dprCap, avg: perf.avg, t: 0 }; dprCap = Math.max(1, dprCap - 0.5); perf.slow = 0; resize(); }
      } else perf.slow = 0;
    }

    if (phase === 'play') {
      const w = (practicing() || run.mode === 'dunk') && run.watch;
      acc += w ? (run.st && run.st.tick >= w.end - WATCH_SLOW ? dt * WATCH_K : dt) : run.slow && practicing() ? dt * SLOW_K : dt; // practice slowed down: the same course and ticks, at 3/4 speed; a replay slows near its miss
      let n = 0;
      while (acc >= DT && n++ < 12) { acc -= DT; physicsTick(); if (phase !== 'play') { acc = 0; break; } }
    } else if (phase === 'lobby') attractStep(dt);

    // cosmetic ball motion outside physics
    if (ball.glide) {
      const g = ball.glide; g.t = Math.min(1, g.t + dt / g.d);
      const u = g.t, u2 = u * u, u3 = u2 * u, D = g.d;
      const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = 3 * u2 - 2 * u3, h11 = u3 - u2;
      const d00 = 6 * u2 - 6 * u, d10 = 3 * u2 - 4 * u + 1, d01 = 6 * u - 6 * u2, d11 = 3 * u2 - 2 * u;
      ball.px = ball.x; ball.py = ball.y;
      ball.x = h00 * g.fx + h10 * D * g.v0x + h01 * g.tx + h11 * D * g.v1x;
      ball.y = h00 * g.fy + h10 * D * g.v0y + h01 * g.ty + h11 * D * g.v1y;
      ball.vx = (d00 * g.fx + d01 * g.tx) / D + d10 * g.v0x + d11 * g.v1x;
      ball.vy = (d00 * g.fy + d01 * g.ty) / D + d10 * g.v0y + d11 * g.v1y;
      if (g.t >= 1) { ball.glide = null; ball.fall = null; ball.readyT = 0; }
    } else if (ball.fall && ball.fall.sim && phase !== 'play' && phase !== 'lobby') {
      camStep(ball.fall, dt);
    } else if (ball.fall && !ball.fall.sim && (phase !== 'play' && (phase !== 'lobby' || !attract.st))) {
      const f = ball.fall; f.t += dt;
      ball.px = ball.x; ball.py = ball.y;
      if (f.hover) {
        f.vy = lerp(f.vy, Math.sin(view.time * 3) * 30, 1 - Math.exp(-dt * 3));
        f.vx = lerp(f.vx, 60, 1 - Math.exp(-dt * 1.5));
        if (Math.floor(view.time * 3) !== Math.floor((view.time - dt) * 3)) ball.flapV = -14;
      } else f.vy += P.G * dt;
      ball.x += f.vx * dt; ball.y += f.vy * dt;
      if (!f.hover && ball.y > W.FLOOR - P.R) { ball.y = W.FLOOR - P.R; f.vy *= -0.35; f.vx *= 0.7; if (Math.abs(f.vy) < 40) f.vy = 0; }
      ball.vy = f.vy; ball.vx = f.vx;
    } else if (phase === 'ready' && run.st) {
      // waiting for the tap: a gentle bob that eases in from rest where the glide left the ball, no jump
      const T = (ball.readyT = (ball.readyT || 0) + dt), e = clamp(T / 0.6, 0, 1), k = e * e * (3 - 2 * e);
      ball.px = ball.x; ball.py = ball.y;
      ball.x = view.offset + run.st.ball.x; ball.y = run.st.ball.y + Math.sin(T * 4) * 5 * k;
      if (Math.floor(T * 2.2) !== Math.floor((T - dt) * 2.2)) ball.flapV = -16;
      ball.vy = Math.cos(T * 4) * 20 * k; ball.vx = 0;
      if (run.watch && T > 0.9) beginPlay(); // a replay starts by itself
      // a real-money level starts by itself after AUTO_GO seconds: the server's clock is already running
      if (noPause()) {
        const left = Math.ceil(AUTO_GO - T);
        if (left <= 0) beginPlay();
        else if (left <= 3 && left !== run.goN) { run.goN = left; showPrompt(String(left), 'Starts by itself'); }
      }
    }
    // Physics runs at 120 Hz; the ball is drawn between its last two physics positions, by how far the clock has
    // got toward the next tick, so it moves evenly whatever the screen's refresh rate. The lobby's demo run does
    // the same (it used to draw the latest tick, so it judders whenever a frame got one tick more or fewer).
    const demo = phase === 'lobby' && attract.st && !ball.glide;
    const cam = ball.fall && ball.fall.sim && phase !== 'play' && phase !== 'lobby' ? ball.fall : null; // the death cam, drawn between its ticks too
    const alpha = phase === 'play' ? clamp(acc / DT, 0, 1) : demo ? clamp(attract.acc / DT, 0, 1) : cam ? clamp(cam.acc / DT, 0, 1) : 1;
    view.alpha = alpha; view.interp = phase === 'play' || demo || !!cam;
    const ix = lerp(ball.px, ball.x, alpha), iy = lerp(ball.py, ball.y, alpha);
    const fdt = cam ? dt * cam.ts : dt; // in slow motion the sparks, shake and camera slow down with the ball
    updateFx(fdt, ix, iy);
    render(alpha, ix + ball.ox, iy + ball.oy, fdt);
    streakDodge();
    tickCounts(tNow); // writes to the page last
    requestAnimationFrame(frame);
  }

  // one frame of the death cam (see deathCam): the copy steps at the slowed clock; once the ball is down on the floor,
  // or after CAM_MAX seconds, the plain fall takes over from where it is, at full speed
  function camStep(f, dt) {
    const sim = f.sim, b = sim.ball;
    f.t += dt; f.ts = camScale(f.t); f.acc += dt * f.ts;
    let n = 0;
    while (f.acc >= DT && n++ < 12) {
      f.acc -= DT;
      ball.px = ball.x; ball.py = ball.y;
      const hi = sim.next;
      sim.done = false; sim.result = null; // the copy never ends: it only shows where the ball goes
      const ev = E.step(sim, false);
      ball.x = view.offset + b.x; ball.y = b.y; ball.vx = b.vx; ball.vy = b.vy;
      if ((ev & EV.RIM) && sim.hoops[hi]) rimFx(sim.hoops[hi], sim);
      // the missed ring keeps marking the copy as over, which skips the engine's own floor and wall tests: test here
      const floor = b.y > W.FLOOR - P.R, wall = !floor && sim.walls.some((w) => b.x + P.R > w.x0 && b.x - P.R < w.x1 && b.y + P.R > w.y0);
      if (floor || wall || f.t > CAM_MAX) {
        ball.fall = { vx: wall ? -b.vx * 0.3 : b.vx * 0.7, vy: floor || wall ? -Math.abs(b.vy) * 0.35 : b.vy, hover: false, t: 0 };
        if (floor) ball.y = W.FLOOR - P.R;
        f.acc = 0;
        return;
      }
    }
  }

  function updateFx(dt, ix, iy) {
    const ko = Math.exp(-dt * 10); ball.ox *= ko; ball.oy *= ko;
    if (Math.abs(ball.ox) + Math.abs(ball.oy) < 0.05) { ball.ox = 0; ball.oy = 0; }
    const dxw = ix + ball.ox, dyw = iy + ball.oy; // the ball as drawn
    pushTrail(dxw, dyw); trailFx(dxw, dyw);
    // a ball that has come to rest on the floor after a miss gives one last flutter, then its wings sag (`ball.rest`,
    // drawn only); it springs back the moment it moves again
    const f = ball.fall, down = !!(f && !f.sim && !f.hover && f.vy === 0 && ball.y >= W.FLOOR - P.R - 0.5);
    if (down && !(ball.rest > 0) && !REDUCED) ball.flapV = -9;
    ball.rest = down ? (REDUCED ? 1 : Math.min(1, (ball.rest || 0) + dt / 1.1)) : 0;
    // wing: damped spring; taps kick it down
    ball.flapV += (-200 * ball.flap - 16 * ball.flapV) * dt;
    ball.flap += ball.flapV * dt;
    // character: the ball leans with its vertical speed (back when rising, nose-down when
    // falling) on a slightly bouncy spring, so every hop has a little lean-and-settle
    const sub = Math.max(1, Math.ceil(dt / 0.008)), h = dt / sub;
    const lean = ball.hidden ? 0 : clamp(ball.vy / P.VMAX, -1, 1) * 0.2;
    for (let i = 0; i < sub; i++) {
      ball.tiltV += (170 * (lean - ball.tilt) - 15 * ball.tiltV) * h; ball.tilt += ball.tiltV * h;
      ball.stV += (-420 * ball.st - 15 * ball.stV) * h; ball.st += ball.stV * h;
      ball.sqV += (-900 * ball.sq - 26 * ball.sqV) * h; ball.sq += ball.sqV * h;
    }
    ball.tilt = clamp(ball.tilt, -0.6, 0.45);
    ball.rv *= Math.exp(-dt * 4.5);
    ball.rot += (ball.vx / P.R * 0.3 + ball.rv) * dt;
    // fire: the ball smoulders on a double swish, burns purple from three in a row and green from five
    const vis = dbg.fx != null ? dbg.fx : phase === 'lobby' ? (nav.fx != null ? nav.fx : Math.min(attract.streak, 4)) : run.lost ? 0 : run.streak;
    const fireT = vis >= 5 ? 1 : vis === 4 ? 0.82 : vis === 3 ? 0.64 : vis === 2 ? 0.3 : 0;
    ball.fire = lerp(ball.fire, fireT, 1 - Math.exp(-dt * (fireT > ball.fire ? 5 : 3.5)));
    if (ball.fire < 0.004) ball.fire = 0;
    if (fireT > 0) ball.nova = lerp(ball.nova, vis >= 5 ? 1 : 0, 1 - Math.exp(-dt * 3));
    if (vis === 0 && ball.lastVis >= 2 && ball.fire > 0.12 && !ball.hidden) douse(dxw, dyw);
    ball.lastVis = vis;
    // the flame: burning gas shed by the ball (see updateFlame)
    // the flare rises to a tap or a swish over a few hundredths of a second (a step from one frame to the next
    // made the whole flame jump) and dies back over a quarter of a second
    ball.flareT = (ball.flareT || 0) * Math.exp(-dt * 6);
    ball.flare += (ball.flareT - ball.flare) * (1 - Math.exp(-dt * 30));
    ball.flick = 0.86 + 0.14 * noise1(view.time * 9.5 + 40);
    updateFlame(Math.min(dt, 1 / 20));
    if (ball.fire > 0.04 && !ball.hidden) {
      const f = ball.fire, n = ball.nova, dx = ball.fdx, dy = ball.fdy;
      // now and then the very tip of a tongue lifts away as a wisp
      ball.lickAcc += dt * (REDUCED ? 2 : 7) * f;
      while (ball.lickAcc >= 1) {
        ball.lickAcc -= 1;
        const p = flame.T[(Math.random() * flame.T.length) | 0].pts[0];
        if (!p) break;
        spawn({ x: dxw + p.x, y: dyw + p.y, vx: p.vx * 0.5, vy: p.vy * 0.5 - 40, g: -300, life: rnd(0.18, 0.3), max: 0.3, size: RV * rnd(0.16, 0.28) * (0.6 + 0.6 * f), kind: 6, n, drag: 2.4, sw: rnd(-1, 1) });
      }
      ball.emberAcc += dt * (REDUCED ? 3 : 16) * f;
      while (ball.emberAcc >= 1) {
        ball.emberAcc -= 1;
        const pal = flameHex(n > 0.5);
        spawn({ x: dxw + rnd(-0.6, 0.6) * RV, y: dyw + rnd(-0.6, 0.6) * RV, vx: ball.vx * 0.3 + dx * rnd(40, 120) + rnd(-30, 30), vy: ball.vy * 0.3 + dy * rnd(40, 120) - 50, life: rnd(0.45, 0.85), max: 0.85, size: rnd(1, 2.2), color: pal[(Math.random() * 3) | 0], kind: 5, drag: 1.4 });
      }
    }
    let live = 0;
    for (let i = 0; i < parts.length; i++) { // the spent ones are dropped in one pass, keeping the drawing order
      const p = parts[i];
      p.life -= dt;
      if (p.life <= 0) continue;
      p.vy += p.g * dt;
      if (p.drag) { const k = Math.exp(-p.drag * dt); p.vx *= k; p.vy *= k; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
      parts[live++] = p;
    }
    parts.length = live;
    for (let i = texts.length - 1; i >= 0; i--) { const t = texts[i]; t.life -= dt; t.y -= 30 * dt; if (t.life <= 0) texts.splice(i, 1); }
    const springs = (h) => {
      const v = h.vis; if (!v) return;
      if (v.flash > 0) v.flash = Math.max(0, v.flash - dt * 2.2);
      if (v.heat > 0) v.heat = Math.max(0, v.heat - dt * 2.4);
      if (v.pop > 0) v.pop = v.pop < 0.004 ? 0 : v.pop * Math.exp(-dt * 6.5);
      if (v.wob > 0) { v.wt += dt; v.wob = v.wob < 0.01 ? 0 : v.wob * Math.exp(-dt * 4.2); }
    };
    if (view.st) view.st.hoops.forEach(springs);
    const lp = run.lastPing;
    if (lp && phase === 'play' && view.wr != null && view.offset + lp.x < view.wr - 30) {
      run.lastPing = null; hoopVis(lp).flash = 1; Sound.lastRing();
      // every ring of the level so far a swish: the green one decides the perfect level, so say so as it comes in
      // (casual players get here on about 1 level in 60, good ones on 1 in 7; about half make it). Display only.
      const onLine = (run.mode === 'run' || practicing()) && run.st && run.st.hoops.length === NH && run.lvlSw === NH - 1;
      // the last ring of the last level finishes the whole run: said once as it comes in, with the perfect level
      // folded into it when that's on the line too
      if (run.mode === 'run' && run.level >= NL) callout('Final ring', onLine ? 'Perfect on the line too' : 'Get through to finish all ' + NL + ' levels', 'gold');
      // said in full once a run; after that only when it would make perfect levels in a row (the ping still plays),
      // so a good player isn't told the same thing every level
      else if (onLine && !run.lineSaid) { run.lineSaid = true; callout('Perfect on the line', 'Swish the green ring for +' + PERFECT_BONUS, 'gold'); }
      else if (onLine && run.perfRow >= 1) callout((run.perfRow + 1) + ' perfect in a row on the line', 'Swish the green ring for +' + PERFECT_BONUS, 'gold');
    }
    view.prevHoops.forEach((p) => springs(p.h));
    view.shake *= Math.exp(-dt * 9);
    view.pulse *= Math.exp(-dt * 3.5);
    crowdTick(dt);
    view.flash *= Math.exp(-dt * 6);
    // zoom: in the lobby the live arena shows through the page's rounded window, so the view zooms to fit
    // a span of the world into it: on Play the demo ball's flight and the floor line (world y 130 to 676), in
    // the Locker the flight alone (130 to 560) so the ball you're dressing shows bigger, except for courts.
    // In a run it pulls back a little on faster levels, whose rings are spaced farther apart (levelZoom).
    let zoomT = 1, centreY = null, centreW = 0;
    const lk = nav.tab === 'locker', sheet = lk ? vL : ui.lobby;
    if (phase === 'lobby' && !sheet.classList.contains('hide')) {
      if (sheetTopC < 0) measureHero(); // normally done at the frame's start (readLayout), unless the page changed since
      const near = lk, top = 130, bot = near ? 560 : 676;
      zoomT = clamp((heroB - heroT - 8) / ((bot - top) * scale), 0.45, 1);
      centreY = (heroT + heroB) / 2; centreW = (top + bot) / 2;
    } else if (phase !== 'lobby' && run.st) {
      zoomT = levelZoom(run.level);
      centreY = stT + stH / 2; centreW = (VIEW_TOP + VIEW_BOT) / 2; // the stage's middle (the screen's, or the Play tab's window's)
    }
    view.zoom = lerp(view.zoom, zoomT, 1 - Math.exp(-dt * 4));
    const S = scale * view.zoom;
    // camera: follows the drawn ball with velocity feed-forward, so the ball holds the same
    // spot on screen at every speed, and bounces still read as motion. In a run the ball keeps its
    // level-1 spot on screen whatever the zoom, so all of the extra view lies ahead of it, on every
    // screen size alike (wide screens fade their sides to the same window).
    const ballSX = runBX, ox0 = (vw - VIEW_W * S) / 2;
    // between runs on a desktop the window sits beside the controls: the demo ball flies 30% into it
    const deskLobby = desk && phase === 'lobby' && centreY != null;
    view.bgX = lerp(view.bgX || 0, deskLobby || inWin ? (heroL + heroR - vw) / 2 : 0, 1 - Math.exp(-dt * 7)); // the spotlight stands over the window
    const target = deskLobby ? dxw - (heroL + (heroR - heroL) * 0.3 - ox0) / S : phase === 'lobby' ? dxw - BALL_SX / view.zoom : dxw - (ballSX - ox0) / S;
    if (view.camT != null && dt > 0 && Math.abs(target - view.camT) < 60) {
      view.camV = lerp(view.camV, (target - view.camT) / dt, 1 - Math.exp(-dt * 4));
    } else if (view.camT == null) view.camX = target;
    view.camT = target;
    view.camX += view.camV * dt;
    view.camX = lerp(view.camX, target, 1 - Math.exp(-dt * (phase === 'play' ? 8 : 5)));
    const oy = (vh - VIEW_H * S) / 2 - VIEW_TOP * S;
    const camYT = centreY == null ? 0 : centreW - (centreY - oy) / S; // the middle of the framed span at the window's middle
    view.camY = lerp(view.camY, camYT, 1 - Math.exp(-dt * 4));
  }

  // the gradients at the play column's sides on a wide screen: made when the window changes, not every frame
  const SIDE_G = { key: '' }, SIDE_DIM = 0.42, SIDE_RAMP = 220;
  function sideGrads(c, L, r0) {
    const key = L + '|' + r0 + '|' + vw;
    if (SIDE_G.key === key) return SIDE_G;
    const R = r0 + 40, lin = (x0, x1, stops) => { const g = c.createLinearGradient(x0, 0, x1, 0); stops.forEach(([t, a]) => g.addColorStop(t, 'rgba(6,4,11,' + a + ')')); return g; };
    SIDE_G.key = key;
    SIDE_G.l = lin(L, L + 46, [[0, 1], [1, 0]]); SIDE_G.r = lin(r0 - 6, R, [[0, 0], [1, 1]]);
    const ramp = [[0, 1], [0.12, 0.8], [0.4, 0.6], [1, SIDE_DIM]]; // dark right beside the column, then the hall comes up
    SIDE_G.dl = lin(L, L - SIDE_RAMP, ramp); SIDE_G.dr = lin(R, R + SIDE_RAMP, ramp);
    return SIDE_G;
  }

  // how far the view pulls back on a level: rings spread out 4% a level, the view widens 2.5% (the owner asked for less
  // pull-back than 3.5%, so the ball doesn't look as small deep in a run): at level 8 the view is 85% of level 1's
  // (it was 80%), and the next ring comes fully into view a little later: 1.15 s before the ball gets there on Hard
  // level 8, against 1.19 s on level 1 (1.30 against 1.35 on Easy; it was 1.23 and 1.39). Specials, duels, pots and
  // the Daily Dunk fly at level 1's view.
  const levelZoom = (L) => 1 / (1 + 0.025 * (L - 1));

  // Dust in the spotlight: a few faint motes drifting down through the beam, slower and dimmer the further away,
  // and sliding a little as the court scrolls, so the empty hall above the rings has air in it. Screen space,
  // about thirty tiny squares a frame. Reduced motion holds them still.
  const MOTES = [];
  function drawMotes(c, bgX) {
    if (!MOTES.length) { const r = E.makeRng('motes'); for (let i = 0; i < 34; i++) MOTES.push({ x: r(), y: r(), z: 0.35 + r() * 0.65, ph: r() * 6.28, a: 0.16 + r() * 0.2 }); }
    const W = Math.min(vw, VIEW_W * scale) * 0.7, H = vh * 0.82, x0 = vw / 2 + bgX - W / 2, t = REDUCED ? 0 : view.time;
    const pan = REDUCED ? 0 : view.camX * scale * 0.06;
    c.fillStyle = '#d9c8ff';
    for (const m of MOTES) {
      const px = (((m.x * W - pan * m.z + Math.sin(t * 0.21 + m.ph) * 9 * m.z) % W) + W) % W, py = (m.y * H + t * 7 * m.z) % H;
      const edge = 1 - Math.abs(px / W * 2 - 1), a = m.a * m.z * edge * edge * (0.55 + 0.45 * Math.sin(t * 0.9 + m.ph)) * (1 - 0.4 * py / H);
      if (a < 0.008) continue;
      const sz = 0.7 + 1.1 * m.z;
      c.globalAlpha = a; c.fillRect(x0 + px - sz / 2, py - sz / 2, sz, sz);
    }
    c.globalAlpha = 1;
  }
  // ---------------------------------------------------------------- rendering
  function render(alpha, bx, by, dt) {
    const c = cx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.globalCompositeOperation = 'source-over';
    // backdrop (cached): the night arena, the same on every level
    const bgX = Math.abs(view.bgX || 0) < 0.5 ? 0 : view.bgX;
    if (bgX) { c.fillStyle = EDGE; c.fillRect(0, 0, vw, vh); }
    c.drawImage(backdrop(), bgX, 0, vw, vh);
    drawMotes(c, bgX);

    // the score, huge and quiet, behind everything (Flappy Dunk style); the pot sits in the HUD
    const bannerOn = performance.now() < bannerUntil;
    view.scoreA = lerp(view.scoreA == null ? 1 : view.scoreA, bannerOn ? 0 : CALL.busy ? 0.2 : 1, 1 - Math.exp(-dt * (bannerOn ? 21 : 7.7)));
    if (phase !== 'lobby' && run.st && run.score > 0 && run.mode !== 'pot') {
      const p = view.pulse, best = profile.best[run.di], cy = offY + 205 * scale, cxm = (runL + runR) / 2, fa = view.scoreA;
      const col = run.newBest ? '20,241,149' : run.streak >= 5 ? heatText(1) : run.streak >= 3 ? heatText(0) : run.streak === 2 ? '226,212,255' : '255,255,255'; // a new best in Solana green (it was an off-palette gold), a 2-swish streak pale violet like the meter
      // a new score rolls in from below as the last one rolls up and out, like a scoreboard's digits (a fifth of a
      // second; held still with reduced motion). The last number's stamp is copied aside before the new one is
      // stamped over it, so nothing new is drawn with a font mid-frame. Drawn only.
      const HS = view.hs || (view.hs = { s: 0, old: null, t: 1 });
      if (HS.s !== run.score) {
        HS.old = null;
        if (HS.s > 0 && !REDUCED && mult.el && mult.key.startsWith(HS.s + '|')) {
          const oc = HS.oc || (HS.oc = document.createElement('canvas'));
          oc.width = mult.el.width; oc.height = mult.el.height; oc.getContext('2d').drawImage(mult.el, 0, 0);
          HS.old = { el: oc, w: mult.w, h: mult.h };
        }
        HS.s = run.score; HS.t = 0;
      }
      HS.t += dt;
      const m = multSprite(String(run.score), col), k = (84 + p * 9) / 91;
      const ru = HS.old ? Math.min(1, HS.t / 0.2) : 1, re = 1 - Math.pow(1 - ru, 3), rh = m.h * k * 0.32;
      if (ru >= 1) HS.old = null;
      // on a streak or a new best the number gives off a little of its light as it pulses, faint and gone in a moment
      if (col !== '255,255,255' && p > 0.02) { c.globalCompositeOperation = 'lighter'; softGlow(c, cxm, cy, m.w * k * 0.62, m.h * k * 0.6, col, 0.07 * p * fa, 0.1); c.globalCompositeOperation = 'source-over'; }
      const sa = Math.min(1, 0.09 + p * 0.26) * fa;
      if (HS.old) { const o = HS.old; c.globalAlpha = sa * (1 - re); c.drawImage(o.el, cxm - o.w * k / 2, cy - o.h * k / 2 - rh * re, o.w * k, o.h * k); }
      c.globalAlpha = sa * re;
      c.drawImage(m.el, cxm - m.w * k / 2, cy - m.h * k / 2 + rh * (1 - re), m.w * k, m.h * k);
      if (best > 0) {
        c.globalAlpha = (run.newBest ? 0.55 : 0.26) * fa;
        drawText(c, textSprite(run.newBest ? 'New best' : 'Best ' + best, 600, 15 * scale * dpr, FONT_DISPLAY, run.newBest ? '#14f195' : '#ffffff'), cxm, cy + 48 * scale, dpr);
      }
      c.globalAlpha = 1;
    } else if (view.hs) view.hs.s = 0; // a new run's first point comes in plain, not rolling over the last run's score

    // shake: smooth, decaying wobble rather than per-frame noise
    const sh = REDUCED ? 0 : view.shake, tt = view.time;
    const sx = sh > 0.05 ? sh * (Math.sin(tt * 61) * 0.6 + Math.sin(tt * 97 + 1.7) * 0.4) : 0;
    const sy = sh > 0.05 ? sh * (Math.sin(tt * 73 + 0.6) * 0.6 + Math.sin(tt * 89 + 2.9) * 0.4) : 0;
    const S = scale * view.zoom, k = S * dpr;
    const ox = (vw - VIEW_W * S) / 2, oy = (vh - VIEW_H * S) / 2 - VIEW_TOP * S;
    c.setTransform(k, 0, 0, k, (ox + sx) * dpr - view.camX * k, (oy + sy) * dpr - view.camY * k);
    view.bsx = ox + sx + (bx - view.camX) * S; view.bsy = oy + sy + (by - view.camY) * S;
    view.bsr = P.R * S;
    const worldLeft = view.camX - ox / S, worldW = vw / S;
    view.wl = view.camX + (runL - ox) / S; view.wr = view.camX + (runR - ox) / S; // the window onto the court (as far ahead as everyone sees)
    if (desk && phase === 'lobby') { view.wl = view.camX + (heroL - ox) / S; view.wr = view.camX + (heroR - ox) / S; } // between runs, the page's window
    view.wt = view.hudBot ? view.camY + (view.hudBot - oy) / S : null;
    const st = view.st;
    const tNow = st ? (view.interp ? (st.tick - 1 + alpha) * DT : st.tick * DT) : 0; // moving rings, between ticks too
    const hoops = [];
    for (const p of view.prevHoops) hoops.push({ h: p.h, off: p.off, t: p.t });
    if (st) for (const h of st.hoops) hoops.push({ h, off: view.offset, t: Math.max(0, tNow) });
    const vis = hoops.filter((o) => { const x = o.off + o.h.x; return x > worldLeft - 80 && x < worldLeft + worldW + 80; });
    drawFar(c, worldLeft, worldW);
    drawCourt(c, worldLeft, worldW, S, bx, by, vis);
    if (st && st.walls && st.walls.length) drawWalls(c, st, worldLeft, worldW);
    if (ball.fire > 0.05 && !ball.hidden && !REDUCED) fireLight(c, bx, by);
    if (ball.fire > 0.25 && !REDUCED && phase !== 'lobby') drawStreaks(c, worldLeft, worldW);
    view.nextRing = st && phase !== 'over' && phase !== 'clearing' ? st.hoops[st.next] || null : null;
    view.ringStreak = phase === 'lobby' ? attract.streak : run.streak;

    // a moving ring's track: a faint dotted line in the hall's violet light (about as bright as the white one it
    // replaced, so the ring's travel is no easier or harder to read), which fades away once the ring is passed
    for (const o of vis) if (o.h.amp) {
      const v = hoopVis(o.h);
      v.trk = o.h.st === 0 ? 1 : (v.trk || 0) * Math.exp(-dt * 7);
      if (v.trk < 0.02) continue;
      const x = o.off + o.h.x;
      c.strokeStyle = 'rgba(185,140,255,' + (0.09 * v.trk).toFixed(3) + ')'; c.lineWidth = 1.5; c.setLineDash([1.5, 6]); c.lineCap = 'round';
      c.beginPath(); c.moveTo(x, o.h.y0 - o.h.amp); c.lineTo(x, o.h.y0 + o.h.amp); c.stroke(); c.setLineDash([]);
    }
    const tgt = st && !st.done ? st.hoops[st.next] : null;
    for (const o of vis) { const j = tgt && o.h !== tgt && o.h.st === 0 ? st.hoops.indexOf(o.h) - st.next : 0; o.later = j > 0 ? (j === 1 ? 0.66 : 0.46) : 0; }
    for (const o of vis) drawRing(c, o, true);
    drawGuide(c, bx, by);
    if (!ball.hidden) drawTrail(c);
    drawParts(c, true);
    view.drawX = bx; view.drawY = by;
    if (ghost && phase !== 'lobby') drawGhost(c, alpha, dt);
    if (!ball.hidden) { ballLight(vis, bx, by); drawBall(c, bx, by); }
    for (const o of vis) drawRing(c, o, false);
    drawParts(c, false);
    drawTexts(c, dt);
    // A miss: the lights go down around the ball while it carries on in slow motion, so the eye stays on what
    // happened and the moment lands (missLights). Nothing is in play by then.
    const lit = phase === 'over' && run.lost ? 1 : 0;
    view.miss = (view.miss || 0) + (lit - (view.miss || 0)) * (1 - Math.exp(-dt * (lit ? 2.6 : 9)));
    if (view.miss > 0.01 && !ball.hidden) missLights(c, view.miss);
    if (view.flash > 0.004) {
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      c.globalCompositeOperation = 'lighter';
      c.fillStyle = 'rgba(' + view.flashCol + ',' + view.flash.toFixed(3) + ')'; c.fillRect(0, 0, vw, vh);
      c.globalCompositeOperation = 'source-over';
    }

    // Wide screens: everyone sees the same distance ahead. Past the play column the course fades out; where there's
    // room, the hall itself (sky, crowd, board and floor, with no rings, walls or labels in it) carries on to the
    // stage's edges (the screen's, or the Play tab's window's), dim, so a run fills it without showing any more of
    // what's coming.
    const sa = stL, sb = stL + stW;
    if ((runL - sa > 2 || sb - runR > 2) && (phase !== 'lobby' || (view.zoom > 0.98 && !desk))) {
      // the edges sit on whole device pixels, and the fills overlap by one: two fills that only meet on a part-covered
      // pixel leave a bright hairline down the screen (they did, at both edges of the column)
      const L = Math.floor((runL - 40) * dpr) / dpr, r0 = Math.ceil(runR * dpr) / dpr, R = r0 + 40, G = sideGrads(c, L, r0), px = 1 / dpr;
      c.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (L - sa > 60) {
        c.save();
        c.beginPath(); c.rect(sa, 0, L - sa, vh); c.rect(R, 0, sb - R, vh); c.clip();
        c.fillStyle = EDGE; c.fillRect(0, 0, vw, vh);
        c.drawImage(backdrop(), bgX, 0, vw, vh);
        c.setTransform(k, 0, 0, k, (ox + sx) * dpr - view.camX * k, (oy + sy) * dpr - view.camY * k);
        drawFar(c, worldLeft, worldW);
        drawCourt(c, worldLeft, worldW, S, bx, by, null);
        c.setTransform(dpr, 0, 0, dpr, 0, 0);
        c.fillStyle = G.dl; c.fillRect(sa, 0, L - sa, vh); // darkest beside the play column, so the lit lane stands out
        c.fillStyle = G.dr; c.fillRect(R, 0, sb - R, vh);
        c.restore();
      } else {
        c.fillStyle = EDGE; c.fillRect(sa, 0, Math.max(0, L - sa), vh);
        c.fillRect(R, 0, Math.max(0, sb - R), vh);
      }
      c.fillStyle = G.l; c.fillRect(L - px, 0, 46 + px, vh);
      c.fillStyle = G.r; c.fillRect(r0 - 6, 0, 46 + px, vh);
    }
  }

  // ---------------------------------------------------------------- court
  // A polished floor that catches the level's light, boards receding toward you, the ball's shadow
  // and, when it burns, the glow of its flame on the boards.
  // On fire, the air streaks past: thin lines of the flame's light run back across the hall, more of them and
  // faster at full heat, so a streak feels fast without the ball going any faster.
  const STREAKS = Array.from({ length: 11 }, (_, i) => { const r = E.makeRng('streak' + i); return { y: 70 + r() * 520, len: 50 + r() * 90, sp: 0.75 + r() * 0.7, ph: r() }; });
  function drawStreaks(c, left, width) {
    const k = clamp((ball.fire - 0.25) / 0.6, 0, 1), col = flamePal(ball.nova).mid, n = ball.nova > 0.5 ? STREAKS.length : 7;
    c.globalCompositeOperation = 'lighter';
    for (let i = 0; i < n; i++) {
      const s = STREAKS[i], span = width + s.len * 2;
      const u = ((s.ph * span - view.time * 520 * s.sp - view.camX * 0.5) % span + span) % span;
      softGlow(c, left - s.len + u, s.y, s.len * 0.42, 0.9, col, (0.12 + 0.07 * (i % 3)) * k, 0);
    }
    c.globalCompositeOperation = 'source-over';
  }
  function fireLight(c, x, y) {
    const R = RV * (6 + 3 * ball.fire);
    c.globalCompositeOperation = 'lighter';
    softGlow(c, x, y, R, R, flamePal(ball.nova).mid, 0.12 * ball.fire * ball.flick, 0.13);
    c.globalCompositeOperation = 'source-over';
  }
  // The far side of the arena, behind the court: the courtside crowd in silhouette against the haze, and an
  // LED board along the baseline. The crowd is further away, so it drifts slower than the court; the board
  // moves with it. The crowd is painted once into a tile that repeats.
  const STANDS_W = 420, STANDS_H = 40, BOARD_H = 12, HAZE_H = 150;
  let standsEl = null, standsK = 0;
  function standsTile() {
    const k = Math.max(1, Math.round(scale * dpr * 2) / 2);
    if (standsEl && standsK === k) return standsEl;
    const el = standsEl || document.createElement('canvas');
    el.width = Math.ceil(STANDS_W * k); el.height = Math.ceil(STANDS_H * k);
    const g = el.getContext('2d');
    g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, STANDS_W, STANDS_H);
    const rnd = E.makeRng('crowd');
    // two rows of heads and shoulders: the back row smaller and fainter
    const row = (base, rMin, rMax, gap, alpha) => {
      g.fillStyle = 'rgba(8,5,18,' + alpha + ')';
      g.beginPath();
      for (let x = rnd() * gap; x < STANDS_W + gap; x += gap * (0.8 + rnd() * 0.45)) {
        const r = rMin + rnd() * (rMax - rMin), y = base - r * (1.5 + rnd() * 0.5);
        for (const dx of [0, -STANDS_W]) { // wrap around the tile's edge so it repeats seamlessly
          g.moveTo(x + dx + r, y); g.arc(x + dx, y, r, 0, Math.PI * 2);
          g.moveTo(x + dx + r * 1.7, base); g.ellipse(x + dx, base, r * 1.7, r * 1.25, 0, 0, Math.PI * 2);
        }
      }
      g.rect(0, base, STANDS_W, STANDS_H - base);
      g.fill();
    };
    row(STANDS_H - 14, 2.6, 3.4, 8, 0.5);
    row(STANDS_H - 2, 3.4, 4.4, 11, 0.94);
    standsK = k;
    return (standsEl = el);
  }
  // High in the hall, far behind the crowd: soft shafts of light falling from the rig above the screen, and the
  // upper deck far off in the haze, a few lights among its seats. It is further
  // away than the crowd, so it drifts slowest of all (18% of the court's speed), which gives the dark upper half of
  // the screen depth and a sense of speed. All of it sits behind the rings and stays faint, and ends above the
  // ring band (ring centres never rise above y 220, so no rim rises above about y 165): no ring is harder or easier
  // to see. Painted once into a tile.
  const RAFT_W = 480, RAFT_Y0 = -40, RAFT_H = 200, DECK_Y = 120; // the tile spans world y -40 to 160
  let raftEl = null, raftK = 0;
  function raftersTile() {
    const k = Math.max(1, Math.round(scale * dpr) / 2); // soft light and specks only: half the screen's resolution is enough
    if (raftEl && raftK === k) return raftEl;
    const el = raftEl || document.createElement('canvas');
    el.width = Math.ceil(RAFT_W * k); el.height = Math.ceil(RAFT_H * k);
    const g = el.getContext('2d');
    g.setTransform(k, 0, 0, k, 0, -RAFT_Y0 * k); g.clearRect(0, RAFT_Y0, RAFT_W, RAFT_H);
    const rnd = E.makeRng('rafters');
    // shafts of light from lamps above the top of the screen, each leaning a little, gone by the ring band
    const shaft = g.createLinearGradient(0, RAFT_Y0, 0, 150);
    shaft.addColorStop(0, 'rgba(196,170,255,0.085)'); shaft.addColorStop(0.45, 'rgba(176,140,255,0.035)'); shaft.addColorStop(1, 'rgba(170,130,255,0)');
    g.fillStyle = shaft;
    for (const x of [40, 158, 262, 384]) {
      const top = 3 + rnd() * 3, bot = 26 + rnd() * 16, lean = (rnd() - 0.5) * 70, x0 = x + rnd() * 20;
      for (const dx of [0, -RAFT_W, RAFT_W]) { // wrap around the tile's edge so it repeats seamlessly
        g.beginPath();
        g.moveTo(x0 + dx - top, RAFT_Y0); g.lineTo(x0 + dx + top, RAFT_Y0);
        g.lineTo(x0 + dx + lean + bot, 150); g.lineTo(x0 + dx + lean - bot, 150);
        g.closePath(); g.fill();
      }
    }
    // the upper deck, far off in the haze: a soft band of light with a scatter of lights among its seats. No edge
    // or line: a crisp line across the screen would read as a ceiling the ball can't fly past
    const deck = g.createLinearGradient(0, DECK_Y - 34, 0, DECK_Y + 14);
    deck.addColorStop(0, 'rgba(153,69,255,0)'); deck.addColorStop(0.7, 'rgba(153,69,255,0.055)'); deck.addColorStop(1, 'rgba(153,69,255,0)');
    g.fillStyle = deck; g.fillRect(0, DECK_Y - 34, RAFT_W, 48);
    for (let i = 0; i < 34; i++) {
      const x = rnd() * RAFT_W, d = rnd(), y = DECK_Y - 30 + d * 36, s = 0.5 + rnd() * 0.6;
      g.fillStyle = 'rgba(222,208,255,' + ((0.06 + rnd() * 0.2) * (1 - 0.5 * Math.abs(d - 0.6))).toFixed(3) + ')';
      g.fillRect(x - s / 2, y - s / 2, s, s);
    }
    raftK = k;
    return (raftEl = el);
  }
  // Now and then a small blimp drifts through the top of the hall, far off in the haze among the banners: a dark
  // envelope lit along its top by the lamps, SOL DUNK down its side in the board's green, and a light at its tail
  // that blinks. It flies on slowly by itself as well as drifting with the hall, behind the banners, and ends above y 108, far above the
  // rings (no rim rises above about y 165). Drawn only; reduced motion holds it still and its light on.
  const BLIMP_SP = 1500, BLIMP_W = 78, BLIMP_H = 24, BLIMP_Y = 84, BLIMP_V = 9;
  let blimpEl = null, blimpK = 0;
  function blimpSprite() {
    const k = Math.max(1, Math.round(scale * dpr));
    if (blimpEl && blimpK === k) return blimpEl;
    const w = BLIMP_W, h = BLIMP_H, el = blimpEl || document.createElement('canvas');
    el.width = Math.ceil(w * k); el.height = Math.ceil(h * k);
    const g = el.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, w, h);
    const cx = w / 2 + 3, cy = 10, rx = w / 2 - 8, ry = 9;
    g.fillStyle = '#170d2e'; // the fins at its tail
    g.beginPath(); g.moveTo(12, cy - 2); g.lineTo(3, cy - 9); g.lineTo(8, cy - 9); g.lineTo(19, cy - 3.5); g.closePath(); g.fill();
    g.beginPath(); g.moveTo(12, cy + 2); g.lineTo(3, cy + 9); g.lineTo(8, cy + 9); g.lineTo(19, cy + 3.5); g.closePath(); g.fill();
    g.strokeStyle = 'rgba(153,69,255,0.4)'; g.lineWidth = 0.7; g.beginPath(); g.moveTo(3, cy - 9); g.lineTo(8, cy - 9); g.moveTo(3, cy + 9); g.lineTo(8, cy + 9); g.stroke();
    g.fillStyle = '#120a25'; g.beginPath(); g.moveTo(cx - 5, cy + ry - 1); g.lineTo(cx + 6, cy + ry - 1); g.lineTo(cx + 4.5, cy + ry + 3.2); g.lineTo(cx - 3.5, cy + ry + 3.2); g.closePath(); g.fill(); // the gondola
    const body = g.createLinearGradient(0, cy - ry, 0, cy + ry);
    body.addColorStop(0, '#34205a'); body.addColorStop(0.45, '#1e1239'); body.addColorStop(1, '#0d071b');
    g.beginPath(); g.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); g.fillStyle = body; g.fill();
    g.save(); g.beginPath(); g.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); g.clip();
    g.strokeStyle = 'rgba(206,184,255,0.5)'; g.lineWidth = 1.2; // the lamps catch its top
    g.beginPath(); g.ellipse(cx, cy + 0.9, rx - 0.6, ry, 0, Math.PI * 1.12, Math.PI * 1.88); g.stroke();
    g.fillStyle = 'rgba(153,69,255,0.12)'; g.fillRect(cx - rx, cy + ry - 2.5, rx * 2, 2.5); // the haze lights its underside
    g.restore();
    g.strokeStyle = 'rgba(153,69,255,0.5)'; g.lineWidth = 0.8;
    g.beginPath(); g.ellipse(cx, cy, rx - 0.35, ry - 0.35, 0, 0, Math.PI * 2); g.stroke();
    blimpK = k;
    return (blimpEl = el);
  }
  function drawBlimps(c, left, width) {
    const t = REDUCED ? 0 : view.time, shift = view.camX * 0.78 + t * BLIMP_V, K = scale * dpr;
    for (let u = Math.floor((left - shift - BLIMP_W) / BLIMP_SP) * BLIMP_SP; u < left - shift + width + BLIMP_W; u += BLIMP_SP) {
      const j = Math.round(u / BLIMP_SP), h = mixHash(j * 13 + 5);
      const x = u + shift + 200 + h * 900, y = BLIMP_Y + (h * 7 % 1) * 8 + (REDUCED ? 0 : Math.sin(t * 0.5 + h * 20) * 1.2);
      if (x < left - BLIMP_W || x > left + width + BLIMP_W) continue;
      c.globalAlpha = 0.8;
      c.drawImage(blimpSprite(), x - BLIMP_W / 2, y - 10, BLIMP_W, BLIMP_H);
      const e = CROWD.e; // a cheer lights its belly green from the crowd below, and its letters with it
      if (e > 0.01) { c.globalAlpha = 1; c.globalCompositeOperation = 'lighter'; softGlow(c, x + 3, y + 3, BLIMP_W * 0.36, 6, '20,241,149', 0.2 * e, 0); c.globalCompositeOperation = 'source-over'; }
      c.globalAlpha = 0.7 + 0.3 * Math.min(1, e);
      drawText(c, textSprite('SOL DUNK', 700, 7 * K, FONT_DISPLAY, 'rgba(20,241,149,0.6)'), x + 3, y, K);
      const on = REDUCED || (t + h * 3) % 1.6 < 0.18;
      c.globalAlpha = 1;
      if (on) { c.globalCompositeOperation = 'lighter'; softGlow(c, x - BLIMP_W / 2 + 6, y - 9, 2.4, 2.4, '20,241,149', 0.5, 0.4); c.globalCompositeOperation = 'source-over'; }
    }
    c.globalAlpha = 1;
  }
  // Banners hang from the roof, far off in the haze: tall dark pennants with a green band and a star, here and there
  // along the hall, swaying a little, with the lamps' shafts falling over them. They end above y 120, far above the
  // rings (no rim rises above about y 165). Drawn only; reduced motion holds them still.
  const BANNER_SP = 170, BANNER_W = 20, BANNER_H = 54, BANNER_Y = 66;
  let bannerEl = null, bannerK = 0;
  function bannerSprite() {
    const k = Math.max(1, Math.round(scale * dpr));
    if (bannerEl && bannerK === k) return bannerEl;
    const w = BANNER_W, h = BANNER_H, el = bannerEl || document.createElement('canvas');
    el.width = Math.ceil(w * k); el.height = Math.ceil(h * k);
    const g = el.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0); g.clearRect(0, 0, w, h);
    const shape = () => { g.beginPath(); g.moveTo(0.5, 0); g.lineTo(w - 0.5, 0); g.lineTo(w - 0.5, h - 9); g.lineTo(w / 2, h - 0.5); g.lineTo(0.5, h - 9); g.closePath(); };
    const body = g.createLinearGradient(0, 0, 0, h);
    body.addColorStop(0, '#22133f'); body.addColorStop(1, '#120a25');
    shape(); g.fillStyle = body; g.fill();
    g.save(); shape(); g.clip();
    g.fillStyle = 'rgba(20,241,149,0.55)'; g.fillRect(0, 5, w, 2.2);
    g.fillStyle = 'rgba(153,69,255,0.5)'; g.fillRect(0, h - 17, w, 1.2);
    const lit = g.createLinearGradient(0, 0, w, 0); // the lamps light the near edge
    lit.addColorStop(0, 'rgba(196,170,255,0.18)'); lit.addColorStop(0.35, 'rgba(196,170,255,0)');
    g.fillStyle = lit; g.fillRect(0, 0, w, h);
    g.restore();
    g.beginPath(); // a five-pointed star
    for (let i = 0; i < 10; i++) { const r = i & 1 ? 1.9 : 4.4, a = -Math.PI / 2 + i * Math.PI / 5; g.lineTo(w / 2 + Math.cos(a) * r, 19 + Math.sin(a) * r); }
    g.closePath(); g.fillStyle = 'rgba(214,196,255,0.55)'; g.fill();
    shape(); g.strokeStyle = 'rgba(153,69,255,0.4)'; g.lineWidth = 0.8; g.stroke();
    bannerK = k;
    return (bannerEl = el);
  }
  function drawBanners(c, left, width) {
    const spr = bannerSprite(), shift = view.camX * 0.8, t = REDUCED ? 0 : view.time, jumbos = JUMBO_AT;
    const stir = REDUCED ? 0 : CROWD.sg; // the noise of a cheer stirs them: a quicker sway that settles as the crowd does
    const burn = ball.hidden ? 0 : ball.fire, nv = ball.nova; // while the ball burns their stars catch the flame's light
    const kick = 1 + 0.9 * BEAT.v; // and flare on each kick of the streak groove as it's heard
    jumbos.length = 0;
    c.globalAlpha = 0.6; c.strokeStyle = 'rgba(120,96,170,0.25)'; c.lineWidth = 0.6;
    for (let u = Math.floor((left - shift - BANNER_W) / BANNER_SP) * BANNER_SP; u < left - shift + width + BANNER_W; u += BANNER_SP) {
      const j = Math.round(u / BANNER_SP), h = mixHash(j * 7 + 3);
      if (((j % JUMBO_EVERY) + JUMBO_EVERY) % JUMBO_EVERY === 3) { jumbos.push(u + shift + BANNER_SP / 2); continue; } // the scoreboard hangs here
      if (h < 0.35) continue; // a gap here and there
      const x = u + shift + 30 + h * 60, top = BANNER_Y - 6 - (h * 10 % 1) * 14, sw = Math.sin(t * (0.45 + h * 0.2) + h * 9) * 0.018 + stir * Math.sin(t * (2.4 + h * 1.3) + h * 17) * 0.034;
      c.save(); c.translate(x, -260); c.rotate(sw); c.translate(0, top + 260);
      c.beginPath(); c.moveTo(-BANNER_W / 2 + 2, 0); c.lineTo(-BANNER_W / 2 + 2, -230); c.moveTo(BANNER_W / 2 - 2, 0); c.lineTo(BANNER_W / 2 - 2, -230); c.stroke();
      c.drawImage(spr, -BANNER_W / 2, 0, BANNER_W, BANNER_H);
      if (burn > 0.02) {
        c.globalCompositeOperation = 'lighter';
        if (nv < 0.99) softGlow(c, 0, 19, 7, 7, '153,69,255', Math.min(1, 0.5 * burn * kick) * (1 - nv), 0.3);
        if (nv > 0.01) softGlow(c, 0, 19, 7, 7, '20,241,149', Math.min(1, 0.5 * burn * kick) * nv, 0.3);
        c.globalCompositeOperation = 'source-over';
      }
      c.restore();
    }
    c.globalAlpha = 1;
    for (const x of jumbos) drawJumbo(c, x);
  }
  // A scoreboard hangs from the roof now and then among the banners, far off in the haze: a dark box seen a little
  // from the side, its screen saying what the LED board says, in its green, and a lit strip round its foot. It drifts
  // with the banners and lifts in green with a cheer. It ends at y 104, above the banners' lowest point and far
  // above the ring band (no rim rises above about y 165). Drawn only.
  const JUMBO_EVERY = 7, JUMBO_W = 52, JUMBO_SIDE = 11, JUMBO_TOP = 58, JUMBO_H = 46, JUMBO_AT = [];
  let jumboEl = null, jumboK = 0;
  function jumboSprite() {
    const k = Math.max(1, Math.round(scale * dpr));
    if (jumboEl && jumboK === k) return jumboEl;
    const w = JUMBO_W + JUMBO_SIDE, h = JUMBO_H, el = document.createElement('canvas');
    el.width = Math.ceil(w * k); el.height = Math.ceil(h * k);
    const g = el.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0);
    const F = JUMBO_W, S = JUMBO_SIDE;
    // the side face, turned away and darker (the far end leans in a little)
    g.beginPath(); g.moveTo(F, 0); g.lineTo(F + S, 3); g.lineTo(F + S, h - 3); g.lineTo(F, h); g.closePath();
    g.fillStyle = '#0d0719'; g.fill();
    g.beginPath(); g.moveTo(F + 1.5, 9); g.lineTo(F + S - 1.5, 10.5); g.lineTo(F + S - 1.5, h - 12.5); g.lineTo(F + 1.5, h - 13); g.closePath();
    g.fillStyle = 'rgba(20,241,149,0.07)'; g.fill();
    // the front face
    const body = g.createLinearGradient(0, 0, 0, h);
    body.addColorStop(0, '#1d1135'); body.addColorStop(1, '#110a22');
    g.fillStyle = body; g.fillRect(0, 0, F, h);
    g.fillStyle = 'rgba(196,170,255,0.16)'; g.fillRect(0, 0, F, 1); // the lamps catch its top edge
    g.fillStyle = '#07040e'; g.fillRect(3, 7, F - 6, h - 19); // the screen
    g.fillStyle = 'rgba(153,69,255,0.07)'; g.fillRect(3, 7, F - 6, h - 19);
    g.fillStyle = 'rgba(0,0,0,0.35)'; for (let y = 8; y < h - 12; y += 2) g.fillRect(3, y, F - 6, 0.6); // scan lines
    g.fillStyle = 'rgba(153,69,255,0.55)'; g.fillRect(0, h - 8, F, 2.2); // the lit strip round its foot
    g.fillStyle = 'rgba(153,69,255,0.3)'; g.fillRect(F, h - 8, S, 1.8);
    g.strokeStyle = 'rgba(153,69,255,0.35)'; g.lineWidth = 0.7; g.strokeRect(0.35, 0.35, F - 0.7, h - 0.7);
    jumboK = k;
    return (jumboEl = el);
  }
  function drawJumbo(c, x) {
    const spr = jumboSprite(), w = JUMBO_W + JUMBO_SIDE, x0 = x - w / 2, y0 = JUMBO_TOP;
    c.globalAlpha = 0.62;
    c.strokeStyle = 'rgba(120,96,170,0.25)'; c.lineWidth = 0.6;
    c.beginPath(); c.moveTo(x0 + 6, y0); c.lineTo(x0 + 6, -230); c.moveTo(x0 + JUMBO_W - 6, y0); c.lineTo(x0 + JUMBO_W - 6, -230); c.stroke();
    c.drawImage(spr, x0, y0, w, JUMBO_H);
    // the screen says what the LED board says (the board's own sprites, shrunk to fit), pulsing with its beat
    const K = scale * dpr, m = boardMix(), cy = y0 + 7 + (JUMBO_H - 19) / 2, e0 = boardE(0);
    for (const [t, k] of [[textSprite('SOL DUNK', 700, 7 * K, FONT_DISPLAY, 'rgba(20,241,149,0.6)'), 1 - m], [m > 0 ? boardSp() : null, m]]) {
      if (!t || k <= 0.003) continue;
      c.globalAlpha = Math.min(1, 0.85 + 0.3 * e0) * k;
      drawText(c, t, x0 + JUMBO_W / 2, cy, K, Math.min(6 / 7, (JUMBO_W - 10) * K / t.tw));
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'lighter';
    softGlow(c, x0 + JUMBO_W / 2, y0 + JUMBO_H - 7, JUMBO_W * 0.6, 5, '153,69,255', 0.12, 0); // its strip lights the haze under it
    const e = CROWD.e;
    if (e > 0.01) softGlow(c, x0 + JUMBO_W / 2, y0 + 20, JUMBO_W * 0.45, 12, '20,241,149', 0.16 * e, 0); // lifts with a cheer
    c.globalCompositeOperation = 'source-over';
  }
  function drawRafters(c, left, width) {
    drawBlimps(c, left, width);
    drawBanners(c, left, width);
    const tile = raftersTile(), shift = view.camX * 0.82;
    for (let u = Math.floor((left - shift) / RAFT_W) * RAFT_W; u < left - shift + width; u += RAFT_W) {
      c.drawImage(tile, u + shift, RAFT_Y0, RAFT_W + 0.05, RAFT_H);
    }
    if (LASER.a > 0.01) drawLasers(c, left, width, shift);
    const e = CROWD.e;
    if (e > 0.01) softBand(c, left - 20, width + 40, DECK_Y - 8, 26, '20,241,149', 0.09 * e); // the upper deck lifts with the crowd, in green
    if (CROWD.up.length) { // phone cameras going off up there too
      c.globalCompositeOperation = 'lighter';
      for (const f of CROWD.up) {
        if (f.d > 0) continue;
        const x = f.u + shift, a = Math.min(1, f.life * 6);
        if (x < left - 10 || x > left + width + 10) continue;
        softGlow(c, x, f.y, 5, 5, '214,196,255', 0.22 * a, 0);
        softGlow(c, x, f.y, 1, 1, '255,255,255', 0.75 * a, 0.4);
      }
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    }
  }
  // A light show for a long streak: from ten swishes in a row, thin beams of light rise from the upper deck and sweep
  // slowly to and fro, purple and green by turns, and they fade out when the streak ends. They start on the deck
  // (y 116) and only go up from there, so they never reach the rings (no rim rises above about y 165). Drawn only.
  // Reduced motion holds them still.
  const LASER = { a: 0, t: 0 }, LASER_SP = 150, LASER_L = 150, LASER_FROM = 10, LASER_SPR = {};
  function laserSprite(rgb) {
    let el = LASER_SPR[rgb];
    if (el) return el;
    const k = 2, w = 10, h = LASER_L;
    el = LASER_SPR[rgb] = document.createElement('canvas'); el.width = w * k; el.height = h * k;
    const g = el.getContext('2d'); g.setTransform(k, 0, 0, k, 0, 0);
    const hz = g.createLinearGradient(0, 0, w, 0);
    hz.addColorStop(0, 'rgba(' + rgb + ',0)'); hz.addColorStop(0.5, 'rgba(' + rgb + ',0.3)'); hz.addColorStop(1, 'rgba(' + rgb + ',0)');
    g.fillStyle = hz; g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgba(' + rgb + ',0.9)'; g.fillRect(w / 2 - 0.6, 0, 1.2, h);
    g.globalCompositeOperation = 'destination-in';
    const vt = g.createLinearGradient(0, 0, 0, h);
    vt.addColorStop(0, 'rgba(0,0,0,0)'); vt.addColorStop(0.7, 'rgba(0,0,0,0.6)'); vt.addColorStop(1, 'rgba(0,0,0,1)');
    g.fillStyle = vt; g.fillRect(0, 0, w, h);
    return el;
  }
  function drawLasers(c, left, width, shift) {
    const a = LASER.a, y = DECK_Y - 4;
    c.globalCompositeOperation = 'lighter';
    for (let u = Math.floor((left - shift - 80) / LASER_SP) * LASER_SP; u < left - shift + width + 80; u += LASER_SP) {
      const j = Math.round(u / LASER_SP), x = u + shift + 40, rgb = j & 1 ? '20,241,149' : '153,69,255', spr = laserSprite(rgb);
      for (let f = -1; f <= 1; f += 2) {
        const th = f * (0.22 + 0.45 * (0.5 + 0.5 * Math.sin(LASER.t * (0.7 + (j & 3) * 0.08) + j * 1.7 + (f > 0 ? 0 : 2.1))));
        c.save(); c.translate(x, y); c.rotate(th); c.globalAlpha = 0.5 * a;
        c.drawImage(spr, -5, -LASER_L, 10, LASER_L); c.restore();
      }
      softGlow(c, x, y, 5, 3, rgb, 0.35 * a, 0);
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  // a soft horizontal band of light (no edge), centred on y, in world space
  const BANDS = new Map();
  function softBand(c, x, w, y, h, rgb, a) {
    let g = BANDS.get(rgb);
    if (!g) {
      g = c.createLinearGradient(0, -1, 0, 1);
      g.addColorStop(0, 'rgba(' + rgb + ',0)'); g.addColorStop(0.5, 'rgba(' + rgb + ',1)'); g.addColorStop(1, 'rgba(' + rgb + ',0)');
      BANDS.set(rgb, g);
    }
    c.save(); c.translate(0, y); c.scale(1, h / 2);
    c.globalCompositeOperation = 'lighter'; c.globalAlpha = Math.min(1, a); c.fillStyle = g; c.fillRect(x, -1, w, 2);
    c.restore();
  }
  const ARENA_G = { glow: null, bd: null };
  // The crowd cheers: on a swish streak, a checkpoint or a perfect level the stands bounce in short columns,
  // phone cameras flash among them, and the LED board and the haze behind them brighten, then all of it
  // settles. Purely for show: nothing here touches the run. Reduced motion keeps the crowd still.
  const CROWD_BOB = 2.6; // how far the stands bob on each kick of the streak groove, in world units
  const CROWD = { e: 0, t: 0, sg: 0, wv: -1, gr: -1, fl: [], up: [] }, CHEER_COL = 30, COL_SLICES = 5, WAVE_T = 2.4, GROAN_T = 1.6; // a column of the stands that jumps together, in world units
  // Between cheers a few phones glow in the stands: tiny screens held up at head height that come and go every few
  // seconds, in the stands' own coordinates so they drift with the crowd. They give way to the flashes while the
  // crowd cheers. Reduced motion keeps a few of them lit and still. The deeper a run goes, the more phones come out
  // to film it: 9 a stretch of the stands on level 1, up to 24 by level 8 (`screensLit()`; the first 9 are always the
  // same ones, so the lobby and level 1 look as they did).
  const SCREENS = (() => { const r = E.makeRng('screens'), out = []; for (let i = 0; i < 24; i++) out.push({ u: r() * STANDS_W, y: 7 + r() * 10, ph: r(), per: 6 + r() * 7 }); return out; })();
  function screensLit() {
    const inRun = phase === 'play' || phase === 'ready' || phase === 'clearing' || phase === 'checkpoint';
    return inRun && run && run.level > 1 ? Math.min(SCREENS.length, 9 + Math.round((run.level - 1) * 2.2)) : 9;
  }
  function drawScreens(c, left, width, top, shift, e) {
    const t = view.time, fade = 1 - Math.min(1, e * 1.6);
    if (fade <= 0) return;
    const lit = screensLit();
    c.globalCompositeOperation = 'lighter';
    for (let u0 = Math.floor((left - shift) / STANDS_W) * STANDS_W; u0 < left - shift + width; u0 += STANDS_W) {
      for (let i = 0; i < lit; i++) {
        const s = SCREENS[i];
        const q = REDUCED ? (s.ph < 0.35 ? 0.15 : 1) : (t / s.per + s.ph) % 1;
        if (q >= 0.3) continue; // lit for under a third of its time
        const a = Math.sin(Math.PI * q / 0.3) * fade, x = u0 + shift + s.u, y = top - s.y;
        if (a < 0.03 || x < left - 8 || x > left + width + 8) continue;
        softGlow(c, x, y, 6, 6, '214,196,255', 0.16 * a, 0);
        c.globalAlpha = 0.6 * a; c.fillStyle = '#e8e0ff'; c.fillRect(x - 0.7, y - 1, 1.4, 2);
      }
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  // the light show's crowd: from ten swishes in a row, fans hold their phones' lights up and sway them slowly, fading
  // in and out with the beams (drawn only, low in the stands; held still with reduced motion)
  function drawTorches(c, left, width, top, shift) {
    const a0 = LASER.a, t = view.time;
    c.globalCompositeOperation = 'lighter';
    for (let u0 = Math.floor((left - shift) / STANDS_W) * STANDS_W; u0 < left - shift + width; u0 += STANDS_W) {
      for (let i = 0; i < SCREENS.length; i += 2) {
        const s = SCREENS[i], sway = REDUCED ? 0 : 3.2 * Math.sin(t * 1.7 + s.ph * 2.2);
        const x = u0 + shift + s.u + sway, y = top - s.y - 3;
        if (x < left - 10 || x > left + width + 10) continue;
        softGlow(c, x, y, 8, 8, '232,224,255', 0.22 * a0, 0);
        c.globalAlpha = 0.75 * a0; c.fillStyle = '#f2edff'; c.fillRect(x - 0.9, y - 0.9, 1.8, 1.8);
      }
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  // a stadium wave across the stands for the big moments (the first supernova of a run, every fifth swish from ten in a
  // row, a perfect level): one at a time, and none with reduced motion
  function crowdWave() { if (!REDUCED && CROWD.wv < 0) CROWD.wv = 0; }
  // a groan: after a "So close" miss the stands half rise together, a column at a time, and sink back slowly, with no
  // flashes and no brighter hall (it isn't a cheer). None with reduced motion
  function crowdGroan() { if (!REDUCED) CROWD.gr = 0; }
  function groanLift(j) {
    const t = CROWD.gr - mixHash(j + 977) * 0.22; // each column a moment apart, so it ripples through the crowd
    if (t <= 0) return 0;
    return 5.5 * Math.min(1, t / 0.22) * (t < 0.5 ? 1 : Math.max(0, 1 - (t - 0.5) / (GROAN_T - 0.72)) ** 2);
  }
  function cheer(a, flashes) {
    if (REDUCED || !(a > 0)) return;
    CROWD.e = Math.min(1, Math.max(CROWD.e, a));
    const n = flashes != null ? flashes : Math.round(a * 7);
    const shift = view.camX * 0.65, span = VIEW_W * 1.6;
    for (let i = 0; i < n && CROWD.fl.length < 24; i++) {
      // in the stands' own coordinates, so a flash drifts with the crowd; some wait a moment, like a crowd does
      CROWD.fl.push({ u: view.camX - shift - 40 + Math.random() * span, y: -STANDS_H + 8 + Math.random() * (STANDS_H - 14), d: Math.random() * 0.7 * a, life: 0.16 + Math.random() * 0.14 });
    }
    // and a few far up in the upper deck, smaller, later and slower to fade
    const up = view.camX * 0.82;
    for (let i = 0; i < Math.round(n * 0.6) && CROWD.up.length < 14; i++) {
      CROWD.up.push({ u: view.camX - up - 40 + Math.random() * span, y: DECK_Y - 28 + Math.random() * 30, d: 0.1 + Math.random() * 0.9 * a, life: 0.2 + Math.random() * 0.2 });
    }
  }
  // Clearing a checkpoint lights the hall: two spotlights high at either side of the view swing in from wide and
  // meet on the ball, and the haze over the crowd turns green, then all of it fades as the card comes up. Play has
  // stopped by then (the ball floats up out of the level), so nothing here is on top of a ring in play.
  // Reduced motion keeps the beams still (they only fade in on the ball).
  // While the checkpoint card is up, the hall keeps a little of that green: the haze over the crowd holds a faint
  // green afterglow that breathes slowly (CPSHOW.h eases in behind the card and out as play goes on). It sits low
  // over the crowd, below every ring, under the card's dim. Reduced motion keeps it still.
  const CPSHOW = { t: -1, h: 0 }, CP_SHOW_T = 1.9;
  const beamEls = {};
  function beamSprite(violet) { // a long beam of light, narrow at the lamp and wide where it lands, with soft edges
    const key = violet ? 'v' : 'g';
    if (beamEls[key]) return beamEls[key];
    const w = 96, h = 512, el = newCanvas(w, h), g = el.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 0, h);
    if (violet) { gr.addColorStop(0, 'rgba(240,232,255,1)'); gr.addColorStop(0.12, 'rgba(196,166,255,0.7)'); gr.addColorStop(1, 'rgba(153,69,255,0.08)'); } // pale at the lamp, the rings' violet where it lands
    else { gr.addColorStop(0, 'rgba(236,255,246,1)'); gr.addColorStop(0.12, 'rgba(178,255,222,0.7)'); gr.addColorStop(1, 'rgba(20,241,149,0.08)'); } // white at the lamp, green where it lands
    g.fillStyle = gr;
    for (let i = 0; i < 6; i++) { // nested, each wider and fainter: an edge that fades out instead of a hard line
      const k = 0.35 + i * 0.13, top = 1.5 + i * 0.8, bot = (w / 2) * k;
      g.globalAlpha = 0.17;
      g.beginPath(); g.moveTo(w / 2 - top, 0); g.lineTo(w / 2 + top, 0); g.lineTo(w / 2 + bot, h); g.lineTo(w / 2 - bot, h); g.closePath(); g.fill();
    }
    return (beamEls[key] = el);
  }
  // the green ring is through: it blooms green and the hall lights up (drawCpShow). A checkpoint, and the finish of a
  // special, a duel, the pot's course or the Daily Dunk, flown all the way, all get it. Display only.
  function greenLight() {
    if (!REDUCED) {
      spawn({ x: ball.x, y: ball.y - 10, kind: 13, life: 0.7, max: 0.7, size: 50, grow: 230, a: 0.42, color: RING_GLOW.cp });
      spawn({ x: ball.x, y: ball.y - 10, kind: 3, life: 0.8, max: 0.8, size: 40, grow: 150, lw: 6, a: 0.42, color: '#8dffcf' });
    }
    CPSHOW.t = 0;
  }
  function drawCpShow(c) {
    const t = CPSHOW.t;
    if (CPSHOW.h > 0.003) {
      const L = view.wl != null ? view.wl : view.camX, R = view.wr != null ? view.wr : view.camX + VIEW_W;
      const br = REDUCED ? 1 : 1 + 0.28 * Math.sin(WISP.t * 1.3);
      softBand(c, L - 40, R - L + 80, W.FLOOR - BOARD_H - 60, 130, '20,241,149', 0.16 * CPSHOW.h * br);
    }
    if (t < 0) return;
    const env = Math.min(1, t / 0.12) * (t < 0.8 ? 1 : Math.max(0, 1 - (t - 0.8) / (CP_SHOW_T - 0.8)));
    if (env <= 0.002) return;
    const L = view.wl != null ? view.wl : view.camX, R = view.wr != null ? view.wr : view.camX + VIEW_W;
    const tx = view.drawX != null ? view.drawX : (L + R) / 2, ty = W.FLOOR - 40;
    const sw = REDUCED ? 0 : Math.pow(Math.max(0, 1 - t / 0.45), 3); // the swing in: wide at first, on the ball before the card comes up
    softBand(c, L - 40, R - L + 80, W.FLOOR - BOARD_H - 60, 120, '20,241,149', 0.13 * env); // the haze over the crowd goes green
    const sp = beamSprite();
    c.save();
    c.globalCompositeOperation = 'lighter';
    for (const side of [-1, 1]) {
      const sx = side < 0 ? L + 26 : R - 26, sy = VIEW_TOP - 30;
      const aimX = tx + side * 260 * sw, dx = aimX - sx, dy = ty - sy, len = Math.hypot(dx, dy);
      c.save();
      c.translate(sx, sy); c.rotate(Math.atan2(dy, dx) - Math.PI / 2);
      c.globalAlpha = 0.17 * env;
      c.drawImage(sp, -len * 0.13, 0, len * 0.26, len); // the pool where it lands is about a quarter of its length wide
      c.restore();
      softGlow(c, sx, sy + 14, 26, 26, '226,255,242', 0.3 * env, 0.1); // the lamp itself, just inside the top
    }
    c.restore();
  }
  // After a lost run, once the ball has come to rest on the boards, one lamp stays on it: a dim beam of the rings'
  // violet straight down from above the view and a faint pool round it on the floor (drawn with the court, under the
  // ball), behind the result card, while
  // the rest of the hall is down (missLights). Nothing is in play by then. Still with reduced motion (it only fades).
  const LAST = { a: 0 };
  function drawLastLight(c, pool) {
    const a = LAST.a, tx = view.drawX;
    if (!(a > 0.003) || tx == null || ball.hidden) return;
    c.save();
    c.globalCompositeOperation = 'lighter';
    if (pool) { // the pool on the boards, laid over the ball's shadow so the lamp reads as lighting the floor round it
      softGlow(c, tx, W.FLOOR + 3, 96, 15, '180,138,255', 0.45 * a, 0.3);
    } else {
      const sy = VIEW_TOP - 30, len = W.FLOOR - sy;
      c.globalAlpha = 0.2 * a;
      c.drawImage(beamSprite(true), tx - len * 0.07, sy, len * 0.14, len);
    }
    c.restore();
  }
  // A new level: a bar of light runs along the LED board from the left edge of the view to the right, lighting the
  // letters as it passes (and their reflection in the floor). It's on the board, under the court's edge, so it
  // never crosses a ring. Reduced motion leaves it out.
  // A medal won mid-flight in the Daily Dunk sends the bar along once for bronze, twice for silver and three times
  // for gold, one after another (BSWEEP.n bars, SWEEP_GAP apart), so the board says which medal it was.
  const BSWEEP = { t: -1, n: 1 }, SWEEP_T = 1.15, SWEEP_GAP = 0.32;
  function sweep(n) { BSWEEP.t = 0; BSWEEP.n = n || 1; }
  // The LED board says what just happened: a new level's name, On fire, Supernova, a perfect level, a medal, what a
  // win came to. Its words fade over to the moment's for a couple of seconds and back to SOL DUNK (in the floor's
  // reflection too). It's on the board, under the court's edge, far below every ring. Display only.
  const BMSG = { s: '', t: -1 }, BMSG_T = 2.6;
  // While the streak groove plays, the board's line and words pulse on each kick (none with reduced motion, or with
  // the sound off, since then there's no beat). Display only.
  const BEAT = { v: 0 };
  const boardE = (e) => Math.max(e, BEAT.v * 0.5);
  const boardSp = () => textSprite(BMSG.s, 700, 7 * scale * dpr, FONT_DISPLAY, 'rgba(20,241,149,0.6)');
  function boardSay(s) { BMSG.s = s; BMSG.t = 0; boardSp(); } // made here, not while a frame is drawn
  const boardMix = () => BMSG.t < 0 ? 0 : Math.min(1, BMSG.t / 0.22, (BMSG_T - BMSG.t) / 0.4); // how far over to the moment's words
  // the board's words along it at height y: SOL DUNK and the moment's, mixed by boardMix(), each at alpha a
  function boardWords(c, left, width, y, a, sp) {
    const m = boardMix(), base = c.globalAlpha, sm = m > 0 ? boardSp() : null;
    for (const [t, k] of [[sp, 1 - m], [sm, m]]) {
      if (!t || k <= 0.003) continue;
      c.globalAlpha = base * a * k;
      for (let x = Math.floor((left - 60) / 160) * 160; x < left + width + 60; x += 160) drawText(c, t, x, y, scale * dpr);
    }
    c.globalAlpha = base;
  }
  const boardSprite = (sp) => boardMix() > 0.5 ? boardSp() : sp;
  const sweepEnd = () => SWEEP_T + (BSWEEP.n - 1) * SWEEP_GAP;
  function sweepAt(left, width, i) { // where bar i is (world x) and how bright, or null when there is none
    const t = BSWEEP.t - (i || 0) * SWEEP_GAP;
    if (t < 0 || t > SWEEP_T || REDUCED) return null;
    const u = Math.min(1, t / SWEEP_T), e = u * u * (3 - 2 * u);
    return { x: left - 70 + (width + 140) * e, a: Math.min(1, t / 0.08, (SWEEP_T - t) / 0.25) };
  }
  function drawSweep(c, left, width, top, sp, k) { // k: 1 on the board, the reflection's strength in the floor
    const xs = [];
    for (let i = 0; i < BSWEEP.n; i++) { const sw = sweepAt(left, width, i); if (sw && sw.a > 0) xs.push(sw); }
    if (!xs.length) return;
    c.globalCompositeOperation = 'lighter';
    for (const sw of xs) softGlow(c, sw.x, top + BOARD_H / 2, 64, BOARD_H * 0.95, '20,241,149', 0.55 * sw.a * k, 0);
    for (let x = Math.floor((left - 60) / 160) * 160; x < left + width + 60; x += 160) {
      let n = 0; // the brightest bar on this word lights it
      for (const sw of xs) n = Math.max(n, (1 - Math.abs(x - sw.x) / 95) * Math.sqrt(sw.a));
      if (n > 0) { c.globalAlpha = n * n * k; drawText(c, sp, x, top + BOARD_H / 2 + 0.5, scale * dpr); }
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  // A swish sends a ripple of light along the LED board from under the ring, both ways, lighting its letters as it
  // passes and fading out within a second (in the floor's reflection too). Display only; none with reduced motion.
  const BRIP = [], BRIP_T = 0.9, BRIP_V = 300;
  function boardRipple(x) { if (!REDUCED) { if (BRIP.length >= 6) BRIP.shift(); BRIP.push({ x, t: 0 }); } }
  function drawRipples(c, left, width, top, sp, k) {
    const xs = [];
    for (const r of BRIP) {
      const q = r.t / BRIP_T, a = (1 - q) * (1 - q) * Math.min(1, r.t * 12), d = r.t * BRIP_V;
      if (a > 0.01) xs.push({ x: r.x - d, a }, { x: r.x + d, a });
    }
    if (!xs.length) return;
    c.globalCompositeOperation = 'lighter';
    for (const f of xs) if (f.x > left - 50 && f.x < left + width + 50) softGlow(c, f.x, top + BOARD_H / 2, 44, BOARD_H * 0.9, '20,241,149', 0.55 * f.a * k, 0);
    for (let x = Math.floor((left - 60) / 160) * 160; x < left + width + 60; x += 160) {
      let n = 0; // a front passing over a word lights it
      for (const f of xs) n = Math.max(n, (1 - Math.abs(x - f.x) / 60) * f.a);
      if (n > 0) { c.globalAlpha = 0.8 * n * n * k; drawText(c, sp, x, top + BOARD_H / 2 + 0.5, scale * dpr); }
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  function crowdTick(dt) {
    for (let i = BRIP.length - 1; i >= 0; i--) if ((BRIP[i].t += dt) > BRIP_T) BRIP.splice(i, 1);
    if (CSWEEP.t >= 0 && (CSWEEP.t += dt) > CSWEEP_T) CSWEEP.t = -1;
    if (CPSHOW.t >= 0) { CPSHOW.t += dt; if (CPSHOW.t > CP_SHOW_T) CPSHOW.t = -1; }
    { const on = phase === 'checkpoint' ? 1 : 0; CPSHOW.h += (on - CPSHOW.h) * (1 - Math.exp(-dt * (on ? 1.2 : 4))); if (!on && CPSHOW.h < 0.003) CPSHOW.h = 0; }
    { const on = phase === 'over' && run.lost && ball.rest > 0.5 && !ball.hidden ? 1 : 0; LAST.a += (on - LAST.a) * (1 - Math.exp(-dt * (on ? 0.9 : 5))); if (!on && LAST.a < 0.003) LAST.a = 0; }
    if (BSWEEP.t >= 0) { BSWEEP.t += dt; if (BSWEEP.t > sweepEnd()) BSWEEP.t = -1; }
    if (BMSG.t >= 0) { BMSG.t += dt; if (BMSG.t > BMSG_T) BMSG.t = -1; }
    if (PYRO.t >= 0) { PYRO.t += dt; if (PYRO.t > (PYRO.n - 1) * PYRO_GAP + PYRO_T) PYRO.t = -1; }
    BEAT.v = REDUCED ? 0 : Sound.kick(); // the board pulses with the streak groove's kick
    { const on = phase === 'play' && !run.lost && !ball.hidden && run.streak >= LASER_FROM ? 1 : 0; LASER.a += (on - LASER.a) * (1 - Math.exp(-dt * (on ? 2.5 : 1.8))); if (!on && LASER.a < 0.003) LASER.a = 0; if (LASER.a > 0 && !REDUCED) LASER.t += dt; }
    if (CROWD.wv >= 0) { CROWD.wv += dt; if (CROWD.wv > WAVE_T) CROWD.wv = -1; }
    if (CROWD.gr >= 0) { CROWD.gr += dt; if (CROWD.gr > GROAN_T) CROWD.gr = -1; }
    // the signs go up with the noise and come down slower than it dies away
    CROWD.sg = CROWD.e > CROWD.sg ? CROWD.sg + (CROWD.e - CROWD.sg) * (1 - Math.exp(-dt * 8)) : CROWD.sg < 0.004 ? 0 : CROWD.sg * Math.exp(-dt * 0.6);
    WISP.t += dt;
    if (CROWD.e > 0) { CROWD.e = CROWD.e < 0.004 ? 0 : CROWD.e * Math.exp(-dt * 1.5); CROWD.t += dt; }
    for (let i = CROWD.fl.length - 1; i >= 0; i--) { const f = CROWD.fl[i]; if (f.d > 0) f.d -= dt; else if ((f.life -= dt) <= 0) CROWD.fl.splice(i, 1); }
    for (let i = CROWD.up.length - 1; i >= 0; i--) { const f = CROWD.up[i]; if (f.d > 0) f.d -= dt; else if ((f.life -= dt) <= 0) CROWD.up.splice(i, 1); }
  }
  // A big cheer: here and there in the stands a fan holds up a small sign, purple or green, on a stick, raised with
  // the noise and lowered a little slower (CROWD.sg), bobbing with their column. Far below the rings (the stands end 52 units over the floor). Cheers
  // don't happen with reduced motion, so neither do the signs.
  function mixHash(j) { let x = Math.imul(j, 0x9e3779b1); x ^= x >>> 15; x = Math.imul(x, 0x85ebca6b); x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16; return (x >>> 0) / 4294967296; }
  function drawSigns(c, left, width, top, shift, e) {
    const k = clamp((CROWD.sg - 0.3) / 0.3, 0, 1), s = k * k * (3 - 2 * k), amp = 4.2 * e;
    for (let u = Math.floor((left - shift) / CHEER_COL) * CHEER_COL; u < left - shift + width; u += CHEER_COL) {
      const j = Math.round(u / CHEER_COL), h = mixHash(j); // mixed, so the signs don't fall into a regular pattern
      if (h > 0.28) continue; // about one column in four
      const ph = ((j * 2654435761) >>> 0) / 4294967296, lift = amp * Math.max(0, Math.sin(CROWD.t * (9 + ph * 3) + ph * 6.28));
      const x = u + shift + 6 + h * 64, base = top - STANDS_H + 8 - lift, y = base - 13 * s, green = h < 0.09;
      if (x < left - 12 || x > left + width + 12) continue;
      const rgb = green ? '20,241,149' : '214,196,255'; // pale violet, so it stands out against the purple haze
      c.globalAlpha = s; c.fillStyle = '#0b0618';
      c.fillRect(x - 0.6, y + 3, 1.2, base - y + 2); // the stick
      c.fillRect(x - 6.5, y - 4, 13, 8); // the sign's dark back, a silhouette like the crowd's
      c.fillStyle = 'rgba(' + rgb + ',0.42)'; c.fillRect(x - 5.5, y - 3, 11, 6); // its face, lit by the hall
      c.fillStyle = 'rgba(' + rgb + ',0.85)'; c.fillRect(x - 5.5, y - 3, 11, 1); // the lit top edge
    }
    c.globalAlpha = 1;
  }
  // On a cheer some fans throw their arms up: thin dark arms, a silhouette like the crowd's, raised over the heads in
  // about one column in three (not those holding signs), waving a little and bobbing with their column. They come
  // up with the noise and go down a little slower (CROWD.sg), far below the rings like everything in the stands.
  function drawArms(c, left, width, top, shift, e) {
    const k = clamp((CROWD.sg - 0.18) / 0.25, 0, 1), s = k * k * (3 - 2 * k), amp = 4.2 * e;
    if (s < 0.02) return;
    c.globalAlpha = s; c.strokeStyle = 'rgba(8,5,18,0.62)'; c.lineWidth = 1.4; c.lineCap = 'round';
    c.beginPath();
    for (let u = Math.floor((left - shift) / CHEER_COL) * CHEER_COL; u < left - shift + width; u += CHEER_COL) {
      const j = Math.round(u / CHEER_COL), h = mixHash(j);
      if (h <= 0.28 || h > 0.62) continue; // the signs have the columns under 0.28
      const ph = ((j * 2654435761) >>> 0) / 4294967296, lift = amp * Math.max(0, Math.sin(CROWD.t * (9 + ph * 3) + ph * 6.28));
      for (let f = 0; f < 2; f++) {
        const x = u + shift + 5 + ((h * 7.3 + f * 0.47) % 1) * 20, base = top - STANDS_H + 23 - lift;
        if (x < left - 10 || x > left + width + 10) continue;
        const wv = Math.sin(CROWD.t * (6 + ph * 2) + f * 2.1 + ph * 9) * 1.8 * e, up = 15 * s;
        c.moveTo(x - 3, base); c.lineTo(x - 5.5 + wv, base - up);
        c.moveTo(x + 3, base); c.lineTo(x + 5.5 + wv, base - up);
      }
    }
    c.stroke(); c.globalAlpha = 1;
  }
  // Low haze drifting over the crowd: long, faint wisps of the hall's violet light over the heads, drifting slowly
  // on their own and a little faster than the stands as the court goes by (between the crowd and the court), each
  // breathing brighter and dimmer. They sit just over the heads, far below the lowest ring (the stands end 52 units
  // over the floor and no ring comes within 152), so they never touch the course. Held still with reduced motion.
  const WISP = { t: 0 }, WISP_SP = 210;
  function drawWisps(c, left, width, top) {
    const t = REDUCED ? 0 : WISP.t, shift = view.camX * 0.74 - t * 5;
    c.globalCompositeOperation = 'lighter';
    for (let j = Math.floor((left - shift - 240) / WISP_SP); j * WISP_SP + shift < left + width + 240; j++) {
      const h = ((j * 2654435761) >>> 0) / 4294967296, h2 = ((j * 2246822519 + 374761393) >>> 0) / 4294967296; // fixed per wisp
      const x = j * WISP_SP + shift + h * 90, y = top - STANDS_H - 7 + (h2 - 0.5) * 26 + Math.sin(t * 0.3 + h * 6.28) * 3;
      softGlow(c, x, y, 70 + h * 70, 8 + h2 * 6, '190,160,255', 0.09 * (0.45 + 0.55 * Math.sin(t * 0.45 + h2 * 6.28)), 0); // apart, so each reads as a wisp, not one band
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  // Pyro for a big win: jets of flame shoot up from behind the LED board, once at 5× and twice from 20×, purple and then
  // green (Solana's flame). They rise no higher than PYRO_H over the board, far below the lowest ring (152 over
  // the floor), and only once the run is over. None with reduced motion. Display only.
  const PYRO = { t: -1, n: 0 }, PYRO_T = 0.95, PYRO_GAP = 0.5, PYRO_H = 78, PYRO_AT = [0.1, 0.36, 0.64, 0.9], PYRO_AT2 = [0.23, 0.5, 0.77];
  function pyro(n) { if (REDUCED || !(n > 0)) return; PYRO.t = 0; PYRO.n = n; }
  function drawPyro(c, left, width, top) {
    c.globalCompositeOperation = 'lighter';
    for (let b = 0; b < PYRO.n; b++) {
      const u = PYRO.t - b * PYRO_GAP;
      if (u < 0 || u > PYRO_T) continue;
      const up = 1 - Math.pow(1 - Math.min(1, u / 0.16), 3), a = u < 0.16 ? 1 : Math.max(0, 1 - (u - 0.16) / (PYRO_T - 0.16));
      const h = PYRO_H * up * (1 + 0.12 * (u > 0.16 ? (u - 0.16) / (PYRO_T - 0.16) : 0)); // keeps lifting a touch as it burns off
      const hot = b > 0, pl = hot ? '20,241,149' : '153,69,255', tg = hot ? '110,248,180' : '190,150,255'; // the second goes up green, like the flame at full heat
      (hot ? PYRO_AT2 : PYRO_AT).forEach((f, j) => { // in between the first's, so the two never mix into another colour
        const x = left + f * width, fl = (k) => 1 + 0.14 * Math.sin(u * 42 + j * 1.7 + k * 2.3);
        softGlow(c, x, top - h * 0.5, 20 * fl(0), h * 0.55 + 8, pl, 0.3 * a, 0); // the plume
        for (let k = 0; k < 8; k++) { // tongues up the column, overlapping into one flame, narrowing as they rise
          const y = top - h * (k + 0.5) / 8, r = (10 - k * 1.0) * fl(k);
          softGlow(c, x, y, r, h / 8 * 1.3 + 3, tg, (0.42 - k * 0.04) * a, 0.2);
        }
        softGlow(c, x, top - 2, 6, 4, '240,255,249', 0.7 * a, 0.4); // white-hot at the nozzle
      });
    }
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
  }
  function drawArena(c, left, width) {
    const F = W.FLOOR, top = F - BOARD_H, x0 = left - 20, w = width + 40;
    if (!ARENA_G.glow) { // world-space gradients: made once, reused every frame
      const L = COURT_ART.arena.light;
      ARENA_G.glow = c.createLinearGradient(0, top - HAZE_H, 0, top); // the haze the board and the court light up, behind the crowd
      ARENA_G.glow.addColorStop(0, 'rgba(' + L + ',0)'); ARENA_G.glow.addColorStop(0.55, 'rgba(' + L + ',0.07)');
      ARENA_G.glow.addColorStop(0.86, 'rgba(' + L + ',0.2)'); ARENA_G.glow.addColorStop(1, 'rgba(' + L + ',0.34)');
      ARENA_G.bd = c.createLinearGradient(0, top, 0, F);
      ARENA_G.bd.addColorStop(0, '#150b2b'); ARENA_G.bd.addColorStop(1, '#070413');
    }
    drawRafters(c, left, width);
    const e = CROWD.e;
    c.fillStyle = ARENA_G.glow; c.fillRect(x0, top - HAZE_H, w, HAZE_H);
    if (e > 0.01) { c.globalAlpha = 0.35 * e; c.fillRect(x0, top - HAZE_H, w, HAZE_H); c.globalAlpha = 1; } // the hall lifts with the noise
    if (ball.fire > 0.02 && !ball.hidden) {
      // a streak lights the hall: the haze over the crowd takes the flame's colour, purple when the ball catches
      // fire, turning green at supernova, and goes out with the flame
      const a = 0.12 * ball.fire, nv = ball.nova, cy = top - HAZE_H * 0.32;
      if (nv < 0.99) softBand(c, x0 - 20, w + 40, cy, HAZE_H * 0.8, '153,69,255', a * (1 - nv));
      if (nv > 0.01) softBand(c, x0 - 20, w + 40, cy, HAZE_H * 0.8, '20,241,149', a * nv);
    }
    drawCpShow(c);
    const tile = standsTile(), shift = view.camX * 0.65; // the stands move at 35% of the court's speed
    const bob = BEAT.v; // the stands bob to the streak groove's kick, those who dance a little more
    if (e > 0.01 || CROWD.wv >= 0 || CROWD.gr >= 0 || bob > 0.02) {
      // the stands in columns, each jumping on its own beat; a column stretches up rather than lifting off the board.
      // A stadium wave (CROWD.wv) runs across the view left to right, a few columns standing at a time
      const k = tile.width / STANDS_W, amp = 4.2 * e, wv = CROWD.wv, wx = wv >= 0 ? left - 70 + (wv / WAVE_T) * (width + 140) : 0;
      const liftOf = (j) => {
        const ph = ((j * 2654435761) >>> 0) / 4294967296; // a fixed beat per column
        let l = amp * Math.max(0, Math.sin(CROWD.t * (9 + ph * 3) + ph * 6.28));
        if (bob > 0.02) l += CROWD_BOB * bob * (ph < 0.35 ? 0.25 : 0.6 + 0.4 * ph);
        if (wv >= 0) { const d = (j * CHEER_COL + shift + CHEER_COL / 2 - wx) / 40; l += 12 * Math.exp(-d * d); }
        if (CROWD.gr >= 0) l += groanLift(j);
        return l;
      };
      // each column is drawn in COL_SLICES strips, its stretch easing toward its neighbours' at its edges: one hard
      // step between columns cut heads in two and stretched the slivers into dark lines above the crowd
      // Strips meet on whole device pixels: strips that overlapped by a sliver drew the faint back row twice there,
      // a dark hairline down the crowd after every cheer
      const sw = CHEER_COL / COL_SLICES, M = c.getTransform(), snap = (x) => (Math.round(M.a * x + M.e) - M.e) / M.a;
      let u = Math.floor((left - shift) / CHEER_COL) * CHEER_COL, lp = liftOf(Math.round(u / CHEER_COL) - 1), lc = liftOf(Math.round(u / CHEER_COL));
      for (; u < left - shift + width; u += CHEER_COL) {
        const j = Math.round(u / CHEER_COL), ln = liftOf(j + 1), sx = ((u % STANDS_W) + STANDS_W) % STANDS_W;
        let x0 = snap(u + shift);
        for (let i = 0; i < COL_SLICES; i++) {
          const t = ((i + 0.5) / COL_SLICES) * 2 - 1, b = (lc + (t < 0 ? lp : ln)) / 2, lift = lc + (b - lc) * Math.abs(t);
          const x1 = snap(u + shift + (i + 1) * sw);
          if (x1 > x0) c.drawImage(tile, (sx + i * sw) * k, 0, sw * k, tile.height, x0, top - STANDS_H - lift, x1 - x0, STANDS_H + lift);
          x0 = x1;
        }
        lp = lc; lc = ln;
      }
    } else {
      for (let u = Math.floor((left - shift) / STANDS_W) * STANDS_W; u < left - shift + width; u += STANDS_W) {
        c.drawImage(tile, u + shift, top - STANDS_H, STANDS_W, STANDS_H);
      }
    }
    if (CROWD.sg > 0.18) drawArms(c, left, width, top, shift, e);
    if (CROWD.sg > 0.3) drawSigns(c, left, width, top, shift, e);
    drawScreens(c, left, width, top, shift, e);
    if (LASER.a > 0.02) drawTorches(c, left, width, top, shift);
    if (CROWD.fl.length) { // phone cameras going off in the stands
      c.globalCompositeOperation = 'lighter';
      for (const f of CROWD.fl) {
        if (f.d > 0) continue;
        const x = f.u + shift, y = top + f.y, a = Math.min(1, f.life * 8);
        if (x < left - 10 || x > left + width + 10) continue;
        softGlow(c, x, y, 9, 9, '214,196,255', 0.32 * a, 0);
        softGlow(c, x, y, 1.6, 1.6, '255,255,255', 0.95 * a, 0.4);
      }
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    }
    drawWisps(c, left, width, top);
    if (PYRO.t >= 0) drawPyro(c, left, width, top);
    c.fillStyle = ARENA_G.bd; c.fillRect(x0, top, w, BOARD_H);
    c.fillStyle = 'rgba(20,241,149,0.62)'; c.fillRect(x0, top, w, 0.8);
    const sp = textSprite('SOL DUNK', 700, 7 * scale * dpr, FONT_DISPLAY, 'rgba(20,241,149,0.6)'); // the LED board, in Solana green
    boardWords(c, left, width, top + BOARD_H / 2 + 0.5, 1, sp);
    const be = boardE(e);
    if (be > 0.01) { // the board flares with the crowd, and with the groove's kick
      c.globalAlpha = Math.min(1, be * 1.2);
      c.fillStyle = 'rgba(20,241,149,0.9)'; c.fillRect(x0, top, w, 0.8);
      boardWords(c, left, width, top + BOARD_H / 2 + 0.5, 1, sp);
      c.globalAlpha = 1;
    }
    if (BSWEEP.t >= 0 || BRIP.length) {
      c.save(); c.beginPath(); c.rect(x0, top, w, BOARD_H); c.clip();
      if (BSWEEP.t >= 0) drawSweep(c, left, width, top, boardSprite(sp), 1);
      if (BRIP.length) drawRipples(c, left, width, top, boardSprite(sp), 1);
      c.restore();
    }
  }
  // the LED board seen again in the polished floor: its green line and letters mirrored just under the court's
  // edge, squashed and faint, flaring with the crowd like the board itself
  function floorMirror(c, left, width, x0, w, F) {
    const e = boardE(CROWD.e), k = 0.62, a = 0.2 + 0.25 * Math.min(1, e * 1.2);
    const sp = textSprite('SOL DUNK', 700, 7 * scale * dpr, FONT_DISPLAY, 'rgba(20,241,149,0.6)');
    c.save(); c.beginPath(); c.rect(x0, F + 0.5, w, BOARD_H * k + 2); c.clip();
    c.translate(0, F); c.scale(1, -k);
    c.globalAlpha = a;
    boardWords(c, left, width, -(BOARD_H / 2 + 0.5), 1, sp);
    c.fillStyle = 'rgba(20,241,149,0.62)'; c.fillRect(x0, -BOARD_H, w, 0.8 / k);
    c.globalAlpha = 1;
    if (BSWEEP.t >= 0) drawSweep(c, left, width, -BOARD_H - 1, boardSprite(sp), 0.45);
    if (BRIP.length) drawRipples(c, left, width, -BOARD_H - 1, boardSprite(sp), 0.45);
    c.restore();
  }
  const REFL = { cv: null, fade: null }; // the ball's reflection in the floor (drawCourt)
  function drawCourt(c, left, width, S, bx, by, rings) {
    const A = courtArt(), x0 = left - 20, w = width + 40, F = W.FLOOR;
    A.floor(c, x0, w, F, S, left + width / 2, width);
    floorMirror(c, left, width, x0, w, F);
    // each ring casts a soft shadow on the boards below it, so the rings sit in the space
    if (rings) for (const o of rings) {
      const h = o.h, x = o.off + h.x, d = clamp((F - E.hoopY(h, o.t)) / 700, 0, 1);
      const rx = ((h.v ? h.w / 2 * RING_RY : E.hoopW(h, o.t) / 2) + P.RP) * (1 + 0.5 * d), a = (0.42 - 0.3 * d) * (h.st === 1 ? 0.4 : 1);
      softGlow(c, x, F + 3, rx, rx * 0.13, '0,0,0', a, 0);
    }
    c.globalAlpha = 1;
    // the rings' own light on the polished boards: the checkpoint ring's green always, faintly, and a ring the
    // ball has just gone through flashes its light down for a moment. A pool is never wider than its ring, so it
    // shows nothing of a ring before the ring itself is in view.
    if (rings) {
      c.globalCompositeOperation = 'lighter';
      for (const o of rings) {
        const h = o.h;
        if (h.st === 2) continue;
        const pop = h.st === 1 ? hoopVis(h).pop || 0 : 0, cp = h.cp && h.st === 0 ? 0.12 : 0;
        const a = Math.max(cp, 0.36 * pop);
        if (a < 0.01) continue;
        const y = E.hoopY(h, o.t), d = clamp((F - y) / 700, 0, 1), rx = (h.v ? h.w / 2 * RING_RY : E.hoopW(h, o.t) / 2) * (0.9 - 0.25 * d);
        softGlow(c, o.off + h.x, F + 5, rx, rx * 0.17, h.cp ? RING_GLOW.cp : RING_GLOW.ring, a * (1 - 0.45 * d), 0);
      }
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    }
    if (CROWD.fl.length) {
      // the phone flashes in the stands catch in the polished boards too: each one mirrored and squashed like the
      // board's reflection, so it lands a little way out on the floor, far below every ring
      const top = F - BOARD_H, sh = view.camX * 0.65;
      c.globalCompositeOperation = 'lighter';
      for (const f of CROWD.fl) {
        if (f.d > 0) continue;
        const x = f.u + sh, y = F + 0.62 * (F - top - f.y), a = Math.min(1, f.life * 8);
        if (x < x0 - 10 || x > x0 + w + 10) continue;
        softGlow(c, x, y, 8, 3.2, '214,196,255', 0.2 * a, 0);
      }
      c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    }
    drawLastLight(c);
    if (!ball.hidden) {
      // the ball's shadow on the boards is soft: high up it spreads into a faint blur, and as the ball comes
      // down it gathers into a tight dark core under a softer edge, so you feel how far off the floor it is
      const hgt = clamp((F - by) / 560, 0, 1), sw = RV * (1.7 - 0.8 * hgt), near = (1 - hgt) * (1 - hgt);
      softGlow(c, bx, F + 3, sw * (1.25 + 0.6 * hgt), sw * (0.24 + 0.08 * hgt), '0,0,0', 0.3 + 0.45 * (1 - hgt), 0.25);
      softGlow(c, bx, F + 3, sw * 0.72, sw * 0.11, '0,0,0', 0.7 * near, 0.45);
      c.globalAlpha = 1;
      // the ball seen again in the polished boards once it comes down near them: a faint copy of its body, mirrored
      // and squashed like the board's reflection, only within a few ball widths of the floor (far below every ring),
      // stronger the closer it gets and fading away from the floor's edge, so a ball that lands, or
      // rests after a loss, sits on a floor that shines
      const gap = F - by - RV, rk = gap < RV * 4 ? 1 - clamp(gap / (RV * 4), 0, 1) : 0, bsk = rk > 0 ? eqBall() : null;
      if (rk > 0.05 && !bsk.pixel) {
        // drawn on a small canvas of its own and faded there, so the fade never touches the floor under it
        const RK = 0.62, bot = RK * (F - by + RV), bw = RV * 2 + 4, K = scale * dpr;
        const cw = Math.ceil(bw * K), ch = Math.ceil(bot * K) + 1, cv = REFL.cv || (REFL.cv = document.createElement('canvas'));
        if (cv.width < cw || cv.height < ch) { cv.width = Math.max(cv.width, cw); cv.height = Math.max(cv.height, ch); }
        const g = cv.getContext('2d');
        g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, cw, ch);
        g.setTransform(K, 0, 0, K, 0, 0);
        g.save(); g.translate(bw / 2, 0); g.scale(1, -RK); g.translate(0, -(F - by));
        g.fillStyle = skinGrads(g, RV, bsk).body; g.beginPath(); g.arc(0, 0, RV, 0, Math.PI * 2); g.fill();
        g.restore();
        if (!REFL.fade) { REFL.fade = g.createLinearGradient(0, 0, 0, 1); REFL.fade.addColorStop(0, 'rgba(0,0,0,1)'); REFL.fade.addColorStop(0.45, 'rgba(0,0,0,0.38)'); REFL.fade.addColorStop(1, 'rgba(0,0,0,0)'); }
        g.globalCompositeOperation = 'destination-in'; g.save(); g.scale(1, bot); g.fillStyle = REFL.fade; g.fillRect(0, 0, bw, 1); g.restore();
        c.globalAlpha = 0.24 * rk * rk;
        c.drawImage(cv, 0, 0, cw, ch, bx - bw / 2, F, cw / K, ch / K);
        c.globalAlpha = 1;
      }
      if (ball.fire > 0.03) {
        const rr = 130 * (1 - 0.45 * hgt);
        c.globalCompositeOperation = 'lighter';
        softGlow(c, bx, F + 1, rr, rr * 0.2, flamePal(ball.nova).mid, 0.4 * ball.fire * ball.flick * (1 - 0.6 * hgt), 0);
        c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
      }
    }
    drawLastLight(c, true);
    const fl = c.createLinearGradient(left, 0, left + width, 0);
    fl.addColorStop(0, 'rgba(255,255,255,0)'); fl.addColorStop(0.5, A.edge); fl.addColorStop(1, 'rgba(255,255,255,0)');
    c.fillStyle = fl; c.fillRect(x0, F, w, 1 / S);
  }

  // ---------------------------------------------------------------- rings: shaded torus sprites
  // Each ring is drawn exactly at its collision size (tube centre = rim peg, tube width = peg size).
  // Sprites are cached per size, colour and pixel density.
  // Painted steel rims: no neon glow. A dark edge at exactly the tube's collision width, the tube shaded from
  // its underside up to a top lit by the spotlight, a narrow specular streak, and a cool bounce light off the
  // court underneath. The streak and the bounce fade toward the sides; the far side sits in shadow.
  const RING_PAL = { // the checkpoint ring is Solana green; a missed ring goes grey (ordinary rings: RIMS.sol)
    cp: { edge: '#022a1a', body: '#0b9462', mid: '#14f195', hi: '#aaffdc', spec: '242,255,249', back: '#076b45', bounce: '153,69,255' },
    grey: { edge: '#0f0c17', body: '#28233a', mid: '#38314f', hi: '#5a5277', spec: '214,206,240', back: '#1f1b2c', bounce: '120,100,200' }
  };
  const RING_RY = 0.34;
  function lerpHex(a, b, t) {
    const A = parseInt(a.slice(1), 16), B = parseInt(b.slice(1), 16);
    const ch = (sh) => Math.round(((A >> sh) & 255) + (((B >> sh) & 255) - ((A >> sh) & 255)) * t);
    return 'rgb(' + ch(16) + ',' + ch(8) + ',' + ch(0) + ')';
  }
  function hexRgb(h) { const n = parseInt(h.slice(1), 16); return ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255); }
  function ringHalf(c, rx, ry, lw, pal, front) {
    const a0 = front ? 0 : Math.PI, a1 = front ? Math.PI : Math.PI * 2;
    const arc = (oy, b0, b1) => { c.beginPath(); c.ellipse(0, oy, rx, ry, 0, b0, b1); c.stroke(); };
    // light that fades toward the sides of the ring, brightest a little left of centre (the light is up and left)
    const fade = (rgb, a, mid) => {
      const g = c.createLinearGradient(-rx, 0, rx, 0);
      g.addColorStop(0, 'rgba(' + rgb + ',0)'); g.addColorStop(mid - 0.1, 'rgba(' + rgb + ',' + a + ')');
      g.addColorStop(mid + 0.08, 'rgba(' + rgb + ',' + a + ')'); g.addColorStop(1, 'rgba(' + rgb + ',0)');
      return g;
    };
    // the lit front blends into the shaded back's colours toward the sides, so the halves meet without a seam
    const sides = (end, mid) => {
      const g = c.createLinearGradient(-rx, 0, rx, 0);
      g.addColorStop(0, end); g.addColorStop(0.22, mid); g.addColorStop(0.78, mid); g.addColorStop(1, end);
      return g;
    };
    const backTop = lerpHex(pal.back, pal.mid, 0.45);
    // flat ends, so the halves meet without dark knots at the sides; the back half runs a little past its
    // ends underneath the front, so the front's ends always sit on matching colour
    c.lineCap = 'butt';
    const ov = front ? 0 : 0.04;
    c.strokeStyle = pal.edge; c.lineWidth = lw; arc(0, a0 - ov, a1 + ov);
    if (front) {
      c.strokeStyle = sides(pal.back, pal.body); c.lineWidth = lw * 0.82; arc(lw * 0.02, a0, a1);
      c.strokeStyle = fade(pal.bounce, 0.22, 0.45); c.lineWidth = lw * 0.16; arc(lw * 0.3, a0, a1);
      c.strokeStyle = sides(backTop, pal.mid); c.lineWidth = lw * 0.5; arc(-lw * 0.13, a0, a1);
      c.strokeStyle = fade(hexRgb(pal.hi), 0.5, 0.45); c.lineWidth = lw * 0.24; arc(-lw * 0.22, a0, a1);
      c.lineCap = 'round';
      c.strokeStyle = fade(pal.spec, 0.95, 0.42); c.lineWidth = lw * 0.11; arc(-lw * 0.27, 0.08 * Math.PI, 0.92 * Math.PI);
    } else {
      // a little longer than half, so the front's flat ends sit on matching colour (no hairline at the sides)
      c.strokeStyle = pal.back; c.lineWidth = lw * 0.8; arc(lw * 0.02, a0 - 0.035, a1 + 0.035);
      c.strokeStyle = backTop; c.lineWidth = lw * 0.48; arc(-lw * 0.13, a0 - 0.035, a1 + 0.035);
      c.lineCap = 'round';
      c.strokeStyle = fade(pal.spec, 0.3, 0.5); c.lineWidth = lw * 0.09; arc(-lw * 0.26, 1.1 * Math.PI, 1.9 * Math.PI);
    }
    c.lineCap = 'butt';
  }
  // ring pictures, kept for the current screen size only and within a memory budget: on a sharp phone each pair
  // takes up to half a megabyte, and Safari blanks canvases once a page holds too much canvas memory
  const ringCache = new Map(), RING_BUDGET = 48 * 1048576;
  let ringK = 0, ringBytes = 0;
  function dropRings() {
    for (const sp of ringCache.values()) { sp.back.width = sp.front.width = 0; } // frees the memory now, not at the next collection
    ringCache.clear(); ringBytes = 0;
  }
  function ringSprites(w, palKey) {
    const k = Math.max(1, Math.round(scale * dpr * 4) / 4);
    if (k !== ringK) { dropRings(); ringK = k; } // a new size: the old pictures won't be drawn again
    const key = w + '|' + palKey;
    let sp = ringCache.get(key);
    if (sp) return sp;
    const pal = RING_PAL[palKey] || RIMS[palKey].pal, lw = P.RP * 2, rx = w / 2, ry = rx * RING_RY, pad = lw + 6;
    const Wd = 2 * rx + pad * 2, Ht = 2 * ry + pad * 2;
    const make = (front) => {
      const el = document.createElement('canvas');
      el.width = Math.ceil(Wd * k); el.height = Math.ceil(Ht * k);
      const g = el.getContext('2d');
      g.setTransform(k, 0, 0, k, (Wd / 2) * k, (Ht / 2) * k);
      ringHalf(g, rx, ry, lw, pal, front);
      return el;
    };
    sp = { back: make(false), front: make(true), w: Wd, h: Ht };
    const bytes = (sp.back.width * sp.back.height + sp.front.width * sp.front.height) * 4;
    if (ringBytes + bytes > RING_BUDGET) dropRings(); // (breathing rings use one picture per unit of width)
    ringBytes += bytes;
    ringCache.set(key, sp);
    return sp;
  }
  const RING_GLOW = { ring: '153,69,255', cp: '20,241,149' };
  const RING_OUT_T = 0.55; // how long a missed ring's light takes to die
  // a breathing ring's sprites, one per unit of width, made when its level begins rather than in a frame
  function warmRings(def) {
    for (const h of def.hoops) if (h.pw) for (let w = Math.round(h.w - h.pw) - 1; w <= Math.round(h.w + h.pw) + 1; w++) ringSprites(w, h.cp ? 'cp' : eqRim());
  }
  // the lights going down after a miss: dark at the edges of the screen, clear round the ball. One gradient, made once
  let missG = null;
  function missLights(c, k) {
    if (!missG) {
      missG = c.createRadialGradient(0, 0, 0.16, 0, 0, 1);
      missG.addColorStop(0, 'rgba(3,1,10,0)'); missG.addColorStop(0.45, 'rgba(3,1,10,0.55)'); missG.addColorStop(1, 'rgba(3,1,10,1)');
    }
    const x = view.bsx, y = view.bsy, R = Math.hypot(Math.max(x - stL, stL + stW - x), Math.max(y - stT, stT + stH - y)) * 1.05;
    c.save(); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.beginPath(); c.rect(stL, stT, stW, stH); c.clip(); // the stage: the screen, or the Play tab's window
    c.translate(x, y); c.scale(R, R);
    c.globalAlpha = 0.5 * Math.min(1, k); c.fillStyle = missG; c.fillRect(-1, -1, 2, 2);
    c.restore();
  }
  // The rings light the ball: as it nears a ring, that ring's own glow falls on the side of the ball facing it, a
  // ring it flies through washes all of it, and the flare of a ring it just went through lights it up for a moment
  // (green at the checkpoint ring). Light only, laid inside the ball's outline: the ball keeps its exact size, and
  // nothing about a ring changes, so it is no easier or harder to see.
  const BLIT = { a: 0, x: 0, y: 0, col: '153,69,255' };
  function ballLight(vis, bx, by) {
    BLIT.a = 0;
    for (const o of vis) {
      const h = o.h;
      if (h.st === 2) continue; // a missed ring has gone out
      const next = h === view.nextRing && h.st === 0, pop = hoopVis(h).pop || 0;
      const glow = h.st === 1 ? 0.05 + 0.4 * pop : next ? 0.2 : 0.135 * (o.later || 1); // as bright as the ring's own glow
      const dx = o.off + h.x - bx, dy = E.hoopY(h, o.t) - by, d = Math.hypot(dx, dy), reach = h.w * 0.85 + 40;
      if (d >= reach) continue;
      const f = 1 - d / reach, a = glow * f * f * 1.7;
      if (a > BLIT.a) {
        const in_ = Math.min(1, d / 24) / (d || 1); // inside the ring the light comes from all round
        BLIT.a = a; BLIT.x = dx * in_; BLIT.y = dy * in_; BLIT.col = h.cp ? RING_GLOW.cp : RING_GLOW.ring;
      }
    }
  }
  function drawRing(c, o, back) {
    const h = o.h, v = hoopVis(h);
    const x = o.off + h.x, y = E.hoopY(h, o.t);
    const wn = h.pw ? Math.round(E.hoopW(h, o.t)) : h.w; // a breathing ring is drawn at its width now (to the unit; sprites made when the level begins)
    const sp = ringSprites(wn, h.st === 2 ? 'grey' : h.cp ? 'cp' : eqRim());
    const next = h === view.nextRing && h.st === 0;
    // a missed ring's light doesn't just switch off: it flickers like a failing lamp and dies to grey (a steady
    // fade with reduced motion). Only once the ring is missed, so play is over and nothing is harder or easier to see
    let dying = 0;
    if (h.st === 2) {
      if (v.outT === undefined) v.outT = view.time;
      const k = (view.time - v.outT) / RING_OUT_T;
      if (k < 1) dying = (1 - k) * (REDUCED ? 1 : Math.sin(view.time * 47 + k * 9) > -0.2 ? 1 : 0.25);
    }
    c.save();
    c.translate(x, y);
    const lf = !back && next && h.cp ? clamp((x - (view.drawX || 0) - 70) / 80, 0, 1) : 0;
    if (lf > 0) { // the checkpoint ring ahead says what it is, and gets out of the way as the ball arrives: on a challenge's
      // course (no checkpoints) and on a run's last level the green ring is where it ends, so it says Finish
      c.globalAlpha = (0.62 + 0.18 * Math.sin(view.time * 5)) * lf;
      drawText(c, textSprite(phase !== 'lobby' && (course() || run.level >= NL) ? 'Finish' : 'Checkpoint', 700, 12 * scale * dpr, FONT_DISPLAY, 'rgba(178,255,222,0.95)', 'rgba(4,2,10,0.9)'), 0, -(wn / 2) * (h.v ? 1 : RING_RY) - P.RP - 13, scale * dpr);
      c.globalAlpha = 1;
    }
    c.rotate(h.tilt);
    if (h.st === 1 && v.wob > 0) c.rotate(v.wd * 0.09 * v.wob * Math.sin(v.wt * 21)); // a knocked ring rocks once it's through (scoreFx)
    const rx = wn / 2, ry = rx * RING_RY, pop = v.pop || 0;
    if (back && h.st !== 2) {
      // each ring glows with its own light, so it sits in the dark hall: the one you're heading for breathes
      // brighter, the ones after it sit back, and a ring just passed flares as the ball goes through
      // (a third softer than the first pass: the owner found the rims' glow a little too high)
      const base = h.st === 1 ? 0.05 : next ? 0.2 + (REDUCED ? 0 : 0.05 * Math.sin(view.time * 3.4)) : 0.135 * (o.later || 1);
      c.globalCompositeOperation = 'lighter';
      softGlow(c, 0, 0, rx * 1.75, rx * 0.95, h.cp ? RING_GLOW.cp : RING_GLOW.ring, base + 0.4 * pop, 0.3);
      c.globalCompositeOperation = 'source-over';
    }
    if (back && dying > 0.01) {
      c.globalCompositeOperation = 'lighter';
      softGlow(c, 0, 0, rx * 1.75, rx * 0.95, h.cp ? RING_GLOW.cp : RING_GLOW.ring, 0.2 * dying, 0.3);
      c.globalCompositeOperation = 'source-over';
    }
    if (back && h.pw && h.st === 0) {
      // a breathing ring shows how wide it gets: a faint dashed outline at its widest
      const wx = (h.w + h.pw) / 2;
      c.strokeStyle = 'rgba(185,140,255,' + (0.22 * (o.later || 1)).toFixed(3) + ')'; c.lineWidth = 1.5; c.setLineDash([3, 6]);
      c.beginPath(); c.ellipse(0, 0, wx + P.RP, wx * RING_RY + P.RP, 0, 0, Math.PI * 2); c.stroke(); c.setLineDash([]);
    }
    if (pop > 0.01 && h.st === 1) c.scale(1 + 0.1 * pop, 1 + 0.1 * pop); // a passed ring only: rings in play stay at their collision size
    c.globalAlpha = h.st === 1 ? 0.32 + 0.5 * pop : o.later || 1;
    c.drawImage(back ? sp.back : sp.front, -sp.w / 2, -sp.h / 2, sp.w, sp.h);
    if (dying > 0.01) { // its own colour over the grey, going out
      const lit = ringSprites(wn, h.cp ? 'cp' : eqRim());
      c.globalAlpha = dying * (o.later || 1);
      c.drawImage(back ? lit.back : lit.front, -lit.w / 2, -lit.h / 2, lit.w, lit.h);
    }
    c.globalAlpha = 1;
    if (v.heat > 0) {
      // a rim the burning ball just swished through glows hot for a moment
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = rgba(flamePal(ball.nova).mid, 0.42 * v.heat); c.lineWidth = P.RP * (0.7 + 0.5 * v.heat); c.lineCap = 'round';
      c.beginPath(); c.ellipse(0, 0, rx, ry, 0, back ? Math.PI : 0, back ? Math.PI * 2 : Math.PI); c.stroke();
      c.globalCompositeOperation = 'source-over';
    }
    if (!back && h.cp && h.st === 0 && !REDUCED) {
      // a slow glint travels along the green checkpoint ring
      const ph = (view.time * 0.5) % 1, ang = (0.88 - 0.76 * ph) * Math.PI;
      c.globalCompositeOperation = 'lighter';
      c.strokeStyle = 'rgba(226,255,242,' + (0.7 * Math.sin(ph * Math.PI)).toFixed(3) + ')';
      c.lineWidth = P.RP * 0.42; c.lineCap = 'round';
      c.beginPath(); c.ellipse(0, -P.RP * 0.42, rx, ry, 0, ang - 0.1, ang + 0.1); c.stroke();
      c.globalCompositeOperation = 'source-over';
    }
    if (next && ball.fire > 0.08 && !REDUCED) {
      // the burning ball lights up the ring it's heading for, brighter as it closes in
      const k = clamp(1 - Math.abs(x - (view.drawX || 0)) / 170, 0, 1) * ball.fire;
      if (k > 0.01) {
        c.globalCompositeOperation = 'lighter';
        c.strokeStyle = rgba(flamePal(ball.nova).mid, 0.5 * k); c.lineWidth = P.RP * (0.45 + 0.6 * k); c.lineCap = 'round';
        c.beginPath(); c.ellipse(0, 0, rx, ry, 0, back ? Math.PI : 0, back ? Math.PI * 2 : Math.PI); c.stroke();
        c.globalCompositeOperation = 'source-over';
      }
    }
    if (!back && v.flash !== 0) {
      const a = Math.abs(v.flash), frx = rx + P.RP + 3, fry = ry + P.RP + 2;
      c.strokeStyle = v.flash < 0 ? 'rgba(206,190,240,0.85)' : 'rgba(255,255,255,' + (0.5 * a).toFixed(3) + ')';
      c.lineWidth = 1 + 1.5 * a;
      c.beginPath(); c.ellipse(0, 0, frx + (1 - a) * 12, fry + (1 - a) * 5, 0, 0, Math.PI * 2); c.stroke();
    }
    c.restore();
  }

  // ---------------------------------------------------------------- ball & wings
  const STARS = [[-0.5, -0.3, 0.05], [0.3, -0.55, 0.04], [0.55, 0.2, 0.05], [-0.2, 0.55, 0.035], [0.08, 0.1, 0.03], [-0.66, 0.26, 0.03], [0.4, 0.62, 0.03], [-0.28, -0.72, 0.03], [0.72, -0.2, 0.025]];
  // fixed patterns for the skins, in ball radii (the same every time)
  const PAT = (() => {
    const rng = E.makeRng('ball-patterns'), R = () => rng() * 2 - 1, disc = () => { let x, y; do { x = R(); y = R(); } while (x * x + y * y > 1); return [x, y]; };
    const dots = Array.from({ length: 64 }, () => [...disc(), 0.022 + 0.03 * rng(), rng() < 0.62]);
    // tiger stripes: bands reaching in from the top or the bottom edge, [x, from top (1) or bottom (-1), length, width, sway]
    const tiger = [[-0.86, -1, 1.5, 0.15, 0.08], [-0.64, 1, 1.3, 0.2, 0.12], [-0.38, -1, 1.02, 0.18, -0.12], [-0.12, 1, 0.9, 0.17, 0.1], [0.14, -1, 1.1, 0.2, 0.12], [0.4, 1, 1.05, 0.18, -0.1], [0.64, -1, 1.25, 0.2, -0.1], [0.86, 1, 1.5, 0.15, 0.06]];
    const camo = Array.from({ length: 16 }, (_, i) => [R() * 1.1, R() * 1.1, 0.2 + 0.2 * rng(), i % 3, rng() * 6.28]);
    const land = [[-0.35, -0.2, 0.42], [-0.05, -0.38, 0.3], [0.42, 0.25, 0.38], [0.18, 0.52, 0.26], [-0.55, 0.42, 0.22], [0.62, -0.42, 0.2], [-0.8, -0.1, 0.18]].map(([x, y, r]) => [x, y, r, Array.from({ length: 4 }, () => [R() * r * 0.7, R() * r * 0.7, r * (0.45 + 0.4 * rng())])]);
    const craters = [[-0.38, -0.28, 0.2], [0.3, -0.45, 0.13], [0.42, 0.2, 0.22], [-0.1, 0.42, 0.15], [-0.62, 0.25, 0.1], [0.1, -0.05, 0.08], [0.68, -0.12, 0.09], [-0.25, 0.75, 0.1], [0.02, -0.78, 0.09]];
    return { dots, tiger, camo, land, craters };
  })();
  function drawPixelBall(c, r, rot, sk) {
    // the seams turn in quarter-turn steps, like an old sprite
    const q = Math.round(rot / (Math.PI / 2)) * (Math.PI / 2), n = 11, cell = (2 * r) / n, w = cell * 0.5, cr = Math.cos(-q), sr = Math.sin(-q);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const x = -r + (i + 0.5) * cell, y = -r + (j + 0.5) * cell;
      if (x * x + y * y > (r - cell * 0.12) * (r - cell * 0.12)) continue;
      const l = Math.hypot(x + 0.42 * r, y + 0.48 * r) / (1.6 * r), k = l < 0.22 ? 0 : l < 0.45 ? 1 : l < 0.68 ? 2 : l < 0.86 ? 3 : 4;
      const u = x * cr - y * sr, v = x * sr + y * cr;
      const seam = Math.abs(v) < w || Math.abs(u) < w || Math.abs(Math.hypot(u + 1.34 * r, v) - 1.02 * r) < w || Math.abs(Math.hypot(u - 1.34 * r, v) - 1.02 * r) < w;
      c.fillStyle = seam ? sk.pseam : sk.pixel[k];
      c.fillRect(x - cell / 2, y - cell / 2, cell + 0.25, cell + 0.25);
    }
  }
  // A skin's shading never changes, so on the game's own canvas its gradients are made once and reused (a
  // gradient is drawn in whatever space is current when it's used, so the ball's moves and squash still apply).
  function skinGrads(c, r, sk) {
    if (c === cx && r === RV && sk._g) return sk._g;
    const G = sk.grad, o = {};
    o.body = c.createRadialGradient(-r * 0.38, -r * 0.42, r * 0.05, 0, 0, r * 1.02);
    o.body.addColorStop(0, G[0]); o.body.addColorStop(0.45, G[1]); o.body.addColorStop(0.85, G[2]); o.body.addColorStop(1, G[3]);
    if (sk.chrome) {
      o.sky = c.createLinearGradient(0, -r, 0, r * 0.12);
      o.sky.addColorStop(0, 'rgba(255,255,255,0.95)'); o.sky.addColorStop(1, 'rgba(150,162,186,0.9)');
      o.ground = c.createLinearGradient(0, r * 0.12, 0, r);
      o.ground.addColorStop(0, 'rgba(58,64,78,0.95)'); o.ground.addColorStop(1, 'rgba(10,12,18,0.95)');
    }
    if (sk.land) {
      o.air = c.createRadialGradient(0, 0, r * 0.78, 0, 0, r);
      o.air.addColorStop(0, 'rgba(150,210,255,0)'); o.air.addColorStop(1, 'rgba(170,225,255,0.55)');
    }
    o.hl = c.createRadialGradient(-r * 0.4, -r * 0.5, 0, -r * 0.4, -r * 0.5, r * (sk.shine ? 0.62 : 0.5));
    o.hl.addColorStop(0, 'rgba(255,255,255,' + (sk.shine ? 0.75 : 0.45) + ')'); o.hl.addColorStop(1, 'rgba(255,255,255,0)');
    if (c === cx && r === RV) sk._g = o;
    return o;
  }
  function drawBallBody(c, r, rot, sk) {
    sk = sk || eqBall();
    if (sk.pixel) { drawPixelBall(c, r, rot, sk); return; }
    const GR = skinGrads(c, r, sk);
    c.fillStyle = GR.body; c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill();
    c.save(); c.beginPath(); c.arc(0, 0, r - 0.3, 0, Math.PI * 2); c.clip();
    if (sk.chrome) { // a mirror: sky above the horizon, ground below; reflections don't turn with the ball
      c.fillStyle = GR.sky; c.fillRect(-r, -r, r * 2, r * 1.12);
      c.fillStyle = GR.ground; c.fillRect(-r, r * 0.12, r * 2, r);
      c.fillStyle = 'rgba(255,255,255,0.6)'; c.fillRect(-r, r * 0.1, r * 2, r * 0.05);
    }
    c.rotate(rot);
    if (sk.panels) { // tricolour side panels
      c.globalAlpha = 0.9;
      c.fillStyle = sk.panels[0]; c.beginPath(); c.arc(-r * 1.34, 0, r * 1.02, 0, Math.PI * 2); c.fill();
      c.fillStyle = sk.panels[1]; c.beginPath(); c.arc(r * 1.34, 0, r * 1.02, 0, Math.PI * 2); c.fill();
      c.globalAlpha = 1;
    }
    if (sk.stripes) {
      c.strokeStyle = sk.stripes; c.lineWidth = r * 0.16; c.lineCap = 'round';
      for (const k of [-0.64, -0.22, 0.22, 0.64]) { c.beginPath(); c.moveTo(k * r, -r); c.quadraticCurveTo(k * r + (k < 0 ? -1 : 1) * r * 0.2, 0, k * r, r); c.stroke(); }
    }
    if (sk.dots) for (const [x, y, s, dark] of PAT.dots) { c.fillStyle = dark ? 'rgba(20,8,2,0.26)' : 'rgba(255,226,196,0.16)'; c.beginPath(); c.arc(x * r, y * r, s * r, 0, Math.PI * 2); c.fill(); }
    if (sk.tiger) {
      c.fillStyle = sk.tiger;
      for (const [x, dir, len, wd, sw] of PAT.tiger) {
        const x0 = x * r, y0 = -dir * r * 1.06, hw = wd * r / 2, tx = x0 + sw * r, ty = y0 + dir * len * r, mx = x0 + sw * r * 1.3, my = y0 + dir * len * r * 0.5;
        c.beginPath(); c.moveTo(x0 - hw, y0);
        c.quadraticCurveTo(mx - hw * 0.7, my, tx, ty);
        c.quadraticCurveTo(mx + hw * 0.7, my, x0 + hw, y0);
        c.closePath(); c.fill();
      }
    }
    if (sk.camo) for (const [x, y, s, k, a] of PAT.camo) {
      c.fillStyle = sk.camo[k];
      for (let j = 0; j < 3; j++) { const b = a + j * 2.1; c.beginPath(); c.arc((x + Math.cos(b) * s * 0.45) * r, (y + Math.sin(b) * s * 0.45) * r, s * r * (0.75 - j * 0.12), 0, Math.PI * 2); c.fill(); }
    }
    if (sk.swirl) { // a peppermint: eight wedges twisting out from the middle
      c.fillStyle = sk.swirl;
      const N = 8, tw = 1.25, R2 = r * 1.06;
      for (let i = 0; i < N; i += 2) {
        const a0 = i / N * Math.PI * 2, a1 = (i + 1) / N * Math.PI * 2;
        c.beginPath(); c.moveTo(0, 0);
        for (let t = 0.2; t <= 1.001; t += 0.2) c.lineTo(Math.cos(a0 + t * tw) * R2 * t, Math.sin(a0 + t * tw) * R2 * t);
        c.arc(0, 0, R2, a0 + tw, a1 + tw);
        for (let t = 1; t >= 0.199; t -= 0.2) c.lineTo(Math.cos(a1 + t * tw) * R2 * t, Math.sin(a1 + t * tw) * R2 * t);
        c.closePath(); c.fill();
      }
    }
    if (sk.land) {
      for (const [x, y, s, sub] of PAT.land) {
        c.fillStyle = sk.land[s > 0.3 ? 0 : 1];
        c.beginPath(); c.arc(x * r, y * r, s * r * 0.7, 0, Math.PI * 2); c.fill();
        for (const [dx, dy, rr] of sub) { c.beginPath(); c.arc((x + dx) * r, (y + dy) * r, rr * r, 0, Math.PI * 2); c.fill(); }
      }
      c.fillStyle = 'rgba(255,255,255,0.55)';
      for (const [x, y, w] of [[-0.2, -0.62, 0.5], [0.35, 0.02, 0.4], [-0.5, 0.18, 0.3]]) { c.beginPath(); c.ellipse(x * r, y * r, w * r, r * 0.07, -0.2, 0, Math.PI * 2); c.fill(); }
    }
    if (sk.craters) for (const [x, y, s] of PAT.craters) {
      c.fillStyle = 'rgba(80,80,74,0.32)'; c.beginPath(); c.arc(x * r, y * r, s * r, 0, Math.PI * 2); c.fill();
      c.fillStyle = 'rgba(255,255,250,0.28)'; c.beginPath(); c.arc((x + s * 0.18) * r, (y + s * 0.22) * r, s * r * 0.78, 0, Math.PI * 2); c.fill();
      c.fillStyle = 'rgba(96,96,90,0.3)'; c.beginPath(); c.arc((x - s * 0.08) * r, (y - s * 0.1) * r, s * r * 0.7, 0, Math.PI * 2); c.fill();
    }
    if (sk.eight) {
      c.fillStyle = '#f7f7f4'; c.beginPath(); c.arc(r * 0.16, -r * 0.1, r * 0.42, 0, Math.PI * 2); c.fill();
      const t8 = textSprite('8', 800, 48, FONT_ROUND, '#0d0f14');
      drawText(c, t8, r * 0.16, -r * 0.07, 48 / (r * 0.56));
    }
    if (sk.facets) { // a cut gem: a table in the middle, facets out to the edge
      const I = [], O = [];
      for (let k = 0; k < 8; k++) { const a = k / 8 * Math.PI * 2, b = (k + 0.5) / 8 * Math.PI * 2; I.push([Math.cos(a) * r * 0.44, Math.sin(a) * r * 0.44]); O.push([Math.cos(b) * r * 1.08, Math.sin(b) * r * 1.08]); }
      const tri = (p, q, s, col) => { c.fillStyle = col; c.beginPath(); c.moveTo(p[0], p[1]); c.lineTo(q[0], q[1]); c.lineTo(s[0], s[1]); c.closePath(); c.fill(); };
      for (let k = 0; k < 8; k++) {
        tri(I[k], O[k], I[(k + 1) % 8], 'rgba(255,255,255,' + [0.42, 0.08, 0.3, 0.04, 0.36, 0.12, 0.22, 0.06][k] + ')');
        tri(O[k], I[(k + 1) % 8], O[(k + 1) % 8], 'rgba(30,90,150,' + [0.12, 0.3, 0.06, 0.24, 0.1, 0.34, 0.08, 0.2][k] + ')');
      }
      c.fillStyle = 'rgba(255,255,255,0.22)'; c.beginPath(); I.forEach(([x, y], k) => (k ? c.lineTo(x, y) : c.moveTo(x, y))); c.closePath(); c.fill();
      c.strokeStyle = 'rgba(255,255,255,0.4)'; c.lineWidth = r * 0.03; c.stroke();
    }
    if (sk.stars) { c.fillStyle = 'rgba(255,255,255,0.9)'; for (const [x, y, s] of STARS) { c.beginPath(); c.arc(x * r, y * r, s * r, 0, Math.PI * 2); c.fill(); } }
    const seams = (w, col) => {
      c.strokeStyle = col; c.lineWidth = w; c.lineCap = 'round';
      c.beginPath(); c.moveTo(-r, 0); c.quadraticCurveTo(0, r * 0.08, r, 0); c.stroke();
      c.beginPath(); c.moveTo(0, -r); c.lineTo(0, r); c.stroke();
      c.beginPath(); c.arc(-r * 1.34, 0, r * 1.02, -0.88, 0.88); c.stroke();
      c.beginPath(); c.arc(r * 1.34, 0, r * 1.02, Math.PI - 0.88, Math.PI + 0.88); c.stroke();
    };
    if (sk.glow) { c.globalAlpha = 0.32; seams(r * 0.32, sk.glow); c.globalAlpha = 1; } // soft glow without shadowBlur
    if (sk.seam) seams(r * 0.085, sk.seam);
    c.restore();
    if (sk.land) { // a thin bright atmosphere round the planet
      c.fillStyle = GR.air; c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill();
    }
    if (sk.rim) { c.strokeStyle = sk.rim; c.lineWidth = r * 0.07; c.beginPath(); c.arc(0, 0, r - r * 0.04, Math.PI * 0.62, Math.PI * 1.08); c.stroke(); }
    c.fillStyle = GR.hl; c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill();
    // a faint violet bounce light along the underside, from the haze over the court
    c.strokeStyle = 'rgba(170,110,255,0.38)'; c.lineWidth = r * 0.09;
    c.beginPath(); c.arc(0, 0, r - r * 0.05, Math.PI * 0.12, Math.PI * 0.88); c.stroke();
  }
  // Wing outlines, all in the same span (s = the wing's size) so every shape stays short and close to the ball.
  function wingPath(c, s, shape) {
    c.beginPath();
    if (shape === 'bat') { // a membrane between finger bones, scalloped between the tips
      c.moveTo(0.04 * s, -0.12 * s);
      c.bezierCurveTo(-0.12 * s, -0.62 * s, -0.56 * s, -1.0 * s, -1.06 * s, -0.9 * s);
      c.quadraticCurveTo(-0.8 * s, -0.72 * s, -0.95 * s, -0.46 * s);
      c.quadraticCurveTo(-0.7 * s, -0.42 * s, -0.66 * s, -0.17 * s);
      c.quadraticCurveTo(-0.34 * s, -0.2 * s, 0.04 * s, 0.06 * s);
      c.quadraticCurveTo(0.12 * s, -0.03 * s, 0.04 * s, -0.12 * s);
    } else if (shape === 'bfly') { // a big upper lobe and a small lower one
      c.moveTo(0.03 * s, -0.1 * s);
      c.bezierCurveTo(-0.1 * s, -0.74 * s, -0.8 * s, -1.1 * s, -1.03 * s, -0.8 * s);
      c.bezierCurveTo(-1.14 * s, -0.6 * s, -0.86 * s, -0.37 * s, -0.52 * s, -0.27 * s);
      c.bezierCurveTo(-0.8 * s, -0.2 * s, -0.8 * s, 0.05 * s, -0.55 * s, 0.09 * s);
      c.bezierCurveTo(-0.32 * s, 0.13 * s, -0.1 * s, 0.07 * s, 0.03 * s, -0.1 * s);
    } else if (shape === 'mech') { // plates with straight edges
      c.moveTo(0.07 * s, -0.1 * s); c.lineTo(-0.18 * s, -0.64 * s); c.lineTo(-1.0 * s, -0.94 * s); c.lineTo(-0.9 * s, -0.66 * s);
      c.lineTo(-0.74 * s, -0.6 * s); c.lineTo(-0.72 * s, -0.4 * s); c.lineTo(-0.54 * s, -0.35 * s); c.lineTo(-0.5 * s, -0.15 * s);
      c.lineTo(-0.28 * s, -0.08 * s); c.lineTo(0.07 * s, 0.06 * s);
    } else { // feathers
      c.moveTo(0.04 * s, -0.12 * s);
      c.bezierCurveTo(-0.1 * s, -0.66 * s, -0.62 * s, -1.02 * s, -1.02 * s, -0.86 * s);
      c.quadraticCurveTo(-1.1 * s, -0.66 * s, -0.88 * s, -0.6 * s);
      c.quadraticCurveTo(-0.98 * s, -0.42 * s, -0.74 * s, -0.38 * s);
      c.quadraticCurveTo(-0.82 * s, -0.2 * s, -0.56 * s, -0.18 * s);
      c.quadraticCurveTo(-0.6 * s, -0.02 * s, -0.34 * s, -0.02 * s);
      c.quadraticCurveTo(-0.14 * s, 0.1 * s, 0.04 * s, 0.06 * s);
      c.quadraticCurveTo(0.12 * s, -0.03 * s, 0.04 * s, -0.12 * s);
    }
    c.closePath();
  }
  function wingDetail(c, s, wg, far) {
    const sh = wg.shape;
    c.strokeStyle = far ? 'rgba(20,24,36,0.25)' : wg.vein; c.lineCap = 'round'; c.lineJoin = 'round';
    if (sh === 'bat') {
      c.lineWidth = 1.1; c.beginPath();
      c.moveTo(0.02 * s, -0.08 * s); c.lineTo(-0.42 * s, -0.66 * s);
      for (const [tx, ty] of [[-1.06, -0.9], [-0.95, -0.46], [-0.66, -0.17]]) { c.moveTo(-0.42 * s, -0.66 * s); c.lineTo(tx * s, ty * s); }
      c.stroke();
    } else if (sh === 'bfly') {
      c.lineWidth = 0.8; c.beginPath();
      for (const [tx, ty] of [[-0.95, -0.86], [-1.0, -0.6], [-0.7, -0.33], [-0.68, 0.0]]) { c.moveTo(0, -0.06 * s); c.quadraticCurveTo(tx * 0.45 * s, ty * 0.6 * s, tx * s, ty * s); }
      c.stroke();
      if (!far && wg.spots) { c.fillStyle = wg.spots; for (const [x, y, rr] of [[-0.84, -0.74, 0.075], [-0.66, -0.86, 0.05], [-0.62, -0.02, 0.05]]) { c.beginPath(); c.arc(x * s, y * s, rr * s, 0, Math.PI * 2); c.fill(); } }
    } else if (sh === 'mech') {
      c.lineWidth = 0.9; c.beginPath();
      c.moveTo(-0.4 * s, -0.72 * s); c.lineTo(-0.36 * s, -0.12 * s); c.moveTo(-0.68 * s, -0.83 * s); c.lineTo(-0.63 * s, -0.37 * s);
      c.stroke();
      if (!far && wg.rivets) { c.fillStyle = 'rgba(255,255,255,0.55)'; for (const [x, y] of [[-0.12, -0.55], [-0.3, -0.66], [-0.52, -0.74], [-0.76, -0.84]]) { c.beginPath(); c.arc(x * s, y * s, 0.028 * s, 0, Math.PI * 2); c.fill(); } }
    } else {
      c.lineWidth = 0.8;
      for (const [tx, ty] of [[-0.88, -0.6], [-0.74, -0.38], [-0.56, -0.18]]) { c.beginPath(); c.moveTo(-0.12 * s, -0.14 * s); c.quadraticCurveTo((tx * 0.5 - 0.06) * s, (ty * 0.5 - 0.16) * s, tx * s, ty * s); c.stroke(); }
    }
  }
  // lit: the rings' light on the wing (drawBall's WLIT), laid inside the wing's own outline, so its size never changes
  function drawWing(c, r, flap, far, wg, lit) {
    wg = wg || eqWing();
    const s = r * (far ? 1.2 : 1.35), sh = wg.shape; // short, compact wings
    const fold = 1 - clamp(-flap, 0, 1) * 0.22; // foreshortened on the downstroke
    c.save();
    c.rotate(flap); c.scale(1, fold);
    if (!far) { c.save(); c.translate(1.2, 2.2); wingPath(c, s, sh); c.fillStyle = 'rgba(0,0,0,0.28)'; c.fill(); c.restore(); }
    wingPath(c, s, sh);
    const key = far ? '_gf' : '_gn', mine = c === cx && r === RV;
    let g = mine && wg[key];
    if (!g) {
      g = c.createLinearGradient(-0.2 * s, -0.95 * s, -0.55 * s, 0.05 * s);
      if (far) { g.addColorStop(0, wg.far[0]); g.addColorStop(1, wg.far[1]); }
      else { g.addColorStop(0, wg.near[0]); g.addColorStop(0.55, wg.near[1]); g.addColorStop(1, wg.near[2]); }
      if (mine) wg[key] = g;
    }
    c.fillStyle = g; c.fill();
    c.save(); c.clip();
    c.beginPath();
    c.moveTo(0.1 * s, -0.2 * s);
    c.bezierCurveTo(-0.2 * s, -0.36 * s, -0.55 * s, -0.56 * s, -0.86 * s, -0.66 * s);
    c.lineTo(-1.2 * s, -1.2 * s); c.lineTo(0.3 * s, -1.2 * s); c.closePath();
    c.fillStyle = far ? 'rgba(255,255,255,0.12)' : wg.hi; c.fill();
    wingDetail(c, s, wg, far);
    c.restore();
    if (lit && lit.a > 0.004) { // drawn in the ball's frame (lit.m), so the light comes from the ring, whatever the wing's angle
      c.save(); wingPath(c, s, sh); c.clip(); c.setTransform(lit.m);
      // laid over, not added: pale feathers added to would stay white, and in a ring's light they take its colour
      softGlow(c, lit.x, lit.y, lit.rr, lit.rr, lit.col, lit.a * (far ? 0.4 : 0.6), 0);
      c.restore();
    }
    wingPath(c, s, sh);
    c.strokeStyle = far ? wg.farEdge : wg.edge; c.lineWidth = 0.9; c.lineJoin = 'round'; c.stroke();
    if (wg.glow && !far) { // a soft light along the edge, without shadowBlur
      c.globalCompositeOperation = 'lighter'; c.strokeStyle = 'rgba(' + wg.glow + ',0.28)'; c.lineWidth = 3.2; c.stroke();
      c.globalCompositeOperation = 'source-over';
    }
    c.restore();
  }
  const WLIT = { m: null, x: 0, y: 0, rr: 0, col: '', a: 0 };
  const FLASH_REACH = 300; // how far a phone flash in the stands lights the ball
  function drawBall(c, x, y) {
    const r = RV;
    const glide = clamp(ball.vy / 900, -0.4, 0.6) * 0.45;
    const sag = ball.rest > 0 ? ball.rest * ball.rest * (3 - 2 * ball.rest) : 0;
    const a = clamp(ball.flap, -0.95, 0.6) + glide - 0.5 * sag;
    // impact squash flattens the ball against the rim, anchored at the contact point so the
    // contact stays exact; otherwise a small takeoff stretch after each flap
    const q = ball.sq > 0.002 ? ball.sq : 0, nx = ball.sqX, ny = ball.sqY;
    c.save(); c.translate(x - nx * r * q, y - ny * r * q);
    // the wings catch the same light of the rings nearby as the ball does (ballLight): its glow, from the same side,
    // a little wider, so a feather reaching toward a ring is lit and a swish washes the wings too
    const wl = BLIT.a > 0.004 && !ball.hidden ? WLIT : null;
    if (wl) { wl.m = c.getTransform(); wl.x = BLIT.x * r * 0.95; wl.y = BLIT.y * r * 0.95; wl.rr = r * 2.1; wl.col = BLIT.col; wl.a = Math.min(0.42, BLIT.a); }
    if (ball.fire > 0.01) drawFlame(c, r, ball.fire, ball.nova, view.time);
    const sk = eqBall();
    if (!sk._halo) {
      sk._halo = c.createRadialGradient(0, 0, r * 0.8, 0, 0, r * 1.9);
      sk._halo.addColorStop(0, 'rgba(' + sk.halo + ',0.13)'); sk._halo.addColorStop(1, 'rgba(' + sk.halo + ',0)');
    }
    c.fillStyle = sk._halo; c.beginPath(); c.arc(0, 0, r * 1.9, 0, Math.PI * 2); c.fill();
    c.save(); c.rotate(ball.tilt); c.translate(r * 0.18, -r * 0.55); drawWing(c, r, a * 0.9 + 0.08, true, null, wl); c.restore();
    c.save();
    if (q) { const ang = Math.atan2(ny, nx); c.rotate(ang); c.scale(1 - q, 1 + q * 0.5); c.rotate(-ang); }
    else if (ball.st) { const st = clamp(ball.st, -0.06, 0.09); c.scale(1 - st * 0.55, 1 + st); }
    drawBallBody(c, r, ball.rot + ball.tilt);
    if (ball.fire > 0.04) {
      // the leather glows with the heat, hottest on the side the flame streams from
      const Pl = flamePal(ball.nova), f = ball.fire, dl = Math.hypot(ball.fdx, ball.fdy) || 1;
      c.globalCompositeOperation = 'lighter';
      const hg = c.createRadialGradient(ball.fdx / dl * r * 0.55, ball.fdy / dl * r * 0.55, 0, 0, 0, r);
      hg.addColorStop(0, rgba(Pl.inner, 0.5 * f * (0.8 + 0.2 * ball.flick))); hg.addColorStop(0.7, rgba(Pl.mid, 0.16 * f)); hg.addColorStop(1, rgba(Pl.outer, 0.04 * f));
      c.fillStyle = hg; c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.fill();
      c.globalCompositeOperation = 'source-over';
    }
    // the hall's violet haze lights the ball's underside as it drops toward the crowd (a bounce light from below),
    // stronger as the hall lifts with a cheer; laid only inside the ball's outline, so its size never changes
    const low = clamp((y - 300) / (W.FLOOR - BOARD_H - 300), 0, 1);
    if (low > 0.02 && !ball.hidden) {
      c.save(); c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.clip();
      c.globalCompositeOperation = 'lighter';
      softGlow(c, 0, r * 1.05, r * 1.6, r * 1.1, COURT_ART.arena.light, Math.min(0.32, (0.06 + 0.2 * low * low) * (1 + 0.6 * CROWD.e)), 0);
      c.restore();
    }
    if (CROWD.fl.length && !ball.hidden) { // phone flashes in the stands catch the ball for a blink, on the side facing them
      let fs = 0, fx = 0, fy = 0;
      const sh = view.camX * 0.65, base = W.FLOOR - BOARD_H;
      for (const f of CROWD.fl) {
        if (f.d > 0) continue;
        const ex = f.u + sh - x, ey = base + f.y - y, d = Math.hypot(ex, ey) || 1, k = Math.min(1, f.life * 8) * Math.exp(-(d / FLASH_REACH) * (d / FLASH_REACH));
        fs += k; fx += ex / d * k; fy += ey / d * k;
      }
      if (fs > 0.02) {
        const n = Math.hypot(fx, fy) || 1;
        c.save(); c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.clip();
        c.globalCompositeOperation = 'lighter';
        softGlow(c, fx / n * r * 0.95, fy / n * r * 0.95, r * 1.3, r * 1.3, '214,196,255', Math.min(0.45, 0.4 * fs), 0);
        c.restore();
      }
    }
    if (BLIT.a > 0.004) { // the light of the rings nearby, on the side facing them (ballLight)
      c.save(); c.beginPath(); c.arc(0, 0, r, 0, Math.PI * 2); c.clip();
      c.globalCompositeOperation = 'lighter';
      softGlow(c, BLIT.x * r * 0.95, BLIT.y * r * 0.95, r * 1.45, r * 1.45, BLIT.col, Math.min(0.42, BLIT.a), 0);
      c.restore();
    }
    c.restore();
    c.save(); c.rotate(ball.tilt); c.translate(-r * 0.16, -r * 0.42); wingSmear(c, r, a, ball.flapV); drawWing(c, r, a, false, null, wl); c.restore();
    c.restore();
  }
  // A fast wing beat leaves a faint smear: two pale violet copies of the near wing where it was a moment before,
  // so a flap reads as a quick sweep, not a jump between poses. Only while the wing moves fast (a tap's downstroke,
  // a little on the swing back), behind the wing itself; it is the wing's own outline, so nothing grows past it.
  // Not with reduced motion.
  function wingSmear(c, r, a, v) {
    const k = (Math.abs(v) - 5) / 15;
    if (REDUCED || k <= 0) return;
    const wg = eqWing(), s = r * 1.35, al = Math.min(1, k);
    for (let i = 2; i >= 1; i--) {
      const ang = clamp(a - v * 0.013 * i, -1.3, 0.9), fold = 1 - clamp(-ang, 0, 1) * 0.22;
      c.save(); c.rotate(ang); c.scale(1, fold);
      wingPath(c, s, wg.shape);
      c.fillStyle = 'rgba(214,200,255,' + (al * (i === 1 ? 0.2 : 0.1)).toFixed(3) + ')'; c.fill();
      c.restore();
    }
  }


  // ---------------------------------------------------------------- the flame
  // Fire is burning gas, so the flame is drawn as gas. Five tongues leave the back of the ball, and each sheds a
  // parcel of burning gas every few milliseconds. A parcel leaves with most of the ball's speed, slows to the
  // still air, rises faster and faster as hot gas does, is stirred by the air and burns out. Each tongue is a
  // ribbon drawn through its parcels, widest near the ball and burning down to a point. Because the gas stays
  // roughly where it was while the ball flies on, the flame trails the ball's real path: it bends behind a
  // flap, sweeps up as the ball falls and stands up when it slows. Each tongue breathes on its own, so it swells,
  // thins and flickers, and when one thins to nothing at the ball, the part already out breaks away and burns
  // off as a separate lick. Layers run from the edge colour in to a white-hot core.
  const NZ = new Float32Array(256);
  for (let i = 0; i < 256; i++) NZ[i] = Math.random() * 2 - 1;
  function noise1(x) { // smooth 1D noise, about -1..1
    const i = Math.floor(x), f = x - i, u = f * f * (3 - 2 * f), a = NZ[i & 255];
    return a + (NZ[(i + 1) & 255] - a) * u;
  }
  // tongues: [angle from the way the flame streams, size, seed]
  const FLAME_T = [[-1.2, 0.62, 3.1], [-0.6, 0.86, 7.7], [0, 1, 1.3], [0.6, 0.86, 5.9], [1.2, 0.62, 9.4]];
  const flame = { T: FLAME_T.map(([ang, size, seed]) => ({ ang, size, seed, acc: 0, pts: [] })), dx: 0, dy: -1 };
  const F_STEP = 1 / 80; // each tongue sheds a parcel every 12.5 ms
  const PARCELS = []; // spent parcels of gas, reused so the flame makes no garbage
  function breath(T, t) { // how much gas a tongue gives off right now; at 0 it pinches off
    const calm = REDUCED ? 0.35 : 1;
    return clamp(0.64 + calm * (0.7 * noise1(t * 4.4 + T.seed * 5) + 0.12 * noise1(t * 13 + T.seed)), 0, 1.25);
  }
  const EM = { x: 0, y: 0, nx: 0, ny: 0 };
  function emitter(T) { // where a tongue leaves the ball (relative to its centre) and the way it points
    const a = Math.atan2(ball.fdy, ball.fdx) + T.ang + (REDUCED ? 0 : 0.16 * noise1(view.time * 2.2 + T.seed * 3));
    EM.nx = Math.cos(a); EM.ny = Math.sin(a); EM.x = EM.nx * RV * 0.8; EM.y = EM.ny * RV * 0.8;
    return EM;
  }
  function updateFlame(dt) {
    // the ball's motion as the flame feels it: vertical motion counts half, so a flap or a fall bends the flame
    // without flinging it about. The gas is tracked relative to the ball.
    const evx = ball.vx, evy = ball.vy * 0.5;
    const wx = -evx, wy = -evy - 240, wl = Math.hypot(wx, wy) || 1, kd = 1 - Math.exp(-dt * 12);
    flame.dx += (wx / wl - flame.dx) * kd; flame.dy += (wy / wl - flame.dy) * kd;
    const dl = Math.hypot(flame.dx, flame.dy) || 1;
    ball.fdx = flame.dx / dl; ball.fdy = flame.dy / dl;
    const f = ball.fire, live = f > 0.02 && !ball.hidden, t = view.time, stir0 = REDUCED ? 25 : 80;
    const Lmax2 = Math.pow(RV * (3 + 2.2 * f), 2);                  // and no tongue reaches further than this
    const life = (0.14 + 0.11 * f) * (1 + 0.25 * ball.flare), drag = Math.exp(-dt * 10), lift = 1000 * dt;
    for (const T of flame.T) {
      if (ball.hidden) { for (const p of T.pts) PARCELS.push(p); T.pts.length = 0; }
      for (let i = T.pts.length - 1; i >= 0; i--) {
        const p = T.pts[i], rel = Math.hypot(p.vx - evx, p.vy - evy);
        p.age += dt * (1 + Math.max(0, rel - 260) / 260);             // gas torn away fast burns out sooner
        if (p.age >= p.life || p.x * p.x + p.y * p.y > Lmax2) { PARCELS.push(p); T.pts.splice(i, 1); continue; }
        p.vx *= drag; p.vy = p.vy * drag - lift;                       // slows to the air and rises
        const stir = stir0 * p.age / p.life;                           // older gas is stirred more
        p.x += (p.vx - evx + stir * noise1(p.y * 0.05 + t * 2.3 + T.seed)) * dt;
        p.y += (p.vy - evy + stir * 0.7 * noise1(p.x * 0.05 - t * 2.1 + T.seed * 1.7)) * dt;
      }
      if (!live) { T.acc = 0; continue; }
      T.acc += dt;
      const E2 = emitter(T), push = 110 + 60 * ball.flare, fan = 1 + 0.22 * ball.flare;
      while (T.acc >= F_STEP) {
        T.acc -= F_STEP;
        const a = T.acc, vx0 = evx * 0.5 + E2.nx * push, vy0 = evy * 0.5 + E2.ny * push; // left `a` seconds ago
        const p = PARCELS.pop() || {};
        p.x = E2.x + (vx0 - evx) * a; p.y = E2.y + (vy0 - evy) * a; p.vx = vx0; p.vy = vy0; p.age = a;
        // each parcel's life varies smoothly from one to the next (a random life per parcel made the tip jitter
        // back and forth every frame), and it keeps the fanning it left with, so a flap's fanning flows out
        // along the flame instead of the whole flame widening at once
        p.life = life * (1 + 0.1 * noise1((t - a) * 6 + T.seed * 11)); p.w = breath(T, t - a); p.s = fan;
        T.pts.push(p);
      }
      if (T.pts.length > 48) { for (let i = 0; i < T.pts.length - 48; i++) PARCELS.push(T.pts[i]); T.pts.splice(0, T.pts.length - 48); }
    }
  }
  const FLAME_LAYERS = [ // [ribbon width, ribbon length, colour, alpha, cap front radius, cap half-width]; caps in ball radii
    [1, 1, 'outer', 0.97, 1.12, 1.3],
    [0.74, 0.8, 'mid', 0.97, 1.02, 1.1],
    [0.5, 0.6, 'inner', 0.97, 0.9, 0.92],
    [0.28, 0.4, 'core', 0.92, 0.78, 0.72]
  ];
  // scratch space for the ribbons, allocated once
  const RBX = new Float32Array(66), RBY = new Float32Array(66), RBH = new Float32Array(66), RBW = new Float32Array(66);
  const QX = new Float32Array(68), QY = new Float32Array(68), QH = new Float32Array(68);
  const OLX = new Float32Array(68), OLY = new Float32Array(68), ORX = new Float32Array(68), ORY = new Float32Array(68);
  const prof = (u) => Math.pow(1 - u, 0.62) * (1 + 0.4 * Math.sin(Math.PI * u)); // width along a tongue, root to tip
  // One tongue in one layer: a ribbon through its parcels (relative to the ball), newest first. Where the tongue
  // pinched off (its gas thinned below `cut`), the ribbon breaks, and each part burns as its own lick with a point at
  // both ends instead of hanging on by a thread. `cut` is the same width in every layer, so the hotter, narrower
  // layers break sooner and always sit inside the outer ones.
  function ribbon(c, T, W, ws, ls, rootW, cut) {
    const E2 = emitter(T), pts = T.pts;
    let m = 1, lastU = 0, tipped = false;
    RBX[0] = E2.x; RBY[0] = E2.y; RBW[0] = rootW; RBH[0] = rootW - cut;
    for (let i = pts.length - 1; i >= 0 && m < 64; i--) {
      const p = pts[i], u = p.age / (p.life * ls);
      if (u >= 1) { // the tip burns out between this parcel and the last one
        const k = (1 - lastU) / Math.max(1e-6, u - lastU);
        RBX[m] = RBX[m - 1] + (p.x - RBX[m - 1]) * k; RBY[m] = RBY[m - 1] + (p.y - RBY[m - 1]) * k; RBW[m] = 0; RBH[m] = -cut; m++;
        tipped = true; break;
      }
      const w = W * ws * p.w * p.s * prof(u);
      RBX[m] = p.x; RBY[m] = p.y; RBW[m] = w; RBH[m] = w - cut; m++; lastU = u;
    }
    if (!tipped) { RBW[m - 1] = 0; RBH[m - 1] = -cut; } // the oldest gas is the tip
    // each run of points wider than the cut is one lick; its ends sit where the width crosses the cut
    let i = 0;
    while (i < m) {
      while (i < m && RBH[i] <= 0) i++;
      if (i >= m) break;
      let j = i;
      while (j + 1 < m && RBH[j + 1] > 0) j++;
      let n = 0;
      if (i > 0) { const k = RBH[i - 1] / (RBH[i - 1] - RBH[i]); QX[n] = RBX[i - 1] + (RBX[i] - RBX[i - 1]) * k; QY[n] = RBY[i - 1] + (RBY[i] - RBY[i - 1]) * k; QH[n] = 0; n++; }
      // full width wherever the gas is twice the cut or more, easing to nothing at the break
      let top = 0;
      for (let q = i; q <= j; q++) { const e = Math.min(1, RBH[q] / cut); QX[n] = RBX[q]; QY[n] = RBY[q]; QH[n] = RBW[q] * e * e * (3 - 2 * e); top = Math.max(top, QH[n]); n++; }
      if (j < m - 1) { const k = RBH[j] / (RBH[j] - RBH[j + 1]); QX[n] = RBX[j] + (RBX[j + 1] - RBX[j]) * k; QY[n] = RBY[j] + (RBY[j + 1] - RBY[j]) * k; QH[n] = 0; n++; }
      if (n >= 3 && top > cut * 1.5) lick(c, n); // a needle of gas this thin has burnt out
      i = j + 1;
    }
  }
  // fill the outline of one lick through QX/QY with half-widths QH (a blunt root if QH[0] > 0, else a point)
  function lick(c, n) {
    for (let k = 0; k < n; k++) {
      const a = k > 0 ? k - 1 : 0, b = k < n - 1 ? k + 1 : n - 1;
      let tx = QX[b] - QX[a], ty = QY[b] - QY[a];
      const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
      OLX[k] = QX[k] - ty * QH[k]; OLY[k] = QY[k] + tx * QH[k]; ORX[k] = QX[k] + ty * QH[k]; ORY[k] = QY[k] - tx * QH[k];
    }
    c.beginPath();
    c.moveTo(ORX[0], ORY[0]); c.lineTo(OLX[0], OLY[0]);
    for (let k = 1; k < n - 1; k++) c.quadraticCurveTo(OLX[k], OLY[k], (OLX[k] + OLX[k + 1]) / 2, (OLY[k] + OLY[k + 1]) / 2);
    c.lineTo(QX[n - 1], QY[n - 1]);
    c.lineTo((ORX[n - 2] + QX[n - 1]) / 2, (ORY[n - 2] + QY[n - 1]) / 2);
    for (let k = n - 2; k > 0; k--) c.quadraticCurveTo(ORX[k], ORY[k], (ORX[k] + ORX[k - 1]) / 2, (ORY[k] + ORY[k - 1]) / 2);
    c.closePath(); c.fill();
  }
  function drawFlame(c, r, f, n, t) {
    const P = flamePal(n), dx = ball.fdx, dy = ball.fdy;
    // a soft glow first, flickering with the fire
    c.globalCompositeOperation = 'lighter';
    const gr = r * (2.2 + 1.8 * f);
    softGlow(c, dx * r * 0.75, dy * r * 0.75, gr, gr, P.outer, 0.4 * f * ball.flick, 0.08);
    c.globalCompositeOperation = 'source-over'; c.globalAlpha = 1;
    const g = 0.5 + 0.5 * Math.min(1, f * 1.6), a = Math.min(1, f * 3), ang = Math.atan2(dy, dx), fan = 1 + 0.1 * ball.flare;
    const W = r * (0.5 + 0.32 * f), cut = W * 0.065, rootFan = 1 + 0.22 * ball.flare;
    for (const Ly of FLAME_LAYERS) {
      c.fillStyle = rgba(P[Ly[2]], Ly[3] * a);
      const rf = r * (1 + (Ly[4] - 1) * g), w = (r * Ly[5] * g + r * 0.55 * (1 - g)) * fan;
      c.beginPath(); c.ellipse(0, 0, rf, w, ang, 0, Math.PI * 2); c.fill(); // wraps the front of the ball
      for (const T of flame.T) ribbon(c, T, W * T.size, Ly[0], Ly[1], W * T.size * Ly[0] * breath(T, t) * rootFan, cut);
    }
  }

  const BEHIND = [false, false, false, false, false, true, true, true, true, true, true, true, true, true, false]; // embers, flame licks, smoke, air puffs and trail bits sit behind the ball
  function drawParts(c, behind) {
    for (const p of parts) {
      if (BEHIND[p.kind] !== behind) continue;
      const t = p.life / p.max;
      const add = p.kind === 0 || p.kind === 3 || p.kind === 5 || p.kind === 12 || p.kind === 13 || (p.kind === 6 && p.burst);
      c.globalCompositeOperation = add ? 'lighter' : 'source-over';
      if (p.kind === 0) { c.globalAlpha = t; c.fillStyle = p.color; c.beginPath(); c.arc(p.x, p.y, p.size * (0.5 + t * 0.5), 0, Math.PI * 2); c.fill(); }
      else if (p.kind === 1) { // confetti tumbles as it turns, edge on and face on by turns, and glints as its face meets the light
        const fl = REDUCED ? 0 : (p.fl || 0) + (p.max - p.life) * (p.vf || 0), cf = Math.cos(fl), al = Math.min(1, t * 2);
        c.globalAlpha = al; c.save(); c.translate(p.x, p.y); c.rotate(p.rot); c.scale(1, 0.18 + 0.82 * Math.abs(cf));
        c.fillStyle = p.color; c.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
        const gl = cf > 0.8 ? (cf - 0.8) * 5 : 0;
        if (gl > 0.05) { c.globalAlpha = al * 0.55 * gl * gl; c.fillStyle = '#fff'; c.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2); }
        c.restore();
      }
      else if (p.kind === 3) { // a ripple: it eases out as it spreads (grow) and thins as it fades (lw)
        const e = 1 - t * t, rr = p.size + e * (p.grow || 28);
        c.globalAlpha = t * (p.a || 0.6); c.strokeStyle = p.color; c.lineWidth = (p.lw || 2) * t + 0.5; c.beginPath(); c.ellipse(p.x, p.y, rr, rr * (p.ry || RING_RY), p.rot || 0, 0, Math.PI * 2); c.stroke();
      } else if (p.kind === 12) { // a shaft of light dropping through a ring the ball swished: quick in, slow out
        const e = Math.min(1, (1 - t) * 9) * t;
        softGlow(c, p.x, p.y + p.size * (1.1 + 0.5 * (1 - t)), p.w, p.size * (1.2 + 0.5 * (1 - t)), p.color, (p.a || 0.3) * e, 0.05);
      } else if (p.kind === 13) { // a bloom: a soft flash of light that swells and fades
        const e = 1 - t * t;
        softGlow(c, p.x, p.y, p.size + e * (p.grow || 60), (p.size + e * (p.grow || 60)) * (p.ry || 1), p.color, (p.a || 0.4) * t * t, 0.1);
      }
      else if (p.kind === 15) { // a streamer: a long ribbon that ripples as it turns and drifts down with the confetti
        const age = p.max - p.life, L = p.size, w = REDUCED ? 0 : age * 9;
        c.globalAlpha = Math.min(1, t * 2) * 0.9; c.save(); c.translate(p.x, p.y); c.rotate(p.rot);
        c.strokeStyle = p.color; c.lineWidth = 2.2; c.lineCap = 'round'; c.beginPath();
        for (let k = 0; k <= 10; k++) { const px = -L / 2 + (L * k) / 10, py = Math.sin(k * 0.75 + p.ph + w) * L * 0.13; if (k) c.lineTo(px, py); else c.moveTo(px, py); }
        c.stroke(); c.restore();
      }
      else if (p.kind === 14) { // a feather off the wings: it rocks side to side as it drifts down, like a leaf
        const age = p.max - p.life, rk = Math.sin(age * 5.2 + p.sw), L = p.size * 2.6, Wd = p.size * 0.62;
        c.globalAlpha = Math.min(1, age * 8, t * 2) * 0.8; c.save(); c.translate(p.x + rk * p.size * 1.4, p.y); c.rotate(p.rot + rk * 0.55 + 0.9);
        c.fillStyle = p.color; c.beginPath(); c.moveTo(-L / 2, 0);
        c.quadraticCurveTo(-L * 0.1, -Wd, L / 2, -Wd * 0.15); c.quadraticCurveTo(-L * 0.05, Wd * 0.7, -L / 2, 0); c.fill();
        c.strokeStyle = p.vein; c.lineWidth = Math.max(0.6, p.size * 0.12); c.beginPath(); c.moveTo(-L * 0.62, Wd * 0.08); c.lineTo(L * 0.4, -Wd * 0.18); c.stroke();
        c.restore();
      }
      else if (p.kind === 4) {
        c.globalAlpha = Math.min(1, t * 2); c.save(); c.translate(p.x, p.y); c.scale(Math.cos(p.rot), 1);
        c.fillStyle = p.color; c.beginPath(); c.arc(0, 0, p.size, 0, Math.PI * 2); c.fill();
        c.fillStyle = 'rgba(255,255,255,0.35)'; c.beginPath(); c.arc(-p.size * 0.25, -p.size * 0.3, p.size * 0.35, 0, Math.PI * 2); c.fill();
        c.restore();
      } else if (p.kind === 5) { c.globalAlpha = Math.min(1, t * 1.6, (1 - t) * 12) * 0.9; c.fillStyle = p.color; c.beginPath(); c.arc(p.x, p.y, p.size * (0.4 + t * 0.6), 0, Math.PI * 2); c.fill(); }
      else if (p.kind === 6) {
        // a lick of flame breaking away: it swells in, curls as it rises, cools from the flame's hot colours
        // to its edge colour and burns down to nothing. Two layers, like the flame: its edge, then a hotter middle.
        const e = Math.min(1, (1 - t) / 0.2), grow = e * e * (3 - 2 * e);
        const sz = p.size * (0.45 + 0.55 * grow) * (0.4 + 0.6 * t), a = grow * Math.min(1, t * 3);
        if (a < 0.01) continue;
        const L = sz * 2.4, Wd = sz * 0.62, bend = Math.sin(p.life * 18 + (p.sw || 0) * 6) * sz * 0.45;
        c.save(); c.translate(p.x, p.y); c.rotate(Math.atan2(p.vy, p.vx));
        for (let k = 0; k < 2; k++) {
          const q = k ? 0.55 : 1;
          c.globalAlpha = 1; c.fillStyle = lickRgba(p.n, k ? Math.min(1, t + 0.45) : t, a * (k ? 0.9 : 0.85));
          c.beginPath(); c.moveTo(-L * 0.3 * q, 0);
          c.quadraticCurveTo(-L * 0.1 * q, -Wd * q, L * 0.25 * q, -Wd * 0.5 * q + bend * 0.5);
          c.quadraticCurveTo(L * 0.5 * q, -Wd * 0.12 * q + bend, L * 0.72 * q, bend);
          c.quadraticCurveTo(L * 0.45 * q, Wd * 0.3 * q + bend * 0.7, L * 0.15 * q, Wd * 0.62 * q);
          c.quadraticCurveTo(-L * 0.14 * q, Wd * 0.7 * q, -L * 0.3 * q, 0);
          c.fill();
        }
        c.restore();
      } else if (p.kind === 7) {
        const sz = p.size * (1.7 - 0.7 * t), e = Math.min(1, (1 - t) / 0.15);
        c.globalAlpha = 0.55 * t * e * e * (3 - 2 * e); c.drawImage(smokeSprite(), p.x - sz, p.y - sz, sz * 2, sz * 2);
      } else if (p.kind === 8) { // an air puff from a flap, lit faintly violet by the hall (light added, not a grey line:
        // a pale lavender added at this strength read as grey on the dark court, so it takes the rings' own violet, a touch lighter)
        const rr = p.size * (1.8 - 0.8 * t);
        c.globalCompositeOperation = 'lighter';
        c.globalAlpha = 0.34 * t * Math.min(1, (1 - t) * 6); c.strokeStyle = '#b48aff'; c.lineWidth = 0.6 + 1.8 * t; c.lineCap = 'round';
        c.beginPath(); c.arc(p.x, p.y - rr * 0.7, rr, Math.PI * 0.2, Math.PI * 0.8); c.stroke();
      } else if (p.kind === 9) { // a twinkle: a four-point star
        const sz = p.size * (0.4 + 0.6 * Math.sin(t * Math.PI)), q = sz * 0.28;
        c.globalCompositeOperation = 'lighter'; c.globalAlpha = Math.min(1, t * 1.8) * (0.75 + 0.25 * Math.sin(p.life * 40));
        c.fillStyle = p.color; c.save(); c.translate(p.x, p.y); c.rotate(p.rot);
        c.beginPath(); c.moveTo(0, -sz); c.lineTo(q, -q); c.lineTo(sz, 0); c.lineTo(q, q); c.lineTo(0, sz); c.lineTo(-q, q); c.lineTo(-sz, 0); c.lineTo(-q, -q); c.closePath(); c.fill(); c.restore();
      } else if (p.kind === 10) { // a bubble
        const rr = p.size * (0.7 + 0.3 * (1 - t));
        c.globalAlpha = Math.min(1, t * 2) * 0.7; c.strokeStyle = p.color; c.lineWidth = 0.9;
        c.beginPath(); c.arc(p.x, p.y, rr, 0, Math.PI * 2); c.stroke();
        c.fillStyle = 'rgba(255,255,255,0.7)'; c.beginPath(); c.arc(p.x - rr * 0.35, p.y - rr * 0.35, rr * 0.22, 0, Math.PI * 2); c.fill();
      } else if (p.kind === 11) { // a pixel
        const sz = p.size * (0.5 + 0.5 * t);
        c.globalAlpha = Math.min(1, t * 1.6); c.fillStyle = p.color; c.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
      }
    }
    c.globalAlpha = 1; c.globalCompositeOperation = 'source-over';
  }
  // Ring labels start fully in view, then drift back at a quarter of the court's speed, so they stay
  // readable with the ball sitting near the left edge. They fade while the ball flies through them.
  function drawTexts(c, dt) {
    const wl = view.wl != null ? view.wl : view.camX, wr = view.wr != null ? view.wr : view.camX + VIEW_W;
    const K = scale * dpr; // device pixels per world unit at full zoom: the sprites are drawn at that size
    for (const t of texts) {
      const k = t.life / t.max;
      // in: fade and settle from a touch larger, eased; out: fade over the last 40%
      const kin = clamp((1 - k) / 0.2, 0, 1), a = Math.min(kin * kin * (3 - 2 * kin), Math.min(1, k * 2.5));
      const s = 1 + 0.24 * Math.pow(1 - clamp((1 - k) / 0.15, 0, 1), 2);
      const sp = t.sp || (t.sp = textSprite(t.text, 700, t.size * 1.25 * K, FONT_DISPLAY, t.color, 'rgba(4,2,10,0.9)')); // 1.25: room for the pop; the halo keeps it readable over the beam and a ring's glow
      const half = sp.tw * s / (1.25 * K) / 2 + 8; // includes the pop, as when the label was measured in its font
      if (t.cx == null) t.x = clamp(t.x, wl + half, wr - half);
      else t.x += (view.camX - t.cx) * 0.75;
      t.cx = view.camX;
      t.x = clamp(t.x, wl + half, wr - half);
      if (view.wt != null) t.y = Math.max(t.y, view.wt + t.size * 0.9 + 4); // never behind the HUD
      const bx = view.drawX, by = view.drawY, r = RV + 4;
      const onBall = bx != null && !ball.hidden && Math.abs(bx - t.x) < half + r && by > t.y - t.size - r && by < t.y + 18 + r;
      t.dim = lerp(t.dim == null ? 1 : t.dim, onBall ? 0.28 : 1, 1 - Math.exp(-dt * 16));
      // a faint light under a swish's label, in its ring's colour
      if (t.glow) { c.globalCompositeOperation = 'lighter'; softGlow(c, t.x, t.y - t.size * 0.36, half * 0.95, t.size * 0.85, t.glow, 0.13 * clamp(a, 0, 1) * t.dim, 0); c.globalCompositeOperation = 'source-over'; }
      c.globalAlpha = clamp(a, 0, 1) * t.dim;
      drawText(c, sp, t.x, t.y - t.size * 0.36, 1.25 * K, s); // the sprite is centred on the text's middle, not its baseline
      if (t.sub) {
        const ss = t.ss || (t.ss = textSprite(t.sub, 700, 12 * K, FONT_DISPLAY, 'rgba(20,241,149,0.95)'));
        drawText(c, ss, t.x, t.y + 15 - 4.3, K);
      }
    }
    c.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- input
  function flapInput() {
    Sound.unlock();
    const still = KB && performance.now() - mouseAt > 1500; // flown by keyboard: the pointer steps aside
    if (run.watch && (phase === 'ready' || phase === 'play')) return; // a replay flies itself
    if (phase === 'ready') { beginPlay(); if (still) hideCursor(); return; }
    if (phase === 'play') { pendingTap = true; if (still) hideCursor(); return; }
    if (phase === 'paused') resume();
  }
  cv.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  cv.addEventListener('contextmenu', (e) => e.preventDefault()); // a right click, or a stylus or finger held on the arena, opens no browser menu over the game
  window.addEventListener('pointerdown', (e) => {
    if (e.target.closest && e.target.closest('button, input, .sheet, .card, .panel, a, .scrim, .view, #tabbar')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    flapInput();
  }, { passive: false });
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement && document.activeElement.tagName;
    if (e.code === 'ArrowUp' && phase === 'lobby' && nav.tab === 'play' && !nav.page && tag !== 'INPUT' && !tourOpen() && ui.panel.classList.contains('hide')) {
      e.preventDefault(); $('betUp').click(); // between runs the up arrow raises the bet (in a run it flaps)
    } else if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'KeyW') {
      const onPlayTab = document.activeElement && document.activeElement.id === 'tabPlay' && nav.tab === 'play'; // Space on the open Play tab plays, like the button says
      if (tag === 'INPUT' || (tag === 'BUTTON' && !onPlayTab && phase !== 'play' && phase !== 'ready' && phase !== 'paused')) return;
      if (nav.page) return; // a page is open: Space scrolls it, and nothing starts or resumes behind it
      if (tourOpen()) { e.preventDefault(); return; } // the tour is up: nothing starts behind it
      const panelOpen = !ui.panel.classList.contains('hide');
      if (e.code === 'Space' && !panelOpen && !e.repeat) {
        if (phase === 'lobby') { e.preventDefault(); if (nav.tab === 'play') startRun(); return; }
        if (phase === 'over' && armed(ui.res)) { e.preventDefault(); again(); return; }
      }
      e.preventDefault();
      if (!e.repeat) flapInput();
    } else if (phase === 'checkpoint' && tag !== 'BUTTON' && armed(ui.cp) && (e.code === 'KeyC' || e.code === 'Enter') && !e.metaKey && !e.ctrlKey && !e.altKey) { // Ctrl/Cmd+C is a copy, not a cash out
      e.preventDefault();
      if (e.code === 'KeyC') cashOut(); else keepGoing();
    } else if (e.code === 'KeyM' && tag !== 'INPUT' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.repeat) return; // a held M flips the sound once, not on every repeat of the key
      toggleSetting('sound');
    } else if (e.code === 'KeyF' && tag !== 'INPUT' && !e.metaKey && !e.ctrlKey && !e.altKey && FS_OK && !e.repeat) {
      toggleFullscreen();
    } else if (lobbyKeys(e, tag)) {
      e.preventDefault();
    } else if (e.code === 'KeyP' && tag !== 'INPUT' && !e.metaKey && !e.ctrlKey && !e.altKey && (phase === 'play' || phase === 'paused') && !nav.page) {
      if (phase === 'play') pause(); else resume();
    } else if (e.code === 'Escape') {
      if (tourOpen()) closeTour();
      else if (!ui.panel.classList.contains('hide')) closePanel();
      else if (nav.page) closePage();
      else if (phase === 'play') pause();
      else if (phase === 'paused') resume();
      else if (phase === 'lobby' && nav.tab === 'locker') setTab('profile');
      else if (phase === 'lobby' && nav.tab !== 'play') setTab('play');
    }
  });
  // Between runs, a keyboard does what the pointer does: 1 to 4 open the tabs in the sidebar's order; on Play, left and right pick
  // the mode and up and down step the bet. (In a run the up arrow flaps, so these only work in the lobby.)
  function lobbyKeys(e, tag) {
    if (phase !== 'lobby' || tag === 'INPUT' || e.metaKey || e.ctrlKey || e.altKey || tourOpen() || !ui.panel.classList.contains('hide')) return false;
    const tab = TABS[{ Digit1: 0, Digit2: 1, Digit3: 2, Digit4: 3, Numpad1: 0, Numpad2: 1, Numpad3: 2, Numpad4: 3 }[e.code]];
    if (tab) { if (!e.repeat && (nav.page || nav.tab !== tab)) { setTab(tab); Sound.click(); } return true; }
    if (nav.tab !== 'play' || nav.page) return false;
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      const el = $('diff' + clamp(prefs.di + (e.code === 'ArrowRight' ? 1 : -1), 0, E.DIFFS.length - 1));
      if (el && !e.repeat && el.getAttribute('aria-checked') !== 'true') el.click();
      return true;
    }
    if (e.code === 'ArrowDown') { $('betDown').click(); return true; }
    return false;
  }
  // Full screen (F), where the page is allowed to ask for it (an embedded page often isn't: then the key isn't shown)
  const FS_OK = !!(document.fullscreenEnabled && document.documentElement.requestFullscreen);
  document.body.classList.toggle('fs-ok', FS_OK);
  function toggleFullscreen() {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else { const p = document.documentElement.requestFullscreen(); if (p && p.catch) p.catch(() => {}); }
    } catch (e) { /* not allowed here */ }
  }
  // With a mouse, the pointer gets out of the way of a run: it hides after a moment's stillness while the ball is
  // flying, and comes back the moment the mouse moves (the cards need it).
  let mouseAt = 0, cursorTimer = 0;
  const hideCursor = () => { if (KB && phase === 'play') document.body.classList.add('nocursor'); };
  if (KB) window.addEventListener('mousemove', () => {
    mouseAt = performance.now();
    if (document.body.classList.contains('nocursor')) document.body.classList.remove('nocursor');
    clearTimeout(cursorTimer); cursorTimer = setTimeout(hideCursor, 1800);
  }, { passive: true });
  document.addEventListener('visibilitychange', () => { if (document.hidden && (phase === 'play' || resuming)) pause(); }); // the 3-2-1 after Resume too: it would play on unseen
  // On a computer, switching to another window often leaves the tab visible (no visibilitychange), so the ball kept
  // falling behind the other window. Losing focus pauses too (pause() still refuses real SOL runs).
  window.addEventListener('blur', () => { if (phase === 'play' || resuming) pause(); });
  // Resuming counts in 3-2-1, so the ball doesn't drop the moment you tap (faster levels leave little slack)
  let resumeTimer = 0, resuming = false;
  // Real SOL can't be paused: a pause is time to study the rings, and the server voids a level handed in much later
  // than it takes to fly (slow motion is how a modified page would cheat). Demo and practice runs still pause.
  const noPause = () => bank.real && !practicing() && run.mode !== 'dunk'; // nothing rides on a free course
  function pause() { if (noPause()) return; clearTimeout(resumeTimer); resuming = false; phase = 'paused'; acc = 0; hidePrompt(); showPause(true); }
  function resume() {
    if (resuming) return;
    showPause(false);
    if (REDUCED) { goPlay(); return; }
    resuming = true;
    let n = 3;
    const tick = () => {
      if (phase !== 'paused') { resuming = false; return; }
      if (n === 0) { resuming = false; goPlay(); return; }
      showPrompt(String(n), 'Get ready'); Sound.click(); n--;
      resumeTimer = setTimeout(tick, 380);
    };
    tick();
  }
  function goPlay() { hidePrompt(); showPause(false); phase = 'play'; acc = 0; last = performance.now(); }
  ['gesturestart', 'dblclick'].forEach((n) => document.addEventListener(n, (e) => e.preventDefault()));

  $('cashBtn').addEventListener('click', cashOut);
  $('goBtn').addEventListener('click', keepGoing);
  const again = () => { if ($('againBtn').hidden) return; show(ui.res, false); // hidden: that special is cleared or the pot is closing, so only Change bet is left
    if (run.mode === 'special') startSpecial(run.slot); else if (run.mode === 'duel') startDuel(); else if (run.mode === 'pot') startPot(); else if (run.mode === 'dunk') startDunk(run.dk.beat, run.dk.from ? (run.dk.from.hard ? 'hard' : run.dk.from.gap ? 'gap' : true) : false, run.dk.pace, run.dk.sw, run.dk.watch ? (run.dk.watch.gold ? 'gold' : true) : false, run.dk.yday); else if (practicing()) { if (canRetry()) retryPractice(); else if (run.drill) startDrill(run.drill, run.drillAt); else if (run.pracAt > 1) startPracticeAt(run.pracAt); else startPractice(); } else startRun(); };
  $('againBtn').addEventListener('click', () => { if (armed(ui.res)) again(); });
  $('pracBtn').addEventListener('click', () => { if (!armed(ui.res)) return; Sound.click(); show(ui.res, false); if (run.mode === 'dunk') startDunk(null, true); else if (recHardOffer) practiceRecLevel(recHardOffer.L); else if (perfOffer) { prefs.di = run.di; startPracticeAt(perfOffer); } else practiceLost(); });
  $('recBtn').addEventListener('click', () => { const fr = run.recOf && run.recOf.friend && friendRec ? friendRec : null; if (!armed(ui.res) || (!fr && !pracRec(run.di))) return; Sound.click(); show(ui.res, false); run.lvlSnap = null; startRecCourse(fr); });
  $('watchBtn').addEventListener('click', () => { if (!armed(ui.res) || !canRetry()) return; Sound.click(); show(ui.res, false); watchAgain(); });
  $('slowBtn').addEventListener('click', () => { if (!armed(ui.res) || !canRetry()) return; Sound.click(); show(ui.res, false); run.slow = !run.slow; retryPractice(false); });
  $('swPracBtn').addEventListener('click', () => { if (!armed(ui.res) || !canRetry()) return; Sound.click(); show(ui.res, false); run.swPrac = !run.swPrac; retryPractice(false); });
  $('guideBtn').addEventListener('click', () => { if (!armed(ui.res)) return; Sound.click(); show(ui.res, false); retryPractice(true); });
  $('newBtn').addEventListener('click', () => { if (!armed(ui.res)) return; Sound.click(); show(ui.res, false); run.lvlSnap = null; if (run.drill) startDrill(run.drill, run.drillAt); else if (run.pracAt > 1) startPracticeAt(run.pracAt); else startPractice(); });
  $('drillBtn').addEventListener('click', () => { const k = $('drillBtn').dataset.k; if (!armed(ui.res) || !DRILL[k]) return; Sound.click(); show(ui.res, false); run.lvlSnap = null; startDrill(k); });
  // Back sums up the practice visit, from a replay's card too: watching a try again ends no visit early
  $('lobbyBtn').addEventListener('click', () => { Sound.click(); const sp = course(), ps = practicing() && !run.drill && run.pracAt === 1 ? sessionSum() : ''; backToLobby(); if (sp) setTab('challenges'); if (ps) toast(ps); });
  $('shareBtn').addEventListener('click', shareRun);
  $('pauseBtn').addEventListener('click', () => { if (phase === 'play') pause(); else if (phase === 'paused') resume(); });

  // ---------------------------------------------------------------- where everything lives
  // Tabs (Play, Missions, Locker, Profile) are the places. Pages push in over the current tab with a back button:
  // How to play, Odds & fairness, Wallet, Trophies and Recent runs. Sheets rise from the bottom only for a task you
  // finish there: entering the pot and editing the player card. Each thing has one home; the level capsule, the
  // balance and the next-mission row are shortcuts to theirs.
  function openPanel(kind) {
    Sound.click();
    const body = $('panelBody'), title = $('panelTitle');
    const map = { card: ['Player card', cardHtml] };
    const [t, fn] = map[kind] || map.card;
    title.textContent = t; body.innerHTML = fn(); body.dataset.kind = kind;
    body.scrollTop = 0;
    ui.scrim.classList.add('show'); show(ui.panel, true); document.body.classList.add('panel-open');
    wirePanel(kind);
    setTimeout(() => $('panelClose').focus({ preventScroll: true }), 30);
  }
  function closePanel() { ui.scrim.classList.remove('show'); show(ui.panel, false); document.body.classList.remove('panel-open'); }
  $('panelClose').addEventListener('click', closePanel);
  ui.scrim.addEventListener('click', () => { if (tourOpen()) closeTour(); else closePanel(); });
  // any [data-page] button opens its page, including ones drawn later (Profile rows, the Odds link, the pause card)
  document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('[data-page]'); if (b && !b.disabled) openPage(b.dataset.page, b.dataset.slot); });
  $('balBtn').addEventListener('click', () => openPage('wallet'));
  // sound and vibration: the mute capsule, the switches on Profile and the ones on the pause card are one setting each
  function syncSettings() {
    $('muteBtn').setAttribute('aria-label', settings.sound ? 'Mute sound' : 'Turn sound on');
    $('muteIcon').innerHTML = settings.sound
      ? '<path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 9.5a4 4 0 0 1 0 5"/><path d="M18.5 7a7.5 7.5 0 0 1 0 10"/>'
      : '<path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="m16 9 5 6M21 9l-5 6"/>';
    document.querySelectorAll('.switch[data-set]').forEach((s) => s.setAttribute('aria-checked', String(!!settings[s.dataset.set])));
  }
  function toggleSetting(k) {
    settings[k] = !settings[k]; saveAll(); syncSettings();
    if (k === 'sound') { Sound.unlock(); Sound.click(); } else buzz(10);
  }
  $('muteBtn').addEventListener('click', () => toggleSetting('sound'));
  document.addEventListener('click', (e) => { const s = e.target.closest && e.target.closest('.switch[data-set]'); if (s) toggleSetting(s.dataset.set); });
  syncSettings();

  // How to play: one quiet row per idea, each with a small original glyph, so it scans at a glance
  const HOW_ICON = {
    medal: '<circle cx="12" cy="15" r="5.6"/><path d="M8.4 3.2 12 9.4l3.6-6.2"/><path d="M12 13v4M10.4 14.2 12 13" opacity=".7"/>',
    tap: '<circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="7" opacity=".55"/><circle cx="12" cy="12" r="10.3" opacity=".22"/>',
    rim: '<ellipse cx="11" cy="15.5" rx="8.5" ry="3"/><circle cx="18" cy="9" r="3.4" fill="currentColor" stroke="none"/>',
    swish: '<ellipse cx="12" cy="16" rx="8.5" ry="3"/><path d="M12 3v11M8.6 10.6 12 14l3.4-3.4"/>',
    fire: '<path d="M12 21.2c-3.7 0-6.2-2.5-6.2-5.8 0-3.5 2.7-5.4 3.7-8.7.9 1.7 2 2.6 2.7 2.6.4-2.3-.2-4.6-1.2-6.7 3.9 1.6 7.2 5.8 7.2 10.5 0 4.3-2.6 8.1-6.2 8.1z"/>',
    flag: '<ellipse cx="12" cy="16.5" rx="8.5" ry="3"/><path d="M12 13.5V3.2l5.4 2.1L12 7.4"/>',
    star: '<path d="m12 3.3 2.6 5.4 5.9.8-4.3 4.1 1.1 5.9-5.3-2.9-5.3 2.9 1.1-5.9-4.3-4.1 5.9-.8z"/>',
    mission: '<rect x="4" y="4" width="16" height="16" rx="4.5"/><path d="m8.4 12.2 2.5 2.5 4.8-5"/>',
    trophy: '<path d="M7.6 3.8h8.8v5.4a4.4 4.4 0 0 1-8.8 0z"/><path d="M7.6 5.6H4.8v1.2a3.3 3.3 0 0 0 3.1 3.3M16.4 5.6h2.8v1.2a3.3 3.3 0 0 1-3.1 3.3M12 13.6v3.6M8.4 20.2h7.2"/>',
    practice: '<circle cx="12" cy="12" r="9"/><path d="M10 8.4v7.2l5.6-3.6z" fill="currentColor"/>',
    back: '<circle cx="12" cy="12" r="8.6"/><path d="M15.8 12H8.4M11.4 8.9 8.3 12l3.1 3.1"/>',
    // the rule rows on the special, duel and pot pages
    clock: '<circle cx="12" cy="12" r="8.6"/><path d="M12 7.2V12l3.3 2.1"/>',
    wall: '<path d="M3.6 20.4h16.8"/><rect x="9.2" y="10.4" width="5.6" height="10" rx="1"/><path d="M4.4 12.2C6 7.6 8.6 5.4 12 5.4s6 2.2 7.6 6.8" opacity=".55"/>',
    cut: '<path d="M6.4 17.6 17.6 6.4"/><circle cx="7.6" cy="7.6" r="2.4"/><circle cx="16.4" cy="16.4" r="2.4"/>',
    rival: '<circle cx="8.4" cy="12" r="4.8"/><circle cx="16.6" cy="12" r="4.8" opacity=".5"/>',
    level: '<path d="M4 19.4h4.6v-4.6h4.6v-4.6h4.6V5.6"/><path d="m15.6 7.6 2.2-2.2 2.2 2.2"/>',
    split: '<circle cx="12" cy="6.2" r="2.8"/><path d="M12 9v4.2M12 13.2l-5.6 5.4M12 13.2l5.6 5.4"/>',
    next: '<path d="M4.6 12h12.6M13 7.6l4.4 4.4-4.4 4.4"/><path d="M20.2 6.4v11.2" opacity=".55"/>',
    dunk: '<rect x="4" y="5" width="16" height="15" rx="3.5"/><path d="M4 9.8h16M8.4 3.2v3.6M15.6 3.2v3.6"/><ellipse cx="12" cy="15" rx="4.2" ry="1.7"/>',
    stake: '<ellipse cx="12" cy="7" rx="6.6" ry="2.6"/><path d="M5.4 7v4.6c0 1.4 3 2.6 6.6 2.6s6.6-1.2 6.6-2.6V7"/><path d="M5.4 11.6v4.8c0 1.4 3 2.6 6.6 2.6s6.6-1.2 6.6-2.6v-4.8" opacity=".55"/>'
  };
  // A page's rules as a card of short rows, each with a glyph, under "How it works" (they were one grey paragraph).
  const rulesHtml = (rows, head = 'How it works') => `${head ? `<div class="sec-h"><h3>${head}</h3></div>` : ''}<div class="rules">${rows.filter(Boolean).map(([ic, t]) => `<div class="rl"><span class="rl-ic"><svg viewBox="0 0 24 24" aria-hidden="true">${HOW_ICON[ic]}</svg></span><p>${t}</p></div>`).join('')}</div>`;
  function howHtml() {
    const row = (icon, tone, title, text) => `<div class="hrow"><span class="hic ${tone}"><svg viewBox="0 0 24 24" aria-hidden="true">${HOW_ICON[icon]}</svg></span><div><h3>${title}</h3><p>${text}</p></div></div>`;
    // one short idea a row; the details live on the pages they belong to
    return (phase === 'lobby' ? `<button class="btn btn-plain how-tour" id="howTour">Take the quick tour</button>` : '') + `<div class="how">` +
      row('tap', 'blue', KB ? 'Press Space to flap' : 'Tap to flap', `Each ${KB ? 'press (or click)' : 'tap'} flaps the ball up. Let it drop down through every ring. Miss a ring or hit the floor and the run is over.`) +
      row('rim', 'red', 'Rims', `Touching the rim is fine: if the ball comes down over the opening, it drops in. Land on the outer half of a rim and it falls off.`) +
      row('swish', 'green', 'Swish', `Go through without touching the rim. A swish pays more than a rim hit, and each swish in a row pays more, up to 5 in a row.`) +
      row('fire', 'heat', 'Fire', `Swish 3 in a row and the ball catches fire. At 5 it burns green. A rim hit puts it out.`) +
      row('flag', 'gold', 'Checkpoints', `Every ${NH} rings, the green ring ends the level. Cash out, or keep going for more.`) +
      row('practice', 'blue', 'Practice', `${KB ? 'Click' : 'Tap'} <b>Practice for free</b> under Play for a run with nothing at stake.`) +
      row('star', 'gold', 'Score and XP', `Rings score points, more for swishes and streaks. Points, missions and trophies earn XP, which unlocks balls, wings and trails. Neither changes what a run pays.`) +
      row('mission', 'purple', 'Missions', `Three at a time, new every day and every week, whatever you bet; finish them for the next round, up to ${MS.ROUNDS}. Their SOL unlocks once you've bet ${nwSol(fmtBet(mview().base.day))} that day or ${nwSol(fmtBet(mview().base.week))} that week, more for later rounds; tap Claim to collect it.`) +
      row('medal', 'gold', 'Trophies', `Fifteen one-time goals. Each adds XP and pays a little SOL: claim it on the Trophies page once your bets cover it.`) +
      row('back', 'green', 'Rakeback', `Each level up pays back ${pctTxt(LV.LOSS)} of what you lost since the last one, net of what you won, plus a little of every bet. The strongest players get ${pctTxt(LV.LOSS_TOP)} of their run losses.`) +
      row('trophy', 'gold', 'Special levels', `Pick a stake and clear every ring to win 2×, 3× or 5× it. A clear brings up a new one; some have walls to fly over, rings on their side, rings that breathe or rings packed close. They open after ${fmtBet(specState && specState.unlock ? specState.unlock.need : SP.UNLOCK * SP.ENTRY)} SOL of regular runs.`) +
      row('rival', 'purple', 'Duel', `Pick a stake and race a rival over the same rings. Whoever gets further takes 1.8× it.`) +
      row('dunk', 'purple', 'Daily Dunk', `A free course for everyone each day, at the top of Challenges. Your first try to reach a ring counts; fly every day for a streak and its rewards.`) +
      row('split', 'green', 'Daily pot', `One course for everyone each day. Fly it as often as you like; your best score counts, and the best three split the pot.`) +
      `</div>`;
  }
  // ---------------------------------------------------------------- the quick tour
  // Three steps for a first-time player (and from How to play): how to fly, why swishes matter, and the checkpoint
  // where you cash out. It ends with a free practice run.
  const TOUR = [
    KB ? { ic: 'tap', t: 'Press Space to fly', x: 'Each press flaps the ball up. A click works too. Let it fall down through every ring.' }
      : { ic: 'tap', t: 'Tap to fly', x: 'Each tap flaps the ball up. Let it fall down through every ring.' },
    { ic: 'swish', t: 'Swish to win more', x: 'Go through clean, without touching the rim. Swishes in a row win more each time.' },
    { ic: 'flag', t: 'Cash out at the green ring', x: 'Every ' + NH + ' rings, take your winnings or keep going for more. Miss a ring and you lose the bet.' }
  ];
  let tourAt = -1;
  const tourOpen = () => tourAt >= 0;
  function showTour(i) {
    const T = TOUR[i], last = i === TOUR.length - 1, nb = $('tourNext');
    tourAt = i;
    $('tourIc').innerHTML = `<svg viewBox="0 0 24 24">${HOW_ICON[T.ic]}</svg>`;
    $('tourTitle').textContent = T.t; $('tourText').textContent = T.x;
    // every step's words stand hidden in the same spot, so the card keeps the tallest step's height and its keys
    // stay under the thumb from step to step (a title that wraps to two lines used to move them down)
    const st = $('tour').querySelector('.tour-stack');
    if (st.children.length === 1) st.insertAdjacentHTML('beforeend', TOUR.map(S =>
      `<div class="tour-sz" aria-hidden="true"><div class="card-title">${esc(S.t)}</div><p class="tour-tx">${esc(S.x)}</p></div>`).join(''));
    document.querySelectorAll('#tour .tour-dots i').forEach((d, k) => d.classList.toggle('on', k <= i));
    nb.textContent = last ? 'Practice for free' : 'Next'; nb.className = 'btn ' + (last ? 'btn-primary' : 'btn-plain');
    $('tourSkip').textContent = last ? 'Not now' : 'Skip';
    ui.scrim.classList.add('show', 'tour'); show($('tour'), true);
    setTimeout(() => $('tour').focus({ preventScroll: true }), 30);
  }
  function closeTour() {
    if (!tourOpen()) return;
    tourAt = -1; prefs.tourSeen = 1; saveAll();
    show($('tour'), false); ui.scrim.classList.remove('show', 'tour');
  }
  $('tourNext').addEventListener('click', () => { Sound.click(); if (tourAt < TOUR.length - 1) showTour(tourAt + 1); else { closeTour(); startPractice(); } });
  $('tourSkip').addEventListener('click', () => { Sound.click(); closeTour(); });
  // locker thumbnails, drawn with the same code as the game
  // Locker pictures, drawn once each and copied after that: the Locker redraws its shelf on every tap (22 pictures,
  // 10 to 25 ms on a phone-sized screen), and a picture only changes with its item (and a trail's with the ball worn)
  const thumbs = new Map();
  function drawThumb(el, t, id) {
    const s = el.width, key = t + '|' + id + '|' + s + '|' + (t === 'trail' ? wear('ball') : '');
    let pic = thumbs.get(key);
    if (!pic) {
      pic = document.createElement('canvas'); pic.width = pic.height = s; paintThumb(pic, t, id);
      if (thumbs.size > 120) thumbs.clear(); // a few dozen items in two sizes; a bound in case the ball worn keeps changing
      thumbs.set(key, pic);
    }
    const g = el.getContext('2d'); g.clearRect(0, 0, s, el.height); g.drawImage(pic, 0, 0);
  }
  function paintThumb(el, t, id) {
    const g = el.getContext('2d'), s = el.width;
    g.clearRect(0, 0, s, s); g.save();
    g.translate(s / 2, s / 2);
    if (t === 'ball') { drawBallBody(g, s * 0.32, 0.45, BALLS[id]); }
    else if (t === 'wing') { const r = s * 0.42; g.translate(r * 0.95, r * 0.92); drawWing(g, r, -0.1, false, WINGS[id]); }
    else if (t === 'trail') thumbTrail(g, s, id);
    g.restore();
  }
  // a trail: the equipped ball flying right, with the trail behind it
  function thumbTrail(g, s, id) {
    const r = s * 0.15, bx = s * 0.2, by = -s * 0.06, x0 = -s * 0.42, rng = E.makeRng('thumb' + id);
    const ribbon = (u0, u1, col, a) => {
      g.beginPath(); g.moveTo(x0, by); g.quadraticCurveTo((x0 + bx) / 2, by + s * 0.1 + (u0 - 0.5) * r * 1.6, bx, by + (u0 - 0.5) * r * 1.9);
      g.lineTo(bx, by + (u1 - 0.5) * r * 1.9); g.quadraticCurveTo((x0 + bx) / 2, by + s * 0.1 + (u1 - 0.5) * r * 1.6, x0, by); g.closePath();
      const gr = g.createLinearGradient(x0, 0, bx, 0); gr.addColorStop(0, 'rgba(' + col + ',0)'); gr.addColorStop(1, 'rgba(' + col + ',' + a + ')');
      g.fillStyle = gr; g.fill();
    };
    if (id === 'classic') ribbon(0, 1, eqFlame().trail, 0.55);
    else if (id === 'comet') { ribbon(0, 1, '150,200,255', 0.55); ribbon(0.28, 0.72, '235,246,255', 0.9); }
    else if (id === 'rainbow') for (let k = 0; k < 6; k++) ribbon(k / 6, (k + 1) / 6 + 0.02, RAINBOW[k], 0.85);
    else if (id === 'aurora') { ribbon(0, 1, '153,69,255', 0.6); ribbon(0.3, 0.7, '20,241,149', 0.9); }
    else if (id !== 'none') for (let i = 0; i < 7; i++) {
      const u = i / 7, x = x0 + (bx - x0) * (0.15 + 0.75 * u), y = by + s * 0.06 * Math.sin(u * 3) + (rng() - 0.5) * r * 1.4, a = 0.3 + 0.7 * u, sz = s * (0.025 + 0.025 * u);
      g.globalAlpha = a;
      if (id === 'sparkle') { const q = sz * 0.3; g.fillStyle = i % 3 ? '#ffffff' : '#ffe08a'; g.beginPath(); g.moveTo(x, y - sz * 1.6); g.lineTo(x + q, y - q); g.lineTo(x + sz * 1.6, y); g.lineTo(x + q, y + q); g.lineTo(x, y + sz * 1.6); g.lineTo(x - q, y + q); g.lineTo(x - sz * 1.6, y); g.lineTo(x - q, y - q); g.closePath(); g.fill(); }
      else if (id === 'bubbles') { g.strokeStyle = '#c4ecff'; g.lineWidth = Math.max(1, s * 0.012); g.beginPath(); g.arc(x, y - s * 0.04, sz * 1.3, 0, Math.PI * 2); g.stroke(); }
      else { g.fillStyle = ['#ffe0a8', '#ffab52', '#f27a1c'][i % 3]; g.fillRect(x - sz, y - sz, sz * 2, sz * 2); }
      g.globalAlpha = 1;
    }
    else { g.strokeStyle = 'rgba(255,255,255,0.22)'; g.lineWidth = Math.max(1, s * 0.014); g.setLineDash([s * 0.03, s * 0.04]); g.beginPath(); g.moveTo(x0 + s * 0.08, by + s * 0.05); g.quadraticCurveTo((x0 + bx) / 2, by + s * 0.1, bx - r * 1.3, by); g.stroke(); g.setLineDash([]); }
    g.save(); g.translate(bx, by); drawBallBody(g, r, 0.4, eqBall()); g.restore();
  }
  // Odds & fairness: what each ring pays on a tier, the total a run has after each level, and how a run can be
  // checked. Opened from the Play sheet it shows the tier you have picked.
  let oddsTier = null;
  // a total's range: "1.02–1.09×", or one value when both ends round the same; a whole cap reads "250×", not "250.0×"
  const fmtTot = (m) => (Number.isInteger(m) && m >= 10 ? m + '×' : fmtMult(m));
  const multRange = (lo, hi) => { const a = fmtTot(lo), b = fmtTot(hi); return a === b ? a : a.slice(0, -1) + '–' + b; };
  function oddsHtml() {
    const di = oddsTier == null ? prefs.di : oddsTier;
    const D = E.DIFFS[di], rows = [];
    let lo = 1, hi = 1, s = 0; // the total after each level: every ring a rim hit, or every ring a swish (the streak carries over)
    for (let L = 1; L <= NL; L++) {
      const pt = PAY.PAYTABLE[di][L - 1];
      for (let i = 0; i < NH; i++) { lo *= E.hoopMultiplier(pt, 'R', 0); s++; hi *= E.hoopMultiplier(pt, 'S', s); }
      lo = Math.min(lo, D.maxWin); hi = Math.min(hi, D.maxWin);
      rows.push(`<tr><td>${L}</td><td class="r">${pt.rim.toFixed(3)}</td><td class="r">${pt.swish[0].toFixed(3)}</td><td class="r">${pt.swish[pt.swish.length - 1].toFixed(3)}</td><td class="r tot">${multRange(lo, Math.min(hi, TOP[di]))}</td></tr>`);
    }
    return `<p class="vsub">Every ring you pass multiplies your bet. A swish multiplies it more than a rim hit, and a swish streak more still.</p>
      <div class="seg odds-seg" id="oddsSeg" role="group" aria-label="Tier">${E.DIFFS.map((d, i) => `<button data-t="${i}" aria-pressed="${i === di}">${d.name}</button>`).join('')}</div>
      <div class="tiles two odds-tiles"><div><b>${TOP[di]}<i>×</i></b><span>Best possible win</span></div><div><b>${Math.round(PAY.AVG_RTP[di][0] * 100)}<i>%</i></b><span>Back at checkpoint 1</span></div></div>
      <div class="tbl"><table><thead><tr><th>Level</th><th class="r">Rim</th><th class="r">Swish</th><th class="r">5+ streak</th><th class="r">Total</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
      <div class="sec-h"><h3>Reading the table</h3></div>
      ${rulesHtml([
        ['rim', '<b>Rim</b>: what one ring multiplies your bet by when the ball touches the rim on that level.'],
        ['swish', '<b>Swish</b>: what a clean swish multiplies it by. Each swish in a row pays a little more.'],
        ['fire', '<b>5+ streak</b>: a swish with five or more in a row, the most one ring pays.'],
        ['level', '<b>Total</b>: what your bet is multiplied by once you clear the level, from every ring a rim hit to every one a swish.'],
        ['star', `An average player who cashes out at the first checkpoint gets back about ${Math.round(PAY.AVG_RTP[di][0] * 100)}% of their bet over time, and less the deeper they go. Skilled players do better.`]], null)}
      <div class="sec-h"><h3>Fairness</h3></div>
      ${fairHtml()}`;
  }
  function fairHtml() {
    const h = stats.history[0];
    const canVerify = h && h.serverSeed && h.seedHash;
    // a pot attempt flies the day's one course, the same for everyone: it has a course seed, not a hidden seed and a hash
    const last = h && !h.seedHash ? `<h3>Your last run</h3><span>${h.kind === 'pot' ? 'A daily pot attempt: the day’s one course, the same for everyone' : 'This run has no seed to check'}</span>${h.serverSeed ? `<span class="mono">course ${h.serverSeed}</span>` : ''}`
      : h ? `<h3>Your last run</h3><span class="mono">hash ${h.seedHash}</span><span class="mono">seed ${h.serverSeed || 'revealed when the run ends'}</span><span class="mono">client ${h.clientSeed} · nonce ${h.nonce}</span>
      ${canVerify ? '<button class="btn btn-plain verify" id="fairVerify">Verify this run</button><div class="verify-out" id="fairOut"></div>' : ''}` : '';
    // signed in to the server: the hash of the seed it holds for the next start, shown before the page picks its own seed,
    // so a player can note it and check it against the next run without trusting this page (security round 680)
    const nextHash = typeof ServerBank !== 'undefined' && ServerBank.token && ServerBank.seeds && ServerBank.seeds.next;
    const next = nextHash ? `<h3>Your next run</h3><span class="mono">hash ${esc(nextHash)}</span><span>The server holds this seed for your next run, special or duel mark, before your page picks its own seed. Note it and it should match the next run’s hash.</span>` : '';
    return rulesHtml([
      ['mission', 'Every ring comes from a seed locked in before you tap' + (nextHash ? ', and before your page picks its own seed' : '') + '. You see its SHA-256 hash first, and the seed when the run ends.'],
      ['level', 'Each level is built from <b>HMAC-SHA256(seed, client seed:nonce:level)</b>; a special level’s ends in <b>:special</b>, a duel’s in <b>:duel</b>.'],
      ['back', 'Every payout is checked by replaying your taps through the same physics.']], null) + (last ? `<div class="prose fair-last">${last}</div>` : '') + (next ? `<div class="prose fair-last">${next}</div>` : '');
  }
  function walletHtml() {
    if (!CFG.serverUrl) {
      const net = stats.returned - stats.wagered, flat = Math.abs(net) < 0.00005;
      return `<div class="sp-prize wl-bal"><span class="k">Demo balance</span><div class="big"><span class="num">${fmtBal(wallet.balance)}</span><span class="unit">SOL</span></div></div>
        <div class="tiles"><div><b>${stats.runs}</b><span>Runs</span></div><div><b${stats.best ? '' : ' class="nil"'}>${stats.best ? fmtMult(stats.best) : '–'}</b><span>Best</span></div><div><b class="${flat ? '' : net > 0 ? 'pos' : 'neg'}">${flat ? '0' : (net > 0 ? '+' : '−') + tileAmt(Math.abs(net))}</b><span>Net SOL</span></div></div>
        ${rulesHtml([
          ['practice', 'You’re playing with demo SOL. Nothing won or lost here is real.'],
          ['next', 'Real SOL play runs through the SOL DUNK server, with Phantom or Solflare.'],
          ['back', `Running low? Start again with ${CFG.demoStart} demo SOL.`]], 'Demo SOL')}
        <button class="btn btn-plain wl-reset" id="resetBal">Reset to ${CFG.demoStart} demo SOL</button>`;
    }
    if (!bank.real || !ServerBank.token) {
      const ws = ServerBank.list(), test = CFG.network !== 'mainnet-beta';
      const note = ServerBank.signedOutWhy ? `<p class="err">${esc(ServerBank.signedOutWhy)}</p>` : '';
      const pick = ws.length
        ? `<div class="group wl-pick">${ws.map((w) => `<button class="btn ${ws.length === 1 ? 'btn-primary' : 'btn-plain'} wl-wallet" data-wallet="${esc(w.id)}">${w.icon && /^data:image\//.test(w.icon) ? `<img class="wl-icon" alt="" src="${esc(w.icon)}">` : ''}<span>${ws.length === 1 ? 'Connect ' + esc(w.name) : esc(w.name)}</span></button>`).join('')}</div>`
        : DunkWallet.isMobile(navigator.userAgent)
          ? `<div class="prose"><p>Open this page in your wallet app to connect.</p></div><div class="group wl-pick">${DunkWallet.deepLinks(location.href).map((l) => `<a class="btn btn-plain wl-wallet" href="${esc(l.href)}" rel="noopener">Open in ${esc(l.name)}</a>`).join('')}</div>`
          : `<div class="prose"><p>No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload this page.</p></div>`;
      return `${note}<div class="prose"><p>Connect a Solana wallet to play with ${test ? 'test SOL on <b>' + esc(CFG.network) + '</b>' : 'real SOL'}. Signing in sends no transaction and costs nothing.</p></div>
        ${pick}<p class="err" id="wErr"></p>`;
    }
    const me = ServerBank.me || {}, net = CFG.network, rows = walletRows();
    // the age and terms tick (TERMS_VERSION on the server): the player ticks both themselves, before a deposit or a bet
    const tm = me.terms, cl = me.closed, ask = !cl && !!(tm && !tm.accepted);
    // closed to play at the player's request (an operator sets it): deposits and bets stop, withdrawals never do
    const closed = cl ? `<div class="sec-h"><h3>Your account is closed to play</h3></div>
      <div class="group wl-open"><div class="row"><span class="k">${cl.until ? `Until ${esc(new Date(cl.until).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }))}, as you asked.` : 'As you asked, with no end date.'} You can still withdraw your balance.</span></div></div>` : '';
    const terms = ask ? `<div class="sec-h"><h3>Before you play</h3></div>
      <div class="group wl-terms"><div class="row"><span class="k" id="tAgeL">I’m ${Number(tm.minAge) || 18} or older</span><button class="switch" role="switch" aria-checked="false" data-tick="age" aria-labelledby="tAgeL"></button></div>
      <div class="row"><span class="k" id="tAccL">I accept the ${tm.url && /^https?:\/\//.test(tm.url) ? `<a href="${esc(tm.url)}" target="_blank" rel="noopener">terms</a>` : 'terms'}</span><button class="switch" role="switch" aria-checked="false" data-tick="accept" aria-labelledby="tAccL"></button></div></div>
      <p class="vsub">Needed before your first deposit or bet. Withdrawals never wait on it.</p>
      <button class="btn btn-plain" id="wTermsOk" disabled>Continue</button><p class="err" id="tErr"></p>` : '';
    return `${closed}${terms}<div class="sp-prize wl-bal"><span class="k">Balance</span><div class="big"><span class="num">${fmtBal(ServerBank.bal)}</span><span class="unit">SOL</span></div></div>
      ${openRunHtml(me.open)}
      <div class="tiles two"><div><b>${ServerBank.address.slice(0, 4)}…${ServerBank.address.slice(-4)}</b><span>${ServerBank.w ? esc(ServerBank.w.name) : 'Wallet'}</span></div><div><b>${esc(net)}</b><span>Network</span></div></div>
      <div class="group"><div class="row"><label class="k" for="wAmt">Amount</label><label class="bet-field"><input id="wAmt" class="bet-input" inputmode="decimal" value="0.1"><span class="unit">SOL</span></label>${ServerBank.bal > 0 ? '<button class="pill wl-max" id="wMax" type="button">Max</button>' : ''}</div></div>
      <div class="actions"><button class="btn btn-plain" id="wWithdraw">Withdraw</button>${cl ? '' : `<button class="btn btn-green" id="wDeposit"${ask ? ' disabled' : ''}>Deposit</button>`}</div>
      <p class="err" id="wErr"></p>
      ${rows.length ? `<div class="sec-h"><h3>Recent</h3></div><ul class="list group wl-hist" id="wlHist">${rows.slice(0, 6).map((r) => r.html).join('')}</ul>` : ''}
      <button class="btn btn-plain wl-out" id="wClaimOpen" aria-expanded="false" aria-controls="wClaimBox">Sent SOL from an exchange?</button>
      <div class="wl-claim" id="wClaimBox" hidden>
        <p class="vsub">SOL sent from an exchange or another wallet arrives under that wallet, not yours. Paste the transaction id from the exchange’s withdrawal details and the team will check it and credit it to you.</p>
        <div class="group"><div class="row"><label class="k" for="wSig">Transaction id</label><input id="wSig" class="wl-sig" autocomplete="off" spellcheck="false" maxlength="100"></div></div>
        <button class="btn btn-plain" id="wClaim">Find my deposit</button><p class="err" id="cErr"></p>
      </div>
      <button class="btn btn-plain wl-out" id="wStatement">Download statement</button>
      <p class="vsub">Every change to your balance, with the date and what it was, as a spreadsheet file.</p>
      <button class="btn btn-plain wl-out" id="wSignOut">Sign out</button>
      <button class="btn btn-plain wl-out" id="wSignOutAll">Sign out on every device</button>`;
  }
  // a run left open when the page was reloaded or closed: at a checkpoint it can be cashed out here; a level that was
  // in flight ends by itself as a miss. Until then nothing else can start, and a withdrawal waits, so it's shown here.
  function openRunHtml(o) {
    if (!o) return '';
    const at = new Date(o.endsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const what = o.kind === 'special' ? 'special level' : o.kind === 'pot' ? 'pot attempt' : o.kind === 'duel' ? 'duel' : 'run';
    const cp = o.kind === 'run' && o.status === 'checkpoint';
    const line = cp ? `At checkpoint ${o.level}, worth ${fmtSol(o.potLamports / 1e9)} SOL. It’s cashed out for you at ${esc(at)} if you leave it.`
      : `A level was in flight when the page closed. It ends by itself at ${esc(at)}, as a miss.`;
    return `<div class="sec-h"><h3>Your last ${what} is still open</h3></div>
      <div class="group wl-open"><div class="row"><span class="k">${line}</span></div></div>
      ${cp ? `<button class="btn btn-green" id="wOpenCash">Cash out ${fmtSol(o.potLamports / 1e9)} SOL</button>` : ''}<p class="err" id="oErr"></p>`;
  }
  // the Wallet page's recent deposits and withdrawals, newest first
  const W_STATUS = { sent: 'Sent', sending: 'On its way', queued: 'Queued', review: 'In review', rejected: 'Returned to balance', failed: 'Returned to balance' };
  function walletRows() {
    const me = ServerBank.me || {}, net = CFG.network, rows = [];
    for (const d of (me.deposits || [])) rows.push({ at: d.at, html: `<li><span>Deposit</span><span><a href="${esc(DunkWallet.explorerTx(d.signature, net))}" target="_blank" rel="noopener">+${fmtSol(d.lamports / 1e9)} SOL</a></span></li>` });
    for (const w of (me.withdrawals || [])) rows.push({ at: w.at, html: `<li><span>Withdrawal · ${esc(W_STATUS[w.status] || w.status)}</span><span>${w.signature ? `<a href="${esc(DunkWallet.explorerTx(w.signature, net))}" target="_blank" rel="noopener">−${fmtSol(w.lamports / 1e9)} SOL</a>` : `−${fmtSol(w.lamports / 1e9)} SOL`}</span></li>` });
    rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return rows;
  }
  // while a withdrawal is on its way, the Wallet page asks the server again now and then and shows where it stands,
  // without a reload and without touching the amount being typed. It stops when the page closes or nothing is in flight.
  const wWatch = { timer: 0, seen: null };
  function watchWithdrawals() {
    clearTimeout(wWatch.timer); wWatch.timer = 0;
    const ws = (ServerBank.me && ServerBank.me.withdrawals) || [];
    if (!wWatch.seen) wWatch.seen = new Map();
    for (const w of ws) if (!wWatch.seen.has(w.id)) wWatch.seen.set(w.id, w.status); // a new withdrawal starts from what it showed
    const live = ws.filter((w) => w.status === 'queued' || w.status === 'sending' || w.status === 'review'), open = ServerBank.me && ServerBank.me.open;
    if (nav.page !== 'wallet' || !ServerBank.token || !(live.length || open)) { wWatch.seen = null; return; }
    // a review waits for a person, so it's asked about less often; an open run, just after it ends by itself
    let wait = live.some((w) => w.status !== 'review') ? 4000 : 30000;
    if (open) wait = Math.min(wait, Math.max(4000, open.endsAt - Date.now() + 3000));
    wWatch.timer = setTimeout(async () => {
      wWatch.timer = 0;
      if (nav.page !== 'wallet' || !ServerBank.token) { wWatch.seen = null; return; }
      if (document.hidden) { watchWithdrawals(); return; }
      try { await ServerBank.refresh(); } catch (e) { watchWithdrawals(); return; }
      if (nav.page !== 'wallet') { wWatch.seen = null; return; }
      const now = (ServerBank.me && ServerBank.me.withdrawals) || [], before = wWatch.seen || new Map();
      let sent = 0, back = 0;
      for (const w of now) {
        const was = before.get(w.id);
        if (was && was !== w.status) { if (w.status === 'sent') sent += w.lamports; if (w.status === 'rejected' || w.status === 'failed') back += w.lamports; }
      }
      wWatch.seen = new Map(now.map((w) => [w.id, w.status]));
      if (open && !(ServerBank.me && ServerBank.me.open)) { renderPage(true); return; } // the open run ended: show the page without it (this starts the watch again)
      const ul = $('wlHist'); if (ul) ul.innerHTML = walletRows().slice(0, 6).map((r) => r.html).join('');
      const num = document.querySelector('.wl-bal .num'); if (num) num.textContent = fmtBal(ServerBank.bal);
      setBalance();
      if (sent) toast(`Withdrawal of ${fmtSol(sent / 1e9)} SOL sent`);
      if (back) toast(`${fmtSol(back / 1e9)} SOL returned to your balance`);
      watchWithdrawals();
    }, wait);
  }
  // trophies: the whole case, earned ones lit
  function trophiesHtml() {
    const got = ACH.filter((a) => profile.ach[a.id]).length, tv = tview(), T = Object.fromEntries(tv.list.map((x) => [x.id, x]));
    const total = ACH.reduce((n, a) => n + a.sol, 0), open = tv.list.filter((x) => x.can).reduce((n, x) => n + x.reward, 0);
    const waits = tv.list.filter((x) => x.earned && !x.claimed && !x.can).map((x) => x.more), next = waits.length ? Math.min(...waits) : 0;
    const more = (m) => fmtBet(Math.ceil(m * 100 - 1e-6) / 100);
    // under each trophy: what it pays, a Claim key once its SOL can be claimed, how much more to bet until then, or what was claimed
    const foot = (a) => {
      const x = T[a.id] || { reward: a.sol };
      if (x.claimed) return `<em class="tx paid">${ICON.check}${fmtBet(x.claimed)} SOL</em>`;
      if (x.can) return `<button class="tro-claim" data-claim="${a.id}" aria-label="Claim ${fmtBet(x.reward)} SOL for ${a.name}">Claim ${fmtBet(x.reward)}</button>`;
      if (!x.earned && profile.ach[a.id]) return `<em class="tx">${ICON.check}Earned</em>`; // earned on this device before the server kept trophies: no SOL
      if (x.earned) return `<em class="tx wait"><b>${fmtBet(x.reward)} SOL</b>Bet ${more(x.more)} more</em>`;
      return `<em class="tx two"><b>+${a.xp} XP</b>${fmtBet(x.reward)} SOL</em>`;
    };
    // how far toward a trophy not won yet, where that can be counted from the records (the rest are one moment)
    const toward = (a) => {
      const t = profile.tot, bestScore = Math.max(0, ...profile.best), g = {
        fire3: [t.rbest, 3], nova5: [t.rbest, 5], streak10: [t.rbest, 10], deep4: [stats.deepest, 4], deep6: [stats.deepest, 6],
        score50: [bestScore, 50], swish100: [t.swish, 100], double: [stats.best, 2, fmtMult(stats.best || 1) + ' / 2×'] }[a.id];
      if (!g || profile.ach[a.id] || !(g[0] > 0)) return '';
      const f = Math.min(1, g[0] / g[1]), lit = Math.min(4, Math.floor(f * 5));
      return `<span class="tro-p" role="img" aria-label="${g[2] || g[0] + ' of ' + g[1]}"><small class="num">${g[2] || Math.min(g[0], g[1]) + ' / ' + g[1]}</small><span class="tro-pm">${[0, 1, 2, 3, 4].map((k) => `<i${k < lit ? ' class="on"' : ''}></i>`).join('')}</span></span>`;
    };
    // the summary's meter fills from the left with the count, like every meter, whichever trophies were won
    return `<p class="vsub">Each adds XP and pays a little SOL. Every ${nwSol(1)} you bet opens ${nwSol(fmtBet(tv.rate))} of it to claim.</p>
      <div class="tro-sum" aria-hidden="true"><b class="num">${got}<small> / ${ACH.length}</small></b><span class="tro-seg">${ACH.map((a, i) => `<i${i < got ? ' class="on"' : ''}></i>`).join('')}</span></div>
      <p class="tro-sol"><span>${fmtBet(tv.claimed)} of ${fmtBet(total)} SOL claimed</span>${open > 0 ? `<b>${fmtBet(open)} SOL to claim</b>` : next > 0 ? `<span>Next: bet ${more(next)} SOL more</span>` : ''}</p>
      <div class="trophies">${ACH.map((a) => { const on = profile.ach[a.id] || (T[a.id] && T[a.id].earned); return `<div class="tro${on ? ' got' : ''}"><span class="ti">${troIcon(a.id)}</span><b>${a.name}</b><span>${a.desc}</span>${on ? '' : toward(a)}${foot(a)}</div>`; }).join('')}</div>`;
  }
  // claim one trophy's SOL (the bank checks it: earned, not claimed, and covered by what's been bet)
  let claimingTrophy = false;
  async function claimTrophy(id, el) {
    if (claimingTrophy) return;
    claimingTrophy = true;
    const before = bank.balance();
    let fx = false;
    try {
      const r = await bank.trophies.claim(id);
      fx = claimFx(el, r.amount, before);
      if (fx && el) { el.disabled = true; el.classList.add('got'); el.textContent = '+' + fmtBet(r.amount); }
      else toast('Claimed ' + fmtBet(r.amount) + ' SOL · ' + ACH_BY[id].name);
    } catch (e) { toast(e.message || 'That can’t be claimed yet.'); }
    claimingTrophy = false;
    setTimeout(() => { if (nav.page === 'trophies') renderPage(true); if (nav.tab === 'profile') renderProfileView(); }, fx ? 900 : 0);
    syncBadges();
  }
  // recent runs: what each one ended as, on which tier, and what it paid
  const agoText = (t) => {
    const m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return 'Just now';
    if (m < 60) return m + ' min ago';
    if (m < 60 * 24) return Math.round(m / 60) + ' h ago';
    return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };

  function statsHtml() {
    const rtp = stats.wagered > 0 ? (stats.returned / stats.wagered * 100).toFixed(1) + '%' : '–', net = stats.returned - stats.wagered;
    return `<div class="tiles"><div><b>${stats.runs}</b><span>Runs</span></div><div><b${stats.wagered > 0 ? '' : ' class="nil"'}>${rtp}</b><span>Return</span></div><div><b class="${Math.abs(net) < 0.00005 ? '' : net > 0 ? 'pos' : 'neg'}">${Math.abs(net) < 0.00005 ? '0' : (net > 0 ? '+' : '−') + tileAmt(Math.abs(net))}</b><span>Net SOL</span></div></div>
      ${formHtml()}
      ${lastWeekHtml()}
      <div class="sec-h"><h3>Best scores</h3></div>
      <div class="bests">${E.DIFFS.map((D, i) => `<div><b${profile.best[i] ? '' : ' class="nil"'}>${profile.best[i] || '–'}</b><span>${D.name}</span><span class="deep" aria-hidden="true">${Array.from({ length: NL }, (_, k) => `<i${k < (profile.deep[i] || 0) ? ' class="on"' : ''}></i>`).join('')}</span><em>${profile.deep[i] ? 'Reached level ' + profile.deep[i] : 'Not played yet'}</em></div>`).join('')}</div>
      ${endsHtml()}
      ${kindsHtml()}
      ${levelsHtml()}
      ${perfLvHtml()}
      <div class="sec-h"><h3>Records</h3>${recWeekHtml()}</div>
      ${recordsHtml()}
      ${pracRecordsHtml()}
      ${drillsHtml()}
      ${dunkRecordsHtml()}
      <div class="sec-h"><h3>Recent runs</h3>${stats.history.length ? '<span>Newest first</span>' : ''}</div>
      ${runsHtml()}`;
  }
  // Where real runs end, per difficulty: each level's misses (tries begun that weren't cleared, from profile.lv; a
  // cash-out is no miss), as a bar a level, with the level that ends the most of them lit and a free practice of it a
  // tap away. Shown once a difficulty has 3 misses; practice only behind the key, so nothing at stake changes.
  function endsHtml() {
    const out = E.DIFFS.map((D, di) => {
      const lv = (profile.lv && profile.lv[di]) || [], miss = Array.from({ length: NL }, (_, k) => (lv[k] ? Math.max(0, lv[k][0] - lv[k][1]) : 0));
      const all = miss.reduce((a, b) => a + b, 0);
      if (all < 3) return '';
      let w = 0; for (let k = 1; k < NL; k++) if (miss[k] > miss[w]) w = k;
      const top = miss[w], tries = lv[w][0];
      const bars = miss.map((m, k) => `<i${k === w ? ' class="on"' : m ? ' class="has"' : ''} style="--h:${(m / top).toFixed(3)}"></i>`).join('');
      return `<div class="form ends"><div class="form-h"><span>${D.name}</span><b>Most at level ${w + 1}</b></div><span class="ends-bars" aria-hidden="true">${bars}</span><span class="ends-ax" aria-hidden="true">${miss.map((_, k) => `<i>${k + 1}</i>`).join('')}</span><p class="ends-l">${top} of ${tries} ${tries === 1 ? 'try' : 'tries'} at level ${w + 1} ended there. <button class="link ends-go" data-di="${di}" data-l="${w + 1}">Practice level ${w + 1} free</button></p></div>`;
    }).join('');
    return out ? `<div class="sec-h"><h3>Where runs end</h3></div>${out}` : '';
  }
  // Swish rate by kind of ring (still, moving, tilted, doors) from every play Stats counts: a meter a kind, and the
  // weakest kind's drill a tap away. Shown once 30 rings are counted and two kinds have 10 each. Display only
  const KIND_KEYS = ['still', 'amp', 'tilt', 'v'], RING_KIND = { still: 'Still rings', amp: 'Moving rings', tilt: 'Tilted rims', v: 'Doors' };
  function kindsHtml() {
    const ks = stats.kinds && typeof stats.kinds === 'object' && !Array.isArray(stats.kinds) ? stats.kinds : {};
    const rows = KIND_KEYS.map((k) => { const a = Array.isArray(ks[k]) ? ks[k] : [0, 0], cnt = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; }, nn = cnt(a[0]), sw = Math.min(nn, cnt(a[1])); return { k, n: nn, p: nn ? sw / nn : 0 }; }).filter((r) => r.n >= 10);
    if (rows.length < 2 || rows.reduce((a, r) => a + r.n, 0) < 30) return '';
    const pc = (p) => Math.round(p * 100) + '%', lo = rows.reduce((a, r) => (r.p < a.p ? r : a)), st = rows.find((r) => r.k === 'still'), hi = st && st !== lo ? st : rows.reduce((a, r) => (r.p > a.p ? r : a)); // measured against still rings, the plainest
    const gap = Math.round((hi.p - lo.p) * 100), drill = lo.k !== 'still' && DRILL[lo.k];
    const line = gap >= 10 && lo !== hi ? RING_KIND[lo.k] + ' are your hardest to swish: ' + pc(lo.p) + ', against ' + pc(hi.p) + ' on ' + RING_KIND[hi.k].toLowerCase() + '.' + (drill ? ` <button class="link kinds-go" data-k="${lo.k}">Drill ${DRILL[lo.k].short} free</button>` : '') : 'You swish every kind of ring about as often.';
    return `<div class="sec-h"><h3>Swish rate by ring</h3></div><div class="form kinds">${rows.map((r) => `<div class="kd-r"><span>${RING_KIND[r.k]}</span><span class="kd-m" aria-hidden="true"><i style="--w:${r.p.toFixed(3)}"${r === lo && lo !== hi && gap >= 10 ? ' class="lo"' : ''}></i></span><b class="num">${pc(r.p)}</b><em>of ${r.n.toLocaleString('en-US')}</em></div>`).join('')}<p class="ends-l">${line}</p></div>`;
  }
  // Swish rate by level in regular runs, a bar a level for each difficulty with 3 levels of 10 rings or more: the
  // hardest level to swish lit, and a free practice of it a tap away. Display only
  function levelsHtml() {
    const all = Array.isArray(stats.lvsw) ? stats.lvsw : [], pc = (p) => Math.round(p * 100) + '%';
    const out = E.DIFFS.map((D, di) => {
      const L = Array.from({ length: NL }, (_, k) => { const a = Array.isArray(all[di]) && Array.isArray(all[di][k]) ? all[di][k] : [], cnt = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; }, nn = cnt(a[0]), sw = Math.min(nn, cnt(a[1])); return { l: k + 1, n: nn, p: nn ? sw / nn : 0 }; });
      const ok = L.filter((r) => r.n >= 10);
      if (ok.length < 3) return '';
      const lo = ok.reduce((a, r) => (r.p < a.p ? r : a)), hi = ok.reduce((a, r) => (r.p > a.p ? r : a)), gap = Math.round((hi.p - lo.p) * 100);
      const bars = L.map((r) => `<i${r.n >= 10 ? (r === lo && gap >= 10 ? ' class="on"' : ' class="has"') : ''} style="--h:${r.n >= 10 ? r.p.toFixed(3) : 0}"></i>`).join('');
      const line = gap >= 10 ? `Level ${lo.l} is your hardest to swish: ${pc(lo.p)}, against ${pc(hi.p)} on level ${hi.l}. <button class="link ends-go" data-di="${di}" data-l="${lo.l}">Practice level ${lo.l} free</button>` : 'You swish every level about as often.';
      return `<div class="form ends lvsw"><div class="form-h"><span>${D.name}</span><b>Best: level ${hi.l}, ${pc(hi.p)}</b></div><span class="ends-bars" aria-hidden="true">${bars}</span><span class="ends-ax" aria-hidden="true">${L.map((r) => `<i>${r.l}</i>`).join('')}</span><p class="ends-l">${line}</p></div>`;
    }).join('');
    return out ? `<div class="sec-h"><h3>Swish rate by level</h3></div>${out}` : '';
  }
  // the levels ever flown perfect on each difficulty (prefs.perfLv, a bit a level): a segment a level, lit green once
  // flown perfect, and the lowest level not yet perfect a free practice away. Shown once one is collected. Display only
  function perfLvHtml() {
    const pl = Array.isArray(prefs.perfLv) ? prefs.perfLv : [], flys = [];
    const out = E.DIFFS.map((D, di) => {
      const v = +pl[di], m = Number.isFinite(v) && v > 0 ? Math.floor(v) & ((1 << NL) - 1) : 0; if (!m) return '';
      const got = Array.from({ length: NL }, (_, k) => !!(m & (1 << k))), c = got.filter(Boolean).length, next = got.indexOf(false) + 1;
      const segs = got.map((g, k) => `<i${g ? ' class="on"' : ''} title="Level ${k + 1}"></i>`).join('');
      const line = next ? `Level ${next} hasn’t been flown perfect yet. <button class="link ends-go" data-di="${di}" data-l="${next}">Practice level ${next} free</button>` : `Every level flown perfect on ${D.name}.`;
      let fl = 0; for (let k = NL; k >= 1; k--) if (got[k - 1] && perfFlight(di, k)) { fl = k; break; } // the hardest level with a kept perfect flight
      if (fl) flys.push([di, fl, D.name]);
      return `<div class="form perf-lv"><div class="form-h"><span>${D.name}</span><b>${c} of ${NL}</b></div><span class="perf-segs" role="img" aria-label="${c} of ${NL} levels flown perfect">${segs}</span><span class="ends-ax" aria-hidden="true">${got.map((_, k) => `<i>${k + 1}</i>`).join('')}</span><p class="ends-l">${line}</p>${perfNewLine(di) ? `<p class="ends-l perf-new">${perfNewLine(di)}</p>` : ''}</div>`;
    }).join('');
    return out ? `<div class="sec-h"><h3>Perfect levels</h3></div>${out}<p class="rec-sends">${flys.map(([di, L, nm]) => `<button class="link perf-fly" data-di="${di}" data-l="${L}">Fly level ${L}${flys.length > 1 ? ' on ' + nm : ''} beside your perfect flight</button>`).join('')}<button class="link perf-share">Share your perfect levels</button></p>` : '';
  }
  // the newest level flown perfect for the first time, per difficulty: its level, UTC day and, in a regular run, the
  // try it came on there (profile.lv's tries begun). Stats' Perfect levels card names it. Display only
  function notePerfNew(di, L, t) {
    const a = Array.isArray(prefs.perfNew) ? prefs.perfNew.slice(0, E.DIFFS.length) : [];
    while (a.length < E.DIFFS.length) a.push(null);
    a[di] = { l: L, d: ddDay(Date.now()), t: t | 0 }; prefs.perfNew = a;
  }
  function perfNewLine(di) {
    const x = Array.isArray(prefs.perfNew) ? prefs.perfNew[di] : null, today = ddDay(Date.now());
    if (!x || typeof x !== 'object' || !Number.isInteger(x.l) || x.l < 1 || x.l > NL || typeof x.d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(x.d) || x.d > today || ddDay(Date.parse(x.d + 'T12:00:00Z') || 0) !== x.d) return '';
    const day = x.d === today ? 'today' : new Date(x.d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    return `Newest: level ${x.l}, flown perfect ${day}${Number.isInteger(x.t) && x.t >= 2 && x.t < 1e6 ? ', on try ' + x.t + ' there' : ''}.`;
  }
  // a level's perfect flight, kept on the device to fly beside in free practice: its course (the level's seed: a
  // regular run's is spent once the run ends, a practice seed is the device's own) and its taps, with the engine
  // VERSION so an older course isn't offered. The first perfect flight of each level is kept. Display only
  function perfFlights() { const f = prefs.perfFly; return f && typeof f === 'object' && f.v === E.VERSION && Array.isArray(f.f) ? f : null; }
  function perfFlight(di, L) {
    const f = perfFlights(), x = f && f.f[di] && typeof f.f[di] === 'object' ? f.f[di][L] : null;
    return x && typeof x.s === 'string' && /^[0-9a-f]{64}$/.test(x.s) && Array.isArray(x.t) && x.t.length && x.t.length <= 2000 && x.t.every((n) => Number.isInteger(n) && n >= 0) ? x : null;
  }
  function keepPerfFlight(di, L, seed, taps) {
    if (typeof seed !== 'string' || !/^[0-9a-f]{64}$/.test(seed) || !Array.isArray(taps) || !taps.length || perfFlight(di, L)) return;
    const f = perfFlights() || { v: E.VERSION, f: [] };
    while (f.f.length < E.DIFFS.length) f.f.push({});
    if (!f.f[di] || typeof f.f[di] !== 'object' || Array.isArray(f.f[di])) f.f[di] = {};
    f.f[di][L] = { s: seed, t: taps.slice() }; prefs.perfFly = f; saveAll();
  }
  // free practice of level L on the course of its kept perfect flight, with that flight beside you as a ghost
  function startPerfFly(di, L) {
    const f = perfFlight(di, L);
    if (!f || run.busy || (phase !== 'lobby' && phase !== 'over')) return;
    Sound.unlock();
    const r = PracticeBank.startAt(di, L, f.s);
    Object.assign(run, { mode: 'practice', recipe: null, prize: 0, di, bet: prefs.bet, level: L, total: 1, streak: 0, best: 0, hoops: 0, swishes: 0, rims: 0, seedHash: r.seedHash, committed: r.committed, clientSeed: r.clientSeed, nonce: r.nonce, serverSeed: '', levelSeed: r.levelSeed }, RUN_FRESH, { retryOf: { taps: f.t.slice(), rings: NH, of: NH, sw: false, name: 'Your perfect flight' }, pracAt: L });
    run.log = []; run.told = {}; run.share = '';
    $('lobbyErr').textContent = '';
    enterRun(null);
  }
  // the perfect levels as text for a friend: a row of squares a difficulty (🟩 flown perfect, ⬛ not yet), then the
  // game's address. Only difficulties with one collected. Display only
  function perfLvText() {
    const pl = Array.isArray(prefs.perfLv) ? prefs.perfLv : [];
    const L = E.DIFFS.map((D, di) => { const m = Math.floor(+pl[di] || 0) & ((1 << NL) - 1); if (!m) return ''; let c = 0; const sq = Array.from({ length: NL }, (_, k) => (m & (1 << k) ? (c++, '🟩') : '⬛')).join(''); return D.name + ' ' + c + '/' + NL + ' ' + sq; }).filter(Boolean);
    return L.length ? ['SOL DUNK · My perfect levels', ...L, 'Swish every ring of a level: ' + shareBase()].join('\n') : '';
  }
  async function sharePerf() {
    const text = perfLvText();
    if (!text) return;
    Sound.click();
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(text)) ? 'Copied your perfect levels. Paste them to a friend.' : 'Sharing isn’t available here.');
  }
  // the player's records across every run: a tile each, with a glyph on a graphite key like the rule rows
  // the next round number of career rings (RING_MILES; the result card names it when it's passed). Display only
  function mileLine() {
    const h = stats.hoops || 0, m = RING_MILES.find((x) => x > h), w = stats.swishes || 0, ms = SWISH_MILES.find((x) => x > w), f = (v) => v.toLocaleString('en-US');
    const sw = w > 0 && ms ? ` And ${f(ms - w)} more ${ms - w === 1 ? 'swish' : 'swishes'} to your ${f(ms)}th swish.` : '';
    // a damaged save's day (not a real YYYY-MM-DD) is left out rather than shown as "Invalid Date"
    const bd = Array.isArray(stats.bday) && stats.bday[1] > 0 && typeof stats.bday[0] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(stats.bday[0]) && ddDay(Date.parse(stats.bday[0] + 'T12:00:00Z') || 0) === stats.bday[0] ? stats.bday : null;
    const day = bd ? ` Your best day was ${bd[0] === ddDay() ? 'today' : new Date(bd[0] + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}, with ${ringsText(bd[1])}.` : '';
    // today's regular runs (UTC) and the most rings in one of them (stats.dayRun, kept by record())
    const dr = Array.isArray(stats.dayRun) && stats.dayRun[0] === ddDay() && stats.dayRun[2] >= 1 && Number.isFinite(+stats.dayRun[1]) && Number.isFinite(+stats.dayRun[2]) ? stats.dayRun : null; // a damaged count is left out
    const ts = dr && +dr[3] >= 3 && Number.isFinite(+dr[3]) ? Math.floor(dr[3]) : 0; // today's longest swish streak, once it's 3 or more
    const tod = dr ? ` Today: ${dr[2] === 1 ? '1 run' : Math.floor(dr[2]) + ' runs'}, the best with ${ringsText(Math.max(0, Math.floor(dr[1])))}${ts ? ', the longest streak ' + ts + ' in a row' : ''}.` : '';
    // a meter a milestone: how far from the last round number to the next, in five lit segments like the trophies'
    const meter = (v, list, noun) => {
      const nx = list.find((x) => x > v); if (!(v > 0) || !nx) return '';
      const pv = list.filter((x) => x <= v).pop() || 0, lit = Math.min(4, Math.floor(((v - pv) / (nx - pv)) * 5));
      return `<div class="mile-m" role="img" aria-label="${f(v)} of ${f(nx)}, your ${f(nx)}th ${noun}"><span>${f(nx)}th ${noun}</span><span class="tro-pm">${[0, 1, 2, 3, 4].map((k) => `<i${k < lit ? ' class="on"' : ''}></i>`).join('')}</span><small class="num">${f(v)} / ${f(nx)}</small></div>`;
    };
    return h > 0 && m ? meter(h, RING_MILES, 'ring') + meter(w, SWISH_MILES, 'swish') + `<p class="drills-l mile-l">${f(m - h)} more ${m - h === 1 ? 'ring' : 'rings'} to your ${f(m)}th, with ${f(h)} so far.${sw}${day}${tod}</p>` : '';
  }
  // the records as text for a friend (Stats' Records card): only the ones set, then the game's address. Display only
  function recShareText() {
    const t = profile.tot, L = [];
    if (t.streak) L.push('Longest streak: ' + t.streak + ' in a row');
    if (stats.best) L.push('Best cash-out: ' + fmtMult(stats.best));
    if (stats.ringRun) L.push('Most rings in a run: ' + stats.ringRun);
    if (stats.perfRun) L.push('Most perfect levels in a run: ' + stats.perfRun);
    if (stats.deepest) L.push('Deepest level: ' + stats.deepest);
    if (t.swish) L.push('Swishes in all: ' + t.swish.toLocaleString('en-US'));
    const rb = runBest(), o = rb && Array.isArray(rb.o) && rb.o.length <= NL && rb.o.every((l) => typeof l === 'string' && /^[SFNRX]{1,40}$/.test(l)) ? rb.o : null;
    if (L.length && o) L.push('My best run, ring by ring (' + E.DIFFS[rb.d].name + '):', ...o.map((l) => [...l].map((x) => SHARE_EM[x]).join(''))); // the best run's rings, as a result shares them
    return L.length ? ['SOL DUNK · My records', ...L, 'Beat them: ' + shareBase()].join('\n') : '';
  }
  // the records as a picture to send with the text where the phone takes files: the six tiles over the best run's
  // rings, a row of dots a level (green a swish, purple a rim, a hollow ring the miss). Display only; made when Stats
  // opens so the share runs inside the tap, and kept beside the text it was drawn from
  let recPic = null;
  function recordsPicture() {
    const W = 1200, H = 630, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const c = cv.getContext('2d'), F = '"SD Display", -apple-system, "Segoe UI", Roboto, Arial, sans-serif', t = profile.tot, n = (v) => (v ? v.toLocaleString('en-US') : '–');
    c.fillStyle = '#07040f'; c.fillRect(0, 0, W, H);
    const gl = c.createRadialGradient(W / 2, -80, 40, W / 2, -80, 700); gl.addColorStop(0, 'rgba(153,69,255,0.28)'); gl.addColorStop(1, 'rgba(153,69,255,0)'); c.fillStyle = gl; c.fillRect(0, 0, W, H);
    const L = 70, R = W - 70;
    c.textBaseline = 'alphabetic'; c.fillStyle = '#ffffff'; c.font = '700 48px ' + F; c.fillText('My records', L, 96);
    c.textAlign = 'right'; c.fillStyle = '#14f195'; c.font = '800 34px ' + F; c.fillText('SOL DUNK', R, 92); c.textAlign = 'left';
    const tiles = [[n(t.streak), 'Longest streak'], [stats.best ? fmtMult(stats.best) : '–', 'Best cash-out'], [n(t.swish), 'Swishes in all'], [n(t.perfect), 'Perfect levels'], [n(stats.ringRun), 'Most rings in a run'], [stats.deepest ? 'Level ' + stats.deepest : '–', 'Deepest level']];
    const tw = (R - L - 2 * 20) / 3, th = 104;
    tiles.forEach(([v, label], i) => {
      const x = L + (i % 3) * (tw + 20), y = 128 + Math.floor(i / 3) * (th + 16);
      c.fillStyle = 'rgba(153,69,255,0.09)'; c.strokeStyle = 'rgba(231,226,248,0.12)'; c.lineWidth = 2;
      c.beginPath(); if (c.roundRect) c.roundRect(x, y, tw, th, 18); else c.rect(x, y, tw, th); c.fill(); c.stroke();
      c.fillStyle = v === '–' ? 'rgba(231,226,248,0.35)' : '#ffffff'; c.font = '700 44px ' + F; c.fillText(v, x + 24, y + 56);
      c.fillStyle = 'rgba(231,226,248,0.6)'; c.font = '600 24px ' + F; c.fillText(label, x + 24, y + 88);
    });
    const rb = runBest(), o = rb && Array.isArray(rb.o) && rb.o.length && rb.o.length <= NL && rb.o.every((l) => typeof l === 'string' && /^[SFNRX]{1,40}$/.test(l)) ? rb.o : null;
    if (o) {
      const top = 380;
      c.fillStyle = 'rgba(231,226,248,0.7)'; c.font = '600 26px ' + F; c.fillText('My best run, ring by ring · ' + E.DIFFS[rb.d].name + ' · ' + ringsText(rb.rings), L, top);
      const y0 = top + 18, gap = Math.min(32, (H - 24 - y0) / o.length), r = Math.min(10, gap * 0.34);
      o.forEach((lv, i) => {
        const y = y0 + gap * i + gap / 2;
        c.fillStyle = 'rgba(231,226,248,0.45)'; c.font = '600 ' + Math.round(r * 1.7) + 'px ' + F; c.textBaseline = 'middle'; c.fillText(String(i + 1), L, y);
        [...lv].forEach((x, k) => {
          const cx = L + 44 + k * (r * 3.2) + r; if (cx > R) return;
          c.beginPath(); c.arc(cx, y, r, 0, Math.PI * 2);
          if (x === 'X') { c.strokeStyle = 'rgba(231,226,248,0.45)'; c.lineWidth = 2.5; c.stroke(); } else { c.fillStyle = x === 'R' ? '#9945ff' : '#14f195'; c.fill(); }
        });
        c.textBaseline = 'alphabetic';
      });
    }
    return new Promise((res) => cv.toBlob((b) => res(b ? new File([b], 'sol-dunk-records.png', { type: 'image/png' }) : null), 'image/png'));
  }
  function prepRecPic() {
    const text = recShareText();
    if (!text || (recPic && recPic.text === text)) return;
    setTimeout(() => { const go = () => { if (recShareText() !== text) return; Promise.resolve().then(recordsPicture).then((f) => { if (f && recShareText() === text) recPic = { text, file: f }; }).catch(() => {}); }; window.requestIdleCallback ? requestIdleCallback(go, { timeout: 400 }) : go(); }, 650);
  }
  async function shareRecords() {
    const text = recShareText();
    if (!text) return;
    Sound.click();
    const pic = recPic && recPic.text === text ? recPic.file : null;
    if (navigator.share && pic && navigator.canShare && navigator.canShare({ files: [pic] })) {
      try { await navigator.share({ text, files: [pic] }); return; } catch (e) { if (e && e.name === 'AbortError') return; }
    }
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(text)) ? 'Copied your records. Paste them to a friend.' : 'Sharing isn’t available here.');
  }
  const recShareLink = () => (recShareText() ? '<p class="rec-sends"><button class="link rec-share">Share your records</button></p>' : '');
  // the best run, ring by ring: a row a level of the result card's ring dots (swishes lit, rims grey, the miss marked)
  function bestRunStrip() {
    const r = runBest(); if (!r || !Array.isArray(r.o) || !r.o.length || r.o.length > NL || !r.o.every((l) => typeof l === 'string' && /^[SFNRX]{1,40}$/.test(l))) return '';
    const cls = { S: 's', F: 's f', N: 's n', R: 'r', X: 'x' }, all = r.o.join('');
    const sw = (all.match(/[SFN]/g) || []).length, rim = (all.match(/R/g) || []).length, words = (sw === 1 ? '1 swish' : sw + ' swishes') + ' and ' + (rim === 1 ? '1 rim' : rim + ' rims');
    const rows = r.o.map((l, i) => `<div><b>Level ${i + 1}</b><span>${[...l].map((o) => `<i class="${cls[o] || 'r'}"></i>`).join('')}</span></div>`).join('');
    return `<div class="best-strip" role="img" aria-label="Your best run, ring by ring: ${words}"><p class="bs-h">Your best run, ring by ring</p>${rows}<p class="bs-k">${words[0].toUpperCase() + words.slice(1)}</p></div>`;
  }
  const bestRunLink = () => { const r = runBest(); return r ? `<p class="rec-sends"><button class="link best-run">Fly your best run again, free (${ringsText(r.rings)} on ${E.DIFFS[r.d].name})</button><button class="link best-watch">Watch your best run</button>${bestEnd(r) ? `<button class="link best-end">Practice level ${bestEnd(r)}, where it went out</button>` : ''}</p>` : ''; };
  // how many of the dated records (streak, cash-out, rings in a run, deepest level) were last set in the past 7 UTC
  // days, today included: a quiet count beside the Records heading ("2 set this week"); nothing when none
  function recWeekHtml() {
    const at = stats.recAt && typeof stats.recAt === 'object' ? stats.recAt : {}, today = ddDay(Date.now()), from = ddDay(Date.now() - 6 * 864e5);
    // a day that doesn't exist (Dec 32) can sort inside the week; its tile shows no date, so it isn't counted either
    const k = ['s', 'm', 'r', 'd', 'p'].filter((x) => typeof at[x] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(at[x]) && at[x] >= from && at[x] <= today && ddDay(Date.parse(at[x] + 'T12:00:00Z') || 0) === at[x]).length;
    return k ? `<span class="rec-wk">${k} set this week</span>` : '';
  }
  function recordsHtml() {
    const t = profile.tot, n = (v) => (v ? v.toLocaleString('en-US') : '–');
    const at = stats.recAt && typeof stats.recAt === 'object' ? stats.recAt : {}, today = ddDay(Date.now());
    const when = (k) => { const d = at[k]; if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || d > today || ddDay(Date.parse(d + 'T12:00:00Z') || 0) !== d) return ''; return '<small class="rec-at">' + (d === today ? 'Set today' : 'Set ' + new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })) + '</small>'; };
    // the perfect levels tile's date line names the most in one run as well ("3 in one run, set today")
    const perfAt = () => { const d = when('p'), r = stats.perfRun || 0; if (!r) return ''; return '<small class="rec-at">' + r + ' in one run' + (d ? ', s' + d.replace(/<[^>]+>/g, '').slice(1) : '') + '</small>'; };
    const tile = (ic, v, label, k) => `<div class="rec"><span class="rl-ic" aria-hidden="true"><svg viewBox="0 0 24 24">${HOW_ICON[ic]}</svg></span><span class="rec-t"><b class="num${v === '–' ? ' nil' : ''}">${v}</b><span>${label}</span>${v === '–' || !k ? '' : k === 'p' ? perfAt() : when(k)}</span></div>`;
    return `<div class="recs six">${tile('fire', n(t.streak), 'Longest streak', 's')}${tile('stake', stats.best ? fmtMult(stats.best) : '–', 'Best cash-out', 'm')}${tile('swish', n(t.swish), 'Swishes in all')}${tile('star', n(t.perfect), 'Perfect levels', 'p')}${tile('rim', n(stats.ringRun), 'Most rings in a run', 'r')}${tile('level', stats.deepest ? 'Level ' + stats.deepest : '–', 'Deepest level', 'd')}</div>${bestRunStrip()}${bestRunLink()}${mileLine()}${recShareLink()}`;
  }
  // free practice's own records, per difficulty: the most rings in one practice run from level 1 (prefs.pracBest) and
  // the most swishes in a row in one swish-only go (prefs.pracSw). Shown once either is set; nothing rides on them
  function pracRecordsHtml() {
    const pb = prefs.pracBest || [], ps = prefs.pracSw || [];
    if (!E.DIFFS.some((D, i) => pb[i] > 0 || ps[i] > 0)) return '';
    const tile = (ic, v, label) => `<div class="rec"><span class="rl-ic" aria-hidden="true"><svg viewBox="0 0 24 24">${HOW_ICON[ic]}</svg></span><span class="rec-t"><b class="num${v ? '' : ' nil'}">${v || '–'}</b><span>${label}</span></span></div>`;
    return `<div class="sec-h"><h3>Practice</h3></div><div class="recs pr">${E.DIFFS.map((D, i) => tile('practice', pb[i] || 0, D.name + ', rings in a run')).join('')}${E.DIFFS.map((D, i) => tile('swish', ps[i] || 0, D.name + ', swish only in a row')).join('')}</div>${sendLinks(E.DIFFS.map((D, i) => [i, D]).filter(([i]) => pracRec(i)).map(([i, D]) => ['prac', i, 'Send your ' + D.name + ' record course']))}`;
  }
  // a kept course (a practice record's or a drill best's) can be sent from Stats any time, not only on the card that set it
  const sendLinks = (xs) => (xs.length ? `<p class="rec-sends">${xs.map(([t, k, label]) => `<button class="link rec-send" data-t="${t}" data-k="${k}">${label}</button>`).join('')}</p>` : '');
  async function sendKept(t, k) {
    const rec = t === 'drill' ? drillRec(k) : pracRec(+k);
    if (!rec) return;
    Sound.click();
    const text = t === 'drill' ? drillRecShareText(rec, k) : pracRecShareText(rec, +k);
    if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
    toast((await copyText(text)) ? 'Copied your ' + (t === 'drill' ? 'drill' : 'course') + '. Paste it to a friend.' : 'Sharing isn’t available here.');
  }
  // the ring drills a tap away (startDrill): a row per kind with its best, shown once the player has met moving rings
  // (prefs.met.mov) or flown a drill, so a drill isn't only offered after misses. Free practice: nothing rides on it
  const DRILL_IC = () => ({ amp: TRO_ICON.moving, tilt: HOW_ICON.rim, v: HOW_ICON.next });
  function drillsHtml() {
    const ks = Object.keys(DRILL);
    if (!((prefs.met && prefs.met.mov) || ks.some((k) => drillBest(k) > 0))) return '';
    // how deep the best went, as a segment per level like Best scores (a drill level is NH rings, so the rings tell it)
    const row = (k) => { const b = drillBest(k), lv = b ? Math.min(NL, Math.floor(b / NH) + 1) : 0, all = b >= NL * NH;
      return `<button class="drill-r" data-k="${k}"><span class="rl-ic" aria-hidden="true"><svg viewBox="0 0 24 24">${DRILL_IC()[k]}</svg></span><span class="drill-t"><b>${DRILL[k].name}</b><span>${b ? 'Your best: ' + ringsText(b) + (all ? ', all ' + NL + ' levels' : ', to level ' + lv + '. ' + (lv * NH - b) + ' more reaches level ' + (lv + 1)) : 'Not flown yet'}</span>${b ? `<span class="deep" aria-hidden="true">${Array.from({ length: NL }, (_, j) => `<i${j < lv ? ' class="on"' : ''}></i>`).join('')}</span>` : ''}</span><span class="drill-go">Drill free</span></button>`; };
    return `<div class="sec-h"><h3>Ring drills</h3></div><div class="drills">${ks.map(row).join('')}</div><p class="drills-l">Eight free levels of one kind of ring, gentle to hard. Nothing is bet or earned.</p>${drillFromLinks(ks)}${sendLinks(ks.filter((k) => drillRec(k)).map((k) => ['drill', k, 'Send your ' + DRILL[k].short + ' drill']))}`;
  }
  // once a drill best has reached level 3 or further, that level a tap away (a fresh course from there; no best kept)
  const drillFromLinks = (ks) => { const xs = ks.map((k) => [k, drillBest(k) ? Math.min(NL, Math.floor(drillBest(k) / NH) + 1) : 0]).filter(([, lv]) => lv >= 3);
    return xs.length ? `<p class="rec-sends">${xs.map(([k, lv]) => `<button class="link drill-from" data-k="${k}" data-l="${lv}">Drill ${DRILL[k].short} from level ${lv}</button>`).join('')}</p>` : ''; };
  // the best Daily Dunk day, ring by ring: the best-run strip's dots for that day's counted try (kept since it was set)
  function dunkBestStrip() {
    const b = dunk.bo; if (!b || b.score !== dunk.best || !/^[SFNRX]{1,200}$/.test(b.o)) return '';
    const cls = { S: 's', F: 's f', N: 's n', R: 'r', X: 'x' }, sw = (b.o.match(/[SFN]/g) || []).length, rim = (b.o.match(/R/g) || []).length;
    const words = pointsText(b.score) + ': ' + (sw === 1 ? '1 swish' : sw + ' swishes') + ' and ' + (rim === 1 ? '1 rim' : rim + ' rims'), dn = new Date(b.day + 'T00:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    return `<div class="best-strip" role="img" aria-label="Your best Daily Dunk, ${dn}, ring by ring: ${words.replace(':', ',')}"><p class="bs-h">Your best Daily Dunk, ring by ring</p><div><b>${dn}</b><span>${[...b.o].map((o) => `<i class="${cls[o]}"></i>`).join('')}</span></div><p class="bs-k">${words}</p></div>`;
  }
  // the Daily Dunk's own records (kept on this device): days flown, the longest streak, the best score and the medals
  function dunkRecordsHtml() {
    if (!dunk.days) return '';
    const md = dunk.medals || {}, tile = (ic, v, label) => `<div class="rec"><span class="rl-ic" aria-hidden="true"><svg viewBox="0 0 24 24">${HOW_ICON[ic]}</svg></span><span class="rec-t"><b class="num${v === '–' ? ' nil' : ''}">${v}</b><span>${label}</span></span></div>`;
    const ms = MEDALS.slice().reverse().filter(([m]) => md[m]).map(([m]) => md[m] + ' ' + m).join(', ');
    const today = ddDay(), days = []; for (let i = 34, d = today; i >= 0; i--) { days.unshift(d); d = ddPrev(d); }
    const n = days.filter((x) => x in (dunk.hist || {})).length, mh = dunk.mh || {};
    const strip = `<div class="form dd-month"><div class="form-h"><span>Last 35 days${Object.keys(mh).length ? ' · the brighter days earned a medal' : ''}</span><b>${n} flown</b></div><span class="form-seg" aria-hidden="true">${days.map((x) => `<i${x in (dunk.hist || {}) ? ` class="on${mh[x] ? ' md' : ''}"` : ''}></i>`).join('')}</span></div>`;
    const sr = dunkSwRec(), swl = sr ? `<p class="dd-wbest">Swish only best: <b>${sr.best} in a row</b>, ${sr.day === today ? 'today' : new Date(sr.day + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}</p>` : '';
    return `<div class="sec-h"><h3>Daily Dunk</h3></div>${strip}<div class="recs">${tile('dunk', dunk.days.toLocaleString('en-US'), dunk.days === 1 ? 'Day flown' : 'Days flown')}${tile('fire', dunk.top || dunk.streak || 1, 'Longest streak')}${tile('star', dunk.best, 'Best score')}${tile('medal', ms ? Object.values(md).reduce((a, b) => a + b, 0) : '–', ms ? 'Medals: ' + ms : 'Medals')}</div>${dunkBestStrip()}${swl}`;
  }
  // the last runs at a glance: one segment each, oldest first, lit green for a run that came out ahead
  // the last 14 days' play, a tally a UTC day (stats.wk[day] = [runs, rings, swishes]: every play Stats counts, not
  // practice), for Stats' "Last 7 days" against the 7 days before. Display only
  function noteWeek() {
    const wk = stats.wk && typeof stats.wk === 'object' && !Array.isArray(stats.wk) ? stats.wk : (stats.wk = {}), d = ddDay(), cut = ddDay(Date.now() - 13 * 864e5);
    // a saved tally may be old or edited: keep only UTC days of the last 14 (none ahead of today), each as three counts
    for (const k of Object.keys(wk)) if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || k < cut || k > d || !Array.isArray(wk[k])) delete wk[k];
    const n = (x) => { x = +x; return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0; };
    const o = wk[d] || [], t = wk[d] = [n(o[0]), n(o[1]), n(o[2])];
    t[0] += 1; t[1] += run.hoops || 0; t[2] += run.swishes || 0;
    if (run.kt) { // swishes by kind of ring, for Stats (a saved tally may be edited: keep only the four kinds, each as two counts)
      const ks = stats.kinds && typeof stats.kinds === 'object' && !Array.isArray(stats.kinds) ? stats.kinds : {}, out = {};
      for (const k of KIND_KEYS) { const a = Array.isArray(ks[k]) ? ks[k] : [], b = run.kt[k] || [0, 0], c = [n(a[0]) + b[0], n(a[1]) + b[1]]; if (c[0]) out[k] = [c[0], Math.min(c[0], c[1])]; }
      stats.kinds = out; run.kt = null;
    }
    if (run.lt) { // regular runs' swishes by level, a list per difficulty (a saved tally may be edited: keep NL levels of two counts)
      const all = Array.isArray(stats.lvsw) ? stats.lvsw : [];
      stats.lvsw = E.DIFFS.map((_, di) => Array.from({ length: NL }, (_2, k) => { const a = Array.isArray(all[di]) && Array.isArray(all[di][k]) ? all[di][k] : [], b = di === run.di && run.lt[k + 1] || [0, 0], c = n(a[0]) + b[0]; return [c, Math.min(c, n(a[1]) + b[1])]; }));
      run.lt = null;
    }
    // the most rings in one UTC day (kept apart from wk, which forgets after 14 days); seeded from wk the first time
    const bd = Array.isArray(stats.bday) ? stats.bday : (stats.bday = Object.keys(wk).filter((k) => k !== d).reduce((b, k) => (wk[k][1] > b[1] ? [k, wk[k][1]] : b), ['', 0]));
    run.bday = 0;
    if (t[1] > bd[1]) {
      // said once a day, the play that first passes an earlier day's best of 20 rings or more
      if (bd[0] !== d && bd[1] >= 20 && t[1] - (run.hoops || 0) <= bd[1]) run.bday = t[1];
      stats.bday = [d, t[1]];
    }
    // a round number of career rings passed on this play (stats.hoops: every play Stats counts, not practice)
    const was = stats.hoops - (run.hoops || 0);
    run.mile = RING_MILES.filter((m) => was < m && stats.hoops >= m).pop() || 0;
    const sw = stats.swishes - (run.swishes || 0); // and of career swishes
    run.smile = SWISH_MILES.filter((m) => sw < m && stats.swishes >= m).pop() || 0;
    // this play's swish rate against the player's usual from every earlier play Stats counted: said when it's well up
    const me = run.hoops >= 8 ? Math.round((100 * (run.swishes || 0)) / run.hoops) : 0, us = was >= 50 ? Math.round((100 * Math.max(0, sw)) / was) : 0;
    run.vsUsual = me && us && me - us >= 8 ? 'Swished ' + me + '% of rings, up from your usual ' + us + '%' : null;
  }
  const SWISH_MILES = [50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000];
  const RING_MILES = [100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
  // shown once both weeks have play: each count this week, and how it moved (green when up; down reads in grey)
  function lastWeekHtml() {
    const wk = stats.wk && typeof stats.wk === 'object' ? stats.wk : {}, now = Date.now();
    const sum = (a, b) => { const s = [0, 0, 0]; for (let i = a; i < b; i++) { const t = wk[ddDay(now - i * 864e5)]; if (Array.isArray(t)) for (let j = 0; j < 3; j++) { const x = +t[j]; if (Number.isFinite(x) && x > 0) s[j] += Math.floor(x); } } return s; };
    const a = sum(0, 7), b = sum(7, 14);
    if (!a[0] || !b[0]) return '';
    const row = (label, x, y) => `<div class="wk-r"><span>${label}</span><b class="num">${x}</b><span class="wk-d${x > y ? ' up' : ''}">${x > y ? 'up ' + (x - y) : x < y ? 'down ' + (y - x) : 'same'}, was ${y}</span></div>`;
    // swishes as a share of rings, once both weeks have 10 rings or more, moved in points
    const rate = (x, y) => {
      if (x[1] < 10 || y[1] < 10) return '';
      const p = Math.round((x[2] / x[1]) * 100), q = Math.round((y[2] / y[1]) * 100), d = Math.abs(p - q);
      return `<div class="wk-r"><span>Swish rate</span><b class="num">${p}%</b><span class="wk-d${p > q ? ' up' : ''}">${p === q ? 'same' : (p > q ? 'up ' : 'down ') + d + (d === 1 ? ' point' : ' points')}, was ${q}%</span></div>`;
    };
    return `<div class="form wk"><div class="form-h"><span>Last 7 days</span><b>against the 7 before</b></div>${row('Runs', a[0], b[0])}${row('Rings', a[1], b[1])}${row('Swishes', a[2], b[2])}${rate(a, b)}</div>`;
  }
  function formHtml() {
    const hs = stats.history;
    if (!hs.length) return '';
    const up = hs.filter((h) => h.payout - h.bet > 1e-9).length, slots = Math.max(hs.length, 30);
    const segs = Array.from({ length: slots }, (_, k) => { const h = hs[hs.length - 1 - k]; return `<i${h ? (h.payout - h.bet > 1e-9 ? ' class="on"' : ' class="loss"') : ''}></i>`; }).join('');
    return `<div class="form"><div class="form-h"><span>${hs.length === 1 ? 'Your last run' : 'Your last ' + hs.length + ' runs'}</span><b>${up} came out ahead</b></div><span class="form-seg" aria-hidden="true">${segs}</span></div>`;
  }
  function settingsHtml() {
    const sw = (k, ic, name) => `<div class="mrow-sw"><span class="mi mi-${k}">${ic}</span><span class="mn" id="sw-${k}">${name}</span><button class="switch" role="switch" data-set="${k}" aria-checked="${!!settings[k]}" aria-labelledby="sw-${k}"></button></div>`;
    return `<div class="menu-list">${sw('sound', ICON.sound, 'Sound')}${sw('haptics', ICON.buzz, 'Vibration')}</div>`;
  }
  const RUN_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg>';
  const RUN_EVEN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round"><path d="M6.5 12h11"/></svg>';
  function runsHtml() {
    if (!stats.history.length) return `<div class="empty rich"><i>${ICON.chart}</i><span><b>No runs yet</b>Each run shows up here with how it ended and what it made.</span></div>`;
    const spName = (h) => (SP.BY[h.recipe] ? SP.BY[h.recipe].name : 'Special level');
    const duel = { won: 'Won a duel', lost: 'Lost a duel', draw: 'Drew a duel', waiting: 'Set a duel mark' };
    const what = (h) => (h.kind === 'pot' ? (h.result === 'best' ? 'New best on the pot · ' : 'Pot attempt · ') + (h.score != null ? pointsText(h.score) : ringsText(h.rings || 0)) + (h.place ? ' · ' + ordinal(h.place) : '') : h.kind === 'duel' ? (duel[h.result] || 'Duel') + ' · ' + h.rings + (h.rings === 1 ? ' ring' : ' rings') : h.kind === 'special' ? (h.result === 'won' ? 'Cleared ' + spName(h) + ' · ' + fmtMult(h.mult) : 'Missed ' + spName(h))
      : h.result === 'bust' ? 'Out on level ' + h.level : h.result === 'maxwin' ? 'Max win · ' + fmtMult(h.mult) : h.result === 'final' ? 'All ' + NL + ' levels · ' + fmtMult(h.mult) : 'Cashed out at ' + fmtMult(h.mult));
    return `<div class="runs">${stats.history.map((h) => {
        const p = h.payout - h.bet;
        return `<div class="rr"><i class="rr-i${p > 1e-9 ? ' win' : ''}" aria-hidden="true">${p > 1e-9 ? ICON.check : p < -1e-9 ? RUN_X : RUN_EVEN}</i><span class="rr-t"><b>${what(h)}</b><span>${h.kind === 'pot' ? 'Daily pot' : h.kind === 'duel' ? 'Duel' : h.kind === 'special' ? 'Special level' : E.DIFFS[h.di].name}\u00a0· ${fmtBet(h.bet)}\u00a0SOL\u00a0· ${agoText(h.t).replace(/ /g, '\u00a0')}</span></span><span class="rr-v num ${p > 1e-9 ? 'pos' : p < -1e-9 ? 'neg' : ''}">${p > 1e-9 ? '+' : p < -1e-9 ? '−' : ''}${fmtAmt(Math.abs(p))}<span class="unit">SOL</span></span></div>`;
      }).join('')}</div>`;
  }
  function wirePanel(kind) {
    if (kind === 'card') wireCard();
  }
  function wirePage(kind) {
    const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
    if (kind === 'special') on('spPlay', () => startSpecial(nav.sp));
    if (kind === 'duel') on('duPlay', () => startDuel());
    if (kind === 'special' || kind === 'duel') wireStakes($('pgBody'), () => renderPage(true));
    if (kind === 'pot') {
      on('potPlay', () => startPot());
      on('potClose', async () => { if (!bank.pot.closeNow) return; const last = potState && potState.last; potState = await bank.pot.closeNow(); setBalance(); renderPotRow(); refreshPot(); });
    }
    if (kind === 'trophies') document.querySelectorAll('#pgBody [data-claim]').forEach((b) => b.addEventListener('click', () => claimTrophy(b.dataset.claim, b)));
    if (kind === 'stats') document.querySelectorAll('#pgBody .kinds-go').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); closePage(true); setTab('play', true); refreshLobby(); startDrill(b.dataset.k); }));
    if (kind === 'stats') document.querySelectorAll('#pgBody .drill-r').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); closePage(true); setTab('play', true); refreshLobby(); startDrill(b.dataset.k); }));
    if (kind === 'stats') document.querySelectorAll('#pgBody .drill-from').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); closePage(true); setTab('play', true); refreshLobby(); startDrill(b.dataset.k, +b.dataset.l); }));
    if (kind === 'stats') { document.querySelectorAll('#pgBody .rec-share').forEach((b) => b.addEventListener('click', shareRecords)); prepRecPic(); }
    if (kind === 'stats') document.querySelectorAll('#pgBody .perf-share').forEach((b) => b.addEventListener('click', sharePerf));
    if (kind === 'stats') document.querySelectorAll('#pgBody .perf-fly').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); prefs.di = +b.dataset.di; closePage(true); setTab('play', true); refreshLobby(); startPerfFly(+b.dataset.di, +b.dataset.l); }));
    if (kind === 'stats') document.querySelectorAll('#pgBody .best-run').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); closePage(true); setTab('play', true); refreshLobby(); startBestRun(); }));
    if (kind === 'stats') document.querySelectorAll('#pgBody .best-watch').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); closePage(true); setTab('play', true); refreshLobby(); startBestRun(true); }));
    if (kind === 'stats') document.querySelectorAll('#pgBody .best-end').forEach((b) => b.addEventListener('click', () => { const r = runBest(), L = bestEnd(r); if (!L || run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); closePage(true); setTab('play', true); refreshLobby(); startBestRun(false, L); }));
    if (kind === 'stats') document.querySelectorAll('#pgBody .rec-send').forEach((b) => b.addEventListener('click', () => sendKept(b.dataset.t, b.dataset.k)));
    if (kind === 'stats') document.querySelectorAll('#pgBody .ends-go').forEach((b) => b.addEventListener('click', () => { if (run.busy || (phase !== 'lobby' && phase !== 'over')) return; Sound.click(); prefs.di = +b.dataset.di; const L = +b.dataset.l; closePage(true); setTab('play', true); refreshLobby(); if (L > 1) startPracticeAt(L); else startPractice(); }));
    // the tour opens once the page has slid away; a run started in that gap (Play pressed at once) keeps the screen
    if (kind === 'how') on('howTour', () => { closePage(); setTimeout(() => { if (phase === 'lobby' && !nav.page && !tourOpen()) showTour(0); }, 280); });
    if (kind === 'odds') document.querySelectorAll('#oddsSeg button').forEach((b) => b.addEventListener('click', () => { oddsTier = +b.dataset.t; Sound.click(); renderPage(true); }));
    on('fairVerify', () => {
      const h = stats.history[0];
      if (!h || !h.serverSeed) return;
      const ok = hex(sha256(utf8(h.serverSeed))) === h.seedHash;
      const out = $('fairOut');
      if (!ok) { out.className = 'verify-out bad'; out.textContent = 'The revealed seed does not match the hash shown before the run.'; return; }
      const rows = [];
      if (h.kind === 'special') {
        rows.push(`<li><span>Special</span><span class="mono-s">${deriveLevelSeed(h.serverSeed, h.clientSeed, h.nonce, 'special').slice(0, 16)}…</span></li>`);
        if (h.g != null && SP.GRADES[h.g]) rows.push(`<li><span>Course</span><span>${h.n} rings, ${SP.gradeText(h.g)}</span></li>`);
      }
      else if (h.kind === 'duel') rows.push(`<li><span>Duel course</span><span class="mono-s">${deriveLevelSeed(h.serverSeed, h.clientSeed, h.nonce, 'duel').slice(0, 16)}…</span></li>`, `<li><span>Course</span><span>${DU.RINGS} rings, the same for both players</span></li>`);
      else for (let L = 1; L <= h.level; L++) rows.push(`<li><span>Level ${L}</span><span class="mono-s">${deriveLevelSeed(h.serverSeed, h.clientSeed, h.nonce, L).slice(0, 16)}…</span></li>`);
      // committed: the server showed this seed's hash before the page picked its own seed (security round 675)
      if (h.committed === false) { out.className = 'verify-out bad'; out.textContent = 'The server used a different seed from the one it showed before you started, so it could have picked these rings after seeing yours.'; return; }
      out.className = 'verify-out good';
      const when = h.committed ? 'The server showed this seed\u2019s hash before your page picked its own seed, so it couldn\u2019t choose the rings to suit your seed, and the rings were fixed before your first tap.' : 'The revealed seed hashes to the value you saw before the run, so the rings were fixed before your first tap.';
      out.innerHTML = `<p><b>Verified.</b> ${when}</p><ul class="list group">${rows.join('')}</ul>`;
    });
    on('resetBal', () => {
      if (phase !== 'lobby' && phase !== 'over') { toast('Finish this run first.'); return; }
      wallet.balance = CFG.demoStart; saveAll(); refreshLobby(); renderPage(true); Sound.click(); toast('Demo balance reset to ' + CFG.demoStart + ' SOL');
    });
    document.querySelectorAll('[data-wallet]').forEach((b) => b.addEventListener('click', async () => {
      const busy = document.querySelectorAll('[data-wallet]'); busy.forEach((x) => { x.disabled = true; });
      try { ServerBank.signedOutWhy = null; await ServerBank.connect(b.dataset.wallet); bank = ServerBank; await bank.missions.state().catch(() => null); await bank.trophies.state().catch(() => null); await bank.betLimits().catch(() => null); setBalance(); refreshLobby(); refreshPot(); refreshSpecial(); renderPage(true); }
      catch (e) { busy.forEach((x) => { x.disabled = false; }); if ($('wErr')) $('wErr').textContent = e.message; }
    }));
    const ticks = document.querySelectorAll('[data-tick]');
    ticks.forEach((b) => b.addEventListener('click', () => {
      b.setAttribute('aria-checked', String(b.getAttribute('aria-checked') !== 'true'));
      if ($('wTermsOk')) $('wTermsOk').disabled = ![...ticks].every((x) => x.getAttribute('aria-checked') === 'true');
    }));
    on('wTermsOk', async () => {
      const tm = ServerBank.me && ServerBank.me.terms; if (!tm) return;
      try { await ServerBank.api('/api/terms/accept', { version: tm.version, age: true, accept: true }); await ServerBank.refresh(); renderPage(true); toast('You’re all set'); }
      catch (e) { if ($('tErr')) $('tErr').textContent = e.message; await ServerBank.refresh().catch(() => null); }
    });
    on('wSignOut', () => { const w = ServerBank.w; ServerBank.signOut(null); if (w) w.disconnect(); });
    on('wSignOutAll', () => { const w = ServerBank.w; ServerBank.signOut(null, true); if (w) w.disconnect(); });
    // the statement: the server sends every line of the player's ledger as a CSV file, saved under its own name
    on('wStatement', async () => {
      const b = $('wStatement'); if (!b || b.disabled) return;
      b.disabled = true;
      try {
        const res = await ServerBank.send('/api/statement.csv');
        if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || 'Couldn’t get your statement. Try again.'); }
        const name = (/filename="([\w.-]+)"/.exec(res.headers.get('content-disposition') || '') || [])[1] || 'sol-dunk-statement.csv';
        const url = URL.createObjectURL(await res.blob()), a = document.createElement('a');
        a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        toast('Statement saved');
      } catch (e) { if ($('wErr')) $('wErr').textContent = e.message || 'Couldn’t get your statement. Try again.'; }
      b.disabled = false;
    });
    on('wOpenCash', async () => {
      const o = ServerBank.me && ServerBank.me.open, b = $('wOpenCash'); if (!o || !b || b.disabled) return;
      b.disabled = true;
      try { const j = await ServerBank.api('/api/run/cashout', { runId: o.id }, true); await ServerBank.refresh().catch(() => null); setBalance(); renderPage(true); toast(`Cashed out ${fmtSol(j.payoutLamports / 1e9)} SOL`); }
      catch (e) { b.disabled = false; if ($('oErr')) $('oErr').textContent = e.message; await ServerBank.refresh().catch(() => null); renderPage(true); }
    });
    watchWithdrawals();
    // the server says what happened: credited, or waiting for the network; sent, queued or waiting for review
    // a key stays off while its request is out, so a double tap can't send two
    const busy = async (id, fn) => {
      const b = $(id); if (!b || b.disabled) return;
      const keys = ['wDeposit', 'wWithdraw'].map($).filter(Boolean), was = keys.map((k) => k.disabled);
      keys.forEach((k) => { k.disabled = true; }); $('wErr').textContent = '';
      try { await fn(); } catch (e) { if ($('wErr')) $('wErr').textContent = e.message; }
      finally { if (b.isConnected) keys.forEach((k, i) => { k.disabled = was[i]; }); }
    };
    on('wDeposit', () => busy('wDeposit', async () => { const j = await ServerBank.deposit(parseFloat($('wAmt').value)); await ServerBank.refresh().catch(() => null); setBalance(); renderPage(true); toast(j.message || 'Deposit credited'); }));
    // the whole balance, to the last lamport: below the usual minimum it's the one amount the server still sends
    on('wMax', () => { const a = $('wAmt'); if (a) { a.value = String(ServerBank.bal); a.focus(); } });
    on('wWithdraw', () => busy('wWithdraw', async () => { const j = await ServerBank.withdraw(parseFloat($('wAmt').value)); setBalance(); renderPage(true); toast(j.message || 'Withdrawal sent'); }));
    on('wClaimOpen', () => { const b = $('wClaimBox'), k = $('wClaimOpen'); if (!b) return; b.hidden = !b.hidden; k.setAttribute('aria-expanded', String(!b.hidden)); if (!b.hidden && $('wSig')) $('wSig').focus(); });
    on('wClaim', async () => {
      const b = $('wClaim'); if (!b || b.disabled) return;
      b.disabled = true; $('cErr').textContent = '';
      try {
        const j = await ServerBank.claim($('wSig').value);
        if (j.status === 'credited') { setBalance(); renderPage(true); }
        toast(j.message || 'Sent to the team');
        if (j.status === 'claimed' && $('wSig')) $('wSig').value = '';
      } catch (e) { if ($('cErr')) $('cErr').textContent = e.message; }
      finally { if (b.isConnected) b.disabled = false; }
    });
  }

  // ---------------------------------------------------------------- pages
  const PAGES = {
    special: [() => { const c = specState && specState.specials && specState.specials[nav.sp]; return c ? c.recipe.name : 'Special level'; }, specialHtml],
    pot: ['Daily pot', potHtml],
    duel: ['Duel', duelHtml],
    trophies: ['Trophies', trophiesHtml],
    stats: ['Stats', statsHtml],
    wallet: ['Wallet', walletHtml],
    settings: ['Settings', settingsHtml],
    how: ['How to play', howHtml],
    odds: ['Odds & fairness', oddsHtml]
  };
  const TAB_NAME = { play: 'Play', challenges: 'Challenges', missions: 'Missions', profile: 'Profile', locker: 'Locker' };
  const vPg = $('vPage');
  function openPage(kind, slot) {
    if (!PAGES[kind]) return;
    if (kind === 'special' && slot != null) nav.sp = +slot || 0; // which of the day's specials
    if (!ui.panel.classList.contains('hide')) closePanel();
    Sound.click();
    if (kind === 'odds' && !nav.page) oddsTier = null; // from the Play sheet or Profile: the tier you have picked
    const fresh = !nav.page;
    nav.page = kind;
    $('pgBackT').textContent = phase === 'lobby' ? TAB_NAME[nav.tab] : 'Back';
    renderPage();
    // the Wallet page reads the server again as it opens: new deposits, withdrawals that have landed, a run left open
    if (kind === 'wallet' && ServerBank.token) ServerBank.refresh().then(() => { if (nav.page === 'wallet') { setBalance(); renderPage(true); } }).catch(() => {});
    if (kind === 'trophies' && bank.real) bank.trophies.state().then(() => { if (nav.page === 'trophies') renderPage(true); }).catch(() => {}); // the server's word on what can be claimed
    $('pgBody').scrollTop = 0;
    show(vPg, true); document.body.classList.add('page-open'); coverUnder(true);
    if (fresh) nav.cover = true;
    setTimeout(() => $('pgBack').focus({ preventScroll: true }), 30);
  }
  function renderPage(keepScroll) {
    const body = $('pgBody'), y = body.scrollTop, [t0, fn] = PAGES[nav.page], t = typeof t0 === 'function' ? t0() : t0;
    body.innerHTML = `<div class="vcol"><h2 class="vtitle" id="pgTitle">${t.replace('&', '&amp;')}</h2>${fn()}</div>`;
    body.dataset.kind = nav.page;
    wirePage(nav.page);
    body.querySelectorAll('canvas[data-t]').forEach((c) => drawThumb(c, c.dataset.t, c.dataset.id));
    const sc = nav.page === 'special' && specState && specState.specials && specState.specials[nav.sp];
    if (sc) {
      const day = specState.day, slot = sc.slot;
      const k = spTier(sc, spStake()); // the course at the picked stake
      requestAnimationFrame(() => { const c = $('spCourse'); if (c && SP.BY[sc.recipe.id]) drawCourse(c, SP.generate('preview|' + day + '|' + slot, sc.recipe.id, k.course.grade, k.course.rings)); });
    }
    const ps = nav.page === 'pot' && potState && potState.seed && potState.theme ? potState : null;
    if (ps) requestAnimationFrame(() => { const c = $('potCourse'); if (!c) return; const d = POTS.course(ps.seed, ps.theme.id), hs = d.hoops.slice(0, 16); drawCourse(c, Object.assign({}, d, { hoops: hs, walls: d.walls && d.walls.filter((wl) => wl.x1 < hs[hs.length - 1].x) })); });
    if (keepScroll) body.scrollTop = y;
  }
  function closePage(quiet) {
    if (!nav.page) return;
    nav.page = null;
    show(vPg, false); document.body.classList.remove('page-open'); coverUnder(false);
    nav.cover = nav.tab === 'profile' || nav.tab === 'challenges' || nav.tab === 'missions';
    if (phase === 'lobby') { // what the page changed (the wallet, an entry) shows on the tab underneath
      if (nav.tab === 'profile') renderProfileView();
      if (nav.tab === 'challenges') renderChallenges(true);
      if (nav.tab === 'missions') renderMissions(true);
    }
    sheetTopC = -1;
    if (!quiet) Sound.click();
    if (phase === 'paused') setTimeout(() => $('resumeBtn').focus({ preventScroll: true }), 30);
  }
  $('pgBack').addEventListener('click', () => closePage());

  // ---------------------------------------------------------------- navigation: Play, Challenges, Missions, Profile
  // Four tabs along the bottom, in the lobby only (the owner asked for a tab just for the missions and the career,
  // leaving Challenges to the specials and the pot). Play is the bet under the live arena; Challenges, Missions and
  // Profile are full pages, and the arena stops drawing behind them. The Locker opens from Profile (it stays under
  // the Profile tab, with a back button) and keeps the arena on show above the collection, so whatever you pick
  // flies there.
  const TABS = ['play', 'challenges', 'missions', 'profile', 'locker'];
  const vP = $('vProfile'), vL = $('vLocker'), vC = $('vChallenges'), vM = $('vMissions');
  const tabOf = (t) => (t === 'locker' ? 'profile' : t);
  function setTab(t, quiet) {
    if (!TABS.includes(t)) t = 'play';
    const was = nav.tab;
    if (nav.page) { // a tab tap leaves the page; on its own tab it goes back to where the page was opened
      closePage(true);
      if (was === t && !quiet) { Sound.click(); buzz(6); return; }
    }
    if (was === 'locker' && t !== 'locker') endTry();
    nav.tab = t; document.body.dataset.tab = t;
    if (was !== t) { document.body.classList.add('instant'); requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('instant'))); }
    document.querySelectorAll('#tabbar [data-tab]').forEach((b) => {
      const on = b.dataset.tab === tabOf(t);
      b.setAttribute('aria-selected', String(on));
      if (on && tabOf(was) !== tabOf(t) && !quiet && !REDUCED) hudAnim(b.querySelector('svg') || b, 'pop', [{ transform: 'scale(0.86)' }, { transform: 'scale(1.06)', offset: 0.6 }, { transform: 'scale(1)' }], { duration: 350, easing: EASE_OUT });
    });
    const inLobby = phase === 'lobby';
    show(ui.lobby, inLobby && t === 'play');
    show(vL, inLobby && t === 'locker');
    show(vP, t === 'profile'); show(vC, t === 'challenges'); show(vM, t === 'missions');
    nav.cover = t === 'profile' || t === 'challenges' || t === 'missions';
    sheetTopC = -1;
    if (t === 'challenges') { renderChallenges(); $('cBody').scrollTop = 0; if (was !== t) riseIn(vC, true); refreshSpecial(); refreshDuel(); refreshPot(); }
    if (t === 'missions') { if (profile.mNew) { profile.mNew = 0; saveAll(); } renderMissions(); $('mBody').scrollTop = 0; if (was !== t) riseIn(vM, true); }
    if (t === 'locker') renderLocker();
    if (t === 'profile') { renderProfileView(); if (was !== 'locker') $('pBody').scrollTop = 0; if (was !== t && was !== 'locker') riseIn(vP, true); }
    lockerFx();
    syncBadges();
    if (!quiet && was !== t) { Sound.click(); buzz(6); }
  }
  // dots: Challenges for a special you haven't seen, Missions for missions finished since you last looked, Profile
  // for new items and SOL to claim
  function syncBadges() {
    const newSpecial = !!specState && prefs.specSeen !== specState.day;
    $('badgeC').classList.toggle('on', (newSpecial || dunkAtRisk()) && nav.tab !== 'challenges');
    $('badgeM').classList.toggle('on', (profile.mNew > 0 && nav.tab !== 'missions') || mview().readyAll > 0); // finished missions, or mission SOL to claim
    $('badgeP').classList.toggle('on', (profile.fresh.length > 0 && nav.tab !== 'locker') || (bank.rakeback.view().ready > 0 && nav.tab !== 'profile') || tview().open > 0); // new items, rakeback or trophy SOL to claim
  }
  $('lkBack').addEventListener('click', () => setTab('profile'));
  document.querySelectorAll('#tabbar [data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  // full pages: the top bar turns to material once the page scrolls under it, as on iOS
  document.querySelectorAll('.view > .vscroll').forEach((el) => el.addEventListener('scroll', () => el.parentElement.classList.toggle('scrolled', el.scrollTop > 6), { passive: true }));

  // ---------------------------------------------------------------- Missions tab
  const ring = (p) => `<span class="mring${p > 0 ? '' : ' zero'}"><svg viewBox="0 0 36 36"><circle class="trk" cx="18" cy="18" r="15"/><circle class="val" cx="18" cy="18" r="15" pathLength="100" stroke-dasharray="${(Math.max(0.0001, p) * 100).toFixed(1)} 100"/></svg><span class="ck">${ICON.check}</span></span>`;
  // A mission's row: its ring, what it asks and where it stands, then what it pays. Open: its XP and SOL. Done: a green
  // Claim key once its SOL is ready, else what was claimed or the SOL waiting for the round's play. m: the mission from
  // the view (ready, claimed, i), win: its window, for the claim; a career mission has neither.
  function mRow(text, p, n, xp, done, sol, m, win) {
    const ready = !!(m && m.ready), claimed = !!(m && m.claimed);
    const right = ready ? `<button class="m-claim" data-mclaim="${win}:${m.i}" aria-label="Claim ${fmtClaim(sol)} SOL for ${text}">Claim ${fmtClaim(sol)}</button>`
      : done ? `<b class="got">+${xp} XP</b>` + (sol ? `<small class="${claimed ? 'paid' : ''}">${fmtBet(sol)} SOL <i>${claimed ? 'claimed' : 'waiting'}</i></small>` : '')
      : `<b>+${xp} XP</b>` + (sol ? `<small>+${fmtBet(sol)} SOL</small>` : '');
    return `<div class="mrow${done ? ' done' : ''}${ready ? ' ready' : ''}">${ring(done ? 1 : p / n)}<span class="mt"><b>${text}</b><span>${done ? (ready ? '+' + xp + ' XP · SOL ready' : 'Done') : p + ' / ' + n}</span></span><span class="mxp">${right}</span></div>`;
  }
  // what one round of a window pays in all
  const roundSol = (mv, win, r) => mv.base[win] * MS.SHARES[win] * (MS.STEPS[r == null ? mv.round[win] : r] - ((r == null ? mv.round[win] : r) ? MS.STEPS[(r == null ? mv.round[win] : r) - 1] : 0));
  // The rounds of a window, side by side: done (its SOL claimed, ready to claim, or waiting for play), open, or locked,
  // each with what it pays in all. Six fit a phone's width only as their number, so only the open one says "Round"
  // (not on the smallest phones).
  const RD_SAYS = { paid: 'done and claimed', ready: 'done, SOL ready to claim', wait: 'done, SOL waiting for bets', now: 'open', lock: 'locked' };
  function roundsRow(mv, win) {
    const all = mv.all[win], cur = mv.round[win];
    return `<div class="rounds" style="--n:${MS.STEPS.length}">${MS.STEPS.map((x, r) => {
      const mine = all.slice(r * 3, r * 3 + 3), done = mine.length === 3 && mine.every((c) => c.done);
      const st = done ? (mine.some((c) => !c.paid) ? 'wait' : mine.some((c) => c.ready) ? 'ready' : 'paid') : r === cur ? 'now' : 'lock';
      const sol = fmtBet(roundSol(mv, win, r));
      return `<div class="rd ${st}" role="img" aria-label="Round ${r + 1}, ${sol} SOL, ${RD_SAYS[st]}"><span>${st === 'lock' ? ICON.lock : done ? ICON.check : ''}${st === 'now' ? '<i>Round </i>' : ''}${r + 1}</span><b>${sol}</b></div>`;
    }).join('')}</div>`;
  }
  // A round's SOL pays once this much has been bet in the window (run bets and special level entries; a run counts
  // when it's over, and not if it was cashed out at checkpoint 1, which the row says until it's met). If SOL from an
  // earlier round is still waiting, the bar shows what releases that first.
  function needRow(mv, win) {
    const got = mv.played[win], when = win === 'day' ? 'today' : 'this week';
    const owed = mv.due[win] != null && got < mv.due[win] - 1e-9;
    const need = owed ? mv.due[win] : mv.need[win], met = got >= need - 1e-9;
    const shown = Math.min(need, Math.floor(got * 100 + 1e-6) / 100);
    const text = met ? (mv.ready[win] > 0 ? fmtBet(mv.ready[win]) + ' SOL ready to claim' : 'SOL rewards unlocked ' + when) : owed ? `Bet ${nwSol(fmtBet(need))} ${when} to collect ${nwSol(fmtBet(mv.waiting[win]))}` : `Bet ${nwSol(fmtBet(need))} ${when} to unlock SOL rewards`;
    return `<div class="mneed${met ? ' met' : ''}"><div class="mn-h"><span>${text}</span><b>${fmtBet(shown)} / ${fmtBet(need)} SOL</b></div>
      <div class="bar"><i style="width:${(Math.min(1, got / need) * 100).toFixed(1)}%"></i></div>${met ? '' : '<p class="mn-note">A run cashed out at checkpoint 1, or for no more than its bet, doesn’t count as a bet here.</p>'}</div>`;
  }
  // under a round's three missions: what finishing them opens
  function roundFoot(mv, win) {
    const nx = mv.next[win], list = win === 'day' ? mv.daily : mv.weekly, left = list.filter((c) => !c.done).length;
    if (!left && nx) return `<div class="mfoot">${ICON.check}<span>Round ${nx.round + 1} opens with your next run</span><b>+${fmtBet(nx.reward)} SOL</b></div>`;
    if (!left) return `<div class="mfoot done">${ICON.check}<span>All done. ${nwSol(fmtBet(mv.paid[win] + mv.waiting[win]))} earned ${win === 'day' ? 'today' : 'this week'}.</span></div>`;
    if (!nx) return `<div class="mfoot"><span>Last round ${win === 'day' ? 'today' : 'this week'}.</span></div>`;
    return `<div class="mfoot">${ICON.lock}<span>Finish all three to open round ${nx.round + 1}</span><b>+${fmtBet(nx.reward)} SOL</b></div>`;
  }
  const rewardOf = (C) => { const [t, id] = C.reward.split(':'); return { t, id, u: UNLOCK_BY[C.reward] }; };
  // The Missions tab: today's missions, this week's and the career, each a card under a band. On a phone a segmented
  // control picks one (nav.seg); on a desktop all three stand side by side and the control is hidden.
  const SEGS = [['day', 'Today'], ['week', 'This week'], ['career', 'Career']];
  function dayHtml() {
    const mv = mview(), d = mv.daily;
    return `<div class="cc ms-cc"><div class="cc-h"><span class="cc-k">${ICON.target}Daily missions</span><span class="cc-t">New in ${untilMidnight()}</span></div>
      ${roundsRow(mv, 'day')}${needRow(mv, 'day')}${d.map((c) => mRow(dailyText(c), c.p, c.n, c.xp, c.done, c.reward, c, 'day')).join('')}${roundFoot(mv, 'day')}</div>`;
  }
  function weekHtml() {
    const mv = mview(), w = mv.weekly;
    return `<div class="cc ms-cc ms-wk"><div class="cc-h"><span class="cc-k">${ICON.spark}Weekly missions</span><span class="cc-t">New in ${untilMonday()}</span></div>
      ${roundsRow(mv, 'week')}${needRow(mv, 'week')}${w.map((c) => mRow(weeklyText(c), c.p, c.n, c.xp, c.done, c.reward, c, 'week')).join('')}${roundFoot(mv, 'week')}</div>`;
  }
  // how far along each is, for its segment: missions done in the open round, chapters finished
  function segCount(k) {
    const mv = mview();
    if (k === 'career') { const cs = careerState(); return Math.min(cs.ch, CAREER.length) + '/' + CAREER.length; }
    const list = k === 'day' ? mv.daily : mv.weekly;
    return list.filter((c) => c.done).length + '/' + list.length;
  }
  function renderMissions(keep) {
    const body = $('mBody'), y = body.scrollTop;
    if (!SEGS.some((x) => x[0] === nav.seg)) nav.seg = 'day';
    body.classList.toggle('quiet', !!keep); // a redraw (after a claim, the clock) doesn't pop the Claim keys in again
    const mv = mview(), has = { day: mv.ready.day > 0, week: mv.ready.week > 0, career: false };
    // SOL that isn't on any row (from a day or week that has ended, or from an earlier round of this one: a run that
    // finishes a round opens the next, and the card shows the open round) gets a ticket that claims everything ready
    const offRows = ['day', 'week'].some((w) => (mv.all[w] || []).some((c) => c.ready && c.round < mv.round[w]));
    const earlier = mv.earlier > 0 || offRows ? `<button class="gain claim ms-earlier" id="msEarlier" aria-label="Claim ${fmtBet(mv.readyAll)} SOL of mission rewards">${ICON.gift}<span>Unclaimed mission SOL</span><em>Claim ${fmtBet(mv.readyAll)} SOL</em></button>` : '';
    body.innerHTML = `<div class="vcol"><h2 class="vtitle">Missions</h2>
      <div class="seg ms-seg" role="group" aria-label="Which missions">${SEGS.map(([k, name]) => `<button data-seg="${k}" aria-pressed="${k === nav.seg}">${name}<i>${segCount(k)}</i>${has[k] ? '<s class="sd" aria-label="SOL to claim"></s>' : ''}</button>`).join('')}</div>${earlier}
      <div class="ms-panels" data-seg="${nav.seg}"><section class="msp" data-seg="day" aria-label="Today">${dayHtml()}</section><section class="msp" data-seg="week" aria-label="This week">${weekHtml()}</section><section class="msp" data-seg="career" aria-label="Career">${careerHtml()}</section></div></div>`;
    body.querySelectorAll('canvas[data-t]').forEach((c) => drawThumb(c, c.dataset.t, c.dataset.id));
    body.querySelectorAll('.ms-seg button').forEach((b) => b.addEventListener('click', () => {
      if (nav.seg === b.dataset.seg) return;
      nav.seg = b.dataset.seg; Sound.click(); buzz(6);
      body.querySelectorAll('.ms-seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      const pn = body.querySelector('.ms-panels'); pn.dataset.seg = nav.seg; body.scrollTop = 0;
      const on = pn.querySelector('.msp[data-seg="' + nav.seg + '"]');
      if (on && !REDUCED && !desk) hudAnim(on, 'seg', [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 240, easing: EASE_OUT });
    }));
    body.querySelectorAll('[data-mclaim]').forEach((b) => b.addEventListener('click', () => { const [w, i] = b.dataset.mclaim.split(':'); claimMission(w, +i, b); }));
    if ($('msEarlier')) $('msEarlier').addEventListener('click', () => claimMission(null, null, $('msEarlier')));
    if (keep) { body.scrollTop = y; riseIn(vM, false); }
  }
  function careerHtml() {
    const cs = careerState(), C = CAREER[cs.ch];
    let career;
    if (C) {
      const r = rewardOf(C), n = cs.done.filter(Boolean).length;
      career = `<div class="chap">
        <div class="chap-top"><span class="rew"><canvas width="132" height="132" data-t="${r.t}" data-id="${r.id}"></canvas></span>
          <div><div class="chap-k">${n} of 4 done</div><div class="chap-n">${C.name}</div>
          <div class="chap-r">Finish all four to unlock <b>${COS[r.t][r.id].name} ${TNAME[r.t].toLowerCase()}</b>${C.title ? ' and the <b>' + TITLE_BY[C.title].name + '</b> title' : ''}.</div></div></div>
        <div class="chap-bar"><i style="width:${(n / 4 * 100).toFixed(0)}%"></i></div>
        ${C.m.map((m, i) => mRow(careerText(m), cs.p[i], m[1], m[2], cs.done[i], 0)).join('')}
      </div>`;
    } else career = `<div class="empty">You've finished every chapter. All the career rewards are in your locker.</div>`;
    const chapters = CAREER.map((K, i) => {
      const r = rewardOf(K), st = i < cs.ch ? 'done' : i === cs.ch ? 'now' : 'locked';
      return `<div class="chli ${st}"><span class="cs">${st === 'done' ? ICON.check : st === 'now' ? ICON.target : ICON.lock}</span><b>${i + 1}. ${K.name}</b><span class="cr">${COS[r.t][r.id].name}<canvas width="52" height="52" data-t="${r.t}" data-id="${r.id}"></canvas></span></div>`;
    }).join('');
    return `<div class="cc ms-cc ms-car"><div class="cc-h"><span class="cc-k">${ICON.flag}Career</span><span class="cc-t">${C ? 'Chapter ' + (cs.ch + 1) + ' of ' + CAREER.length : 'All done'}</span></div>${career}</div>
      <p class="ms-note">Chapters at your own pace, for XP and items you can only get here.</p><div class="chlist">${chapters}</div>`;
  }

  // ---------------------------------------------------------------- Locker tab
  // Tap anything to see it on the arena above; tap something you own to wear it. Locked items show how to get them.
  function lockerFx() { // what the arena shows while you browse: a flame burning for flames, none for trails
    nav.fx = nav.tab !== 'locker' ? null : nav.cat === 'trail' ? 0 : null; // browsing trails keeps the ball cool so the trail shows
  }
  function endTry() {
    if (!nav.try) return;
    nav.try = null;
  }
  function tryItem(t, id) {
    endTry();
    if (profile.eq[t] !== id) nav.try = { t, id };
  }
  function renderLocker() {
    const cats = $('lkCats');
    cats.innerHTML = CATS.map((t) => {
      const fresh = profile.fresh.some((k) => k.startsWith(t + ':'));
      return `<button role="tab" data-cat="${t}" aria-selected="${t === nav.cat}"><canvas width="56" height="56"></canvas>${TNAME[t]}${fresh ? '<span class="new"></span>' : ''}</button>`;
    }).join('');
    cats.querySelectorAll('button').forEach((b) => {
      const t = b.dataset.cat;
      drawThumb(b.querySelector('canvas'), t, profile.eq[t]);
      b.addEventListener('click', () => { if (nav.cat === t) return; endTry(); nav.cat = t; lockerFx(); Sound.click(); renderLocker(); $('lkGrid').scrollTop = 0; });
    });
    const t = nav.cat, items = UNLOCKS.filter((u) => u.t === t);
    const grid = $('lkGrid');
    grid.innerHTML = items.map((u) => {
      const has = isOwned(t, u.id), eq = profile.eq[t] === u.id, sel = nav.try && nav.try.t === t && nav.try.id === u.id;
      const fresh = profile.fresh.includes(t + ':' + u.id), nm = COS[t][u.id].name;
      return `<button class="item${has ? '' : ' locked'}${eq ? ' eq' : ''}${sel ? ' sel' : ''}" data-id="${u.id}" aria-pressed="${eq}" aria-label="${nm}, ${RARITY[u.r]}${has ? (eq ? ', equipped' : '') : ', locked: ' + unlockReq(u)}">` +
        `<canvas width="112" height="112"></canvas><span class="nm">${has ? nm : unlockReq(u)}</span>` +
        (has ? (fresh ? '<span class="new"></span>' : '') : `<span class="lock">${ICON.lock}</span>`) + '</button>';
    }).join('');
    grid.querySelectorAll('.item').forEach((b) => {
      drawThumb(b.querySelector('canvas'), t, b.dataset.id);
      b.addEventListener('click', () => lockerTap(t, b.dataset.id));
    });
    lockerInfo();
    // seen: new items lose their dot once their shelf has been opened
    const before = profile.fresh.length;
    profile.fresh = profile.fresh.filter((k) => !k.startsWith(t + ':'));
    if (profile.fresh.length !== before) { saveAll(); syncBadges(); }
  }
  // how far toward a locked item, where it can be counted: the player's level, the best Daily Dunk streak, the career
  // chapter, or a trophy's record (a one-moment trophy has none). Display only: unlocks are decided as before.
  function unlockProgress(u) {
    let have, need, txt;
    if (u.lvl) { const v = lvlOf(profile.xp); have = v.l - 1 + (v.need > 0 ? v.into / v.need : 0); need = u.lvl - 1; txt = 'Level ' + v.l + ' of ' + u.lvl; }
    else if (u.dd) { have = dunk.top || 0; need = u.dd; txt = 'Best streak: ' + have + ' of ' + need + ' days'; }
    else if (u.ch != null) { const cs = careerState(); have = cs.ch + (cs.ch === u.ch ? cs.done.filter(Boolean).length / 4 : 0); need = u.ch + 1; txt = cs.ch === u.ch ? 'Chapter ' + (u.ch + 1) + ': ' + cs.done.filter(Boolean).length + ' of 4 done' : 'On chapter ' + (cs.ch + 1) + ' of ' + need; }
    else if (u.ach === 'nova5') { have = Math.min(5, profile.tot.rbest || 0); need = 5; txt = 'Best streak: ' + have + ' of 5 swishes'; }
    else return '';
    if (!(need > 0)) return '';
    const lit = Math.min(4, Math.floor(Math.max(0, have / need) * 5));
    return `<span class="li-p"><span class="tro-pm">${[0, 1, 2, 3, 4].map((k) => `<i${k < lit ? ' class="on"' : ''}></i>`).join('')}</span><small>${txt}</small></span>`;
  }
  function lockerInfo() {
    const t = nav.cat, id = nav.try && nav.try.t === t ? nav.try.id : profile.eq[t], u = UNLOCK_BY[t + ':' + id];
    const has = isOwned(t, id), eq = profile.eq[t] === id, nm = COS[t][id].name + ' ' + TNAME[t].toLowerCase();
    const items = UNLOCKS.filter((x) => x.t === t), own = items.filter((x) => isOwned(t, x.id)).length;
    const sub = has ? `<span class="rar r${u.r}">${RARITY[u.r]}</span> · ${own} of ${items.length} unlocked` : `<span class="rar r${u.r}">${RARITY[u.r]}</span> · ${unlockHow(u)}`;
    const act = eq ? '<button class="li-a on" tabindex="-1">Equipped</button>' : has ? '<button class="li-a" id="lkEquip">Equip</button>' : `<span class="li-a lock">${ICON.lock}Preview</span>`;
    $('lkInfo').innerHTML = `<div class="li-t"><b>${nm}</b><span class="li-s">${sub}</span>${has ? '' : unlockProgress(u)}</div>${act}`;
    const eb = $('lkEquip');
    if (eb) eb.addEventListener('click', () => lockerTap(t, id));
  }
  function lockerTap(t, id) {
    const has = isOwned(t, id);
    if (has) {
      endTry();
      const changed = profile.eq[t] !== id;
      profile.eq[t] = id; saveAll();
      if (changed) { Sound.click(); buzz(10); }
    } else { tryItem(t, id); Sound.click(); }
    renderLocker(); refreshProfileHud();
  }

  // ---------------------------------------------------------------- Profile tab
  const inkFor = (hex) => { const n = parseInt(hex.slice(1), 16), l = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255); return l > 170 ? '#0b0f1a' : '#ffffff'; };
  const avStyle = () => { const c = CARD_COLORS[0]; return `--av:${c};--av-ink:${inkFor(c)}`; };
  const playerName = () => profile.card.name || 'Player';
  // Profile, top to bottom: who you are (card, level), how you play (stats, with trophies and recent runs a tap
  // away), settings (wallet, sound, vibration) and help (how to play, odds & fairness).
  // the player card's last line: what the next level up unlocks in the Locker (nothing past the last one)
  function nextUnlockHtml(l) {
    const at = UNLOCKS.filter((u) => u.lvl > l).reduce((m, u) => Math.min(m, u.lvl), Infinity);
    if (!isFinite(at)) return '';
    const names = UNLOCKS.filter((u) => u.lvl === at).map(itemName);
    return `<span class="pnext">${ICON.shirt}<span>Level ${at} unlocks the ${names.join(' and the ')}</span></span>`;
  }
  // the player card's best moments: the longest swish streak and the most rings in one regular run, once set
  function cardBestHtml() {
    const parts = [];
    const sk = (profile.tot && profile.tot.streak) || 0, rr = stats.ringRun || 0;
    if (sk >= 2) parts.push(`<span class="nw">Best streak <b class="num">${sk}</b></span>`);
    if (rr >= 1) parts.push(`<span class="nw">Most rings <b class="num">${rr}</b></span>`);
    return parts.length ? `<span class="pbest">${ICON.flame}<span class="pbw"><span class="pbl">${parts.map((x, i) => `<span class="pbi">${i ? '<i class="pbs">\u00a0·\u00a0</i>' : ''}${x}</span>`).join('')}</span></span></span>` : ''; // each record kept whole; on a narrow card the second drops to its own line and its dot is clipped off the start of that line, so no dot hangs at the end of the first
  }
  function renderProfileView() {
    const v = lvlOf(profile.xp), T = TITLE_BY[profile.card.title] || TITLES[0];
    const got = ACH.filter((a) => profile.ach[a.id]).length, fresh = profile.fresh.length > 0;
    const row = (page, ic, name, val) => `<button data-page="${page}"><span class="mi mi-${page}">${ic}</span><span class="mn">${name}</span><span class="mv num">${val || ''}</span><span class="chev">${ICON.chev}</span></button>`;
    $('pBody').innerHTML = `<div class="vcol"><h2 class="vtitle">Profile</h2><div class="dk-cols"><div class="dk-col">
      <button class="pcard" id="pfCard" aria-label="Edit your player card" style="${avStyle(profile.card.color)}"><span class="pav" style="${avStyle(profile.card.color)}">${emblemSvg(profile.card.emblem)}</span>
        <span class="pid"><span class="pname">${esc(playerName())}</span><span class="ptitle">${ICON.medal}${T.name}</span>${cardBestHtml()}
          <span class="plv"><span>Level ${v.l}</span><span class="num">${v.into} / ${v.need} XP</span></span><span class="pxp"><i style="width:${(v.into / v.need * 100).toFixed(1)}%"></i></span>${nextUnlockHtml(v.l)}</span>
        <span class="chev">${ICON.chev}</span></button>${rakeHtml(v)}
      <div class="menu-list"><button id="pfLocker"><span class="mi mi-locker">${ICON.shirt}</span><span class="mn">Locker</span><span class="mv">${fresh ? '<i class="dot" aria-label="New items"></i>' : ''}</span><span class="chev">${ICON.chev}</span></button>${row('trophies', ICON.medal, 'Trophies', (tview().open > 0 ? '<i class="dot gap" aria-label="SOL to claim"></i>' : '') + got + ' of ' + ACH.length)}${row('stats', ICON.chart, 'Stats', stats.runs === 1 ? '1 run' : stats.runs + ' runs')}</div>
      </div><div class="dk-col"><div class="menu-list">${row('wallet', ICON.wallet, 'Wallet', fmtBal(bank.balance()) + ' SOL')}${row('settings', ICON.gear, 'Settings')}</div>
      <div class="menu-list">${row('how', ICON.book, 'How to play')}${row('odds', ICON.shield, 'Odds &amp; fairness')}</div></div></div></div>`;
    $('pfCard').addEventListener('click', () => openPanel('card'));
    $('pfLocker').addEventListener('click', () => setTab('locker'));
    if ($('rbBtn')) $('rbBtn').addEventListener('click', () => claimRakeback($('rbBtn')));
  }
  // what has built up toward the next level, or what a level up has released to claim
  function rakeHtml(v) {
    const rb = bank.rakeback.view(), ready = rb.ready > 0;
    const lost = rb.loss > 0.00005 ? ` · ${nwSol(fmtBet(rb.loss))} lost since level ${v.l}` : '';
    const back = rb.share < LV.LOSS - 1e-9 ? `${pctTxt(rb.share)} of your run losses and ${pctTxt(LV.LOSS)} of challenge losses come back at each level up` : `${pctTxt(LV.LOSS)} of what you lose comes back at each level up`;
    const sub = ready ? (rb.acc > 0 ? `${nwSol(fmtBet(rb.acc))} more at level ${v.l + 1}` : 'Yours from levelling up') : rb.acc > 0 ? `Claim it at level ${v.l + 1}${lost}` : back;
    return `<div class="rake${ready ? ' ready' : ''}"><span class="rk-i">${ICON.gift}</span><span class="rk-t"><b>Rakeback<span class="num">${fmtClaim(ready ? rb.ready : rb.acc)} SOL</span></b><small>${sub}</small></span>${ready ? `<button class="btn btn-green rk-b" id="rbBtn">Claim</button>` : ''}</div>`;
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  // the player card editor: name, emblem, colour and title
  function cardHtml() {
    const c = profile.card;
    return `<div class="pe-prev"><span class="pav" id="peAv" style="${avStyle(c.color)}">${emblemSvg(c.emblem)}</span><span class="pid"><span class="pname" id="peName">${esc(playerName())}</span><span class="ptitle" id="peTitle">${ICON.medal}${(TITLE_BY[c.title] || TITLES[0]).name}</span></span></div>
      <h3>Name</h3><label class="pe-name"><input id="peIn" maxlength="16" autocomplete="off" spellcheck="false" placeholder="Player" value="${esc(c.name)}"><span>16 max</span></label>
      <h3>Emblem</h3><div class="pe-ems" style="${avStyle(c.color)}">${Object.keys(EMBLEMS).map((k) => `<button data-em="${k}" aria-pressed="${k === c.emblem}" aria-label="${k}">${emblemSvg(k)}</button>`).join('')}</div>
      <h3>Title</h3><div class="pe-titles">${TITLES.map((T) => { const open = titleOpen(T); return `<button data-ti="${T.id}" aria-pressed="${T.id === c.title}"${open ? '' : ` aria-disabled="true" aria-label="${T.name}, locked: ${titleReq(T)}"`}>${open ? '' : ICON.lock}${T.name}</button>`; }).join('')}</div>
      <p class="reset-note" id="peReq" aria-live="polite">Locked titles come from trophies, levels and the career. Tap one to see how.</p>`;
  }
  function wireCard() {
    const c = profile.card, redraw = () => { $('panelBody').innerHTML = cardHtml(); wireCard(); renderProfileView(); refreshProfileHud(); };
    const inp = $('peIn');
    inp.addEventListener('input', () => { c.name = inp.value.replace(/\s+/g, ' ').slice(0, 16); $('peName').textContent = c.name.trim() || 'Player'; });
    inp.addEventListener('change', () => { c.name = c.name.trim(); saveAll(); renderProfileView(); });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
    document.querySelectorAll('#panelBody [data-em]').forEach((b) => b.addEventListener('click', () => { c.emblem = b.dataset.em; saveAll(); Sound.click(); redraw(); }));
    document.querySelectorAll('#panelBody [data-ti]').forEach((b) => b.addEventListener('click', () => {
      const T = TITLE_BY[b.dataset.ti];
      if (!titleOpen(T)) { // a locked title says how to earn it, under the titles (a phone has no hover tooltip)
        document.querySelectorAll('#panelBody [data-ti].peek').forEach((x) => x.classList.remove('peek'));
        b.classList.add('peek'); const r = titleReq(T);
        $('peReq').innerHTML = `<b>${T.name}</b> unlocks when you ${r.charAt(0).toLowerCase() + r.slice(1)}.`; Sound.click(); return;
      }
      c.title = b.dataset.ti; saveAll(); Sound.click(); redraw();
    }));
  }

  // ---------------------------------------------------------------- pause card
  function showPause(on) {
    const el = $('pauseCard');
    if (on) {
      $('pauseSub').textContent = run.mode === 'pot' ? 'Daily pot · ' + pointsText(run.score) + ' · ' + ordinal(run.place || potPlace()) + ' place'
        : run.mode === 'dunk' ? 'Daily Dunk #' + run.dk.n + ' · ' + pointsText(run.score) + (run.dk.counted ? ' · today’s try' : ' · free')
        : run.mode === 'duel' ? 'Duel · ring ' + (run.hoops + 1) + ' · ' + fmtAmt(run.prize) + ' SOL to win'
        : run.mode === 'special' ? SP.BY[run.recipe].name + ' · ring ' + Math.min(run.st.hoops.length, run.hoops + 1) + ' of ' + run.st.hoops.length + ' · ' + fmtAmt(run.prize) + ' SOL to win'
        : practicing() ? 'Level ' + run.level + ' · practice' : 'Level ' + run.level + ' · ' + fmtSol(run.bet * run.total) + ' SOL pot';
      syncSettings();
    }
    show(el, on);
  }
  $('resumeBtn').addEventListener('click', () => { if (phase === 'paused') resume(); });

  // browsers without :has() (iOS before 15.4): which cards are up, as classes on the body, for the style rules that
  // stand in for the :has() ones (the court dims behind a card, the phone HUD steps aside)
  const HAS_OK = (() => { try { return CSS.supports('selector(:has(a))'); } catch (e) { return false; } })();
  if (!HAS_OK && window.MutationObserver) {
    const up = { 'res-up': $('result'), 'cp-up': $('checkpoint'), 'pause-up': $('pauseCard'), 'lobby-up': $('lobby') };
    const cards = Array.from(document.querySelectorAll('.card'));
    const sync = () => {
      for (const k in up) if (up[k]) document.body.classList.toggle(k, !up[k].classList.contains('hide'));
      document.body.classList.toggle('card-up', cards.some((c) => !c.classList.contains('hide')));
    };
    const mo = new MutationObserver(sync);
    for (const el of new Set(cards.concat(Object.values(up)))) if (el) mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    sync();
  }

  // ---------------------------------------------------------------- boot (keeps balance across a republish)
  function boot(snap) {
    if (snap && typeof snap.balance === 'number') {
      wallet.balance = snap.balance; Object.assign(stats, snap.stats || {}); Object.assign(prefs, snap.prefs || {}); Object.assign(settings, snap.settings || {});
      if (snap.profile) fixProfile(Object.assign(profile, snap.profile));
    }
    if (typeof wallet.balance !== 'number' || !(wallet.balance >= 0)) wallet.balance = CFG.demoStart; // a saved NaN comes back as null, which passes >= 0
    if (snap && typeof snap.balance === 'number') { store.set('run', null); store.set('live', null); } // the snapshot already refunded the run in progress
    const beat = store.get('beat', null), elsewhere = beat && beat.id !== TAB && Date.now() - beat.t < 2500; // another tab is flying it now
    const left = elsewhere ? null : LocalBank.recover();
    if (left) {
      stats.returned = round9(stats.returned + left.payout); stats.deepest = Math.max(stats.deepest, left.level);
      if (left.payout > 0) stats.best = Math.max(stats.best, left.total);
      stats.history.unshift({ t: Date.now(), di: left.di, bet: left.bet, payout: left.payout, level: left.level, mult: left.payout > 0 ? left.total : 0, result: left.cashed ? 'cashout' : 'bust', seedHash: left.seedHash, serverSeed: left.serverSeed, clientSeed: left.clientSeed, nonce: left.nonce });
      stats.history.length = Math.min(stats.history.length, 30);
      saveAll();
      setTimeout(() => toast(left.cashed ? 'Your last run was cashed out for you: ' + fmtAmt(left.payout) + ' SOL at ' + fmtMult(left.total) : 'Your last run ended when the page closed, on level ' + left.level), 400);
    }
    grantUnlocks(); syncSettings(); applyFlameTheme(); buildLobby(); setTab('play', true); refreshLobby(); setHudMode(false); refreshPot(); refreshSpecial(); refreshDuel();
    const dk = elsewhere ? null : dunkRecover();
    if (dk) setTimeout(() => toast('Your Daily Dunk #' + dk.n + ' try ended when the page closed and counts: ' + pointsText(dk.score)), 400);
    (elsewhere ? Promise.resolve(null) : LocalBank.recoverLive()).then((g) => {
      if (!g) return;
      const c = g.c, sh = c.serverSeed ? hex(sha256(utf8(c.serverSeed))) : '', bet = g.kind === 'pot' ? g.fee : c.fee;
      stats.returned = round9(stats.returned + g.payout);
      const base = { t: Date.now(), kind: g.kind, di: 0, bet, payout: g.payout, level: 1, mult: bet > 0 ? g.payout / bet : 0, rings: 0, seedHash: sh, serverSeed: c.serverSeed || c.seed || '', clientSeed: c.clientSeed || '', nonce: c.nonce || 0 };
      if (g.kind === 'special') Object.assign(base, { slot: c.slot, recipe: c.recipe, g: c.g, n: c.n, mult: 0, result: 'lost' });
      else if (g.kind === 'duel') base.result = g.status;
      else Object.assign(base, { theme: c.theme, score: 0, place: g.place, result: 'done' });
      stats.history.unshift(base); stats.history.length = Math.min(stats.history.length, 30);
      saveAll(); setBalance(); refreshPot(); refreshSpecial(); refreshDuel();
      const what = { special: 'special level', duel: 'duel', pot: 'pot attempt' }[g.kind];
      const tail = g.kind === 'special' ? 'counts as a miss' : g.kind === 'pot' ? 'counts as a flight of no rings' : 'counts as a flight of no rings: ' + (g.status === 'won' ? 'you still won' : g.status === 'draw' ? 'a draw' : 'a loss') + (g.payout > 0 ? ', ' + fmtAmt(g.payout) + ' SOL back' : '');
      setTimeout(() => toast('Your last ' + what + ' ended when the page closed and ' + tail), left ? 2600 : 400);
    }).catch(() => {});
    setInterval(() => { if (phase === 'lobby' && !document.hidden) { refreshPot(); if (nav.tab === 'challenges') { refreshSpecial(); refreshDuel(); } if (nav.tab === 'missions' && !nav.page) renderMissions(true); } }, 30000); // entrants, pot and time left move on
    attract.wait = 0;
    dunkFromHash(); window.addEventListener('hashchange', dunkFromHash);
    pracRecFromHash(); window.addEventListener('hashchange', pracRecFromHash);
    if (!dunkBeat && !prefs.tourSeen && stats.runs === 0 && !/notour/.test(location.search)) setTimeout(() => { if (phase === 'lobby' && !nav.page) showTour(0); }, 700);
    requestAnimationFrame((t) => { last = t; frame(t); });
  }
  // ---------------------------------------------------------------- two tabs on one demo wallet
  // Every change is saved as it's made, so another tab's save is taken in here at once: without this, a second tab
  // saved its own stale balance and stats over the first one's. A tab in flight beats, so a tab opened meanwhile
  // leaves that run alone instead of settling it as abandoned.
  const TAB = randomHex(8), flying = () => phase === 'ready' || phase === 'play' || phase === 'clearing' || phase === 'checkpoint' || phase === 'paused';
  const swap = (o, v) => { for (const k of Object.keys(o)) if (!(k in v)) delete o[k]; Object.assign(o, v); };
  let syncT = 0;
  window.addEventListener('storage', (e) => {
    if (!e.key || e.key.indexOf('soldunk.') !== 0) return;
    const k = e.key.slice(8), v = store.get(k, null);
    if (k === 'dunk') { // free and kept on this device in both modes: another tab flew today's counted Daily Dunk
      if (v && typeof v === 'object' && !Array.isArray(v)) { dunkLoad(v); if (phase === 'lobby' && nav.tab === 'challenges') renderChallenges(true); }
      return;
    }
    if (bank.real) return;
    if (k === 'balance') { if (typeof v === 'number' && v >= 0) wallet.balance = v; }
    else if (k === 'nonce') { if (typeof v === 'number') wallet.nonce = Math.max(wallet.nonce, v); }
    else if (k === 'stats' || k === 'prefs' || k === 'settings') { if (v && typeof v === 'object' && !Array.isArray(v)) swap(k === 'stats' ? stats : k === 'prefs' ? prefs : settings, v); }
    else if (k === 'profile') { if (v && typeof v === 'object' && !Array.isArray(v)) fixProfile(Object.assign(profile, v)); }
    else if (k === 'pot' || k === 'potLast') DemoPot.s = null;
    else return;
    clearTimeout(syncT);
    syncT = setTimeout(() => {
      setBalance();
      if (phase === 'lobby') { syncSettings(); refreshLobby(true); refreshPot(); refreshSpecial(); refreshDuel(); }
    }, 50);
  });
  setInterval(() => { if ((!bank.real || run.mode === 'dunk') && flying()) store.set('beat', { id: TAB, t: Date.now() }); }, 1000); // the Daily Dunk is kept on the device in both modes
  window.addEventListener('pagehide', () => { const b = store.get('beat', null); if (b && b.id === TAB) store.set('beat', null); });
  const hot = window.claude && window.claude.hot;
  if (hot && hot.snapshot) {
    hot.snapshot(() => {
      // a run in progress can't survive a reload, so the snapshot refunds its bet
      const inRun = !bank.real && (phase === 'ready' || phase === 'play' || phase === 'clearing' || phase === 'checkpoint' || phase === 'paused');
      return { balance: round9(wallet.balance + (inRun ? run.bet : 0)), stats, prefs, settings, profile };
    });
  }
  if (hot && hot.ready) hot.ready(boot); else boot((hot && hot.data) || {});
  window.__solDunk = {
    run, stats, wallet, view, E, PAY, ball, profile, nav, settings, prefs, geom: () => ({ scale, offX, offY, runL, runR, runBX, ahead: (VIEW_W - BALL_SX) * scale, inWin, stL, stT, stW, stH }),
    phase: () => phase,
    real: () => bank === ServerBank && !!ServerBank.token, // signed in with a real wallet
    dbg,
    unfreeze: () => { dbg.frozen = false; goPlay(); },
    tap: () => flapInput(),
    tour: () => showTour(0), // the quick tour, as How to play opens it
    autoplay: (skill) => { autoBot = skill ? BOT.createBot(skill, E.makeRng('auto' + Math.random())) : null; },
    fx: (streak) => { dbg.fx = streak; }, // show the flame for a streak without touching the run
    hold: (on) => { dbg.hold = !!on; },   // stop the clock with the last frame on screen
    step: (n, dt) => { dbg.steps = n | 0; dbg.stepDt = dt > 0 ? dt : 1 / 60; },  // while held: play n frames of 1/60 s (or dt)
    stepsLeft: () => dbg.steps | 0,
    pot: () => potState, // the daily pot as the client sees it
    potField: () => (DemoPot.fld ? DemoPot.fld.list.map((f) => ({ who: f.who, at: f.at.map((a) => [Math.round(a.t / 1000), a.rings, a.score]) })) : null), // the demo's simulated field
    special: () => specState, // today's special level as the client sees it
    duel: () => duelState, // the duel as the client sees it
    dunk: () => ({ store: dunk, beat: dunkBeat, today: dunkToday() }), // the Daily Dunk record and a challenge from a link
    drillRecLink: (k) => { const r = drillRec(k); return r ? drillRecShareText(r, k) : ''; }, // a drill best's link, as Share drill sends it
    dunkBoardText: () => dunkBoardText(), // today's friends board as the text Share today's board sends
    dunkOuts: () => { const t = dunkToday(); return dunkOuts(t.day, DU.generate(ddSeed(t.day)).hoops.length); }, // where the day's autopilot field went out, for tests
    tipOffs: () => tipOffs, // tip-offs started on this page, for tests
    goalLine: () => goalLine(), // the line under a level's banner when nothing else claims it, for tests
    dunkPace: () => { const t = dunkToday(), p = dunkPace(t.day); return p ? { taps: p.taps.slice(), score: p.score, day: t.day } : null; }, // today's gold pace, for tests
    drillDef: (seed, k, L) => drillDef(seed, k, L), // a ring drill's level, for tests
    drillOffer: () => drillOffer(), // the drill the result card offers after this miss, for tests
    bustTip: (kind, h, hair, over) => bustTip(kind, h || null, !!hair, over == null ? null : over), // the line under a miss, for tests (it counts the miss, as a real one does)
    dunkLink: (seed, taps, name) => shareBase() + '#beat=' + dunkPack(seed, taps, name), // a challenge link, for tests
    ghost: () => (ghost ? { rings: ghost.st.outcomes.length, done: ghost.st.done, tick: ghost.st.tick, a: ghost.a, label: ghost.label } : null), // the rival's flight in a duel
    missions: () => mview(), // daily and weekly missions, with SOL and the play that unlocks it
    rakeback: () => bank.rakeback.view(), // { acc: building up, ready: released by a level up, paid: claimed }
    level: () => lvlOf(profile.xp),
    trophies: () => tview(), // trophy SOL: what each pays, what can be claimed and what's been claimed
    mode: () => run.mode, // 'run', 'special' or 'practice'
    bal: () => bank.balance(),
    sfx: (name, args, secs) => Sound.render(name, args, secs), // a sound's samples, rendered offline
    ballScreen: () => ({ x: view.bsx, y: view.bsy }),
    equip: (t, id) => { if (COS[t] && COS[t][id]) profile.eq[t] = id; }, // test hook: try a ball, wings or trail without unlocking it
    thumb: (el, t, id) => drawThumb(el, t, id) // test hook: draw a locker picture into a canvas
  };
  document.documentElement.classList.remove('boot'); // the page can take taps now (see html.boot in style.css)
})();
