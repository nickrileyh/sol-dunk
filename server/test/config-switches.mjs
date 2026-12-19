// One setting that turns a protection off for every player. Before launch prep round 85 a mainnet config passed
// RATE_LIMIT=0 (sign-ins, claims, withdrawals and operator tokens tried as fast as anyone likes), CSP=off (a script slipped
// into the page could ask the wallet to sign anything), RESEND_GAP_MS=0 (security round 77's two looks before a
// withdrawal is signed again, made one), WITHDRAW_COMMITMENT=confirmed and a RESERVE_GAP_LAMPORTS so large that two
// providers' balances could drift apart for good, all without a word. And 30 of the settings the server reads weren't in
// deploy/.env.example, so the operator couldn't know they were there. No server needed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const main = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env });
const err = (env) => main(env).errors.join(' | ');
const warn = (env) => main(env).warnings.join(' | ');

// ---- the defaults raise none of it, and devnet (where the tests run with RATE_LIMIT=0) is left alone
for (const re of [/RATE_LIMIT/, /CSP/, /RESEND_GAP_MS/]) check(!re.test(err({})), 'the mainnet defaults raise no error about ' + re.source);
for (const re of [/CSP/, /WITHDRAW_COMMITMENT/, /RESERVE_GAP_LAMPORTS/]) check(!re.test(warn({})), 'the mainnet defaults raise no warning about ' + re.source);
const dev = loadConfig({ RATE_LIMIT: '0', CSP: 'off', RESEND_GAP_MS: '300', WITHDRAW_COMMITMENT: 'confirmed' });
check(!/RATE_LIMIT|CSP|RESEND_GAP_MS/.test(dev.errors.join(' ')), 'off mainnet the same settings are allowed (the test servers use them)');

// ---- switches refused or warned about on mainnet
check(/RATE_LIMIT=0 can't be used on mainnet/.test(err({ RATE_LIMIT: '0' })), 'RATE_LIMIT=0 is refused on mainnet');
check(/CSP=off can't be used on mainnet/.test(err({ CSP: 'off' })), 'CSP=off is refused on mainnet');
check(!/CSP=off/.test(err({ CSP: 'report-only' })) && /CSP=report-only/.test(warn({ CSP: 'report-only' })), 'CSP=report-only is allowed but warned about');
check(/RESEND_GAP_MS can't be below 4000/.test(err({ RESEND_GAP_MS: '0' })), 'a resend gap of 0 (one look before a withdrawal is signed again) is refused');
check(/RESEND_GAP_MS can't be below 4000/.test(err({ RESEND_GAP_MS: '1000' })), 'and so is 1 second');
check(!/RESEND_GAP_MS/.test(err({ RESEND_GAP_MS: '4000' })), '(4 seconds passes)');
check(/WITHDRAW_COMMITMENT=confirmed counts a withdrawal as sent before it is final/.test(warn({ WITHDRAW_COMMITMENT: 'confirmed' })), 'WITHDRAW_COMMITMENT=confirmed is warned about on mainnet');
check(/RESERVE_GAP_LAMPORTS is 100000000000/.test(warn({ RESERVE_GAP_LAMPORTS: String(100e9) })), 'a 100 SOL reserve gap is warned about on mainnet');

// ---- the operator can find every setting: each one the server reads is in deploy/.env.example
// ---- security round 496: the network cover cap and the house-loss pauses set to 0 (as the test servers do) said nothing
check(!/NET_COVER_SHARE|HOUSE_LOSS/.test(warn({})), 'the mainnet defaults raise no warning about the cover cap or the house-loss pauses');
check(/NET_COVER_SHARE=0/.test(warn({ NET_COVER_SHARE: '0' })), 'NET_COVER_SHARE=0 is warned about on mainnet');
check(/HOUSE_LOSS_HOUR_SHARE=0 and HOUSE_LOSS_DAY_SHARE=0: play never pauses/.test(warn({ HOUSE_LOSS_HOUR_SHARE: '0', HOUSE_LOSS_DAY_SHARE: '0' })), 'both house-loss pauses off is warned about');
check(/HOUSE_LOSS_DAY_SHARE=0: play pauses itself on the house's hourly losses only/.test(warn({ HOUSE_LOSS_DAY_SHARE: '0' })), 'and one of them off');
check(/MAX_LATE_MS and LATE_RATIO can't be below 0/.test(loadConfig({ MAX_LATE_MS: '-1' }).errors.join(' ')) && /can't be below 0/.test(loadConfig({ LATE_RATIO: '-0.1' }).errors.join(' ')), 'a negative MAX_LATE_MS or LATE_RATIO (every level void) is refused anywhere');
check(!/NET_COVER_SHARE|HOUSE_LOSS/.test(loadConfig({ NET_COVER_SHARE: '0', HOUSE_LOSS_HOUR_SHARE: '0', HOUSE_LOSS_DAY_SHARE: '0' }).warnings.join(' ')), 'off mainnet they stay quiet (the test servers use them)');

// ---- security round 497: an error-report address over plain http, like the alert webhook's
check(/SENTRY_DSN is plain http/.test(warn({ SENTRY_DSN: 'http://k@sentry.example/1' })) && !/SENTRY_DSN/.test(warn({ SENTRY_DSN: 'https://k@sentry.example/1' })), 'a plain-http SENTRY_DSN is warned about on mainnet, an https one is not');

// ---- security round 670: the dev endpoints need no sign-in, so a test server with them on warns
check(/DEV_ENDPOINTS is on: anyone who can reach this server/.test(loadConfig({ NETWORK: 'devnet', RPC_URL: 'https://api.devnet.solana.com', MOCK_CHAIN: '0', DEV_ENDPOINTS: '1' }).warnings.join(' ')), 'DEV_ENDPOINTS on a real test network is warned about');
check(!/DEV_ENDPOINTS/.test(loadConfig({}).warnings.join(' ')), 'a mock server (tests) stays quiet about it');

const src = fs.readFileSync(path.join(here, '..', 'lib', 'config.mjs'), 'utf8');
const example = fs.readFileSync(path.join(here, '..', '..', 'deploy', '.env.example'), 'utf8');
const names = new Set([...src.matchAll(/(?:\b(?:num|list)\(\s*'([A-Z][A-Z_0-9]+)'|env\.([A-Z][A-Z_0-9]+)|env\[['"]([A-Z][A-Z_0-9]+))/g)].map((m) => m[1] || m[2] || m[3]));
check(names.size > 120, `the server's settings were found in lib/config.mjs (${names.size})`);
const testOnly = ['MOCK_CHAIN', 'MOCK_RESERVE_LAMPORTS', 'DEV_ENDPOINTS', 'POT_THEME', 'SPECIAL_RECIPE'];
const missing = [...names].filter((k) => !new RegExp('^#? ?' + k + '=', 'm').test(example) && !(testOnly.includes(k) && example.includes(k)));
check(!missing.length, 'every setting the server reads is listed in deploy/.env.example' + (missing.length ? ' (missing: ' + missing.join(' ') + ')' : ''));

if (failed()) { console.error(`config switches: ${failed()} check(s) failed`); process.exit(1); }
console.log('config switches: all checks passed');
