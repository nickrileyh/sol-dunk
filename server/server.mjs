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
import { createLog, alertParts, redactor } from './lib/log.mjs';
import { openDb, OPEN, busyError, lostError, unsureError } from './lib/db.mjs';
import { oneServer } from './lib/single.mjs';
import { streamExport } from './lib/export.mjs';
import { createMetrics } from './lib/metrics.mjs';
import { RpcChain, MockChain, loadHouseKey, validAddress, checkNetwork } from './lib/chain.mjs';
import { createPayments } from './lib/payments.mjs';
import { pinCold, pinReserves, pinHot } from './lib/cold.mjs';
import { createScreen, BLOCKED_TEXT } from './lib/screen.mjs';
import { levelSignals, addSignals, botScore, swishWhy, flightWhy } from './lib/botcheck.mjs';
import { securityHeaders, pagePolicy, createLimiter, geoGate, originGuard, clientIp, requestLog, safeEqual, countryOf, netKey, net48Key, publicIp, proxyCheck, trustProxyFn, bodyDepth, logPath } from './lib/http.mjs';
import { mountAdmin } from './lib/admin.mjs';
import { createJobs, scrub } from './lib/jobs.mjs';
import { createBackupWatch } from './lib/backups.mjs';
import { signInTx, checkSignInTx } from './lib/signin.mjs';
import { createClock, driftText } from './lib/clock.mjs';
import { packTaps, unpackTaps } from './lib/taps.mjs';
import { startWatchdog } from './lib/watchdog.mjs';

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

