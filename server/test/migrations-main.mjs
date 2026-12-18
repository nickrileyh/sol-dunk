// Launch prep round 93: main and this branch each add database migrations, numbered by their place in the list. Main's
// speed round 47 added its 4th (columns for owed()) while this branch's 4th was the running total of what's owed, so a
// database main had set up (schema 4) started this branch with the running total never made: "relation owed_deltas
// does not exist", and the upgrade test went red. Main's migrations now come first, the same SQL at the same places,
// and this branch's follow them. This checks that against main every time, so a merge that lets them drift apart fails
// here, before the upgrade test (which needs a server and a database) and long before a real upgrade.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, failed, skip } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const from = process.env.UPGRADE_FROM || 'origin/main';
// the migrations list, read from the file's text without loading the module (main's may import what this branch hasn't)
const migrationsOf = (src) => {
  const a = src.indexOf('const MIGRATIONS = ['), b = src.indexOf('\n];', a);
  if (a < 0 || b < 0) throw new Error('no MIGRATIONS list');
  return new Function('return ' + src.slice(a + 'const MIGRATIONS = '.length, b + 3).replace(/;$/, ''))();
};
const text = (m) => (typeof m === 'string' ? m : String(m.run)).replace(/\s+/g, ' ').trim();
let mainSrc = null;
try { mainSrc = git('show', `${from}:server/lib/db.mjs`); } catch { /* no main here */ }
if (!mainSrc && from === 'origin/main') { // a shallow CI checkout has no main: fetch just its tip, as test/upgrade.mjs does
  try { git('fetch', '--quiet', '--depth=1', 'origin', 'main:refs/remotes/origin/main'); mainSrc = git('show', `${from}:server/lib/db.mjs`); } catch { /* offline */ }
}
if (!mainSrc) skip('migrations against main', `can't read ${from}`);
try {
  const ours = migrationsOf(fs.readFileSync(path.join(repo, 'server/lib/db.mjs'), 'utf8'));
  const theirs = migrationsOf(mainSrc);
  check(ours.length >= theirs.length, `this branch has at least main's ${theirs.length} migrations: ${ours.length}`);
  for (let i = 0; i < theirs.length; i++) {
    check(i < ours.length && text(ours[i]) === text(theirs[i]), `migration ${i + 1} is main's, word for word, so a database main set up carries on here` + (i < ours.length && text(ours[i]) !== text(theirs[i]) ? `: here it starts "${text(ours[i]).slice(0, 80)}", main's "${text(theirs[i]).slice(0, 80)}"` : ''));
  }
  // each migration's number in its comment matches its place, so the upgrade and schema tests (which count them) agree
  const nums = (fs.readFileSync(path.join(repo, 'server/lib/db.mjs'), 'utf8').match(/^ {2}\/\/ (\d+): /gm) || []).map((x) => Number(x.match(/\d+/)[0]));
  check(nums.length === ours.length && nums.every((n, i) => n === i + 1), 'each migration\'s comment gives its place in the list: ' + nums.join(','));
} catch (e) { check(false, 'threw: ' + (e && e.stack || e)); }
console.log(failed() ? 'migrations against main: FAILED' : 'migrations against main: all checks passed');
process.exit(failed() ? 1 : 0);
