// A player can end every sign-in of theirs at once (security round 403). A stolen token can't withdraw anywhere else,
// but it could lose duels on purpose to the thief's marks and pass the player's balance on, and only an operator could
// end it. POST /api/auth/signout ends every token of that wallet; signing in with the wallet again gives a fresh one.
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9;
try {
  const srv = await bootServer({ LOG_LEVEL: 'error' });
  const A = apiClient(srv.url); const me = await A.signIn(); await A.api('/api/dev/faucet', { lamports: SOL });
  const phone = A.token;
  const stolen = apiClient(srv.url); stolen.setToken(phone);
  check((await stolen.api('/api/me')).address === me.address, 'a copied token works before sign-out');
  const B = apiClient(srv.url); B.setToken(phone); // the same player on a second device
  const other = apiClient(srv.url); const om = await other.signIn();

  check((await apiClient(srv.url).api('/api/auth/signout', {})).status === 401, 'sign-out needs a sign-in');
  const so = await A.api('/api/auth/signout', {});
  check(so.ok === true, 'the player signs out everywhere');
  check((await stolen.api('/api/me')).status === 401, 'the copied token no longer works');
  check((await B.api('/api/me')).status === 401, 'nor does the token on the other device');
  check((await stolen.api('/api/duel/start', { clientSeed: 'rival1', stakeLamports: SOL / 10 })).status === 401, 'the copied token can\'t start a duel');
  check((await stolen.api('/api/auth/signout', {})).status === 401, 'nor sign out again');
  check((await other.api('/api/me')).address === om.address, 'another player stays signed in');

  // signing in with the same wallet again gives a working token and keeps the balance
  await A.signIn(A.kp);
  const m2 = await A.api('/api/me');
  check(m2.address === me.address && m2.balance === SOL, 'signing in again works and keeps the balance');
  check((await stolen.api('/api/me')).status === 401, 'the old token stays dead after a new sign-in');
} catch (e) { console.error(e); check(false, 'no exception'); }
await stopAll();
process.exit(failed() ? 1 : 0);
