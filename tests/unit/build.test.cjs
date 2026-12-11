// The committed builds (dist/index.html, dist/index.server.html and the root index.html that GitHub Pages serves)
// must be exactly what `npm run build` makes from src/. Builds into a scratch copy, so the checkout is left alone.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT } = require('../helpers.cjs');

test('the committed builds match src/ (run `npm run build` and commit all three)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-build-'));
  try {
    fs.copyFileSync(path.join(ROOT, 'build.cjs'), path.join(tmp, 'build.cjs'));
    fs.cpSync(path.join(ROOT, 'src'), path.join(tmp, 'src'), { recursive: true });
    const env = { ...process.env };
    delete env.SERVER_URL; delete env.NETWORK; delete env.SOL_ICON;
    execFileSync(process.execPath, ['build.cjs'], { cwd: tmp, env, stdio: 'pipe' });
    execFileSync(process.execPath, ['build.cjs'], { cwd: tmp, env: { ...env, SERVER_URL: '/' }, stdio: 'pipe' });
    for (const f of ['dist/index.html', 'dist/index.server.html', 'index.html']) {
      const want = fs.readFileSync(path.join(tmp, f), 'utf8'), have = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(want === have, `${f} is not the build of src/`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the build refuses a style.css with unbalanced braces', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-build-'));
  try {
    fs.copyFileSync(path.join(ROOT, 'build.cjs'), path.join(tmp, 'build.cjs'));
    fs.cpSync(path.join(ROOT, 'src'), path.join(tmp, 'src'), { recursive: true });
    fs.appendFileSync(path.join(tmp, 'src', 'style.css'), '\n.broken { color: red;\n');
    assert.throws(() => execFileSync(process.execPath, ['build.cjs'], { cwd: tmp, stdio: 'pipe' }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
