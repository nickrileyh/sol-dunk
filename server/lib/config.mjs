// Server configuration from the environment, with the checks that keep a real-money server from starting unsafely.
//
// Every setting is listed in deploy/.env.example. Amounts are in lamports (1 SOL = 1,000,000,000 lamports).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';

const require = createRequire(import.meta.url);
// the parser pg itself uses for DATABASE_URL, so the check below sees the connection exactly as pg will make it
const { parse: parsePgUrl } = require('pg-connection-string');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
// 32 bytes once decoded: a Solana public key, on the curve or off it (a program address, like a multisig vault)
function isPubkey(a) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return false;
  let n = 0n;
  for (const ch of a) n = n * 58n + BigInt(B58.indexOf(ch));
  let bytes = 0; while (n > 0n) { n >>= 8n; bytes++; }
  let lead = 0; while (lead < a.length && a[lead] === '1') lead++;
  return bytes + lead === 32;
}

// A host on this machine, or a service on the deployment's own private network (docker-compose's "db"): a name with no
// dot. Anything else is reached over a network someone else runs, where an unencrypted connection can be read or changed.
export const nearHost = (h) => !h || h.startsWith('/') || h === 'localhost' || /^127\./.test(h) || h === '::1' || h === '[::1]' || !/[.:]/.test(h);
// What a mainnet server can't use: a database or RPC across a network in plain text. A database link in the clear
// gives away the database password and every balance, and lets someone in between change them; an RPC link in the
// clear lets someone in between answer "this deposit arrived" for one that never did.
export function linkChecks(CFG) {
  const errors = [], warnings = [];
  if (CFG.databaseUrl) {
    let p = null;
    try { p = parsePgUrl(CFG.databaseUrl); } catch { errors.push('DATABASE_URL is not a valid postgres:// address'); }
    if (p && !nearHost(p.host)) {
      if (!p.ssl) errors.push(`DATABASE_URL reaches ${p.host} without encryption: add ?sslmode=verify-full (with sslrootcert=<your provider's CA file> if its certificate isn't a public one)`);
      else if (p.ssl.rejectUnauthorized === false) warnings.push(`DATABASE_URL uses sslmode=no-verify: the link to ${p.host} is encrypted but its certificate isn't checked, so a server pretending to be the database would be believed. Use sslmode=verify-full`);
    }
  }
  for (const [k, list] of [['RPC_URL', [CFG.rpc]], ['RPC_URL_BACKUP', CFG.rpcBackup]]) {
    for (const u of list) {
      let host = '';
      try { const x = new URL(u); if (x.protocol === 'https:') continue; host = x.hostname; } catch { continue; } // the format checks report it
      if (!nearHost(host)) errors.push(`${k} must be an https:// address on mainnet (${host} is reached over a network in plain text, where a fake answer could credit a deposit that never came)`);
    }
  }
  if (CFG.alertWebhook && /^http:\/\//.test(CFG.alertWebhook) && !nearHost((() => { try { return new URL(CFG.alertWebhook).hostname; } catch { return ''; } })())) {
    warnings.push('ALERT_WEBHOOK_URL is plain http: alerts (wallet addresses, amounts) cross the network unencrypted. Use https');
  }
  // error reports too (security round 497): scrubbed, but still the server's stack traces and the request that failed, and
  // the DSN's key goes with them, so anyone on the path could send the project made-up errors
  if (CFG.sentryDsn && /^http:\/\//i.test(CFG.sentryDsn) && !nearHost((() => { try { return new URL(CFG.sentryDsn).hostname; } catch { return ''; } })())) {
    warnings.push('SENTRY_DSN is plain http: error reports (stack traces, the failed request) and the DSN key cross the network unencrypted. Use https');
  }
  return { errors, warnings };
}
const POTS = require('../../src/pots.cjs');
const MS = require('../../src/missions.cjs');
const SP = require('../../src/special.cjs');
const DU = require('../../src/duel.cjs');
const E = require('../../src/engine.cjs');
const here = path.dirname(fileURLToPath(import.meta.url));

// One spelling per address, for ADMIN_IPS and the address a request comes from (security round 271): the list was
// compared as written, so ::FFFF:203.0.113.7, an IPv6 address written out in full or in capitals, never matched and
// locked the operator out with nothing at start-up saying why.
export function canonIp(ip) {
  let a = String(ip || '').trim().toLowerCase().replace(/%.*$/, '');
  if (isIP(a) !== 6) return a;
  try { a = new URL('http://[' + a + ']').hostname.slice(1, -1); } catch { return a; }
  const m = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (m) { const x = parseInt(m[1], 16), y = parseInt(m[2], 16); a = [x >> 8, x & 255, y >> 8, y & 255].join('.'); }
  return a;
}

export const LAMPORTS = 1_000_000_000;
const NETWORKS = ['mainnet-beta', 'devnet', 'testnet', 'localnet'];

