// Every script the page runs parses. The unit tests load the .cjs modules but not src/game.js, and a slip there (a //
// comment that swallows the rest of a one-line handler, a stray bracket) stops the whole page before the lobby while
// every unit test still passes. This catches it in seconds instead of in the browser runs' timeouts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ROOT } = require('../helpers.cjs');

test('src/game.js and every source module parse', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'src')).filter((n) => /\.(c?js)$/.test(n))) {
    const code = fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
    assert.doesNotThrow(() => new vm.Script(f.endsWith('.cjs') ? '(function (exports, require, module, __filename, __dirname) {' + code + '\n})' : code, { filename: f }), 'src/' + f + ' does not parse');
  }
});

test('every inline script in the built pages parses', () => {
  for (const page of ['dist/index.html', 'dist/index.server.html', 'index.html']) {
    const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)].filter((m) => !/type="(module|application\/json|application\/ld\+json)"/.test(m[1]));
    assert.ok(scripts.length > 0, page + ' has inline scripts');
    scripts.forEach((m, i) => assert.doesNotThrow(() => new vm.Script(m[2], { filename: page + '#script' + i }), page + ' script ' + i + ' does not parse'));
  }
});
