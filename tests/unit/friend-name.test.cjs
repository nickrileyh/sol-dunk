// Names in other players' links (a practice record or a Daily Dunk challenge), security round 158. The page showed the
// name from a link in notices, on buttons and in the results' highlights. < and > were already taken out, so no markup
// got in, but characters that reorder text (a right-to-left override) passed, so a name could make the line around it
// read backwards, and the highlights put the name into the page as HTML. Now such characters are taken out too, and
// the highlights are escaped.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../../src/game.js'), 'utf8');
const line = /^ {2}const friendName = .*$/m.exec(src);

test('one cleaner for names from links, used by both links', () => {
  assert.ok(line, 'friendName is in game.js');
  assert.strictEqual((src.match(/const name = friendName\(j\.n\);/g) || []).length, 2, 'the record link and the challenge link both use it');
  assert.ok(!/String\(j\.n \|\| ''\)\.replace/.test(src), 'no other cleaner of its own is left');
});

test('a name from a link loses markup, control and text-reordering characters', () => {
  const friendName = new Function(line[0].trim().replace(/^const friendName = /, 'return ').replace(/;$/, ''))();
  assert.strictEqual(friendName('Bob'), 'Bob');
  assert.strictEqual(friendName('<img src=x onerror=alert(1)>'), 'img src=x onerro');
  assert.strictEqual(friendName('\u202eevil\u202c'), 'evil');
  assert.strictEqual(friendName('a\u200bb\u2066c\u2069\ufeff'), 'abc');
  assert.strictEqual(friendName('\u0085\u009f'), 'A friend');
  assert.strictEqual(friendName(''), 'A friend');
  assert.strictEqual(friendName('José 🏀'), 'José 🏀', 'letters and emoji stay');
  assert.ok(friendName('x'.repeat(40)).length === 16);
});

test("the results' highlights are escaped", () => {
  assert.ok(/\$\('resHl'\)\.innerHTML = highlights\(\)\.map\(\(x\) => `<span>\$\{esc\(x\)\}<\/span>`\)/.test(src));
});
