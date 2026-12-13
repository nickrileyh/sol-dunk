// Sign out. The page used to drop its token and nothing more, so the token itself (good for TOKEN_DAYS) still worked:
// a copy left on a shared computer, read by a browser extension or caught in a proxy's log could play and withdraw
// for days after the player signed out, and a player had no way to end a sign-in on another device. Now Sign out ends
// that sign-in on the server, Sign out on every device ends them all, and both outlast a restart.
import crypto from 'node:crypto';
import nacl from 'tweetnacl';
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SECRET = 's'.repeat(64);
const hmac = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('hex');
try {
  let s = await bootServer({ TOKEN_SECRET: SECRET });
  const kp = nacl.sign.keyPair();
  const phone = apiClient(s.url), laptop = apiClient(s.url);
  const { address } = await phone.signIn(kp); await laptop.signIn(kp);
  check(phone.token && laptop.token && phone.token !== laptop.token, 'two sign-ins of one wallet get tokens of their own');
  check((await phone.api('/api/me')).status === 200 && (await laptop.api('/api/me')).status === 200, 'both work');
  const kept = phone.token;
  const r1 = await phone.api('/api/auth/signout', {});
  check(r1.status === 200 && r1.everywhere === false, 'Sign out answers: ' + JSON.stringify(r1));
  check((await phone.api('/api/me')).status === 401, 'the signed-out token is refused');
  check((await phone.api('/api/withdraw', { lamports: 1e7, key: 'after-signout' })).status === 401, 'it can\'t withdraw either');
  check((await laptop.api('/api/me')).status === 200, 'the other sign-in carries on');
  check((await phone.api('/api/auth/signout', {})).status === 200, 'signing out an ended token again is harmless');

  // a token edited to carry another id fails its signature
  const parts = Buffer.from(laptop.token, 'base64url').toString().split('.');
  parts[3] = (parts[3][0] === 'x' ? 'y' : 'x') + parts[3].slice(1); // always a different id
  const forged = apiClient(s.url); forged.setToken(Buffer.from(parts.join('.')).toString('base64url'));
  check((await forged.api('/api/me')).status === 401, 'a token with its id changed is refused');

  // it holds across a restart (the ended sign-in is in the database)
  const dbUrl = s.dbUrl; // a restarted server gets its own database from the harness unless told this one
  s.kill();
  s = await bootServer({ TOKEN_SECRET: SECRET, DATABASE_URL: dbUrl });
  const again = apiClient(s.url); again.setToken(kept);
  const lap2 = apiClient(s.url); lap2.setToken(laptop.token);
  check((await again.api('/api/me')).status === 401 && (await lap2.api('/api/me')).status === 200, 'after a restart the ended token is still refused, the other still works');

  // Sign out on every device
  const tablet = apiClient(s.url); await tablet.signIn(kp);
  const r2 = await tablet.api('/api/auth/signout', { everywhere: true });
  check(r2.status === 200 && r2.everywhere === true, 'Sign out on every device answers');
  check((await tablet.api('/api/me')).status === 401 && (await lap2.api('/api/me')).status === 401, 'every sign-in of the wallet is ended');
  const fresh = apiClient(s.url); await fresh.signIn(kp);
  check((await fresh.api('/api/me')).status === 200, 'signing in again works');

  // a token from before ids (address.expiry.version.signature) is no longer taken: it couldn't be checked against the
  // sign-ins the server gave out (test/forged.mjs has the rest)
  const db = new pg.Client({ connectionString: dbUrl }); db.on('error', () => {}); await db.connect();
  const tv = (await db.query(`select doc->>'tv' as tv from users where address = $1`, [address])).rows[0].tv || 0;
  const body = `${address}.${Date.now() + 3600_000}.${tv}`;
  const old = apiClient(s.url); old.setToken(Buffer.from(`${body}.${hmac(body)}`).toString('base64url'));
  check((await old.api('/api/me')).status === 401 && (await fresh.api('/api/me')).status === 200, 'a token from before ids is refused, and the others carry on');
  check((await old.api('/api/auth/signout', {})).status === 200 && (await fresh.api('/api/me')).status === 200, 'signing it out is harmless and ends nothing');

  // the list of sign-ins can't grow without end: past 50 the oldest one ends
  await fresh.api('/api/auth/signout', { everywhere: true });
  const first = apiClient(s.url); await first.signIn(kp);
  const rest = [];
  for (let i = 0; i < 50; i++) { const c = apiClient(s.url); await c.signIn(kp); rest.push(c); }
  const sids = (await db.query(`select doc->'sids' as sids from users where address = $1`, [address])).rows[0].sids;
  check(Array.isArray(sids) && sids.length === 50, 'at most 50 sign-ins are kept: ' + (sids && sids.length));
  check((await first.api('/api/me')).status === 401 && (await rest[0].api('/api/me')).status === 200 && (await rest[49].api('/api/me')).status === 200, 'the 51st sign-in ends the oldest; the rest carry on');
  // sign-ins that have expired are dropped as new ones are added
  await db.query(`update users set doc = jsonb_set(doc, '{sids}', $2::jsonb) where address = $1`, [address, JSON.stringify([{ h: 'gone', e: Date.now() - 1000 }])]);
  const n1 = apiClient(s.url); await n1.signIn(kp);
  const sids2 = (await db.query(`select doc->'sids' as sids from users where address = $1`, [address])).rows[0].sids;
  check(sids2.length === 1 && sids2[0].h !== 'gone', 'sign-ins that have expired anyway are forgotten: ' + JSON.stringify(sids2));
  await db.end();

  // no token, or a token that isn't one: nothing to end, no error
  const anon = apiClient(s.url);
  check((await anon.api('/api/auth/signout', {})).status === 200, 'signing out with no token is harmless');
  anon.setToken('nonsense');
  check((await anon.api('/api/auth/signout', {})).status === 200, 'and with a broken one');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed() || process.exitCode) { console.log(`sign out: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('sign out: all checks passed');
