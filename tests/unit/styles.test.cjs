'use strict';
// Style rules that must keep working on older phones. iOS before 15.4 has no :has(), and a browser that doesn't
// understand one selector in a list drops the whole rule, plain selectors included.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ROOT, waitingFor } = require('../helpers.cjs');

const css = fs.readFileSync(path.join(ROOT, 'src', 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
// every rule's selector list: the text before each { that isn't an @ rule
function selectorLists() {
  const out = [];
  const re = /([^{}]+)\{/g;
  let m;
  while ((m = re.exec(css))) {
    const sel = m[1].trim();
    if (sel && !sel.startsWith('@')) out.push(sel);
  }
  return out;
}
// split on commas that aren't inside brackets: body:has(#a, #b) is one selector
function split(list) {
  const parts = []; let depth = 0, cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

test('a :has() selector stands in a rule of its own, so older iPhones keep the plain selectors beside it',
  { todo: waitingFor('claude/perf-2026-12-11', 'src/style.css', 'body.res-up') }, () => {
    const mixed = selectorLists().filter((l) => { const p = split(l); return p.length > 1 && p.some((s) => s.includes(':has(')) && p.some((s) => !s.includes(':has(')); });
    assert.deepEqual(mixed, [], 'rules that mix :has() with plain selectors');
  });

test('the card classes that stand in for :has() are each used by a style rule',
  { todo: waitingFor('claude/perf-2026-12-11', 'src/style.css', 'body.res-up') }, () => {
    for (const k of ['res-up', 'cp-up', 'pause-up', 'card-up', 'lobby-up']) assert.ok(css.includes('.' + k), k + ' is used');
  });
