// Stakes, entries and limits set below 0 (security round 159, brought from the launch branch). Launch prep round 84 refused a special entry or a
// mission need below 0, but the daily pot's entry, the duel entry, the payout cap, the minimum deposit and the count of
// results the new-account review waits for passed with no word. Proven on a local server: POT_ENTRY_LAMPORTS at
// -0.05 SOL paid a player 0.05 SOL each time they entered the pot (0.1 -> 0.15), and DUEL_ENTRY_LAMPORTS below 0 put a
// stake of -0.05 SOL on offer; NEW_WIN_RESULTS at -1 ends the new-account review at once. No server needed.
import { check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9;
const err = (env) => loadConfig(env).errors.join(' | ');
const main = (env) => err({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env });

check(!/above 0 \(it is|NEW_WIN_RESULTS must|duel and special stake/.test(err({})), 'the defaults pass');
check(!/above 0 \(it is|NEW_WIN_RESULTS must|duel and special stake/.test(main({})), 'and pass on mainnet');
for (const [k, v] of [['POT_ENTRY_LAMPORTS', -0.05 * SOL], ['DUEL_ENTRY_LAMPORTS', -0.05 * SOL], ['MAX_PAYOUT_LAMPORTS', 0], ['MIN_DEPOSIT_LAMPORTS', -1], ['POT_ENTRY_LAMPORTS', 0.5]]) {
  check(new RegExp(k + ' must be a whole number above 0').test(err({ [k]: String(v) })), `${k} at ${v} is refused`);
  check(new RegExp(k + ' must be a whole number above 0').test(main({ [k]: String(v) })), `... on mainnet too`);
}
check(/duel and special stake/.test(err({ DUEL_ENTRY_LAMPORTS: '-1' })), 'a duel stake below 0 is refused');
check(/NEW_WIN_RESULTS must be a whole number, 0 or more/.test(err({ NEW_WIN_RESULTS: '-1' })), 'a results count below 0 (the new-account review ends at once) is refused');
check(!/NEW_WIN_RESULTS must/.test(err({ NEW_WIN_RESULTS: '0' })), 'a count of 0 is still allowed (mainnet warns about it)');
check(/NEW_WIN_SOFT_X must be 1 or more/.test(err({ NEW_WIN_SOFT_X: '0.5' })) && /NEW_WIN_SOFT_Z must be 0 or more/.test(err({ NEW_WIN_SOFT_Z: '-1' })), 'a soft window below 1x or a line below 0 is refused (round 539)');
check(!/NEW_WIN_SOFT/.test(err({})), 'the soft window defaults pass');
{ const w = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env }).warnings.join(' | ');
  check(!/NEW_WIN_SOFT/.test(w({})) && /NEW_WIN_SOFT_X is 1/.test(w({ NEW_WIN_SOFT_X: '1' })) && /NEW_WIN_SOFT_Z 4/.test(w({ NEW_WIN_SOFT_Z: '4' })), 'mainnet warns when the soft window is off or its line too loose'); }
check(/MISSION_DAY_LAMPORTS and MISSION_WEEK/.test(err({ MISSION_DAY_LAMPORTS: "-1" })), "a mission need below 0 is refused");
check(/SPECIAL_ENTRY_LAMPORTS must be a whole number above 0/.test(err({ SPECIAL_ENTRY_LAMPORTS: "-1" })), "a special entry below 0 is refused");
check(loadConfig({ DUEL_MAX_STAKE_LAMPORTS: '-1' }).CFG.duelStakes.every((x) => x > 0), 'a duel max stake below 0 leaves only the entry on offer');

console.log(failed() ? 'entry slips: FAILED' : 'entry slips: all checks passed');
process.exit(failed() ? 1 : 0);
