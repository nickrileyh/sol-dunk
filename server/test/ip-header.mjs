// Security round 154: IP_HEADER (cf-connecting-ip) makes a header the player's address. Without ORIGIN_SECRET it is
// believed from anyone who reaches the server, and the bundled docker-compose always opens ports 80 and 443, so "use a
// Cloudflare Tunnel instead" still left the server reachable unless the operator also closed those. Anyone could then
// send the header with an address on ADMIN_IPS and use a stolen operator token from anywhere, or send a new address
// each request and never meet a rate limit. On mainnet that was only a warning (TRUST_PROXY=true, the same hole, is
// refused); now it is refused too, unless ORIGIN_SECRET is set or ORIGIN_PRIVATE=1 says the server has no open ports.
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

try {
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', IP_HEADER: 'cf-connecting-ip' };
  const e1 = loadConfig(main).errors;
  check(e1.some((e) => /IP_HEADER/.test(e)), 'mainnet: IP_HEADER with nothing to stop players sending it is refused: ' + JSON.stringify(e1.filter((e) => /IP_HEADER/.test(e))));
  check(!loadConfig({ ...main, ORIGIN_SECRET: 'o'.repeat(48) }).errors.some((e) => /IP_HEADER/.test(e)), 'with ORIGIN_SECRET: fine');
  check(!loadConfig({ ...main, ORIGIN_PRIVATE: '1' }).errors.some((e) => /IP_HEADER/.test(e)), 'with ORIGIN_PRIVATE=1 (a tunnel, no open ports): fine');
  check(loadConfig({ ...main, ORIGIN_PRIVATE: '1' }).warnings.some((w) => /ORIGIN_PRIVATE/.test(w)), 'and it reminds the operator to close ports 80 and 443');

  // what it lets anyone do where it is believed (localnet here, which only warns): pass the admin address list
  const ADM = 'iphdr-admin-' + 'x'.repeat(40);
  const srv = await bootServer({ IP_HEADER: 'cf-connecting-ip', ADMIN_TOKEN: ADM, ADMIN_IPS: '203.0.113.9' });
  const call = (ip) => fetch(srv.url + '/api/admin/overview', { headers: { authorization: 'Bearer ' + ADM, ...(ip ? { 'cf-connecting-ip': ip } : {}) } }).then((r) => r.status);
  const plain = await call(null), faked = await call('203.0.113.9');
  console.log('  operator API with a stolen token, from an address not on ADMIN_IPS:', plain, '; with a made-up cf-connecting-ip on the list:', faked);
  check(plain === 403 && faked === 200, 'where IP_HEADER is believed, a made-up header passes ADMIN_IPS (why mainnet now needs ORIGIN_SECRET or ORIGIN_PRIVATE=1): ' + JSON.stringify([plain, faked]));
  srv.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`ip header: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('ip header: all checks passed');
