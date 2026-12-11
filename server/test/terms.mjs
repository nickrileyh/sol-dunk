// The age and terms tick (TERMS_VERSION): off by default; when set, a player ticks "old enough" and "accept the terms"
// before a deposit or paid play, and again when the version changes. Withdrawals never wait on it.
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9;
try {
  // config: off unless set, the age from 18 to 21, a version in plain characters, a warning on mainnet without it
  const base = { NETWORK: 'devnet' };
  check(loadConfig(base).CFG.termsVersion === '' && loadConfig(base).CFG.minAge === 18, 'terms are off by default, age 18');
  check(loadConfig({ ...base, MIN_AGE: '17' }).errors.some((e) => /MIN_AGE/.test(e)), 'MIN_AGE under 18 is refused');
  check(loadConfig({ ...base, MIN_AGE: '22' }).errors.some((e) => /MIN_AGE/.test(e)), 'MIN_AGE over 21 is refused');
  check(loadConfig({ ...base, TERMS_VERSION: 'v 1<script>' }).errors.some((e) => /TERMS_VERSION/.test(e)), 'a TERMS_VERSION with odd characters is refused');
  check(loadConfig({ ...base, TERMS_VERSION: 'v1', TERMS_URL: 'javascript:alert(1)' }).errors.some((e) => /TERMS_URL/.test(e)), 'a TERMS_URL that isn’t http(s) is refused');
  check(loadConfig({ NETWORK: 'mainnet-beta' }).warnings.some((w) => /TERMS_VERSION/.test(w)), 'mainnet without TERMS_VERSION warns');

  // off: nothing is asked
  const off = await bootServer();
  const a = apiClient(off.url); await a.signIn();
  check((await a.api('/api/me')).terms === null, 'off: /api/me says nothing is asked');
  await a.api('/api/dev/faucet', { lamports: 1 * SOL });
  check((await a.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'termsseed0' })).status === 200, 'off: play starts without a tick');
  off.kill();

  // on
  const s = await bootServer({ TERMS_VERSION: 'v1', TERMS_URL: 'https://example.com/terms', MIN_AGE: '21' });
  const c = apiClient(s.url); const { r } = await c.signIn();
  check(r.terms && r.terms.version === 'v1' && r.terms.minAge === 21 && r.terms.accepted === false, 'sign-in says the terms are to be accepted, age 21');
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const run = await c.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'termsseed1' });
  check(run.status === 403 && run.code === 'terms', 'a bet before the tick is refused with code terms');
  const pot = await c.api('/api/pot/start', {});
  check(pot.status === 403 && pot.code === 'terms', 'a pot attempt before the tick is refused');
  const duel = await c.api('/api/duel/start', { clientSeed: 'termsduel1' });
  check(duel.status === 403 && duel.code === 'terms', 'a duel before the tick is refused');
  const dep = await c.api('/api/deposit/prepare', { lamports: 0.1 * SOL });
  check(dep.status === 403 && dep.code === 'terms', 'a deposit before the tick is refused');
  const w = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!!w.signature && w.code !== 'terms', 'a withdrawal never waits on the tick');
  check((await c.api('/api/me')).balance === 0.9 * SOL, 'the withdrawal came off the balance');

  // accepting: both boxes, the current version
  check((await c.api('/api/terms/accept', { version: 'v1', age: true })).status === 400, 'one box ticked is refused');
  check((await c.api('/api/terms/accept', { version: 'v1', age: 'yes', accept: true })).status === 400, 'only true counts as ticked');
  const stale = await c.api('/api/terms/accept', { version: 'v0', age: true, accept: true });
  check(stale.status === 400 && stale.code === 'terms', 'an old version is refused');
  const ok = await c.api('/api/terms/accept', { version: 'v1', age: true, accept: true });
  check(ok.status === 200 && ok.terms.accepted === true, 'both boxes on the current version are accepted');
  check((await c.api('/api/me')).terms.accepted === true, 'the acceptance is saved');
  check((await c.api('/api/run/start', { difficulty: 0, lamports: 0.01 * SOL, clientSeed: 'termsseed2' })).status === 200, 'after the tick, play starts');
  check((await c.api('/api/deposit/prepare', { lamports: 0.1 * SOL })).code !== 'terms', 'after the tick, a deposit is no longer refused for the terms');
  const anon = apiClient(s.url);
  check((await anon.api('/api/terms/accept', { version: 'v1', age: true, accept: true })).status === 401, 'accepting needs a sign-in');
  s.kill();

  // a new version asks again; the same database, a server started with v2
  const s2 = await bootServer({ TERMS_VERSION: 'v2' });
  const d = apiClient(s2.url); await d.signIn();
  await d.api('/api/terms/accept', { version: 'v2', age: true, accept: true });
  s2.kill();
  const s3 = await bootServer({ TERMS_VERSION: 'v3', DATABASE_URL: s2.dbUrl });
  const d2 = apiClient(s3.url); d2.setToken(d.token);
  const me3 = await d2.api('/api/me');
  check(me3.status === 401 || (me3.terms && me3.terms.accepted === false), 'a new version asks again');
  s3.kill();
} finally {
  await stopAll();
}
if (failed()) { console.log(`terms: ${failed()} check(s) failed`); process.exit(1); }
console.log('terms: all checks passed');
