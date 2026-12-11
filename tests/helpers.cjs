// Shared helpers for the test suite (node:test, no dependencies).
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const src = (f) => require(path.join(ROOT, 'src', f));
const E = src('engine.cjs');
const B = src('bot.cjs');

// Fly a level (or any course def) with a bot. Returns the taps it made (first tap at tick 0, as the game does), the
// final state and a per-tick event log, so a test can replay the taps and compare.
function playBot(level, skill, salt) {
  const st = E.createState(level);
  const bot = B.createBot(skill, E.makeRng('test|' + skill + '|' + salt));
  const taps = [], evs = [];
  let tap = true;
  while (!st.done) {
    if (tap) taps.push(st.tick);
    const ev = E.step(st, tap);
    evs.push(ev);
    tap = B.decide(bot, st);
  }
  return { taps, st, evs };
}

const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));

// Tests for a fix still on another branch run as "todo" (their failures don't fail the suite) until the fix's own code
// is on this branch, found by a piece of text it adds. From then on they count like any other test.
function waitingFor(branch, file, text) {
  let src = '';
  try { src = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { /* the file may not exist yet */ }
  return src.includes(text) ? false : 'waiting for ' + branch + ' to merge';
}

module.exports = { waitingFor, ROOT, src, E, B, playBot, close };
