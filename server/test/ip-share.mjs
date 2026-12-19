// Security round 165: players behind one public address (a phone carrier's, a campus's, a café's) share the address's
// request limit. A stranger with no account sent 650 quick requests and a signed-in player's level hand-in was refused
// for 20 seconds straight, long enough for the level to run out of time and the bet to be lost; their balance and
// withdrawals were refused too, for as long as the stranger kept going (round 166). A signed-in wallet's requests now
// count against that wallet's own limit (a cancelled sign-in apart, round 168); signing in stays counted by address.
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import E from '../../src/engine.cjs';
import B from '../../src/bot.cjs';

try {
  const srv = await bootServer({ RATE_LIMIT: '1' });
  const V = apiClient(srv.url); await V.signIn(); await V.api('/api/dev/faucet', { lamports: 1e9 });
  const st0 = await V.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'ipshare1' });
  const st = E.createState(E.generateLevel(st0.levelSeed, 0, 1)), bot = B.createBot('good', E.makeRng('ipshare')), taps = [0];
  let tap = true; while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  let n429 = 0;
  await Promise.all(Array.from({ length: 650 }, () => fetch(srv.url + '/api/config').then((r) => { if (r.status === 429) n429++; })));
  check(n429 > 0, 'a stranger with no account still meets the shared limit (' + n429 + ' of 650 refused)');
  check((await fetch(srv.url + '/api/run/level', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status === 429, 'and so does a hand-in with no sign-in');
  const r = await V.api('/api/run/level', { runId: st0.runId, level: 1, taps });
  check(r.status !== 429 && Array.isArray(r.outcomes), 'a signed-in player behind the same address still hands their level in: ' + JSON.stringify([r.status, r.error]));
  if (r.status === 'checkpoint') {
    const c = await V.api('/api/run/cashout', { runId: st0.runId });
    check(c.status !== 429, 'and cashes out: ' + c.status);
  }
  check((await V.api('/api/me')).status === 200, 'and sees their balance');
  const w = await V.api('/api/withdraw', { lamports: 5_000_000 });
  check(w.status !== 429, 'and can withdraw: ' + JSON.stringify([w.status, w.error]));
  // what is left to the stranger: signing in has no wallet yet, so it is still counted by address and they can still
  // stop new sign-ins there; players already signed in (a sign-in lasts days) play and withdraw as usual
  check((await fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: V.address || 'x' }) })).status === 429, 'new sign-ins from that address wait out the stranger (known, see SECURITY.md)');
  srv.kill();
  // and how many wallets one address can make: about 15 a minute (a sign-in is two steps, 30 steps a minute)
  const s2 = await bootServer({ RATE_LIMIT: '1' });
  let signed = 0;
  for (let i = 0; i < 32; i++) { const C = apiClient(s2.url); if ((await C.signIn()).r.token) signed++; }
  check(signed === 15, 'one address signs in 15 new wallets a minute (' + signed + ' of 32)');
  s2.kill();
  // a stolen sign-in the operator cancelled (revoke) counts apart from the player's new sign-ins (round 168): the thief
  // kept sending the dead token and the real player, signed in again, got "too many requests" everywhere
  const ADM = 'ipshare-admin-' + 'z'.repeat(40);
  const s3 = await bootServer({ RATE_LIMIT: '1', ADMIN_TOKEN: ADM });
  const P = apiClient(s3.url), pk = (await P.signIn()) && P.kp, dead = P.token, pa = (await P.api('/api/me')).address;
  await P.api('/api/dev/faucet', { lamports: 1e9 });
  check((await fetch(s3.url + '/api/admin/users/' + pa + '/revoke', { method: 'POST', headers: { authorization: 'Bearer ' + ADM, 'content-type': 'application/json' }, body: '{}' })).status === 200, 'the operator cancels a stolen sign-in');
  const T = apiClient(s3.url); T.setToken(dead);
  let r429 = 0;
  await Promise.all(Array.from({ length: 650 }, () => T.api('/api/me').then((x) => { if (x.status === 429) r429++; })));
  check(r429 > 0, 'the thief\'s dead sign-in meets the limit (' + r429 + ' of 650 refused)');
  P.setToken(null); await P.signIn(pk);
  const me2 = await P.api('/api/me'), w2 = await P.api('/api/withdraw', { lamports: 10_000_000 }), rs = await P.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'ipshare3' });
  check(me2.status === 200 && w2.status !== 429 && rs.status !== 429, 'the real player, signed in again, plays and withdraws: ' + JSON.stringify([me2.status, w2.status, w2.error, rs.status, rs.error]));
  s3.kill();
  // security round 244: requests with no sign-in from one IPv6 /48 (65,536 /64s) count for the /48 as a whole, 3,000 a
  // minute; a flood of the duel page from them slowed every bet to a third of a second. Signed-in players there are not held.
  const s4 = await bootServer({ RATE_LIMIT: '1', IP_HEADER: 'x-real-ip' });
  const W = apiClient(s4.url); await W.signIn();
  const get = (p, ip, tk) => fetch(s4.url + p, { headers: { 'x-real-ip': ip, ...(tk ? { authorization: 'Bearer ' + tk } : {}) } }).then(async (r) => { await r.arrayBuffer(); return r.status; });
  const codes = {};
  for (let n = 1; n <= 12; n++) { const all = await Promise.all(Array.from({ length: 260 }, () => get('/api/config', `2001:db8:77:${n}::1`))); for (const c of all) codes[c] = (codes[c] || 0) + 1; }
  check(codes[200] === 3000 && codes[429] === 120, 'one /48 over 12 of its /64s gets 3,000 answers a minute with no sign-in, not 3,120: ' + JSON.stringify(codes));
  check(await get('/api/me', '2001:db8:77:5::1', W.token) === 200, 'a signed-in player on that /48 is not held back');
  // security round 693: once the /48 is full, a /64 in it that hasn't asked yet is refused at once, with how long to wait
  { const r = await fetch(s4.url + '/api/config', { headers: { 'x-real-ip': '2001:db8:77:99::1' } }); await r.arrayBuffer();
    const ra = Number(r.headers.get('retry-after'));
    check(r.status === 429 && ra >= 1 && ra <= 60, 'a new /64 in the full /48 is refused, told to wait ' + ra + ' s'); }
  check(await get('/api/config', '2001:db8:78:1::1') === 200 && await get('/api/config', '198.51.100.44') === 200, 'another /48 and an IPv4 address are not held back');
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`ip share: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('ip share: all checks passed');
