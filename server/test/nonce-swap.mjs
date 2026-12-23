// Security round 220: anyone can ask for any wallet's sign-in message, and once the stored one had less than 90 s left
// a stranger's ask replaced it. A stranger who asks for a wallet's message as it crosses that line (the message shows
// its own expiry) made the owner's sign-in fail whenever the owner took longer to sign than the time left over 90 s.
// A message handed out now stays good until its own expiry, even after a newer one replaces it, and asks for one
// wallet's message take turns (round 221).
import nacl from 'tweetnacl'; import bs58 from 'bs58'; import pg from 'pg';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
try {
  const srv = await bootServer({});
  const post = async (p, b) => { const r = await fetch(srv.url + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const db = new pg.Client({ connectionString: srv.dbUrl }); await db.connect();
  const sign = (kp, m) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(m), kp.secretKey));
  let lost = 0, ok = 0;
  for (let i = 0; i < 5; i++) {
    const kp = nacl.sign.keyPair(), address = bs58.encode(kp.publicKey);
    const m0 = (await post('/api/auth/nonce', { address })).message;          // stands for a message asked for earlier
    await db.query('update nonces set exp = $2 where address = $1', [address, Date.now() + 92_000]); // ...now 92 s from its end
    const mine = (await post('/api/auth/nonce', { address })).message;        // the owner's wallet gets it (more than 90 s left)
    check(mine === m0, 'the owner is handed the message still standing');
    await new Promise((r) => setTimeout(r, 2500));                            // the owner reads the wallet's prompt
    const theirs = (await post('/api/auth/nonce', { address })).message;      // a stranger asks as it crosses 90 s
    const r = await post('/api/auth/verify', { address, signature: sign(kp, mine) });
    if (r.token) ok++; else lost++;
    if (i === 0) console.log('stranger got a new message:', theirs !== mine, '| owner verify:', r.status, r.error || 'token');
  }
  check(lost === 0, `the owner's signed message still signs in after a stranger asks for a new one (${ok} signed in, ${lost} refused)`);
  // round 221: a stranger sending twelve asks at once as the message crosses 90 s left. Without a lock a later
  // ask also replaced the new message and pushed the owner's out of the kept slot (2 to 4 of 20 owners refused in three tries)
  let lost2 = 0;
  for (let i = 0; i < 20; i++) {
    const kp = nacl.sign.keyPair(), address = bs58.encode(kp.publicKey);
    const mine = (await post('/api/auth/nonce', { address })).message;
    await db.query('update nonces set exp = $2 where address = $1', [address, Date.now() + 85_000]);
    await Promise.all(Array.from({ length: 12 }, () => post('/api/auth/nonce', { address })));
    if (!(await post('/api/auth/verify', { address, signature: sign(kp, mine) })).token) lost2++;
  }
  check(lost2 === 0, `twelve asks at once by a stranger don't push out the owner's message (${lost2} of 20 refused)`);
  // the replaced message is still one use only, and a sign-in with either message clears both
  const kp = nacl.sign.keyPair(), address = bs58.encode(kp.publicKey);
  const a = (await post('/api/auth/nonce', { address })).message;
  await db.query('update nonces set exp = $2 where address = $1', [address, Date.now() + 80_000]);
  const b = (await post('/api/auth/nonce', { address })).message;
  check(a !== b, 'a message with under 90 s left is replaced');
  const r1 = await post('/api/auth/verify', { address, signature: sign(kp, a) });
  const r2 = await post('/api/auth/verify', { address, signature: sign(kp, a) });
  const r3 = await post('/api/auth/verify', { address, signature: sign(kp, b) });
  check(!!r1.token && !r2.token && !r3.token, 'the older message signs in once, and then neither works again: ' + JSON.stringify([r1.status, r2.status, r3.status]));
  const kq = nacl.sign.keyPair(), aq = bs58.encode(kq.publicKey);
  const qa = (await post('/api/auth/nonce', { address: aq })).message;
  await db.query('update nonces set exp = $2 where address = $1', [aq, Date.now() + 80_000]);
  const qb = (await post('/api/auth/nonce', { address: aq })).message;
  const s1 = await post('/api/auth/verify', { address: aq, signature: sign(kq, qb) });
  const s2 = await post('/api/auth/verify', { address: aq, signature: sign(kq, qa) });
  check(!!s1.token && !s2.token, 'the newer message signs in, and the older one is cleared with it: ' + JSON.stringify([s1.status, s2.status]));
  // an older message past its own expiry doesn't come back
  const c = nacl.sign.keyPair(), ca = bs58.encode(c.publicKey);
  const m1 = (await post('/api/auth/nonce', { address: ca })).message;
  await db.query('update nonces set exp = $2 where address = $1', [ca, Date.now() + 60_000]);
  await post('/api/auth/nonce', { address: ca });
  await db.query(`update nonces set exp = $2 where address = '~' || $1`, [ca, Date.now() - 1000]);
  const r4 = await post('/api/auth/verify', { address: ca, signature: sign(c, m1) });
  check(!r4.token, 'an older message past its own expiry is refused: ' + JSON.stringify([r4.status, r4.error]));
  // someone else's signature over either message signs nobody in, and the messages stay for the owner
  const x = nacl.sign.keyPair(), xa = bs58.encode(x.publicKey);
  const xm = (await post('/api/auth/nonce', { address: xa })).message;
  const bad1 = await post('/api/auth/verify', { address: xa, signature: sign(nacl.sign.keyPair(), xm) });
  const good = await post('/api/auth/verify', { address: xa, signature: sign(x, xm) });
  check(!bad1.token && bad1.status === 401 && !!good.token, 'a stranger\'s signature is refused and the owner still signs in: ' + JSON.stringify([bad1.status, good.status]));
  await db.end();
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // security round 264: base58 decoding is quadratic, and the signature's length wasn't checked. One sign-in with a
  // 60,000-character signature (well inside the 64 KB body limit) held the whole server for about 2.5 s; three at once
  // for 8 s. A signature is 64 bytes, at most 88 characters of base58: anything longer is refused before decoding.
  const srv = await bootServer({ LOG_LEVEL: 'warn' });
  const p2 = (path, b) => fetch(srv.url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
  const k = nacl.sign.keyPair(), ka = bs58.encode(k.publicKey);
  const km = (await p2('/api/auth/nonce', { address: ka })).message;
  const t0 = performance.now();
  const big = await p2('/api/auth/verify', { address: ka, signature: '2'.repeat(60000) });
  const took = performance.now() - t0;
  check(big.status === 400 && !big.token && took < 1000, 'a 60,000-character signature is refused at once: ' + JSON.stringify([big.status, big.error, Math.round(took)]));
  const sig = bs58.encode(nacl.sign.detached(new TextEncoder().encode(km), k.secretKey));
  check(!!(await p2('/api/auth/verify', { address: ka, signature: sig })).token, 'the wallet still signs in with its real signature after it');
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
try {
  // security round 243: asks for made-up addresses from one free tunnel /48 (65,536 /64s, 30 a minute each) filled the
  // table and every ask cleared it, waiting on each other (deadlocks, sign-ins hung up to 29 s). A /48 now asks at most
  // 240 a minute in all, and expired messages are cleared at most every 10 s (that part is in security.mjs).
  const srv = await bootServer({ LOG_LEVEL: 'warn', RATE_LIMIT: '1', IP_HEADER: 'x-real-ip' });
  const ask = (ip) => fetch(srv.url + '/api/auth/nonce', { method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': ip }, body: JSON.stringify({ address: bs58.encode(nacl.sign.keyPair().publicKey) }) }).then((r) => r.status);
  let made = 0, refused = 0;
  for (let n = 1; n <= 40; n++) for (let i = 0; i < 7; i++) { const st = await ask(`2001:db8:dd:${n}::1`); if (st === 200) made++; else if (st === 429) refused++; }
  check(made === 240 && refused === 40, 'one /48 over 40 of its /64s gets 240 messages a minute, not 280: ' + JSON.stringify([made, refused]));
  check(await ask('2001:db8:ee:1::1') === 200 && await ask('198.51.100.9') === 200, 'another /48 and an IPv4 address still get theirs');
} catch (e) { check(false, 'error: ' + (e.stack || e)); } finally { await stopAll(); }
if (failed()) { console.log(`nonce swap: ${failed()} check(s) failed`); process.exit(1); }
console.log('nonce swap: ok');
