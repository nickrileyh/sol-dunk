// Round 205: the per-network cover share counted each IPv6 /64 as its own network. A tunnel broker hands anyone a
// whole /48 for free (65,536 /64s), so one person with one free /48 could put a wallet on each of 20 /64s, keep a
// minimum Hard bet open on each and hold enough of the cover that nobody else could place a Hard bet. A /48 as a whole
// now holds at most NET48_COVER_SHARE (twice the per-network share), and a fresh tunnel /48 is still only one of them.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { netKey, net48Key } from '../lib/http.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const SOL = 1e9, HARD = E.DIFFS.length - 1;
function cli(url, ip) {
  const c = apiClient(url), base = c.api;
  c.api = (p, body) => base(p, body, { 'x-test-ip': ip });
  return c;
}

// the /48 key: the first three groups of an IPv6 address; IPv4 (alone or as ::ffff:) has none
check(net48Key('2001:db8:1:7::1') === '2001:db8:1::/48', '/48 of a full address (' + net48Key('2001:db8:1:7::1') + ')');
check(net48Key('2001:0db8:0001:ffff:1:2:3:4') === '2001:db8:1::/48', '/48 ignores leading zeros');
check(net48Key('2001:db8::1') === '2001:db8:0::/48', '/48 of a short address');
check(net48Key('1.2.3.4') === null && net48Key('::ffff:1.2.3.4') === null, 'IPv4 has no /48');
check(netKey('2001:db8:1:7::1') !== netKey('2001:db8:1:8::1'), 'two /64s are still two networks');

try {
  // 40 SOL of cover: a Hard minimum bet (0.001 SOL) holds 1 SOL while open, and Hard bets stop once less than 20 SOL is free
  const s = await bootServer({ MOCK_RESERVE_LAMPORTS: String(40 * SOL), IP_HEADER: 'x-test-ip', NETWORK: 'devnet', NET_COVER_SHARE: '0.2' });
  let held = 0, refused = '';
  for (let k = 0; k < 30; k++) {
    const c = cli(s.url, `2001:db8:1:${(k + 1).toString(16)}::1`); // one /48, a wallet on each of its /64s
    await c.signIn(); await c.api('/api/dev/faucet', { lamports: 0.01 * SOL });
    const r = await c.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'tun' + k });
    if (r.runId) held++; else { refused = r.error; break; }
  }
  console.log(`  one /48 kept ${held} Hard bets open (${refused || 'none refused'})`);
  check(held <= 16, 'one /48 holds at most about 40% of the cover (' + held + ' SOL of 40)');
  const h = cli(s.url, '2001:db8:ffff:1::5'); await h.signIn(); await h.api('/api/dev/faucet', { lamports: 1 * SOL });
  const hr = await h.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'honest' });
  check(!!hr.runId, 'a player on another network can still place a Hard bet (' + (hr.error || 'ok') + ')');
  // a different /48 is its own: a player there isn't held to the first /48's total
  const o = cli(s.url, '2001:db8:2:1::9'); await o.signIn(); await o.api('/api/dev/faucet', { lamports: 1 * SOL });
  const or = await o.api('/api/run/start', { difficulty: HARD, lamports: 0.001 * SOL, clientSeed: 'other48' });
  check(!!or.runId, 'a wallet on another /48 is counted on its own (' + (or.error || 'ok') + ')');
} catch (e) { console.log('  FAIL', e.stack); check(false, 'threw'); }
await stopAll();
console.log(failed() ? `cover-net48: ${failed()} FAILED` : 'cover-net48: all passed');
process.exit(failed() ? 1 : 0);