export class HttpError extends Error { constructor(status, msg, code) { super(msg); this.status = status; if (code) this.code = code; } }
const bad = (msg) => new HttpError(400, msg);
const hmacHex = (key, msg) => crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(msg).digest('hex');
const sha256Hex = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
// identical to the client: HMAC-SHA256(serverSeed, clientSeed:nonce:level)
const levelSeed = (run, L) => hmacHex(run.serverSeed, `${run.clientSeed}:${run.nonce}:${L}`);
export const solText = (l) => String(+(l / LAMPORTS).toFixed(6));
const OVER = ['cashout', 'maxwin', 'final'];
// The game's rules as this release has them: everything that decides how a flight is judged and what it pays (the
// physics, the paytable, the specials', duels' and pot's courses). The page carries the id of the release that served
// it and sends it with every request; a page from another release is asked to reload before it starts anything, and
// play started under other rules is never judged by these (see staleRules).
const RULES = crypto.createHash('sha256').update(['engine', 'paytable', 'special', 'duel', 'pots'].map((f) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', f + '.cjs'), 'utf8')).join('\0')).digest('hex').slice(0, 12);
const UPDATED_TEXT = 'The game was updated. Reload the page to play the new version. Nothing was changed.';
const STALE_TEXT = (what, then) => `The game was updated while this ${what} was in progress, so it wasn’t judged on rules it wasn’t played on. ${then} Reload the page to play the new version.`;

export async function createServer(CFG, log, { onLockTaken = () => {}, configWarnings = [] } = {}) {
  // ---------------------------------------------------------------- storage
  let dbUrl = CFG.databaseUrl, devPg = null;
  if (!dbUrl) {
    const { startDevPostgres } = await import('./lib/devpg.mjs');
    devPg = await startDevPostgres(path.join(CFG.dataDir, `pg-${CFG.mock ? 'mock' : CFG.network}`));
    dbUrl = await devPg.createDb('soldunk');
    log.info('using a local Postgres (set DATABASE_URL for a real one)', { port: devPg.port });
  }
  // one server per database (lib/single.mjs), taken before the migrations: a second one waits for it, then refuses
  const lock = await oneServer(dbUrl, log, { waitMs: CFG.serverLockWaitMs, staleMs: CFG.serverLockStaleMs, onTaken: onLockTaken });
  let db;
  try { db = await openDb(dbUrl, log, { statementMs: CFG.dbStatementMs, lockMs: CFG.dbLockMs, idleTxMs: CFG.dbIdleTxMs, slowMs: CFG.dbSlowMs, schemaAheadOk: CFG.schemaAheadOk, roleCheck: devPg ? 'off' : CFG.dbRoleCheck, max: CFG.dbPoolMax, waitMs: CFG.dbWaitMs }); }
  catch (e) { await lock.release(); throw e; }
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
  // when this server started keeping each player's sign-ins (below): a token given out before then isn't on any list,
  // so it is turned away quietly (the player signs in again); one from after it that isn't on the list was never given
  // out by this server, and raises an alert
  const SIDS_SINCE = await tx(async (t) => {
    let s = Number(await t.setting('sidsSince'));
    if (!s) { s = Date.now(); await t.putSetting('sidsSince', String(s)); }
    return s;
  });
  // the day clock (pots, missions, specials) is real time; in development /api/dev/pot/advance moves it on a day
  // A restart (an update, a crash) stops the server for a moment. A level that was in flight then reaches the server
  // late through no fault of the player's, so it gets the time the server was down on top of the usual allowance for a
  // late level (at most CFG.restartGraceMs). The server notes it's alive every few seconds; the gap from the last note
  // to this start is how long it was down. A player can't make the server go down, so this can't buy slow motion.
  const bootAt = Date.now(), lastAlive = Number(await tx((t) => t.setting('alive', 0))) || 0;
  const downMs = lastAlive && lastAlive < bootAt ? Math.min(bootAt - lastAlive, CFG.restartGraceMs) : 0;
  if (downMs) log.info('back after a restart', { downMs });
  // Each start is noted in the database (the last day's, at most 200), so a crash loop can be told from one restart: Docker
  // starts a server that dies at start again every few seconds, and every start looked like a planned one (launch prep
  // round 92). startBackground alerts when RESTART_LOOP_ALERT starts fall within RESTART_LOOP_MS.
  const starts = await tx(async (t) => {
    const was = await t.setting('starts', []);
    const s = (Array.isArray(was) ? was : []).filter((x) => Number.isFinite(x) && x <= bootAt && bootAt - x < 24 * 60 * 60_000).slice(-199).concat(bootAt);
    await t.putSetting('starts', s);
    return s;
  });
  const recentStarts = starts.filter((x) => bootAt - x < CFG.restartLoopMs).length;
  let potClock = CFG.devEndpoints ? Number(await tx((t) => t.setting('potClock', 0))) || 0 : 0;
  const potNow = () => Date.now() + potClock;

  // ---------------------------------------------------------------- chain
  const house = loadHouseKey(CFG, log);
  // the key is in the wallet now: a child process or anything that dumps the environment won't find it there again
  delete process.env.HOUSE_SECRET;
  const chain = CFG.mock ? new MockChain(CFG, house) : new RpcChain(CFG, house, log);
  // the bankroll both RPC providers last agreed on outlives a restart (security round 361; lib/chain.mjs readReserves)
  chain.agreedStore = { load: () => tx((t) => t.setting('rpcAgreed', {})), save: (o) => tx((t) => t.putSetting('rpcAgreed', o)) };
  // an RPC provider on the wrong cluster stops the start: free test SOL against a mainnet hot wallet, or real money on
  // a test cluster (a provider that doesn't answer yet is checked before its first use instead)
  if (!CFG.mock) {
    const wrong = await chain.rpc.checkAll();
    if (wrong.length) throw new Error(`Refusing to start: ${wrong.join('; ')}. Set ${CFG.rpcBackup && CFG.rpcBackup.length ? 'RPC_URL and RPC_URL_BACKUP to providers' : 'RPC_URL to a provider'} for ${CFG.network}.`);
  }
  // the server's clock (lib/clock.mjs): a level's time is measured on a clock that can't jump as well, and a clock
  // far from the chain's is raised (on mainnet past CLOCK_DRIFT_MAX_S the server won't start: every pot, mission
  // window and special would change over at the wrong time)
  const clock = createClock(log);
  async function checkClock() {
    const bt = await chain.blockTime();
    const d = clock.drift(bt), text = driftText(d, CFG.clockDriftAlertS);
    if (text) log.alert('clock-drift', text, { level: 'error', everyMs: 60 * 60 * 1000 });
    return d;
  }
  if (!CFG.mock) {
    const d = await checkClock().catch((e) => { log.warn('clock check: no block time from the RPC provider', { err: e }); return null; });
    if (CFG.mainnet && d != null && Math.abs(d) > CFG.clockDriftMaxS) throw new Error(`Refusing to start: the server's clock is ${Math.round(Math.abs(d))} s ${d > 0 ? 'ahead of' : 'behind'} the chain's (CLOCK_DRIFT_MAX_S is ${CFG.clockDriftMaxS}). Turn on time sync on the host (timedatectl set-ntp true, or chrony), then start again.`);
  }

  // pause switches (the operator's kill switches), cached briefly
  let pauseCache = { at: 0, v: null };
  async function pauses() {
    if (Date.now() - pauseCache.at > 2000) pauseCache = { at: Date.now(), v: Object.assign({ play: false, deposits: false, withdrawals: false }, await tx((t) => t.setting('pause', {}))) };
    return pauseCache.v;
  }
  // a hot wallet key this database hasn't run with pauses deposits and withdrawals until it is confirmed (lib/cold.mjs)
  let hot = { pending: null };
  const isPaused = async (k) => !!(await pauses())[k] || (!!hot.pending && (k === 'deposits' || k === 'withdrawals'));
  const screen = createScreen(CFG, log, { seedFollows: true });
  // every background job runs through jobs: it alerts when one keeps failing, and the heartbeat goes quiet when one stops
  const jobs = createJobs(log, { failAlertAfter: CFG.jobFailAlert, stuckMs: CFG.jobStuckMs, redact: redactor(CFG) });
  // the cold wallet sweeps and evacuations go to: the first COLD_ADDRESS this database ran with, until a new one is
  // confirmed through the operator API (lib/cold.mjs)
  let cold;
  try { cold = await pinCold({ db, CFG, log, house: chain.address }); }
  catch (e) { await db.close?.(); await lock.release(); throw e; }
  // and the hot wallet's own address: a different key pauses deposits and withdrawals until confirmed
  hot = await pinHot({ db, CFG, log, house: chain.address });
  // and the other addresses the bankroll counts: one added to RESERVE_ADDRESSES waits for the same confirmation
  const reserves = await pinReserves({ db, CFG, log, house: chain.address, cold });
  if (CFG.reservesFromCold && cold.address) chain.reserveList = [cold.address];
  else if (!CFG.reservesFromCold && CFG.reserveAddresses.length) chain.reserveList = reserves.list;
  const payments = createPayments({ db, chain, CFG, log, isPaused, screen, jobs, cold, fence: lock.fence });
  const backups = createBackupWatch(CFG, log);
  // every hot wallet address this database has run with: after a key change, the old one belongs in
  // RETIRED_HOUSE_ADDRESSES, so SOL players still send there is found (lib/payments.mjs, watchRetired)
  if (!CFG.mock) {
    const seen = await tx((t) => t.setting('houseAddresses', []));
    const known = Array.isArray(seen) ? seen : [];
    if (!known.includes(chain.address)) await tx((t) => t.putSetting('houseAddresses', [...known, chain.address]));
    const missing = known.filter((a) => a !== chain.address && !CFG.retiredHouse.includes(a));
    if (missing.length) log.alert('house-changed', `The hot wallet is now ${chain.address}, but this database also ran with ${missing.join(', ')}. Add ${missing.length > 1 ? 'them' : 'it'} to RETIRED_HOUSE_ADDRESSES and restart, so SOL players still send there is found and set aside for you, and move what's left in ${missing.length > 1 ? 'those wallets' : 'that wallet'} to the cold wallet.`, { level: 'warn', everyMs: 24 * 60 * 60 * 1000 });
  }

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
      const res = await chain.reserves({ fresh }), owed = await tx((t) => t.owed(res.slot));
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
  // a database that is down or busy answers here as it would in the request's own transaction, at once: reading on
  // without the shared figure only made the request wait out the same lost database twice (dblost)
  const freeNow = async () => { try { return (await bankroll()).free; } catch (e) { if (busyError(e) || lostError(e) || unsureError(e)) throw e; return null; } };
  function maxBetFor(u, di, free) {
    const payoutCap = Math.min(CFG.maxPayout, Math.floor(CFG.riskFraction * Math.max(0, free)));
    let m = Math.min(CFG.maxBet, Math.floor(payoutCap / E.DIFFS[di].maxWin));
  if (E.DIFFS[di].id === 'easy') m = Math.min(m, CFG.easyMaxBet);
    if (u && u.flagged) m = Math.min(m, CFG.minBet * 10);
    return Math.max(0, m);
  }

  // ---------------------------------------------------------------- tokens
  // address.expiry.version.id: the id lets one sign-in be ended (Sign out) without ending the player's others; the
  // version ends them all (Sign out on every device, or an operator's revoke)
  // Every sign-in the server gives out is also kept on the player's record (a hash of its id, and when it expires), and
  // a token is taken only if its sign-in is there. A token is signed with TOKEN_SECRET, so without this anyone who got
  // hold of that one value (a leaked .env, a log, a backup of the deploy folder) could make a sign-in for any wallet,
  // dormant ones included, and lose its balance to themselves in duels or the pot. Now they would also need an id the
  // server gave out, which never leaves the player's browser: the record holds only its hash.
  const SIDS_MAX = 50; // sign-ins kept per player; past it the oldest one ends (that device signs in again)
  // ended sign-ins are kept as a list of SIDS_MAX too. One that falls off it was still ours, so the latest expiry that
  // fell off is kept: a refused token expiring by then could be one of those, not a forged one. Without it a player who
  // signed in 101 times and used their first token raised the "TOKEN_SECRET is known to someone else" alert, at will
  // (security round 277); the alert says to change the secret, which signs every player out
  function keepEnded(u, more, now) {
    const all = [...(Array.isArray(u.ended) ? u.ended : []).filter((x) => x && x.e > now), ...more];
    for (const x of all.slice(0, Math.max(0, all.length - SIDS_MAX))) if (x && x.e > (u.dropped || 0)) u.dropped = x.e;
    u.ended = all.slice(-SIDS_MAX);
  }
  const sidOf = (id) => crypto.createHash('sha256').update('sid:' + id).digest('base64url').slice(0, 22);
  function makeToken(u) {
    const id = crypto.randomBytes(12).toString('base64url'), exp = Date.now() + CFG.tokenDays * 86400_000, now = Date.now();
    const all = [...(Array.isArray(u.sids) ? u.sids : []).filter((x) => x && x.e > now), { h: sidOf(id), e: exp }];
    if (all.length > SIDS_MAX) keepEnded(u, all.slice(0, all.length - SIDS_MAX), now);
    u.sids = all.slice(-SIDS_MAX);
    const body = `${u.address}.${exp}.${u.tv || 0}.${id}`;
    return Buffer.from(`${body}.${hmacHex(TOKEN_SECRET, body)}`).toString('base64url');
  }
  // a token whose signature is good but whose sign-in the server never gave out: TOKEN_SECRET is known to someone else,
  // or the database was restored from a backup older than the sign-in (then expected: the player signs in again)
  let forgedSeen = 0;
  function forgedToken(tk) {
    forgedSeen++;
    log.alert('token-forged', `A sign-in token with a good signature that this server never gave out was used for ${tk.address} (${forgedSeen} since this server started). Unless you have just restored the database from a backup, TOKEN_SECRET is known to someone else: it was refused, but change TOKEN_SECRET and restart now (docs/LAUNCH.md, "The sign-in key leaked").`, { level: 'error', everyMs: 30 * 60_000 });
  }
  function readToken(tok) {
    try {
      const parts = Buffer.from(tok, 'base64url').toString().split('.');
      if (parts.length !== 5) return null; // address.expiry.version.id.signature (tokens from before ids are no longer taken)
      const sig = parts.pop(), [address, exp, ver, id] = parts;
      if (!address || !id || !(+exp > Date.now())) return null;
      if (!safeEqual(sig, hmacHex(TOKEN_SECRET, parts.join('.')))) return null;
      return { address, exp: +exp, ver: +ver, id };
    } catch { return null; }
  }
  // the signed-in player, inside a transaction (locked unless lock: false)
  async function auth(t, req, { lock = true } = {}) {
    const h = req.get('authorization') || '';
    const tk = h.startsWith('Bearer ') ? readToken(h.slice(7)) : null;
    if (!tk) throw new HttpError(401, 'Sign in with your wallet first');
    const u = await t.user(tk.address, { lock, create: false });
    if (!u || (u.tv || 0) !== tk.ver) throw new HttpError(401, 'Sign in with your wallet again');
    if (!Array.isArray(u.sids) || !u.sids.some((x) => x && x.h === sidOf(tk.id))) {
      // given out (by its expiry) after sign-ins started being kept, and not one the player signed out (then it was ours)
      const h = sidOf(tk.id);
      if (tk.exp - CFG.tokenDays * 86400_000 >= SIDS_SINCE - 60_000 && !(Array.isArray(u.ended) && u.ended.some((x) => x && x.h === h)) && !(Array.isArray(u.out) && u.out.some((o) => o.j === tk.id))) {
        if (tk.exp <= (u.dropped || 0)) log.warn('sign-in: an old sign-in past the kept list was refused (this player has signed in many times)', { address: tk.address });
        else forgedToken(tk);
      }
      throw new HttpError(401, 'Sign in with your wallet again');
    }
    if (screen.has(u.address)) throw new HttpError(403, BLOCKED_TEXT);
    // No closed-beta check here (launch prep round 100): an account taken off the list kept its SOL on the books but
    // couldn't reach /api/withdraw. It is treated like a closed account instead: needTerms stops new play and deposits.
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
  // terms and age (TERMS_VERSION): what the player has to accept, or null when nothing is asked
  const termsView = (u) => CFG.termsVersion ? { version: CFG.termsVersion, url: CFG.termsUrl, minAge: CFG.minAge, accepted: !!(u.terms && u.terms.v === CFG.termsVersion) } : null;
  // before a deposit or paid play: never before a withdrawal, so nobody's money waits on it
  // an account closed to play (self-exclusion, set by an operator on the player's request): until a date, or for good.
  // Deposits and paid play stop; withdrawals, claims and finishing a run already open never do
  const closedView = (u) => u.closed && (u.closed.until == null || u.closed.until > Date.now()) ? { until: u.closed.until == null ? null : u.closed.until } : null;
  // the same in SQL, for a runs row's player (launch prep round 72): a duel mark from an account closed to play is never
  // taken on and goes back to it. Racing it would stake the player's SOL on a result decided after they asked to stop,
  // the way a betting exchange cancels an unmatched bet when its owner self-excludes. Nor one from an account held for
  // review (round 73): the account can't start a duel itself, and a rival racing its mark (a bot under review, or the
  // other side of a pair held for feeding it) would pay a stake into an account nobody has cleared. $N is now in ms.
  const closedSql = (n) => `exists (select 1 from users x where x.address = runs.address and (jsonb_typeof(x.hold) = 'object' or jsonb_typeof(x.flagged) = 'object' or (jsonb_typeof(x.doc->'closed') = 'object' and (x.doc->'closed'->>'until' is null or (x.doc->'closed'->>'until')::bigint > $${n}))))`;
  // after a hold, a limit (security round 341: a limited account's marks could still be beaten by a partner, who sees
  // the mark's flight) or a closure commits: the account's waiting marks go back to it now, not at the next sweep
  const marksBack = async (t, u) => {
    const r = await t.q(`select count(*)::int as n from runs where address = $1 and kind = 'duel' and status = 'waiting'`, [u.address]);
    if (r.rows[0].n) t.afterCommit(() => sweepDuels().catch((e) => log.error('duel refund after a hold failed', { err: e, address: u.address })));
  };
  const BETA_OFF_TEXT = 'SOL DUNK is in a closed beta and this wallet isn’t on the list any more. You can still withdraw your balance.';
  const needTerms = async (u, t) => {
    if (CFG.access === 'allowlist' && !(await t.allowed(u.address))) throw Object.assign(new HttpError(403, BETA_OFF_TEXT), { code: 'beta' });
    const c = closedView(u);
    if (c) throw Object.assign(new HttpError(403, c.until == null ? 'Your account is closed to play. You can still withdraw your balance.' : `Your account is closed to play until ${new Date(c.until).toISOString().slice(0, 10)}. You can still withdraw your balance.`), { code: 'closed' });
    const v = termsView(u);
    if (v && !v.accepted) throw Object.assign(new HttpError(403, `Confirm you're ${v.minAge} or older and accept the terms first.`), { code: 'terms' });
  };
  const OPEN_TEXT = 'Your last run is still open. Cash it out or see when it ends on the Wallet page.';
  const ME_KEYS = ['address', 'balance', 'flagged', 'hold', 'kyc', 'rakeback', 'terms', 'closed']; // what publicMe sends
  // The server seed for the player's next run, special or duel mark is made ahead and only its hash is shown (security
  // round 675): made in the same request as the client seed, a dishonest or hacked server could try many seeds and keep
  // the hardest course for that client seed (30 tries took the average bot's Hard level 1 from 77% to 56% cleared) and
  // Verify would still pass. The page checks that the seed a start used is the one whose hash it was shown before.
  const newSeed = () => crypto.randomBytes(32).toString('hex');
  // The page sends the hash it was shown (seedHash). Another window or device may have used that seed since, and
  // the page would then warn that the server changed its seed: the start is refused instead (nothing is charged, the
  // whole request rolls back) and the page asks for the current hash and starts again with a new client seed (round 679).
  const takeSeed = (u, req) => {
    const seen = (req && req.body || {}).seedHash;
    // no seed held (a restored backup drops them, round 682) is refused too: the page then reads no hash and starts
    // without one, rather than comparing a fresh seed with the old hash and warning
    if (typeof seen === 'string' && (!u.seedNext || seen !== sha256Hex(u.seedNext))) throw new HttpError(409, 'You played in another window or on another device. Try again.', 'seed');
    const s = u.seedNext || newSeed(); u.seedNext = newSeed(); return s;
  };
  const publicMe = (u) => ({ address: u.address, balance: u.balance, nextSeedHash: u.seedNext ? sha256Hex(u.seedNext) : null, flagged: !!u.flagged, hold: !!u.hold, kyc: u.kyc || 'none', rakeback: rakeView(u), terms: termsView(u), closed: closedView(u) });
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

  // the engine and paytable a run was played on, so a replay later (admin /runs/:id) knows whether this code can redo it
  const PT_SIG = crypto.createHash('sha256').update(JSON.stringify(PAY.PAYTABLE)).digest('hex').slice(0, 12);
  const stamp = (run) => { run.ev = E.VERSION; run.pt = PT_SIG; run.rules = RULES; return run; };
  // a page from another release (its x-rules isn't these rules) starts nothing: what it would show the player isn't
  // what this server judges. A page with no x-rules (from before it was sent, or a script) can't be told apart.
  const fresh = (req) => { const r = req.get('x-rules'); if (r && r !== RULES) throw new HttpError(409, UPDATED_TEXT, 'updated'); };
  // play started under other rules (a release with other physics, paytable or courses was running when it began)
  const staleRules = (run) => !!run.rules && run.rules !== RULES;

  // ---------------------------------------------------------------- app
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', trustProxyFn(CFG));
  // A restart (a deploy, docker stop) drains first: requests already being worked on finish and get their answers, each
  // on a connection that then closes; a request that comes in on a proxy's kept-open connection after that is turned
  // away before anything is touched ("nothing was changed", which the page asks again); and background jobs finish the
  // round they're on. Without it the server sat out its whole 10 s grace on the proxy's idle connections and was then
  // killed with whatever it was doing (a withdrawal being sent, a pot being settled) cut off mid-way.
  const live = new Set(), dr = { on: false, done: null };
  const BODY_GRACE_MS = 1000;
  const RESTART_TEXT = 'The server is restarting. Nothing was changed; try again in a moment.';
  app.use((req, res, next) => {
    if (dr.on) {
      res.set('connection', 'close');
      if (req.path === '/healthz') return next();
      return res.status(503).set('retry-after', '2').json({ error: RESTART_TEXT, code: 'busy' });
    }
    live.add(res);
    res.on('close', () => { live.delete(res); if (dr.on && !live.size && dr.done) dr.done(); });
    next();
  });
  // start draining; answers once every request in flight has its answer, or after ms with how many are still running
  async function drain(ms) {
    dr.on = true;
    jobs.stop(); clock.stop(); payments.stop();
    for (const res of live) if (!res.headersSent) res.set('connection', 'close');
    // a data export stuck on a reader that isn't taking it can't finish before the restart: cut it off now (or as soon as
    // it has to wait on its reader), so the restart isn't cut short by it (security round 176; that file has no "complete")
    for (const res of live) if (res.locals && res.locals.export) { res.locals.restarting = true; if (res.writableNeedDrain) res.destroy(); }
    // a request still waiting for its body after a short grace never reached its handler, so nothing was changed: close
    // it, or anyone could send headers and half a body and make every restart wait it out and end "cut short" (launch
    // prep round 94; a body that does arrive within the grace is answered as usual)
    const bodyless = setTimeout(() => {
      for (const res of live) if (res.req && !res.req.complete && !res.headersSent) {
        log.warn('restart: request still waiting for its body closed', { path: logPath(res.req), ms: BODY_GRACE_MS });
        res.req.socket.destroy();
      }
    }, Math.min(BODY_GRACE_MS, Math.max(0, ms - 500))).unref();
    if (live.size) await new Promise((r) => { dr.done = r; setTimeout(r, ms).unref(); });
    clearTimeout(bodyless);
    return live.size;
  }
  app.use(originGuard(CFG));
  app.use(proxyCheck(CFG, log)); // before clientIp: it looks at what reached the server (launch prep round 103)
  app.use(clientIp(CFG));
  app.use(securityHeaders(CFG));
  app.use(requestLog(log));
  // the operator's graphs (GET /metrics with METRICS_TOKEN): every answer counted by route pattern, the totals read
  // at most every 15 s. No player or address is named.
  const metrics = createMetrics({ CFG, log, info: { engine: E.VERSION, rules: RULES } });
  { const raise = log.alert; log.alert = (...a) => { metrics.count('alert'); return raise(...a); }; log.onAlertFail = () => metrics.count('alert_failed'); }
  app.use(metrics.middleware());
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
  const perPlayer = limit('ip', 600, 60_000, who), ANON48 = 3000;
  // A request with no sign-in from a /48 already at its cap (below) is refused here, before it gets a count of its own
  // by /64: 100,000 such requests from different /64s kept about 200 MB of counts until the minute's sweep (security
  // round 693). Only a /48 already full is refused early; the counts are otherwise as before.
  app.use('/api', (req, res, next) => {
    const k = net48Key(req.ip), left = k ? limit.full('ip48', k, ANON48) : 0;
    if (left && who(req).startsWith('ip:')) { res.set('retry-after', String(Math.ceil(left / 1000))); return res.status(429).json({ error: 'Too many requests. Wait a moment and try again.' }); }
    next();
  });
  app.use('/api', (req, res, next) => (req.method === 'POST' && req.path === '/auth/signout' ? next() : perPlayer(req, res, next)));
  // Requests with no sign-in from a whole IPv6 /48: at most 3,000 a minute (security round 244). Counted by /64 alone,
  // one free tunnel /48 is 65,536 /64s at 600 each: asking for the duel page over and over from them, with no account,
  // slowed every player's bets from 9 ms to a third of a second. Signed-in requests still count by wallet only.
  const anon48 = limit('ip48', ANON48, 60_000, (req) => net48Key(req.ip));
  app.use('/api', (req, res, next) => (net48Key(req.ip) && who(req).startsWith('ip:') ? anon48(req, res, next) : next()));
  const geo = geoGate(CFG);
  // the database too busy to take a request now (a lock held past DB_LOCK_MS, a query past DB_STATEMENT_MS, every
  // connection taken): nothing was changed, so the answer is 503 and the page asks again on the requests it may repeat.
  // Many in a few minutes is something for the operator to look at.
  const busy = { at: [] }, lost = { at: [] };
  const busyHit = (p, e) => {
    const now = Date.now();
    // a lost connection is its own trouble (a failover, a restart, the network), not a slow query
    const k = e && lostError(e) ? lost : busy;
    k.at = k.at.filter((t) => now - t < 5 * 60_000); k.at.push(now);
    metrics.count(k === lost ? 'db_lost' : 'db_busy');
    if (k === lost) {
      log.warn('database connection lost', { p, unsure: unsureError(e) });
      if (k.at.length >= CFG.dbLostAlert) log.alert('db-lost', `The server lost its connection to the database on ${k.at.length} requests in the last 5 minutes (the database restarting or failing over, or the network between them). Players see "busy, try again". If it doesn't stop, look at your database provider's status page and the server's logs.`, { level: 'error', everyMs: 15 * 60_000 });
      return;
    }
    log.warn('database busy', { p });
    if (busy.at.length >= CFG.dbBusyAlert) log.alert('db-busy', `The database turned away ${busy.at.length} requests as busy in the last 5 minutes (a slow query, or one holding locks). Players see "busy, try again". Look at the server's logs and the database's running queries.`, { level: 'error', everyMs: 15 * 60_000 });
  };
  const BUSY_TEXT = 'The server is busy. Nothing was changed; try again in a moment.';
  // the connection was lost while saving: what the page repeats gets its recorded answer when asked again
  const UNSURE_TEXT = 'The server lost its connection while saving this, so it can’t tell yet whether it went through. Check your balance and history before trying again.';
  const CHAIN_DOWN_TEXT = 'The Solana network isn\'t answering right now. Try again in a minute; your balance is safe.';
  const dbAnswer = (req, res, e) => {
    if (unsureError(e)) { busyHit(req.path, e); if (!res.headersSent) res.status(503).set('retry-after', '2').json({ error: UNSURE_TEXT, code: 'unsure' }); return true; }
    if (busyError(e)) { busyHit(req.path, e); if (!res.headersSent) res.status(503).set('retry-after', '2').json({ error: BUSY_TEXT, code: 'busy' }); return true; }
    return false;
  };
  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).then((out) => { if (!res.headersSent) res.json(out); }).catch((e) => {
    if (dbAnswer(req, res, e)) return;
    // no RPC provider answered (lib/chain.mjs marks it): the player is told the network isn't answering and to try again,
    // not "Server error"; the operator already has the rpc-down alert, so it isn't logged as the server's own fault
    if (e && e.rpcDown) {
      metrics.count('rpc_down');
      log.warn('request waited on the Solana network, which is not answering', { p: logPath(req) });
      if (!res.headersSent) res.status(503).set('retry-after', '10').json({ error: CHAIN_DOWN_TEXT, code: 'chain-down' });
      return;
    }
    const status = e.status || 500;
    // a 503 the server meant (play or deposits paused) says so: the player is told why, and it isn't logged as a fault
    const meant = status === 503 && e instanceof HttpError;
    if (status >= 500 && !meant) log.error('request failed', { err: e, p: logPath(req) });
    if (!res.headersSent) res.status(status).json({ error: status >= 500 && !meant ? 'Server error' : e.message, ...(e.code && (status < 500 || meant) ? { code: e.code } : {}) });
  });
  const pausedPlay = async () => { if (await isPaused('play')) throw new HttpError(503, 'Play is paused for maintenance. Your balance is safe; try again soon.', 'paused'); };

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  metrics.mount(app, limit);
  metrics.setSource(async () => {
    const b = await bankroll();
    const [c] = (await db.pool.query({ text: `select
      (select count(*) from users)::int as users,
      (select count(*) from users where hold is not null and hold <> 'null'::jsonb)::int as held,
      (select count(*) from users where flagged is not null and flagged <> 'null'::jsonb)::int as limited,
      (select count(*) from runs where status in ('playing', 'checkpoint'))::int as open_runs,
      (select count(*) from runs where kind = 'duel' and status in ('waiting', 'matched'))::int as duel_marks,
      (select count(*) from reviews where status = 'open')::int as reviews,
      (select count(*) from unmatched_deposits where status = 'open')::int as unmatched,
      (select count(*) from unmatched_deposits where status = 'frozen')::int as frozen,
      (select count(*) from approvals where status = 'pending' and created_at > now() - interval '1 day')::int as approvals,
      (select coalesce(extract(epoch from now() - min(created_at)), 0)::float from withdrawals where status in ('queued', 'sending')) as oldest`, query_timeout: 5000 })).rows;
    const w = (await db.pool.query({ text: `select status, count(*)::int as n, coalesce(sum(lamports), 0)::bigint as l from withdrawals where status in ('review', 'queued', 'sending') group by status`, query_timeout: 5000 })).rows;
    const ws = Object.fromEntries(['review', 'queued', 'sending'].map((k) => [k, w.find((x) => x.status === k) || { n: 0, l: 0 }]));
    const pause = Object.assign({ play: false, deposits: false, withdrawals: false }, await tx((t) => t.setting('pause', {})));
    const o = b.owed, cold = (b.reserves.cold || []).reduce((a, x) => a + x.lamports, 0);
    return [
      ['soldunk_reserves_lamports', 'SOL the house holds, in lamports: the hot wallet, the cold wallets it watches, and both.', [[{ wallet: 'hot' }, b.reserves.hot], [{ wallet: 'cold' }, cold], [{ wallet: 'total' }, b.reserves.total]]],
      ['soldunk_owed_lamports', 'What the house owes players, in lamports, by part (balances, open play, pots, withdrawals not yet landed, unclaimed rewards, SOL set aside for support) and in all.',
        [...['balances', 'runs', 'pots', 'withdrawals', 'rakeback', 'missions', 'trophies', 'sentLately', 'setAside'].map((k) => [{ part: k }, Number(o[k])]), [{ part: 'total' }, Number(o.total)]]],
      ['soldunk_free_lamports', 'Reserves less what is owed: what bets are sized from. Below 0, the house can\'t cover its players.', [[{}, b.free]]],
      ['soldunk_cover_ratio', 'Reserves over what is owed (1.0 is exactly covered).', [[{}, Number(o.total) > 0 ? b.reserves.total / Number(o.total) : 0]]],
      ['soldunk_withdrawals', 'Withdrawals waiting, by status (review: for a person; queued and sending: on their way).', ['review', 'queued', 'sending'].map((k) => [{ status: k }, ws[k].n])],
      ['soldunk_withdrawals_lamports', 'SOL in withdrawals waiting, by status.', ['review', 'queued', 'sending'].map((k) => [{ status: k }, Number(ws[k].l)])],
      ['soldunk_withdrawal_oldest_waiting_seconds', 'How long the oldest queued or sending withdrawal has waited (0 with none).', [[{}, c.oldest]]],
      ['soldunk_accounts', 'Accounts, and those held or limited.', [[{ state: 'all' }, c.users], [{ state: 'held' }, c.held], [{ state: 'limited' }, c.limited]]],
      ['soldunk_open_play', 'Play under way: runs open, and duel marks waiting or being raced.', [[{ kind: 'runs' }, c.open_runs], [{ kind: 'duel_marks' }, c.duel_marks]]],
      ['soldunk_waiting_on_operator', 'Things waiting for a person: open reviews, deposits that matched no one, frozen deposits, two-person approvals.',
        [[{ what: 'reviews' }, c.reviews], [{ what: 'unmatched_deposits' }, c.unmatched], [{ what: 'frozen_deposits' }, c.frozen], [{ what: 'approvals' }, c.approvals]]],
      ['soldunk_paused', 'Pause switches (1 is paused).', ['play', 'deposits', 'withdrawals'].map((k) => [{ what: k }, pause[k] ? 1 : 0])],
      ['soldunk_jobs_unwell', 'Background jobs failing or stuck (the heartbeat stops while any are).', [[{}, jobs.health().bad.length]]],
      ['soldunk_db_connections', 'The database pool: connections open, idle, and requests waiting for one.', [[{ state: 'open' }, db.pool.totalCount], [{ state: 'idle' }, db.pool.idleCount], [{ state: 'waiting' }, db.pool.waitingCount]]]
    ];
  });
  // readiness for a load balancer. It asks the database and the RPC node, and it's open to anyone, so one answer serves
  // every request for 2 s (a flood of probes would otherwise spend the house's RPC quota), and the reason a check
  // failed goes to the log, not to whoever asked (a database error can name internal hosts)
  const ready = { at: 0, p: null };
  app.get('/readyz', wrap(async (req, res) => {
    if (!ready.p || Date.now() - ready.at > 2000) {
      ready.at = Date.now();
      ready.p = (async () => { await db.pool.query({ text: 'select 1', query_timeout: 3000 }); await chain.health(); })().then(() => null, (e) => { log.warn('readyz: not ready', { err: e }); return 'not ready'; });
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
      engine: E.VERSION, paytable: PAY.META, rules: RULES
    };
  }));

  // ---------------------------------------------------------------- sign-in: sign a one-time message with the wallet
  // Sign In With Solana (launch prep round 74). A wallet with the Wallet Standard's solana:signIn builds the message
  // itself from these fields and checks the domain against the page that asked, so a look-alike site asking for a
  // SOL DUNK sign-in gets a loud warning in the wallet (or, naming its own domain, a signature this server refuses).
  // The fields come from the stored message, so both ways of signing in carry the same nonce and either uses it up.
  const siwsHead = () => `${CFG.domain} wants you to sign in with your Solana account:`;
  const siwsFields = (message) => {
    const lines = String(message).split('\n'), out = { head: lines[0], address: lines[1] || '' };
    for (const l of lines.slice(2)) { const m = /^(URI|Version|Chain ID|Nonce|Issued At|Expiration Time|Not Before|Request ID|Resources): (.*)$/.exec(l); if (m) out[m[1]] = m[2]; }
    const st = lines[2] === '' && lines[3] && !/^[A-Z][A-Za-z ]+: /.test(lines[3]) ? lines[3] : null;
    if (st) out.statement = st;
    return out;
  };
  const signInInput = (message) => {
    const f = siwsFields(message);
    return { domain: CFG.domain, address: f.address, statement: f.statement, uri: f.URI, version: f.Version, chainId: f['Chain ID'], nonce: f.Nonce, issuedAt: f['Issued At'], expirationTime: f['Expiration Time'] };
  };
  // the text a wallet signed for solana:signIn: our domain on the first line, the address, and our nonce (the rest of
  // its fields must match ours where present). Returns a reason it doesn't, or null.
  const siwsMismatch = (text, address, stored) => {
    const f = siwsFields(text), want = siwsFields(stored);
    if (f.head !== siwsHead()) return 'it names another site: ' + (String(f.head).replace(/ wants you to sign in.*$/, '').replace(/[^A-Za-z0-9.:-]/g, '').slice(0, 64) || 'unnamed'); // only host characters reach the operator's alert
    if (f.address !== address) return 'it is for another wallet';
    if (!f.Nonce || f.Nonce !== want.Nonce) return 'its one-time code isn’t this sign-in’s';
    for (const k of ['URI', 'Chain ID', 'Version']) if (f[k] != null && f[k] !== want[k]) return 'its ' + k + ' isn’t this site’s';
    if (f['Expiration Time'] && !(Date.parse(f['Expiration Time']) > Date.now())) return 'it has expired';
    if (f['Not Before'] && !(Date.parse(f['Not Before']) <= Date.now() + 60_000)) return 'it isn’t valid yet';
    return null;
  };
  const SWEEP_MS = 15_000; // how often abandoned runs are swept
  // sign-ins refused as signed for another site, in the last 10 minutes (counted for the operator alert)
  const siwsSeen = [];
  const siwsRefused = () => { const now = Date.now(); siwsSeen.push(now); while (siwsSeen.length && siwsSeen[0] < now - 600_000) siwsSeen.shift(); if (siwsSeen.length > 10_000) siwsSeen.splice(0, siwsSeen.length - 10_000); return siwsSeen.length; };
  const NONCE_REUSE_MS = 90_000; // a sign-in message with more than this left is handed out again
  // A /48 as a whole asks at most 240 a minute (security round 243): counted by /64 alone, one free tunnel /48 is 65,536
  // /64s, and asks for made-up addresses from all of them filled the table every sign-in reads. IPv4 counts as before.
  const auth48 = limit('auth48', 240, 60_000, (req) => net48Key(req.ip) || netKey(req.ip));
  app.post('/api/auth/nonce', limit('auth', 30, 60_000), auth48, wrap(async (req) => {
    const { address } = req.body || {};
    if (!validAddress(address)) throw bad('Invalid wallet address');
    if (screen.has(address)) throw new HttpError(403, BLOCKED_TEXT);
    return tx(async (t) => {
      // No closed-beta check here: answered before the wallet signs, it told anyone which wallets are on the list
      // (security round 216). The list is checked once the signature proves the wallet is theirs (/api/auth/verify).
      const now = Date.now(), exp = now + 5 * 60_000;
      // A message still good for a while is handed out again instead of replaced: anyone can ask for any address's
      // message, and replacing it would break that wallet's sign-in while its owner is signing.
      const live = await t.peekNonce(address, { lock: true });
      // txMessage: the same sign-in as a transaction that's never sent, for wallets that can't sign a message (a Ledger)
      if (live && live.exp - now > NONCE_REUSE_MS) return { message: live.message, txMessage: signInTx(address, live.message), signIn: signInInput(live.message) };
      // Sign-In With Solana style, so wallets show which site is asking
      const message = `${CFG.domain} wants you to sign in with your Solana account:\n${address}\n\nSign in to SOL DUNK. This doesn't send a transaction or cost anything.\n\nURI: ${CFG.publicUrl || 'http://' + CFG.domain}\nVersion: 1\nChain ID: ${CFG.signinChain}\nNonce: ${crypto.randomBytes(12).toString('hex')}\nIssued At: ${new Date(now).toISOString()}\nExpiration Time: ${new Date(exp).toISOString()}`;
      await t.putNonce(address, message, exp);
      return { message, txMessage: signInTx(address, message), signIn: signInInput(message) };
    });
  }));
  // First sign-ins: a wallet costs nothing to make, so a flood of new accounts (a farm working through the new-account
  // rules, or a stranger filling the database one row a sign-in) can start without anything else looking odd. Kept in
  // memory for the last hour; past NEW_ACCOUNTS_HOUR_ALERT the operator hears it once an hour, with the busiest network.
  // It speaks again inside the hour when the count has doubled since it last spoke (security round 169): otherwise a
  // stranger could spend the one alert an hour on a small decoy from a throwaway network, and the real farm that follows
  // went unmentioned for the rest of the hour while the only alert named the decoy. The window holds at most four times
  // the setting plus 100, so with the default of 300 that is two more alerts an hour at most.
  const firsts = { at: [], net: new Map(), told: 0, toldN: 0 };
  // A farm kept just under the hour's line (say 250 an hour against 300) never raised it, and a restart emptied the hour's
  // count (launch prep round 90). So the database's own count of accounts made in the last 24 hours is read too, at most
  // once a minute or every twentieth of NEW_ACCOUNTS_DAY_ALERT new ones, and past that line the operator hears it once
  // a day, again if it doubles. It survives a restart, since the database keeps when each account was made.
  const daily = { check: 0, since: 0, told: 0, toldN: 0, busy: false };
  // A sign-up inside the minute after a read waits for a later one to be counted, so a farm that stopped just past the
  // line went untold until the next stranger signed up (security round 175): the background job below reads the count a
  // minute on whenever new accounts came in since the last read.
  const noteNewDay = async ({ late = false } = {}) => {
    const max = CFG.newAccountsDayAlert;
    if (!max) return;
    if (!late) daily.since++;
    if (daily.busy) return;
    const now = Date.now(), day = 24 * 60 * 60_000;
    if (late ? !daily.since : now - daily.check < 60_000 && daily.since < Math.ceil(max / 20)) return;
    daily.busy = true; daily.check = now; daily.since = 0;
    try {
      const n = Number((await db.pool.query(`select count(*)::int as n from users where created_at > now() - interval '24 hours'`)).rows[0].n);
      if (n < max || (now - daily.told < day && n < daily.toldN * 2)) return;
      const again = now - daily.told < day;
      daily.told = now; daily.toldN = n;
      log.alert('new-accounts-day', `${again ? 'Still rising: ' : ''}${n} wallets signed up in the last 24 hours (the daily alert is set at ${max}${again ? ', and this is twice the count of the last alert' : ''}). A steady farm can stay under the hourly alert; look at where the new accounts come from and what they play, limit sign-ins at the proxy or CDN if it isn't real players, or close sign-ups for a while (ACCESS=allowlist).`, { level: 'warn', everyMs: 0 });
    } catch (e) { log.warn('the daily new-account count failed', { err: e }); }
    finally { daily.busy = false; }
  };
  // New wallets per address, about 15 a minute as before (launch prep round 102): hand-ins now count by address and
  // wallet, so this keeps one address from making accounts twice as fast. Counted only after a good signature, so a
  // stranger's junk hand-ins can't use it up.
  const newWallets = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, b] of newWallets) if (b.reset < now) newWallets.delete(k); }, 60_000).unref();
  // An IPv6 /48 as a whole may make NEW_WALLETS_48 a minute (security round 242): a free tunnel /48 is 65,536 /64s, so
  // at 15 each one person made 885 accounts in 23 s from 60 of them. 60 is still four /64s' worth, and more than one
  // IPv4 address behind a carrier's shared NAT gets (15)
  const NEW_WALLETS_48 = 60;
  const newWalletOk = (ip) => {
    if (!CFG.rateLimit) return true;
    const now = Date.now(), take = (k, max) => {
      let b = newWallets.get(k);
      if (!b || b.reset < now) { b = { n: 0, reset: now + 60_000 }; newWallets.set(k, b); }
      return b.n < max ? (b.n++, true) : false;
    };
    // the /64's own count first, so a /64 already over its 15 doesn't use up its /48 neighbours' share
    const k = netKey(ip), k48 = net48Key(ip);
    if (!take(k, 15)) return false;
    if (k48 && !take('48:' + k48, NEW_WALLETS_48)) { newWallets.get(k).n--; return false; }
    return true;
  };
  const noteNewAccount = (ip) => {
    noteNewDay();
    const max = CFG.newAccountsHourAlert;
    if (!max) return;
    const now = Date.now(), hour = 60 * 60_000, k = netKey(ip || '');
    firsts.at.push({ t: now, k }); firsts.net.set(k, (firsts.net.get(k) || 0) + 1);
    while (firsts.at.length && (now - firsts.at[0].t > hour || firsts.at.length > max * 4 + 100)) {
      const o = firsts.at.shift(), n = (firsts.net.get(o.k) || 1) - 1;
      if (n > 0) firsts.net.set(o.k, n); else firsts.net.delete(o.k);
    }
    if (firsts.at.length < max || (now - firsts.told < hour && firsts.at.length < firsts.toldN * 2)) return;
    const again = now - firsts.told < hour;
    firsts.told = now; firsts.toldN = firsts.at.length;
    let top = '', most = 0;
    for (const [n, c] of firsts.net) if (c > most) { most = c; top = n; }
    log.alert('new-accounts', `${again ? 'Still rising: ' : ''}${firsts.at.length} wallets signed in for the first time in the last hour (the alert is set at ${max}${again ? ', and this is twice the count of the last alert' : ''}). ${most} of them came from one network (${top}). A farm of accounts may be starting, or someone is filling the database; if it keeps up, limit sign-ins from that network at the proxy or CDN, or close sign-ups for a while (ACCESS=allowlist).`, { level: 'warn', everyMs: 0 });
  };
  // Counted by address and the wallet it's for, apart from asking for messages (launch prep round 102): in one count, a
  // stranger on a carrier's or café's address handing in junk signatures left nobody there able to sign in. Each hand-in
  // needs a message, and asking for those stays counted by address; new wallets stay at 15 a minute (newWalletOk).
  app.post('/api/auth/verify', limit('signin', 30, 60_000, (req) => netKey(req.ip) + '|' + String((req.body || {}).address || '').slice(0, 64)), wrap(async (req) => {
    const { address, signature, signedTx, signedMessage } = req.body || {};
    // a signature is 64 bytes, at most 88 characters of base58; base58 decoding takes time growing with the square of the
    // length, so a long one could hold the whole server for seconds (security round 264)
    if (!validAddress(address) || (typeof signature !== 'string' && typeof signedTx !== 'string') || (signedTx && signedTx.length > 2000) ||
      (typeof signature === 'string' && signature.length > 100) ||
      (signedMessage != null && (typeof signedMessage !== 'string' || signedMessage.length > 2000 || typeof signature !== 'string'))) throw bad('Invalid sign-in');
    return tx(async (t) => {
      // the newest message, or the one it replaced while that one lasts (anyone can ask for a new one; security round 220)
      const live = (await t.peekNonces(address)).filter((x) => x.exp >= Date.now());
      if (!live.length) throw bad('Sign-in expired. Try again.');
      let n = null;
      if (typeof signedTx === 'string') n = live.find((x) => checkSignInTx(address, x.message, signedTx)) || null;
      else if (typeof signedMessage === 'string') {
        // solana:signIn: the wallet's own text, signed. Checked word for word against this sign-in before it counts
        let bytes = null, ok = false;
        try { bytes = bs58.decode(signedMessage); ok = nacl.sign.detached.verify(bytes, bs58.decode(signature), new PublicKey(address).toBytes()); } catch { ok = false; }
        if (ok) {
          const text = Buffer.from(bytes).toString('utf8');
          n = live.find((x) => !siwsMismatch(text, address, x.message)) || null;
          if (!n) {
            const why = siwsMismatch(text, address, live[0].message);
            // one alert key for all wallets: anyone can make keypairs and hand in such sign-ins for free, so a key per
            // wallet let an outsider send the operator's channel 15 alerts a minute from each network (security round 144)
            const c = siwsRefused(), more = c > 1 ? ` (${c} such sign-ins refused in the last 10 minutes)` : '';
            log.alert('signin-mismatch', `A sign-in for ${address} was refused: the wallet signed a sign-in message, but ${why}${more}. A look-alike site may be asking players to sign in.`, { level: 'warn', everyMs: 600_000 });
            throw new HttpError(401, 'This sign-in wasn’t for this site. Sign in again here.');
          }
        }
      } else n = live.find((x) => { try { return nacl.sign.detached.verify(Buffer.from(x.message, 'utf8'), bs58.decode(signature), new PublicKey(address).toBytes()); } catch { return false; } }) || null;
      if (!n) throw new HttpError(401, 'Signature check failed'); // the messages stay for their owner to sign
      if (screen.has(address)) throw new HttpError(403, BLOCKED_TEXT);
      if (!(await t.peekUser(address)) && !newWalletOk(req.ip)) throw new HttpError(429, 'Too many new sign-ins from your network. Wait a minute and try again.');
      if (!(await t.takeNonce(address, n.message))) throw bad('Sign-in expired. Try again.'); // one use only
      // An account the list no longer names still signs in, to take its SOL out (launch prep round 100); a wallet with no
      // account is refused. Checked only after the signature, so it tells nobody but the wallet's owner (security round 216).
      if (CFG.access === 'allowlist' && !(await t.allowed(address)) && !(await t.peekUser(address))) throw new HttpError(403, 'SOL DUNK is in a closed beta. This wallet isn’t on the list.');
      const isNew = !(await t.peekUser(address));
      const u = await t.user(address);
      if (isNew) t.afterCommit(() => noteNewAccount(req.ip));
      // a balance move to a new wallet (lib/admin.mjs): a stolen wallet can't sign in during it or after it; a wallet
      // said to be lost that signs in during the wait isn't lost, so the move is cancelled and the operator hears it
      if (u.moved && u.moved.mode === 'stolen' || u.moving && u.moving.mode === 'stolen') {
        const m = u.moving || u.moved;
        log.alert('move-signin-' + address, `${address} tried to sign in, but its balance ${u.moved ? 'was moved' : 'is being moved'} to ${m.to} because its key was reported stolen. If the player says it wasn't, check with them another way before you cancel.`, { everyMs: 60 * 60_000 });
        throw Object.assign(new HttpError(403, 'This wallet is locked: its owner reported its key stolen, and support is moving its balance to their new wallet. Contact support if this is wrong.'), { code: 'moved' });
      }
      if (u.moving) {
        const m = u.moving;
        await t.q(`update wallet_moves set status = 'cancelled', reason = 'the old wallet signed in', updated_at = now() where id = $1 and status = 'waiting'`, [m.id]);
        await t.audit('player@' + req.ip, 'move.cancel', m.id, { from: address, to: m.to, reason: 'the old wallet signed in' });
        u.moving = null;
        t.afterCommit(() => log.alert('move-cancel-' + m.id, `The move of ${address}'s balance to ${m.to} was cancelled: the "lost" wallet signed in, so the player still has it. If the request didn't come from them, someone tried to take this balance.`, { level: 'error', everyMs: 0 }));
      }
      if (!u.seedNext) u.seedNext = newSeed(); // the first run's seed is committed before its client seed is chosen
      return { token: makeToken(u), ...publicMe(u) };
    });
  }));
  // Sign out: the page drops its token, and the server stops taking it too, so a copy of it (a shared computer, a
  // browser extension, a proxy's log) can't be used for the rest of its days. everywhere: every sign-in of this wallet.
  // Counted by the sign-in itself (launch prep round 129, from security round 404): it skips the per-wallet count above,
  // which a thief flooding with a stolen token filled for the player too, and a count by wallet (round 404 on main) let
  // the thief go on filling it with the copy after ending it, since ending one sign-in leaves the others' version as it
  // was. By sign-in, a thief fills only the stolen token's own count; a request with no sign-in counts by its address.
  const signoutKey = (req) => { const h = req.get('authorization') || '', tk = h.startsWith('Bearer ') ? readToken(h.slice(7)) : null; return tk ? 's:' + tk.address + ':' + sidOf(tk.id) : 'ip:' + netKey(req.ip); };
  app.post('/api/auth/signout', limit('signout', 30, 60_000, signoutKey), wrap(async (req) => tx(async (t) => {
    const h = req.get('authorization') || '';
    const tk = h.startsWith('Bearer ') ? readToken(h.slice(7)) : null;
    if (!tk) return { ok: true }; // nothing to end
    const u = await t.user(tk.address, { create: false });
    if (!u || (u.tv || 0) !== tk.ver) return { ok: true }; // already ended
    const now = Date.now();
    if (req.body && req.body.everywhere === true) {
      u.tv = (u.tv || 0) + 1; u.sids = []; u.ended = []; delete u.out;
      // The player's duel marks still waiting for a rival stay up, noted as posted before this sign-out, and whoever beats
      // one is held for review (security round 407). A thief could post marks flown badly on purpose with a stolen token
      // and take them from their own wallet once the player signed out; giving the marks back instead (round 406) let any
      // player take back a badly flown mark for free by signing out.
      // Only marks posted from another network than this sign-out's (round 429): noting every mark held whoever beat an
      // honest player's mark after an ordinary sign-out, the usual case, while a thief's marks come from the thief's
      // network. A mark still being flown counts too (round 432): left unfinished, it lands as a flight of no rings once
      // it's swept. So does a mark a rival is racing right now (round 447): the thief's own wallet could be mid-flight on
      // it. A mark from before its network was kept (onet) is noted, as before.
      const w = await t.q(`select id, status from runs where address = $1 and kind = 'duel' and doc->>'mark' is null and status in ('waiting', 'playing', 'matched') order by created_at for update`, [u.address]);
      const here = netOf(req);
      let marksNoted = 0;
      for (const row of w.rows) {
        const run = await t.run(row.id);
        if (run && !run.mark && ['waiting', 'playing', 'matched'].includes(run.status) && run.onet !== here) { run.ownerOut = now; marksNoted++; }
      }
      return { ok: true, everywhere: true, marksWaiting: w.rows.filter((x) => x.status === 'waiting').length, marksNoted };
    }
    // ending one sign-in takes it off the player's list, and notes it as ended (until it would have expired), so the copy
    // that's refused from now on isn't mistaken for a forged one
    const sid = sidOf(tk.id), had = (Array.isArray(u.sids) ? u.sids : []).find((x) => x && x.h === sid);
    u.sids = (Array.isArray(u.sids) ? u.sids : []).filter((x) => x && x.e > now && x.h !== sid);
    if (had) keepEnded(u, [{ h: sid, e: had.e }], now);
    delete u.out;
    return { ok: true, everywhere: false };
  })));
  app.get('/api/me', wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req, { lock: false });
    return { ...publicMe(u),
      withdrawals: (await t.recentWithdrawals(u.address, 5)).map((w) => ({ id: w.id, lamports: Number(w.lamports), status: w.status, signature: w.signature, at: w.created_at })),
      deposits: (await t.recentDeposits(u.address, 5)).map((d) => ({ lamports: Number(d.lamports), signature: d.signature, at: d.created_at })),
      open: await openView(t, await t.openRunView(u.address)) };
  })));

  // The player's statement: every change to their balance, newest first, in words, with the balance after it. A
  // page at a time for the Wallet page, or all of it as a CSV file to keep. Nothing written by an operator is shown
  // (an adjustment's note stays in the ledger); a deposit or withdrawal carries its transaction signature.
  const LEDGER_WORDS = { deposit: 'Deposit', withdraw: 'Withdrawal', withdraw_refund: 'Withdrawal returned', bet: 'Run bet', payout: 'Run winnings',
    special_entry: 'Special entry', special_prize: 'Special prize', duel_entry: 'Duel entry', duel_prize: 'Duel winnings', duel_refund: 'Duel entry returned',
    pot_entry: 'Pot attempt', pot_win: 'Pot prize', pot_refund: 'Pot entry returned', mission: 'Mission SOL', rakeback: 'Rakeback', trophy: 'Trophy SOL',
    adjust: 'Correction by support', faucet: 'Test SOL',
    'move-out': 'Moved to your new wallet', 'move-in': 'Moved from your old wallet', 'move-win': 'Moved from your old wallet' };
  const statementLine = async (t, l) => {
    let signature = null;
    if (l.kind === 'deposit') signature = l.ref;
    else if (l.kind === 'withdraw' && /^[0-9a-f-]{36}$/i.test(l.ref || '')) signature = (await t.q(`select signature from withdrawals where id = $1`, [l.ref])).rows[0]?.signature || null;
    // the run, attempt or flight a line paid for or came from: the id the operator looks up for a complaint
    const run = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(l.ref || '') && l.kind !== 'withdraw' && l.kind !== 'withdraw_refund' ? l.ref : null;
    return { id: l.id, at: l.created_at, kind: l.kind, what: LEDGER_WORDS[l.kind] || 'Other', lamports: l.delta, balance: l.balance_after, signature, run };
  };
  // a player's own copy of what the server keeps on them (lib/export.mjs): signing in with the wallet proves it's theirs.
  // Three an hour: it reads every row the wallet has.
  // Counted again by the wallet once it has signed in (security round 282): the counts above go by sign-in version, and
  // "sign out on every device" starts a new version, so a wallet signing out and back in got a fresh count each time (29
  // exports of a 60,000-line history in one go, about 45 a minute from one address, and other players' requests went
  // from 3 ms to 385 ms; round 283: 173 statement downloads a minute instead of 6, holding the three download places so
  // other players got "busy" half the time). Counted only after the sign-in is checked, so a stolen token the operator
  // cancelled can't use up the player's own count.
  const walletCounts = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of walletCounts) if (v.reset < now) walletCounts.delete(k); }, 60_000).unref();
  function walletLimit(res, name, address, max, windowMs) {
    if (!CFG.rateLimit) return;
    const now = Date.now(), key = name + ':' + address;
    let c = walletCounts.get(key);
    if (!c || c.reset < now) { c = { n: 0, reset: now + windowMs }; walletCounts.set(key, c); }
    if (c.n >= max) { res.set('retry-after', String(Math.ceil((c.reset - now) / 1000))); throw new HttpError(429, 'Too many requests. Wait a moment and try again.'); }
    c.n++;
  }
  app.get('/api/me/export', limit('export', 3, 3_600_000, who), wrap(async (req, res) => {
    const u = await tx((t) => auth(t, req, { lock: false }));
    walletLimit(res, 'export', u.address, 3, 3_600_000);
    await tx((t) => t.audit('player', 'player.export', u.address, {}));
    await streamExport({ db, CFG, chain, log }, u.address, res);
    return undefined;
  }));
  app.get('/api/statement', limit('statement', 60, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req, { lock: false });
    const before = req.query.before == null ? null : Number(req.query.before);
    if (before != null && !(Number.isSafeInteger(before) && before > 0)) throw bad('Invalid page');
    const n = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const rows = await t.ledgerPage(u.address, before, n + 1), more = rows.length > n;
    const lines = [];
    for (const l of rows.slice(0, n)) lines.push(await statementLine(t, l));
    return { lines, more, next: more ? lines[lines.length - 1].id : null };
  })));
  // Each page is read in its own short transaction, and only a few statements are built at once (security round 239):
  // the whole statement in one transaction held a database connection for seconds, so a few wallets with long histories
  // asking at once (6 a minute each) took every connection and an ordinary player's request waited 12 s
  const CSV_AT_ONCE = 3;
  let csvBuilding = 0;
  app.get('/api/statement.csv', limit('statement-csv', 6, 60_000, who), wrap(async (req, res) => {
    const u = await tx((t) => auth(t, req, { lock: false }));
    if (csvBuilding >= CSV_AT_ONCE) { res.set('retry-after', '10'); throw new HttpError(429, 'Statements are busy just now. Try again in a few seconds.'); }
    walletLimit(res, 'statement-csv', u.address, 6, 60_000); // a "busy" answer doesn't use one up
    csvBuilding++;
    let out;
    try {
      const lines = [];
      for (let before = null; lines.length < 100_000;) {
        const { rows, got } = await tx(async (t) => {
          const page = await t.ledgerPage(u.address, before, 1000), got = [];
          for (const l of page) got.push(await statementLine(t, l));
          return { rows: page, got };
        });
        lines.push(...got);
        if (rows.length < 1000) break;
        before = rows[rows.length - 1].id;
      }
      out = { address: u.address, lines };
    } finally { csvBuilding--; }
    const sol = (l) => (l < 0 ? '-' : '') + (Math.abs(l) / 1e9).toFixed(9);
    // every field is a date, a fixed word, a number, base58 or a run id, so nothing needs quoting and nothing reads as a formula
    const csv = ['date (UTC),what,amount (SOL),balance after (SOL),transaction,run']
      .concat(out.lines.map((l) => [new Date(l.at).toISOString(), l.what, sol(l.lamports), sol(l.balance), l.signature || '', l.run || ''].join(','))).join('\r\n') + '\r\n';
    res.set('content-disposition', `attachment; filename="sol-dunk-statement-${new Date().toISOString().slice(0, 10)}.csv"`).type('text/csv').send(csv);
  }));

  // the player ticks both boxes themselves; the server records which version, when, and the age they confirmed
  // counted by the signed-in wallet, apart from signing in (launch prep round 101): a stranger on the player's public
  // address asking for sign-in messages used up the same 30 a minute, and the player couldn't accept the terms, so couldn't play
  app.post('/api/terms/accept', limit('account', 30, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req), b = req.body || {};
    if (!CFG.termsVersion) return { terms: null };
    if (b.version !== CFG.termsVersion) throw Object.assign(bad('The terms have changed. Read them again.'), { code: 'terms' });
    if (b.age !== true || b.accept !== true) throw bad(`Tick both boxes: that you're ${CFG.minAge} or older and that you accept the terms.`);
    if (!(u.terms && u.terms.v === CFG.termsVersion)) {
      u.terms = { v: CFG.termsVersion, at: Date.now(), age: CFG.minAge };
      await t.audit(u.address, 'terms.accept', u.address, { version: CFG.termsVersion, minAge: CFG.minAge });
    }
    return { terms: termsView(u) };
  })));

  // ---------------------------------------------------------------- deposits
  // the server builds the transfer, the wallet signs and sends it, and the server credits it once it sees it on chain
  app.post('/api/deposit/prepare', geo, limit('money', 20, 60_000, who), wrap(async (req) => {
    if (await isPaused('deposits')) throw new HttpError(503, 'Deposits are paused for maintenance. Try again soon.', 'paused');
    const lamports = Math.floor(Number((req.body || {}).lamports));
    if (!(lamports >= CFG.minDeposit)) throw bad(`Minimum deposit is ${solText(CFG.minDeposit)} SOL`);
    if (!Number.isSafeInteger(lamports)) throw bad('Invalid amount');
    const u = await tx(async (t) => {
      const u = await auth(t, req, { lock: false });
      await needTerms(u, t);
      if (CFG.depositDayLimit) {
        // the last 24 hours, not the UTC day: by the calendar a player could deposit the whole limit at 23:59 and all of it
        // again at 00:00, twice the limit in two minutes
        const today = await t.depositedSince(u.address, Date.now() - 86_400_000);
        if (today + lamports > CFG.depositDayLimit) throw bad(`Deposits are limited to ${solText(CFG.depositDayLimit)} SOL in any 24 hours${today ? ` (${solText(today)} in the last 24 hours)` : ''}`);
      }
      // the launch ceilings: how much one balance, and all the players' money together, may grow by deposits while the
      // game is new. Winnings can still take a balance past BALANCE_MAX; only new SOL is turned away
      if (CFG.balanceMax && u.balance + lamports > CFG.balanceMax) {
        const room = Math.max(0, CFG.balanceMax - u.balance);
        throw bad(room >= CFG.minDeposit
          ? `For now a balance can be topped up to ${solText(CFG.balanceMax)} SOL, so you can deposit up to ${solText(room)} SOL`
          : `For now a balance can be topped up to ${solText(CFG.balanceMax)} SOL, and yours is ${solText(u.balance)} SOL, so deposits are off until it is lower`);
      }
      if (CFG.fundsMax && (await t.owed()).total + lamports > CFG.fundsMax) throw bad('Deposits are full for now while SOL DUNK is new. Try again later.');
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
    if (!r) {
      // sent to the house's old address, from before a key change: set aside for the team, never credited by itself
      const old = (await payments.setAsideRetired(signature, tr, u.address))[0];
      if (old && !old.duplicate) { res.status(202); return { status: 'held', message: 'That went to an old address of the house wallet. It is set aside for the team to credit to you or send back, so there is no need to send it again. Deposit only from this page: it always uses the current address.' }; }
      throw bad('No transfer from your wallet to the house wallet in that transaction');
    }
    // the deposit is credited by now: a busy database here mustn't answer "busy, nothing was changed". The answer then
    // leaves the balance out, and the page reads it again in a moment
    const me = await tx(async (t) => publicMe(await t.user(u.address, { lock: false }))).catch((e) => { if (!busyError(e) && !lostError(e)) throw e; log.warn('deposit: balance re-read busy; answered without it', { signature }); return {}; });
    return { status: 'credited', credited: r.credited ? r.lamports : 0, message: r.credited ? 'Deposit credited' : r.refunded ? 'That deposit was sent back to your wallet, so it isn’t credited here' : r.settled ? 'The team already settled that deposit, so it isn’t credited here. Contact support if it looks wrong.' : 'That deposit is already credited', ...me };
  }));

  // SOL a player sent from somewhere other than their signed-in wallet (an exchange, another of their wallets): it is
  // set aside under the sender, so the player names its transaction here. Anyone can read a transaction on chain, so
  // this credits nothing: it records the claim for the operator, who checks it (the exchange's withdrawal record) and
  // credits the player with two admins (admin unmatched … credit-to). A transfer from the player's own wallet in it
  // is credited as usual.
  const CLAIMS_OPEN_MAX = 5;
  app.post('/api/deposit/claim', limit('money', 10, 60_000, who), wrap(async (req, res) => {
    const signature = String((req.body || {}).signature || '').trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{60,100}$/.test(signature)) throw bad('That doesn’t look like a transaction id. Copy it from the exchange’s withdrawal details or a block explorer.');
    const u = await tx((t) => auth(t, req, { lock: false }));
    // the same network lookup budget as a confirmation (security round 274): wallets are free, and this route asked the
    // node for every made-up signature, six times the lookups round 183 allows one network. Past the budget the player
    // is asked to try again in a minute, which is when the budget is back
    const tr = depWaits.has(signature) || depNetSpend(req) ? await depositLookup(signature, u.address) : { found: false };
    if (!tr.found) { res.status(202); return { status: 'pending', message: 'That transaction isn’t on the network yet. Try again in a minute.' }; }
    if (tr.failed) throw bad('That transaction failed on chain, so nothing was sent');
    // the watcher's own work, done now: the player's own transfer credited, other senders set aside
    const done = await payments.creditTransfers(signature, tr.transfers, tr.slot, 'client');
    const own = done.find((x) => x.from === u.address);
    if (own && own.credited) return { status: 'credited', credited: own.lamports, message: 'That came from your wallet, so it’s credited now', ...await tx(async (t) => publicMe(await t.user(u.address, { lock: false }))) };
    return tx(async (t) => {
      const rows = (await t.q(`select * from unmatched_deposits where signature = $1 for update`, [signature])).rows;
      const open = rows.filter((d) => d.status === 'open');
      if (!rows.length) throw bad(own ? 'That deposit is already credited to you' : 'Nothing in that transaction went to SOL DUNK’s wallet, or it was credited to the wallet that sent it');
      if (!open.length) {
        if (rows.some((d) => d.status === 'frozen')) throw bad('That deposit can’t be credited here. Contact support.');
        throw bad('The team already settled that deposit. Contact support if it looks wrong.');
      }
      const mine = Number((await t.q(`select count(*)::int as n from deposit_claims c join unmatched_deposits d on d.signature = c.signature and d.from_address = c.from_address where c.address = $1 and d.status = 'open'`, [u.address])).rows[0].n);
      const fresh = [];
      for (const d of open) {
        const had = (await t.q(`select 1 from deposit_claims where signature = $1 and from_address = $2 and address = $3`, [signature, d.from_address, u.address])).rows.length;
        if (had) continue;
        if (mine + fresh.length >= CLAIMS_OPEN_MAX) throw new HttpError(429, 'You have several deposits waiting for the team already. They’ll be in touch.');
        await t.q(`insert into deposit_claims (signature, from_address, address) values ($1, $2, $3)`, [signature, d.from_address, u.address]);
        // one open review per set-aside deposit, however many claim it: anyone can read the chain and make wallets for
        // free, so a review (and an alert) per claim let strangers bury the real player's claim (security round 148).
        // The review is settled by the deposit's id, and the operator's list names every claimant. Alerts: the first
        // claim, and the first that finds another claimant, each at most once in 10 minutes per deposit
        const open1 = (await t.q(`select 1 from reviews where kind = 'deposit_claim' and ref = $1 and status = 'open' and details->>'from' = $2 limit 1`, [signature, d.from_address])).rows.length;
        if (!open1) await t.addReview('deposit_claim', u.address, signature, { from: d.from_address, lamports: Number(d.lamports) });
        fresh.push(d);
      }
      if (fresh.length) {
        const others = (await t.q(`select distinct address from deposit_claims where signature = $1 and address <> $2`, [signature, u.address])).rows.map((r) => r.address);
        const sol = fresh.reduce((a, d) => a + Number(d.lamports), 0) / 1e9;
        t.afterCommit(() => log.alert('deposit-claim-' + (others.length ? 'disputed-' : '') + signature, `${u.address} says the ${sol} SOL set aside in ${signature} (from ${fresh.map((d) => d.from_address).join(', ')}) is theirs.${others.length ? ` ${others.length} other player(s) claimed it too: ${others.slice(0, 5).join(', ')}${others.length > 5 ? ` and ${others.length - 5} more (npm run admin -- unmatched lists them all)` : ''}.` : ''} Anyone can see a transaction on chain: ask the player for proof (the exchange's withdrawal record with this transaction id, under their name) before crediting it: npm run admin -- unmatched ${signature} ${fresh[0].from_address} credit-to ${u.address} "what proof you saw"`, { everyMs: 600_000 }));
      }
      const sol = open.reduce((a, d) => a + Number(d.lamports), 0);
      return { status: 'claimed', lamports: sol, message: `Found ${+(sol / 1e9).toFixed(6)} SOL from another wallet. The team will check it’s yours and credit it, usually within a day; they may ask for the exchange’s withdrawal record. Next time, deposit from this page.` };
    });
  }));

  // ---------------------------------------------------------------- withdrawals
  // paid from the hot wallet to the player's own signed-in wallet (never anywhere else). Large ones, held or limited
  // accounts, and anything past the daily limits wait for a person to review them.
  const W_TEXT = {
    sent: 'Withdrawal sent', sending: 'Withdrawal on its way', review: 'Your withdrawal is waiting for a quick review. It usually takes less than a day.',
    queued: 'Withdrawal queued. It will be sent shortly.', rejected: 'This withdrawal was returned to your balance.', failed: 'This withdrawal was returned to your balance.', paused: 'Withdrawals are paused for maintenance. Yours is queued and will be sent when they resume.'
  };
  const DUST_FLOOR = 1_000_000; // 0.001 SOL: above the rent-exempt minimum of an empty wallet (890,880 lamports)
  app.post('/api/withdraw', limit('money', 20, 60_000, who), wrap(async (req) => {
    const lamports = Math.floor(Number((req.body || {}).lamports)), key = (req.body || {}).key;
    if (!Number.isSafeInteger(lamports) || lamports <= 0) throw bad('Enter an amount to withdraw');
    // below the minimum only the whole balance goes, so nobody is left with SOL they can never take out; never below
    // DUST_FLOOR, under which a transfer to an emptied wallet fails Solana's rent check
    if (lamports < DUST_FLOOR) throw bad(`Minimum withdrawal is ${solText(CFG.minWithdraw)} SOL`);
    if (key != null && (typeof key !== 'string' || !/^[\w-]{8,64}$/.test(key))) throw bad('Invalid request key');
    const w = await tx(async (t) => {
      const u = await auth(t, req);
      // the same request again (the user's row is locked, so two at once wait in turn): the first answer, not a second withdrawal
      if (key) {
        const old = await t.withdrawalByKey(u.address, key);
        if (old) {
          if (Number(old.lamports) !== lamports) throw bad('This withdrawal request was already used for another amount');
          return { id: old.id, status: old.status, signature: old.signature, again: true, u: publicMe(u) };
        }
      }
      if (lamports > u.balance) throw bad('Amount is more than your balance');
      if (lamports < CFG.minWithdraw && lamports !== u.balance) {
        throw bad(`Minimum withdrawal is ${solText(CFG.minWithdraw)} SOL${u.balance < CFG.minWithdraw && u.balance >= DUST_FLOOR ? `, or your whole balance (${solText(u.balance)} SOL)` : ''}`);
      }
      if (await t.openRun(u.address)) throw bad(OPEN_TEXT);
      if (CFG.kycWithdraw && u.kyc !== 'verified' && Number(await t.withdrawnTotal(u.address)) + (Number(u.wdBefore) || 0) + lamports > CFG.kycWithdraw) {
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
      // the daily limits count the last 24 hours, not the UTC day: counted by the calendar, a bot took the whole day's
      // limit at 23:59 and again at 00:00, twice the limit in two minutes. The lock makes withdrawals by different
      // players at the same moment take turns, so they can't each see room under the total and all go out.
      const day = Date.now() - 86_400_000;
      if (CFG.withdrawDayTotal) await t.withdrawDayLock();
      if (CFG.withdrawDayUser && (await t.autoWithdrawnSince(u.address, day)) + lamports > CFG.withdrawDayUser) reasons.push('over the daily limit');
      let breaker = null;
      if (CFG.withdrawDayTotal && (await t.autoWithdrawnSince(null, day)) + lamports > CFG.withdrawDayTotal) {
        reasons.push('daily circuit breaker');
        // The breaker counts players' own deposits going back out too, so a few wallets can trip it for everyone with
        // their own money (round 127). It stays that way, as the backstop for credits that shouldn't exist (a forged
        // deposit is "paid in" too), but the operator is told how much of the last 24 hours was winnings, to judge quickly.
        breaker = Number(await t.autoBeyondSince(day));
        t.afterCommit(() => log.alert('circuit-breaker', `Automatic withdrawals have reached their limit of ${solText(CFG.withdrawDayTotal)} SOL in 24 hours. New ones wait for review. ${solText(breaker)} SOL of the last 24 hours' was beyond what those players had put in; the rest was their own deposits going back.`));
      }
      if (youngAlert) t.afterCommit(() => log.alert('young-profit', youngAlert));
      // one withdrawal waiting for a person at a time (launch prep round 86): every one that goes to review is a row a
      // reviewer has to clear and an alert of its own, and the rate limit alone let a held, limited or over-the-limit
      // player ask for 20 a minute, burying honest players' reviews. The balance isn't touched: the request is refused.
      if (reasons.length && await t.withdrawalInReview(u.address)) {
        throw new HttpError(409, 'You already have a withdrawal waiting for a person to look at. Once it has been dealt with, you can ask for another.');
      }
      // Main's limit (rounds 331, 334) stays as a second line: this branch's one-at-a-time rule above is the stricter of the two.
      // A few withdrawals waiting for a person at once is plenty for anyone; with no limit, a limited account put 510 of
      // 0.01 SOL in review (its own money, handed back on reject) to bury other players' holds on the review page and
      // use up the alerts (rounds 331, 333). Nothing has been taken from the balance yet when this refuses.
      if (reasons.length && CFG.withdrawReviewOpen > 0) {
        const open = (await t.q(`select count(*)::int as n from withdrawals where address = $1 and status = 'review'`, [u.address])).rows[0].n;
        if (open >= CFG.withdrawReviewOpen) throw bad(`You have ${open} withdrawals waiting for review. Once one has been looked at you can ask for another.`);
      }
      const id = crypto.randomUUID(), status = reasons.length ? 'review' : 'queued';
      await t.credit(u, -lamports, 'withdraw', id);
      await t.insertWithdrawal({ id, address: u.address, lamports, status, auto: !reasons.length, reason: reasons.join('; ') || null, clientKey: key || null });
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
    let row = { status: w.status, signature: w.signature || null };
    if (w.status === 'queued' && !w.again) {
      // busy here too leaves it queued for the payment queue, which checks the pause again before it sends
      const paused = await isPaused('withdrawals').catch((e) => { if (!busyError(e) && !lostError(e)) throw e; return true; });
      if (paused) row.status = 'paused';
      else row = await payments.kick(w.id).catch((e) => { log.warn('withdrawal: first send attempt failed; the queue will retry', { id: w.id, err: e }); return { status: 'queued' }; });
    }
    // the withdrawal is already taken off the balance: a busy database here mustn't answer "busy, nothing was changed"
    // (the page would then make a second withdrawal on the next tap), so fall back to the balance the request ended with
    const me = await tx(async (t) => publicMe(await t.user(w.u.address, { lock: false }))).catch((e) => { if (!busyError(e) && !lostError(e)) throw e; log.warn('withdrawal: balance re-read busy; answered with the balance it left', { id: w.id }); return w.u; });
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
    lock, create: { day, kind: 'course', theme: CFG.potTheme && POTS.THEME_BY[CFG.potTheme] ? CFG.potTheme : POTS.themeFor(day).id, seed: crypto.randomBytes(16).toString('hex'), fee: CFG.potEntry, carryIn: 0, paidIn: 0, attempts: 0, createdAt: Date.now(), rules: RULES }
  });
  const shortAddr = (a) => a.slice(0, 4) + '…' + a.slice(-4);
  const potCourse = (p) => POTS.course(p.seed, p.theme);
  // the day's standings: everyone with an attempt in, best first
  async function potStandings(t, day) { return potStandingsOf(await t.potEntries(day)); }
  function potStandingsOf(entries) {
    const es = entries.filter((e) => e.best && !screen.has(e.address) && !e.copied); // a blocked wallet takes no place, nor a flight copied from another entrant (dropPotCopies)
    return POTS.standings(es.map((e) => ({ id: e.address, rings: e.best.rings, score: e.best.score, at: e.best.at, taps: e.best.taps, attempts: e.attempts || 0, won: e.won, place0: e.place })));
  }
  // A pot pays out what everyone put in, so one person with two accounts could pass SOL between them through it: on a
  // quiet day one account enters again and again and flies badly, the other flies once and takes the pot. (Copies of
  // one flight are caught by potCopy; this is the other way round, one account paying for another's win.) At the
  // close, a winner who took POT_PAIR_NET_LAMPORTS or more past its own entries from a pot that one other account paid
  // POT_PAIR_SHARE or more of, or who took anything past its entries from a pot that an account on its own network
  // paid into three or more times and lost on, is held for review and the operator is told.
  // What an account lost to the house since `from`, from the ledger: its bets on runs and specials less what they paid
  // back (security round 471: counting bets let feeders pad them for nothing with runs cashed out at checkpoint 1, round
  // 469, then for close to nothing with Easy runs flown well to checkpoint 3). Only the house counts (security rounds 486
  // and 487): what a feeder lost in duels or in other pots went to other players, the winner's own accounts among them,
  // so feeders who lost half to one winner in duels and half to another in the pot passed both checks, and feeders who
  // lost in yesterday's pot passed today's. The ledger rows are small, so no run's doc is read. Stakes still in play (an
  // open run or special) are taken back out, so they don't pad it. `skip` and `day` are kept for the callers.
  const LOST_KINDS = { duel: ['bet', 'payout', 'special_entry', 'special_prize'], pot: ['bet', 'payout', 'special_entry', 'special_prize'] };
  async function lostElsewhere(t, addrs, from, skip, day = '') {
    const out = new Map(addrs.map((a) => [a, 0]));
    const led = (await t.q(`select address, -coalesce(sum(delta), 0)::bigint as lost from ledger where address = any($1::text[]) and created_at >= to_timestamp($2 / 1000.0)
        and kind = any($3::text[]) and not (kind like 'pot%' and (ref = $4 or ref in (select day from pots where not settled))) group by address`, [addrs, from, LOST_KINDS[skip], day])).rows;
    for (const r of led) out.set(r.address, Number(r.lost));
    const open = (await t.q(`select address, coalesce(sum(bet), 0)::bigint as bet from runs where address = any($1::text[]) and created_at >= to_timestamp($2 / 1000.0)
        and status in ('playing', 'checkpoint') and kind not in ('pot', 'duel') group by address`, [addrs, from])).rows;
    for (const r of open) out.set(r.address, out.get(r.address) - Number(r.bet));
    return out;
  }
  // the pot's feeder entries (see the fan-in check in potPair): looked into only when they could make up POT_FANIN_SHARE
  async function potFeeders(t, es, pays, paid, total, day) {
    const out = new Set(es.filter((e) => !e.best || !(e.best.rings > 0)).map((e) => e.address));
    // a habit feeder scores in the bottom third (launch prep round 135, from security round 467: with the bottom half,
    // honest casual players who retry a lot made up half a pot on 12 of 40 simulated days and held its winners; with the
    // bottom third, none of 40 at 60 entrants, at most 0.42 of a pot)
    const scores = es.filter((e) => e.best).map((e) => e.best.score).sort((a, b) => a - b), low = scores.length ? scores[Math.floor((scores.length - 1) / 3)] : 0;
    const cand = es.filter((e) => !out.has(e.address) && (e.attempts || 0) >= 3 && (pays[e.address] || 0) < paid(e) && e.best && e.best.score <= low);
    const could = es.reduce((n, e) => n + (out.has(e.address) ? paid(e) : 0), 0) + cand.reduce((n, e) => n + paid(e), 0);
    if (!cand.length || could / total < CFG.potFanInShare) return out;
    const from = Date.now() - CFG.duelPairDays * 86_400_000;
    const top = cand.sort((a, b) => paid(b) - paid(a)).slice(0, 2000);
    // it lost less to the house than in this pot (security rounds 469, 471, 486 and 487: lost, not bet, and to the house)
    const lostOf = await lostElsewhere(t, top.map((e) => e.address), from, 'pot', day);
    for (const e of top) if ((lostOf.get(e.address) || 0) < paid(e) - (pays[e.address] || 0)) out.add(e.address);
    return out;
  }
  async function potPair(t, p, pays, paidIn) {
    const es = (await t.potEntries(p.day)).filter((e) => !screen.has(e.address)), paid = (e) => p.fee * (e.attempts || 0), total = paidIn || 1;
    const feeders = await potFeeders(t, es, pays, paid, total, p.day);
    for (const w of es) {
      const gain = (pays[w.address] || 0) - paid(w);
      if (gain <= 0) continue;
      const others = es.filter((e) => e.address !== w.address);
      const big = others.reduce((m, e) => (!m || paid(e) > paid(m) ? e : m), null);
      const near = others.find((e) => (e.attempts || 0) >= 3 && (pays[e.address] || 0) < paid(e) && (e.nets || []).some((n) => (w.nets || []).includes(n)));
      const byShare = big && paid(big) / total >= CFG.potPairShare && gain >= CFG.potPairNet;
      // many accounts each paying in and flying nothing (launch prep round 128, from security round 399): 4 wallets each
      // entering 30 times with one flap paid 6 SOL of a pot one winner took 2.72 SOL of, under the share any one of them
      // paid. A winner whose pot came mostly from feeder entries waits for a person. A feeder never passed a ring, or
      // (launch prep round 131, from security round 421: one ring dodged that, as any count of rings would) entered 3
      // times or more, won back less than it paid, scored in the bottom third of the field (round 135; it was the bottom half) and lost less to the house than in the pot (rounds 471 and 486)
      // in DUEL_PAIR_DAYS: an account that only exists to pay into it.
      const empty = others.filter((e) => feeders.has(e.address)), emptyPaid = empty.reduce((n, e) => n + paid(e), 0);
      if (!byShare && !near && empty.length >= 2 && emptyPaid / total >= CFG.potFanInShare && gain >= CFG.potPairNet) {
        const u = await t.user(w.address);
        const details = { day: p.day, emptyEntrants: empty.length, emptyEntries: empty.reduce((n, e) => n + (e.attempts || 0), 0), emptyShare: Math.round(emptyPaid / total * 100) / 100, wonPastEntriesLamports: gain, entrants: es.length };
        await t.addReview('pot-fan-in', w.address, 'pot:' + p.day, details);
        await hold(t, u, 'pot paid for by feeder entries', { ref: 'pot:' + p.day, ...details });
        t.afterCommit(() => log.alert('pot-fan-in-' + p.day + w.address, `${w.address} won ${solText(gain)} SOL past its own entries in the ${p.day} pot, and ${Math.round(details.emptyShare * 100)}% of that pot came from ${empty.length} accounts whose ${details.emptyEntries} entries never passed a ring or that only paid into pots, low on the board (${es.length} players in all). That can be one person passing SOL from many accounts to one. ${w.address} is held: look at it and those accounts (admin money and reviews), then release it or keep it held.`, { level: 'error', everyMs: 0 }));
        continue;
      }
      if (!byShare && !near) continue;
      const from = byShare ? big : near, u = await t.user(w.address);
      const details = { day: p.day, with: from.address, theirEntries: from.attempts || 0, theirShare: Math.round(paid(from) / total * 100) / 100, wonPastEntriesLamports: gain, entrants: es.length, sameNetwork: !!near && near.address === from.address };
      await t.addReview('pot-pair', w.address, 'pot:' + p.day, details);
      await hold(t, u, 'pot paid for by one account', { ref: 'pot:' + p.day, ...details });
      t.afterCommit(() => log.alert('pot-pair-' + p.day + w.address, `${w.address} won ${solText(gain)} SOL past its own entries in the ${p.day} pot, and ${from.address} paid ${Math.round(details.theirShare * 100)}% of that pot in ${details.theirEntries} entries${details.sameNetwork ? ' from the same network' : ''} (${es.length} players in all). That can be one person passing SOL from one account to another. ${w.address} is held: look at both accounts (admin money and reviews), then release it or keep it held.`, { level: 'error', everyMs: 0 }));
    }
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
        // entries from a wallet on the blocked wallets list go back to its own (frozen) account: its SOL must never
        // pass to the winners, and it takes no place (potStandingsOf leaves it out)
        let blockedIn = 0;
        for (const e of entries) {
          if (!screen.has(e.address) || e.refunded || !e.attempts) continue;
          const u = await t.user(e.address), back = p.fee * e.attempts;
          await t.credit(u, back, 'pot_refund', p.day);
          rakePay(u, 'pot', back);
          blockedIn += back;
          const { address, ...doc } = e;
          await t.putPotEntry(p.day, address, { ...doc, won: back, refunded: true, voidReason: 'blocked wallet' });
          t.afterCommit(() => log.alert('blocked-pot-' + p.day + e.address, `${e.address} is on the blocked wallets list and had ${e.attempts} entries in the ${p.day} pot. They went back to its own account (${solText(back)} SOL, frozen there) and it took no place; the other players shared only their own entries.`, { level: 'error', everyMs: 0 }));
        }
        const paidIn = p.paidIn - blockedIn;
        await dropPotCopies(t, p.day, entries);
        const list = potStandingsOf(entries), r = POTS.settle(paidIn, p.carryIn, list, true);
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
            const nets = raw.pnets || [];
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
        await potPair(t, p, r.pays, paidIn);
        p.results = list.slice(0, POTS.PLACES.length).map((e) => ({ who: shortAddr(e.id), rings: e.rings, score: e.score, place: e.place, wonLamports: r.pays[e.id] || 0 }));
        Object.assign(p, { settled: true, settledAt: Date.now(), entrants: list.length, rake: r.rake, carryOut: r.carry });
        await t.putPot(p);
        await t.incSetting('houseRake', r.rake);
        if (r.carry) { const next = POTS.dayKey(POTS.closesAt(p.day)); await potFor(t, next); await t.addToPot(next, 'carryIn', r.carry); }
        return true;
      }, { slow: true }); // a day's pot reads and pays every entry at once: it may take longer than a request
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
      // a blocked wallet takes no place (potStandingsOf), so it isn't on the live board either (security round 390)
      const rows = got.filter((x) => !screen.has(x.address)).map((x) => ({ id: x.address, rings: x.rings, score: x.score, at: x.at }));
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
    fresh(req);
    await pausedPlay();
    await settlePots();
    return tx(async (t) => {
      const u = await auth(t, req);
      await needTerms(u, t);
      if (await t.openRun(u.address)) throw bad(OPEN_TEXT);
      if (u.flagged) throw bad('The pot isn’t available on this account');
      if (u.hold) throw bad('The pot isn’t available while your account is waiting for a quick review');
      const day = POTS.dayKey(potNow()), p = await potFor(t, day);
      if (p.goal) throw bad('Today’s pot is a challenge pot from before the update. The new pot opens at midnight UTC.');
      // a pot that opened under other rules: its course isn't the one this release builds, so it takes no new entries
      // (the attempts already in were all judged on its own course, and it closes and pays out as usual)
      if (p.rules && p.rules !== RULES) throw bad('Today’s pot opened before a game update, so it takes no new entries. It still pays out at midnight UTC, and the next one opens then.');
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
      // with the IPv6 /48 as a network of its own (security round 636: one free tunnel /48 is 65,536 /64s)
      const n48 = net48Key(req.ip) ? hmacHex(TOKEN_SECRET, 'net48:' + net48Key(req.ip)).slice(0, 24) : null, here = [netOf(req), n48].filter(Boolean);
      if (netLimitOn()) e.nets = [...here, ...(e.nets || []).filter((x) => !here.includes(x))].slice(0, 6);
      // the public networks it played from (the last few): at the close, two paid places from one network wait for a person
      // (only where the server sees players' own addresses: on mainnet with no TRUST_PROXY they may all be the proxy's)
      // (kept apart from nets, which the pot pair check records under NET_COVER_SHARE's rule)
      if (publicIp(req.ip) && (CFG.trustProxy || CFG.ipHeader || CFG.network !== 'mainnet-beta')) e.pnets = [...new Set([...(e.pnets || []), ...here])].slice(-8);
      await t.putPotEntry(day, u.address, e);
      const run = {
        id: crypto.randomUUID(), address: u.address, kind: 'pot', day, di: 0, bet: p.fee, exposure: 0,
        serverSeed: p.seed, clientSeed: 'pot', nonce: 0, level: 1, total: 1, status: 'playing', levels: [], createdAt: Date.now(), levelStartedAt: Date.now(), levelMono: clock.mark(), updatedAt: Date.now()
      };
      await t.insertRun(stamp(run));
      await t.flush();
      // the ghost is the player's own best: nobody gets another player's flight (potViewOf hands the leader's taps only to the leader)
      const ghost = v0.me.best ? { name: 'Your best', taps: v0.me.best.taps, rings: v0.me.best.rings, score: v0.me.best.score } : null;
      return { runId: run.id, seed: p.seed, theme: p.theme, feeLamports: p.fee, ghost, missions: { ready, view: missionView(u) }, pot: await potView(t, await t.pot(day), u), ...publicMe(u) };
    });
  }));
  // The pot's course is the same for everyone, so one person with several accounts could hand the same good flight in
  // on each: the copies tie and share their places (two accounts in the lead take four fifths of the pot, three all of
  // it), and friends could pass a flight round to fill the board. A flight that would become a player's best but
  // repeats another entrant's best counts for nothing, as a duel flight that replays the mark's does (DU.copied), in
  // either direction: a copy cut short before its own end is still a copy. The first one handed in keeps its place.
  // Honest flights of one pot course share at most about half their taps (bots on the pot's themed courses: no
  // copy in about 410,000 pairs, 0.52 at most where 12 or more taps match; DU.COPY_SHARE is 0.6).
  async function potCopy(t, day, address, taps) {
    for (const e of await t.potEntries(day)) {
      if (e.address === address || !e.best || !Array.isArray(e.best.taps)) continue;
      const a = DU.copied(e.best.taps, taps), b = DU.copied(taps, e.best.taps), c = a.share >= b.share ? a : b;
      if (c.copy) return { other: e.address, matched: c.matched, of: c.of, share: Math.round(c.share * 100) / 100 };
    }
    return null;
  }
  // one attempt's flight, replayed: it becomes the player's best if it beats it (and the pot hasn't closed)
  async function potFinish(t, u, run, f, taps) {
    run.flight = { rings: f.rings, score: f.score, cleared: f.cleared }; run.status = 'done'; run.endedAt = Date.now();
    run.levels.push({ level: 1, taps: taps.length, outcomes: f.outcomes.join(''), result: f.result, ticks: f.ticks });
    u.runs++;
    const p = await t.pot(run.day), e = (await t.potEntry(run.day, u.address)) || { at: potNow(), attempts: 1, best: null };
    // late once the pot is settled, or once its grace is over even if no request has settled it yet (security round 366:
    // the hand-in limits keep a real flight inside the day only while the longest pot course and the cutoff agree)
    const late = !p || p.settled || POTS.closesAt(run.day) + POT_GRACE_MS <= potNow(), improved = !late && f.result !== 'void' && POTS.better(f, e.best); // a voided flight is never a best, not even a first one
    if (improved) { e.best = { rings: f.rings, score: f.score, at: potNow(), taps, runId: run.id }; await t.putPotEntry(run.day, u.address, e); t.potWrote = true; t.afterCommit(() => openBoard.delete(run.day)); }
    return { late, improved, best: e.best ? { rings: e.best.rings, score: e.best.score } : null };
  }
  app.post('/api/pot/finish', limit('runs', 120, 60_000, who), wrap(async (req) => {
    const { runId, taps } = req.body || {};
    return tx(async (t) => {
      const u = await auth(t, req);
      const run = await t.run(String(runId || ''));
      if (!run || run.address !== u.address || run.kind !== 'pot') throw new HttpError(404, 'Run not found');
      const rk = replyKey('pot', req.body), again = replayed(run, rk, u);
      if (again) return again;
      return remember(run, rk, await (async () => {
        if (run.status !== 'playing') throw bad('This attempt is already over');
        if (staleRules(run)) { // begun under other rules: its course isn't the one this release would judge it on
          const p0 = await t.pot(run.day, { lock: true }), e = await t.potEntry(run.day, u.address);
          await t.credit(u, run.bet, 'pot_refund', run.day);
          u.returned += run.bet; unPlay(u, 'pot', run.bet); sharpPvp(u, 0, run.bet); // no rakeback volume or mission play for it (security round 311)
          if (p0 && !p0.settled) { await t.addToPot(run.day, 'paidIn', -run.bet); await t.addToPot(run.day, 'attempts', -1); }
          if (e && e.attempts > 0) { e.attempts--; await t.putPotEntry(run.day, u.address, e); }
          Object.assign(run, { status: 'void', flag: 'game updated', voidReason: 'game updated', payout: run.bet, endedAt: Date.now() });
          return { __refuse: STALE_TEXT('attempt', 'Its entry was returned.') };
        }
        // the pot row is locked, so two copies of one flight handed in at once can't both count (potCopy)
        const p = await t.pot(run.day, { lock: true }), def = potCourse(p);
        if (!E.validTaps(taps, def.maxTicks)) throw bad('Invalid tap data');
        await t.putTaps(run.id, 1, packTaps(taps));
        let f = DU.fly(def, taps), voided = null;
        const tb = badTiming(f.ticks * E.DT * 1000, run);
        const e0 = tb || !p || p.settled ? null : await t.potEntry(run.day, u.address);
        const cp = !tb && p && !p.settled && POTS.better(f, e0 && e0.best) ? await potCopy(t, run.day, u.address, taps) : null;
        if (tb) { // faster than real time, or slowed down: the attempt counts for nothing
          run.flag = tb.why; await voidReview(t, u.address, run.id, tb);
          rakePay(u, 'pot', run.bet); // a voided attempt is no loss to pay back
          f = { rings: 0, score: 0, cleared: false, outcomes: [], result: 'void', ticks: f.ticks }; voided = 'timing';
        } else if (cp) { // another account's best, handed in again: it counts for nothing
          run.flag = 'repeats another account\'s pot flight';
          await voidReview(t, u.address, run.id, { why: run.flag, other: cp.other, matched: cp.matched, of: cp.of, share: cp.share });
          t.afterCommit(() => log.alert('pot-copy-' + u.address, `Account ${u.address} handed in a pot flight for ${run.day} that repeats the best flight of account ${cp.other} (${cp.matched} of ${cp.of} taps the same). It doesn't count. Two accounts flying the same taps are usually one person, or friends passing a flight round: look at both accounts (admin reviews).`, { level: 'warn' }));
          rakePay(u, 'pot', run.bet);
          f = { rings: 0, score: 0, cleared: false, outcomes: [], result: 'void', ticks: f.ticks }; voided = 'copy';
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
        return { you: run.flight, ...r, voided, place: v.me.place, pot: v, serverSeed: p.seed, ...publicMe(u) };
      })());
    }).then((out) => { if (out.__refuse) throw bad(out.__refuse); return out; });
  }));
  if (CFG.devEndpoints) {
    // tests: hold the event loop for ms, as a request stuck in a loop would (the watchdog's test, launch prep round 119)
    app.post('/api/dev/stall', (req, res) => {
      const ms = Math.floor(Number((req.body || {}).ms));
      if (!(ms > 0 && ms <= 120_000)) return res.status(400).json({ error: 'ms: 1 to 120000' });
      const end = performance.now() + ms;
      while (performance.now() < end) { /* stuck */ }
      res.json({ ok: true });
    });
  }
  if (CFG.devEndpoints) {
    // tests: step the wall clock by ms, as time sync stepping it would (the monotonic clock doesn't move)
    let shift = 0; const realNow = Date.now;
    app.post('/api/dev/clock', wrap(async (req) => {
      const ms = Math.floor(Number((req.body || {}).shift));
      if (!Number.isFinite(ms) || Math.abs(ms) > 3_600_000) throw bad('shift: ms');
      if (Date.now === realNow) Date.now = () => realNow.call(Date) + shift;
      shift += ms; clock.sample();
      return { ok: true, shift };
    }));
  }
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
  const trBets = (u) => Math.max(0, (u.wagered || 0) - (u.cp1 || 0) - (u.trOff || 0)); // what trophy SOL is measured against: checkpoint 1 cash-outs left out, and bets a moved wallet's trophy SOL was already paid on (admin.mjs carryRecord)
  const trOpen = (u) => TR.view(u.tro, trBets(u), TR_UNIT).list.filter((x) => x.earned && !x.claimed).reduce((a, x) => a + x.reward, 0);
  function trophyView(u) {
    const v = TR.view(u.tro, trBets(u), TR_UNIT);
    return { rate: v.rate, playedLamports: v.played, claimedLamports: v.claimed, open: v.open,
      list: v.list.map((x) => ({ id: x.id, xp: x.xp, rewardLamports: x.reward, earned: x.earned, claimedLamports: x.claimed, can: x.can, moreLamports: Math.ceil(x.more) })) };
  }
  app.get('/api/trophies', wrap(async (req) => tx(async (t) => ({ trophies: trophyView(await auth(t, req)) }))));
  // Everything the player could claim right now (rakeback a level up released, mission SOL released, trophy SOL their
  // bets cover), claimed into the balance as if they'd tapped each Claim. Used when a move finishes (lib/admin.mjs):
  // left on the closed old account, it had to be paid by hand with a credit that counts as a deposit, so rewards a
  // winner earned arrived on the new wallet as its own money, and the old account owed it for ever (launch prep round 65).
  async function claimAll(t, u) {
    const got = { rakeback: 0, mission: 0, trophy: 0 };
    u.rb = LV.fix(u.rb);
    const rb = LV.claim(u.rb);
    if (rb > 0) { await t.credit(u, rb, 'rakeback', null); u.returned += rb; await t.incSetting('rakebackPaid', rb); got.rakeback = rb; }
    u.ms = MS.roll(u.ms, potNow());
    const m = MS.claim(u.ms, null);
    u.ms = m.s;
    const ml = Math.floor((m.amount || 0) + 1e-6);
    if (ml > 0) { await t.credit(u, ml, 'mission', null); u.returned += ml; u.missionPaid = (u.missionPaid || 0) + ml; await t.incSetting('missionPaid', ml); got.mission = ml; }
    for (const x of TR.view(u.tro, trBets(u), TR_UNIT).list) {
      if (!x.earned || x.claimed || !x.can) continue;
      const r = TR.claim(u.tro, x.id, trBets(u), TR_UNIT);
      if (r.error) continue;
      u.tro = r.s;
      await t.credit(u, r.amount, 'trophy', x.id);
      u.returned += r.amount; u.trophyPaid = (u.trophyPaid || 0) + r.amount; await t.incSetting('trophyPaid', r.amount);
      got.trophy += r.amount;
    }
    u.trOpen = trOpen(u);
    return got;
  }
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
      await marksBack(t, u);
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
    await marksBack(t, u);
    t.afterCommit(() => log.alert('hold-' + u.address + reason, `Withdrawals by ${u.address} are held for review: ${reason} (${JSON.stringify(details)}).`));
  }
  async function bigWin(t, u, run, payout) {
    if (payout >= CFG.bigWin || (run.total >= CFG.bigWinX && payout >= CFG.bigWinXMin)) {
      await hold(t, u, 'big win', { ref: run.id, payoutLamports: payout, total: run.total, bet: run.bet });
    }
  }
  // A level's timing, from when its course was handed out: faster than the game runs is a bot; later than the game
  // runs plus the wait for the first tap and the network (CFG.maxLateMs, and CFG.lateRatio for a slow phone) is slow
  // motion or a pause, which the real-money page doesn't offer. Either one voids the level.
  // The time is taken on the wall clock and on one that can't jump (lib/clock.mjs): a level is too fast only if both
  // say so and too late only if both do, so a jump of the server's clock never voids an honest level.
  function badTiming(gameMs, run) {
    const startedAt = run.levelStartedAt, down = startedAt < bootAt ? downMs : 0; // in flight across a restart
    const e = clock.elapsed(startedAt, run.levelMono);
    if (e.fast < gameMs * CFG.minRealtime - 250) return { why: 'too fast', gameMs, elapsed: e.fast, wall: e.wall };
    if (e.late > gameMs * (1 + CFG.lateRatio) + CFG.maxLateMs + down) return { why: 'too late', gameMs, elapsed: e.late, wall: e.wall, down };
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
  // A request that comes again (its answer was lost to a dropped connection or a restart, and the page asks again) gets
  // the answer it already had, not an error: the run keeps the last answer it gave, keyed by the request's taps. The
  // player's balance and the rest of publicMe are read fresh. Nothing is played or paid twice: the run has moved on.
  const replyKey = (kind, b) => kind + ':' + crypto.createHash('sha256').update(JSON.stringify([b && b.level != null ? Number(b.level) : null, b && b.taps, b && b.stop != null ? b.stop : null])).digest('base64url').slice(0, 22);
  function replayed(run, key, u) {
    const r = run.reply;
    if (!r || r.k !== key) return null;
    if (run.status === 'playing' && r.lv === run.level) return null; // still waiting for this one: play it
    return r.refuse ? { __refuse: r.refuse } : { ...r.body, ...publicMe(u), again: true };
  }
  function remember(run, key, out) {
    const body = { ...out };
    for (const k of ME_KEYS) delete body[k];
    run.reply = out.__refuse ? { k: key, lv: run.level, refuse: out.__refuse } : { k: key, lv: run.level, body };
    return out;
  }
  // a run left open (the page was reloaded or closed mid-run): what the Wallet page shows, and when it ends by itself.
  // At a checkpoint it can be cashed out; a level in flight ends on its own (sweepRuns) once its time is up.
  // a level in flight shows the sweep's own close (sweepWait) plus one sweep interval, so the time shown is never early
  async function openView(t, run) {
    if (!run) return null;
    const kind = run.kind || 'run', cp = run.status === 'checkpoint';
    return { id: run.id, kind, status: run.status, level: run.level, total: run.total, betLamports: run.bet,
      potLamports: kind === 'run' ? Math.floor(run.bet * run.total) : 0,
      endsAt: cp ? run.updatedAt + CFG.checkpointTimeoutMs + SWEEP_MS : run.levelStartedAt + await sweepWait(t, run) + SWEEP_MS };
  }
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
  // A run begun under other rules (an update changed the physics or the paytable while it was open) is never judged
  // by these: the level it's on would replay differently from what the player saw. With no level cleared yet its bet
  // comes back; past a checkpoint it's cashed out at what it had reached, as if the player had cashed out there.
  async function staleRun(t, u, run) {
    run.voidReason = 'game updated';
    if (!run.levels.length) { await refundRun(t, u, run); return STALE_TEXT('run', 'Your bet was returned.'); }
    const pay = await settle(t, u, run, 'cashout');
    return STALE_TEXT('run', `It was cashed out at your last checkpoint: ${solText(pay)} SOL.`);
  }
  // a run or special attempt that's called off: its bet comes back in full, as a payout of exactly the bet, and it
  // counts as no loss and no win (rakeback nets it to nothing; it never reaches the skill check)
  async function refundRun(t, u, run) {
    Object.assign(run, { status: 'refunded', endedAt: Date.now(), exposure: 0, total: 1, payout: run.bet }); coverBack(t); // the refunded bet's cover is free again at once (security round 198)
    await t.credit(u, run.bet, 'payout', run.id);
    u.returned += run.bet;
    // A stake handed back was never at risk, so it isn't play (security round 309). Its bet went into u.wagered at the
    // start; u.cp1 holds bets that came back whole, which the trophy SOL and new-account sums leave out. A special's
    // entry also counted as play the moment it was paid (rakeback volume, mission SOL): both are taken back. A regular
    // run's bet only counts as play when it settles (pc), so there is nothing to take back, and a payout booked against
    // it would cut the player's rakeback on their real losses; a run from before that rule counted at its start.
    u.cp1 = (u.cp1 || 0) + run.bet;
    if (run.kind === 'special') unPlay(u, 'special', run.bet);
    else if (!run.pc) rakePay(u, 'run', run.bet);
  }
  // an entry that counted as play when it was paid (a special's or a pot attempt's) is handed back: its rakeback volume
  // and mission play go too, the mission play only from the day and week it went into (a new one has its own count)
  function unPlay(u, kind, lamports) {
    u.rb = LV.add(u.rb, kind, -lamports);
    const now = potNow();
    if (u.ms && u.ms.day === MS.dayKey(now)) u.ms.dp = Math.max(0, (u.ms.dp || 0) - lamports);
    if (u.ms && u.ms.week === MS.weekKey(now)) u.ms.wp = Math.max(0, (u.ms.wp || 0) - lamports);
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
    fresh(req);
    await pausedPlay();
    const now = await freeNow();
    if (now != null) {
      const m = maxBetFor(null, di, now);
      if (bet > m) throw bad(m >= CFG.minBet ? `Maximum bet on ${E.DIFFS[di].name} is ${solText(m)} SOL right now` : 'The house can’t take bets right now. Try again later.');
    }
    const reserves = await chain.reserves();
    const out = await tx(async (t) => {
      const u = await auth(t, req);
      await needTerms(u, t);
      if (await t.openRun(u.address)) throw bad(OPEN_TEXT);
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
      const runId = crypto.randomUUID(); // the ledger line names the run it paid for
      await t.credit(u, -bet, 'bet', runId);
      u.wagered += bet; await runPlayed(t, u); // read before this run is in the table (the unlock counts it once it's over)
      // the bet counts as play (mission SOL, rakeback, trophy SOL, the new-account bets) when the run settles, and not
      // if it's cashed out at checkpoint 1 (see settle)
      const ready = [];
      const run = {
        id: runId, address: u.address, kind: 'run', di, bet, exposure, pc: 1,
        serverSeed: takeSeed(u, req), clientSeed, nonce: u.nonce++,
        level: 1, total: 1, streak: 0, status: 'playing', levels: [],
        createdAt: Date.now(), levelStartedAt: Date.now(), levelMono: clock.mark(), updatedAt: Date.now()
      };
      if (src) Object.assign(run, src);
      await t.insertRun(stamp(run));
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
      const rk = replyKey('level', req.body), again = replayed(run, rk, u);
      if (again) return again;
      return remember(run, rk, await (async () => {
        if (run.status !== 'playing') throw bad('This run is not waiting for a level');
        if (Number(level) !== run.level) throw bad('Wrong level');
        if (staleRules(run)) return { __refuse: await staleRun(t, u, run) };
        if (!E.validTaps(taps)) throw bad('Invalid tap data');
        await t.putTaps(run.id, run.level, packTaps(taps));
        const def = E.generateLevel(levelSeed(run, run.level), run.di, run.level);
        const r = E.replay(def, taps);
        // a real player can't finish a level faster than the game runs, or (on a page with no pause) much slower
        const tb = badTiming(r.ticks * E.DT * 1000, run);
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
      })());
    }).then((out) => { if (out.__refuse) throw bad(out.__refuse); return out; });
  }));

  app.post('/api/run/continue', limit('runs', 240, 60_000, who), wrap(async (req) => {
    const reserves = await chain.reserves(), now = await freeNow();
    // read before the transaction (security round 816): the pause switches are read in a transaction of their own when
    // the cache is stale, and asked inside this one, every Continue held one connection while waiting for another, and
    // under the 200-player load test the pool ran dry (124 server errors, requests waiting 15 s)
    const pausedNow = await isPaused('play');
    const out = await tx(async (t) => {
      const u = await auth(t, req);
      const run = await getRun(t, u, (req.body || {}).runId), from = (req.body || {}).from;
      // the same Continue again (its answer was lost): the level it already opened, its clock left running
      if (run.status === 'playing' && from != null && Number(from) + 1 === run.level && run.levels.length === Number(from)) return { level: run.level, levelSeed: levelSeed(run, run.level), again: true };
      if (run.status !== 'checkpoint') throw bad('Nothing to continue');
      if (staleRules(run)) return { __refuse: await staleRun(t, u, run) };
      // closed to play since the run started: the level in flight was theirs to finish, the next one is a new stake
      // of what the run has won, so at a checkpoint it can only be cashed out
      if (closedView(u)) return { __closed: true };
      // the rest of what a new bet needs too (security round 812): a wallet taken off the closed beta's list, or terms
      // changed and not yet accepted, stopped new runs but not going on with an open one
      await needTerms(u, t);
      // and the same while play is paused (security round 805): a pause stops new stakes, and going on from a
      // checkpoint is one, so a run at a checkpoint can only be cashed out (the operator pausing over a payout they
      // don't understand, or the house-loss breaker, would otherwise leave every open run free to fly on to its biggest win)
      if (pausedNow) throw new HttpError(503, 'Play is paused for maintenance. Cash out this run now (it is on the Wallet page), or wait: your balance is safe.', 'paused');
      // and a stake the account can no longer place (security round 811): a flagged account's bets are capped, but a run
      // started before the flag went on from each checkpoint at its old stake, level after level, to its biggest win
      if (run.bet > maxBetFor(u, run.di, Infinity)) throw bad(`Your bets are limited to ${solText(maxBetFor(u, run.di, Infinity))} SOL now, so this run can only be cashed out (on the Wallet page).`);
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
      run.level++; run.status = 'playing'; run.levelStartedAt = Date.now(); run.levelMono = clock.mark(); run.updatedAt = Date.now();
      return { level: run.level, levelSeed: levelSeed(run, run.level) };
    });
    limitCache.at = 0; bankrollReading = null;
    if (out.__refuse) throw bad(out.__refuse);
    if (out.__closed) throw Object.assign(new HttpError(403, 'Your account is closed to play, so this run can only be cashed out now. Cash out to keep what it has won.'), { code: 'closed' });
    return out;
  }));

  app.post('/api/run/cashout', limit('runs', 240, 60_000, who), wrap(async (req) => tx(async (t) => {
    const u = await auth(t, req);
    const run = await getRun(t, u, (req.body || {}).runId);
    // the same Cash out again (its answer was lost), or the run was cashed out for the player after the checkpoint waited
    // too long: what it paid, not an error
    if (run.status === 'cashout') return { payoutLamports: run.payout || 0, total: run.total, serverSeed: run.serverSeed, missions: run.missions ? { ...run.missions, view: missionView(u) } : undefined, trophies: trophyView(u), again: true, ...publicMe(u) };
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
    fresh(req);
    await pausedPlay();
    const reserves = await chain.reserves(), now = await freeNow();
    const out = await tx(async (t) => {
      const u = await auth(t, req);
      await needTerms(u, t);
      if (await t.openRun(u.address)) throw bad(OPEN_TEXT);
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
      const runId = crypto.randomUUID(); // the ledger line names the run it paid for
      await t.credit(u, -fee, 'special_entry', runId);
      u.wagered += fee;
      rakeAdd(u, 'special', fee);
      const ready = missionPlay(t, u, fee);
      if (!u.special || u.special.day !== day || !Array.isArray(u.special.tries)) u.special = { day, tries: [0, 0, 0], wins: [0, 0, 0] };
      if (CFG.specialDayTries && u.special.tries[slot] >= CFG.specialDayTries) throw bad(`That special is limited to ${CFG.specialDayTries} attempts a day. It's back tomorrow.`);
      u.special.tries[slot]++;
      const run = {
        id: runId, address: u.address, kind: 'special', slot, recipe: s.recipe.id, grade: s.g, rings: s.n, chance: s.chance,
        day, di: SP.GRADES[s.g][0], bet: fee, prize: s.prize, exposure: s.prize,
        serverSeed: takeSeed(u, req), clientSeed, nonce: u.nonce++,
        level: 1, total: 1, status: 'playing', levels: [], createdAt: Date.now(), levelStartedAt: Date.now(), levelMono: clock.mark(), updatedAt: Date.now()
      };
      if (src) Object.assign(run, src);
      await t.insertRun(stamp(run));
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
      const rk = replyKey('special', req.body), again = replayed(run, rk, u);
      if (again) return again;
      return remember(run, rk, await (async () => {
        if (run.status !== 'playing') throw bad('This attempt is already over');
        if (staleRules(run)) { run.voidReason = 'game updated'; await refundRun(t, u, run); return { __refuse: STALE_TEXT('attempt', 'Its entry was returned.') }; }
        const def = SP.generate(levelSeed(run, 'special'), run.recipe, run.grade, run.rings);
        if (!E.validTaps(taps, def.maxTicks)) throw bad('Invalid tap data');
        await t.putTaps(run.id, 1, packTaps(taps));
        const r = E.replay(def, taps);
        const tb = badTiming(r.ticks * E.DT * 1000, run);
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
      })());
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
    const m = await t.q(`select bet, count(*)::int as n from runs where kind = 'duel' and status = 'waiting' and address <> $1 and not (address = any($2::text[])) and not ${closedSql(3)} group by bet`, [u ? u.address : '', screen.list(), Date.now()]);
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
    // a wallet put on the blocked wallets list while its duel was under way: nothing passes either way. Each stake
    // goes back to its own account (the blocked one's stays frozen there), with no rake, rewards or record.
    const blocked = [ua, ub].filter((u) => screen.has(u.address));
    if (blocked.length) {
      for (const [run, u, other] of [[a, ua, b], [b, ub, a]]) {
        await t.credit(u, run.bet, 'duel_refund', run.id);
        Object.assign(run, { status: 'refunded', exposure: 0, payout: run.bet, total: 1, settledAt: Date.now(), rival: other.id, voidReason: 'blocked wallet' });
        duelDay(u).last = { status: 'refunded', you: { rings: run.flight.rings, score: run.flight.score }, rival: null, payoutLamports: run.bet, t: Date.now() };
      }
      t.afterCommit(() => log.alert('blocked-duel-' + a.id, `A duel between ${ua.address} and ${ub.address} was called off because ${blocked.map((u) => u.address).join(' and ')} is on the blocked wallets list. Each stake (${solText(a.bet)} SOL) went back to its own account; nothing passed between them.`, { level: 'error', everyMs: 0 }));
      return;
    }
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
    await duelPair(t, a, ua, b, ub);
    if (cmp) await duelFanIn(t, cmp > 0 ? a : b, cmp > 0 ? ua : ub, cmp > 0 ? b : a);
  }
  // Duels move money from one player to another, so two accounts run by one person (or two people working together)
  // could pass SOL between them: one loses on purpose, the other wins, and only the rake is lost. That carries money
  // around a hold or a limit on the losing account and launders deposits from one wallet out through another. So each
  // settled duel looks at the pair's duels since DUEL_PAIR_DAYS ago (or since an operator last cleared the pair): once
  // they have settled DUEL_PAIR_MIN with one side up DUEL_PAIR_NET_LAMPORTS on the other, or two from the same network
  // with any money moved, the account ahead is held (no withdrawals, duels or pot entries until a person looks) and the
  // operator is told who, how many duels, how much moved and how many of the losses went out at the first ring.
  async function duelPair(t, a, ua, b, ub) {
    if (ua.address === ub.address) return;
    const key = [ua.address, ub.address].sort().join(':');
    const open = await t.q(`select 1 from reviews where kind = 'duel-pair' and ref = $1 and status = 'open' limit 1`, [key]);
    if (open.rowCount) return; // already waiting for a person
    const cleared = (await t.q(`select max(resolved_at) as at from reviews where kind = 'duel-pair' and ref = $1 and status = 'resolved'`, [key])).rows[0].at;
    const from = Math.max(Date.now() - CFG.duelPairDays * 86_400_000, cleared ? new Date(cleared).getTime() + 1 : 0);
    // this duel isn't written yet (its runs still read as playing or matched), so it's added below
    const rows = (await t.q(`select r.bet, coalesce((r.doc->>'payout')::bigint, 0) as payout, coalesce((r.doc->'flight'->>'rings')::int, 0) as rings,
        coalesce((o.doc->'flight'->>'rings')::int, 0) as orings, coalesce((o.doc->>'payout')::bigint, 0) as opayout, r.doc->>'net' as net, o.doc->>'net' as onet, r.doc->>'net48' as net48, o.doc->>'net48' as onet48
      from runs r join runs o on o.id = (r.doc->>'rival')::uuid
      where r.kind = 'duel' and r.address = $1 and o.address = $2 and r.status in ('won', 'lost', 'draw') and (r.doc->>'settledAt')::bigint >= $3`, [ua.address, ub.address, from])).rows
      .map((x) => ({ bet: Number(x.bet), payout: Number(x.payout), opayout: Number(x.opayout), rings: x.rings, orings: x.orings, same: (!!x.net && x.net === x.onet) || (!!x.net48 && x.net48 === x.onet48) }));
    rows.push({ bet: a.bet, payout: a.payout || 0, opayout: b.payout || 0, rings: a.flight.rings, orings: b.flight.rings, same: (!!a.net && a.net === b.net) || (!!a.net48 && a.net48 === b.net48) });
    // what each account won from the duels, net of its own stakes (both lose the rake, so two who trade wins both end down)
    const n = rows.length, netA = rows.reduce((s, x) => s + x.payout - x.bet, 0), netB = rows.reduce((s, x) => s + x.opayout - x.bet, 0);
    const aUp = netA >= netB, gain = Math.max(netA, netB), same = rows.some((x) => x.same);
    if (!((n >= CFG.duelPairMin && gain >= CFG.duelPairNet) || (same && n >= 2 && gain > 0))) return;
    const [up, down] = aUp ? [ua, ub] : [ub, ua];
    // the losing side's flights that went out at the first ring (rows are from ua's side)
    const firstRing = rows.filter((x) => aUp ? x.orings === 0 && x.payout > x.opayout : x.rings === 0 && x.payout < x.opayout).length;
    const net = gain;
    const details = { with: down.address, duels: n, movedLamports: gain, wentOutAtFirstRing: firstRing, sameNetwork: same, sinceDays: CFG.duelPairDays };
    await t.addReview('duel-pair', up.address, key, details);
    await hold(t, up, 'duels with one account', { ref: key, ...details });
    t.afterCommit(() => log.alert('duel-pair-' + key, `Accounts ${up.address} and ${down.address} have settled ${n} duels against each other${same ? ' from the same network' : ''}, and ${up.address} is up ${solText(net)} SOL from these duels (${firstRing} of the losing flights went out at the first ring). That can be one person passing SOL from one account to another. ${up.address} is held: look at both accounts (admin money and reviews), then release it or keep it held.`, { level: 'error', everyMs: 0 }));
  }
  // Many wallets each losing a little to one (launch prep round 128, from security round 398): the pair check above looks
  // at two accounts at a time (DUEL_PAIR_MIN duels, DUEL_PAIR_NET_LAMPORTS), so feeders each giving a winner two duels
  // of 1 SOL slip under it, and a winner with 75 results behind it withdrew 9.9 SOL with no review. So the winner's duels
  // since DUEL_PAIR_DAYS ago (or since an operator last cleared it) are summed over its rivals: once it is up
  // DUEL_FANIN_LAMPORTS from feeders, two or more, and that is most of what it won in duels, it is held.
  // A feeder is a rival that went out at the first ring, or (launch prep round 131, from security round 421: feeders that
  // fly one ring and stop dodged a ring count, and so would any number of rings) one that, in the window, lost most of
  // its duel money to this winner and lost less to the house than in duels (rounds 471 and 486): an account that only exists to lose to
  // one other. Honest rivals rarely go out at the first ring (bots: novices 8%, average 1.5%, good players never), and an
  // honest weak player spreads its losses over its rivals or plays the game itself; a strong duelist who mostly beats
  // accounts that only duel, and lose mostly to them, does wait for a person (a launch setting, DUEL_FANIN_LAMPORTS).
  // Only the winner's latest 500 wins in the window are read, and only its 40 best-paying rivals looked into (security
  // round 433: reading every win took 346 ms at 50,000 won duels, inside the hand-in): a scheme hidden among more honest
  // wins than that is less than half of what the winner won, which the check needs anyway.
  const FANIN_WINS = 500, FANIN_RIVALS = 40;
  // a rival's money in the window: its duel stakes, what it lost on them and how many duels it settled, summed in the
  // database with the run's doc (1 to 2.5 KB) read only for its duels (security round 465: reading 2,000 whole rows for
  // each of 40 rivals took 1.2 s of a hand-in), and what it lost to the house (lostElsewhere, rounds 471 and 486)
  async function moneyOf(t, address, from) {
    const r = (await t.q(`select coalesce(sum(bet), 0)::bigint as dstake, coalesce(sum(bet - coalesce((doc->>'payout')::bigint, 0)), 0)::bigint as dnet, count(*)::int as duels
      from (select bet, doc from runs where address = $1 and kind = 'duel' and status in ('won', 'lost', 'draw') and created_at >= to_timestamp($2 / 1000.0) order by created_at desc limit 2000) x`, [address, from])).rows[0];
    const otherLost = (await lostElsewhere(t, [address], from, 'duel')).get(address) || 0;
    return { dstake: Number(r.dstake), dnet: Number(r.dnet), duels: r.duels, otherLost };
  }
  async function duelFanIn(t, run, u, other) {
    const ref = 'fan-in:' + u.address;
    if ((await t.q(`select 1 from reviews where kind = 'duel-fan-in' and ref = $1 and status = 'open' limit 1`, [ref])).rowCount) return;
    const cleared = (await t.q(`select max(resolved_at) as at from reviews where kind = 'duel-fan-in' and ref = $1 and status = 'resolved'`, [ref])).rows[0].at;
    const from = Math.max(Date.now() - CFG.duelPairDays * 86_400_000, cleared ? new Date(cleared).getTime() + 1 : 0);
    // this duel isn't written yet (its runs still read as playing or matched), so it's added below
    const rows = (await t.q(`select r.bet, coalesce((r.doc->>'payout')::bigint, 0) as payout, coalesce((o.doc->'flight'->>'rings')::int, 0) as orings, o.address as rival
      from (select bet, doc from runs where address = $1 and kind = 'duel' and status = 'won' and created_at >= to_timestamp($2 / 1000.0) order by created_at desc limit ${FANIN_WINS}) r
      join runs o on o.id = (r.doc->>'rival')::uuid
      where (r.doc->>'settledAt')::bigint >= $2`, [u.address, from])).rows
      .map((x) => ({ gain: Number(x.payout) - Number(x.bet), first: x.orings === 0, rival: x.rival }));
    rows.push({ gain: (run.payout || 0) - run.bet, first: other.flight.rings === 0, rival: other.address });
    const won = rows.reduce((n, x) => n + Math.max(0, x.gain), 0);
    if (won < CFG.duelFanInNet) return; // nothing to look at yet: the cheap case for nearly every win
    // past that, the rivals are looked into each time the window's winnings pass another quarter of DUEL_FANIN_LAMPORTS
    // (security round 465: on every win it cost up to 1.2 s of the hand-in for a big winner with busy rivals); a scheme
    // has to keep winning to matter, so it reaches the next step within a quarter of the limit
    const step = CFG.duelFanInNet / 4, before = won - Math.max(0, (run.payout || 0) - run.bet);
    if (Math.floor(won / step) <= Math.floor(before / step)) return;
    const by = new Map();
    for (const x of rows) if (x.gain > 0) { const r = by.get(x.rival) || { gain: 0, duels: 0, first: 0 }; r.gain += x.gain; r.duels++; if (x.first) r.first++; by.set(x.rival, r); }
    let fed = 0, rivals = 0, duels = 0, firstRing = 0, byHabit = 0;
    for (const [addr, r] of [...by].sort((x, y) => y[1].gain - x[1].gain).slice(0, FANIN_RIVALS)) {
      let feeder = r.first > 0 && r.first * 2 >= r.duels;
      if (!feeder) {
        const m = await moneyOf(t, addr, from);
        // most of its duel losses went to this winner (a win here pays 0.8 of the stake it lost), and it lost less to
        // the house than in duels (security rounds 471 and 486: lost, not bet, and only to the house)
        // and (launch prep round 135, from security round 468) lost at least 60% of all the duels it settled to this
        // winner: in a closed beta of 4 to 6 regular duelists each weak player's losses mostly go to the best one, who was
        // held every week; there they are spread over the field (about a third to the best), where a feeder's go to one
        // Or (security round 470) it lost nearly all it staked in duels (0.8 of it) and this winner took a fifth or more
        // of that: feeders split between two winners gave neither most of their losses or duels, and each winner took 8
        // SOL unreviewed. Honest weak players win enough against each other to stay under 0.8 (sim: no holds in fields of
        // 3 to 12 players, novice to pro, with both rules)
        feeder = m.dnet > 0 && m.otherLost < m.dnet && ((r.gain >= 0.5 * m.dnet && r.duels >= 0.6 * m.duels) || (m.dnet >= 0.8 * m.dstake && r.gain >= 0.2 * m.dnet));
        if (feeder) byHabit++;
      } else firstRing++;
      if (feeder) { fed += r.gain; rivals++; duels += r.duels; }
    }
    if (!(fed >= CFG.duelFanInNet && rivals >= 2 && fed * 2 >= won)) return;
    const details = { rivals, duels, fedLamports: fed, wonLamports: won, outAtFirstRing: firstRing, onlyLosingToIt: byHabit, sinceDays: CFG.duelPairDays };
    await t.addReview('duel-fan-in', u.address, ref, details);
    await hold(t, u, 'duel wins fed by many accounts', { ref, ...details });
    t.afterCommit(() => log.alert('duel-fan-in-' + u.address, `${u.address} is up ${solText(fed)} SOL from ${duels} duels against ${rivals} rivals that went out at the first ring or lost most of their duel money to it while hardly playing anything else (of ${solText(won)} SOL it won in duels in ${CFG.duelPairDays} days). That can be one person passing SOL from many accounts to one. It is held: look at the account and its rivals (admin money and reviews), then release it or keep it held.`, { level: 'error', everyMs: 0 }));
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
    fresh(req);
    await pausedPlay();
    return tx(async (t) => {
      const u = await auth(t, req);
      await needTerms(u, t);
      if (await t.openRun(u.address)) throw bad(OPEN_TEXT);
      if (u.flagged) throw bad('Duels aren’t available on this account');
      // a hold keeps money in the account until a person has looked: losing a duel or a pot entry on purpose would
      // pass it to another player
      if (u.hold) throw bad('Duels aren’t available while your account is waiting for a quick review');
      if (u.balance < stake) throw bad('Not enough balance for that stake');
      await youngStake(t, u, stake);
      // the oldest mark at this stake from another wallet, if there is one (skipping any that another player is taking
      // right now, and any from a wallet on the blocked wallets list: its stake must never pass to another player)
      // (and never a mark flown under other rules: its course isn't the one this release builds from its seed, nor one
      // from an account held, limited or closed to play since it was flown: it goes back to its owner)
      // The mark's account row is share-locked with the mark, skipping one that another transaction holds (round 345): a
      // hold being set right now locks that row, and without this the start waited on it and then took the mark its
      // snapshot had read as clear. Skipping, not waiting, also keeps two players who take each other's marks at the same
      // moment from waiting on each other's rows.
      const m = await t.q(`select runs.id from runs join users o on o.address = runs.address where runs.kind = 'duel' and runs.status = 'waiting'
        and runs.address <> $1 and runs.bet = $2 and not (runs.address = any($3::text[])) and coalesce(runs.doc->>'rules', $4) = $4
        and jsonb_typeof(o.hold) is distinct from 'object' and jsonb_typeof(o.flagged) is distinct from 'object' and not ${closedSql(5)}
        order by runs.created_at limit 1 for update of runs skip locked for share of o skip locked`, [u.address, stake, screen.list(), RULES, Date.now()]);
      const mark = m.rows.length ? await t.run(m.rows[0].id) : null;
      const fee = stake;
      if (!mark) {
        const w = await t.q(`select count(*)::int as n from runs where address = $1 and kind = 'duel' and status in ('waiting', 'matched')`, [u.address]);
        if (w.rows[0].n >= DUEL_MARKS) throw bad(`You have ${DUEL_MARKS} marks waiting for a rival. Come back when one has been taken on.`);
      }
      const runId = crypto.randomUUID(); // the ledger line names the run it paid for
      await t.credit(u, -fee, 'duel_entry', runId);
      const run = {
        id: runId, address: u.address, kind: 'duel', di: 0, bet: fee, exposure: fee, mark: mark ? mark.id : null,
        // a rival flies the mark's own course, so the seeds are the mark's
        serverSeed: mark ? mark.serverSeed : takeSeed(u, req), clientSeed: mark ? mark.clientSeed : clientSeed, nonce: mark ? mark.nonce : u.nonce++,
        level: 1, total: 1, status: 'playing', levels: [], createdAt: Date.now(), levelStartedAt: Date.now(), levelMono: clock.mark(), updatedAt: Date.now(),
        net: netLimitOn() ? netOf(req) : null, // the network it came from (a keyed hash), for the duel pair check
        // and its IPv6 /48 (security round 635: one free tunnel /48 is 65,536 /64s, so two accounts on it never shared a net)
        net48: netLimitOn() && net48Key(req.ip) ? hmacHex(TOKEN_SECRET, 'net48:' + net48Key(req.ip)).slice(0, 24) : null,
        onet: netOf(req) // the network it was posted from, always: a sign-out everywhere from another network notes it (round 429)
      };
      if (mark) { mark.status = 'matched'; mark.takenBy = run.id; }
      await t.insertRun(stamp(run));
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
      const rk = replyKey('duel', req.body), again = replayed(run, rk, u);
      if (again) return again;
      return remember(run, rk, await (async () => {
        if (run.status !== 'playing') throw bad('This duel is already over');
        if (staleRules(run)) { // begun under other rules: called off, and a mark it was racing goes back to its owner too
          for (const x of [run, run.mark ? await t.run(run.mark) : null]) {
            if (!x || (x !== run && x.status !== 'matched')) continue;
            const ux = x === run ? u : await t.user(x.address);
            await t.credit(ux, x.bet, 'duel_refund', x.id);
            Object.assign(x, { status: 'refunded', exposure: 0, payout: x.bet, total: 1, settledAt: Date.now(), endedAt: x.endedAt || Date.now(), voidReason: 'game updated' });
            if (x.flight) duelDay(ux).last = { status: 'refunded', you: { rings: x.flight.rings, score: x.flight.score }, rival: null, payoutLamports: x.bet, t: Date.now() };
          }
          return { __refuse: STALE_TEXT('duel', 'Your stake was returned.') };
        }
        const def = duelDef(run);
        if (!E.validTaps(taps, def.maxTicks)) throw bad('Invalid tap data');
        if (stop != null && !(Number.isInteger(stop) && stop > 0 && stop <= def.maxTicks)) throw bad('Invalid tap data');
        await t.putTaps(run.id, 1, packTaps(taps), run.mark && stop != null ? stop : null);
        // a player already past a rival who's out stops there; a mark is always flown to its end
        let f = DU.fly(def, taps, run.mark && stop != null ? stop : null);
        const wasOut = !!(u.hold || u.flagged); // before this flight's own checks (round 452)
        const tb = badTiming(f.ticks * E.DT * 1000, run);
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
      })());
    }).then((out) => { if (out.__refuse) throw bad(out.__refuse); return out; });
  }));
  if (CFG.devEndpoints) app.post('/api/dev/runs/sweep', wrap(async () => { await sweepRuns(); return { ok: true }; })); // tests: close abandoned runs now
  if (CFG.devEndpoints) app.post('/api/dev/duel/sweep', wrap(async () => { await sweepDuels(); return { ok: true }; })); // tests: refund old marks now
  // marks nobody took on: the entry goes back in full
  async function sweepDuels() {
    // and a mark from a wallet on the blocked wallets list straight away (nobody may take it on; its entry stays frozen in its account)
    // and a mark flown under other rules (an update changed the courses or the physics): nobody can race it fairly now
    // and a mark from an account closed to play (self-exclusion) or held for review: its entry goes back to it straight away
    const r = await db.pool.query(`select id, address from runs where kind = 'duel' and status = 'waiting' and ((doc->>'endedAt')::bigint < $1 or address = any($2::text[]) or coalesce(doc->>'rules', $3) <> $3 or ${closedSql(4)}) limit 200`, [Date.now() - CFG.duelWaitMs, screen.list(), RULES, Date.now()]);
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

  // Replay a run, special attempt, pot attempt or duel flight from its kept taps (migration 12), for the operator
  // (admin /runs/:id): what each level does on this code against what was recorded and paid. A complaint ("my run was
  // voided", "it paid less than it showed") is checked from the seeds and the taps alone, as a player could.
  async function verifyRun(t, run) {
    const kind = run.kind || 'run', rows = await t.runTaps(run.id);
    const out = { kind, engine: run.ev == null ? null : run.ev, levels: [], problems: [], consistent: true };
    if (run.ev != null && run.ev !== E.VERSION) { out.problems.push(`Played on engine v${run.ev}; this server runs v${E.VERSION}. Replay it on a release with v${run.ev}.`); out.consistent = null; return out; }
    if (staleRules(run) && !(run.status === 'refunded' && !run.levels.length)) { out.problems.push(`Played under rules ${run.rules}; this server runs ${RULES} (the physics, paytable or courses changed). Replay it on the release it was played on.`); out.consistent = null; return out; }
    if (kind === 'run' && run.pt != null && run.pt !== PT_SIG) { out.problems.push('Played on another paytable than this server has. Replay it on the release it was played on.'); out.consistent = null; return out; }
    if (run.ev == null) out.problems.push('Played before runs kept their engine version: replayed on this one.');
    const rec = new Map((run.levels || []).map((l) => [l.level, l]));
    let total = 1, streak = 0, last = null;
    for (const row of rows) {
      const taps = unpackTaps(row.taps), L = row.level;
      let r;
      if (kind === 'run') r = E.replay(E.generateLevel(levelSeed(run, L), run.di, L), taps);
      else if (kind === 'special') r = E.replay(SP.generate(levelSeed(run, 'special'), run.recipe, run.grade, run.rings), taps);
      else if (kind === 'pot') { const p = await t.pot(run.day); if (!p) { out.problems.push(`The pot for ${run.day} is gone.`); out.consistent = false; continue; } r = DU.fly(potCourse(p), taps); }
      else if (kind === 'duel') r = DU.fly(duelDef(run), taps, row.stop == null ? null : row.stop);
      else { out.problems.push('Unknown kind ' + kind); out.consistent = false; break; }
      const got = { outcomes: r.outcomes.join(''), result: r.result, ticks: r.ticks };
      const was = rec.get(L);
      const lv = { level: L, taps: taps.length, replayed: got, recorded: was ? { taps: was.taps, outcomes: was.outcomes, result: was.result, ticks: was.ticks } : null, handedInAt: row.created_at };
      if (was && was.result === 'void') { lv.match = was.ticks === got.ticks && was.taps === taps.length; lv.note = 'counted for nothing: ' + (run.flag || 'void'); }
      else if (was) lv.match = was.taps === taps.length && was.outcomes === got.outcomes && was.result === got.result && was.ticks === got.ticks;
      else if (run.status === 'void' && L === run.level) { lv.match = true; lv.note = 'voided when handed in: ' + (run.flag || 'void'); }
      else { lv.match = false; lv.note = 'taps kept for a level the run has no record of'; }
      if (!lv.match) { out.consistent = false; out.problems.push(`Level ${L}: the replay doesn't match what was recorded.`); }
      if (kind === 'run' && was && was.result !== 'void') { const a = E.applyLevel(PAY.PAYTABLE[run.di][L - 1], r.outcomes, total, E.DIFFS[run.di].maxWin, streak); total = a.total; streak = a.streak; }
      last = got;
      out.levels.push(lv);
    }
    for (const l of run.levels || []) if (!rows.some((x) => x.level === l.level)) { out.problems.push(`Level ${l.level} has no taps kept (played before taps were kept, or ended without any).`); out.consistent = out.consistent && null; }
    // what it should have paid, from the replay
    if (!OPEN.includes(run.status) && run.status !== 'waiting' && run.status !== 'matched' && run.status !== 'void' && rows.length) {
      let expect = null;
      if (kind === 'run') {
        expect = OVER.includes(run.status) ? Math.floor(run.bet * total) : 0;
        out.total = { recorded: run.total, replayed: total };
        if (Math.abs(total - run.total) > 1e-9) { out.consistent = false; out.problems.push('The multiplier from the replay differs from the one recorded.'); }
      } else if (kind === 'special') expect = last && last.result === 'clear' ? run.prize : 0;
      if (expect != null) {
        out.payout = { recorded: run.payout || 0, replayed: expect };
        if ((run.payout || 0) !== expect) { out.consistent = false; out.problems.push(`It paid ${solText(run.payout || 0)} SOL; the replay says ${solText(expect)} SOL.`); }
      }
    }
    return out;
  }

  // the operator's API (review queue, approvals, pauses, the allowlist, solvency)
  mountAdmin(app, { db, tx, chain, payments, cold, reserves, hot, CFG, log, wrap, HttpError, bankroll, settlePots, verifyRun, sweepDuels: () => sweepDuels(), resetPauses: () => { pauseCache.at = 0; }, publicMe, rakeView, claimAll, screen, syncScreen, jobs, backups, configWarnings, restarts: { count: recentStarts, windowMs: CFG.restartLoopMs } });

  // abandoned runs: a waiting checkpoint is cashed out for the player; an abandoned level is lost
  // a flight or level the player may still hand in on time (badTiming): its course's time, the late allowance, then 30 s
  // for the network. A special, pot or duel course runs up to 140 s, so on mainnet's widest timing settings a valid
  // hand-in can come 240 s in, past PLAYING_TIMEOUT_MS: the sweep waits for the later of the two.
  async function sweepWait(t, run) { // ms after levelStartedAt before the sweep ends a level in flight
    let ticks = E.MAX_TICKS;
    if (run.kind === 'pot') ticks = potCourse(await t.pot(run.day)).maxTicks;
    else if (run.kind === 'duel') ticks = duelDef(run).maxTicks;
    else if (run.kind === 'special') ticks = SP.generate(levelSeed(run, 'special'), run.recipe, run.grade, run.rings).maxTicks;
    const onTime = ticks * E.DT * 1000 * (1 + CFG.lateRatio) + CFG.maxLateMs + 30_000;
    return Math.max(CFG.playingTimeoutMs, onTime);
  }
  async function sweepDue(t, run) {
    return clock.elapsed(run.levelStartedAt, run.levelMono).late > await sweepWait(t, run); // a jump of the clock doesn't end a level in flight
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
    Object.assign(c, { serverUrl: '/', rules: RULES, network: CFG.network, minBet: CFG.minBet / LAMPORTS, maxBet: CFG.maxBet / LAMPORTS });
    return 'window.SOL_DUNK_CONFIG = ' + JSON.stringify(c) + ';';
  }) : null;
  const policy = html ? pagePolicy(html) : null;
  // Brotli at its best setting packs the page about 17% smaller than Caddy's gzip (about 204 KB against 247 KB),
  // close to a second sooner on a slow phone connection. Packing takes about 1.5 s, so it runs once, off the main
  // thread, at start; until it's done, and for a browser that doesn't take br, the plain page goes out and Caddy
  // gzips it. Caddy leaves a reply that already has a content-encoding alone.
  // Each form of the page is made once (launch prep round 105). Sending the page as text made Express turn the 835 KB
  // into bytes and hash them for its ETag on every request, about 4 ms of the server's one thread each: the page has no
  // rate limit, so one address asking for it a few hundred times a second, without br, held up every player's levels.
  // Now the plain bytes, the gzip and (once packed) the brotli are kept, each with its own ETag worked out once, and a
  // request only picks one. A returning browser still gets a 304 when nothing changed.
  const page = { raw: null, gzip: null, br: null };
  const etagOf = (buf, enc) => '"' + crypto.createHash('sha256').update(buf).digest('base64url').slice(0, 27) + '-' + enc + '"';
  if (html) {
    const raw = Buffer.from(html);
    page.raw = { buf: raw, tag: etagOf(raw, 'id') };
    zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } },
      (err, buf) => { if (err) log.error('page brotli failed', { err }); else page.br = { buf, tag: etagOf(buf, 'br') }; });
    zlib.gzip(raw, { level: 9 }, (err, buf) => { if (err) log.error('page gzip failed', { err }); else page.gzip = { buf, tag: etagOf(buf, 'gz') }; });
  }
  app.get('/', (req, res) => {
    if (!html) return res.status(404).send('Build the game first: SERVER_URL=/ node build.cjs');
    const c = countryOf(CFG, req);
    if ((c && CFG.blockedCountries.includes(c)) || (!c && CFG.geoRequired)) return res.status(451).type('text/plain').send('SOL DUNK isn’t available where you are.');
    if (CFG.csp === 'on') res.set('content-security-policy', policy);
    else if (CFG.csp === 'report-only') res.set('content-security-policy-report-only', policy);
    res.set('cache-control', 'no-cache').vary('accept-encoding').type('html');
    const enc = page.br && req.acceptsEncodings('br') === 'br' ? 'br' : page.gzip && req.acceptsEncodings('gzip') === 'gzip' ? 'gzip' : null;
    const f = enc ? page[enc] : page.raw;
    if (enc) res.set('content-encoding', enc);
    res.set('etag', f.tag).send(f.buf); // with the ETag set, Express neither hashes the page nor skips the 304 check
  });
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  // malformed JSON and other errors from the parsers
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    // a parser error (it carries a type: request.aborted, entity.parse.failed, entity.too.large...) is the client's, never
    // the database's: a body the client stopped sending fails with ECONNABORTED, a code the database check counts as a
    // lost connection, so anyone could hang up on ten half-sent bodies and set off the database alert (security round 188)
    if (!err.type && dbAnswer(req, res, err)) return;
    const status = err.status || err.statusCode || 500;
    if (status >= 500) log.error('unhandled', { err, p: logPath(req) });
    res.status(status).json({ error: status >= 500 ? 'Server error' : 'Bad request' });
  });

  // ---------------------------------------------------------------- background work
  const every = (ms, name, fn) => jobs.every(ms, name, fn);
  // ---- the books, watched. Alerts only: the operator decides what to do (top up, pause, look into it).
  // Reserves under what's owed means not every player could be paid at once: new bets are already refused (no free
  // bankroll), but withdrawals still go, first come first served.
  // the blocked wallets list, re-read; any account on it that holds SOL or has a withdrawal on its way is named to the
  // operator once (it can't sign in, and its withdrawals are held, but the money is still on the books)
  // the blocked wallets file, read against the last good list kept in the database (lib/screen.mjs): a broken update
  // or a restart with one can't drop wallets off the list without the operator's accept
  async function syncScreen() {
    if (!CFG.blockedWalletsFile) return screen.reload();
    const [saved, acc] = await tx(async (t) => [await t.setting('blockedWalletsGood', null), await t.setting('blockedWalletsAccept', null)]);
    const opts = { accept: acc && acc.sha || null };
    const r = (saved && saved.list && screen.seed(saved.list, opts)) || screen.reload(opts);
    if (r.good && (!saved || saved.sha !== r.sha)) await tx((t) => t.putSetting('blockedWalletsGood', { list: screen.good(), sha: r.sha, at: new Date().toISOString() }));
    // an accept is for that one file: once another is taken, the same broken file coming back is held again
    if (r.good && acc && acc.sha && acc.sha !== r.sha) await tx((t) => t.putSetting('blockedWalletsAccept', null));
    return r;
  }
  async function screenAccounts() {
    await syncScreen();
    if (!screen.size) return;
    await sweepDuels(); // a blocked wallet's waiting marks go back to its (frozen) account
    const hit = (await db.pool.query(`select u.address, u.balance,
        (select coalesce(sum(lamports), 0) from withdrawals w where w.address = u.address and w.status in ('review', 'queued', 'sending'))::bigint as out
      from users u where u.address = any($1::text[])`, [screen.list()])).rows.filter((r) => Number(r.balance) > 0 || Number(r.out) > 0);
    for (const r of hit) {
      log.alert('blocked-account-' + r.address, `An account on the blocked wallets list holds ${solText(Number(r.balance))} SOL${Number(r.out) ? ` with ${solText(Number(r.out))} SOL of withdrawals waiting` : ''} (${r.address}). It can't sign in and its withdrawals are held. Don't pay it out or send it back before taking legal advice.`, { level: 'error', everyMs: 24 * 60 * 60 * 1000 });
    }
  }
  // the house losing fast in play pauses play by itself: an exploit or a payout bug would otherwise run until someone
  // read an alert, and every SOL it paid would be owed. Runs, specials and rewards only (duels and the pot are players
  // against each other, and a pot paid out at midnight would look like a loss of all of it).
  const HOUSE_KINDS = ['bet', 'payout', 'special_entry', 'special_prize', 'mission', 'trophy', 'rakeback'];
  const RUN_SPAN_MS = E.LEVELS * (CFG.playingTimeoutMs + CFG.checkpointTimeoutMs) + 15 * 60_000; // the longest a run can stay open
  async function watchHouseLoss(b) {
    const reserves = Number(b.reserves.total);
    if (!(reserves > 0) || (!CFG.houseLossHourShare && !CFG.houseLossDayShare)) return;
    const from = Number((await tx((t) => t.setting('houseLossFrom', {}))).at) || 0;
    // A run's stake comes back with its payout, and a run can stay open past an hour (every cleared level is a checkpoint,
    // held up to CHECKPOINT_TIMEOUT_MS): a stake placed before the window whose payout lands in it is counted with it
    // (security round 499: ten 0.5 SOL runs kept open 65 minutes and cashed out for their stakes read as 5 SOL lost and
    // paused play for everyone, at no cost)
    const lost = async (ms) => {
      const since = new Date(Math.max(Date.now() - ms, from));
      const r = (await db.pool.query(`select coalesce(sum(delta), 0)::bigint as s from ledger where created_at > $1 and kind = any($2::text[])`, [since, HOUSE_KINDS])).rows[0];
      // a run lasts at most RUN_SPAN_MS (every level and checkpoint held to its timeout, and some slack), so only payouts
      // that soon after the window's start can have a stake before it, and only that far back: the look reads minutes of
      // the ledger, not a day of it (security round 501: at a million ledger rows a day it added 80 ms a minute)
      const early = (await db.pool.query(`select coalesce(sum(delta), 0)::bigint as s from ledger where created_at <= $1 and created_at > $1::timestamptz - make_interval(secs => $2)
        and kind in ('bet', 'special_entry') and ref in (select ref from ledger where created_at > $1 and created_at <= $1::timestamptz + make_interval(secs => $2) and kind in ('payout', 'special_prize') and ref is not null)`, [since, RUN_SPAN_MS / 1000])).rows[0];
      return Number(r.s) + Number(early.s);
    };
    const hour = await lost(3_600_000), day = await lost(86_400_000);
    // a share of the house's own SOL, not of everything it holds (security round 763): players' balances are in the
    // reserves too, so players who deposit a lot raised the line, and with 1,000 SOL of theirs beside 20 SOL of the
    // house's own the hour's line was 204 SOL, past all the house had. What the house had when the window began is about
    // what is free now plus what it lost since (a loss is owed to the winner, so it left the free part); it is never
    // counted above all the reserves.
    const own = (lost) => Math.min(reserves, Math.max(0, Number(b.free) + lost));
    const line = (share, lost) => Math.max(CFG.houseLossMinLamports, Math.floor(share * own(lost)));
    const over = [];
    if (CFG.houseLossHourShare && hour >= line(CFG.houseLossHourShare, hour)) over.push(`${solText(hour)} SOL in the last hour (the line is ${solText(line(CFG.houseLossHourShare, hour))} SOL)`);
    if (CFG.houseLossDayShare && day >= line(CFG.houseLossDayShare, day)) over.push(`${solText(day)} SOL in the last 24 hours (the line is ${solText(line(CFG.houseLossDayShare, day))} SOL)`);
    if (!over.length) {
      if (CFG.houseLossHourShare && hour >= line(CFG.houseLossHourShare, hour) / 2) log.alert('house-loss-half', `The house is down ${solText(hour)} SOL in play in the last hour, half the line where play pauses itself (${solText(line(CFG.houseLossHourShare, hour))} SOL). Look at the biggest wins (npm run admin -- report).`, { everyMs: 30 * 60 * 1000 });
      return;
    }
    if (await isPaused('play')) return;
    await tx(async (t) => {
      const cur = await t.setting('pause', {});
      if (cur.play) return;
      await t.putSetting('pause', { ...cur, play: true, playWhy: 'house-loss' }); // turning it back on takes two admins (lib/admin.mjs /pause)
      await t.audit('server', 'pause.house-loss', null, { hour, day, reserves });
    });
    pauseCache.at = 0;
    log.alert('house-loss', `Play paused itself: the house lost ${over.join(' and ')}, against ${solText(own(hour))} SOL of the house's own (${solText(reserves)} SOL of reserves, players' balances included). Balances, deposits and withdrawals carry on. Look at the biggest wins and any account that is far ahead (npm run admin -- report, reviews), then turn play back on: npm run admin -- resume play`, { level: 'error', everyMs: 0 });
  }
  async function watchBooks() {
    // first, and on its own: it reads only the database, so a network that isn't answering (the bankroll reading below
    // throws) mustn't stop it, nor anything after it (security round 752)
    await watchAddOnly().catch((e) => log.warn('add-only check failed', { err: e }));
    const b = await bankroll({ fresh: true });
    if (b.free < 0) {
      log.alert('solvency', `Reserves (${solText(b.reserves.total)} SOL) are below what players are owed (${solText(b.owed.total)} SOL): short by ${solText(-b.free)} SOL. New bets are refused. Top up the cold wallet, or pause withdrawals while you look into it.`, { level: 'error', everyMs: 30 * 60 * 1000 });
    }
    // the running total of what's owed (updated by a trigger on every account change) must equal a full count
    const [a, c] = await tx(async (t) => [await t.owed(), await t.owedScan()], { slow: true });
    if (['balances', 'rakeback', 'missions', 'trophies'].some((k) => a[k] !== c[k])) {
      log.alert('owed-drift', `The running total of what's owed (${solText(a.balances)} SOL in balances) doesn't match a full count (${solText(c.balances)} SOL). Bets are sized from it: pause play and run ledger-check.`, { level: 'error', everyMs: 60 * 60 * 1000 });
    }
    await watchHouseLoss(b);
  }
  // the ledger and the audit log refuse changes and removals (migration 16, security round 624), but the app's role owns
  // them and could switch a trigger off: say so at once, since nothing the server does needs that
  // what migration 16 put in: each trigger's function, its body, and when it fires (before update or delete, for each
  // row; before truncate). The owner can change any of them without switching a trigger off: replace the function with
  // one that lets the change through, or point a trigger of the same name at another function (security round 749)
  const ADD_ONLY_BODY = "begin raise exception 'the % is add-only: rows are never changed or removed (security round 624)', tg_table_name using errcode = '42501'; end";
  const ADD_ONLY = { ledger_add_only: ['ledger', 27], ledger_no_truncate: ['ledger', 34], audit_add_only: ['audit', 27], audit_no_truncate: ['audit', 34] };
  async function watchAddOnly() {
    const r = (await db.pool.query(`select c.relname, t.tgname, t.tgenabled, t.tgtype, p.proname, p.pronamespace = 'public'::regnamespace as pub, p.prosrc
      from pg_class c left join pg_trigger t on t.tgrelid = c.oid and t.tgname in ('ledger_add_only', 'ledger_no_truncate', 'audit_add_only', 'audit_no_truncate')
      left join pg_proc p on p.oid = t.tgfoid
      where c.relname in ('ledger', 'audit') and c.relkind = 'r' and c.relnamespace = 'public'::regnamespace`)).rows;
    // 'O' and 'A' fire in an ordinary session; 'D' is off, and 'R' (ENABLE REPLICA TRIGGER) fires only for replication,
    // so it is off for every statement the app runs too (security round 747)
    const flat = (x) => String(x || '').replace(/\s+/g, ' ').trim();
    const on = new Set(r.filter((x) => x.tgname && (x.tgenabled === 'O' || x.tgenabled === 'A') && ADD_ONLY[x.tgname][0] === x.relname && Number(x.tgtype) === ADD_ONLY[x.tgname][1]
      && x.proname === 'soldunk_add_only' && x.pub && flat(x.prosrc) === ADD_ONLY_BODY).map((x) => x.tgname));
    const off = Object.keys(ADD_ONLY).filter((n) => !on.has(n));
    if (off.length) log.alert('add-only-off', `The ledger's or audit log's add-only guard is off, missing or changed (${off.join(', ')}). Nothing the server does touches it: someone with the database's app role did. Check the audit log and the ledger (ledger-check), then put it back as migration 16 made it (the soldunk_add_only function and its four triggers, enabled).`, { level: 'error', everyMs: 60 * 60 * 1000 });
  }
  // every balance against the sum of its ledger lines: a mismatch means a balance changed without a ledger line
  async function watchLedger() {
    const r = (await db.slowQuery(`select u.address from users u left join (select address, sum(delta) as sum from ledger group by address) l on l.address = u.address
      where u.balance <> coalesce(l.sum, 0) limit 5`)).rows;
    if (r.length) log.alert('ledger-mismatch', `${r.length === 5 ? '5 or more balances' : r.length + ' balance(s)'} don't match their ledger (${r.map((x) => x.address).join(', ')}). Pause play and withdrawals, then run ledger-check.`, { level: 'error', everyMs: 60 * 60 * 1000 });
  }
  function startBackground() {
    every(CFG.booksCheckMs, 'books check', watchBooks);
    every(CFG.ledgerCheckMs, 'ledger check', watchLedger);
    every(CFG.blockedWalletsReloadMs, 'blocked wallets', screenAccounts);
    screenAccounts().catch((e) => log.error('blocked wallets failed', { err: e }));
    every(5_000, 'alive', () => tx((t) => t.putSetting('alive', Date.now())));
    every(SWEEP_MS, 'run sweep', sweepRuns);
    every(60_000, 'duel sweep', sweepDuels);
    every(10_000, 'owed total', () => tx((t) => t.compactOwed()));
    every(60_000, 'pot settlement', settlePots);
    every(60_000, 'new accounts day', () => noteNewDay({ late: true }));
    clock.watch();
    if (!CFG.mock) every(10 * 60_000, 'clock check', checkClock);
    payments.start();
    if (CFG.heartbeatUrl) every(CFG.heartbeatMs, 'heartbeat', heartbeat);
    every(CFG.backupCheckMs, 'backups and disk', backups.check);
    // one line on the alert channel at every start (on by default on mainnet), so a webhook that doesn't work shows at the
    // deploy, not at the first withdrawal hold, and a restart nobody planned is seen
    // A crash loop: said when the count first reaches RESTART_LOOP_ALERT and again each time it doubles, whatever
    // ALERT_ON_START says. While it lasts the started line and the config warnings stay off the channel (the first starts
    // already posted them), so the loop doesn't bury it in its own noise.
    const looping = CFG.restartLoopAlert > 0 && recentStarts >= CFG.restartLoopAlert;
    if (looping) {
      let at = CFG.restartLoopAlert;
      while (at < recentStarts) at *= 2;
      const mins = Math.round(CFG.restartLoopMs / 60_000);
      if (at === recentStarts) log.alert('restart-loop', `The server has started ${recentStarts} times in the last ${mins} minute${mins === 1 ? '' : 's'}: it may be crashing and being started again. Read the error before each stop in the server's log (docker compose logs app), and pause play and withdrawals until it stays up.`, { level: 'error', everyMs: 0 });
    }
    if (!looping && CFG.alertOnStart && CFG.alertWebhook) log.alert('started', `Server started (engine v${E.VERSION}, house ${chain.address}). Alerts reach this channel.`, { level: 'info', everyMs: 0 });
    // The config check's warnings (a protection off, a check set far past its default, a backup or alert not set up) were
    // only log lines at the start, and the start's lines scroll away: nobody had to see them before real SOL moved.
    // Now every start with warnings says so on the alert channel, each one listed, and the overview keeps them
    // (launch prep round 91). On mainnet it's an error, so it isn't filtered out with the info lines.
    // While it loops, a warning the last starts already posted stays off the channel, but one they didn't is still said:
    // three deploys in ten minutes count as a loop, so a setting changed on the third (a protection turned off) went
    // unsaid (security round 180). The warnings last posted are kept in the database to tell which are new.
    tx(async (t) => {
      const was = await t.setting('warnedConfig', []);
      const fresh = looping ? configWarnings.filter((w) => !(Array.isArray(was) && was.includes(w))) : configWarnings;
      await t.putSetting('warnedConfig', configWarnings.slice(0, 100));
      return fresh;
    }).catch((e) => { log.error('config warnings record failed', { err: e }); return configWarnings; })
      .then((fresh) => postConfigWarnings(fresh, looping));
  }
  function postConfigWarnings(list, looping) {
    if (list.length) {
      const configWarnings = list, n = list.length;
      // in parts, so no part passes what a Discord webhook takes (ALERT_MAX)
      const head = (i, of) => `The server started with ${n}${looping ? ' new' : ''} setting${n === 1 ? '' : 's'} to look at before real SOL moves${of > 1 ? ` (part ${i} of ${of})` : ''}; the admin overview lists them too (configWarnings): `;
      alertParts(head, configWarnings.map((w, i) => `${i + 1}. ${w}`)).forEach((t, i) => log.alert(`config-warnings-${i + 1}`, t, { level: CFG.mainnet ? 'error' : 'warn', everyMs: 0 }));
    }
  }
  // the heartbeat: tell the uptime monitor all is well, only when it is. Holding the ping back is the alarm: the monitor
  // raises it when pings stop, which also covers a server that crashed or froze and so can't send an alert of its own.
  async function heartbeat() {
    const h = jobs.health();
    const bad = h.bad.filter((b) => b.name !== 'heartbeat');
    // alerts that keep failing to arrive (a mistyped, revoked or down webhook): nobody would hear about anything else, so
    // the monitor has to. Held until one gets through (admin alert-test sends one).
    const a = log.alerts;
    if (CFG.alertWebhook && a && a.failRow >= CFG.alertFailHold) {
      log.error('alerts are not arriving: the heartbeat is held back', { failRow: a.failRow, lastStatus: a.lastStatus, lastOk: a.lastOk || null });
      return;
    }
    if (bad.length) {
      log.alert('jobs-unwell', `Background work isn't finishing: ${bad.map((b) => b.name + ' (' + b.why + ')').join(', ')}. The heartbeat is held back, so your uptime monitor will raise it too. Look at the server's logs.`, { level: 'error', everyMs: 30 * 60 * 1000 });
      return;
    }
    await db.pool.query('select 1');
    const r = await fetch(CFG.heartbeatUrl, { method: 'GET', signal: AbortSignal.timeout(10_000) }).catch((e) => { throw new Error('heartbeat ping failed: ' + scrub(e.message)); });
    if (!r.ok) throw new Error('heartbeat ping answered ' + r.status);
  }
  // stop the background jobs, wait up to waitMs for a round already running to finish, then close the database. Answers
  // the names of jobs still running when the wait ran out (their work was cut off).
  async function close(waitMs = 5000) {
    jobs.stop(); clock.stop(); metrics.stop();
    payments.stop();
    const busy = await jobs.idle(waitMs);
    await db.close();
    await lock.release(); // last: the next server's migrations wait for it
    if (devPg) await devPg.stop();
    return busy;
  }
  // the blocked wallets list against the last good one in the database before the first request (a restart with a
  // broken file keeps screening the old list)
  await syncScreen().catch((e) => log.error('blocked wallets failed', { err: e }));
  return { app, db, chain, payments, close, drain, startBackground, settlePots, sweepRuns, sweepDuels };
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
    if (n.warning) { log.warn('network: ' + n.warning); warnings.push('network: ' + n.warning); }
    if (n.error) { log.error('config: ' + n.error); log.error('refusing to start: fix the settings above'); process.exit(1); }
  }
  await log.initSentry();
  let shutdown = () => process.exit(1);
  let s;
  try { s = await createServer(CFG, log, { onLockTaken: () => shutdown('another server took the database'), configWarnings: warnings }); }
  catch (e) {
    if (!e.serverLock) throw e;
    log.error(e.message);
    await new Promise((r) => setTimeout(r, 200)); // the log line out first
    process.exit(1);
  }
  s.startBackground();
  // slow senders: headers must arrive within half the request time and the whole request within REQUEST_TIMEOUT_MS,
  // checked every few seconds (Node checks every 30 s by default, which would let a drip last 30 s past the limit)
  const tm = CFG.requestTimeoutMs;
  const srv = http.createServer({ requestTimeout: tm, headersTimeout: Math.min(60_000, Math.ceil(tm / 2)), connectionsCheckingInterval: Math.max(500, Math.min(5_000, Math.ceil(tm / 4))) }, s.app);
  // slow readers (launch prep round 104): once a response has been handed over, a client that stops reading it holds the
  // connection, its socket and whatever of the answer the network hasn't taken (an 835 KB page without brotli is a fresh
  // copy each time) for as long as it likes: Node never times out a write. From the moment the answer is complete, the
  // connection is closed after REQUEST_TIMEOUT_MS with nothing read; a slow phone still reading isn't idle, and once the
  // answer is out the keep-alive wait below takes over as before.
  srv.prependListener('request', (req, res) => res.once('prefinish', () => { if (res.socket && !res.writableFinished) res.socket.setTimeout(tm); }));
  let watchdog = { stop() {} };
  srv.listen(CFG.port, () => {
    // ends the process if the event loop is stuck for WATCHDOG_MS, so Docker starts it again (launch prep round 119)
    watchdog = startWatchdog(CFG, log);
    log.info(`SOL DUNK server on :${CFG.port}`, { network: CFG.mock ? 'mock' : CFG.network, rpc: CFG.mock ? null : new URL(CFG.rpc).host, house: s.chain.address, cold: CFG.coldAddress || null, access: CFG.access });
  });
  // A proxy (Caddy, a load balancer) keeps connections to the server open between requests. If the server closes an idle
  // one just as the proxy sends on it, that request fails with a reset (a 502 for the player). Node's 5-second default is
  // shorter than any proxy's; keep idle connections longer than the proxy does (Caddy: 2 minutes), so the proxy closes first.
  // (headersTimeout no longer has to exceed this: on Node 22 it times only a request's own headers, not the idle wait
  // before them; checked in security round 230 with a 3 s headersTimeout and a 9 s idle keep-alive connection)
  srv.keepAliveTimeout = 125_000;
  // A restart drains (createServer's drain): stop taking connections, let the requests and background rounds already
  // running finish (up to SHUTDOWN_WAIT_MS), then close the database and exit 0. Anything still running then is cut off:
  // that's logged as an error and the exit code is 1, so it shows in the deploy's output. Keep SHUTDOWN_WAIT_MS a few
  // seconds under the container's stop grace period (15 s in deploy/docker-compose.yml), or the container is killed first.
  let closing = false;
  shutdown = async (sig) => {
    if (closing) return;
    closing = true;
    const t0 = Date.now(), wait = CFG.shutdownWaitMs;
    log.info('shutting down', { sig });
    setTimeout(() => { log.error('shutdown cut short: still closing after the wait; exiting', { ms: Date.now() - t0 }); process.exit(1); }, wait + 3000).unref();
    srv.close();
    watchdog.stop();
    const left = await s.drain(wait);
    srv.closeAllConnections();
    // said now: closing the database can't finish while a request still holds a connection, so the exit below may be the
    // hard one
    if (left) log.error('shutdown cut short: requests still running when the wait ran out', { requests: left, ms: Date.now() - t0 });
    const busy = await s.close(Math.max(500, wait - (Date.now() - t0))).catch((e) => { log.error('shutdown: closing failed', { err: e }); return ['database']; });
    if (left || busy.length) { if (busy.length) log.error('shutdown cut short: background jobs still running when the wait ran out', { jobs: busy, ms: Date.now() - t0 }); process.exit(1); }
    log.info('shut down cleanly', { ms: Date.now() - t0 });
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (e) => log.error('unhandled rejection', { err: e }));
}
