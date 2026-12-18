// The GitHub check (.github/workflows/tests.yml) has to be able to finish and say yes or no. On the launch branch it
// never did: the unit job loaded server/lib/config.mjs without the server's packages (pg-connection-string), so it
// failed on every push, and the server job was cut off at 15 minutes, 78 of its suites in, so it never said whether
// the server passed. These hold the check to: the unit job installs the server's packages when the unit suite loads
// server/lib, the server job runs every suite exactly once in parts that fit their time limit, and nothing lets a
// skipped suite pass.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');
const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/tests.yml'), 'utf8');
// a job's text: from "  name:" at two spaces to the next job at two spaces
const job = (name) => {
  const m = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n|(?![\\s\\S]))`, 'm').exec(wf);
  assert.ok(m, `the workflow has a ${name} job`);
  return m[1];
};
const serverDeps = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'server/package.json'), 'utf8')).dependencies || {});
const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const rootDeps = new Set([...Object.keys(rootPkg.dependencies || {}), ...Object.keys(rootPkg.devDependencies || {})]);

test('the unit job installs the server\'s packages if the unit suite loads a server file that needs one', () => {
  const unitFiles = fs.readdirSync(path.join(ROOT, 'tests/unit')).filter((f) => f.endsWith('.test.cjs'));
  const loadsServer = unitFiles.some((f) => /server\/lib\//.test(fs.readFileSync(path.join(ROOT, 'tests/unit', f), 'utf8')));
  const libSrc = fs.readdirSync(path.join(ROOT, 'server/lib')).filter((f) => f.endsWith('.mjs')).map((f) => fs.readFileSync(path.join(ROOT, 'server/lib', f), 'utf8')).join('\n');
  const needed = serverDeps.filter((d) => !rootDeps.has(d) && new RegExp(`(require\\(|from )['"]${d.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}['"]`).test(libSrc));
  if (!loadsServer || !needed.length) return;
  const u = job('unit');
  assert.ok(/npm ci[^\n]*\n\s*working-directory: server/.test(u) || /npm ci --prefix server/.test(u), `the unit job loads server/lib, which needs ${needed.join(', ')}, but never installs the server's packages`);
});

test('the server job runs every server suite exactly once, in parts', async () => {
  const s = job('server');
  const part = await import(pathToFileURL(path.join(ROOT, 'server/scripts/test-part.mjs')).href);
  const all = part.suites();
  assert.ok(all.length >= 100, 'the server chain lists its suites');
  const whole = /run: npm test\s*\n\s*working-directory: server/.test(s);
  if (whole) { // one job: it needs the time of the whole chain (about 30 minutes)
    const t = +(/timeout-minutes: (\d+)/.exec(s) || [])[1];
    assert.ok(t >= 45, `the server job runs the whole chain (about 30 minutes) with ${t} minutes`);
    return;
  }
  const m = /run: node scripts\/test-part\.mjs \$\{\{ matrix\.part \}\}\/(\d+)/.exec(s);
  assert.ok(m, 'the server job runs `npm test` or scripts/test-part.mjs');
  const n = +m[1], parts = (/part: \[([^\]]*)\]/.exec(s) || [])[1];
  assert.ok(parts, 'the server job has a matrix of parts');
  assert.deepStrictEqual(parts.split(',').map((x) => +x.trim()), Array.from({ length: n }, (_, i) => i + 1), `the matrix lists every part 1 to ${n}`);
  assert.ok(/fail-fast: false/.test(s), 'one failing part doesn\'t cancel the others');
  const dealt = [];
  for (let k = 1; k <= n; k++) dealt.push(...part.part(k, n, all));
  assert.strictEqual(dealt.length, all.length, 'the parts hold every suite');
  assert.deepStrictEqual([...dealt].sort(), [...all].sort(), 'each suite once');
  // each part has room: about 30 minutes of suites over n parts, with half again to spare
  const t = +(/timeout-minutes: (\d+)/.exec(s) || [])[1];
  assert.ok(t * n >= 45, `${n} parts of ${t} minutes is room for about ${t * n} minutes of suites, under 45`);
  assert.ok(t >= 20, `a part has ${t} minutes`);
});

test('nothing in the check lets a skipped suite pass', () => {
  assert.ok(!/ALLOW_SKIP/.test(wf), 'the workflow sets ALLOW_SKIP');
});

test('the parts script refuses a part that doesn\'t exist', () => {
  const { spawnSync } = require('node:child_process');
  for (const a of ['0/4', '5/4', 'x', '']) {
    const r = spawnSync(process.execPath, ['scripts/test-part.mjs', a], { cwd: path.join(ROOT, 'server'), encoding: 'utf8' });
    assert.strictEqual(r.status, 2, `test-part.mjs ${a || '(nothing)'} exits ${r.status}`);
  }
});