export function loadConfig(env = process.env) {
  const num = (k, d) => {
    const v = env[k];
    if (v === undefined || v === '') return d;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${k} must be a number (got "${v}")`);
    return n;
  };
  const list = (k) => String(env[k] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const mock = env.MOCK_CHAIN === '1';
  const network = env.NETWORK || 'devnet';
  const mainnet = network === 'mainnet-beta';
  const sol = (x) => Math.round(x * LAMPORTS);
  const specialEntry = num('SPECIAL_ENTRY_LAMPORTS', sol(SP.ENTRY));
  // the stakes a player can pick: the rules' list up to the cap (the default stake always among them)
  const stakes = (all, top, dflt) => [...new Set([...all.map(sol).filter((x) => x <= top), dflt])].sort((a, b) => a - b);
  const specialMaxStake = num('SPECIAL_MAX_STAKE_LAMPORTS', sol(SP.MAX_STAKE));
  const duelEntry = num('DUEL_ENTRY_LAMPORTS', sol(DU.ENTRY));
  const duelMaxStake = num('DUEL_MAX_STAKE_LAMPORTS', sol(DU.MAX_STAKE));
  const publicUrl = (env.PUBLIC_URL || '').replace(/\/$/, '');

  const CFG = {
    port: num('PORT', 8787),
    network, mainnet, mock,
    // the Chain ID in the sign-in message: one the Sign In With Solana standard names (round 202: "mainnet-beta" isn't one)
    signinChain: mainnet ? 'mainnet' : network,
    rpc: env.RPC_URL || (network === 'localnet' ? 'http://127.0.0.1:8899' : `https://api.${network}.solana.com`),
    tokenAlertMints: list('TOKEN_ALERT_MINTS'),            // token mints (besides USDC and USDT) whose every arrival gets its own review and alert, from anyone
    rpcBackup: list('RPC_URL_BACKUP'),                     // other providers to fall back on when RPC_URL stops answering
    rpcTimeoutMs: num('RPC_TIMEOUT_MS', 15_000),           // a call that takes longer counts as no answer
    rpcRetryPrimaryMs: num('RPC_RETRY_PRIMARY_MS', 60_000), // after falling back, try RPC_URL again this long after
    databaseUrl: env.DATABASE_URL || '',
    dataDir: env.DATA_DIR || path.join(here, '..', 'data'),
    publicUrl,
    domain: publicUrl ? new URL(publicUrl).host : (env.SIGNIN_DOMAIN || 'localhost'),
    trustProxy: env.TRUST_PROXY === undefined || env.TRUST_PROXY === '' ? 0 : (/^\d+$/.test(env.TRUST_PROXY) ? Number(env.TRUST_PROXY) : env.TRUST_PROXY === 'true'),
    tokenSecret: env.TOKEN_SECRET || '',
    tokenDays: num('TOKEN_DAYS', 7),
    adminToken: env.ADMIN_TOKEN || '',
    // one token a person, so the audit log says who did what and one person's token can be withdrawn alone:
    // ADMIN_TOKENS=name=token,... can do everything; SUPPORT_TOKENS=name=token,... can only look (every GET, no change)
    adminKeys: [],
    adminIps: list('ADMIN_IPS').map(canonIp),
    adminRefusedAlert: num('ADMIN_REFUSED_ALERT', 10),    // alert when the operator API refuses this many sign-ins in 10 minutes
    originSecret: env.ORIGIN_SECRET || '',
    originPrivate: env.ORIGIN_PRIVATE === '1',                 // the server has no open ports (a Cloudflare Tunnel): only the CDN can reach it
    ipHeader: (env.IP_HEADER || '').trim().toLowerCase(),   // a CDN's header naming the visitor (cf-connecting-ip)

    // wallets: the hot wallet signs withdrawals; the cold (ideally multisig) address only ever receives sweeps
    houseSecret: env.HOUSE_SECRET || '',
    houseKeyFile: env.HOUSE_KEY_FILE || '',
    // how long a request may take to arrive in full (Node's default is 5 minutes): every body here is under 64 KB, so a
    // sender dripping one byte at a time to hold the connection open is dropped after this (security round 230)
    requestTimeoutMs: num('REQUEST_TIMEOUT_MS', 30_000),
    coldAddress: env.COLD_ADDRESS || '',
    retiredLookbackDays: num('RETIRED_LOOKBACK_DAYS', 30),  // how far back the first look at a retired hot wallet goes
    retiredHouse: list('RETIRED_HOUSE_ADDRESSES'), // hot wallets the server used before a key change: SOL still sent there is set aside for review
    reserveAddresses: list('RESERVE_ADDRESSES'),   // other house addresses counted in the bankroll (defaults to the cold one)
    hotMin: num('HOT_MIN_LAMPORTS', sol(2)),         // alert below this
    hotTarget: num('HOT_TARGET_LAMPORTS', sol(5)),   // a sweep leaves this much
    hotMax: num('HOT_MAX_LAMPORTS', sol(10)),        // sweep the excess above this to the cold address
    priorityFee: num('PRIORITY_FEE_MICROLAMPORTS', mainnet ? 20_000 : 0), // compute-unit price for house transactions
    // the most it follows a busy network up to (what recent blocks paid, doubled for each send that expired unlanded);
    // 0 keeps the fixed price above. 2,000,000 at the 1,000 units a transfer reserves is 2,000 lamports a send
    priorityFeeMax: num('PRIORITY_FEE_MAX_MICROLAMPORTS', mainnet ? 2_000_000 : 0),

    // bets and the bankroll
    minBet: num('MIN_BET_LAMPORTS', 1_000_000),
    maxBet: num('MAX_BET_LAMPORTS', 1_000_000_000),
    easyMaxBet: num('EASY_MAX_BET_LAMPORTS', Math.round(E.DIFFS.find((d) => d.id === 'easy').betCap * LAMPORTS)), // Easy's own top bet: a skilled Easy player's slow edge stays small per account before the winner flag catches it
    maxPayout: num('MAX_PAYOUT_LAMPORTS', 50_000_000_000),
    riskFraction: num('RISK_FRACTION', 0.05),
    // the house losing fast in play (a payout bug, an exploit, a ring of bots): past this share of the reserves lost in
    // the last hour, or the day's share in the last 24 hours, play pauses itself with an alert (0: off). Runs, specials
    // and rewards only: duels and the pot are players against each other and can't cost the house.
    houseLossHourShare: num('HOUSE_LOSS_HOUR_SHARE', 0.2),
    houseLossDayShare: num('HOUSE_LOSS_DAY_SHARE', 0.35),
    houseLossMinLamports: num('HOUSE_LOSS_MIN_LAMPORTS', 1_000_000_000), // never for less than this (a small bankroll's ordinary swings)
    netCoverShare: num('NET_COVER_SHARE', 0.2),    // open runs and specials from one network may hold at most this share of the cover others leave free (0: off)        // one bet's biggest possible win may use at most this share of the free bankroll
    net48CoverShare: num('NET48_COVER_SHARE', 0.4), // and all of one IPv6 /48 together at most this share (round 205: a free tunnel /48 is 65,536 /64s; 0: off)
    mockReserve: num('MOCK_RESERVE_LAMPORTS', 1_000_000 * LAMPORTS),

    // deposits
    minDeposit: num('MIN_DEPOSIT_LAMPORTS', 10_000_000),
    depositCommitment: env.DEPOSIT_COMMITMENT || (mainnet ? 'finalized' : 'confirmed'),
    // a deposit counts only once a second RPC provider describes it the same way (lib/chain.mjs readTransfers), when
    // the hot wallet gains at least this much in it; 0 turns it off. Every deposit by default
    depositCrossCheck: num('DEPOSIT_CROSSCHECK_LAMPORTS', 1),
    // a provider that says it has never seen a transaction another has had this long: the operator hears (round 81)
    hiddenAlertMs: num('HIDDEN_ALERT_MS', 120_000),
    omitScan: num('OMIT_SCAN', 100),                              // how many of the hot wallet's newest transactions a second provider lists each look, to catch one left off the first's list (0: off)
    resendHeightSlack: num('RESEND_HEIGHT_SLACK', 30),              // blocks a second provider may be behind when it sets the floor on a send's last valid height
    reserveCrossCheck: num('RESERVE_CROSSCHECK', 1),               // 0: read the bankroll from one provider only (not on mainnet)
    reserveGapLamports: num('RESERVE_GAP_LAMPORTS', 1e9),           // two providers' balances further apart than this (and 5%) alert the operator
    depositDayLimit: num('DEPOSIT_DAY_LIMIT_LAMPORTS', 0),     // per player in any 24 hours, 0 = none
    balanceMax: num('BALANCE_MAX_LAMPORTS', 0),             // a deposit may take a player's balance up to this, 0 = no limit
    fundsMax: num('PLAYER_FUNDS_MAX_LAMPORTS', 0),          // deposits stop while everything owed to players is at this, 0 = no limit
    depositWaitMs: num('DEPOSIT_WAIT_MS', 45_000),
    tokenScanMs: num('TOKEN_SCAN_MS', 300_000),           // how often the hot wallet's token accounts are read for tokens sent by mistake (0: never)
    behindScan: num('BEHIND_SCAN', 200),                  // with no deposit watcher cursor, how many of the hot wallet's newest transactions the start check reads
    depositScan: { pages: num('DEPOSIT_SCAN_PAGES', 20), limit: num('DEPOSIT_SCAN_PAGE', 1000) }, // what one look of the deposit watcher reads
    depositWaiters: num('DEPOSIT_WAITERS', 20), // deposit confirmations allowed to wait for the chain at once
    depositNetLookups: num('DEPOSIT_NET_LOOKUPS', 30), // deposit confirmations one network may have looked up on chain a minute (0: no limit)
    depositNet48Lookups: num('DEPOSIT_NET48_LOOKUPS', 120), // and all of one IPv6 /48 together (round 206; 0: no /48 limit)
    watchDeposits: env.WATCH_DEPOSITS !== '0',
    pauseOnUnknownSend: env.PAUSE_ON_UNKNOWN_SEND !== '0', // the hot wallet signed something the server didn't send: pause withdrawals
    evacuateOnUnknownSend: env.EVACUATE_ON_UNKNOWN_SEND !== '0', // ...and move everything left in it to COLD_ADDRESS at once

    // withdrawals
    minWithdraw: num('MIN_WITHDRAW_LAMPORTS', 10_000_000),
    withdrawReview: num('WITHDRAW_REVIEW_LAMPORTS', 20_000_000_000), // one withdrawal this big waits for review
    withdrawReviewOpen: num('WITHDRAW_REVIEW_OPEN', 3),               // a player's withdrawals waiting for review at once (round 334)
    withdrawDayUser: num('WITHDRAW_DAY_USER_LAMPORTS', 0),     // a player's automatic withdrawals in any 24 hours; more waits for review (0 = none)
    withdrawDayTotal: num('WITHDRAW_DAY_TOTAL_LAMPORTS', 0),   // everyone's automatic withdrawals in any 24 hours: a circuit breaker (0 = none)
    withdrawWaitMs: num('WITHDRAW_WAIT_MS', 15_000),
    withdrawCommitment: env.WITHDRAW_COMMITMENT || (mainnet ? 'finalized' : 'confirmed'), // when a withdrawal counts as sent
    sendTriesReview: num('SEND_TRIES_REVIEW', 8),                // a withdrawal that fails to go out this many times waits for a person (round 87)
    resendGapMs: num('RESEND_GAP_MS', 8000),                   // two looks this far apart must both find an expired transfer gone before it is signed again
    unseenMs: num('SECOND_LOOK_UNSEEN_MS', 120_000),              // a send one RPC provider says landed and the other still hasn't seen this long after is reported
    kycWithdraw: num('KYC_WITHDRAW_LAMPORTS', 0),              // lifetime withdrawals above this need a verified identity (0 = off)

    // abuse
    minRealtime: num('MIN_REALTIME', 0.9),
    clockDriftAlertS: num('CLOCK_DRIFT_ALERT_S', 30),            // alert when the server's clock is this far from the chain's
    clockDriftMaxS: num('CLOCK_DRIFT_MAX_S', 300),              // on mainnet, refuse to start this far off
    dbPoolMax: num('DB_POOL_MAX', 20),                         // database connections the server may hold (a managed database caps them; the tests run with 1, security round 382)
    dbWaitMs: num('DB_WAIT_MS', 15_000),                       // the longest a request waits for a free database connection before it fails (security round 384: a freeze becomes errors)
    maxLateMs: num('MAX_LATE_MS', 10_000),                     // a level handed in later than its game time plus this is void (slow motion, pauses)
    lateRatio: num('LATE_RATIO', 0.1),                         // ... plus this share of its game time, for a phone that drops frames
    restartGraceMs: num('RESTART_GRACE_MS', 120_000),            // a level in flight while the server restarted may be late by the time it was down, up to this
    sharpRtp: num('SHARP_RTP', 1.08),
    sharpMinRuns: num('SHARP_MIN_RUNS', 150),
    sharpRunCap: num('SHARP_RUN_CAP', 2),                      // a regular run counts at most this x its bet toward SHARP_RTP
    sharpZ: num('SHARP_Z', 4.5),                               // ... and an account this many standard errors ahead is flagged too
    sharpZMinRuns: num('SHARP_Z_MIN_RUNS', 75),                // ... once it has this many results
    bigWin: num('BIG_WIN_LAMPORTS', 3 * LAMPORTS),             // a payout this big holds withdrawals until reviewed (3 SOL, the owner's choice: a deep Easy pro's best take per account falls from about 67 SOL at 5 to 42)
    bigWinX: num('BIG_WIN_X', 200),                            // ... or a run that reaches this multiplier
    bigWinXMin: num('BIG_WIN_X_MIN_LAMPORTS', sol(0.5)),       // ... when it pays at least this
    botReview: num('BOT_SCORE_REVIEW', 0.8),                   // tap-timing score (0-1) that holds withdrawals for review
    newWinReview: num('NEW_WIN_REVIEW_LAMPORTS', sol(0.5)),    // until the tap check has enough rings to judge an account, taking out more than
                                                               // this beyond what it put in waits for review (0 = off)
    newWinResults: num('NEW_WIN_RESULTS', 75),                 // ... and until it has this many results against the house, for the winner check
                                                               // (SHARP_Z_MIN_RUNS) to judge it: a bot that plans each level from its seed flies
                                                               // like a person, so only its winning shows it (0 = rings only)
    newWinSoftX: num('NEW_WIN_SOFT_X', 2),                    // ... and past that, until NEW_WIN_RESULTS times this many results, while the account is
                                                               // more than NEW_WIN_SOFT_Z standard errors ahead (1 = off). The winner check first judges
                                                               // at SHARP_Z_MIN_RUNS (75), so with the review ending there too a deep-flying pro could
                                                               // take its winnings out unreviewed in the runs before it is limited (security round 537);
                                                               // a fixed 100 or 150 instead holds 40-60% of honest good players longer (round 539)
    newWinSoftZ: num('NEW_WIN_SOFT_Z', 2),
    winReview: num('WIN_REVIEW_LAMPORTS', sol(10)),             // any account: taking out more than this beyond what it put in, counted from where it
                                                               // stood when a person last approved one of its withdrawals, waits for review. A bot
                                                               // that picks its own results can stay under the winner check for a long time (round
                                                               // 125: +95 SOL in 1,500 runs, never limited), so a person looks at each 10 SOL (0 = off)
    youngProfit: num('YOUNG_PROFIT_LAMPORTS', sol(25)),        // new accounts that withdrew in the last YOUNG_DAYS together may take out this much beyond what
    youngDays: num('YOUNG_DAYS', 7),                           // they put in; past it new winners wait for review (many fresh wallets each taking a
                                                               // skilled player's small edge before the winner flag). 0 = off
    youngWagered: num('YOUNG_WAGERED_LAMPORTS', sol(250)),     // ... and an account stays new until it has bet this much against the house, so a
                                                               // wallet that stops before the flag and waits out the days still counts

    // access
    access: env.ACCESS || 'open',                              // open | allowlist (closed beta)
    allowlist: list('ALLOWLIST'),
    blockedCountries: list('BLOCKED_COUNTRIES').map((c) => c.toUpperCase()),
    // wallets that may not use the game: sanctioned addresses (OFAC's SDN list and the like, or a screening provider's
    // export), one per line in BLOCKED_WALLETS_FILE (re-read every BLOCKED_WALLETS_RELOAD_MS), plus any in BLOCKED_WALLETS
    blockedWallets: list('BLOCKED_WALLETS'),
    blockedWalletsFile: (env.BLOCKED_WALLETS_FILE || '').trim(),
    blockedWalletsReloadMs: num('BLOCKED_WALLETS_RELOAD_MS', 3_600_000),
    // an update that drops more than this many addresses of the last good list is held for the operator (lib/screen.mjs);
    // a file older than this many hours is raised (0: never)
    blockedWalletsMaxDrop: num('BLOCKED_WALLETS_MAX_DROP', 5),
    blockedWalletsMaxAgeH: num('BLOCKED_WALLETS_MAX_AGE_H', 168),
    geoHeader: (env.GEO_HEADER || 'cf-ipcountry').toLowerCase(),
    geoRequired: env.GEO_REQUIRED === '1',
    rateLimit: env.RATE_LIMIT !== '0',
    // terms and age: when TERMS_VERSION is set, a player ticks that they're old enough and accept the terms before their
    // first deposit or paid play (and again whenever the version changes). Withdrawals never wait on it.
    termsVersion: (env.TERMS_VERSION || '').trim(),
    termsUrl: (env.TERMS_URL || '').trim(),
    minAge: num('MIN_AGE', 18),
    csp: env.CSP || 'on',                                      // on | report-only | off

    // monitoring
    alertWebhook: env.ALERT_WEBHOOK_URL || '',
    alertRetryMs: num('ALERT_RETRY_MS', 15_000),          // an alert the webhook didn't take is sent once more after this long
    alertWindowMs: num('ALERT_WINDOW_MS', 10 * 60 * 1000),   // holds, limits and reviews (alerts players can cause): 10 sent one by one per window, the rest as one count
    alertFailHold: num('ALERT_FAIL_HOLD', 3),             // after this many alerts in a row fail to arrive, the heartbeat is held back
    // the hot wallet's address is pinned like COLD_ADDRESS: a different key at a start pauses deposits and withdrawals
    // until two admins confirm it (launch prep round 138, from security round 494). On by default on mainnet.
    hotPin: env.HOT_PIN ? env.HOT_PIN === '1' : mainnet,
    alertOnStart: env.ALERT_ON_START ? env.ALERT_ON_START === '1' : mainnet, // say "started" on the alert channel, so a broken webhook shows at deploy
    // a server that crashes at start (a bad setting, a broken release, a full disk) is started again by Docker every few
    // seconds, and each start looks like any other: alert when it has started this many times in RESTART_LOOP_MS (0: never)
    restartLoopAlert: num('RESTART_LOOP_ALERT', 3),
    restartLoopMs: num('RESTART_LOOP_MS', 10 * 60_000),
    // an uptime monitor's ping address (healthchecks.io, Better Stack, Cronitor...): pinged every HEARTBEAT_MS while every
    // background job is finishing, so a server that crashes, freezes or loses its database goes quiet and the monitor tells you
    heartbeatUrl: (env.HEARTBEAT_URL || '').trim(),
    metricsToken: (env.METRICS_TOKEN || '').trim(),
    heartbeatMs: num('HEARTBEAT_MS', 60_000),
    jobFailAlert: num('JOB_FAIL_ALERT', 5),               // alert once a background job has failed this many times in a row
    jobStuckMs: num('JOB_STUCK_MS', 300_000),
    // time limits in the database, so one stuck query can't hold a player's row or use up every connection
    dbStatementMs: num('DB_STATEMENT_MS', 30_000),        // a single query is cancelled after this long
    dbLockMs: num('DB_LOCK_MS', 10_000),                  // a query waiting this long for another's lock gives up ("busy, try again")
    // the two-person rule: with two or more admin tokens, crediting a player by hand (an adjustment, or an unmatched
    // deposit) of at least this much, or approving a withdrawal of at least TWO_PERSON_WITHDRAW_LAMPORTS, waits until a
    // second admin confirms it, so no one person can put SOL in an account and send it out
    twoPersonLamports: num('TWO_PERSON_LAMPORTS', 500_000_000),
    // a balance moved to a new wallet waits this long after a second admin confirms, so the old wallet's owner can stop it
    moveWaitHours: num('MOVE_WAIT_HOURS', 72),
    twoPersonWithdrawLamports: num('TWO_PERSON_WITHDRAW_LAMPORTS', 10_000_000_000),
    // what one admin may do alone in 24 hours, however small each one: credits by hand (adjustments, unmatched deposits)
    // and withdrawal approvals. Past it the rest need a second admin too, so many small ones can't add up to a big one
    twoPersonDayLamports: num('TWO_PERSON_DAY_LAMPORTS', 1_000_000_000),
    twoPersonWithdrawDayLamports: num('TWO_PERSON_WITHDRAW_DAY_LAMPORTS', 20_000_000_000),
    dbIdleTxMs: num('DB_IDLE_TX_MS', 60_000),             // a transaction left open and idle this long is ended by the database
    dbSlowMs: num('DB_SLOW_MS', 600_000),                 // the few long jobs (the midnight pot payout, full ledger counts) get this long instead
    exportStallMs: num('EXPORT_STALL_MS', 30_000),          // a data export whose reader takes nothing for this long is cut off
    shutdownWaitMs: num('SHUTDOWN_WAIT_MS', 10_000),         // on a restart, how long requests and background jobs already running get to finish
    watchdogMs: num('WATCHDOG_MS', 30_000),                  // a server whose event loop is stuck this long is ended, so Docker starts it again (0: never; lib/watchdog.mjs)
    newAccountsHourAlert: num('NEW_ACCOUNTS_HOUR_ALERT', 300), // alert when this many new accounts sign in for the first time in an hour (0: never)
    newAccountsDayAlert: num('NEW_ACCOUNTS_DAY_ALERT', 2000), // alert when this many accounts were made in the last 24 hours, counted in the database (0: never)
    // the database role may not be a superuser or reach the database server's shell or files: refused on mainnet, a warning elsewhere (lib/db.mjs)
    dbRoleCheck: mainnet ? 'refuse' : 'warn',
    schemaAheadOk: num('SCHEMA_AHEAD_OK', 0),             // start this (older) release on a database a newer one set up: the newer schema version, checked by hand (lib/db.mjs)
    serverLockWaitMs: num('SERVER_LOCK_WAIT_MS', 30_000),    // at start, how long to wait for another server on the same database to stop (one server per database, lib/single.mjs)
    serverLockStaleMs: num('SERVER_LOCK_STALE_MS', 60_000),  // a server holding the database that hasn't been heard from for this long is taken to have stopped
    dbLostAlert: num('DB_LOST_ALERT', 10),                // alert when the connection to the database is lost on this many requests in 5 minutes
    dbBusyAlert: num('DB_BUSY_ALERT', 20),                // alert when this many requests are turned away as busy in 5 minutes             // a job that hasn't finished for this long (or 5 of its rounds) is unwell
    // backups and disk: the backup service's status.json (deploy/backup.sh), read for alerts when backups stop or a
    // copy fails, and the free space on the disk that holds them
    backupStatusFile: (env.BACKUP_STATUS_FILE || '').trim(),
    backupMaxAgeHours: num('BACKUP_MAX_AGE_HOURS', 26),
    backupCheckMs: num('BACKUP_CHECK_MS', 600_000),
    diskMinFreePct: num('DISK_MIN_FREE_PCT', 10),
    booksCheckMs: num('BOOKS_CHECK_MS', 60_000),          // reserves against what's owed, and the owed running total against a full count
    ledgerCheckMs: num('LEDGER_CHECK_MS', 3_600_000),     // every balance against its ledger (reads the whole ledger)
    sentryDsn: env.SENTRY_DSN || '',
    logLevel: env.LOG_LEVEL || 'info',

    // game
    potEntry: num('POT_ENTRY_LAMPORTS', sol(POTS.ENTRY)),
    potTheme: mock ? env.POT_THEME || '' : '',             // tests only: force the pot's theme
    specialEntry,                                         // the stake a special starts at (and the only one before stakes)
    specialStakes: stakes(SP.STAKES, specialMaxStake, specialEntry), // each keeps its own level per prize (src/special.cjs)
    specialUnlock: num('SPECIAL_UNLOCK_LAMPORTS', Math.round(SP.UNLOCK * specialEntry)),
    specialRecipe: mock ? env.SPECIAL_RECIPE || '' : '',   // tests only: force every slot's twist
    duelEntry,                                            // the stake a duel starts at
    duelStakes: stakes(DU.STAKES, duelMaxStake, duelEntry), // both players stake the same: a mark is raced at its stake
    // two accounts that keep duelling each other with the money going one way (one losing on purpose to pass SOL to the
    // other): the one ahead is held for review once they've settled DUEL_PAIR_MIN duels in DUEL_PAIR_DAYS and it is up
    // DUEL_PAIR_NET_LAMPORTS on the other, or after two from the same network with any money moved
    duelPairMin: num('DUEL_PAIR_MIN', 3),
    duelPairNet: num('DUEL_PAIR_NET_LAMPORTS', 1_000_000_000),
    duelPairDays: num('DUEL_PAIR_DAYS', 7),
    potPairShare: num('POT_PAIR_SHARE', 0.5),             // one other account paid this share of a pot the winner took ...
    potPairNet: num('POT_PAIR_NET_LAMPORTS', 500_000_000), // ... this much from, past its own entries: held for review
    // many wallets each losing a little to one (launch prep round 128, from security rounds 398 and 399), under the pair checks:
    // a duel winner up DUEL_FANIN_LAMPORTS in DUEL_PAIR_DAYS from rivals whose flights went out at the first ring, most of
    // what it won there, is held; so is a pot winner whose pot came mostly (POT_FANIN_SHARE) from entries that never
    // passed a ring, once it won POT_PAIR_NET_LAMPORTS past its own entries
    duelFanInNet: num('DUEL_FANIN_LAMPORTS', 3_000_000_000),
    potFanInShare: num('POT_FANIN_SHARE', 0.5),
    duelWaitMs: num('DUEL_WAIT_MS', DU.WAIT_MS),           // a mark nobody takes on is refunded after this long
    specialDayTries: num('SPECIAL_DAY_TRIES', 0),          // attempts at each special per player per day (0 = no limit)
    missionNeed: { day: num('MISSION_DAY_LAMPORTS', sol(MS.NEED.day)), week: num('MISSION_WEEK_LAMPORTS', sol(MS.NEED.week)) },
    checkpointTimeoutMs: num('CHECKPOINT_TIMEOUT_MS', 10 * 60 * 1000),
    // a level left mid-flight is closed (bet lost) once no hand-in could still count: its course's time, the late
    // allowance and 30 s (sweepDue), or this, whichever is later. Until then it holds its whole win of the house's cover,
    // so a long wait here let runs left open tie up the cover longer for the same lost bet (security round 141: 3
    // minutes became 1; a regular level now closes about 90 s in)
    playingTimeoutMs: num('PLAYING_TIMEOUT_MS', 60 * 1000),
    devEndpoints: mock || env.DEV_ENDPOINTS === '1'
  };

  // ---- checks
  const errors = [], warnings = [];
  if (!(Number.isInteger(CFG.dbPoolMax) && CFG.dbPoolMax >= 1 && CFG.dbPoolMax <= 500)) errors.push('DB_POOL_MAX must be a whole number from 1 to 500');
  if (!(Number.isInteger(CFG.dbWaitMs) && CFG.dbWaitMs >= 1000)) errors.push('DB_WAIT_MS must be a whole number of milliseconds, at least 1000');
  // money amounts below 0 pay players instead of charging them (security round 159, the launch branch's rounds 84 and
  // 157 brought here): POT_ENTRY_LAMPORTS at -0.05 SOL paid 0.05 SOL on each pot entry, and a duel entry below 0 put a
  // stake below 0 on offer; a results count below 0 ends the new-account review at once
  for (const [k, v] of [['POT_ENTRY_LAMPORTS', CFG.potEntry], ['DUEL_ENTRY_LAMPORTS', CFG.duelEntry], ['SPECIAL_ENTRY_LAMPORTS', CFG.specialEntry], ['MAX_PAYOUT_LAMPORTS', CFG.maxPayout], ['MIN_DEPOSIT_LAMPORTS', CFG.minDeposit]])
    if (!(Number.isSafeInteger(v) && v > 0)) errors.push(`${k} must be a whole number above 0 (it is ${v})`);
  if (!CFG.duelStakes.every((x) => Number.isSafeInteger(x) && x > 0) || !CFG.specialStakes.every((x) => Number.isSafeInteger(x) && x > 0)) errors.push('Every duel and special stake must be a whole number above 0 (see DUEL_ENTRY_LAMPORTS, SPECIAL_ENTRY_LAMPORTS and their MAX_STAKE settings)');
  if (!(CFG.missionNeed.day > 0) || !(CFG.missionNeed.week > 0)) errors.push('MISSION_DAY_LAMPORTS and MISSION_WEEK_LAMPORTS must be above 0 (a mission reward is a share of them: at 0 or below, missions pay nothing or take SOL)');
  if (!(Number.isInteger(CFG.sendTriesReview) && CFG.sendTriesReview >= 2)) errors.push('SEND_TRIES_REVIEW must be a whole number, 2 or more: a withdrawal that fails to go out this many times is held for a person (an expiry in a busy minute is normal, so one failure is too few)');
  if (!(Number.isInteger(CFG.newWinResults) && CFG.newWinResults >= 0)) errors.push('NEW_WIN_RESULTS must be a whole number, 0 or more');
  if (!(CFG.newWinSoftX >= 1)) errors.push('NEW_WIN_SOFT_X must be 1 or more (1 = off)');
  if (!(CFG.newWinSoftZ >= 0)) errors.push('NEW_WIN_SOFT_Z must be 0 or more');
  // the winner check (lib/sharp.mjs): a slip that turns it off or flags everyone (security round 161). A regular run counts
  // at most SHARP_RUN_CAP x its bet toward the line, so at or below SHARP_RTP no run, however good, can push an account
  // over the line: a steady 114% player (1.9x on 6 runs in 10) was flagged at about 150 runs at the default cap of 2 and
  // never in 600 runs at a cap of 1 (the launch branch's bound) or below, unless the second test caught it
  if (!(CFG.sharpRtp > 1)) errors.push(`SHARP_RTP must be above 1 (it is ${CFG.sharpRtp}: at 1 or below every account that is ahead at all is limited; 1.08 was measured)`);
  if (!(CFG.sharpRunCap > CFG.sharpRtp)) errors.push(`SHARP_RUN_CAP must be above SHARP_RTP (it is ${CFG.sharpRunCap}: a regular run counts at most this x its bet toward the line, so at or below SHARP_RTP regular runs can never cross it; 2 was measured)`);
  if (!(CFG.sharpZ > 0)) errors.push('SHARP_Z must be above 0 (at 0 or below every account that is ahead at all is limited; 4.5 was measured)');
  if (!(Number.isInteger(CFG.sharpMinRuns) && CFG.sharpMinRuns >= 1) || !(Number.isInteger(CFG.sharpZMinRuns) && CFG.sharpZMinRuns >= 1)) errors.push('SHARP_MIN_RUNS and SHARP_Z_MIN_RUNS must be whole numbers of at least 1');
  if (!NETWORKS.includes(network)) errors.push(`NETWORK must be one of ${NETWORKS.join(', ')}`);
  if (!['open', 'allowlist'].includes(CFG.access)) errors.push('ACCESS must be open or allowlist');
  if (!['on', 'report-only', 'off'].includes(CFG.csp)) errors.push('CSP must be on, report-only or off');
  if (!['confirmed', 'finalized'].includes(CFG.depositCommitment)) errors.push('DEPOSIT_COMMITMENT must be confirmed or finalized');
  if (!(Number.isInteger(CFG.depositScan.limit) && CFG.depositScan.limit >= 1 && CFG.depositScan.limit <= 1000)) errors.push('DEPOSIT_SCAN_PAGE must be a whole number from 1 to 1000');
  if (!(Number.isInteger(CFG.depositScan.pages) && CFG.depositScan.pages >= 1)) errors.push('DEPOSIT_SCAN_PAGES must be a whole number of at least 1');
  if (!['confirmed', 'finalized'].includes(CFG.withdrawCommitment)) errors.push('WITHDRAW_COMMITMENT must be confirmed or finalized');
  if (!(CFG.riskFraction > 0 && CFG.riskFraction <= 1)) errors.push('RISK_FRACTION must be between 0 and 1');
  for (const k of ['HOUSE_LOSS_HOUR_SHARE', 'HOUSE_LOSS_DAY_SHARE']) { const v = CFG[k === 'HOUSE_LOSS_HOUR_SHARE' ? 'houseLossHourShare' : 'houseLossDayShare']; if (!(v >= 0 && v <= 1)) errors.push(k + ' must be from 0 to 1 (0: off)'); }
  if (!(Number.isSafeInteger(CFG.houseLossMinLamports) && CFG.houseLossMinLamports >= 0)) errors.push('HOUSE_LOSS_MIN_LAMPORTS must be a whole number');
  if (!(CFG.netCoverShare >= 0 && CFG.netCoverShare <= 1)) errors.push('NET_COVER_SHARE must be between 0 and 1');
  // a negative one voided every level handed in (security round 496)
  if (!(CFG.maxLateMs >= 0) || !(CFG.lateRatio >= 0)) errors.push('MAX_LATE_MS and LATE_RATIO can\'t be below 0 (every level would be void)');
  if (!(CFG.net48CoverShare >= 0 && CFG.net48CoverShare <= 1)) errors.push('NET48_COVER_SHARE must be between 0 and 1');
  if (!(CFG.minBet > 0 && CFG.minBet <= CFG.maxBet)) errors.push('MIN_BET_LAMPORTS must be above 0 and at most MAX_BET_LAMPORTS');
  if (!(CFG.easyMaxBet >= CFG.minBet)) errors.push('EASY_MAX_BET_LAMPORTS must be at least MIN_BET_LAMPORTS');
  // settings that pay or charge players: a slip below 0 turns a reward into a charge, or a stake into a payment (launch prep round 84)
  if (!(CFG.specialUnlock >= 0)) errors.push('SPECIAL_UNLOCK_LAMPORTS can\'t be below 0');
  // (the winner check's settings, launch prep round 84, are checked at the top with security round 161's stricter run cap)
  if (!(CFG.tokenDays > 0)) errors.push('TOKEN_DAYS must be above 0');
  if (!(CFG.playingTimeoutMs > 0)) errors.push('PLAYING_TIMEOUT_MS must be above 0 (security round 236: 0 or below ended every run at once)');
  if (!(CFG.checkpointTimeoutMs >= 10_000)) errors.push('CHECKPOINT_TIMEOUT_MS must be at least 10000 (below that a run is cashed out before the player can choose)');
  if (CFG.youngProfit && !(CFG.youngDays > 0)) errors.push('YOUNG_DAYS must be above 0 while YOUNG_PROFIT_LAMPORTS is set');
  if (!(CFG.hotMin <= CFG.hotTarget && CFG.hotTarget <= CFG.hotMax)) errors.push('Need HOT_MIN_LAMPORTS <= HOT_TARGET_LAMPORTS <= HOT_MAX_LAMPORTS');
  for (const a of CFG.retiredHouse) if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) errors.push(`RETIRED_HOUSE_ADDRESSES: ${a.slice(0, 48)} is not a Solana address`);
  if (CFG.coldAddress && CFG.retiredHouse.includes(CFG.coldAddress)) errors.push('RETIRED_HOUSE_ADDRESSES must not list COLD_ADDRESS');
  // a multisig vault is an address off the curve, so this only checks it is 32 bytes of base58, not that it can sign
  for (const a of CFG.reserveAddresses) if (!isPubkey(a)) errors.push(`RESERVE_ADDRESSES: ${a.slice(0, 48)} is not a Solana address`);
  if (CFG.coldAddress && !isPubkey(CFG.coldAddress)) errors.push(`COLD_ADDRESS: ${CFG.coldAddress.slice(0, 48)} is not a Solana address (sweeps would fail: check for characters missing or added)`);
  if (CFG.balanceMax && !(CFG.balanceMax >= CFG.minDeposit)) errors.push('BALANCE_MAX_LAMPORTS must be at least MIN_DEPOSIT_LAMPORTS (or 0 for no limit)');
  if (CFG.fundsMax && !(CFG.fundsMax >= CFG.minDeposit)) errors.push('PLAYER_FUNDS_MAX_LAMPORTS must be at least MIN_DEPOSIT_LAMPORTS (or 0 for no limit)');
  if (CFG.minWithdraw < 1_000_000) errors.push('MIN_WITHDRAW_LAMPORTS must be at least 0.001 SOL (a smaller transfer to an empty wallet fails rent checks)');
  if (!(Number.isInteger(CFG.minAge) && CFG.minAge >= 18 && CFG.minAge <= 21)) errors.push('MIN_AGE must be a whole number from 18 to 21');
  if (CFG.termsVersion && !/^[\w.-]{1,32}$/.test(CFG.termsVersion)) errors.push('TERMS_VERSION must be up to 32 letters, digits, dots, dashes or underscores');
  if (CFG.termsVersion && CFG.termsUrl && !/^https?:\/\//.test(CFG.termsUrl)) errors.push('TERMS_URL must be an http(s) address');
  for (const u of CFG.rpcBackup) if (!/^https?:\/\/[^\s]+$/.test(u)) errors.push('RPC_URL_BACKUP must be http(s) addresses, separated by commas');
  // the same address written another way (a trailing slash, capitals in the host) is still a repeat (security round 146)
  const rpcSame = (u) => { try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, '') + x.search; } catch { return u; } };
  if (CFG.rpcBackup.some((u) => rpcSame(u) === rpcSame(CFG.rpc))) errors.push('RPC_URL_BACKUP must not repeat RPC_URL');
  if (!(CFG.rpcTimeoutMs >= 1000) || !(CFG.rpcRetryPrimaryMs >= 1000)) errors.push('RPC_TIMEOUT_MS and RPC_RETRY_PRIMARY_MS must be at least 1000');
  if (!(CFG.booksCheckMs >= 1000) || !(CFG.ledgerCheckMs >= 1000)) errors.push('BOOKS_CHECK_MS and LEDGER_CHECK_MS must be at least 1000');
  for (const a of CFG.blockedWallets) if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) errors.push(`BLOCKED_WALLETS: ${a.slice(0, 50)} is not a Solana address`);
  if (CFG.blockedWalletsFile) { try { fs.accessSync(CFG.blockedWalletsFile, fs.constants.R_OK); } catch { errors.push('BLOCKED_WALLETS_FILE can\'t be read: ' + CFG.blockedWalletsFile); } }
  if (!(CFG.blockedWalletsReloadMs >= 1000)) errors.push('BLOCKED_WALLETS_RELOAD_MS must be at least 1000');
  if (!(Number.isInteger(CFG.duelPairMin) && CFG.duelPairMin >= 2)) errors.push('DUEL_PAIR_MIN must be a whole number, 2 or more');
  if (!(CFG.duelPairNet > 0)) errors.push('DUEL_PAIR_NET_LAMPORTS must be more than 0');
  if (!(CFG.duelPairDays > 0 && CFG.duelPairDays <= 90)) errors.push('DUEL_PAIR_DAYS must be between 1 and 90');
  if (!(CFG.potPairShare > 0 && CFG.potPairShare <= 1)) errors.push('POT_PAIR_SHARE must be more than 0 and at most 1');
  if (!(CFG.potPairNet > 0)) errors.push('POT_PAIR_NET_LAMPORTS must be more than 0');
  if (!(CFG.duelFanInNet > 0)) errors.push('DUEL_FANIN_LAMPORTS must be more than 0');
  if (!(CFG.potFanInShare > 0 && CFG.potFanInShare <= 1)) errors.push('POT_FANIN_SHARE must be more than 0 and at most 1');
  if (!(Number.isInteger(CFG.blockedWalletsMaxDrop) && CFG.blockedWalletsMaxDrop >= 0)) errors.push('BLOCKED_WALLETS_MAX_DROP must be a whole number, 0 or more');
  if (!(CFG.blockedWalletsMaxAgeH >= 0)) errors.push('BLOCKED_WALLETS_MAX_AGE_H must be 0 or more');
  if (CFG.heartbeatUrl && !/^https?:\/\/[^\s]+$/.test(CFG.heartbeatUrl)) errors.push('HEARTBEAT_URL must be an http(s) address');
  if (!(CFG.heartbeatMs >= 1000)) errors.push('HEARTBEAT_MS must be at least 1000');
  if (!(Number.isInteger(CFG.tokenScanMs) && (CFG.tokenScanMs === 0 || CFG.tokenScanMs >= 200))) errors.push('TOKEN_SCAN_MS must be 0 (off) or at least 200');
  if (!(Number.isInteger(CFG.behindScan) && CFG.behindScan >= 1 && CFG.behindScan <= 1000)) errors.push('BEHIND_SCAN must be a whole number from 1 to 1000');
  if (!(Number.isInteger(CFG.omitScan) && CFG.omitScan >= 0 && CFG.omitScan <= 1000)) errors.push('OMIT_SCAN must be a whole number from 0 to 1000');
  if (!(CFG.alertWindowMs >= 1000 && CFG.alertWindowMs <= 86_400_000)) errors.push('ALERT_WINDOW_MS must be from 1000 to 86400000');
  if (!(CFG.alertRetryMs >= 0 && CFG.alertRetryMs <= 600_000)) errors.push('ALERT_RETRY_MS must be from 0 to 600000');
  if (!(Number.isInteger(CFG.alertFailHold) && CFG.alertFailHold >= 1)) errors.push('ALERT_FAIL_HOLD must be a whole number, at least 1');
  if (CFG.alertWebhook && !/^https?:\/\/[^\s]+$/.test(CFG.alertWebhook)) errors.push('ALERT_WEBHOOK_URL must be an http(s) address (alerts would go nowhere)');
  if (!(CFG.jobFailAlert >= 1)) errors.push('JOB_FAIL_ALERT must be at least 1');
  if (!(CFG.jobStuckMs >= 1000)) errors.push('JOB_STUCK_MS must be at least 1000');
  for (const [k, v] of [['DB_STATEMENT_MS', CFG.dbStatementMs], ['DB_LOCK_MS', CFG.dbLockMs], ['DB_IDLE_TX_MS', CFG.dbIdleTxMs], ['DB_SLOW_MS', CFG.dbSlowMs]])
    if (!(Number.isInteger(v) && v >= 1000)) errors.push(`${k} must be a whole number of milliseconds, at least 1000`);
  for (const [k, v] of [['TWO_PERSON_LAMPORTS', CFG.twoPersonLamports], ['TWO_PERSON_WITHDRAW_LAMPORTS', CFG.twoPersonWithdrawLamports], ['TWO_PERSON_DAY_LAMPORTS', CFG.twoPersonDayLamports], ['TWO_PERSON_WITHDRAW_DAY_LAMPORTS', CFG.twoPersonWithdrawDayLamports]])
    if (!(Number.isSafeInteger(v) && v >= 0)) errors.push(`${k} must be a whole number of lamports (0: every amount)`);
  if (!(CFG.moveWaitHours >= 0 && CFG.moveWaitHours <= 24 * 90)) errors.push('MOVE_WAIT_HOURS must be from 0 to 2160');
  else if (mainnet && CFG.moveWaitHours < 24) errors.push('MOVE_WAIT_HOURS must be at least 24 on mainnet: a wallet move is how someone posing as a player would take their balance, and the wait is the owner\'s chance to stop it');
  if (!(CFG.dbBusyAlert >= 1)) errors.push('DB_BUSY_ALERT must be at least 1');
  if (!(CFG.dbLostAlert >= 1)) errors.push('DB_LOST_ALERT must be at least 1');
  if (!(CFG.exportStallMs >= 1000 && CFG.exportStallMs <= 600_000)) errors.push('EXPORT_STALL_MS must be from 1000 to 600000');
  if (!(CFG.shutdownWaitMs >= 1000 && CFG.shutdownWaitMs <= 60_000)) errors.push('SHUTDOWN_WAIT_MS must be from 1000 to 60000');
  // under 5 s a long report or a big replay could trip it; past 10 minutes players would have given up long before
  if (!(CFG.watchdogMs === 0 || (CFG.watchdogMs >= 5000 && CFG.watchdogMs <= 600_000))) errors.push('WATCHDOG_MS must be 0 (off) or from 5000 to 600000');
  if (!(Number.isInteger(CFG.newAccountsHourAlert) && CFG.newAccountsHourAlert >= 0)) errors.push('NEW_ACCOUNTS_HOUR_ALERT must be a whole number: how many first sign-ins in an hour raise an alert (0 for never)');
  if (!(Number.isInteger(CFG.newAccountsDayAlert) && CFG.newAccountsDayAlert >= 0)) errors.push('NEW_ACCOUNTS_DAY_ALERT must be a whole number: how many accounts made in 24 hours raise an alert (0 for never)');
  else if (CFG.newAccountsDayAlert && CFG.newAccountsHourAlert && CFG.newAccountsDayAlert <= CFG.newAccountsHourAlert) warnings.push('NEW_ACCOUNTS_DAY_ALERT is not above NEW_ACCOUNTS_HOUR_ALERT: the daily alert is meant to catch a steady farm kept under the hourly line, so set it higher (the default is 2000 a day against 300 an hour)');
  if (!(Number.isInteger(CFG.schemaAheadOk) && CFG.schemaAheadOk >= 0)) errors.push('SCHEMA_AHEAD_OK must be a whole number: the schema version of the newer release whose database this older one may start on (0 for never)');
  if (!(CFG.serverLockWaitMs >= 0 && CFG.serverLockWaitMs <= 600_000)) errors.push('SERVER_LOCK_WAIT_MS must be from 0 to 600000');
  if (!(CFG.serverLockStaleMs >= 10_000 && CFG.serverLockStaleMs <= 3_600_000)) errors.push('SERVER_LOCK_STALE_MS must be from 10000 to 3600000 (a running server is heard from every 3 s)');
  if (!(Number.isInteger(CFG.adminRefusedAlert) && CFG.adminRefusedAlert >= 1)) errors.push('ADMIN_REFUSED_ALERT must be a whole number, at least 1');
  if (CFG.dbSlowMs < CFG.dbStatementMs) errors.push('DB_SLOW_MS must be at least DB_STATEMENT_MS: it is the longer limit for the long jobs');
  if (CFG.dbLockMs >= CFG.dbStatementMs) errors.push('DB_LOCK_MS must be shorter than DB_STATEMENT_MS, so a wait for a lock ends as "busy, try again"');
  if (!(CFG.backupMaxAgeHours > 0)) errors.push('BACKUP_MAX_AGE_HOURS must be above 0');
  if (!(CFG.backupCheckMs >= 1000)) errors.push('BACKUP_CHECK_MS must be at least 1000');
  if (!(CFG.diskMinFreePct >= 0 && CFG.diskMinFreePct <= 100)) errors.push('DISK_MIN_FREE_PCT must be from 0 to 100');
  // 0 would switch the limit off (Node's 5 minutes, or none); under a second would drop players on slow phones
  if (!(CFG.requestTimeoutMs >= 1_000 && CFG.requestTimeoutMs <= 600_000)) errors.push('REQUEST_TIMEOUT_MS must be between 1000 and 600000 (30000 is the default)');
  if (!(CFG.priorityFee >= 0) || !(CFG.priorityFeeMax >= 0)) errors.push('PRIORITY_FEE_MICROLAMPORTS and PRIORITY_FEE_MAX_MICROLAMPORTS must be 0 or more');
  if (CFG.priorityFeeMax > 0 && CFG.priorityFeeMax < CFG.priorityFee) errors.push('PRIORITY_FEE_MAX_MICROLAMPORTS can\'t be below PRIORITY_FEE_MICROLAMPORTS');
  if (CFG.priorityFeeMax > 100_000_000) errors.push('PRIORITY_FEE_MAX_MICROLAMPORTS can\'t be above 100000000 (0.0001 SOL a transfer)');
  // a user name and password in an RPC address never work (fetch refuses such an address) and the refusal printed the
  // whole address, password included, in the logs (security round 227). Neither message here repeats the address
  for (const [k, list] of [['RPC_URL', [CFG.rpc]], ['RPC_URL_BACKUP', CFG.rpcBackup]]) for (const a of list) {
    let u = null; try { u = new URL(a); } catch { if (k === 'RPC_URL') errors.push('RPC_URL is not a valid web address'); }
    if (u && (u.username || u.password)) errors.push(`${k} can't carry a user name or password: put the provider's key in its path or query, as the provider shows it`);
  }
  if (CFG.adminToken && CFG.adminToken.length < 32) errors.push('ADMIN_TOKEN must be at least 32 characters');
  if (CFG.adminToken) CFG.adminKeys.push({ name: 'admin', token: CFG.adminToken, role: 'admin' });
  for (const [k, role] of [['ADMIN_TOKENS', 'admin'], ['SUPPORT_TOKENS', 'support']]) {
    for (const e of list(k)) {
      const i = e.indexOf('='), name = i > 0 ? e.slice(0, i).trim() : '', token = i > 0 ? e.slice(i + 1).trim() : '';
      if (!/^[A-Za-z0-9._-]{1,32}$/.test(name)) { errors.push(`${k}: each entry is name=token, the name letters, digits, . _ or - (up to 32)`); continue; }
      if (token.length < 32) { errors.push(`${k}: the token for ${name} must be at least 32 characters`); continue; }
      CFG.adminKeys.push({ name, token, role });
    }
  }
  {
    const names = CFG.adminKeys.map((x) => x.name), tokens = CFG.adminKeys.map((x) => x.token);
    if (new Set(names).size !== names.length) errors.push('ADMIN_TOKEN, ADMIN_TOKENS and SUPPORT_TOKENS: each name once (ADMIN_TOKEN is "admin")');
    if (new Set(tokens).size !== tokens.length) errors.push('ADMIN_TOKEN, ADMIN_TOKENS and SUPPORT_TOKENS: each token once');
  }
  if (CFG.tokenSecret && CFG.tokenSecret.length < 32) errors.push('TOKEN_SECRET must be at least 32 characters');
  if (CFG.metricsToken && CFG.metricsToken.length < 32) errors.push('METRICS_TOKEN must be at least 32 characters');
  if (CFG.metricsToken && (CFG.adminKeys.some((k) => k.token === CFG.metricsToken) || CFG.metricsToken === CFG.tokenSecret)) errors.push('METRICS_TOKEN must be its own token, not an operator token or TOKEN_SECRET: the scraper keeps it, and it should open nothing but the graphs');
  if (!(Number.isInteger(CFG.restartLoopAlert) && (CFG.restartLoopAlert === 0 || CFG.restartLoopAlert >= 2))) errors.push('RESTART_LOOP_ALERT must be 0 (never) or a whole number from 2: how many starts within RESTART_LOOP_MS raise an alert that the server may be crashing and restarting');
  if (!(Number.isInteger(CFG.restartLoopMs) && CFG.restartLoopMs >= 60_000 && CFG.restartLoopMs <= 24 * 60 * 60_000)) errors.push('RESTART_LOOP_MS must be from 60000 (a minute) to 86400000 (a day): the window in which RESTART_LOOP_ALERT starts raise an alert');
  // a range, a host name or two addresses with a space between never match a request, so the operator would be locked
  // out of their own API at the worst moment, told only that someone may be guessing tokens (security round 271)
  { const odd = CFG.adminIps.filter((a) => !isIP(a));
    if (odd.length) (mainnet ? errors : warnings).push(`ADMIN_IPS holds ${odd.map((a) => JSON.stringify(a.slice(0, 60))).join(', ')}, which ${odd.length > 1 ? 'aren\'t IP addresses' : 'isn\'t an IP address'}: only single addresses, separated by commas, are read (no ranges like 203.0.113.0/24, no host names), so the operator API would refuse every request meant to come from there`); }
  // the dev endpoints (/api/dev/*) need no sign-in: on a test server others can reach, a stranger could hold it frozen
  // for two minutes a call, move its clock an hour a call and close today's pot (security round 670)
  if (!mainnet && !mock && env.DEV_ENDPOINTS === '1') warnings.push('DEV_ENDPOINTS is on: anyone who can reach this server can freeze it for two minutes at a time, move its clock and close today\'s pot without signing in. Keep it to servers only you can reach');
  if (mainnet) {
    // a real-money server: refuse anything that would be unsafe with real SOL
    if (mock) errors.push('MOCK_CHAIN can\'t be used on mainnet');
    if (CFG.restartLoopAlert === 0) warnings.push('RESTART_LOOP_ALERT is 0: a server that keeps crashing and being started again says nothing beyond each start, and with ALERT_ON_START off not even that');
    if (CFG.newAccountsDayAlert === 0) warnings.push('NEW_ACCOUNTS_DAY_ALERT is 0: a farm of accounts kept just under the hourly alert goes unnoticed all day');
    if (CFG.newAccountsHourAlert === 0) warnings.push('NEW_ACCOUNTS_HOUR_ALERT is 0: nobody is told when a flood of new wallets starts signing in (a farm of accounts, or a stranger filling the database)');
    if (env.DEV_ENDPOINTS === '1') errors.push('DEV_ENDPOINTS can\'t be used on mainnet');
    if (!CFG.databaseUrl) errors.push('DATABASE_URL is required on mainnet');
    // the deploy kit's .env.example sets POSTGRES_PASSWORD=change-me, which the repository shows to everyone: a server
    // started on it (or on another stock password) has a database password anyone can read (security round 228)
    { let pw = ''; try { pw = decodeURIComponent(new URL(CFG.databaseUrl).password || ''); } catch { /* no password, or not a URL */ }
      if (pw && (/^(change-?me|changeit|password|postgres|soldunk|admin|secret|pw|pass)$/i.test(pw) || new Set(pw).size < 8))
        errors.push('The database password in DATABASE_URL (POSTGRES_PASSWORD in the deploy kit) is the example\'s or guessable: make it with openssl rand -hex 24'); }
    // The server needs one database password, its own role's, in DATABASE_URL. The deploy kit's docker-compose loaded the
    // whole .env into the app, and that held the database superuser's password (POSTGRES_PASSWORD) and the command that
    // copies backups off the server (BACKUP_COPY_CMD, which can carry the storage's keys): a bug that ran code in the app
    // could read them, connect as the superuser and run shell commands on the database server, which the app's own
    // limited role (launch prep round 107) is there to stop, or delete the off-site backups (launch prep round 110).
    for (const [k, what] of [['POSTGRES_PASSWORD', 'the database superuser\'s password'], ['BACKUP_COPY_CMD', 'the command that copies backups off the server (and the storage keys it may hold)']])
      if (env[k]) errors.push(`${k} is in the server's environment: that is ${what}, which the server never uses, and anything that runs code in it could read it. Blank it for the app (the bundled docker-compose sets it to "" for the app service) and keep it only where it is used`);
    if (!CFG.tokenSecret) errors.push('TOKEN_SECRET is required on mainnet (at least 32 random characters)');
    if (!CFG.adminKeys.some((x) => x.role === 'admin')) errors.push('ADMIN_TOKEN (or ADMIN_TOKENS) is required on mainnet (at least 32 random characters)');
    else if (!CFG.adminIps.length) warnings.push('ADMIN_IPS is not set: the operator API (which credits SOL and approves withdrawals) answers from anywhere, so a stolen token works from anywhere. Set it to the addresses you work from; until then, each new address a token is used from raises an alert');
    if (CFG.adminKeys.some((x) => x.role === 'admin') && CFG.adminKeys.filter((x) => x.role === 'admin').length < 2) warnings.push('Only one admin token: big credits by hand and big withdrawal approvals need no second person. Give two people their own token in ADMIN_TOKENS');
    // a long secret can still be guessable ("aaaa…", a word repeated); random hex of 32+ has far more than 10 different characters
    const named = [['TOKEN_SECRET', CFG.tokenSecret], ...CFG.adminKeys.map((k) => [k.name === 'admin' ? 'ADMIN_TOKEN' : 'ADMIN_TOKENS (' + k.name + ')', k.token]), ['ORIGIN_SECRET', CFG.originSecret], ['METRICS_TOKEN', CFG.metricsToken]].filter(([, v]) => v);
    for (const [k, v] of named) if (new Set(v).size < 10) errors.push(k + ' looks guessable (fewer than 10 different characters): make it with openssl rand -hex 32');
    // one value in two places means one leak opens both: the CDN holds ORIGIN_SECRET, and the admin token is the operator's password
    // (operator tokens among themselves, and METRICS_TOKEN against them or TOKEN_SECRET, are refused above with their own words)
    for (let i = 0; i < named.length; i++) for (let j = i + 1; j < named.length; j++) {
      if (named[i][1] === named[j][1] && !(/^ADMIN/.test(named[i][0]) && /^ADMIN/.test(named[j][0])) && !(named[j][0] === 'METRICS_TOKEN' && named[i][0] !== 'ORIGIN_SECRET')) errors.push(named[i][0] + ' and ' + named[j][0] + ' must be different secrets');
    }
    if (!CFG.houseSecret && !CFG.houseKeyFile) errors.push('HOUSE_SECRET or HOUSE_KEY_FILE is required on mainnet (the server never makes a mainnet key itself)');
    else if (CFG.houseSecret) warnings.push('HOUSE_SECRET holds the hot wallet key in an environment variable, which `docker inspect` and anything that reads the process environment can show. Put it in a file and set HOUSE_KEY_FILE (the bundled docker-compose does)');
    if (!CFG.coldAddress) errors.push('COLD_ADDRESS is required on mainnet (sweeps from the hot wallet go there; use a multisig vault)');
    if (!/^https:\/\//.test(publicUrl)) errors.push('PUBLIC_URL must be the https:// address players use');
    if (CFG.minRealtime < 0.8) errors.push('MIN_REALTIME can\'t be below 0.8 on mainnet');
    if (!(CFG.restartGraceMs >= 0 && CFG.restartGraceMs <= 300_000)) errors.push('RESTART_GRACE_MS must be from 0 to 300000 on mainnet');
    if (!(CFG.clockDriftMaxS > 0 && CFG.clockDriftMaxS <= 3600)) errors.push('CLOCK_DRIFT_MAX_S must be between 1 and 3600 on mainnet');
    if (!(CFG.maxLateMs <= 30_000) || !(CFG.lateRatio <= 0.5)) errors.push('MAX_LATE_MS can\'t be above 30000, or LATE_RATIO above 0.5, on mainnet (they bound slow-motion play)');
    // launch prep round 85: switches that turn a protection off for everyone, which nothing on mainnet refused
    // security round 496: three more that turned one off with nothing said (a .env copied from a test setup, where they
    // are 0 to keep tests quick): the cap on open bets from one network (round 135: without it a flood of tiny parked bets
    // from new wallets ties up all the house's cover), and the pauses when the house loses far more than chance allows
    if (!(CFG.netCoverShare > 0)) warnings.push('NET_COVER_SHARE=0: open bets from one network can hold all the cover the house has free, so a flood of small bets from new wallets on one network can stop everyone else playing the bigger bets. The bundled value is 0.2');
    if (CFG.netCoverShare > 0 && !(CFG.net48CoverShare > 0)) warnings.push('NET48_COVER_SHARE=0: one free IPv6 tunnel (a /48 is 65,536 networks to the per-network cap) can park enough small bets to hold all the cover the house has free. The bundled value is 0.4 (security round 630)');
    if (!CFG.houseLossHourShare && !CFG.houseLossDayShare) warnings.push('HOUSE_LOSS_HOUR_SHARE=0 and HOUSE_LOSS_DAY_SHARE=0: play never pauses itself, however much the house loses in an hour or a day (a bug in the payouts, or a bot nobody has caught yet, keeps being paid). The bundled values are 0.2 and 0.35');
    else if (!CFG.houseLossHourShare || !CFG.houseLossDayShare) warnings.push(`${!CFG.houseLossHourShare ? 'HOUSE_LOSS_HOUR_SHARE' : 'HOUSE_LOSS_DAY_SHARE'}=0: play pauses itself on the house's ${!CFG.houseLossHourShare ? 'daily' : 'hourly'} losses only (the bundled values are 0.2 an hour and 0.35 a day)`);
    if (!CFG.rateLimit) errors.push('RATE_LIMIT=0 can\'t be used on mainnet: it lets anyone try sign-ins, claims, withdrawals and operator tokens as fast as they like');
    if (CFG.csp === 'off') errors.push('CSP=off can\'t be used on mainnet: a script slipped into the page (an ad, a hacked CDN file) could ask the wallet to sign anything. Use report-only while you look into what it blocks');
    else if (CFG.csp === 'report-only') warnings.push('CSP=report-only: the page\'s script rules are reported but not enforced. Turn it back on once the reports are clean');
    if (!(CFG.resendGapMs >= 4000)) errors.push('RESEND_GAP_MS can\'t be below 4000 on mainnet: two looks this far apart must both miss an expired withdrawal before it is signed again, and a shorter gap lets one slow provider\'s miss pay it twice');
    if (CFG.withdrawCommitment !== 'finalized') warnings.push('WITHDRAW_COMMITMENT=' + CFG.withdrawCommitment + ' counts a withdrawal as sent before it is final: one dropped on a fork is never paid and never sent again');
    if (CFG.reserveGapLamports > 10e9) warnings.push(`RESERVE_GAP_LAMPORTS is ${CFG.reserveGapLamports}: two providers may give the house's balance ${(CFG.reserveGapLamports / 1e9).toFixed(0)} SOL apart before anyone is told (the default is 1 SOL)`);
    if (CFG.trustProxy === true) errors.push('TRUST_PROXY=true can\'t be used on mainnet: it believes any X-Forwarded-For a player sends, so the admin IP list and the rate limits can be faked. Set it to the number of proxies in front (1 for the bundled Caddy; with Cloudflare also set IP_HEADER=cf-connecting-ip)');
    if (env.BLOCKED_COUNTRIES === undefined) errors.push('Set BLOCKED_COUNTRIES on mainnet: the country codes to refuse (or "none" to block none, after legal advice)');
    if (!env.RPC_URL) errors.push('RPC_URL is required on mainnet (a dedicated RPC provider; the public endpoint is rate-limited)');
    { const l = linkChecks(CFG); errors.push(...l.errors); warnings.push(...l.warnings); }
    if (!CFG.blockedWalletsFile && !CFG.blockedWallets.length) warnings.push('BLOCKED_WALLETS_FILE is not set: no wallet is screened against a sanctions list (put the sanctioned Solana addresses, from OFAC\'s SDN list or a screening provider, one per line in a file)');
    if (!CFG.watchDeposits) warnings.push('WATCH_DEPOSITS=0: deposits a player\'s page never confirmed aren\'t credited, and a transaction someone else signs with the hot wallet key goes unnoticed');
    if (!CFG.pauseOnUnknownSend) warnings.push('PAUSE_ON_UNKNOWN_SEND=0: withdrawals keep going after the hot wallet signs a transaction the server didn\'t make');
    if (!CFG.evacuateOnUnknownSend) warnings.push('EVACUATE_ON_UNKNOWN_SEND=0: after the hot wallet signs a transaction the server didn\'t make, what\'s left in it stays there for whoever else holds the key until someone runs admin evacuate');
    // providers are counted by host: two addresses on one host (another API key, another path) are the same company, so
    // a deposit it made up would be "confirmed" by itself, and an outage takes both down (security round 146)
    const rpcHostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return u; } };
    const rpcHosts = [...new Set([CFG.rpc, ...CFG.rpcBackup].map(rpcHostOf))];
    const rpcShared = [...new Set([CFG.rpc, ...CFG.rpcBackup].map(rpcHostOf).filter((h, i, a) => a.indexOf(h) !== i))];
    if (CFG.rpcBackup.length && rpcHosts.length < 2) warnings.push(`RPC_URL and RPC_URL_BACKUP are all on ${rpcHosts[0]}: that is one provider, so a deposit it made up (hacked, or lying) would be confirmed by itself, and one outage stops them all. Put the backup with another company`);
    else if (rpcShared.length) warnings.push(`More than one RPC address is on ${rpcShared.join(', ')}: they count as one provider (deposits are confirmed by the other company first, but an outage there takes them all down). Put each backup with a different company`);
    if (!CFG.rpcBackup.length) warnings.push('RPC_URL_BACKUP is not set: if the one RPC provider goes down, deposits and withdrawals stop until it is back, and every deposit is credited on that one provider\'s word, so a provider that is hacked or lies could make up deposits for the house to pay out, or hide a withdrawal that landed so it is paid again, or raise the bankroll it reports so bets grow past what the house can pay (add a second provider, from another company)');
    else if (!(CFG.depositCrossCheck > 0)) warnings.push('DEPOSIT_CROSSCHECK_LAMPORTS=0: deposits are credited on one RPC provider\'s word, so a provider that is hacked or lies could make up deposits for the house to pay out');
    else if (rpcHosts.length === 2) warnings.push('One RPC_URL_BACKUP: every deposit is confirmed by a second provider, so while either provider is down deposits wait (they are credited once it is back). A second backup, from a third company, keeps them flowing');
    if (CFG.rpcBackup.length && CFG.reserveCrossCheck === 0) warnings.push('RESERVE_CROSSCHECK=0: the bankroll is read from one RPC provider only, so a provider that is hacked or lies could raise the largest bet past what the house can pay');
    if (CFG.access === 'allowlist' && !CFG.fundsMax) warnings.push('A closed beta with no PLAYER_FUNDS_MAX_LAMPORTS: nothing caps how much of the players\' SOL the server holds while it is new (the launch guide suggests 100 SOL, with BALANCE_MAX_LAMPORTS at 5 SOL)');
    if (CFG.depositCommitment !== 'finalized') warnings.push('DEPOSIT_COMMITMENT=confirmed credits deposits before they are final');
    if (!CFG.trustProxy && !CFG.ipHeader) warnings.push('TRUST_PROXY is not set: behind a proxy every player shares one address, so the rate limits count them together (set it to the number of proxies in front, 1 for the bundled Caddy)');
    // IP_HEADER believed from anyone who reaches the server is TRUST_PROXY=true's hole again: a made-up header passes
    // ADMIN_IPS and dodges every rate limit, and the bundled docker-compose opens ports 80 and 443 even with a tunnel
    // (security round 154). So on mainnet it needs ORIGIN_SECRET, or ORIGIN_PRIVATE=1 saying the ports are closed
    if (CFG.ipHeader && !CFG.originSecret && !CFG.originPrivate) errors.push('IP_HEADER is set without ORIGIN_SECRET: anyone who reaches the server directly can send that header, pass ADMIN_IPS with a stolen operator token and dodge the rate limits. Set ORIGIN_SECRET (a Cloudflare Transform Rule adds x-origin-secret), or, with a Cloudflare Tunnel and ports 80 and 443 closed, ORIGIN_PRIVATE=1');
    if (CFG.ipHeader && !CFG.originSecret && CFG.originPrivate) warnings.push('ORIGIN_PRIVATE=1: IP_HEADER is believed from anyone who reaches the server. The bundled docker-compose opens ports 80 and 443: remove them (the tunnel reaches Caddy inside), and check from outside that the server doesn\'t answer');
    if (CFG.trustProxy >= 2 && !CFG.ipHeader) warnings.push('TRUST_PROXY is 2 or more but IP_HEADER is not set: the bundled Caddy passes on only the address that reached it, so behind Cloudflare every player gets a Cloudflare address. Set IP_HEADER=cf-connecting-ip');
    if (!CFG.alertWebhook) warnings.push('ALERT_WEBHOOK_URL is not set: nobody will hear about held withdrawals, a low hot wallet or big wins');
    if (!CFG.backupStatusFile) warnings.push('BACKUP_STATUS_FILE is not set: nobody hears if the nightly backups stop or fail to copy off the server (the bundled setup uses /backups/status.json; a managed database with its own backups can leave it off)');
    if (!CFG.metricsToken) warnings.push('METRICS_TOKEN is not set: no graphs of errors, answer times, the withdrawal queue or the cover over what players are owed (GET /metrics)');
    if (CFG.watchdogMs === 0) warnings.push('WATCHDOG_MS=0: a server whose event loop gets stuck stays up answering nothing until someone restarts it (Docker doesn\'t restart a container for failing its health check)');
    if (!CFG.heartbeatUrl) warnings.push('HEARTBEAT_URL is not set: if the server crashes or freezes, nothing will tell you (alerts come from the server itself)');
    else if (!CFG.heartbeatUrl.startsWith('https://')) errors.push('HEARTBEAT_URL must be https on mainnet');
    if (!CFG.originSecret) warnings.push('ORIGIN_SECRET is not set: make sure only your proxy can reach the server, or the country header can be faked');
    if (!CFG.termsVersion) warnings.push('TERMS_VERSION is not set: players are never asked to confirm their age or accept the terms');
    else if (!/^https:\/\//.test(CFG.termsUrl)) warnings.push('TERMS_URL is not an https:// address: players can\'t read the terms they accept');
    // the daily withdrawal limits are what holds a bot that beats the new-account review to a few SOL a day (security
    // round 123: 2.4 SOL out instead of 24.4 with deploy/.env.example's 5 SOL a player and 20 SOL in all), so a mainnet
    // server doesn't start without both
    if (!CFG.withdrawDayUser) errors.push('WITHDRAW_DAY_USER_LAMPORTS is required on mainnet: a player\'s automatic withdrawals per day, past which they wait for review (deploy/.env.example has 5 SOL)');
    if (!CFG.withdrawDayTotal) errors.push('WITHDRAW_DAY_TOTAL_LAMPORTS is required on mainnet: everyone\'s automatic withdrawals per day, the circuit breaker (deploy/.env.example has 20 SOL)');
    if (CFG.withdrawDayUser && CFG.withdrawDayTotal && CFG.withdrawDayUser > CFG.withdrawDayTotal) warnings.push('WITHDRAW_DAY_USER_LAMPORTS is above WITHDRAW_DAY_TOTAL_LAMPORTS: one player could use the whole day\'s limit');
    if (!CFG.winReview) warnings.push('WIN_REVIEW_LAMPORTS is 0: a player can take out any amount of winnings without a person looking, until the winner check limits them');
    // the checks that hold a bot's winnings (security rounds 119 to 125) are on by default, so only a slip in the settings
    // turns one off or sets it past where it was measured: say so before real SOL rides on it (launch prep round 62)
    if (!CFG.newWinReview) warnings.push('NEW_WIN_REVIEW_LAMPORTS is 0: a new account can take its winnings out before the tap and winner checks can judge it (a bot that plans each level from its seed won 88x on Easy, security round 119), and winnings from duels and the pot go out with no person looking at any size (round 558)');
    else if (!CFG.newWinResults) warnings.push('NEW_WIN_RESULTS is 0: the new-account review ends as soon as the tap check has its rings, before the winner check can judge the account (a bot that plans each level flies like a person)');
    else if (CFG.newWinSoftX <= 1 || CFG.newWinSoftZ > 3) warnings.push(`NEW_WIN_SOFT_X is ${CFG.newWinSoftX} and NEW_WIN_SOFT_Z ${CFG.newWinSoftZ}: the new-account review ends when the winner check first judges, so a pro that has not crossed its line yet can take its winnings out unreviewed in the runs before it does (security rounds 537 and 539; defaults 2 and 2)`);
    if (!CFG.youngProfit) warnings.push('YOUNG_PROFIT_LAMPORTS is 0: one skilled player with many fresh wallets takes the edge of each until the winner check catches it, with no shared budget for new accounts, and a new account may lose in duels and the pot more than it put in, so house winnings can be passed on through them (security round 630)');
    if (CFG.sharpRtp > 1.15) warnings.push(`SHARP_RTP is ${CFG.sharpRtp}: above 1.15 an Easy pro who cashes out at checkpoint 3 keeps about 112% and is never limited (1.08 was measured)`);
    if (CFG.sharpZ > 6 || CFG.sharpZMinRuns > 300 || CFG.sharpMinRuns > 500) warnings.push(`The winner check is set looser than was measured (SHARP_Z ${CFG.sharpZ}, SHARP_Z_MIN_RUNS ${CFG.sharpZMinRuns}, SHARP_MIN_RUNS ${CFG.sharpMinRuns}; measured at 4.5, 75 and 150): a steady winner plays much longer before it is limited`);
    // the tap-timing score runs from 0 to 1, so BOT_SCORE_REVIEW=80 (a percent) would never hold anyone; tests set 2 to
    // turn the check off, which a real-money server must not (security round 236: these three were warnings here)
    if (!(CFG.botReview > 0 && CFG.botReview <= 1)) errors.push('BOT_SCORE_REVIEW must be above 0 and at most 1 on mainnet (the score runs from 0 to 1, so a higher value never holds anyone)');
    if (CFG.botReview >= 1) warnings.push('BOT_SCORE_REVIEW is 1 or more: the tap-timing check never holds anyone (scores run from 0 to 1)');
    if (CFG.tokenDays > 30) errors.push('TOKEN_DAYS can\'t be above 30 on mainnet (a stolen sign-in works that long)');
    if (CFG.playingTimeoutMs > 600_000) errors.push('PLAYING_TIMEOUT_MS can\'t be above 600000 on mainnet (a run left mid-level holds the house\'s cover that long)');
    // how long a run may sit unplayed or at a checkpoint, and a sign-in last: the defaults were set by security rounds
    // 135 to 142, and a slip back up reopens what they closed (launch prep round 84)
    if (CFG.playingTimeoutMs > 120_000) warnings.push(`PLAYING_TIMEOUT_MS is ${CFG.playingTimeoutMs}: a level left unplayed holds the house's cover for its whole bet that long, so a flood of tiny bets from new wallets can stop everyone else's play for less (security round 142 measured about 2.7 SOL an hour per 100 SOL of cover at 60000, the default)`);
    if (CFG.checkpointTimeoutMs > 60 * 60_000) warnings.push(`CHECKPOINT_TIMEOUT_MS is ${CFG.checkpointTimeoutMs}: a run left at a checkpoint holds cover for its cash-out that long (the default is 600000, 10 minutes)`);
    if (CFG.specialUnlock < Math.round(SP.UNLOCK * CFG.specialEntry)) warnings.push(`SPECIAL_UNLOCK_LAMPORTS is below ${Math.round(SP.UNLOCK * CFG.specialEntry)}: a strong player reaches the specials before their regular runs have raised where their levels start, so their first attempts there pay them more than about 90%`);
    // security round 122: a bot that plans each special from its seed cleared about 25 times the top stake per account
    // before the levels climbed to it (5 SOL at 0.2 SOL), all held for a person only while the account is new
    if (Math.max(...CFG.specialStakes) > 0.2 * LAMPORTS) warnings.push(`SPECIAL_MAX_STAKE_LAMPORTS is ${Math.max(...CFG.specialStakes) / LAMPORTS} SOL: a bot that plans each special from its seed clears about 25 times the top stake per account before the levels catch up (5 SOL at the bundled 0.2 SOL; security round 662)`);
    if (CFG.bigWin > 5 * LAMPORTS) warnings.push(`BIG_WIN_LAMPORTS is ${CFG.bigWin / LAMPORTS} SOL: past 5 SOL a deep Easy pro takes about 67 SOL an account before a person looks (about 42 at the 3 SOL the owner chose)`);
    // A check set far past its default is as off as one set to 0, which is warned about, but it went by without a word
    // (security round 173: a sweep of every setting at 0 and at 1e15 on mainnet). Past ten times the default, say so.
    if (CFG.depositCrossCheck > CFG.minDeposit) warnings.push(`DEPOSIT_CROSSCHECK_LAMPORTS is ${CFG.depositCrossCheck}: deposits under ${CFG.depositCrossCheck / LAMPORTS} SOL are credited on one RPC provider's word, so a provider that is hacked or lies could make them up (the default, 1, checks every deposit)`);
    for (const [k, v, max, what] of [
      ['WIN_REVIEW_LAMPORTS', CFG.winReview, sol(100), 'how far past what it put in any account may take winnings out before a person looks'],
      ['NEW_WIN_REVIEW_LAMPORTS', CFG.newWinReview, sol(5), 'how far past what it put in a new account may take winnings out before a person looks'],
      ['BIG_WIN_X', CFG.bigWinX, 2000, 'the multiplier that holds a big win for review'],
      ['BIG_WIN_X_MIN_LAMPORTS', CFG.bigWinXMin, sol(5), 'the smallest payout the multiplier rule holds for review'],
      ['HOUSE_LOSS_MIN_LAMPORTS', CFG.houseLossMinLamports, sol(10), 'the smallest house loss that pauses play'],
      ['TWO_PERSON_LAMPORTS', CFG.twoPersonLamports, sol(5), 'the balance change one admin may make alone'],
      ['TWO_PERSON_WITHDRAW_LAMPORTS', CFG.twoPersonWithdrawLamports, sol(100), 'the held withdrawal one admin may approve alone'],
      ['TWO_PERSON_DAY_LAMPORTS', CFG.twoPersonDayLamports, sol(10), 'what one admin may change alone in a day'],
      ['TWO_PERSON_WITHDRAW_DAY_LAMPORTS', CFG.twoPersonWithdrawDayLamports, sol(200), 'what one admin may approve alone in a day'],
      ['SEND_TRIES_REVIEW', CFG.sendTriesReview, 80, 'how often a failing withdrawal is signed again before a person looks'],
      ['NEW_ACCOUNTS_HOUR_ALERT', CFG.newAccountsHourAlert, 3000, 'how many new wallets in an hour raise an alert'],
      ['NEW_ACCOUNTS_DAY_ALERT', CFG.newAccountsDayAlert, 20000, 'how many new wallets in a day raise an alert'],
      ['RESTART_LOOP_ALERT', CFG.restartLoopAlert, 30, 'how many starts in a short time raise an alert that the server keeps crashing'],
      ['HIDDEN_ALERT_MS', CFG.hiddenAlertMs, 20 * 60_000, 'how long a deposit one provider hides goes unreported'],
      ['SECOND_LOOK_UNSEEN_MS', CFG.unseenMs, 20 * 60_000, 'how long a send the second provider hasn\'t seen goes unreported'],
      ['BACKUP_MAX_AGE_HOURS', CFG.backupMaxAgeHours, 260, 'how old the last backup may get before anyone hears'],
      ['BLOCKED_WALLETS_MAX_AGE_H', CFG.blockedWalletsMaxAgeH, 1680, 'how old the blocked wallets list may get before anyone hears'],
      ['CLOCK_DRIFT_ALERT_S', CFG.clockDriftAlertS, 300, 'how far the server\'s clock may drift from the chain\'s before anyone hears'],
      ['YOUNG_PROFIT_LAMPORTS', CFG.youngProfit, sol(250), 'what all new accounts together may take out past what they put in before their winners wait'],
      ['WITHDRAW_REVIEW_LAMPORTS', CFG.withdrawReview, sol(200), 'the withdrawal that waits for a person however the account looks'],
      ['DUEL_PAIR_MIN', CFG.duelPairMin, 30, 'how many duels two wallets play each other before the pair is looked at'],
      ['DUEL_PAIR_NET_LAMPORTS', CFG.duelPairNet, sol(10), 'how much one wallet may win from another in duels before the pair is looked at'],
      ['POT_PAIR_NET_LAMPORTS', CFG.potPairNet, sol(5), 'how much one wallet may win from another in pots before the pair is looked at'],
      ['DUEL_FANIN_LAMPORTS', CFG.duelFanInNet, sol(30), 'how much one wallet may win in duels from rivals who went out at the first ring before it is looked at'],
      ['BLOCKED_WALLETS_MAX_DROP', CFG.blockedWalletsMaxDrop, 50, 'how many addresses a new blocked wallets list may drop without a person accepting it'],
      ['ADMIN_REFUSED_ALERT', CFG.adminRefusedAlert, 100, 'how many refused operator sign-ins raise an alert']
    ]) if (v > max) warnings.push(`${k} is ${v}, more than ten times its default: it sets ${what}, so it may never apply`);
  }
  if (CFG.blockedCountries.length === 1 && CFG.blockedCountries[0] === 'NONE') CFG.blockedCountries = [];
  CFG.reservesFromCold = !CFG.reserveAddresses.length && !!CFG.coldAddress;
  if (CFG.reservesFromCold) CFG.reserveAddresses = [CFG.coldAddress];
  if (CFG.mainnet && !CFG.hotPin) warnings.push('HOT_PIN=0: a different hot wallet key at a start (a .env copied from devnet or staging, a key others may hold) is used at once for deposits and withdrawals. Leave HOT_PIN on, and confirm a new key with npm run admin -- hot-address <address>');
  return { CFG: Object.freeze(CFG), errors, warnings };
}
