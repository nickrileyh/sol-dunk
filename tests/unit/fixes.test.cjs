// Fixes waiting on other agents' branches, checked here so each one shows as passing or failing the moment it
// merges. Until its code is on main a test runs as "todo": it is reported but can't fail the suite.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { ROOT, waitingFor } = require('../helpers.cjs');

const loadConfig = async () => (await import(pathToFileURL(path.join(ROOT, 'server/lib/config.mjs')).href)).loadConfig;
const MAINNET_OK = {
  NETWORK: 'mainnet-beta', DATABASE_URL: 'postgres://u:9f86d081884c7d65@db.example/sol?sslmode=verify-full', TOKEN_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef', ADMIN_TOKEN: 'fedcba9876543210fedcba9876543210fedcba9876543210',
  HOUSE_KEY_FILE: '/keys/house.json', COLD_ADDRESS: '11111111111111111111111111111111', PUBLIC_URL: 'https://soldunk.example',
  BLOCKED_COUNTRIES: 'none', RPC_URL: 'https://rpc.example',
  WITHDRAW_DAY_USER_LAMPORTS: '5000000000', WITHDRAW_DAY_TOTAL_LAMPORTS: '20000000000',
};
const SECURITY = ['claude/security-2026-12-11', 'server/lib/config.mjs'];

test('security: a level handed in late is void, with limits of 10 s plus 10% by default', { todo: waitingFor(...SECURITY, 'maxLateMs') }, async () => {
  const { CFG, errors } = (await loadConfig())({});
  assert.deepEqual(errors, []);
  assert.equal(CFG.maxLateMs, 10_000);
  assert.equal(CFG.lateRatio, 0.1);
});

test('security: mainnet refuses slow-motion limits above 30 s or 50%', { todo: waitingFor(...SECURITY, 'maxLateMs') }, async () => {
  const lc = await loadConfig();
  assert.deepEqual(lc(MAINNET_OK).errors, []);
  assert.deepEqual(lc({ ...MAINNET_OK, MAX_LATE_MS: '30000', LATE_RATIO: '0.5' }).errors, []);
  assert.ok(lc({ ...MAINNET_OK, MAX_LATE_MS: '30001' }).errors.some((e) => /MAX_LATE_MS/.test(e)));
  assert.ok(lc({ ...MAINNET_OK, LATE_RATIO: '0.6' }).errors.some((e) => /LATE_RATIO/.test(e)));
  assert.deepEqual(lc({ MAX_LATE_MS: '60000' }).errors, [], 'devnet may set any limit');
});

test('security: mainnet refuses TRUST_PROXY=true, but takes a proxy count', { todo: waitingFor(...SECURITY, "trustProxy === true) errors") }, async () => {
  const lc = await loadConfig();
  assert.ok(lc({ ...MAINNET_OK, TRUST_PROXY: 'true' }).errors.some((e) => /TRUST_PROXY/.test(e)));
  assert.deepEqual(lc({ ...MAINNET_OK, TRUST_PROXY: '1' }).errors, []);
  assert.deepEqual(lc({ TRUST_PROXY: 'true' }).errors, [], 'off mainnet it is allowed');
});

test('payouts: a duel flight earns its XP when the duel settles, so a refunded flight earns nothing',
  { todo: waitingFor('claude/payouts-2026-12-11', 'server/server.mjs', "xpAdd(u, LV.specialXp(run.flight.score, false)); // the flight's XP, once the duel settles") }, () => {
    // The XP grant lives inside the server's duel settlement, which only the server tests can drive end to end; until
    // they cover it, check the grant moved out of the flight hand-in and into settlement.
    const fs = require('node:fs');
    const s = fs.readFileSync(path.join(ROOT, 'server/server.mjs'), 'utf8');
    const settle = s.indexOf('xpAdd(u, LV.specialXp(run.flight.score, false))');
    assert.ok(settle > 0, 'settlement grants the flight XP');
    const handIns = s.split('xpAdd(u, LV.specialXp(f.score, false))').length - 1;
    assert.equal(handIns, 1, 'only a special level grants XP on hand-in; the duel flight no longer does');
  });
