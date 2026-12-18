// Each server test that `cd server && npm test` runs must end with a failing exit code when a check fails, or CI
// reports a broken server as green. pot-copies.mjs (security round 322) printed "FAILED" and then exited 0.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const dir = path.join(__dirname, '..', '..', 'server');
const script = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts.test;
const files = [...script.matchAll(/node (test\/[\w./-]+\.mjs)/g)].map((m) => m[1]);

test('the server test script lists its files', () => assert.ok(files.length >= 10, script));

for (const f of files) {
  test(`server ${f} fails the run when a check fails`, () => {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    // failed(), or failed() || process.exitCode (a suite whose catch sets exitCode), turned into 1
    const ok = /failed\(\)(\s*\|\|\s*process\.exitCode)?\s*\?\s*1\s*:\s*0/.test(src) || /if\s*\(failed\(\)(\s*\|\|\s*process\.exitCode)?\)[^\n]*(process\.exit\(1\)|process\.exitCode\s*=\s*1)/.test(src);
    assert.ok(ok, f + ' never turns a failed check into exit code 1');
    assert.ok(!/process\.exit\(0\)/.test(src), f + ' exits 0 outright somewhere, which hides failed checks');
    assert.ok(!/SKIPPED|skipped \(/.test(src) || /\bskip\(/.test(src), f + ' skips without the harness\'s skip(), which passes a suite that never ran');
  });
}
