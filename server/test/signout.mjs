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

  // round 404: with the rate limits on, a thief flooding the shared per-wallet count with the stolen token, or a stranger
  // using up the sign-in count of the address the player shares, can't stop the player signing out
  const lim = await bootServer({ LOG_LEVEL: 'error', RATE_LIMIT: '1' });
  const P = apiClient(lim.url); const pk = await P.signIn();
  const thief = apiClient(lim.url); thief.setToken(P.token);
  let shut = 0;
  for (let i = 0; i < 650; i++) if ((await thief.api('/api/me')).status === 429) shut++;
  check(shut > 0 && (await P.api('/api/me')).status === 429, 'the flood fills the wallet\'s count for the player too (' + shut + ' refused)');
  const stranger = apiClient(lim.url);
  for (let i = 0; i < 40; i++) await stranger.api('/api/auth/nonce', { address: pk.address });
  const so2 = await P.api('/api/auth/signout', {});
  check(so2.ok === true, 'the player can still sign out everywhere: ' + JSON.stringify(so2));
  const tr = await thief.api('/api/me');
  check(tr.status === 401 || tr.status === 429, 'and the thief\'s copy is refused (' + tr.status + ')');
  // (signing in again from the stranger's address waits for the sign-in count by address, as before)
} catch (e) { console.error(e); check(false, 'no exception'); }
await stopAll();
process.exit(failed() ? 1 : 0);
