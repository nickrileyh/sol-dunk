// Server configuration from the environment, with the checks that keep a real-money server from starting unsafely.
//
// Every setting is listed in deploy/.env.example. Amounts are in lamports (1 SOL = 1,000,000,000 lamports).
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const POTS = require('../../src/pots.cjs');
const MS = require('../../src/missions.cjs');
const SP = require('../../src/special.cjs');
const DU = require('../../src/duel.cjs');
const E = require('../../src/engine.cjs');
const here = path.dirname(fileURLToPath(import.meta.url));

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
    databaseUrl: env.DATABASE_URL || '',
    dataDir: env.DATA_DIR || path.join(here, '..', 'data'),
    publicUrl,
    domain: publicUrl ? new URL(publicUrl).host : (env.SIGNIN_DOMAIN || 'localhost'),
    trustProxy: env.TRUST_PROXY === undefined || env.TRUST_PROXY === '' ? 0 : (/^\d+$/.test(env.TRUST_PROXY) ? Number(env.TRUST_PROXY) : env.TRUST_PROXY === 'true'),
    tokenSecret: env.TOKEN_SECRET || '',
    tokenDays: num('TOKEN_DAYS', 7),
    adminToken: env.ADMIN_TOKEN || '',
    adminIps: list('ADMIN_IPS'),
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
    reserveAddresses: list('RESERVE_ADDRESSES'),   // other house addresses counted in the bankroll (defaults to the cold one)
    hotMin: num('HOT_MIN_LAMPORTS', sol(2)),         // alert below this
    hotTarget: num('HOT_TARGET_LAMPORTS', sol(5)),   // a sweep leaves this much
    hotMax: num('HOT_MAX_LAMPORTS', sol(10)),        // sweep the excess above this to the cold address
    priorityFee: num('PRIORITY_FEE_MICROLAMPORTS', mainnet ? 20_000 : 0), // compute-unit price for house transactions

    // bets and the bankroll
    minBet: num('MIN_BET_LAMPORTS', 1_000_000),
    maxBet: num('MAX_BET_LAMPORTS', 1_000_000_000),
    easyMaxBet: num('EASY_MAX_BET_LAMPORTS', Math.round(E.DIFFS.find((d) => d.id === 'easy').betCap * LAMPORTS)), // Easy's own top bet: a skilled Easy player's slow edge stays small per account before the winner flag catches it
    maxPayout: num('MAX_PAYOUT_LAMPORTS', 50_000_000_000),
    riskFraction: num('RISK_FRACTION', 0.05),
    netCoverShare: num('NET_COVER_SHARE', 0.2),    // open runs and specials from one network may hold at most this share of the cover others leave free (0: off)        // one bet's biggest possible win may use at most this share of the free bankroll
    net48CoverShare: num('NET48_COVER_SHARE', 0.4), // and all of one IPv6 /48 together at most this share (round 205: a free tunnel /48 is 65,536 /64s; 0: off)
    mockReserve: num('MOCK_RESERVE_LAMPORTS', 1_000_000 * LAMPORTS),

    // deposits
    minDeposit: num('MIN_DEPOSIT_LAMPORTS', 10_000_000),
    depositCommitment: env.DEPOSIT_COMMITMENT || (mainnet ? 'finalized' : 'confirmed'),
    depositDayLimit: num('DEPOSIT_DAY_LIMIT_LAMPORTS', 0),     // per player per UTC day, 0 = none
    depositWaitMs: num('DEPOSIT_WAIT_MS', 45_000),
    depositScan: { pages: num('DEPOSIT_SCAN_PAGES', 20), limit: num('DEPOSIT_SCAN_PAGE', 1000) }, // what one look of the deposit watcher reads
    depositWaiters: num('DEPOSIT_WAITERS', 20), // deposit confirmations allowed to wait for the chain at once
    depositNetLookups: num('DEPOSIT_NET_LOOKUPS', 30), // deposit confirmations one network may have looked up on chain a minute (0: no limit)
    depositNet48Lookups: num('DEPOSIT_NET48_LOOKUPS', 120), // and all of one IPv6 /48 together (round 206; 0: no /48 limit)
    watchDeposits: env.WATCH_DEPOSITS !== '0',

    // withdrawals
    minWithdraw: num('MIN_WITHDRAW_LAMPORTS', 10_000_000),
    withdrawReview: num('WITHDRAW_REVIEW_LAMPORTS', 20_000_000_000), // one withdrawal this big waits for review
    withdrawReviewOpen: num('WITHDRAW_REVIEW_OPEN', 3),               // a player's withdrawals waiting for review at once (round 334)
    withdrawDayUser: num('WITHDRAW_DAY_USER_LAMPORTS', 0),     // a player's automatic withdrawals per UTC day; more waits for review (0 = none)
    withdrawDayTotal: num('WITHDRAW_DAY_TOTAL_LAMPORTS', 0),   // everyone's automatic withdrawals per UTC day: a circuit breaker (0 = none)
    withdrawWaitMs: num('WITHDRAW_WAIT_MS', 15_000),
    withdrawCommitment: env.WITHDRAW_COMMITMENT || (mainnet ? 'finalized' : 'confirmed'), // when a withdrawal counts as sent
    resendGapMs: num('RESEND_GAP_MS', 8000),                   // two looks this far apart must both find an expired transfer gone before it is signed again
    kycWithdraw: num('KYC_WITHDRAW_LAMPORTS', 0),              // lifetime withdrawals above this need a verified identity (0 = off)

    // abuse
    minRealtime: num('MIN_REALTIME', 0.9),
    dbPoolMax: num('DB_POOL_MAX', 20),                         // database connections the server may hold (a managed database caps them; the tests run with 1, security round 382)
    dbWaitMs: num('DB_WAIT_MS', 15_000),                       // the longest a request waits for a free database connection before it fails (security round 384: a freeze becomes errors)
    maxLateMs: num('MAX_LATE_MS', 10_000),                     // a level handed in later than its game time plus this is void (slow motion, pauses)
    lateRatio: num('LATE_RATIO', 0.1),                         // ... plus this share of its game time, for a phone that drops frames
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
    geoHeader: (env.GEO_HEADER || 'cf-ipcountry').toLowerCase(),
    geoRequired: env.GEO_REQUIRED === '1',
    rateLimit: env.RATE_LIMIT !== '0',
    csp: env.CSP || 'on',                                      // on | report-only | off

    // monitoring
    alertWebhook: env.ALERT_WEBHOOK_URL || '',
    alertWindowMs: num('ALERT_WINDOW_MS', 10 * 60 * 1000),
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
  if (!(CFG.netCoverShare >= 0 && CFG.netCoverShare <= 1)) errors.push('NET_COVER_SHARE must be between 0 and 1');
  if (!(CFG.net48CoverShare >= 0 && CFG.net48CoverShare <= 1)) errors.push('NET48_COVER_SHARE must be between 0 and 1');
  if (!(CFG.minBet > 0 && CFG.minBet <= CFG.maxBet)) errors.push('MIN_BET_LAMPORTS must be above 0 and at most MAX_BET_LAMPORTS');
  if (!(CFG.easyMaxBet >= CFG.minBet)) errors.push('EASY_MAX_BET_LAMPORTS must be at least MIN_BET_LAMPORTS');
  if (CFG.youngProfit && !(CFG.youngDays > 0)) errors.push('YOUNG_DAYS must be above 0 while YOUNG_PROFIT_LAMPORTS is set');
  if (!(CFG.hotMin <= CFG.hotTarget && CFG.hotTarget <= CFG.hotMax)) errors.push('Need HOT_MIN_LAMPORTS <= HOT_TARGET_LAMPORTS <= HOT_MAX_LAMPORTS');
  if (CFG.minWithdraw < 1_000_000) errors.push('MIN_WITHDRAW_LAMPORTS must be at least 0.001 SOL (a smaller transfer to an empty wallet fails rent checks)');
  // a user name and password in RPC_URL never work (fetch refuses such an address) and the refusal printed the whole
  // address, password included, in the logs (security round 227). Neither message here repeats the address
  { let u = null; try { u = new URL(CFG.rpc); } catch { errors.push('RPC_URL is not a valid web address'); }
    if (u && (u.username || u.password)) errors.push('RPC_URL can\'t carry a user name or password: put the provider\'s key in its path or query, as the provider shows it'); }
  // a number that switches a protection off without saying so (security round 236): REQUEST_TIMEOUT_MS=0 held a dripping
  // request open for good, ALERT_WINDOW_MS below 0 sent every player-caused alert again, TOKEN_DAYS of 0 or below ended
  // every sign-in at once, and CHECKPOINT_TIMEOUT_MS below 10 s cashed a run out before the player could choose
  if (!(CFG.requestTimeoutMs >= 1000 && CFG.requestTimeoutMs <= 600_000)) errors.push('REQUEST_TIMEOUT_MS must be from 1000 to 600000 (0 would let a slow sender hold a connection for good)');
  if (!(CFG.alertWindowMs >= 1000 && CFG.alertWindowMs <= 86_400_000)) errors.push('ALERT_WINDOW_MS must be from 1000 to 86400000');
  if (!(CFG.tokenDays > 0)) errors.push('TOKEN_DAYS must be above 0');
  if (!(CFG.playingTimeoutMs > 0)) errors.push('PLAYING_TIMEOUT_MS must be above 0');
  if (!(CFG.checkpointTimeoutMs >= 10_000)) errors.push('CHECKPOINT_TIMEOUT_MS must be at least 10000 (below that a run is cashed out before the player can choose)');
  if (CFG.adminToken && CFG.adminToken.length < 32) errors.push('ADMIN_TOKEN must be at least 32 characters');
  if (CFG.tokenSecret && CFG.tokenSecret.length < 32) errors.push('TOKEN_SECRET must be at least 32 characters');
  if (mainnet) {
    // a real-money server: refuse anything that would be unsafe with real SOL
    if (mock) errors.push('MOCK_CHAIN can\'t be used on mainnet');
    if (env.DEV_ENDPOINTS === '1') errors.push('DEV_ENDPOINTS can\'t be used on mainnet');
    if (!CFG.databaseUrl) errors.push('DATABASE_URL is required on mainnet');
    // the deploy kit's .env.example sets POSTGRES_PASSWORD=change-me, which the repository shows to everyone: a server
    // started on it (or on another stock password) has a database password anyone can read (security round 228)
    { let pw = ''; try { pw = decodeURIComponent(new URL(CFG.databaseUrl).password || ''); } catch { /* no password, or not a URL */ }
      if (pw && (/^(change-?me|changeit|password|postgres|soldunk|admin|secret|pw|pass)$/i.test(pw) || new Set(pw).size < 8))
        errors.push('The database password in DATABASE_URL (POSTGRES_PASSWORD in the deploy kit) is the example\'s or guessable: make it with openssl rand -hex 24'); }
    if (!CFG.tokenSecret) errors.push('TOKEN_SECRET is required on mainnet (at least 32 random characters)');
    if (!CFG.adminToken) errors.push('ADMIN_TOKEN is required on mainnet (at least 32 random characters)');
    // the tap-timing score runs from 0 to 1, so BOT_SCORE_REVIEW=80 (a percent) would never hold anyone; tests set 2 to
    // turn the check off, which a real-money server must not (security round 236)
    if (!(CFG.botReview > 0 && CFG.botReview <= 1)) errors.push('BOT_SCORE_REVIEW must be above 0 and at most 1 on mainnet (the score runs from 0 to 1, so a higher value never holds anyone)');
    // a sign-in token works until it runs out: a stolen one for TOKEN_DAYS
    if (CFG.tokenDays > 30) errors.push('TOKEN_DAYS can\'t be above 30 on mainnet (a stolen sign-in works that long)');
    // a run left mid-level holds its full cover until PLAYING_TIMEOUT_MS (security rounds 135 and 141)
    if (CFG.playingTimeoutMs > 600_000) errors.push('PLAYING_TIMEOUT_MS can\'t be above 600000 on mainnet (a run left mid-level holds the house\'s cover that long)');
    // a long secret can still be guessable ("aaaa…", a word repeated); random hex of 32+ has far more than 10 different characters
    for (const [k, v] of [['TOKEN_SECRET', CFG.tokenSecret], ['ADMIN_TOKEN', CFG.adminToken], ['ORIGIN_SECRET', CFG.originSecret]]) {
      if (v && new Set(v).size < 10) errors.push(k + ' looks guessable (fewer than 10 different characters): make it with openssl rand -hex 32');
    }
    // one value in two places means one leak opens both: the CDN holds ORIGIN_SECRET, and the admin token is the operator's password
    const secrets = [['TOKEN_SECRET', CFG.tokenSecret], ['ADMIN_TOKEN', CFG.adminToken], ['ORIGIN_SECRET', CFG.originSecret]].filter(([, v]) => v);
    for (let i = 0; i < secrets.length; i++) for (let j = i + 1; j < secrets.length; j++) {
      if (secrets[i][1] === secrets[j][1]) errors.push(secrets[i][0] + ' and ' + secrets[j][0] + ' must be different secrets');
    }
    if (!CFG.houseSecret && !CFG.houseKeyFile) errors.push('HOUSE_SECRET or HOUSE_KEY_FILE is required on mainnet (the server never makes a mainnet key itself)');
    if (!CFG.coldAddress) errors.push('COLD_ADDRESS is required on mainnet (sweeps from the hot wallet go there; use a multisig vault)');
    if (!/^https:\/\//.test(publicUrl)) errors.push('PUBLIC_URL must be the https:// address players use');
    if (CFG.minRealtime < 0.8) errors.push('MIN_REALTIME can\'t be below 0.8 on mainnet');
    if (!(CFG.maxLateMs <= 30_000) || !(CFG.lateRatio <= 0.5)) errors.push('MAX_LATE_MS can\'t be above 30000, or LATE_RATIO above 0.5, on mainnet (they bound slow-motion play)');
    if (CFG.trustProxy === true) errors.push('TRUST_PROXY=true can\'t be used on mainnet: it believes any X-Forwarded-For a player sends, so the admin IP list and the rate limits can be faked. Set it to the number of proxies in front (1 for the bundled Caddy; with Cloudflare also set IP_HEADER=cf-connecting-ip)');
    if (env.BLOCKED_COUNTRIES === undefined) errors.push('Set BLOCKED_COUNTRIES on mainnet: the country codes to refuse (or "none" to block none, after legal advice)');
    if (!env.RPC_URL) errors.push('RPC_URL is required on mainnet (a dedicated RPC provider; the public endpoint is rate-limited)');
    if (CFG.depositCommitment !== 'finalized') warnings.push('DEPOSIT_COMMITMENT=confirmed credits deposits before they are final');
    if (!CFG.trustProxy && !CFG.ipHeader) warnings.push('TRUST_PROXY is not set: behind a proxy every player shares one address, so the rate limits count them together (set it to the number of proxies in front, 1 for the bundled Caddy)');
    // IP_HEADER believed from anyone who reaches the server is TRUST_PROXY=true's hole again: a made-up header passes
    // ADMIN_IPS and dodges every rate limit, and the bundled docker-compose opens ports 80 and 443 even with a tunnel
    // (security round 154). So on mainnet it needs ORIGIN_SECRET, or ORIGIN_PRIVATE=1 saying the ports are closed
    if (CFG.ipHeader && !CFG.originSecret && !CFG.originPrivate) errors.push('IP_HEADER is set without ORIGIN_SECRET: anyone who reaches the server directly can send that header, pass ADMIN_IPS with a stolen operator token and dodge the rate limits. Set ORIGIN_SECRET (a Cloudflare Transform Rule adds x-origin-secret), or, with a Cloudflare Tunnel and ports 80 and 443 closed, ORIGIN_PRIVATE=1');
    if (CFG.ipHeader && !CFG.originSecret && CFG.originPrivate) warnings.push('ORIGIN_PRIVATE=1: IP_HEADER is believed from anyone who reaches the server. The bundled docker-compose opens ports 80 and 443: remove them (the tunnel reaches Caddy inside), and check from outside that the server doesn\'t answer');
    if (CFG.trustProxy >= 2 && !CFG.ipHeader) warnings.push('TRUST_PROXY is 2 or more but IP_HEADER is not set: the bundled Caddy passes on only the address that reached it, so behind Cloudflare every player gets a Cloudflare address. Set IP_HEADER=cf-connecting-ip');
    if (!CFG.alertWebhook) warnings.push('ALERT_WEBHOOK_URL is not set: nobody will hear about held withdrawals, a low hot wallet or big wins');
    if (!CFG.originSecret) warnings.push('ORIGIN_SECRET is not set: make sure only your proxy can reach the server, or the country header can be faked');
    if (!CFG.withdrawDayTotal) warnings.push('WITHDRAW_DAY_TOTAL_LAMPORTS is not set: there is no daily circuit breaker on automatic withdrawals');
    // a bot that plans each level wins steadily, and the winner check can't stop it before it is well ahead (security report, round 123): with no
    // per-player daily limit it took 24 SOL out of one account before being limited, with 5 SOL a day 2.4 SOL
    if (!CFG.winReview) warnings.push('WIN_REVIEW_LAMPORTS is 0: a player can take out any amount of winnings without a person looking, until the winner check limits them');
    if (!CFG.withdrawDayUser) warnings.push('WITHDRAW_DAY_USER_LAMPORTS is not set: one player\'s automatic withdrawals have no daily limit (deploy/.env.example sets 5 SOL)');
  }
  if (CFG.blockedCountries.length === 1 && CFG.blockedCountries[0] === 'NONE') CFG.blockedCountries = [];
  if (!CFG.reserveAddresses.length && CFG.coldAddress) CFG.reserveAddresses = [CFG.coldAddress];
  return { CFG: Object.freeze(CFG), errors, warnings };
}
