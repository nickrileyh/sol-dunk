// The server's pure rules, without a database or a chain: the config checks that stop an unsafe real-money
// start, the constant-time secret compare, and the bot check that holds withdrawals for review.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { ROOT, E, B } = require('../helpers.cjs');

const load = (f) => import(pathToFileURL(path.join(ROOT, 'server/lib', f)).href);

const MAINNET_OK = {
  NETWORK: 'mainnet-beta',
  DATABASE_URL: 'postgres://u:9f86d081884c7d65@db.example/sol?sslmode=verify-full',
  TOKEN_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
  ADMIN_TOKEN: 'fedcba9876543210fedcba9876543210fedcba9876543210',
  HOUSE_KEY_FILE: '/keys/house.json',
  COLD_ADDRESS: '11111111111111111111111111111111',
  PUBLIC_URL: 'https://soldunk.example',
  BLOCKED_COUNTRIES: 'none',
  RPC_URL: 'https://rpc.example',
  WITHDRAW_DAY_USER_LAMPORTS: '5000000000', WITHDRAW_DAY_TOTAL_LAMPORTS: '20000000000',
};

test('config: the devnet defaults start with no errors', async () => {
  const { loadConfig } = await load('config.mjs');
  const { CFG, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.equal(CFG.network, 'devnet');
  assert.equal(CFG.mainnet, false);
  assert.ok(Object.isFrozen(CFG));
});

test('config: a complete mainnet setup starts, and every missing safety setting stops it', async () => {
  const { loadConfig } = await load('config.mjs');
  assert.deepEqual(loadConfig(MAINNET_OK).errors, []);
  const need = {
    DATABASE_URL: /DATABASE_URL/, TOKEN_SECRET: /TOKEN_SECRET/, ADMIN_TOKEN: /ADMIN_TOKEN/, HOUSE_KEY_FILE: /HOUSE_SECRET or HOUSE_KEY_FILE/,
    COLD_ADDRESS: /COLD_ADDRESS/, PUBLIC_URL: /PUBLIC_URL/, BLOCKED_COUNTRIES: /BLOCKED_COUNTRIES/, RPC_URL: /RPC_URL/,
    WITHDRAW_DAY_USER_LAMPORTS: /WITHDRAW_DAY_USER_LAMPORTS is required/, WITHDRAW_DAY_TOTAL_LAMPORTS: /WITHDRAW_DAY_TOTAL_LAMPORTS is required/,
  };
  for (const [k, re] of Object.entries(need)) {
    const env = { ...MAINNET_OK }; delete env[k];
    const { errors } = loadConfig(env);
    assert.ok(errors.some((e) => re.test(e)), `mainnet without ${k} should fail, got ${JSON.stringify(errors)}`);
  }
});

test('config: mainnet refuses the mock chain, dev endpoints, plain http and a low real-time floor', async () => {
  const { loadConfig } = await load('config.mjs');
  const bad = (extra, re) => {
    const { errors } = loadConfig({ ...MAINNET_OK, ...extra });
    assert.ok(errors.some((e) => re.test(e)), `${JSON.stringify(extra)} should fail, got ${JSON.stringify(errors)}`);
  };
  bad({ MOCK_CHAIN: '1' }, /MOCK_CHAIN/);
  bad({ DEV_ENDPOINTS: '1' }, /DEV_ENDPOINTS/);
  bad({ PUBLIC_URL: 'http://soldunk.example' }, /PUBLIC_URL/);
  bad({ MIN_REALTIME: '0.5' }, /MIN_REALTIME/);
});

test('config: bad values are caught on any network', async () => {
  const { loadConfig } = await load('config.mjs');
  const bad = (env, re) => assert.ok(loadConfig(env).errors.some((e) => re.test(e)), JSON.stringify(env));
  bad({ NETWORK: 'moon' }, /NETWORK/);
  bad({ ADMIN_TOKEN: 'short' }, /ADMIN_TOKEN/);
  bad({ TOKEN_SECRET: 'short' }, /TOKEN_SECRET/);
  bad({ MIN_WITHDRAW_LAMPORTS: '999999' }, /MIN_WITHDRAW/);
  bad({ RISK_FRACTION: '0' }, /RISK_FRACTION/);
  bad({ RISK_FRACTION: '1.5' }, /RISK_FRACTION/);
  assert.throws(() => loadConfig({ PORT: 'eighty' }), /PORT must be a number/);
  assert.deepEqual(loadConfig({ BLOCKED_COUNTRIES: 'none' }).CFG.blockedCountries, []);
});

test('safeEqual compares secrets exactly', async () => {
  const { safeEqual } = await load('http.mjs');
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'abcd'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual(undefined, 'undefined'), true); // both become strings, so callers must check for missing values
});

// play many levels with one bot skill and feed them to the bot check
async function botStats(skill, levels) {
  const { levelSignals, addSignals, botScore } = await load('botcheck.mjs');
  let stats = null, maxSwishOff = 0;
  for (let i = 0; i < levels; i++) {
    const def = E.generateLevel('botcheck|' + i, i % 2, 1 + (i % 4));
    const st = E.createState(def), bot = B.createBot(skill, E.makeRng('bc|' + skill + '|' + i));
    const taps = []; let tap = true;
    while (!st.done) { if (tap) taps.push(st.tick); E.step(st, tap); tap = B.decide(bot, st); }
    const sig = levelSignals(def, taps);
    assert.equal(sig.offs.length, E.replay(def, taps).outcomes.length);
    sig.offs.forEach((x, k) => { if (sig.outs[k] === 'S') maxSwishOff = Math.max(maxSwishOff, Math.abs(x)); });
    stats = addSignals(stats, sig);
  }
  return { ...botScore(stats), maxSwishOff };
}

test('bot check: no score before 80 rings, and a flawless bot scores well above a human-like player', async () => {
  const { botScore, addSignals } = await load('botcheck.mjs');
  assert.equal(botScore(null).score, null); // the window decays, so 80 counts needs about 105 rings
  assert.equal(botScore(addSignals(null, { offs: Array(79).fill(0), outs: Array(79).fill('S') })).score, null);
  assert.equal(botScore(addSignals(null, { offs: Array(200).fill(0), outs: Array(200).fill('S') })).score, 1);
  const human = await botStats('average', 40), perfect = await botStats('perfect', 40);
  assert.ok(human.n >= 80 && perfect.n >= 80);
  assert.ok(perfect.score > human.score, `perfect ${perfect.score} should score above average ${human.score}`);
  assert.ok(human.score < 0.5, `a human-like player should not look like a bot (score ${human.score}, spread ${human.sd})`);
  assert.ok(perfect.maxSwishOff <= 1.05 && human.maxSwishOff <= 1.05, 'a swish crosses inside the rim');
});

test('Easy has one top bet, 0.5 SOL, shared by the server and demo play', async () => {
  const { loadConfig, LAMPORTS } = await load('config.mjs');
  const easy = E.DIFFS.find((d) => d.id === 'easy');
  assert.equal(easy.betCap, 0.5);
  assert.equal(loadConfig({}).CFG.easyMaxBet, 0.5 * LAMPORTS, 'the server\'s default comes from the engine');
  assert.equal(loadConfig({ EASY_MAX_BET_LAMPORTS: '200000000' }).CFG.easyMaxBet, 200_000_000, 'the setting still overrides it');
  for (const d of E.DIFFS) if (d.id !== 'easy') assert.equal(d.betCap, undefined, d.name + ' has no cap of its own');
});
