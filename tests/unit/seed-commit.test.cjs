// The page checks that a start used the seed whose hash the server showed before the page picked its client seed
// (security rounds 675, 677). noteSeedHash keeps the hash the next start should use, and must not be fooled by answers
// that arrive out of order: one sent before a start and answered after it still names the seed the start used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT } = require('../helpers.cjs');

const gameSrc = fs.readFileSync(path.join(ROOT, 'src/game.js'), 'utf8');
const start = gameSrc.indexOf('const K256'), end = gameSrc.indexOf('// ---------------------------------------------------------------- settings');
const client = new Function(gameSrc.slice(start, end) + '; return { noteSeedHash };')();
const fresh = () => ({ next: null, used: new Set() });

test('the next hash follows each answer, and a start used the one shown before it', () => {
  const st = fresh();
  client.noteSeedHash(st, { balance: 1, nextSeedHash: 'h1' });
  assert.equal(st.next, 'h1');
  const told = st.next;
  client.noteSeedHash(st, { serverSeedHash: 'h1', nextSeedHash: 'h2' }); // the start's answer
  assert.equal(told, 'h1');
  assert.equal(st.next, 'h2');
});

test('a late answer carrying a used hash does not turn the clock back', () => {
  const st = fresh();
  client.noteSeedHash(st, { nextSeedHash: 'h1' });
  client.noteSeedHash(st, { serverSeedHash: 'h1', nextSeedHash: 'h2' }); // start answered first
  client.noteSeedHash(st, { balance: 1, nextSeedHash: 'h1' }); // a refresh sent before the start, answered after it
  assert.equal(st.next, 'h2', 'the next start is still checked against h2, so no false warning');
});

test('racing a mark names the mark\'s seed and leaves the player\'s own next hash alone', () => {
  const st = fresh();
  client.noteSeedHash(st, { nextSeedHash: 'mine' });
  client.noteSeedHash(st, { serverSeedHash: 'marks', nextSeedHash: 'mine', rival: {} });
  assert.equal(st.next, 'mine');
});

test('the three server starts compare against the hash held before they ask', () => {
  const n = (gameSrc.match(/await (?:this|ServerBank)\.seeded\('\/api\/(?:run|special|duel)\/start'/g) || []).length;
  assert.equal(n, 3, 'run, special and duel starts go through seeded(), which sends the held hash');
  assert.ok(/const clientSeed = randomHex\(8\), told = this\.seeds\.next;/.test(gameSrc), 'seeded() reads the held hash and a new client seed on each try');
  assert.ok(/if \(e\.code !== 'seed' \|\| k\) throw e; await this\.refresh\(\);/.test(gameSrc), 'a refused start reads the current hash and tries once more');
  assert.ok(/committed: told && !j\.rival \? told === j\.serverSeedHash : null/.test(gameSrc), 'a duel that races a mark is not compared');
  assert.ok(/h\.committed === false/.test(gameSrc), 'Verify warns when a start used a different seed');
});

test('the fairness page shows the next run\'s seed hash to a signed-in player, escaped', () => {
  assert.ok(/<h3>Your next run<\/h3><span class="mono">hash \$\{esc\(nextHash\)\}<\/span>/.test(gameSrc), 'Odds & fairness shows the held hash');
  assert.ok(/const nextHash = typeof ServerBank !== 'undefined' && ServerBank\.token && ServerBank\.seeds && ServerBank\.seeds\.next;/.test(gameSrc), 'only when signed in to the server');
});
