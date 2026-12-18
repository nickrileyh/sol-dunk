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
  const call = (ip) => fetch(srv.url + '/api/admin/me', { headers: { authorization: 'Bearer ' + ADM, ...(ip ? { 'cf-connecting-ip': ip } : {}) } }).then((r) => r.status);
  const plain = await call(null), faked = await call('203.0.113.9');
  console.log('  operator API with a stolen token, from an address not on ADMIN_IPS:', plain, '; with a made-up cf-connecting-ip on the list:', faked);
  check(plain === 403 && faked === 200, 'where IP_HEADER is believed, a made-up header passes ADMIN_IPS (why mainnet now needs ORIGIN_SECRET or ORIGIN_PRIVATE=1): ' + JSON.stringify([plain, faked]));
  srv.kill();

  // security round 271: ADMIN_IPS was compared as written, so another spelling of the same address, a range or a host
  // name locked the operator out, and nothing at start-up said why
  const odd = loadConfig({ ...main, ORIGIN_SECRET: 'o'.repeat(48), ADMIN_IPS: '203.0.113.7, 203.0.113.0/24, ops.example.com' }).errors.filter((e) => /^ADMIN_IPS holds/.test(e));
  check(odd.length === 1 && /203\.0\.113\.0\/24/.test(odd[0]) && /ops\.example\.com/.test(odd[0]) && !/"203\.0\.113\.7"/.test(odd[0]), 'mainnet: a range or a host name in ADMIN_IPS stops the start, naming them: ' + JSON.stringify(odd));
  check(loadConfig({ ADMIN_IPS: 'localhost' }).warnings.some((w) => /^ADMIN_IPS holds/.test(w)), 'off mainnet it is a warning');
  for (const spelling of ['::FFFF:203.0.113.9', '0:0:0:0:0:ffff:cb00:7109']) {
    const s2 = await bootServer({ IP_HEADER: 'cf-connecting-ip', ADMIN_TOKEN: ADM, ADMIN_IPS: spelling });
    const ok = await fetch(s2.url + '/api/admin/me', { headers: { authorization: 'Bearer ' + ADM, 'cf-connecting-ip': '203.0.113.9' } }).then((r) => r.status);
    const other = await fetch(s2.url + '/api/admin/me', { headers: { authorization: 'Bearer ' + ADM, 'cf-connecting-ip': '203.0.113.10' } }).then((r) => r.status);
    check(ok === 200 && other === 403, 'ADMIN_IPS written as ' + spelling + ' lets in 203.0.113.9 and still no other address: ' + JSON.stringify([ok, other]));
    s2.kill();
  }
  const s3 = await bootServer({ IP_HEADER: 'cf-connecting-ip', ADMIN_TOKEN: ADM, ADMIN_IPS: '2001:DB8:0:0:0:0:0:1' });
  const v6 = await fetch(s3.url + '/api/admin/me', { headers: { authorization: 'Bearer ' + ADM, 'cf-connecting-ip': '2001:db8::1' } }).then((r) => r.status);
  check(v6 === 200, 'an IPv6 address written out in full and in capitals matches its short form: ' + v6);
  s3.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`ip header: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('ip header: all checks passed');
