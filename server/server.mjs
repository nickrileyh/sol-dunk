// SOL DUNK game server.
//
//   Wallet sign-in (an ed25519-signed sign-in message), SOL deposits to the house's hot wallet, withdrawals from it,
//   provably fair level seeds, and a server-side replay of every level before anything is paid.
//
//   npm start          NETWORK=devnet (the default); a local Postgres is started in data/ unless DATABASE_URL is set
//   npm run dev        MOCK_CHAIN=1: no Solana at all, /api/dev/faucet credits test SOL
//
// Every setting is in deploy/.env.example; the launch steps are in docs/LAUNCH.md and the threat model in
// server/SECURITY.md. Storage is Postgres (lib/db.mjs), money on chain is lib/payments.mjs, the operator API is
// lib/admin.mjs.
import http from 'node:http';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { PublicKey } from '@solana/web3.js';
import { loadConfig, LAMPORTS } from './lib/config.mjs';
import { sharpAdd, sharpPvp, sharpWhy, sharpResults, sharpLead } from './lib/sharp.mjs';
import { createLog } from './lib/log.mjs';
import { openDb, OPEN } from './lib/db.mjs';
import { RpcChain, MockChain, loadHouseKey, validAddress, checkNetwork } from './lib/chain.mjs';
import { createPayments } from './lib/payments.mjs';
import { levelSignals, addSignals, botScore, swishWhy, flightWhy } from './lib/botcheck.mjs';
import { securityHeaders, pagePolicy, createLimiter, geoGate, originGuard, clientIp, requestLog, safeEqual, countryOf, netKey, net48Key, publicIp, bodyDepth, logPath } from './lib/http.mjs';
import { mountAdmin } from './lib/admin.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const E = require('../src/engine.cjs');
const PAY = require('../src/paytable.cjs');
const POTS = require('../src/pots.cjs');
const MS = require('../src/missions.cjs');
const TR = require('../src/trophies.cjs');
const SP = require('../src/special.cjs');
const DU = require('../src/duel.cjs');
const LV = require('../src/levels.cjs');

