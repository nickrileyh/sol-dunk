// Settings that pay players, judge winners or hold the house's cover, set to a value nobody measured. Before launch
// prep round 84 the config check passed them without a word: MISSION_DAY_LAMPORTS below 0 turned every mission reward
// into a charge, SHARP_RUN_CAP below 1 stopped a regular run's winnings counting toward the winner line, SHARP_RTP at 1
// limited everyone who was ahead at all, a CHECKPOINT_TIMEOUT_MS of 0 cashed runs out before the player could choose,
// and a PLAYING_TIMEOUT_MS slipped back up reopened the cover lock security rounds 135 to 142 closed. No server needed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { sharpAdd, sharpWhy } from '../lib/sharp.mjs';

const SOL = 1e9;
const here = path.dirname(fileURLToPath(import.meta.url));
const err = (env) => loadConfig(env).errors.join(' | ');
const warn = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env }).warnings.join(' | ');

// ---- the defaults pass, on every network
const base = loadConfig({});
for (const re of [/MISSION_/, /SPECIAL_ENTRY/, /SPECIAL_UNLOCK/, /SHARP_/, /TOKEN_DAYS/, /CHECKPOINT_TIMEOUT/])
  check(!re.test(base.errors.join(' ')), 'the defaults raise no error about ' + re.source);
for (const re of [/PLAYING_TIMEOUT_MS/, /CHECKPOINT_TIMEOUT_MS/, /TOKEN_DAYS/, /SPECIAL_UNLOCK_LAMPORTS/])
  check(!re.test(warn({})), 'the defaults raise no mainnet warning about ' + re.source);

