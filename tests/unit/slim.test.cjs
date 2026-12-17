// The pages players load are built without comments or indentation (build.cjs: slimJs, slimCss, slimHtml). Stripping must never
// touch anything else: a "//" inside a string, a template or a regex is code, and a block comment with a line break
// in it can end a statement (return /*\n*/ 1 returns undefined). Each case runs with and without comments and must
// give the same answer, and the built page's scripts must still parse (tests/unit/syntax.test.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
const { slimJs, slimCss, slimHtml } = require('../../build.cjs');

const cases = [
  'var a = "http://x/*y*/"; // trailing\na',
  "var a = 'it\\'s // not a comment'; a",
  'var r = /[/]\\/\\/ x/g; /* gone */ r.source + r.flags',
  'var a = 8, b = 2, g = 4; a / b / g // division, not a regex',
  'var x = (1) / 2 /* after a bracket */ / 1; x',
  'var t = `line // kept\n  /* also kept */ ${`inner // ${1 + /* gone */ 1}`} ${ { a: 1 }.a }`; t',
  'function f() { return /*\n*/ 1 } String(f())',
  'function f() { return /* same line */ 1 } f()',
  'var s = [1, 2].map((v) => v * 2) // comment\n.join("/*"); s',
  'var o = { re: /a\\/\\/b/ }, d = 6\n/2/3; [o.re.test("a//b"), d]',
  'if (true) /x\\/\\//.test("x//") ? 1 : 2; typeof /a/',
  'var s = "a"\n// a line on its own\n+ "b"; s',
  'var n = 1\n/* block\n   on its own lines */\n+ 2; n',
  'var k = typeof /x/; var v = void /y/; [k, v]',
  '    var t = `a\n    b ${\n      1 }\n  c`;   \n    t   // indentation inside a template is text, outside it goes'
];

test('slimJs keeps every program the same', () => {
  for (const c of cases) {
    const lean = slimJs(c);
    assert.ok(!/\/\*\s*(gone|after|same line)/.test(lean), 'comment left in: ' + lean);
    assert.ok(!/^[ \t]+var|[ \t]+$/m.test(lean.replace(/`[^`]*`/g, '``')), 'indentation left in: ' + lean);
    assert.equal(JSON.stringify(vm.runInNewContext(lean)), JSON.stringify(vm.runInNewContext(c)), c);
  }
});

test('slimCss drops comments but keeps strings and urls', () => {
  const css = '/* top */\n.a { content: "/* kept */"; } /* tail */\n.b{background:url("data:x;base64,ab/cd+==")}\n';
  assert.equal(slimCss(css), '\n.a { content: "/* kept */"; }\n.b{background:url("data:x;base64,ab/cd+==")}\n');
  assert.equal(slimCss('@media (x) {\n  .a { b: c; }\n}\n'), '@media (x) {\n.a { b: c; }\n}\n');
});

test('slimHtml drops markup comments', () => {
  assert.equal(slimHtml('<p>a</p>\n  <!-- note -->\n<p>b</p>'), '<p>a</p>\n<p>b</p>');
});