export class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const hmacHex = (key, msg) => crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(msg).digest('hex');
const sha256Hex = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
// identical to the client: HMAC-SHA256(serverSeed, clientSeed:nonce:level)
const levelSeed = (run, L) => hmacHex(run.serverSeed, `${run.clientSeed}:${run.nonce}:${L}`);
export const solText = (l) => String(+(l / LAMPORTS).toFixed(6));
const utcDayStart = (ts = Date.now()) => { const d = new Date(ts); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
const OVER = ['cashout', 'maxwin', 'final'];

export async function createServer(CFG, log) {
  // ---------------------------------------------------------------- storage
  let dbUrl = CFG.databaseUrl, devPg = null;
  if (!dbUrl) {
    const { startDevPostgres } = await import('./lib/devpg.mjs');
    devPg = await startDevPostgres(path.join(CFG.dataDir, `pg-${CFG.mock ? 'mock' : CFG.network}`));
    dbUrl = await devPg.createDb('soldunk');
    log.info('using a local Postgres (set DATABASE_URL for a real one)', { port: devPg.port });
  }
  const db = await openDb(dbUrl, log, { max: CFG.dbPoolMax, waitMs: CFG.dbWaitMs });
  const tx = db.tx;
  // closed beta: wallets named in ALLOWLIST are added to the list (the operator API adds and removes others)
  for (const a of CFG.allowlist) if (validAddress(a)) await db.pool.query(`insert into allowlist (address, note) values ($1, 'ALLOWLIST') on conflict do nothing`, [a]);

  // the sign-in token key: from TOKEN_SECRET, or made once and kept in the database (development)
  let TOKEN_SECRET = CFG.tokenSecret;
  if (!TOKEN_SECRET) {
    TOKEN_SECRET = await tx(async (t) => {
      let s = await t.setting('tokenSecret');
      if (!s) { s = crypto.randomBytes(32).toString('hex'); await t.putSetting('tokenSecret', s); }
      return s;
    });
  }
  // the day clock (pots, missions, specials) is real time; in development /api/dev/pot/advance moves it on a day
  let potClock = CFG.devEndpoints ? Number(await tx((t) => t.setting('potClock', 0))) || 0 : 0;
  const potNow = () => Date.now() + potClock;

  // ---------------------------------------------------------------- chain
  const house = loadHouseKey(CFG, log);
  const chain = CFG.mock ? new MockChain(CFG, house) : new RpcChain(CFG, house, log);

  // pause switches (the operator's kill switches), cached briefly
  let pauseCache = { at: 0, v: null };
  async function pauses() {
    if (Date.now() - pauseCache.at > 2000) pauseCache = { at: Date.now(), v: Object.assign({ play: false, deposits: false, withdrawals: false }, await tx((t) => t.setting('pause', {}))) };
    return pauseCache.v;
  }
  const isPaused = async (k) => !!(await pauses())[k];
  const payments = createPayments({ db, chain, CFG, log, isPaused });

  // ---------------------------------------------------------------- the bankroll
  // free = reserves (hot + cold) - everything owed. One bet's biggest possible win may use at most RISK_FRACTION of
  // it (and never more than MAX_PAYOUT); the cover check makes sure every open bet could be paid at once.
  let limitCache = { at: 0, v: null };
  // one count at a time for callers that take a cached answer: when it runs out, a burst of public requests (the
  // config every page load asks for) would otherwise each read every balance and sum everything owed
  let bankrollReading = null;
  async function bankroll({ fresh = false } = {}) {
    if (!fresh && limitCache.v && Date.now() - limitCache.at < 10_000) return limitCache.v;
    if (!fresh && bankrollReading) return bankrollReading;
    const p = (async () => {
      const res = await chain.reserves(), owed = await tx((t) => t.owed(res.slot));
      const v = { reserves: res, owed, free: res.total - owed.total };
      limitCache = { at: Date.now(), v };
      return v;
    })();
    if (!fresh) { bankrollReading = p; const done = () => { if (bankrollReading === p) bankrollReading = null; }; p.then(done, done); }
    return p;
  }
  // Cover went back to the house (a run ended or parked): the shared reading is read again on its next use, once this
  // commits
  const coverBack = (t) => t.afterCommit(() => { limitCache.at = 0; bankrollReading = null; });
  // The free bankroll from the shared reading above (at most 10 s old, read again after every bet and every run that
  // ends), or null if it can't be read. A bet, a special or a Keep going that can't fit in it is turned down before it
  // queues for the bankroll lock: turned down only under the lock, the refusal cost nothing, so funded wallets sending
  // bets just over the moment's top bet kept every other player's run start, and with the database's connections all
  // waiting, every other request too, in line (security round 181: 150 wallets with 0.075 SOL each made run starts take
  // 1.8 s and the balance 1.6 s). The check under the lock still decides what goes through.
  const freeNow = async () => { try { return (await bankroll()).free; } catch { return null; } };
  function maxBetFor(u, di, free) {
    const payoutCap = Math.min(CFG.maxPayout, Math.floor(CFG.riskFraction * Math.max(0, free)));
    let m = Math.min(CFG.maxBet, Math.floor(payoutCap / E.DIFFS[di].maxWin));
  if (E.DIFFS[di].id === 'easy') m = Math.min(m, CFG.easyMaxBet);
    if (u && u.flagged) m = Math.min(m, CFG.minBet * 10);
    return Math.max(0, m);
  }

  // ---------------------------------------------------------------- tokens
  function makeToken(u) {
    const body = `${u.address}.${Date.now() + CFG.tokenDays * 86400_000}.${u.tv || 0}`;
    return Buffer.from(`${body}.${hmacHex(TOKEN_SECRET, body)}`).toString('base64url');
  }
  function readToken(tok) {
    try {
      const parts = Buffer.from(tok, 'base64url').toString().split('.');
      if (parts.length !== 4) return null;
      const [address, exp, ver, sig] = parts;
      if (!address || !(+exp > Date.now())) return null;
      if (!safeEqual(sig, hmacHex(TOKEN_SECRET, `${address}.${exp}.${ver}`))) return null;
      return { address, ver: +ver };
    } catch { return null; }
  }
  // the signed-in player, inside a transaction (locked unless lock: false)
  async function auth(t, req, { lock = true } = {}) {
    const h = req.get('authorization') || '';
    const tk = h.startsWith('Bearer ') ? readToken(h.slice(7)) : null;
    if (!tk) throw new HttpError(401, 'Sign in with your wallet first');
    const u = await t.user(tk.address, { lock, create: false });
    if (!u || (u.tv || 0) !== tk.ver) throw new HttpError(401, 'Sign in with your wallet again');
    if (CFG.access === 'allowlist' && !(await t.allowed(u.address))) throw new HttpError(403, 'SOL DUNK is in a closed beta. This wallet isn’t on the list.');
    return u;
  }
  const maybeAuth = async (t, req) => { try { return await auth(t, req, { lock: false }); } catch { return null; } };
  // rakeback (rules in src/levels.cjs): each level up releases a share of what the player lost since the last one, net
  // of what they won (5% of challenge losses; of run losses 5%, falling to 2% as their bet-weighted rating from regular
  // runs climbs to good), plus 0.05% of every bet; the loss part at most 2% of the level's bets. The level is the
  // server's own: XP from the runs and missions it verifies.
  const rakeView = (u) => {
    const s = LV.fix(u.rb), [rb, rp, gb, gp] = s.w;
    return { accLamports: Math.floor(s.acc), readyLamports: s.ready, paidLamports: s.paid, level: LV.lvlOf(u.xp || 0).l,
      lossLamports: Math.floor(Math.max(0, rb - rp) + Math.max(0, gb - gp)), betLamports: Math.floor(rb + gb), share: s.k, shareChallenges: LV.LOSS, vol: LV.VOL, cap: LV.CAP };
  };
  const rakeAdd = (u, kind, lamports) => { u.rb = LV.add(u.rb, kind, lamports); };
  const rakePay = (u, kind, lamports) => { if (lamports > 0) u.rb = LV.pay(u.rb, kind, lamports); };
  // a verified regular level: its rings go into the rakeback rating, counted by the run's bet, and the share follows it
  const rakeRings = (u, run, counted, missed) => { u.rb = LV.rate(LV.rings(u.rb, run.di, run.level, counted, missed, run.bet), SP.regular(LV.recOf(u.rb)).m); };
  function xpAdd(u, xp) {
    const before = LV.stepsOf(u.xp || 0);
    u.xp = (u.xp || 0) + Math.max(0, Math.floor(xp));
    if (LV.stepsOf(u.xp) > before) { u.rb = LV.fix(u.rb); LV.release(u.rb, true); }
  }
  // a new account: made in the last CFG.youngDays, or less than CFG.youngWagered bet against the house (duel and pot
  // stakes left out, and runs cashed out at checkpoint 1, which risk nothing for a player who never misses there). New accounts share one budget for winnings taken out (see /api/withdraw), and can lose in duels
  // and the pot only what they put in (see youngStake)
  const isYoung = (u) => u.createdAt >= Date.now() - CFG.youngDays * 86_400_000 || (u.wagered || 0) - ((u.sharp && u.sharp.pb) || 0) - (u.cp1 || 0) < CFG.youngWagered;
  // A duel or pot entry from a new account: what it could lose there in all (lost so far, open duels and this stake)
  // must come from what it put in, not from house winnings. Otherwise a skilled player could win on many fresh wallets
  // and lose it on purpose to a seasoned wallet of their own (posting a bad mark and taking it themselves), moving the
  // winnings past the new accounts' budget for the cost of the rake.
  async function youngStake(t, u, stake) {
    if (!CFG.youngProfit || !isYoung(u)) return;
    const s = u.sharp || {};
    const open = await t.q(`select coalesce(sum((doc->>'bet')::bigint), 0)::bigint as s from runs where address = $1 and kind = 'duel' and status in ('playing', 'waiting', 'matched')`, [u.address]);
    const atRisk = (s.pb || 0) - (s.pw || 0) + Number(open.rows[0].s) + stake;
    const own = Number(await t.paidInTotal(u.address)) - Number(await t.withdrawnTotal(u.address));
    if (atRisk > own) throw bad('New accounts can stake duels and the pot only from what they’ve deposited. Your winnings can go in once you’ve played a little more.');
  }
  const publicMe = (u) => ({ address: u.address, balance: u.balance, flagged: !!u.flagged, hold: !!u.hold, kyc: u.kyc || 'none', rakeback: rakeView(u) });

  // ---------------------------------------------------------------- app
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', CFG.trustProxy);
  app.use(originGuard(CFG));
  app.use(clientIp(CFG));
  app.use(securityHeaders(CFG));
  app.use(requestLog(log));
  app.use(express.json({ limit: '64kb' }));
  app.use(bodyDepth());
  app.use('/api', (req, res, next) => { res.set('cache-control', 'no-store'); next(); });
  const limit = createLimiter(CFG);
  // per-player limits count by the signed-in wallet (a wallet can hold several tokens), or by address without one
  // A sign-in the operator cancelled (revoke: a stolen token) counts apart from the player's sign-ins since (security round
  // 168): counted by wallet alone, a thief kept sending the dead token and the real player, signed in again, got "too many
  // requests" on play, the balance and withdrawals for as long as the token lasted.
  const who = (req) => { const h = req.get('authorization') || '', tk = h.startsWith('Bearer ') ? readToken(h.slice(7)) : null; return tk ? 'w:' + tk.address + ':' + tk.ver : 'ip:' + netKey(req.ip); };
  // One limit for everything a player sends: 600 a minute, counted by the signed-in wallet, or by address for requests
  // with no sign-in. Counted by address for everyone, players behind one public address (a phone carrier's, a campus's,
  // a café's) shared it with strangers: one with no account sent 600 quick requests a minute and every signed-in player
  // there got "too many requests" on level hand-ins until the level ran out of time, losing the bet (security round
  // 165), and on their balance and withdrawals for as long as the stranger kept going (round 166). A stranger can't
  // fill a wallet's own count. Signing in stays counted by address (30 steps a minute, two to a sign-in), so one address
  // can add about 15 wallets a minute; a flood from one address with many fresh wallets is for the proxy or CDN in front to stop.
  // Except signing out everywhere (security round 404): a thief flooding this count with a stolen token filled it for the
  // player too (same wallet, same sign-in count), so the player got "too many requests" when they tried to end it. It has
  // a limit of its own by wallet, and a thief can't use it to block anyone: their first call ends the token.
  const perPlayer = limit('ip', 600, 60_000, who);
  app.use('/api', (req, res, next) => (req.method === 'POST' && req.path === '/auth/signout' ? next() : perPlayer(req, res, next)));
  // Requests with no sign-in from a whole IPv6 /48: at most 3,000 a minute (security round 244). Counted by /64 alone,
  // one free tunnel /48 is 65,536 /64s at 600 each: asking for the duel page over and over from them, with no account,
  // slowed every player's bets from 9 ms to a third of a second. Signed-in requests still count by wallet only.
  const anon48 = limit('ip48', 3000, 60_000, (req) => net48Key(req.ip));
  app.use('/api', (req, res, next) => (net48Key(req.ip) && who(req).startsWith('ip:') ? anon48(req, res, next) : next()));
  const geo = geoGate(CFG);
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).then((out) => { if (!res.headersSent) res.json(out); }).catch((e) => {
    const status = e.status || 500;
    if (status >= 500) log.error('request failed', { err: e, p: logPath(req) });
    if (!res.headersSent) res.status(status).json({ error: status >= 500 ? 'Server error' : e.message });
  });
  const pausedPlay = async () => { if (await isPaused('play')) throw new HttpError(503, 'Play is paused for maintenance. Your balance is safe; try again soon.'); };

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  // readiness for a load balancer. It asks the database and the RPC node, and it's open to anyone, so one answer serves
  // every request for 2 s (a flood of probes would otherwise spend the house's RPC quota), and the reason a check
  // failed goes to the log, not to whoever asked (a database error can name internal hosts)
  const ready = { at: 0, p: null };
  app.get('/readyz', wrap(async (req, res) => {
    if (!ready.p || Date.now() - ready.at > 2000) {
      ready.at = Date.now();
      ready.p = (async () => { await db.pool.query('select 1'); await chain.health(); })().then(() => null, (e) => { log.warn('readyz: not ready', { err: e }); return 'not ready'; });
    }
    const err = await ready.p;
    if (err) { res.status(503); return { ok: false, error: err }; }
    return { ok: true };
  }));

  app.get('/api/config', wrap(async () => {
    const b = await bankroll().catch(() => null);
    return {
      network: CFG.network, house: chain.address, mock: CFG.mock, access: CFG.access,
      minBet: CFG.minBet, maxBet: CFG.maxBet, maxPayout: CFG.maxPayout, minDeposit: CFG.minDeposit, minWithdraw: CFG.minWithdraw,
      difficulties: E.DIFFS.map((d, i) => ({ id: d.id, name: d.name, maxWin: d.maxWin, maxBet: b ? maxBetFor(null, i, b.free) : 0, index: i })),
      engine: E.VERSION, paytable: PAY.META
    };
  }));

  // ---------------------------------------------------------------- sign-in: sign a one-time message with the wallet
  const NONCE_REUSE_MS = 90_000; // a sign-in message with more than this left is handed out again
  // A /48 as a whole asks at most 240 a minute (security round 243): counted by /64 alone, one free tunnel /48 is 65,536
  // /64s, and asks for made-up addresses from all of them filled the table every sign-in reads. IPv4 counts as before.
  const auth48 = limit('auth48', 240, 60_000, (req) => net48Key(req.ip) || netKey(req.ip));
  app.post('/api/auth/nonce', limit('auth', 30, 60_000), auth48, wrap(async (req) => {
    const { address } = req.body || {};
    if (!validAddress(address)) throw bad('Invalid wallet address');
    return tx(async (t) => {
      // No closed-beta check here: answered before the wallet signs, it told anyone which wallets are on the list
      // (security round 216). The list is checked once the signature proves the wallet is theirs (/api/auth/verify).
      const now = Date.now(), exp = now + 5 * 60_000;
      // A message still good for a while is handed out again instead of replaced: anyone can ask for any address's
      // message, and replacing it would break that wallet's sign-in while its owner is signing.
      const live = await t.peekNonce(address, { lock: true });
      if (live && live.exp - now > NONCE_REUSE_MS) return { message: live.message };
      // Sign-In With Solana style, so wallets show which site is asking
      const message = `${CFG.domain} wants you to sign in with your Solana account:\n${address}\n\nSign in to SOL DUNK. This doesn't send a transaction or cost anything.\n\nURI: ${CFG.publicUrl || 'http://' + CFG.domain}\nVersion: 1\nChain ID: ${CFG.signinChain}\nNonce: ${crypto.randomBytes(12).toString('hex')}\nIssued At: ${new Date(now).toISOString()}\nExpiration Time: ${new Date(exp).toISOString()}`;
      await t.putNonce(address, message, exp);
      return { message };
    });
  }));
  app.post('/api/auth/verify', limit('auth', 30, 60_000), wrap(async (req) => {
    const { address, signature } = req.body || {};
    // a signature is 64 bytes, at most 88 characters of base58; base58 decoding takes time growing with the square of the
    // length, so a long one could hold the whole server for seconds (security round 264)
    if (!validAddress(address) || typeof signature !== 'string' || signature.length > 100) throw bad('Invalid sign-in');
    return tx(async (t) => {
      // the newest message, or the one it replaced while that one lasts (a stranger can ask for a new one; round 220)
      const live = (await t.peekNonces(address)).filter((x) => x.exp >= Date.now());
      if (!live.length) throw bad('Sign-in expired. Try again.');
      let n = null;
      for (const x of live) {
        let ok = false;
        try { ok = nacl.sign.detached.verify(Buffer.from(x.message, 'utf8'), bs58.decode(signature), new PublicKey(address).toBytes()); } catch { ok = false; }
        if (ok) { n = x; break; }
      }
      if (!n) throw new HttpError(401, 'Signature check failed'); // the messages stay for their owner to sign
      if (!(await t.takeNonce(address, n.message))) throw bad('Sign-in expired. Try again.'); // one use only
      if (CFG.access === 'allowlist' && !(await t.allowed(address))) throw new HttpError(403, 'SOL DUNK is in a closed beta. This wallet isn’t on the list.');
      const u = await t.user(address);
      return { token: makeToken(u), ...publicMe(u) };
    });
  }));
  // A player can end every sign-in of theirs, here and on other devices (security round 403): a stolen token could pass the
  // player's balance to another account through duels it loses on purpose (about 90% of each stake) for TOKEN_DAYS, and
  // only an operator could stop it. Signing in with the wallet again gives a fresh token. The launch branch has the
  // fuller version (one sign-in or, with everywhere: true, all of them, and a Sign out button); this one always ends all.
  app.post('/api/auth/signout', limit('signout', 30, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req);
    u.tv = (u.tv || 0) + 1;
    // The player's duel marks still waiting for a rival stay up, noted as posted before this sign-out, and whoever beats
    // one of MARK_OUT_REVIEW or more is held for review (security round 407). A thief could post marks flown badly on purpose with a stolen token
    // and take them from their own wallet once the player signed out; giving the marks back instead (round 406) let any
    // player take back a badly flown mark for free by signing out.
    // Only marks posted from another network than this sign-out's (round 429): noting every mark held whoever beat an
    // honest player's mark after an ordinary sign-out, the usual case, while a thief's marks come from the thief's network.
    // A mark still being flown counts too (round 432): left unfinished, it lands as a flight of no rings once it's swept.
    // So does a mark a rival is racing right now (round 447): the thief's own wallet could be mid-flight on it.
    const w = await t.q(`select id, status from runs where address = $1 and kind = 'duel' and doc->>'mark' is null and status in ('waiting', 'playing', 'matched') order by created_at for update`, [u.address]);
    const here = netOf(req);
    let marksNoted = 0;
    for (const row of w.rows) {
      const run = await t.run(row.id);
      if (run && !run.mark && ['waiting', 'playing', 'matched'].includes(run.status) && run.net !== here) { run.ownerOut = Date.now(); marksNoted++; }
    }
    return { ok: true, everywhere: true, marksWaiting: w.rows.filter((x) => x.status === 'waiting').length, marksNoted };
  })));
  app.get('/api/me', wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req, { lock: false });
    return { ...publicMe(u), withdrawals: (await t.recentWithdrawals(u.address, 5)).map((w) => ({ id: w.id, lamports: w.lamports, status: w.status, signature: w.signature, at: w.created_at })) };
  })));

  // ---------------------------------------------------------------- deposits
  // the server builds the transfer, the wallet signs and sends it, and the server credits it once it sees it on chain
  app.post('/api/deposit/prepare', geo, limit('money', 20, 60_000, who), wrap(async (req) => {
    if (await isPaused('deposits')) throw new HttpError(503, 'Deposits are paused for maintenance. Try again soon.');
    const lamports = Math.floor(Number((req.body || {}).lamports));
    if (!(lamports >= CFG.minDeposit)) throw bad(`Minimum deposit is ${solText(CFG.minDeposit)} SOL`);
    if (!Number.isSafeInteger(lamports)) throw bad('Invalid amount');
    const u = await tx(async (t) => {
      const u = await auth(t, req, { lock: false });
      if (CFG.depositDayLimit) {
        const today = await t.depositedSince(u.address, utcDayStart());
        if (today + lamports > CFG.depositDayLimit) throw bad(`Deposits are limited to ${solText(CFG.depositDayLimit)} SOL a day${today ? ` (${solText(today)} so far today)` : ''}`);
      }
      return u;
    });
    return { message: await chain.depositMessage(u.address, lamports), house: chain.address };
  }));
  // Waiting for a deposit to land asks the RPC node every 1.5 s for up to DEPOSIT_WAIT_MS, so it's the costliest thing a
  // player can ask for, and anyone can make free accounts and send made-up signatures. So each wallet waits on one
  // deposit at a time, the server on at most DEPOSIT_WAITERS at once, and the same signature is looked up once however
  // many ask; anyone past that gets a single look (the deposit watcher still credits a real deposit that lands later).
  const depWaits = new Map(), depWallets = new Set();
  // Lookups one network may ask of the Solana node a minute (security round 183). Each wallet is limited, but wallets are
  // free: 60 new ones on one address sent made-up signatures at their own limits and made 2,412 lookups in 2 minutes,
  // and every new wallet added more, spending the house's RPC quota that real deposits and withdrawals need. Past the
  // budget the answer is the usual "seen, it'll be credited" with no lookup: the deposit watcher still credits a real one.
  const depNets = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, b] of depNets) if (b.reset < now) depNets.delete(k); }, 60_000).unref();
  // All of one IPv6 /48 also shares DEPOSIT_NET48_LOOKUPS (round 206: a tunnel broker gives anyone a /48 of 65,536 /64s
  // free, and 12 wallets on 12 of them got 12 budgets). A lookup is spent only when both have room.
  function depNetSpend(req) {
    if (!CFG.depositNetLookups) return true;
    const now = Date.now(), k48 = CFG.depositNet48Lookups ? net48Key(req.ip) : null;
    const take = (k) => { let b = depNets.get(k); if (!b || b.reset < now) { b = { n: 0, reset: now + 60_000 }; depNets.set(k, b); } return b; };
    const b = take(netKey(req.ip)), b48 = k48 ? take('48:' + k48) : null;
    if (b.n >= CFG.depositNetLookups || (b48 && b48.n >= CFG.depositNet48Lookups)) return false;
    b.n++; if (b48) b48.n++;
    return true;
  }
  async function depositLookup(signature, address) {
    if (depWaits.has(signature)) return depWaits.get(signature);
    if (depWallets.has(address) || depWaits.size >= CFG.depositWaiters) return chain.readTransfers(signature, CFG.depositCommitment);
    const p = (async () => {
      const end = Date.now() + CFG.depositWaitMs;
      for (;;) {
        const tr = await chain.readTransfers(signature, CFG.depositCommitment);
        if (tr.found || Date.now() > end) return tr;
        await new Promise((r) => setTimeout(r, 1500));
      }
    })();
    depWaits.set(signature, p); depWallets.add(address);
    try { return await p; } finally { depWaits.delete(signature); depWallets.delete(address); }
  }
  app.post('/api/deposit/confirm', limit('money', 20, 60_000, who), wrap(async (req, res) => {
    const signature = String((req.body || {}).signature || '');
    if (!/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(signature)) throw bad('Invalid transaction signature');
    const u = await tx((t) => auth(t, req, { lock: false }));
    const tr = depWaits.has(signature) || depNetSpend(req) ? await depositLookup(signature, u.address) : { found: false };
    if (!tr.found) { res.status(202); return { status: 'pending', message: 'Deposit seen. It will be credited as soon as the network finalizes it.' }; }
    if (tr.failed) throw bad('That transaction failed on chain, so nothing was sent');
    const r = (await payments.creditTransfers(signature, tr.transfers, tr.slot, 'client', u.address))[0];
    if (!r) throw bad('No transfer from your wallet to the house wallet in that transaction');
    const me = await tx(async (t) => publicMe(await t.user(u.address, { lock: false })));
    return { status: 'credited', credited: r.credited ? r.lamports : 0, message: r.credited ? 'Deposit credited' : r.refunded ? 'That deposit was sent back to your wallet, so it isn’t credited here' : 'That deposit is already credited', ...me };
  }));

  // ---------------------------------------------------------------- withdrawals
  // paid from the hot wallet to the player's own signed-in wallet (never anywhere else). Large ones, held or limited
  // accounts, and anything past the daily limits wait for a person to review them.
  const W_TEXT = {
    sent: 'Withdrawal sent', sending: 'Withdrawal on its way', review: 'Your withdrawal is waiting for a quick review. It usually takes less than a day.',
    queued: 'Withdrawal queued. It will be sent shortly.', paused: 'Withdrawals are paused for maintenance. Yours is queued and will be sent when they resume.'
  };
  app.post('/api/withdraw', limit('money', 20, 60_000, who), wrap(async (req) => {
    const lamports = Math.floor(Number((req.body || {}).lamports));
    if (!Number.isSafeInteger(lamports) || lamports <= 0) throw bad('Enter an amount to withdraw');
    if (lamports < CFG.minWithdraw) throw bad(`Minimum withdrawal is ${solText(CFG.minWithdraw)} SOL`);
    const w = await tx(async (t) => {
      const u = await auth(t, req);
      if (lamports > u.balance) throw bad('Amount is more than your balance');
      if (await t.openRun(u.address)) throw bad('Finish your current run first');
      if (CFG.kycWithdraw && u.kyc !== 'verified' && (await t.withdrawnTotal(u.address)) + lamports > CFG.kycWithdraw) {
        throw new HttpError(403, `Withdrawing more than ${solText(CFG.kycWithdraw)} SOL in total needs a verified identity. Contact support to verify.`);
      }
      const reasons = [];
      if (lamports >= CFG.withdrawReview) reasons.push('large withdrawal');
      // every reason, not only the first: approving a withdrawal doesn't need a hold released or a limit lifted, so the
      // person approving it reads these (round 329; the later reasons are kept since rounds 327 and 328)
      const allWhy = (x) => [x.reason, ...(Array.isArray(x.also) ? x.also : [])].join(', ');
      if (u.flagged) reasons.push('limited account: ' + allWhy(u.flagged));
      if (u.hold) reasons.push('hold: ' + allWhy(u.hold));
      // the tap check needs ~80 rings before it can judge a player, and the winner check (SHARP_Z_MIN_RUNS) a few dozen
      // results, so until both can, a new account that would take out more than CFG.newWinReview beyond what it put in
      // waits for a person to look (a bot cashing out early). A bot that plans each level from its seed, picking the
      // best of many human-like flights, passes the tap check and clears nearly every level: only the winner check
      // catches it (round 119: +26 SOL over 75 Easy runs at 0.03 SOL, limited at the 75th).
      // Results count by stake (sharpResults), or 75 runs at the smallest bet would stand in for them (round 120).
      const ahead = Number(await t.withdrawnTotal(u.address)) + lamports - Number(await t.paidInTotal(u.address));
      // The winner check first judges at SHARP_Z_MIN_RUNS, the same 75 results as NEW_WIN_RESULTS, so a pro that has
      // not yet crossed its line could take its winnings out unreviewed in the runs before it does (round 537: 1.9 SOL
      // of winnings at run 76, limited at 77). Past NEW_WIN_RESULTS, an account stays new until NEW_WIN_SOFT_X times that
      // many results while it is already more than NEW_WIN_SOFT_Z standard errors ahead (round 539: a checkpoint-4 pro
      // window goes from ~39% of accounts to ~0%, at the cost of ~3% of honest good players waiting longer)
      // That later part counts from where a person last approved one of its withdrawals (u.winSeen), as the far-ahead
      // review does: an honest player who is simply well ahead isn't held again for winnings a person has already seen
      // (round 545), while each further NEW_WIN_REVIEW_LAMPORTS of winnings still waits.
      const nr = sharpResults(u);
      const soft = nr < CFG.newWinResults * CFG.newWinSoftX && sharpLead(u) > CFG.newWinSoftZ;
      if (CFG.newWinReview && (botScore(u.bot).score == null || nr < CFG.newWinResults)) {
        if (ahead > CFG.newWinReview) reasons.push('new account ahead');
      } else if (CFG.newWinReview && soft && ahead - (u.winSeen || 0) > CFG.newWinReview) reasons.push('new account ahead');
      // Any account: a bot that plans each level picks its own results, so it can mix deep wins with runs it loses on
      // purpose, keeping its return under the line and its spread wide enough that the winner check takes a long time
      // (round 125: +95 SOL over 1,500 Easy runs at 0.08 SOL, never limited, nothing for a person to look at). So winnings
      // taken out past CFG.winReview beyond what was put in wait for a person, counted from where the account stood when
      // a person last approved one of its withdrawals (u.winSeen, set in lib/admin.mjs), so an honest big winner waits
      // once per CFG.winReview, not on every withdrawal after.
      if (CFG.winReview && ahead - (u.winSeen || 0) > CFG.winReview) reasons.push('far ahead of deposits');
      // Duels and the pot are players against each other, so the winner check never judges them, and the new-account
      // review above ends on results against the house, counted by their own stakes: 75 runs lost at the smallest bet
      // (0.075 SOL) made a duel-planning bot "judged", and it won 14 of 14 duels at 0.1 SOL and took its winnings out with
      // no one looking (round 558). So winnings from player games past CFG.newWinReview always wait for a person (what
      // round 121 meant), counted from where a person last approved one of its withdrawals, like the reviews above.
      const pvpNet = ((u.sharp && u.sharp.pw) || 0) - ((u.sharp && u.sharp.pb) || 0);
      if (CFG.newWinReview && pvpNet > CFG.newWinReview && ahead - (u.winSeen || 0) > CFG.newWinReview && !reasons.includes('new account ahead')) reasons.push('player-game winnings ahead');
      // new accounts (made in the last CFG.youngDays, or less than CFG.youngWagered bet against the house) that withdrew in
      // that window share one budget for winnings taken out: one skilled player with many fresh wallets gets the edge of
      // each until the winner flag (a few SOL apiece), and changing networks or waiting out the days doesn't help
      let youngAlert = null;
      const since = Date.now() - CFG.youngDays * 86_400_000;
      if (CFG.youngProfit && isYoung(u)) {
        const ahead = Number(await t.withdrawnTotal(u.address)) + lamports - Number(await t.paidInTotal(u.address));
        if (ahead > 0) {
          await t.youngProfitLock(); // two new accounts withdrawing at once can't both fit in the last of the budget
          const taken = Number(await t.youngProfitTaken(since, CFG.youngWagered, u.address));
          if (taken + ahead > CFG.youngProfit) {
            reasons.push('new accounts over their winnings limit');
            youngAlert = `New accounts have taken out ${solText(taken)} SOL beyond what they put in over ${CFG.youngDays} days; new winners now wait for review (YOUNG_PROFIT_LAMPORTS).`;
          }
        }
      }
      const day = utcDayStart();
      // withdrawals by different players at the same moment take turns here, so they can't each see room under the
      // total and all go out (round 131: 12 at once took 1.5 SOL past a 1 SOL total)
      if (CFG.withdrawDayTotal) await t.withdrawDayLock();
      if (CFG.withdrawDayUser && (await t.autoWithdrawnSince(u.address, day)) + lamports > CFG.withdrawDayUser) reasons.push('over the daily limit');
      let breaker = null;
      if (CFG.withdrawDayTotal && (await t.autoWithdrawnSince(null, day)) + lamports > CFG.withdrawDayTotal) {
        reasons.push('daily circuit breaker');
        // The breaker counts players' own deposits going back out too, so a few wallets can trip it for everyone with
        // their own money (round 127). It stays that way, as the backstop for credits that shouldn't exist (a forged
        // deposit is "paid in" too), but the operator is told how much of today's total was winnings, to judge quickly.
        breaker = Number(await t.autoBeyondSince(day));
        t.afterCommit(() => log.alert('circuit-breaker', `Automatic withdrawals have reached today's limit of ${solText(CFG.withdrawDayTotal)} SOL. New ones wait for review. ${solText(breaker)} SOL of today's was beyond what those players had put in; the rest was their own deposits going back.`));
      }
      if (youngAlert) t.afterCommit(() => log.alert('young-profit', youngAlert));
      // A few withdrawals waiting for a person at once is plenty for anyone; with no limit, a limited account put 510 of
      // 0.01 SOL in review (its own money, handed back on reject) to bury other players' holds on the review page and
      // use up the alerts (rounds 331, 333). Nothing has been taken from the balance yet when this refuses.
      if (reasons.length && CFG.withdrawReviewOpen > 0) {
        const open = (await t.q(`select count(*)::int as n from withdrawals where address = $1 and status = 'review'`, [u.address])).rows[0].n;
        if (open >= CFG.withdrawReviewOpen) throw bad(`You have ${open} withdrawals waiting for review. Once one has been looked at you can ask for another.`);
      }
      const id = crypto.randomUUID(), status = reasons.length ? 'review' : 'queued';
      await t.credit(u, -lamports, 'withdraw', id);
      await t.insertWithdrawal({ id, address: u.address, lamports, status, auto: !reasons.length, reason: reasons.join('; ') || null });
      if (status === 'review') {
        // aheadLamports: how far past what they put in this would take the player (below 0: their own money going back)
        // held for player-game winnings: the person deciding sees the duel record too (round 561), since a duel bot's tell
        // is its win rate (round 121: 94% against a mixed field, where a strong player wins 60-70%)
        let playerGames;
        if (reasons.includes('player-game winnings ahead')) {
          const d = (await t.q(`select count(*) filter (where kind = 'duel' and status = 'won')::int as won, count(*) filter (where kind = 'duel' and status = 'lost')::int as lost,
            count(*) filter (where kind = 'duel' and status = 'draw')::int as draw, count(*) filter (where kind = 'pot')::int as pot from runs where address = $1 and kind in ('duel', 'pot')`, [u.address])).rows[0];
          // and the pot: its attempts and the prizes it took (round 582: a pot planner's prize was held with only an empty duel record to show)
          playerGames = { netLamports: ((u.sharp && u.sharp.pw) || 0) - ((u.sharp && u.sharp.pb) || 0), duelsWon: d.won, duelsLost: d.lost, duelsDrawn: d.draw, potAttempts: d.pot, potWonLamports: u.potWon || 0 };
        }
        await t.addReview('withdrawal', u.address, id, { lamports, reasons, aheadLamports: ahead, ...(breaker == null ? {} : { todayWinningsLamports: breaker }), ...(playerGames ? { playerGames } : {}) });
        t.afterCommit(() => log.alert('review-' + id, `Withdrawal of ${solText(lamports)} SOL by ${u.address} is waiting for review (${reasons.join('; ')}).`));
      }
      return { id, status, u: publicMe(u) };
    });
    let row = { status: w.status, signature: null };
    if (w.status === 'queued') {
      if (await isPaused('withdrawals')) row.status = 'paused';
      else row = await payments.kick(w.id).catch((e) => { log.warn('withdrawal: first send attempt failed; the queue will retry', { id: w.id, err: e }); return { status: 'queued' }; });
    }
    const me = await tx(async (t) => publicMe(await t.user(w.u.address, { lock: false })));
    return { id: w.id, status: row.status === 'paused' ? 'queued' : row.status, signature: row.signature || undefined, message: W_TEXT[row.status] || W_TEXT.queued, ...me };
  }));

  if (CFG.devEndpoints) {
    app.post('/api/dev/faucet', wrap(async (req) => tx(async (t) => {
      const u = await auth(t, req);
      const lamports = Math.floor(Number((req.body || {}).lamports || LAMPORTS));
      if (!(lamports > 0 && lamports <= 1000 * LAMPORTS)) throw bad('Invalid amount');
      await t.credit(u, lamports, 'faucet', null);
      return publicMe(u);
    })));
  }

  // ---------------------------------------------------------------- the daily pot (rules in src/pots.cjs)
  // A game of its own: one course a UTC day, the same for everyone, from a seed fixed when the pot opens (and shown
  // to everyone). Each attempt costs the entry and goes into the pot; a player's best attempt counts. When the day
  // ends the best three split the pot (POTS.PLACES), and the house keeps POTS.RAKE of every entry whoever wins.
  // Attempts are judged only from the server's replay of the taps on the day's course. Nobody in it: the pot rolls
  // into the next day's. A pot from before (one with a challenge, `goal`) refunds its entries when it closes.
  const potFor = (t, day, lock = false) => t.pot(day, {
    lock, create: { day, kind: 'course', theme: CFG.potTheme && POTS.THEME_BY[CFG.potTheme] ? CFG.potTheme : POTS.themeFor(day).id, seed: crypto.randomBytes(16).toString('hex'), fee: CFG.potEntry, carryIn: 0, paidIn: 0, attempts: 0, createdAt: Date.now() }
  });
  const shortAddr = (a) => a.slice(0, 4) + '…' + a.slice(-4);
  const potCourse = (p) => POTS.course(p.seed, p.theme);
  // the day's standings: everyone with an attempt in, best first
  async function potStandings(t, day) { return potStandingsOf(await t.potEntries(day)); }
  function potStandingsOf(entries) {
    const es = entries.filter((e) => e.best && !e.copied); // a flight copied from another entrant has no place (dropPotCopies)
    return POTS.standings(es.map((e) => ({ id: e.address, rings: e.best.rings, score: e.best.score, at: e.best.at, taps: e.best.taps, attempts: e.attempts || 0, won: e.won, place0: e.place })));
  }
  // One flight handed in again from more wallets ties itself for first: three copies of the best flight took every paid
  // place (round 322; the same-network hold below misses wallets on other networks, and a small pot is no big win).
  // The course is the same for everyone and a flight is its taps, so a copy replays to the same rings and score, and a
  // copy cut short (to land second and third) keeps the start of the taps. Before a pot is settled, its best flights
  // are compared two by two (DU.copied, each way round, so a shortened copy is caught too): of a pair that matches,
  // the flight handed in later has no place, its entry stays in the pot and a person sees it. Honest flights of one
  // course share at most about 41% of the shorter flight's taps (sim: 15,660 pairs over 60 courses, none matched);
  // a copy shares all of them. Only the best POT_COPY_TOP are compared, again after each drop, so a copy can't move
  // into a paid place unchecked.
  const POT_COPY_TOP = 20;
  const POT_TIE_RINGS = 5; // paid places tied ring for ring from this many rings wait for a person (rounds 323, 325)
  // entries: the pot's entries as read once by the settle; each dropped copy is marked copied there too (speed round 73)
  async function dropPotCopies(t, day, entries) {
    const dropped = new Map(), all = entries.filter((e) => e.best && !e.copied); // read once (round 324)
    for (;;) { // each pass drops at least one, so this ends; a pass drops every copy it finds among the best (round 324)
      const top = POTS.standings(all.filter((e) => !dropped.has(e.address)).map((e) => ({ id: e.address, rings: e.best.rings, score: e.best.score, at: e.best.at || 0, taps: Array.isArray(e.best.taps) ? e.best.taps : [], runId: e.best.runId, raw: e }))).slice(0, POT_COPY_TOP);
      const before = dropped.size;
      for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
        const a = top[i], b = top[j];
        if (dropped.has(a.id) || dropped.has(b.id)) continue;
        const x = DU.copied(a.taps, b.taps), y = DU.copied(b.taps, a.taps);
        if (!x.copy && !y.copy) continue;
        const [orig, copy] = (a.at < b.at || (a.at === b.at && a.id < b.id)) ? [a, b] : [b, a];
        dropped.set(copy.id, { copy, details: { why: 'copied another entrant\'s pot flight', pot: day, of: orig.id, matched: Math.max(x.matched, y.matched), share: Math.round(Math.max(x.share, y.share) * 100) / 100 } });
      }
      if (dropped.size === before) break;
    }
    for (const { copy, details } of dropped.values()) {
      const { address, ...doc } = copy.raw;
      await t.putPotEntry(day, address, { ...doc, copied: details });
      copy.raw.copied = details;
      await voidReview(t, address, copy.runId || 'pot:' + day, details);
    }
    return dropped.size;
  }
  // close every pot whose day is over, oldest first, so a rollover can roll on through quiet days. A pot closes
  // POT_GRACE_MS after its day ends: on mainnet's widest timing settings (LATE_RATIO 0.5, MAX_LATE_MS 30000) the
  // longest flight started at the entry cutoff may be handed in right at the end of the day, and the grace lets that
  // hand-in reach the database before the standings are read (otherwise a valid last best could be left out).
  const POT_GRACE_MS = 30_000;
  // One settle at a time in this process; requests that come while it runs wait for it with no connection of their own
  // (security round 378). Each used to open a transaction and wait for the pot's lock inside it, so at midnight the pot
  // readers held the pool for as long as the settle took (about 1.6 s at 20,000 entrants, longer with many copies to
  // drop) and every other request waited too.
  let settling = null;
  function settlePots() {
    if (!settling) settling = settlePotsNow().finally(() => { settling = null; });
    return settling;
  }
  async function settlePotsNow() {
    for (let guard = 0; guard < 400; guard++) {
      const did = await tx(async (t) => {
        const due = (await t.unsettledPots()).filter((p) => POTS.closesAt(p.day) + POT_GRACE_MS <= potNow());
        if (!due.length) return false;
        const p = await t.pot(due[0].day, { lock: true });
        if (!p || p.settled) return true;
        if (p.goal) { // a pot from before the pot was a game of its own: its entries come back in full
          for (const e of await t.potEntries(p.day)) {
            const u = await t.user(e.address);
            await t.credit(u, p.fee, 'pot_refund', p.day);
            rakePay(u, 'pot', p.fee);
            const { address, ...doc } = e;
            await t.putPotEntry(p.day, address, { ...doc, won: p.fee, refunded: true });
          }
          Object.assign(p, { settled: true, settledAt: Date.now(), refunded: true });
          await t.putPot(p);
          if (p.carryIn) { const next = POTS.dayKey(POTS.closesAt(p.day)); await potFor(t, next); await t.addToPot(next, 'carryIn', p.carryIn); }
          return true;
        }
        // the entries are read once and the places written back together: reading and writing each entrant on its own
        // took about 13 s at 20,000 entrants, inside the lock on the pot, on the first request after midnight (speed round 73)
        const entries = await t.potEntries(p.day), raws = new Map(entries.map((e) => [e.address, e])), out = [];
        await dropPotCopies(t, p.day, entries);
        const list = potStandingsOf(entries), r = POTS.settle(p.paidIn, p.carryIn, list, true);
        const paidNets = new Set(); // networks of the better paid places so far
        // Paid places tied ring for ring (round 323): a copy whose taps a script moved 3 ticks or more, keeping every
        // ring's outcome, can pass dropPotCopies and still tie (a simple search managed it on 1 course in 30). Honest
        // flights of 10 rings or more never tied ring for ring (0 of 16,560 simulated pairs; 14 short ones did), so
        // such a tie waits for a person, as a shared network does. Round 325: short flights move far more easily (3 in
        // 4 of 4 to 9 rings), and a quiet day of new players can be won with one, so ties from POT_TIE_RINGS rings
        // count too. Honest paid places tied that way in 2 of 3,200 simulated pots (none in fields of 25).
        const paidFlights = new Map(), potDef = potCourse(p); // flight ring by ring -> the paid place that handed it in first
        for (const e of list) {
          const won = r.pays[e.id] || 0, raw = raws.get(e.id);
          if (won) {
            const u = await t.user(e.id);
            await t.credit(u, won, 'pot_win', p.day);
            u.returned += won; u.potWon = (u.potWon || 0) + won; sharpPvp(u, 0, won);
            rakePay(u, 'pot', won); // a win nets against the pot attempts' losses
            // the day's course is public, so a bot can plan its flight all day: a big pot win waits for a person, as a big run or duel win does
            await bigWin(t, u, { id: 'pot:' + p.day, total: won / (p.fee * Math.max(1, raw.attempts || 1)), bet: p.fee * Math.max(1, raw.attempts || 1) }, won);
            // one person with several wallets could take every paid place of a quiet pot. A place from the same network as a
            // better one waits for a person (a household or a campus can share one, so it's a look, not a refusal)
            const nets = raw.nets || [];
            if (nets.some((n) => paidNets.has(n))) await hold(t, u, 'pot places share a network', { ref: 'pot:' + p.day, place: e.place, payoutLamports: won });
            for (const n of nets) paidNets.add(n);
            const fl = Array.isArray(e.taps) ? DU.fly(potDef, e.taps) : null, sig = fl && fl.rings >= POT_TIE_RINGS ? fl.rings + '|' + fl.score + '|' + fl.outcomes.join('') : null;
            if (sig && paidFlights.has(sig)) { // the one handed in later waits (a tie's order in the list is arbitrary)
              const first = paidFlights.get(sig), later = (e.at || 0) >= first.at ? e : first.e;
              await hold(t, await t.user(later.id), 'pot places tie ring for ring', { ref: 'pot:' + p.day, place: later.place, rings: fl.rings, score: fl.score, payoutLamports: r.pays[later.id] || 0 });
              if (later === first.e) paidFlights.set(sig, { at: e.at || 0, e });
            } else if (sig) paidFlights.set(sig, { at: e.at || 0, e });
          }
          out.push([e.id, won, e.place]);
        }
        await t.markPotEntries(p.day, out);
        p.results = list.slice(0, POTS.PLACES.length).map((e) => ({ who: shortAddr(e.id), rings: e.rings, score: e.score, place: e.place, wonLamports: r.pays[e.id] || 0 }));
        Object.assign(p, { settled: true, settledAt: Date.now(), entrants: list.length, rake: r.rake, carryOut: r.carry });
        await t.putPot(p);
        await t.incSetting('houseRake', r.rake);
        if (r.carry) { const next = POTS.dayKey(POTS.closesAt(p.day)); await potFor(t, next); await t.addToPot(next, 'carryIn', r.carry); }
        return true;
      });
      if (!did) break;
    }
  }
  // The pot as a player sees it: the course (seed and theme), the pot and what each place would take now, the board
  // (the best ten), every entrant's best as [rings, score] for the live rank in a run (up to 300), the leader's rings
  // and score, and the player's own best (with its taps, for the ghost).
  async function potView(t, p, u) {
    // the board is open while the pot is open too (fun round 61, Nick's call): everyone sees the scores and places live
    const list = p.settled ? await potStandings(t, p.day) : await openStandings(t, p.day, u);
    return potViewOf(t, p, u, list, list.length);
  }
  // An open pot's standings, read as rings and score only and kept for a second (security round 357): reading every
  // entry's whole best flight, taps and all, on each pot read took about 300 ms at 20,000 entrants, so 20 reads at once
  // took 2.6 s and pot starts, which read it while holding the pot's row, went one at a time. A hand-in that improves a
  // best clears it (potFinish), so the player sees their new place at once; the leader's taps come from their own entry.
  // Reads that come while one is under way wait for it rather than starting their own. A hand-in improving a best clears
  // it only once it has committed (potFinish).
  const openBoard = new Map(); // day -> { at, rows: Promise }
  async function openStandings(t, day, u) {
    // The read runs on the caller's own connection (security round 372). It ran on a separate pool connection, so 20
    // pot reads at once (the pool's size) each held a connection inside their transaction while waiting for the shared
    // read, which waited for a free connection: every later request that needed the database waited too, for good,
    // after 40 anonymous reads of the pot page. Others waiting on it need no connection of their own. A transaction
    // that has written its own pot entry (potFinish) doesn't fill the shared copy, so nobody else sees a best that may
    // still roll back; if the shared read fails, a waiter reads for itself.
    const read = () => t.q(`select address, (doc->'best'->>'rings')::int as rings, (doc->'best'->>'score')::float8 as score, (doc->'best'->>'at')::float8 as at
        from pot_entries where day = $1 and has_best and doc->'copied' is null`, [day]).then((r) => r.rows);
    // The standings built from a shared read are kept with it (security round 392): building them sorts every entry, about
    // 4 ms of the server's time at 20,000 entrants on each read, so a few blocks of addresses reading the pot page with no
    // sign-in (3,000 a minute each) could keep a core busy. A reader whose own best is as the shared read has it gets
    // the kept standings; one whose transaction sees another (a hand-in not yet in the shared read) gets their own.
    let c = openBoard.get(day), got, shared = false;
    if (c && Date.now() - c.at <= 1000) { try { got = await c.rows; shared = true; } catch { got = await read(); } }
    else if (t.potWrote) got = await read();
    else {
      for (const k of openBoard.keys()) if (k !== day) openBoard.delete(k);
      const p = read();
      c = { at: Date.now(), rows: p }; openBoard.set(day, c);
      p.catch(() => { if (openBoard.get(day) === c) openBoard.delete(day); });
      got = await p; shared = true;
    }
    // among a tie the earlier hand-in comes first, so every reader sees the same leader (security round 358: two flights
    // tied for first each saw the other as the leader, so the real leader lost their own "you lead")
    const build = (who, mine) => {
      const rows = got.map((x) => ({ id: x.address, rings: x.rings, score: x.score, at: x.at }));
      if (who) { const i = rows.findIndex((x) => x.id === who); if (i >= 0) rows.splice(i, 1); if (mine) rows.push(mine); }
      rows.sort((a, b) => (a.at || 0) - (b.at || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return POTS.standings(rows);
    };
    // the player's own best as this transaction sees it, so a hand-in that just improved it is placed at once
    const own = async () => { const e = await t.potEntry(day, u.address); return e && e.best && !e.copied ? { id: u.address, rings: e.best.rings, score: e.best.score, at: e.best.at } : null; };
    if (!shared) return u ? build(u.address, await own()) : build();
    if (!c.list) c.list = build();
    if (!u) return c.list;
    const mine = await own(), kept = c.list.find((x) => x.id === u.address);
    if (mine ? kept && kept.rings === mine.rings && kept.score === mine.score && (kept.at || 0) === (mine.at || 0) : !kept) return c.list;
    return build(u.address, mine);
  }
  async function potViewOf(t, p, u, list, entrants) {
    const pool = Math.floor(POTS.poolOf(p.paidIn, p.carryIn)), T = POTS.THEME_BY[p.theme];
    const out = {
      key: p.day, seed: p.seed, theme: T ? { id: T.id, name: T.name, blurb: T.blurb } : null, rings: POTS.RINGS, legacy: !!p.goal,
      feeLamports: p.fee, rake: POTS.RAKE, places: POTS.PLACES, poolLamports: pool, carryInLamports: p.carryIn,
      entrants, attempts: p.attempts || 0, closesAt: POTS.closesAt(p.day) - potClock, cutoffMs: POTS.CUTOFF_MS, simulated: false,
      board: list ? list.slice(0, 10).map((e) => ({ who: shortAddr(e.id), rings: e.rings, score: e.score, place: e.place, me: !!(u && e.id === u.address) })) : [],
      marks: list ? list.slice(0, 300).map((e) => [e.rings, e.score]) : [],
      // the leader's taps only ever go to the leader: the course is the same for everyone, so another player could hand
      // the same taps in and tie for first (two accounts of one person would take two thirds of the pot)
      leader: list && list.length ? { rings: list[0].rings, score: list[0].score, me: !!(u && list[0].id === u.address) } : null
    };
    if (out.leader && out.leader.me) out.leader.taps = list[0].taps || [];
    if (u) {
      const e = await t.potEntry(p.day, u.address), best = e && e.best ? e.best : null, mine = best && list ? list.find((x) => x.id === u.address) : null;
      out.me = { attempts: (e && e.attempts) || 0, best: best ? { rings: best.rings, score: best.score, taps: best.taps || [] } : null, place: mine ? mine.place : null, blocked: !!u.flagged };
      if (out.leader && out.leader.me && !list[0].taps) out.leader.taps = out.me.best ? out.me.best.taps : []; // an open pot's list has no taps (openStandings)
    }
    return out;
  }
  async function lastPot(t, u) {
    const p = await t.lastSettledPot();
    if (!p) return null;
    const e = u ? await t.potEntry(p.day, u.address) : null, T = POTS.THEME_BY[p.theme];
    return {
      key: p.day, theme: p.goal ? 'Challenge pot' : T ? T.name : '', entrants: p.entrants || 0, refunded: !!p.refunded, results: p.results || [],
      rolledLamports: p.carryOut || 0, me: e ? { place: e.place || null, rings: e.best ? e.best.rings : 0, score: e.best ? e.best.score : 0, wonLamports: e.won || 0 } : null
    };
  }
  app.get('/api/pot', wrap(async (req) => {
    await settlePots();
    return tx(async (t) => {
      const u = await maybeAuth(t, req), p = await potFor(t, POTS.dayKey(potNow()));
      return { ...(await potView(t, p, u)), last: await lastPot(t, u) };
    });
  }));
  // an attempt: the entry goes into the pot, and the player gets the day's course and their own best flight to race
  // as a ghost
  app.post('/api/pot/start', geo, limit('runs', 120, 60_000, who), wrap(async (req) => {
    await pausedPlay();
    await settlePots();
    return tx(async (t) => {
      const u = await auth(t, req);
      if (await t.openRun(u.address)) throw bad('Finish your current run first');
      if (u.flagged) throw bad('The pot isn’t available on this account');
      if (u.hold) throw bad('The pot isn’t available while your account is waiting for a quick review');
      const day = POTS.dayKey(potNow()), p = await potFor(t, day);
      if (p.goal) throw bad('Today’s pot is a challenge pot from before the update. The new pot opens at midnight UTC.');
      if (POTS.closesAt(day) - potNow() < POTS.CUTOFF_MS) throw bad('This pot is about to close. The next one opens at midnight UTC.');
      if (u.balance < p.fee) throw bad('Not enough balance for the entry');
      await youngStake(t, u, p.fee);
      const v0 = await potViewOf(t, p, u, null, 0); // only the player's own best is read here, for the ghost
      await t.credit(u, -p.fee, 'pot_entry', day);
      u.wagered += p.fee; sharpPvp(u, p.fee, 0);
      rakeAdd(u, 'pot', p.fee);
      const ready = missionPlay(t, u, p.fee);
      await t.addToPot(day, 'paidIn', p.fee);
      await t.addToPot(day, 'attempts', 1);
      const e = (await t.potEntry(day, u.address)) || { at: potNow(), attempts: 0, best: null };
      e.attempts = (e.attempts || 0) + 1;
      // the public networks it played from (the last few): at the close, two paid places from one network wait for a person
      // (only where the server sees players' own addresses: on mainnet with no TRUST_PROXY they may all be the proxy's)
      if (publicIp(req.ip) && (CFG.trustProxy || CFG.ipHeader || CFG.network !== 'mainnet-beta')) e.nets = [...new Set([...(e.nets || []), netOf(req)])].slice(-4);
      await t.putPotEntry(day, u.address, e);
      const run = {
        id: crypto.randomUUID(), address: u.address, kind: 'pot', day, di: 0, bet: p.fee, exposure: 0,
        serverSeed: p.seed, clientSeed: 'pot', nonce: 0, level: 1, total: 1, status: 'playing', levels: [], createdAt: Date.now(), levelStartedAt: Date.now(), updatedAt: Date.now()
      };
      await t.insertRun(run);
      await t.flush();
      // the ghost is the player's own best: nobody gets another player's flight (potViewOf hands the leader's taps only to the leader)
      const ghost = v0.me.best ? { name: 'Your best', taps: v0.me.best.taps, rings: v0.me.best.rings, score: v0.me.best.score } : null;
      return { runId: run.id, seed: p.seed, theme: p.theme, feeLamports: p.fee, ghost, missions: { ready, view: missionView(u) }, pot: await potView(t, await t.pot(day), u), ...publicMe(u) };
    });
  }));
  // one attempt's flight, replayed: it becomes the player's best if it beats it (and the pot hasn't closed)
  async function potFinish(t, u, run, f, taps) {
    run.flight = { rings: f.rings, score: f.score, cleared: f.cleared }; run.status = 'done'; run.endedAt = Date.now();
    run.levels.push({ level: 1, taps: taps.length, outcomes: f.outcomes.join(''), result: f.result, ticks: f.ticks });
    u.runs++;
    const p = await t.pot(run.day), e = (await t.potEntry(run.day, u.address)) || { at: potNow(), attempts: 1, best: null };
    // late once the pot is settled, or once its grace is over even if no request has settled it yet (security round 366:
    // the hand-in limits keep a real flight inside the day only while the longest pot course and the cutoff agree)
    const late = !p || p.settled || POTS.closesAt(run.day) + POT_GRACE_MS <= potNow(), improved = !late && POTS.better(f, e.best);
    if (improved) { e.best = { rings: f.rings, score: f.score, at: potNow(), taps, runId: run.id }; await t.putPotEntry(run.day, u.address, e); t.potWrote = true; t.afterCommit(() => openBoard.delete(run.day)); }
    return { late, improved, best: e.best ? { rings: e.best.rings, score: e.best.score } : null };
  }
  app.post('/api/pot/finish', limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { runId, taps } = req.body || {};
    return tx(async (t) => {
      const u = await auth(t, req);
      const run = await t.run(String(runId || ''));
      if (!run || run.address !== u.address || run.kind !== 'pot') throw new HttpError(404, 'Run not found');
      if (run.status !== 'playing') throw bad('This attempt is already over');
      const p = await t.pot(run.day), def = potCourse(p);
      if (!E.validTaps(taps, def.maxTicks)) throw bad('Invalid tap data');
      let f = DU.fly(def, taps);
      const tb = badTiming(f.ticks * E.DT * 1000, run.levelStartedAt);
      if (tb) { // faster than real time, or slowed down: the attempt counts for nothing
        run.flag = tb.why; await voidReview(t, u.address, run.id, tb);
        rakePay(u, 'pot', run.bet); // a voided attempt is no loss to pay back
        f = { rings: 0, score: 0, cleared: false, outcomes: [], result: 'void', ticks: f.ticks };
      } else {
        u.hoops += f.rings; u.swishes += f.outcomes.filter((o) => o === 'S').length;
        await botCheck(t, u, def, taps, run.id);
        await flightCheck(t, u, f, POTS.RINGS, run.id);
        xpAdd(u, LV.specialXp(f.score, false));
      }
      const r = await potFinish(t, u, run, f, taps);
      await review(t, u);
      await t.flush();
      const v = await potView(t, await t.pot(run.day), u);
      return { you: run.flight, ...r, place: v.me.place, pot: v, serverSeed: p.seed, ...publicMe(u) };
    });
  }));
  if (CFG.devEndpoints) {
    // tests: move the day clock on a day, closing today's pot
    app.post('/api/dev/pot/advance', wrap(async (req) => {
      const ms = Math.floor(Number((req.body || {}).ms)); // tests: a smaller step than a day
      potClock += ms > 0 && ms <= POTS.DAY_MS ? ms : POTS.DAY_MS;
      await tx((t) => t.putSetting('potClock', potClock));
      await settlePots(); await settlePots(); // a settle already under way read the clock before it moved
      return { ok: true, houseRake: Number(await tx((t) => t.setting('houseRake', 0))) };
    }));
  }

  // ---------------------------------------------------------------- missions (rules in src/missions.cjs)
  // Missions come in rounds of three, three rounds a UTC day and three a week; finishing a round opens the next. Every
  // run counts toward them whatever the bet; each releases SOL once the player has played its round's need in the
  // window (run bets and special entries), so the rewards stay inside the house's edge. Released SOL waits in the
  // player's mission state (u.ms.ready, counted as owed in the cover check) until they claim it (/api/missions/claim).
  const missionReady = (list) => list.map((p) => ({ win: p.win, i: p.i, slot: p.slot, round: p.round, k: p.k, n: p.n, lamports: Math.floor(p.amount) }));
  function missionView(u) {
    u.ms = MS.roll(u.ms, potNow());
    const v = MS.view(u.ms, potNow(), CFG.missionNeed), fix = (l) => l.map((m) => ({ k: m.k, n: m.n, xp: m.xp, sum: m.sum, slot: m.slot, round: m.round, i: m.i, p: m.p, done: m.done, paid: m.paid, ready: m.ready, claimed: m.claimed, rewardLamports: Math.floor(m.reward), needLamports: m.need }));
    // daily / weekly: the open round's three; all: every mission of the rounds opened so far; needLamports: what the
    // open round's SOL waits for (baseNeedLamports is round 1's); readyLamports: all SOL ready to claim, earlier
    // windows' too
    return {
      day: v.day, week: v.week, dayEnds: v.dayEnds - potClock, weekEnds: v.weekEnds - potClock, rounds: v.rounds, round: v.round, days: v.days,
      needLamports: v.need, baseNeedLamports: v.base, playedLamports: v.played, readyLamports: Math.floor(v.readyAll),
      daily: fix(v.daily), weekly: fix(v.weekly), all: { day: fix(v.all.day), week: fix(v.all.week) }
    };
  }
  // a bet or a special entry counts toward both windows' play; it may release rewards already earned
  function missionPlay(t, u, lamports) { const r = MS.play(u.ms, lamports, potNow(), CFG.missionNeed); u.ms = r.s; return missionReady(r.ready); }
  // the rings of a run that counted, level by level (a max win ends the run at the capped ring, which isn't a clear)
  const verifiedLevels = (run) => run.levels.map((l) => {
    const n = l.counted == null ? l.outcomes.length : l.counted;
    return { outcomes: l.outcomes.slice(0, n), clear: l.result === 'clear' && !l.capped, mov: l.mov || '', tilt: l.tilt || '' };
  });
  app.get('/api/missions', wrap(async (req) => tx(async (t) => missionView(await auth(t, req)))));
  // claim released mission SOL: one mission ({ win: 'day' | 'week', i: its place in that window's list }) or, with no
  // win, everything ready (earlier windows' too)
  app.post('/api/missions/claim', limit('claims', 60, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req), b = req.body || {};
    u.ms = MS.roll(u.ms, potNow());
    const win = b.win == null ? null : String(b.win), i = Number(b.i);
    if (win != null && (!['day', 'week'].includes(win) || !Number.isInteger(i) || i < 0)) throw bad('Unknown mission');
    const r = MS.claim(u.ms, win, i);
    u.ms = r.s;
    if (r.error === 'unknown') throw new HttpError(404, 'Mission not found');
    if (r.error === 'claimed') throw bad('Already claimed');
    if (r.error) throw bad('Finish this mission and bet its round’s need first');
    const lamports = Math.floor(r.amount + 1e-6);
    if (lamports > 0) {
      await t.credit(u, lamports, 'mission', null);
      u.returned += lamports; u.missionPaid = (u.missionPaid || 0) + lamports; // counts in the player's return
      await t.incSetting('missionPaid', lamports);
      await review(t, u);
    }
    return { claimedLamports: lamports, missions: missionView(u), ...publicMe(u) };
  })));
  // claim the rakeback a level up has released
  app.post('/api/rakeback/claim', limit('claims', 30, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req);
    u.rb = LV.fix(u.rb);
    const lamports = LV.claim(u.rb);
    if (lamports > 0) {
      await t.credit(u, lamports, 'rakeback', null);
      u.returned += lamports; // counts in the player's return
      await t.incSetting('rakebackPaid', lamports);
    }
    return { claimedLamports: lamports, ...publicMe(u) };
  })));

  // ---------------------------------------------------------------- trophies (rules in src/trophies.cjs)
  // Fifteen one-time goals, judged from the levels the server verified in regular runs (settle). Each pays a little
  // SOL that the player claims. Claims never pass TR.RATE (0.2%) of everything the player has bet (u.wagered: run bets
  // and special entries), so trophy SOL stays inside the house's edge and a fresh account can't farm the easy ones.
  const TR_UNIT = Math.round(TR.UNIT * 1e9); // lamports per XP of a trophy
  // trophy SOL earned and not yet claimed, in lamports: counted as owed (db owed()) as far as the player's bets cover it
  const trBets = (u) => Math.max(0, (u.wagered || 0) - (u.cp1 || 0)); // what trophy SOL is measured against: checkpoint 1 cash-outs left out
  const trOpen = (u) => TR.view(u.tro, trBets(u), TR_UNIT).list.filter((x) => x.earned && !x.claimed).reduce((a, x) => a + x.reward, 0);
  function trophyView(u) {
    const v = TR.view(u.tro, trBets(u), TR_UNIT);
    return { rate: v.rate, playedLamports: v.played, claimedLamports: v.claimed, open: v.open,
      list: v.list.map((x) => ({ id: x.id, xp: x.xp, rewardLamports: x.reward, earned: x.earned, claimedLamports: x.claimed, can: x.can, moreLamports: Math.ceil(x.more) })) };
  }
  app.get('/api/trophies', wrap(async (req) => tx(async (t) => ({ trophies: trophyView(await auth(t, req)) }))));
  app.post('/api/trophies/claim', limit('runs', 240, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req);
    const id = String((req.body || {}).id || '');
    const r = TR.claim(u.tro, id, trBets(u), TR_UNIT);
    u.tro = r.s; u.trOpen = trOpen(u);
    if (r.error === 'unknown') throw new HttpError(404, 'Trophy not found');
    if (r.error === 'locked') throw bad('Earn this trophy first');
    if (r.error === 'claimed') throw bad('Already claimed');
    if (r.error) throw bad('Bet ' + Math.ceil(r.more / 1e7) / 100 + ' SOL more to claim this');
    await t.credit(u, r.amount, 'trophy', id);
    u.returned += r.amount; u.trophyPaid = (u.trophyPaid || 0) + r.amount; // counts in the player's return
    await t.incSetting('trophyPaid', r.amount);
    await review(t, u);
    return { id, lamports: r.amount, trophies: trophyView(u), ...publicMe(u) };
  })));

  // ---------------------------------------------------------------- reviews: limits, holds, big wins, bots
  async function review(t, u) {
    // limit accounts that keep beating the house (skilled players and bots)
    let why = null;
    if (!u.flagged) why = sharpWhy(u, CFG); // server/lib/sharp.mjs
    if (!u.flagged && swishWhy(u)) why = swishWhy(u); // server/lib/botcheck.mjs: rings since the last unflag
    if (why) {
      u.flagged = { reason: why, at: Date.now() };
      await t.addReview('flag', u.address, null, { reason: why, wagered: u.wagered, returned: u.returned, runs: u.runs });
      t.afterCommit(() => log.alert('flag-' + u.address, `Account ${u.address} was limited: ${why}.`));
      t.afterCommit(marksBack); // its waiting duel marks go back to it (round 341)
      return;
    }
    // Already limited: a second reason still gets one review row (round 328). Without it a bot limited first for its
    // return could swish nearly every ring while limited, the person lifting the limit saw only the first reason, and
    // lifting it reset the swish count, so the evidence was gone.
    if (u.flagged) {
      const also = Array.isArray(u.flagged.also) ? u.flagged.also : [];
      for (const w of [swishWhy(u), sharpWhy(u, CFG)]) {
        if (!w || w === u.flagged.reason || also.includes(w)) continue;
        also.push(w); u.flagged = { ...u.flagged, also: [...also] };
        await t.addReview('flag', u.address, null, { reason: w, wagered: u.wagered, returned: u.returned, runs: u.runs, limitedFor: u.flagged.reason });
        t.afterCommit(() => log.alert('flag-' + u.address + w, `Account ${u.address}, already limited (${u.flagged.reason}), also shows: ${w}.`));
      }
    }
  }
  // A player's voided levels share one open review, counted up, with the latest few runs: each void costs only a minimum
  // bet, so one review apiece let one wallet bury the operator's list (round 250: 520 voids in 4 s for 0.52 SOL hid
  // every review that came after them, since the list shows the first 500).
  async function voidReview(t, address, ref, details) {
    const open = await t.q(`select id, details from reviews where kind = 'void' and address = $1 and status = 'open' order by id limit 1`, [address]);
    if (!open.rowCount) return t.addReview('void', address, ref, details);
    const d = open.rows[0].details || {};
    const recent = [...(d.recent || []), { ref: String(ref), ...details }].slice(-10);
    await t.q(`update reviews set details = $2::jsonb where id = $1`, [open.rows[0].id, JSON.stringify({ ...d, count: (d.count || 1) + 1, recent })]);
    return open.rows[0].id;
  }
  async function hold(t, u, reason, details) {
    // An account already held still gets a review row for each new reason, once (round 327): the big-win hold comes
    // first in a pot's settle, so a moved copy's 'pot places tie ring for ring' was dropped and whoever released the
    // big win never saw it. One row per reason, so a held account can't fill the queue by repeating one.
    if (u.hold) {
      const also = Array.isArray(u.hold.also) ? u.hold.also : [];
      if (reason === u.hold.reason || also.includes(reason)) return;
      u.hold = { ...u.hold, also: [...also, reason] };
    } else u.hold = { reason, at: Date.now() };
    await t.addReview('hold', u.address, details.ref || null, { reason, ...details });
    t.afterCommit(marksBack); // its waiting duel marks go back to it (round 341)
    t.afterCommit(() => log.alert('hold-' + u.address + reason, `Withdrawals by ${u.address} are held for review: ${reason} (${JSON.stringify(details)}).`));
  }
  // a hold or a limit gives the account's waiting duel marks back, and none is matched while it stands (round 341)
  const marksBack = () => sweepDuels().catch((e) => log.error('duel refund after a hold failed', { err: e }));
  async function bigWin(t, u, run, payout) {
    if (payout >= CFG.bigWin || (run.total >= CFG.bigWinX && payout >= CFG.bigWinXMin)) {
      await hold(t, u, 'big win', { ref: run.id, payoutLamports: payout, total: run.total, bet: run.bet });
    }
  }
  // A level's timing, from when its course was handed out: faster than the game runs is a bot; later than the game
  // runs plus the wait for the first tap and the network (CFG.maxLateMs, and CFG.lateRatio for a slow phone) is slow
  // motion or a pause, which the real-money page doesn't offer. Either one voids the level.
  function badTiming(gameMs, startedAt) {
    const elapsed = Date.now() - startedAt;
    if (elapsed < gameMs * CFG.minRealtime - 250) return { why: 'too fast', gameMs, elapsed };
    if (elapsed > gameMs * (1 + CFG.lateRatio) + CFG.maxLateMs) return { why: 'too late', gameMs, elapsed };
    return null;
  }
  const timingText = (b, what) => b.why === 'too fast' ? `${what} submitted faster than real time.` : `${what} handed in too late: a real-money level can't be paused or slowed down.`;
  async function botCheck(t, u, def, taps, ref) {
    u.bot = addSignals(u.bot, levelSignals(def, taps));
    const b = botScore(u.bot);
    if (b.score != null && b.score >= CFG.botReview) await hold(t, u, 'tap precision', { ref, ...b });
  }
  // a duel or pot flight that swished at nearly every ring of its course (lib/botcheck.mjs, flightWhy): a planned flight
  async function flightCheck(t, u, f, rings, ref) {
    const w = flightWhy(f.outcomes, rings);
    if (w) await hold(t, u, 'superhuman flight', { ref, ...w });
  }

  // Every open run holds its biggest possible win (a Hard bet: 1000x) of the house's cover until it ends. Without a
  // limit, a few dozen minimum bets from fresh wallets, kept open, could tie up the cover and stop everyone else
  // betting for little cost. So the open runs and specials from one network may hold at most NET_COVER_SHARE of the
  // cover nobody else is holding. The network is a keyed hash of the address (no raw IPs in the database). Behind a
  // proxy on mainnet with no TRUST_PROXY, every player shares the proxy's address, so the limit stays off there.
  const netOf = (req) => hmacHex(TOKEN_SECRET, 'net:' + netKey(req.ip)).slice(0, 24); // a whole IPv6 /64 is one network
  const netLimitOn = () => CFG.netCoverShare > 0 && (CFG.trustProxy || CFG.ipHeader || CFG.network !== 'mainnet-beta');
  // An IPv6 /48 as a whole may hold at most NET48_COVER_SHARE (round 205: one free tunnel /48 is 65,536 /64s, and 20
  // wallets on 20 of them, each with a minimum Hard bet open, stopped every Hard bet on the site). Returns the keys to
  // keep on the run (src, and src48 for IPv6).
  async function netCover(t, req, free, exposure) {
    if (!netLimitOn()) return null;
    const src = netOf(req), held = await t.openExposureFrom(src);
    if (held + exposure > CFG.netCoverShare * Math.max(0, free + held)) throw bad('Too many open bets from your network right now. Finish one first, or try again shortly.');
    const k48 = net48Key(req.ip);
    if (!k48) return { src };
    const src48 = hmacHex(TOKEN_SECRET, 'net48:' + k48).slice(0, 24), held48 = CFG.net48CoverShare > 0 ? await t.openExposureFrom(src48, 'src48') : 0;
    if (CFG.net48CoverShare > 0 && held48 + exposure > CFG.net48CoverShare * Math.max(0, free + held48)) throw bad('Too many open bets from your network right now. Finish one first, or try again shortly.');
    return { src, src48 };
  }

  // ---------------------------------------------------------------- runs
  async function getRun(t, u, runId) {
    const r = await t.run(String(runId || ''));
    if (!r || r.address !== u.address || (r.kind && r.kind !== 'run')) throw new HttpError(404, 'Run not found'); // specials and duels have their own routes
    return r;
  }
  async function settle(t, u, run, status) {
    // read before this run ends: what counts toward the specials' unlock so far (the query leaves open runs out)
    const playedBefore = run.kind === 'special' ? 0 : await runPlayed(t, u);
    run.status = status; run.endedAt = Date.now(); run.exposure = 0; coverBack(t);
    let payout = 0;
    if (OVER.includes(status)) { payout = Math.floor(run.bet * run.total); await t.credit(u, payout, 'payout', run.id); }
    run.payout = payout;
    u.returned += payout; u.runs++;
    // A regular run's bet counts as play here, once the run is over (runs started before this rule counted it at the
    // bet: no pc). A run cashed out at checkpoint 1 doesn't count: level 1 pays at least 1x, so a player who never
    // misses there would be paid mission SOL, rakeback and trophy SOL, work off a new account's bets and pad the winner
    // check's record, all at no risk. Nor does any cash-out that pays back no more than the bet (Easy's levels 1 and 2 pay
    // 1x a hoop, so a player who never misses there cashes out at checkpoint 2 with the bet back exactly; round 26). A
    // voided run counts for nothing either. The bets of these cash-outs add up in u.cp1, which the trophy SOL and
    // new-account sums leave out. One that paid more than its bet (Hard's level 1 pays 1.001x a hoop or more) still goes
    // to the winner check's evidence, though not to its count of results: a player who clears Hard's level 1 every time
    // and cashes out gets about 101.9% back at no risk, and leaving these runs out of the check entirely (rounds 24 to 26)
    // hid that edge from it (payouts round 27).
    const deferred = run.kind !== 'special' && run.pc, cp1 = deferred && status === 'cashout' && (run.level === 1 || payout <= run.bet);
    const counts = !deferred || (status !== 'void' && !cp1);
    if (cp1) u.cp1 = (u.cp1 || 0) + run.bet;
    // and the winner check's return line leaves them out too (security round 355): at about 100% back, 40 of them pulled a
    // planning bot's return back under SHARP_RTP. Counted from here on (u.cpx), so older cash-outs, whose payouts weren't
    // kept, can't make an account's return look higher than it is
    if (cp1) { const x = u.cpx || (u.cpx = { b: 0, r: 0, n: 0 }); x.b += run.bet; x.r += payout; x.n++; if (payout > run.bet) x.e = (x.e || 0) + 1; }
    if (!cp1) sharpAdd(u, run.bet, payout, run.kind !== 'special', CFG);
    else if (payout > run.bet) sharpAdd(u, run.bet, payout, true, CFG, true);
    // the specials open on play that was at risk (security round 306): a cash-out at checkpoint 1 paid the bet back at
    // no risk, so a strong player could open them with one top bet before their regular runs had shown their skill,
    // and start every special near SP.START (a pro got back about 146% over their first ten tries at each prize, against
    // about 123% after ten honest 0.05 SOL runs)
    if (run.kind !== 'special' && counts && status !== 'void') u.runCounted = playedBefore + run.bet;
    let playReady = [];
    if (deferred && counts) { rakeAdd(u, 'run', run.bet); playReady = missionPlay(t, u, run.bet); }
    // rakeback nets the payout against the bet; a voided run is no loss to pay back (its bet is treated as returned)
    if (counts) rakePay(u, run.kind === 'special' ? 'special' : 'run', status === 'void' ? run.bet : payout);
    // missions move on from the levels the server verified (a voided run doesn't count)
    if (run.kind !== 'special' && status !== 'void') {
      const r = MS.run(u.ms, verifiedLevels(run), potNow(), CFG.missionNeed);
      u.ms = r.s; run.missions = { done: r.done, opened: r.opened, ready: playReady.concat(missionReady(r.ready)) };
      xpAdd(u, LV.runXp(r.facts) + r.done.reduce((a, d) => a + d.xp, 0)); // the XP the server can vouch for; a level up releases rakeback
      // trophies are earned from the same verified levels; their SOL is claimed separately (/api/trophies/claim)
      const tr = TR.run(u.tro, verifiedLevels(run), { paid: payout > 0, total: run.total, hard: run.di === E.DIFFS.length - 1, nl: E.LEVELS }, Date.now());
      u.tro = tr.s; u.trOpen = trOpen(u); run.trophies = tr.earned;
    }
    await review(t, u);
    if (payout) await bigWin(t, u, run, payout);
    return payout;
  }
  // what a player has bet in regular runs (special entries aside); the specials open at CFG.specialUnlock
  // (u.runCounted: bets of regular runs that are over and counted as play; it replaced u.runPlayed, which counted every
  // bet at its start, so an account's old figure is read again from its runs)
  async function runPlayed(t, u) {
    if (u.runCounted == null) { u.runCounted = await t.runBets(u.address); delete u.runPlayed; }
    return u.runCounted;
  }

  app.post('/api/run/start', geo, limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { difficulty, lamports, clientSeed } = req.body || {};
    const di = Number(difficulty), bet = Math.floor(Number(lamports));
    if (!(di >= 0 && di < E.DIFFS.length && di === Math.floor(di))) throw bad('Unknown difficulty');
    if (typeof clientSeed !== 'string' || !/^[0-9a-zA-Z]{4,64}$/.test(clientSeed)) throw bad('Invalid client seed');
    if (!Number.isSafeInteger(bet) || !(bet >= CFG.minBet)) throw bad(`Minimum bet is ${solText(CFG.minBet)} SOL`);
    await pausedPlay();
    const now = await freeNow();
    if (now != null) {
      const m = maxBetFor(null, di, now);
      if (bet > m) throw bad(m >= CFG.minBet ? `Maximum bet on ${E.DIFFS[di].name} is ${solText(m)} SOL right now` : 'The house can’t take bets right now. Try again later.');
    }
    const reserves = await chain.reserves();
    const out = await tx(async (t) => {
      const u = await auth(t, req);
      if (await t.openRun(u.address)) throw bad('You already have a run in progress');
      if (bet > u.balance) throw bad('Not enough balance for that bet');
      // A bet over the caps that don't depend on the bankroll (MAX_BET, Easy's top bet, a flagged account's) is turned
      // down before the lock: turned down after it, the refusal cost nothing, and funded wallets sending over-cap bets
      // held every other player's run start in line behind the lock and the count of what's owed (security round 179:
      // 150 wallets made run starts take 3.7 s at 100,000 accounts)
      const top = maxBetFor(u, di, Infinity);
      if (bet > top) throw bad(`Maximum bet on ${E.DIFFS[di].name} is ${solText(top)} SOL`);
      await t.bankrollLock(); // one bet at a time from here: the cover check sees every other open bet
      const owed = await t.owed(reserves.slot), free = reserves.total - owed.total;
      const max = maxBetFor(u, di, free);
      if (bet > max) throw bad(max >= CFG.minBet ? `Maximum bet on ${E.DIFFS[di].name} is ${solText(max)} SOL right now` : 'The house can’t take bets right now. Try again later.');
      const exposure = bet * E.DIFFS[di].maxWin;
      if (free - exposure + bet < 0) throw bad('The house can’t cover a bet that size right now. Try a smaller bet.');
      const src = await netCover(t, req, free, exposure);
      await t.credit(u, -bet, 'bet', null);
      u.wagered += bet; await runPlayed(t, u); // read before this run is in the table (the unlock counts it once it's over)
      // the bet counts as play (mission SOL, rakeback, trophy SOL, the new-account bets) when the run settles, and not
      // if it's cashed out at checkpoint 1 (see settle)
      const ready = [];
      const run = {
        id: crypto.randomUUID(), address: u.address, kind: 'run', di, bet, exposure, pc: 1,
        serverSeed: crypto.randomBytes(32).toString('hex'), clientSeed, nonce: u.nonce++,
        level: 1, total: 1, streak: 0, status: 'playing', levels: [],
        createdAt: Date.now(), levelStartedAt: Date.now(), updatedAt: Date.now()
      };
      if (src) Object.assign(run, src);
      await t.insertRun(run);
      return { runId: run.id, serverSeedHash: sha256Hex(run.serverSeed), nonce: run.nonce, level: 1, levelSeed: levelSeed(run, 1), missions: { ready, view: missionView(u) }, ...publicMe(u) };
    });
    limitCache.at = 0; bankrollReading = null; // a count already under way may predate this bet
    return out;
  }));

  app.post('/api/run/level', limit('runs', 240, 60_000, who), wrap(async (req) => {
    const { runId, level, taps } = req.body || {};
    return tx(async (t) => {
      const u = await auth(t, req);
      const run = await getRun(t, u, runId);
      if (run.status !== 'playing') throw bad('This run is not waiting for a level');
      if (Number(level) !== run.level) throw bad('Wrong level');
      if (!E.validTaps(taps)) throw bad('Invalid tap data');
      const def = E.generateLevel(levelSeed(run, run.level), run.di, run.level);
      const r = E.replay(def, taps);
      // a real player can't finish a level faster than the game runs, or (on a page with no pause) much slower
      const tb = badTiming(r.ticks * E.DT * 1000, run.levelStartedAt);
      if (tb) {
        run.flag = tb.why; await settle(t, u, run, 'void');
        await voidReview(t, u.address, run.id, tb);
        // the void and its review are committed; the player gets the refusal
        t.afterCommit(() => log.warn('run voided: level ' + tb.why, { address: u.address, run: run.id }));
        return { __refuse: timingText(tb, 'Level') + ' The run was voided.' };
      }
      const pt = PAY.PAYTABLE[run.di][run.level - 1];
      const a = E.applyLevel(pt, r.outcomes, run.total, E.DIFFS[run.di].maxWin, run.streak);
      const counted = a.capped ? a.capIndex + 1 : r.outcomes.length;
      u.hoops += counted; u.swishes += r.outcomes.slice(0, counted).filter((o) => o === 'S').length;
      run.total = a.total; run.streak = a.streak; run.updatedAt = Date.now();
      run.levels.push({ level: run.level, taps: taps.length, outcomes: r.outcomes.join(''), result: r.result, ticks: r.ticks, counted, capped: a.capped,
        mov: r.outcomes.slice(0, counted).map((o, k) => (def.hoops[k].amp ? '1' : '0')).join(''),
        tilt: r.outcomes.slice(0, counted).map((o, k) => (def.hoops[k].tilt ? '1' : '0')).join('') });
      // the special levels' skill rating learns from every verified level (src/special.cjs)
      u.skill = SP.addLevel(u.skill, run.di, run.level, counted, !a.capped && r.result !== 'clear');
      rakeRings(u, run, counted, !a.capped && r.result !== 'clear');
      await botCheck(t, u, def, taps, run.id);
      let status;
      if (a.capped) status = 'maxwin';
      else if (r.result !== 'clear') status = 'bust';
      else if (run.level >= E.LEVELS) status = 'final';
      else status = 'checkpoint';
      let payout = 0;
      // parked at a checkpoint, the run holds only what it would cash out for: the rest of its cover goes back to the
      // house until the player goes on (/api/run/continue takes it again). Round 135: runs parked at checkpoint 1 (a
      // Hard level 1 pays at least 1x, so parking there costs nothing) each held 1000x their bet for 10 minutes, and a
      // few hundred minimum bets from 16 networks stopped every bet on the site.
      if (status === 'checkpoint') { run.status = 'checkpoint'; run.exposure = Math.floor(run.bet * run.total); coverBack(t); }
      else payout = await settle(t, u, run, status);
      return {
        status, total: run.total, outcomes: r.outcomes.slice(0, counted), streak: run.streak,
        potLamports: Math.floor(run.bet * run.total), payoutLamports: payout,
        missions: run.missions ? { ...run.missions, view: missionView(u) } : undefined,
        trophies: status === 'checkpoint' ? undefined : trophyView(u),
        serverSeed: status === 'checkpoint' ? undefined : run.serverSeed, ...publicMe(u)
      };
    }).then((out) => { if (out.__refuse) throw bad(out.__refuse); return out; });
  }));

  app.post('/api/run/continue', limit('runs', 240, 60_000, who), wrap(async (req) => {
    const reserves = await chain.reserves(), now = await freeNow();
    const out = await tx(async (t) => {
      const u = await auth(t, req);
      const run = await getRun(t, u, (req.body || {}).runId);
      if (run.status !== 'checkpoint') throw bad('Nothing to continue');
      // going on takes back the run's whole cover (its biggest possible win), under the same checks as a new bet
      const need = run.bet * E.DIFFS[run.di].maxWin, held = Number(run.exposure) || 0;
      if (need > held) {
        // turned down before the lock when the shared bankroll reading already can't cover it (security round 182)
        if (now != null && now - (need - held) < 0) throw bad('The house can’t cover more levels right now. Cash out, or try again shortly.');
        await t.bankrollLock();
        const owed = await t.owed(reserves.slot), free = reserves.total - owed.total;
        if (free - (need - held) < 0) throw bad('The house can’t cover more levels right now. Cash out, or try again shortly.');
        const src = await netCover(t, req, free, need - held);
        if (src) Object.assign(run, src);
        run.exposure = need;
      }
      run.level++; run.status = 'playing'; run.levelStartedAt = Date.now(); run.updatedAt = Date.now();
      return { level: run.level, levelSeed: levelSeed(run, run.level) };
    });
    limitCache.at = 0; bankrollReading = null;
    return out;
  }));

  app.post('/api/run/cashout', limit('runs', 240, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req);
    const run = await getRun(t, u, (req.body || {}).runId);
    if (run.status !== 'checkpoint') throw bad('You can only cash out at a checkpoint');
    const payout = await settle(t, u, run, 'cashout');
    return { payoutLamports: payout, total: run.total, serverSeed: run.serverSeed, missions: { ...run.missions, view: missionView(u) }, trophies: trophyView(u), ...publicMe(u) };
  })));

  // ---------------------------------------------------------------- special levels (rules in src/special.cjs)
  // Three a UTC day, prizes 2x, 3x and 5x a fixed entry. Every course is set for the player's level in that special,
  // which moves like a weighted staircase (up after a clear, down after a miss) and settles where they clear it often
  // enough to get back 90%: the house expects 10% from everyone. Each attempt gets a fresh course from its own provably
  // fair seed, HMAC-SHA256(serverSeed, clientSeed:nonce:special). Accounts limited for beating the house can't enter.
  // Each prize has SP.PER_SLOT specials a day, in an order that's the same for everyone: a player is on the one after
  // those they've cleared today (their wins), and once they've cleared them all that prize is done until tomorrow.
  // The player picks the stake (CFG.specialStakes) and the prize is the stake times the special's multiple; each
  // stake keeps its own level at each prize (src/special.cjs), so every stake has its own course for the player.
  function specialsToday(u, stake = CFG.specialEntry) {
    const day = SP.dayKey(potNow()), forced = CFG.specialRecipe && SP.BY[CFG.specialRecipe];
    const wins = u && u.special && u.special.day === day && Array.isArray(u.special.wins) ? u.special.wins : null;
    return {
      day, fee: stake,
      list: SP.specialsFor(day, wins).map(({ slot, x, recipe, at, of, done, next }) => {
        const R = forced || recipe, d = SP.levelOf(u && u.skill, slot, stake / LAMPORTS), c = SP.courseFor(d, R.id, x);
        const tiers = SP.tiersFor(u && u.skill, slot, R.id, x, CFG.specialStakes.map((st) => st / LAMPORTS)).map((c2, i) => ({ ...c2, stake: CFG.specialStakes[i], prize: Math.floor(CFG.specialStakes[i] * x) }));
        return { slot, x, recipe: R, g: c.g, n: c.n, chance: c.chance, capped: !!c.capped, level: Math.round(d * 100) / 100, levelName: SP.levelName(d), prize: Math.floor(stake * x), tiers, at, of, done, next: done ? null : forced && next ? forced : next };
      })
    };
  }
  // a stake opens once the player's regular-run bets reach SP.UNLOCK of it (the specials themselves at CFG.specialUnlock)
  const stakeUnlock = (stake) => Math.max(CFG.specialUnlock, Math.round(SP.UNLOCK * stake));
  const unlockText = () => `Bet ${solText(CFG.specialUnlock)} SOL in regular runs to unlock the special levels (a cash-out that only gives the bet back doesn’t count)`;
  async function specialView(t, u) {
    const { day, fee, list } = specialsToday(u);
    const tl = u && u.special && u.special.day === day ? u.special : null;
    const played = u ? await runPlayed(t, u) : 0;
    const out = {
      day, feeLamports: fee, closesAt: SP.closesAt(day) - potClock, target: SP.TARGET, unlockLamports: CFG.specialUnlock,
      stakes: CFG.specialStakes.map((st) => ({ stakeLamports: st, unlockLamports: stakeUnlock(st), open: !!u && played >= stakeUnlock(st) })),
      specials: list.map((s) => ({
        slot: s.slot, x: s.x, prizeLamports: s.prize, recipe: { id: s.recipe.id, name: s.recipe.name, blurb: s.recipe.blurb },
        at: s.at, of: s.of, done: s.done, next: s.next ? { id: s.next.id, name: s.next.name } : null,
        course: { grade: s.g, rings: s.n, chance: s.chance, capped: s.capped, level: s.level, levelName: s.levelName } /* named from the unrounded level, as each stake's course is: 4.4996 is Pro there and must not read Elite here */, me: tl ? { tries: tl.tries[s.slot] || 0, wins: tl.wins[s.slot] || 0 } : { tries: 0, wins: 0 },
        tiers: s.tiers.map((c) => ({ stakeLamports: c.stake, prizeLamports: c.prize, course: { grade: c.g, rings: c.n, chance: c.chance, capped: c.capped, level: c.level, levelName: c.levelName } }))
      }))
    };
    if (u) out.me = { blocked: !!u.flagged, skill: SP.rating(u.skill), playedLamports: played, locked: played < CFG.specialUnlock };
    return out;
  }
  app.get('/api/special', wrap(async (req) => tx(async (t) => specialView(t, await maybeAuth(t, req)))));
  app.post('/api/special/start', geo, limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { clientSeed, slot } = req.body || {};
    const stake = req.body && req.body.stakeLamports != null ? req.body.stakeLamports : CFG.specialEntry;
    if (typeof clientSeed !== 'string' || !/^[0-9a-zA-Z]{4,64}$/.test(clientSeed)) throw bad('Invalid client seed');
    if (!(slot >= 0 && slot < SP.SLOTS.length && slot === Math.floor(slot))) throw bad('Unknown special level');
    if (!CFG.specialStakes.includes(stake)) throw bad('Pick one of the stakes on offer');
    await pausedPlay();
    const reserves = await chain.reserves(), now = await freeNow();
    const out = await tx(async (t) => {
      const u = await auth(t, req);
      if (await t.openRun(u.address)) throw bad('Finish your current run first');
      if (u.flagged) throw bad('The special levels aren’t available on this account');
      const played = await runPlayed(t, u);
      if (played < CFG.specialUnlock) throw bad(unlockText());
      if (played < stakeUnlock(stake)) throw bad(`Bet ${solText(stakeUnlock(stake))} SOL in regular runs to stake ${solText(stake)} SOL`);
      const { day, fee, list } = specialsToday(u, stake), s = list[slot];
      if (s.done) throw bad(`You’ve cleared all ${s.of} of today’s ${s.x}× specials. New ones come at midnight UTC.`);
      if (u.balance < fee) throw bad('Not enough balance for that stake');
      if (s.prize > CFG.maxPayout) throw bad('That stake is too big for the house right now. Try a smaller one.'); // before the lock (security round 179)
      // and over what the house can cover right now, from the shared bankroll reading (security round 182)
      if (now != null && s.prize > Math.min(CFG.maxPayout, Math.floor(CFG.riskFraction * Math.max(0, now)))) throw bad('That stake is too big for the house right now. Try a smaller one.');
      await t.bankrollLock();
      const owed = await t.owed(reserves.slot), free = reserves.total - owed.total;
      // the prize is a bet's biggest win: within MAX_PAYOUT and RISK_FRACTION of the free bankroll, like a run's
      if (s.prize > Math.min(CFG.maxPayout, Math.floor(CFG.riskFraction * Math.max(0, free)))) throw bad('That stake is too big for the house right now. Try a smaller one.');
      if (free - s.prize + fee < 0) throw bad('The house can’t cover the prize right now. Try again later.');
      const src = await netCover(t, req, free, s.prize);
      await t.credit(u, -fee, 'special_entry', null);
      u.wagered += fee;
      rakeAdd(u, 'special', fee);
      const ready = missionPlay(t, u, fee);
      if (!u.special || u.special.day !== day || !Array.isArray(u.special.tries)) u.special = { day, tries: [0, 0, 0], wins: [0, 0, 0] };
      if (CFG.specialDayTries && u.special.tries[slot] >= CFG.specialDayTries) throw bad(`That special is limited to ${CFG.specialDayTries} attempts a day. It's back tomorrow.`);
      u.special.tries[slot]++;
      const run = {
        id: crypto.randomUUID(), address: u.address, kind: 'special', slot, recipe: s.recipe.id, grade: s.g, rings: s.n, chance: s.chance,
        day, di: SP.GRADES[s.g][0], bet: fee, prize: s.prize, exposure: s.prize,
        serverSeed: crypto.randomBytes(32).toString('hex'), clientSeed, nonce: u.nonce++,
        level: 1, total: 1, status: 'playing', levels: [], createdAt: Date.now(), levelStartedAt: Date.now(), updatedAt: Date.now()
      };
      if (src) Object.assign(run, src);
      await t.insertRun(run);
      return {
        runId: run.id, serverSeedHash: sha256Hex(run.serverSeed), nonce: run.nonce, seed: levelSeed(run, 'special'),
        slot, recipe: s.recipe.id, grade: s.g, rings: s.n, chance: s.chance, feeLamports: fee, prizeLamports: s.prize,
        missions: { ready, view: missionView(u) }, special: await specialView(t, u), ...publicMe(u)
      };
    });
    limitCache.at = 0; bankrollReading = null; // a count already under way may predate this bet
    return out;
  }));
  app.post('/api/special/finish', limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { runId, taps } = req.body || {};
    return tx(async (t) => {
      const u = await auth(t, req);
      const run = await t.run(String(runId || ''));
      if (!run || run.address !== u.address || run.kind !== 'special') throw new HttpError(404, 'Run not found');
      if (run.status !== 'playing') throw bad('This attempt is already over');
      const def = SP.generate(levelSeed(run, 'special'), run.recipe, run.grade, run.rings);
      if (!E.validTaps(taps, def.maxTicks)) throw bad('Invalid tap data');
      const r = E.replay(def, taps);
      const tb = badTiming(r.ticks * E.DT * 1000, run.levelStartedAt);
      if (tb) {
        run.flag = tb.why; await settle(t, u, run, 'void');
        await voidReview(t, u.address, run.id, tb);
        return { __refuse: timingText(tb, 'Level') + ' The attempt was voided.' };
      }
      const won = r.result === 'clear';
      u.hoops += r.outcomes.length; u.swishes += r.outcomes.filter((o) => o === 'S').length;
      u.skill = SP.addSpecial(u.skill, run.slot, won, r.outcomes.length, run.bet / LAMPORTS); // that special's level at that stake moves: up after a clear, down after a miss
      await botCheck(t, u, def, taps, run.id);
      run.levels.push({ level: 1, taps: taps.length, outcomes: r.outcomes.join(''), result: r.result, ticks: r.ticks });
      run.total = won ? run.prize / run.bet : 0;
      const status = won ? 'won' : 'lost';
      run.status = status; run.endedAt = Date.now(); run.exposure = 0; coverBack(t);
      const payout = won ? run.prize : 0;
      run.payout = payout;
      if (payout) { await t.credit(u, payout, 'special_prize', run.id); }
      u.returned += payout; u.runs++;
      sharpAdd(u, run.bet, payout, false, CFG);
      rakePay(u, 'special', payout);
      if (won && u.special && u.special.day === run.day && Array.isArray(u.special.wins)) u.special.wins[run.slot]++;
      xpAdd(u, LV.specialXp(MS.facts([{ outcomes: r.outcomes.join(''), clear: false }]).points, won));
      await review(t, u);
      if (payout) await bigWin(t, u, run, payout);
      return { status, outcomes: r.outcomes, result: r.result, payoutLamports: payout, serverSeed: run.serverSeed, special: await specialView(t, u), ...publicMe(u) };
    }).then((out) => { if (out.__refuse) throw bad(out.__refuse); return out; });
  }));

  // ---------------------------------------------------------------- duels (rules in src/duel.cjs)
  // Two players fly the same course; whoever gets further takes the pot, and the house keeps DU.RAKE of each entry
  // whoever wins: it never takes a side. A player with nobody to race sets the mark (the flight waits, its entry
  // held and counted as owed); the next player to enter races it, with the mark's taps to draw as a ghost, and the
  // duel settles when they finish. Both flights are judged only from the server's replay of the taps. A mark nobody
  // takes on within CFG.duelWaitMs is refunded in full. The entry counts as play (missions, rakeback, trophy SOL)
  // only once a duel settles, so parking marks that get refunded earns nothing.
  const DUEL_MARKS = 3; // marks one player can have waiting at once
  // A mark whose owner signed out everywhere after posting it holds whoever beats it for review (round 407), but only at
  // this stake or more (round 408): at 0.01 SOL a griefer posted 3 bad marks, signed out and held 12 honest players for
  // 0.12 SOL. Below it a thief's leftover marks take at most DUEL_MARKS x 0.05 SOL; at it each held winner costs 0.1 SOL.
  const MARK_OUT_REVIEW = 100_000_000;
  const duelDef = (run) => DU.generate(levelSeed(run, 'duel'));
  const duelDay = (u) => { const day = SP.dayKey(potNow()); if (!u.duel || u.duel.day !== day) u.duel = { day, w: 0, l: 0, d: 0, last: u.duel ? u.duel.last : null }; return u.duel; };
  async function duelView(t, u) {
    const fee = CFG.duelEntry, out = { feeLamports: fee, prizeLamports: DU.pot(fee), rake: DU.RAKE, rings: DU.RINGS, today: { w: 0, l: 0, d: 0 }, last: null, waiting: [] };
    // the stakes on offer, each with what the winner takes and how many other players' marks are waiting at it
    // the bet column is the mark's stake (doc.bet, set when the mark is made and never changed)
    const m = await t.q(`select bet, count(*)::int as n from runs where kind = 'duel' and status = 'waiting' and address <> $1
      and not exists (select 1 from users x where x.address = runs.address and (jsonb_typeof(x.hold) = 'object' or jsonb_typeof(x.flagged) = 'object')) group by 1`, [u ? u.address : '']);
    const open = new Map(m.rows.map((x) => [Number(x.bet), x.n]));
    out.stakes = CFG.duelStakes.map((st) => ({ stakeLamports: st, prizeLamports: DU.pot(st), waiting: open.get(st) || 0 }));
    if (!u) return out;
    const d = u.duel && u.duel.day === SP.dayKey(potNow()) ? u.duel : null;
    if (d) out.today = { w: d.w, l: d.l, d: d.d };
    out.last = (u.duel && u.duel.last) || null; out.blocked = !!u.flagged;
    const r = await t.q(`select doc from runs where address = $1 and kind = 'duel' and status in ('waiting', 'matched') order by created_at limit 5`, [u.address]);
    out.waiting = r.rows.map((x) => ({ rings: x.doc.flight.rings, score: x.doc.flight.score, at: x.doc.endedAt, stakeLamports: x.doc.bet }));
    return out;
  }
  // both flights are in: pay the pot, close both, count the entries as play and note the result for both players
  async function duelSettle(t, a, ua, b, ub) {
    const cmp = DU.compare(a.flight, b.flight), pay = DU.payouts(a.bet, cmp);
    await t.incSetting('houseRake', 2 * a.bet - pay.a - pay.b); // the house's cut of both entries (and the odd lamport of a split pot)
    for (const [run, u, amount, other, c] of [[a, ua, pay.a, b, cmp], [b, ub, pay.b, a, -cmp]]) {
      run.status = c > 0 ? 'won' : c < 0 ? 'lost' : 'draw'; run.exposure = 0; run.payout = amount; run.total = amount / run.bet; run.settledAt = Date.now(); run.rival = other.id;
      if (amount) await t.credit(u, amount, 'duel_prize', run.id);
      u.returned += amount; u.wagered += run.bet;
      sharpPvp(u, run.bet, amount); // player against player: not play against the house
      if (!run.flag) { rakeAdd(u, 'duel', run.bet); rakePay(u, 'duel', amount); } // stake and payout count together, when the duel settles; a voided flight counts for nothing
      missionPlay(t, u, run.bet); // may release mission SOL, which waits for the player's claim
      if (run.flag !== 'too fast') xpAdd(u, LV.specialXp(run.flight.score, false)); // the flight's XP, once the duel settles
      if (c > 0) xpAdd(u, LV.specialXp(0, true)); // the win bonus, as for a cleared special
      const d = duelDay(u); d[c > 0 ? 'w' : c < 0 ? 'l' : 'd']++;
      d.last = { status: run.status, you: { rings: run.flight.rings, score: run.flight.score }, rival: { rings: other.flight.rings, score: other.flight.score }, payoutLamports: amount, t: Date.now() };
      if (amount) await bigWin(t, u, run, amount);
    }
  }
  // one flight is over: a mark waits for a rival, a rival's flight settles the duel
  async function duelFinish(t, u, run, f, taps, wasOut = !!(u.hold || u.flagged)) {
    run.flight = { rings: f.rings, score: f.score, cleared: f.cleared }; run.taps = taps; run.endedAt = Date.now();
    run.levels.push({ level: 1, taps: taps.length, outcomes: f.outcomes.join(''), result: f.result, ticks: f.ticks });
    u.runs++;
    if (run.mark) {
      const a = await t.run(run.mark), ua = await t.user(a.address), aWasOut = !!(ua.hold || ua.flagged);
      await duelSettle(t, a, ua, run, u);
      // a mark whose owner signed out everywhere after posting it may have been posted by a thief with a stolen token,
      // flown badly for their own wallet to beat (security round 407): the winner waits for a person, from MARK_OUT_REVIEW
      if (a.ownerOut && run.status === 'won' && a.bet >= MARK_OUT_REVIEW) await hold(t, u, 'beat a duel mark whose owner then signed out everywhere (a stolen sign-in?)', { ref: run.id, mark: a.id, markOwner: a.address, signedOutAt: a.ownerOut });
      // A hold or a limit stops an account starting duels and gives back its waiting marks (round 341), but one landing
      // while a partner was already racing its mark, or while it was racing a partner's mark and could lose on purpose,
      // let the duel settle and pass the stake on (round 450): the winner of a duel against an account under a hold or a
      // limit waits for a person too. Only a hold or limit in place before this flight's own checks and the settle counts
      // (round 452): a precise bot could trip its own tap-precision hold with a losing flight and so have the honest
      // player whose mark it lost to held
      const loser = run.status === 'won' ? ua : run.status === 'lost' ? u : null, winner = loser === ua ? u : loser === u ? ua : null;
      if (loser && winner && (loser === ua ? aWasOut : wasOut)) await hold(t, winner, 'won a duel against an account under a hold or limit (passing its money on?)', { ref: run.id, other: loser.address });
      await review(t, ua);
    } else { run.status = 'waiting'; duelDay(u); }
    await review(t, u);
  }
  app.get('/api/duel', wrap(async (req) => tx(async (t) => duelView(t, await maybeAuth(t, req)))));
  app.post('/api/duel/start', geo, limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { clientSeed } = req.body || {};
    const stake = req.body && req.body.stakeLamports != null ? req.body.stakeLamports : CFG.duelEntry;
    if (typeof clientSeed !== 'string' || !/^[0-9a-zA-Z]{4,64}$/.test(clientSeed)) throw bad('Invalid client seed');
    if (!CFG.duelStakes.includes(stake)) throw bad('Pick one of the stakes on offer');
    await pausedPlay();
    return tx(async (t) => {
      const u = await auth(t, req);
      if (await t.openRun(u.address)) throw bad('Finish your current run first');
      if (u.flagged) throw bad('Duels aren’t available on this account');
      // a hold keeps money in the account until a person has looked: losing a duel or a pot entry on purpose would
      // pass it to another player
      if (u.hold) throw bad('Duels aren’t available while your account is waiting for a quick review');
      if (u.balance < stake) throw bad('Not enough balance for that stake');
      await youngStake(t, u, stake);
      // the oldest mark at this stake from another wallet, if there is one (skipping any that another player is taking right now)
      // never a mark of an account under a hold or a limit (security round 341): it was flown before the hold, badly on
      // purpose if need be, and its rival sees the flight, so a partner could beat it and take the held account's stake.
      // A join on the users key, not a scan of every account: 0.02 ms against 24 ms at 300,000 accounts (round 344)
      // The mark's account row is share-locked with the mark, skipping one that another transaction holds (round 345): a
      // hold being set right now locks that row, and without this the start waited on it and then took the mark its
      // snapshot had read as clear. Skipping, not waiting, also keeps two players who take each other's marks at the same
      // moment from waiting on each other's rows.
      const m = await t.q(`select runs.id from runs join users x on x.address = runs.address where runs.kind = 'duel' and runs.status = 'waiting'
        and runs.address <> $1 and runs.bet = $2 and jsonb_typeof(x.hold) is distinct from 'object' and jsonb_typeof(x.flagged) is distinct from 'object'
        order by runs.created_at limit 1 for update of runs skip locked for share of x skip locked`, [u.address, stake]);
      const mark = m.rows.length ? await t.run(m.rows[0].id) : null;
      const fee = stake;
      if (!mark) {
        const w = await t.q(`select count(*)::int as n from runs where address = $1 and kind = 'duel' and status in ('waiting', 'matched')`, [u.address]);
        if (w.rows[0].n >= DUEL_MARKS) throw bad(`You have ${DUEL_MARKS} marks waiting for a rival. Come back when one has been taken on.`);
      }
      await t.credit(u, -fee, 'duel_entry', null);
      const run = {
        id: crypto.randomUUID(), address: u.address, kind: 'duel', di: 0, bet: fee, exposure: fee, mark: mark ? mark.id : null,
        // a rival flies the mark's own course, so the seeds are the mark's
        serverSeed: mark ? mark.serverSeed : crypto.randomBytes(32).toString('hex'), clientSeed: mark ? mark.clientSeed : clientSeed, nonce: mark ? mark.nonce : u.nonce++,
        level: 1, total: 1, status: 'playing', levels: [], createdAt: Date.now(), levelStartedAt: Date.now(), updatedAt: Date.now(),
        net: netOf(req) // the network it was posted from: a sign-out from another network notes it (round 429)
      };
      if (mark) { mark.status = 'matched'; mark.takenBy = run.id; }
      await t.insertRun(run);
      await t.flush(); // the view below reads the runs table
      return {
        runId: run.id, serverSeedHash: sha256Hex(run.serverSeed), clientSeed: run.clientSeed, nonce: run.nonce, seed: levelSeed(run, 'duel'), feeLamports: fee, prizeLamports: DU.pot(fee),
        rival: mark ? { name: 'Rival', taps: mark.taps, rings: mark.flight.rings, score: mark.flight.score, cleared: mark.flight.cleared } : null,
        missions: { ready: [], view: missionView(u) }, duel: await duelView(t, u), ...publicMe(u)
      };
    });
  }));
  app.post('/api/duel/finish', limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { runId, taps, stop } = req.body || {};
    return tx(async (t) => {
      const u = await auth(t, req);
      const run = await t.run(String(runId || ''));
      if (!run || run.address !== u.address || run.kind !== 'duel') throw new HttpError(404, 'Run not found');
      if (run.status !== 'playing') throw bad('This duel is already over');
      const def = duelDef(run);
      if (!E.validTaps(taps, def.maxTicks)) throw bad('Invalid tap data');
      if (stop != null && !(Number.isInteger(stop) && stop > 0 && stop <= def.maxTicks)) throw bad('Invalid tap data');
      // a player already past a rival who's out stops there; a mark is always flown to its end
      let f = DU.fly(def, taps, run.mark && stop != null ? stop : null);
      const wasOut = !!(u.hold || u.flagged); // before this flight's own checks (round 452)
      const tb = badTiming(f.ticks * E.DT * 1000, run.levelStartedAt);
      // the mark's flight was handed over as the ghost: a rival flight that replays it counts for nothing (DU.copied)
      const mk = run.mark ? await t.run(run.mark) : null, cp = mk ? DU.copied(mk.taps, taps) : null;
      if (tb) { // faster than real time, or slowed down: the flight counts for nothing
        run.flag = tb.why; await voidReview(t, u.address, run.id, tb);
        f = { rings: 0, score: 0, cleared: false, outcomes: [], result: 'void', ticks: f.ticks };
      } else if (cp && cp.copy) {
        run.flag = 'copied the rival\'s flight';
        await voidReview(t, u.address, run.id, { why: run.flag, matched: cp.matched, of: cp.of, share: Math.round(cp.share * 100) / 100, mark: mk.id });
        f = { rings: 0, score: 0, cleared: false, outcomes: [], result: 'void', ticks: f.ticks };
      } else {
        u.hoops += f.rings; u.swishes += f.outcomes.filter((o) => o === 'S').length;
        await flightCheck(t, u, f, DU.RINGS, run.id);
        await botCheck(t, u, def, taps, run.id); // the flight's XP comes when the duel settles (duelSettle): a mark that's refunded earns nothing
      }
      await duelFinish(t, u, run, f, taps, wasOut);
      await t.flush(); // the view below reads the runs table
      const a = run.mark ? await t.run(run.mark) : null;
      return {
        status: run.status, you: run.flight, rival: a ? { rings: a.flight.rings, score: a.flight.score } : null, payoutLamports: run.payout || 0,
        serverSeed: run.serverSeed, missions: { view: missionView(u) }, duel: await duelView(t, u), ...publicMe(u)
      };
    });
  }));
  if (CFG.devEndpoints) app.post('/api/dev/runs/sweep', wrap(async () => { await sweepRuns(); return { ok: true }; })); // tests: close abandoned runs now
  if (CFG.devEndpoints) app.post('/api/dev/duel/sweep', wrap(async () => { await sweepDuels(); return { ok: true }; })); // tests: refund old marks now
  // marks nobody took on: the entry goes back in full
  async function sweepDuels() {
    // marks nobody took in time, and at once the marks of an account under a hold or a limit (round 341)
    const r = await db.pool.query(`select id, address from runs where kind = 'duel' and status = 'waiting' and ((doc->>'endedAt')::bigint < $1
      or exists (select 1 from users x where x.address = runs.address and (jsonb_typeof(x.hold) = 'object' or jsonb_typeof(x.flagged) = 'object'))) limit 200`, [Date.now() - CFG.duelWaitMs]);
    for (const row of r.rows) {
      await tx(async (t) => {
        const u = await t.user(row.address), run = await t.run(row.id);
        if (!run || run.status !== 'waiting') return;
        await t.credit(u, run.bet, 'duel_refund', run.id);
        run.status = 'refunded'; run.exposure = 0; run.payout = run.bet; run.settledAt = Date.now();
        duelDay(u).last = { status: 'refunded', you: { rings: run.flight.rings, score: run.flight.score }, rival: null, payoutLamports: run.bet, t: Date.now() };
      }).catch((e) => log.error('duel refund failed', { err: e, run: row.id }));
    }
  }

  // provably fair: anyone can check a finished run
  app.get('/api/run/:id', wrap(async (req) => tx(async (t) => {
    const run = await t.run(req.params.id, { lock: false });
    if (!run) throw new HttpError(404, 'Run not found');
    const done = !OPEN.includes(run.status) && run.status !== 'waiting' && run.status !== 'matched'; // a duel mark's seed stays shut until its rival has flown
    return {
      id: run.id, kind: run.kind || 'run', recipe: run.recipe, grade: run.grade, rings: run.rings, difficulty: run.di, betLamports: run.bet, status: run.status, total: run.total, payoutLamports: run.payout || 0,
      serverSeedHash: sha256Hex(run.serverSeed), serverSeed: done ? run.serverSeed : undefined, clientSeed: run.clientSeed, nonce: run.nonce, levels: run.levels
    };
  })));

  // the operator's API (review queue, approvals, pauses, the allowlist, solvency)
  mountAdmin(app, { db, tx, chain, payments, CFG, log, wrap, HttpError, bankroll, settlePots, resetPauses: () => { pauseCache.at = 0; }, publicMe, marksBack });

  // abandoned runs: a waiting checkpoint is cashed out for the player; an abandoned level is lost
  // a flight or level the player may still hand in on time (badTiming): its course's time, the late allowance, then 30 s
  // for the network. A special, pot or duel course runs up to 140 s, so on mainnet's widest timing settings a valid
  // hand-in can come 240 s in, past PLAYING_TIMEOUT_MS: the sweep waits for the later of the two.
  async function sweepDue(t, run) {
    let ticks = E.MAX_TICKS;
    if (run.kind === 'pot') ticks = potCourse(await t.pot(run.day)).maxTicks;
    else if (run.kind === 'duel') ticks = duelDef(run).maxTicks;
    else if (run.kind === 'special') ticks = SP.generate(levelSeed(run, 'special'), run.recipe, run.grade, run.rings).maxTicks;
    const onTime = ticks * E.DT * 1000 * (1 + CFG.lateRatio) + CFG.maxLateMs + 30_000;
    return Date.now() - run.levelStartedAt > Math.max(CFG.playingTimeoutMs, onTime);
  }
  async function sweepRuns() {
    const now = Date.now();
    // Each kind of row gets its own page, oldest first. A level the player may still hand in is left open (sweepDue),
    // and in one shared, unordered page of 200 such levels kept every run that was due out of it for as long as there
    // were 200 of them (round 249: 205 runs started from fresh wallets and left alone held a player's checkpoint
    // cash-out past 70 s, and anyone flying a long pot, duel or special course past the first minute is such a level).
    // A regular level is only picked once no hand-in can still count, and the oldest long courses come first, so a run
    // that is due waits at most until the longest course could still be handed in.
    const plainDue = now - Math.max(CFG.playingTimeoutMs, E.MAX_TICKS * E.DT * 1000 * (1 + CFG.lateRatio) + CFG.maxLateMs + 30_000);
    const parked = await db.pool.query(`select id, address from runs where status = 'checkpoint' and (doc->>'updatedAt')::bigint < $1 order by (doc->>'updatedAt')::bigint limit 200`, [now - CFG.checkpointTimeoutMs]);
    const left = await db.pool.query(`select id, address from runs where status = 'playing' and (doc->>'levelStartedAt')::bigint < $1 and (kind <> 'run' or (doc->>'levelStartedAt')::bigint < $2) order by (doc->>'levelStartedAt')::bigint limit 200`,
      [now - CFG.playingTimeoutMs, plainDue]);
    for (const row of [...parked.rows, ...left.rows]) {
      await tx(async (t) => {
        const u = await t.user(row.address), run = await t.run(row.id);
        if (!run) return;
        if (run.kind === 'pot') { if (run.status === 'playing' && await sweepDue(t, run)) await potFinish(t, u, run, DU.fly(potCourse(await t.pot(run.day)), [], 0), []); return; } // never came back: no rings
        if (run.kind === 'duel') { if (run.status === 'playing' && await sweepDue(t, run)) await duelFinish(t, u, run, DU.fly(duelDef(run), [], 0), []); return; } // never came back: a flight of no rings
        if (run.status === 'checkpoint' && Date.now() - run.updatedAt > CFG.checkpointTimeoutMs) await settle(t, u, run, 'cashout');
        else if (run.status === 'playing' && await sweepDue(t, run)) await settle(t, u, run, 'abandoned');
      }).catch((e) => log.error('abandoned run sweep failed', { err: e, run: row.id }));
    }
  }

  // the game itself (built with: SERVER_URL=/ node build.cjs)
  const pageFile = path.join(__dirname, '..', 'dist', 'index.server.html');
  // the page's config names this server's network and limits, whatever the build said (then the script hashes)
  const html = fs.existsSync(pageFile) ? fs.readFileSync(pageFile, 'utf8').replace(/window\.SOL_DUNK_CONFIG = (\{[^\n<]*\});/, (m, j) => {
    const c = JSON.parse(j);
    Object.assign(c, { serverUrl: '/', network: CFG.network, minBet: CFG.minBet / LAMPORTS, maxBet: CFG.maxBet / LAMPORTS });
    return 'window.SOL_DUNK_CONFIG = ' + JSON.stringify(c) + ';';
  }) : null;
  const policy = html ? pagePolicy(html) : null;
  // Brotli at its best setting packs the page about 17% smaller than Caddy's gzip (about 204 KB against 247 KB),
  // close to a second sooner on a slow phone connection. Packing takes about 1.5 s, so it runs once, off the main
  // thread, at start; until it's done, and for a browser that doesn't take br, the plain page goes out and Caddy
  // gzips it. Caddy leaves a reply that already has a content-encoding alone.
  let htmlBr = null;
  if (html) {
    const raw = Buffer.from(html);
    zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } },
      (err, buf) => { if (err) log.error('page brotli failed', { err }); else htmlBr = buf; });
  }
  app.get('/', (req, res) => {
    if (!html) return res.status(404).send('Build the game first: SERVER_URL=/ node build.cjs');
    const c = countryOf(CFG, req);
    if ((c && CFG.blockedCountries.includes(c)) || (!c && CFG.geoRequired)) return res.status(451).type('text/plain').send('SOL DUNK isn’t available where you are.');
    if (CFG.csp === 'on') res.set('content-security-policy', policy);
    else if (CFG.csp === 'report-only') res.set('content-security-policy-report-only', policy);
    res.set('cache-control', 'no-cache').vary('accept-encoding').type('html');
    if (htmlBr && req.acceptsEncodings('br') === 'br') return res.set('content-encoding', 'br').send(htmlBr);
    res.send(html);
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  // malformed JSON and other errors from the parsers
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = err.status || err.statusCode || 500;
    if (status >= 500) log.error('unhandled', { err, p: logPath(req) });
    res.status(status).json({ error: status >= 500 ? 'Server error' : 'Bad request' });
  });

  // ---------------------------------------------------------------- background work
  const timers = [];
  const every = (ms, name, fn) => {
    let busy = false;
    const h = setInterval(async () => { if (busy) return; busy = true; try { await fn(); } catch (e) { log.error(name + ' failed', { err: e }); } finally { busy = false; } }, ms);
    h.unref(); timers.push(h);
  };
  function startBackground() {
    every(15_000, 'run sweep', sweepRuns);
    every(60_000, 'duel sweep', sweepDuels);
    every(60_000, 'pot settlement', settlePots);
    payments.start();
  }
  async function close() {
    timers.splice(0).forEach(clearInterval);
    payments.stop();
    await db.close();
    if (devPg) await devPg.stop();
  }
  return { app, db, chain, payments, close, startBackground, settlePots, sweepRuns, sweepDuels };
}

