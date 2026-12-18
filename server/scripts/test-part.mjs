// Runs one part of the server suite (`npm test`), so CI can run the parts side by side: the whole chain takes about
// 30 minutes in one job, and a job that's cut off by its time limit never says whether the server passed.
//   node scripts/test-part.mjs 2/4    the 2nd of 4 parts
//   node scripts/test-part.mjs --list the commands, one a line
// The parts come from the "test" script in package.json, so a suite added there joins a part by itself. Suites are
// dealt out in turn (1st to part 1, 2nd to part 2, ...), which spreads the long ones. A part stops at its first
// failing suite and exits 1, as the chain does.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function suites() {
  const t = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.test;
  return t.split('&&').map((s) => s.trim()).filter(Boolean);
}
export function part(k, n, list = suites()) { return list.filter((_, i) => i % n === k - 1); }

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2] || '';
  if (arg === '--list') { console.log(suites().join('\n')); process.exit(0); }
  const m = /^(\d+)\/(\d+)$/.exec(arg), k = m && +m[1], n = m && +m[2];
  if (!m || n < 1 || k < 1 || k > n) { console.error('usage: node scripts/test-part.mjs K/N (1 <= K <= N) or --list'); process.exit(2); }
  const mine = part(k, n);
  console.log(`part ${k} of ${n}: ${mine.length} of ${suites().length} suites`);
  for (const cmd of mine) {
    const [bin, ...args] = cmd.split(/\s+/), t0 = Date.now();
    if (bin !== 'node') { console.error(`not a node command: ${cmd}`); process.exit(2); }
    const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
    console.log(`[${cmd}] exit ${r.status} in ${Math.round((Date.now() - t0) / 1000)} s`);
    if (r.status !== 0) { console.error(`part ${k} of ${n}: FAILED at ${cmd}`); process.exit(1); }
  }
  console.log(`part ${k} of ${n}: all ${mine.length} suites passed`);
  process.exit(0);
}
