// Provably fair seeds: the browser's own SHA-256 / HMAC code (pulled out of src/game.js, as server/test/run-flow.mjs
// does) must agree with Node's crypto, which the server uses. Level seed = HMAC-SHA256(serverSeed, clientSeed:nonce:level).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ROOT } = require('../helpers.cjs');

const gameSrc = fs.readFileSync(path.join(ROOT, 'src/game.js'), 'utf8');
const start = gameSrc.indexOf('const K256'), end = gameSrc.indexOf('// ---------------------------------------------------------------- settings');

test('the client crypto block can be found in src/game.js', () => {
  assert.ok(start > 0 && end > start, 'markers moved: update tests/unit/fairness.test.cjs and server/test/run-flow.mjs');
});

const client = start > 0 && end > start ? new Function(gameSrc.slice(start, end) + '; return { deriveLevelSeed, sha256, utf8, hex };')() : null;
const hmacHex = (key, msg) => crypto.createHmac('sha256', Buffer.from(key, 'utf8')).update(msg).digest('hex');

test('client SHA-256 matches Node for many lengths (block edges included)', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 300]) {
    const s = 'x'.repeat(n) + 'é☃';
    assert.equal(client.hex(client.sha256(client.utf8(s))), crypto.createHash('sha256').update(s, 'utf8').digest('hex'), 'length ' + n);
  }
});

test('client level seeds match the server: HMAC-SHA256(serverSeed, clientSeed:nonce:level)', () => {
  for (let i = 0; i < 50; i++) {
    const ss = crypto.randomBytes(32).toString('hex'), cs = 'client' + i + 'ü', nonce = i * 7;
    for (const L of [1, 2, 8, 'special', 'duel']) assert.equal(client.deriveLevelSeed(ss, cs, nonce, L), hmacHex(ss, `${cs}:${nonce}:${L}`));
  }
});

test('the server builds level seeds the same way (server/server.mjs)', () => {
  const s = fs.readFileSync(path.join(ROOT, 'server/server.mjs'), 'utf8');
  assert.match(s, /const levelSeed = \(run, L\) => hmacHex\(run\.serverSeed, `\$\{run\.clientSeed\}:\$\{run\.nonce\}:\$\{L\}`\)/);
});