// ---------------------------------------------------------------- start
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { CFG, errors, warnings } = loadConfig();
  const log = createLog(CFG);
  for (const w of warnings) log.warn('config: ' + w);
  if (errors.length) { for (const e of errors) log.error('config: ' + e); log.error('refusing to start: fix the settings above'); process.exit(1); }
  if (!CFG.mock) { // the RPC node must be on the network NETWORK names, or the real-money checks may be off for real SOL
    const n = await checkNetwork(CFG);
    if (n.warning) log.warn('network: ' + n.warning);
    if (n.error) { log.error('config: ' + n.error); log.error('refusing to start: fix the settings above'); process.exit(1); }
  }
  await log.initSentry();
  const s = await createServer(CFG, log);
  s.startBackground();
  // slow senders: headers must arrive within half the request time and the whole request within REQUEST_TIMEOUT_MS,
  // checked every few seconds (Node checks every 30 s by default, which would let a drip last 30 s past the limit)
  const tm = CFG.requestTimeoutMs;
  const srv = http.createServer({ requestTimeout: tm, headersTimeout: Math.min(60_000, Math.ceil(tm / 2)), connectionsCheckingInterval: Math.max(500, Math.min(5_000, Math.ceil(tm / 4))) }, s.app);
  srv.listen(CFG.port, () => {
    log.info(`SOL DUNK server on :${CFG.port}`, { network: CFG.mock ? 'mock' : CFG.network, rpc: CFG.mock ? null : new URL(CFG.rpc).host, house: s.chain.address, cold: CFG.coldAddress || null, access: CFG.access });
  });
  let closing = false;
  const shutdown = (sig) => {
    if (closing) return;
    closing = true;
    log.info('shutting down', { sig });
    srv.close(async () => { await s.close().catch(() => {}); process.exit(0); });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { err: e }));
}
