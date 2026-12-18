// A leaked TOKEN_SECRET. A sign-in token is the player's address, an expiry, a version and an id, signed with
// TOKEN_SECRET, so anyone who got hold of that one value (a leaked .env, a log line, a copy of the deploy folder) could
// make a token for any wallet, a dormant one included, and with it bet the balance away to themselves in duels or the
// pot (a withdrawal only goes to the wallet itself, so that is how the SOL would be taken). Now every sign-in the
// server gives out is kept on the player's record as a hash of its id, a token is taken only if its sign-in is there,
// one with a good signature that isn't raises an alert, and tokens from before ids are no longer taken. Changing
// TOKEN_SECRET ends every sign-in, and players sign in again as usual.
import crypto from 'node:crypto';
import nacl from 'tweetnacl';
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, SECRET = 'k7Qp2Lw9Xz4Rt6Yb1Nm8Vc3Hs5Gd0Fa' + 'J2uE7iO4pS9aT1kW6qZ3xC8vB5nM0lR4';
const hmac = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
const forge = (secret, address, { tv = 0, exp = Date.now() + 7 * 86400_000 - 60_000, id = crypto.randomBytes(12).toString('base64url'), parts = 5 } = {}) => {
  const body = parts === 5 ? `${address}.${exp}.${tv}.${id}` : `${address}.${exp}.${tv}`;
  return Buffer.from(`${body}.${hmac(secret, body)}`).toString('base64url');
};
const alerts = (s) => (s.output().match(/never gave out was used for/g) || []).length;
try {
  let s = await bootServer({ TOKEN_SECRET: SECRET, LOG_LEVEL: 'warn' });
  const dbUrl = s.dbUrl;
  const db = new pg.Client({ connectionString: dbUrl }); db.on('error', () => {}); await db.connect();

  // a player who signed in once, was paid and hasn't been back
  const victim = apiClient(s.url), vkp = nacl.sign.keyPair();
  const { address: V } = await victim.signIn(vkp);
  await victim.api('/api/dev/faucet', { lamports: 1 * SOL });
  const real = victim.token;
  check((await victim.api('/api/me')).status === 200, 'the player\'s own sign-in works');

  // someone with TOKEN_SECRET makes a token for them
  const thief = apiClient(s.url); thief.setToken(forge(SECRET, V));
  const a0 = alerts(s);
  check((await thief.api('/api/me')).status === 401, 'a token made with the leaked key is refused');
  check((await thief.api('/api/duel/start', { stakeLamports: 0.05 * SOL, clientSeed: 'abcd1234' })).status === 401 && (await thief.api('/api/withdraw', { lamports: 0.5 * SOL, key: 'forged-key-1' })).status === 401, 'it can\'t start a duel or withdraw');
  check(alerts(s) > a0, 'and the operator is alerted that TOKEN_SECRET is known to someone else');
  check(/change TOKEN_SECRET and restart now/.test(s.output()) && new RegExp('used for ' + V).test(s.output()), 'the alert names the wallet and what to do');
  check(Number((await db.query(`select balance from users where address = $1`, [V])).rows[0].balance) === 1 * SOL, 'the balance is untouched');
  // every version guess: refused the same way
  let any = false;
  for (let tv = 0; tv < 5; tv++) { const c = apiClient(s.url); c.setToken(forge(SECRET, V, { tv })); if ((await c.api('/api/me')).status !== 401) any = true; }
  check(!any, 'whatever version the token claims');
  // the old form without an id, which couldn't be checked: refused
  const old = apiClient(s.url); old.setToken(forge(SECRET, V, { parts: 4 }));
  check((await old.api('/api/me')).status === 401, 'a token in the old form, with no id, is refused');
  check((await victim.api('/api/me')).status === 200, 'the player\'s own sign-in still works');

  // the record holds no id that could be turned into a token
  const id = Buffer.from(real, 'base64url').toString().split('.')[3];
  const doc = JSON.stringify((await db.query(`select doc from users where address = $1`, [V])).rows[0].doc);
  check(id && !doc.includes(id) && /"sids"/.test(doc), 'the player\'s record keeps a hash of the sign-in, never its id');
  const everything = (await db.query(`select string_agg(t::text, '') as x from (select doc::text as t from users union all select value::text from settings union all select coalesce(details::text, '') from audit) q`)).rows[0].x;
  check(!everything.includes(id), 'nor does anything else in the database (so a stolen backup plus the key still can\'t make one)');

  // a token from before this server kept sign-ins (by its expiry) is refused quietly: the player just signs in again
  const a1 = alerts(s);
  const before = apiClient(s.url); before.setToken(forge(SECRET, V, { exp: Date.now() + 7 * 86400_000 - 3 * 3600_000 }));
  check((await before.api('/api/me')).status === 401 && alerts(s) === a1, 'a token given out before sign-ins were kept is refused without an alert');

  // rotate the key, as after a leak: every sign-in ends, and signing in again works
  const player2 = apiClient(s.url), p2 = nacl.sign.keyPair(); await player2.signIn(p2);
  s.kill();
  const NEW = 'Zr8Tq1Wm6Yp3Lk9Hc2Vn7Bx4Js0Gd5Fa' + 'U3oI8eA1sD6fG2hJ9kL4zX7cV0bN5mQw';
  s = await bootServer({ TOKEN_SECRET: NEW, DATABASE_URL: dbUrl, LOG_LEVEL: 'warn' });
  const v2 = apiClient(s.url); v2.setToken(real);
  check((await v2.api('/api/me')).status === 401, 'after changing TOKEN_SECRET the old sign-ins are refused');
  check(alerts(s) === 0, 'without a false alarm (their signature no longer checks)');
  const th2 = apiClient(s.url); th2.setToken(forge(SECRET, V));
  check((await th2.api('/api/me')).status === 401 && alerts(s) === 0, 'and the leaked key makes nothing that works');
  const back = apiClient(s.url); await back.signIn(vkp);
  check((await back.api('/api/me')).status === 200 && (await back.api('/api/me')).balanceLamports !== 0, 'the player signs in again and has their balance');
  const p2b = apiClient(s.url); await p2b.signIn(p2);
  check((await p2b.api('/api/me')).status === 200, 'so does everyone else');
  // a forged token with the new key is caught the same way
  const th3 = apiClient(s.url); th3.setToken(forge(NEW, V, { tv: (await db.query(`select (doc->>'tv')::int as tv from users where address = $1`, [V])).rows[0].tv || 0 }));
  check((await th3.api('/api/me')).status === 401 && alerts(s) === 1, 'and a token made with the new key, if that leaks too, is refused with an alert');

  // signing out ends that one sign-in and nothing else; the record shrinks
  const other = apiClient(s.url); await other.signIn(vkp);
  await back.api('/api/auth/signout', {});
  check((await back.api('/api/me')).status === 401 && alerts(s) === 1 && (await other.api('/api/me')).status === 200, 'a signed-out token is refused quietly, the other sign-in carries on');
  const rec = (await db.query(`select doc->'sids' as s, doc->'ended' as e from users where address = $1`, [V])).rows[0];
  check(Array.isArray(rec.s) && Array.isArray(rec.e) && rec.e.length === 1 && !rec.s.some((x) => x.h === rec.e[0].h), 'and the ended sign-in is off the list, noted as ended');
  await db.end();
  s.kill();

  // security round 277: past 50 sign-ins the oldest end, and past 50 ended ones the oldest fall off that list too. One
  // that fell off was still ours, so using it raised the leaked-secret alert: any player could raise it at will with 101
  // sign-ins of their own wallet, and the alert says to change TOKEN_SECRET, which signs everyone out
  const s3 = await bootServer({ TOKEN_SECRET: SECRET, LOG_LEVEL: 'warn', RATE_LIMIT: '0' });
  const many = apiClient(s3.url), mkp = nacl.sign.keyPair();
  const { address: M } = await many.signIn(mkp); const firstTok = many.token;
  for (let i = 1; i < 101; i++) await many.signIn(mkp);
  const lastTok = many.token, a3 = alerts(s3);
  many.setToken(firstTok);
  check((await many.api('/api/me')).status === 401 && alerts(s3) === a3, 'a player\'s 1st of 101 sign-ins is refused without the leaked-secret alert');
  many.setToken(lastTok);
  check((await many.api('/api/me')).status === 200, 'and their newest sign-in works');
  const th4 = apiClient(s3.url); th4.setToken(forge(SECRET, M, { exp: Date.now() + 7 * 86400_000 + 3_600_000 }));
  check((await th4.api('/api/me')).status === 401 && alerts(s3) === a3 + 1, 'a forged token for that player expiring later than any that fell off still raises it');
  const quiet = apiClient(s3.url); const { address: Q } = await quiet.signIn();
  const th5 = apiClient(s3.url); th5.setToken(forge(SECRET, Q));
  check((await th5.api('/api/me')).status === 401 && alerts(s3) === a3 + 2, 'and so does one for a player who signed in once');
  s3.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
console.log(failed() || process.exitCode ? `forged: ${failed()} FAILED` : 'forged: all checks passed');
process.exit(failed() || process.exitCode ? 1 : 0);
