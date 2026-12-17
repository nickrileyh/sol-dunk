// A check set far past its default is as off as one set to 0 (security round 173). Every setting was tried on mainnet at
// 0 and at 1e15: 0 was warned about where it turns a check off, but 1e15 turned 23 of them off without a word (deposits
// credited on one RPC provider's word, the two-admin rule, the win reviews, the duel and pot pair checks, the backup and
// blocked-list age alerts, among others). Past ten times the default, mainnet now says so. No server needed.
import { check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const main = (env) => loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', ...env });
const base = new Set(main({}).warnings);
const fresh = (env) => main(env).warnings.filter((w) => !base.has(w));
check(![...base].some((w) => /ten times its default|DEPOSIT_CROSSCHECK_LAMPORTS is/.test(w)), 'the mainnet defaults raise none of these warnings');
const keys = ['WIN_REVIEW_LAMPORTS', 'NEW_WIN_REVIEW_LAMPORTS', 'BIG_WIN_X', 'BIG_WIN_X_MIN_LAMPORTS', 'HOUSE_LOSS_MIN_LAMPORTS', 'TWO_PERSON_LAMPORTS',
  'TWO_PERSON_WITHDRAW_LAMPORTS', 'TWO_PERSON_DAY_LAMPORTS', 'TWO_PERSON_WITHDRAW_DAY_LAMPORTS', 'SEND_TRIES_REVIEW', 'NEW_ACCOUNTS_HOUR_ALERT', 'NEW_ACCOUNTS_DAY_ALERT',
  'HIDDEN_ALERT_MS', 'SECOND_LOOK_UNSEEN_MS', 'BACKUP_MAX_AGE_HOURS', 'BLOCKED_WALLETS_MAX_AGE_H', 'CLOCK_DRIFT_ALERT_S', 'YOUNG_PROFIT_LAMPORTS',
  'WITHDRAW_REVIEW_LAMPORTS', 'DUEL_PAIR_MIN', 'DUEL_PAIR_NET_LAMPORTS', 'POT_PAIR_NET_LAMPORTS', 'BLOCKED_WALLETS_MAX_DROP', 'ADMIN_REFUSED_ALERT'];
for (const k of keys) {
  // an hourly line set huge is also above the daily one, which is warned about too (launch prep round 90)
  const w = fresh({ [k]: '1000000000000000' }).filter((x) => !x.startsWith('NEW_ACCOUNTS_DAY_ALERT is not above'));
  check(w.length === 1 && w[0].startsWith(k + ' is 1000000000000000, more than ten times its default'), `${k} set huge is warned about: ` + JSON.stringify(w).slice(0, 160));
}
check(fresh({ DEPOSIT_CROSSCHECK_LAMPORTS: '1000000000000000' }).some((w) => /DEPOSIT_CROSSCHECK_LAMPORTS is 1000000000000000: deposits under/.test(w)), 'a deposit cross-check that skips most deposits is warned about');
check(!fresh({ DEPOSIT_CROSSCHECK_LAMPORTS: '10000000' }).length, '(one at the minimum deposit checks every deposit, and passes)');
// the line is ten times the default: just under passes, just over is said
check(!fresh({ WIN_REVIEW_LAMPORTS: String(100e9) }).length && fresh({ WIN_REVIEW_LAMPORTS: String(100e9 + 1) }).length === 1, 'WIN_REVIEW_LAMPORTS: 100 SOL passes, a lamport more is warned about');
check(!fresh({ TWO_PERSON_LAMPORTS: '0' }).length, 'the two-admin rule at 0 (every amount) is stricter, and passes');
// off mainnet nothing changes
check(!loadConfig({ TWO_PERSON_LAMPORTS: '1000000000000000' }).warnings.some((w) => /ten times/.test(w)), 'off mainnet the same values are allowed quietly');
console.log(failed() ? 'settings far past their default: FAILED' : 'settings far past their default: all checks passed');
process.exit(failed() ? 1 : 0);
