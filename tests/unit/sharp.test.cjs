// The winner flag (server/lib/sharp.mjs): a steady edge is caught, one lucky deep run is not.
const test = require('node:test');
const assert = require('node:assert');
const CFG = { sharpRtp: 1.08, sharpMinRuns: 150, sharpRunCap: 2, sharpZ: 4.5, sharpZMinRuns: 75 };
const L = 1_000_000_000, BET = 0.1 * L;
let S;
test.before(async () => { S = await import('../../server/lib/sharp.mjs'); });
const fresh = () => ({ runs: 0, wagered: 0, returned: 0 });
function play(u, mult, regular = true) { const pay = Math.floor(BET * mult); u.runs++; u.wagered += BET; u.returned += pay; S.sharpAdd(u, BET, pay, regular, CFG); }
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);

test('a steady 4% edge under the line is flagged as a steady winner', () => {
  const u = fresh(); let n = 0;
  while (!S.sharpWhy(u, CFG) && n < 5000) { play(u, rnd() < 0.5 ? 1.24 : 0.84); n++; } // 104% on average, like an Easy pro at checkpoint 2
  assert.equal(S.sharpWhy(u, CFG), 'steady winner');
  assert.ok(u.returned / u.wagered < CFG.sharpRtp, 'it never crossed the 108% line');
});

test('one lucky 40x run among ordinary losing runs flags no one', () => {
  const u = fresh();
  for (let i = 0; i < 149; i++) play(u, rnd() < 0.5 ? 1.5 : 0.3);
  play(u, 40);
  assert.ok(u.returned / u.wagered > CFG.sharpRtp, 'uncapped, the line would have flagged this player at run 150');
  assert.equal(S.sharpWhy(u, CFG), null);
  for (let i = 0; i < 300; i++) { play(u, rnd() < 0.5 ? 1.5 : 0.3); assert.equal(S.sharpWhy(u, CFG), null, `run ${u.runs}`); }
});

test('a big special win still counts in full toward the line', () => {
  const u = fresh();
  for (let i = 0; i < 150; i++) play(u, i % 4 === 0 ? 5 : 0, false); // a 5x special won one time in four: 125%
  assert.equal(S.sharpWhy(u, CFG), 'high return');
});

test('accounts from before the evidence test start with no history and are judged by the line alone', () => {
  const u = { runs: 400, wagered: 40 * L, returned: 41 * L };
  assert.equal(S.sharpWhy(u, CFG), null);
  u.returned = 44 * L;
  assert.equal(S.sharpWhy(u, CFG), 'high return');
});

test('a pro going deep on Easy is caught well before 150 runs', () => {
  const u = fresh();
  while (!S.sharpWhy(u, CFG) && u.runs < 150) play(u, rnd() < 0.6 ? 3.5 : 0); // about 210%, like an Easy pro at checkpoint 6
  assert.equal(S.sharpWhy(u, CFG), 'steady winner');
  assert.ok(u.runs < 120, `flagged at run ${u.runs}`);
});

test('a strong duelist or pot winner is not flagged for beating other players', () => {
  const u = fresh();
  for (let i = 0; i < 400; i++) { // wins 80% of duels: 152% of stakes, all from other players
    const pay = rnd() < 0.8 ? Math.floor(1.9 * BET) : 0; u.runs++; u.wagered += BET; u.returned += pay; S.sharpPvp(u, BET, pay);
  }
  for (let i = 0; i < 100; i++) play(u, rnd() < 0.5 ? 1.5 : 0.3); // and a few ordinary house runs
  u.returned += 0.02 * u.wagered; // rewards on everything bet
  assert.equal(S.sharpWhy(u, CFG), null);
  for (let i = 0; i < 200; i++) play(u, rnd() < 0.8 ? 1.4 : 0.1); // then beats the house: about 114%
  assert.equal(S.sharpWhy(u, CFG), 'high return');
});

test('an account an operator unflags is judged afresh, not flagged again by the same history', () => {
  const u = fresh();
  for (let i = 0; i < 150; i++) play(u, i % 2 ? 1.6 : 0.8); // 120%: flagged
  assert.equal(S.sharpWhy(u, CFG), 'high return');
  S.sharpReset(u);
  assert.equal(S.sharpWhy(u, CFG), null, 'cleared');
  for (let i = 0; i < 300; i++) { play(u, i % 2 ? 1.5 : 0.5); assert.equal(S.sharpWhy(u, CFG), null, `losing run ${i} after the reset`); } // 100%
  for (let i = 0; i < 400 && !S.sharpWhy(u, CFG); i++) play(u, i % 2 ? 1.6 : 0.8);
  assert.ok(S.sharpWhy(u, CFG), 'winning again after the reset is caught again');
});