// ---- rewards and stakes
check(/MISSION_DAY_LAMPORTS and MISSION_WEEK_LAMPORTS must be above 0/.test(err({ MISSION_DAY_LAMPORTS: '-2000000000' })), 'a mission need below 0 (rewards that take SOL) is refused');
check(/MISSION_DAY_LAMPORTS and MISSION_WEEK_LAMPORTS must be above 0/.test(err({ MISSION_WEEK_LAMPORTS: '0' })), 'so is a weekly need of 0');
check(/SPECIAL_ENTRY_LAMPORTS must be a whole number above 0/.test(err({ SPECIAL_ENTRY_LAMPORTS: '-50000000' })), 'a special entry below 0 is refused');
check(/SPECIAL_UNLOCK_LAMPORTS can't be below 0/.test(err({ SPECIAL_UNLOCK_LAMPORTS: '-1' })), 'so is an unlock below 0');
check(/SPECIAL_UNLOCK_LAMPORTS is below/.test(warn({ SPECIAL_UNLOCK_LAMPORTS: '10000000' })), 'an unlock below ten entries is warned about on mainnet');

// ---- the winner check
check(/SHARP_RUN_CAP must be above SHARP_RTP/.test(err({ SHARP_RUN_CAP: '0' })), 'a run cap of 0 (the line stops counting run winnings) is refused');
check(/SHARP_RTP must be above 1/.test(err({ SHARP_RTP: '1' })), 'a line at 1 (everyone ahead is limited) is refused');
check(/SHARP_Z must be above 0/.test(err({ SHARP_Z: '0' })), 'a z of 0 is refused');
check(/SHARP_MIN_RUNS and SHARP_Z_MIN_RUNS must be whole numbers/.test(err({ SHARP_MIN_RUNS: '0' })), 'a minimum of 0 results is refused');
check(/SHARP_MIN_RUNS and SHARP_Z_MIN_RUNS must be whole numbers/.test(err({ SHARP_Z_MIN_RUNS: '7.5' })), 'and one that isn\'t whole');
// why the run cap matters: the same steady Easy winner, judged with the measured cap and with 0
const winner = (cap) => {
  const cfg = { ...base.CFG, sharpRunCap: cap, sharpZ: 99, sharpZMinRuns: 1e9 }; // the line alone
  const u = { wagered: 0, returned: 0, runs: 0 };
  for (let i = 0; i < 300; i++) { const bet = 0.1 * SOL, pay = i % 5 < 3 ? 0.2 * SOL : 0; sharpAdd(u, bet, pay, true, cfg); u.wagered += bet; u.returned += pay; u.runs++; }
  return sharpWhy(u, cfg);
};
check(!!winner(2), 'with the measured cap, an account paid back 120% on regular runs is limited');
check(!winner(0), '(with SHARP_RUN_CAP=0 the same account is never limited, which is why 0 is refused)');
// security round 161: a cap of 1 (allowed before) or anything up to the line turns the line off just the same
check(!winner(1) && !winner(1.08), '(nor with a cap of 1 or of SHARP_RTP itself, which is why the cap must be above the line)');
for (const v of ['1', '1.08']) check(/SHARP_RUN_CAP must be above SHARP_RTP/.test(err({ SHARP_RUN_CAP: v })), `a run cap of ${v} (not above the 1.08 line) is refused`);
check(/SHARP_RUN_CAP must be above SHARP_RTP/.test(err({ SHARP_RTP: '1.5', SHARP_RUN_CAP: '1.4' })), 'a cap below a raised line is refused');
check(!/SHARP_RUN_CAP/.test(err({ SHARP_RTP: '1.5', SHARP_RUN_CAP: '3' })), 'a cap above a raised line passes');

// ---- how long things last
check(/CHECKPOINT_TIMEOUT_MS must be at least 10000/.test(err({ CHECKPOINT_TIMEOUT_MS: '0' })), 'a checkpoint timeout of 0 (cashed out before the player can choose) is refused');
check(/TOKEN_DAYS must be above 0/.test(err({ TOKEN_DAYS: '-1' })), 'a sign-in that lasts no time is refused');
check(/PLAYING_TIMEOUT_MS can't be above 600000 on mainnet/.test(loadConfig({ NETWORK: 'mainnet-beta', PLAYING_TIMEOUT_MS: '3600000' }).errors.join(' | ')), 'an hour for an unplayed level is refused on mainnet (security round 236; it was a warning)');
check(/PLAYING_TIMEOUT_MS is 300000/.test(warn({ PLAYING_TIMEOUT_MS: '300000' })), 'five minutes is still warned about on mainnet');
check(!/PLAYING_TIMEOUT_MS/.test(loadConfig({ PLAYING_TIMEOUT_MS: '3600000' }).warnings.join(' ')), '(not off mainnet, where tests and devnet set their own)');
check(/CHECKPOINT_TIMEOUT_MS is 86400000/.test(warn({ CHECKPOINT_TIMEOUT_MS: '86400000' })), 'a day at a checkpoint is warned about on mainnet');
check(/TOKEN_DAYS can't be above 30 on mainnet/.test(loadConfig({ NETWORK: 'mainnet-beta', TOKEN_DAYS: '90' }).errors.join(' | ')), 'a 90-day sign-in is refused on mainnet (security round 236; it was a warning)');

// ---- the operator can find them: each is in deploy/.env.example
const example = fs.readFileSync(path.join(here, '..', '..', 'deploy', '.env.example'), 'utf8');
for (const k of ['EASY_MAX_BET_LAMPORTS', 'SPECIAL_ENTRY_LAMPORTS', 'SPECIAL_UNLOCK_LAMPORTS', 'MISSION_DAY_LAMPORTS', 'MISSION_WEEK_LAMPORTS', 'PLAYING_TIMEOUT_MS', 'CHECKPOINT_TIMEOUT_MS', 'TOKEN_DAYS', 'SHARP_RTP', 'SHARP_MIN_RUNS', 'SHARP_RUN_CAP', 'SHARP_Z', 'SHARP_Z_MIN_RUNS'])
  check(new RegExp('^# ' + k + '=', 'm').test(example), k + ' is listed in deploy/.env.example');

console.log(failed() ? `config slips: ${failed()} check(s) failed` : 'config slips: all checks passed');
process.exit(failed() ? 1 : 0);
