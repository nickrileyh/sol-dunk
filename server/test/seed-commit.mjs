// The server seed of a run, special or new duel mark is made ahead and only its hash shown, before the page picks its
// client seed (security round 675). Before, the server made its seed in the same request that brought the client seed,
// so a dishonest or hacked server could try many seeds and keep the hardest course for that client seed (30 tries took
// the average bot's Hard level 1 from 77% to 56% cleared) and "Verify this run" would still pass. Now:
// 1. sign-in, /api/me and every answer with the balance carry nextSeedHash, the hash of the seed the next start uses;
// 2. a run start, and a new duel mark, use exactly that seed, and the answer carries the hash of a fresh one;
// 3. a duel that races a mark flies the mark's seed and leaves the player's own next seed as it was;
// 4. the seed itself stays on the server: not in the player's export, the operator's export or the operator's view.
import crypto from 'node:crypto';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, ADM = 'seed-commit-admin-' + 'c'.repeat(40);
const h = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

try {
  const srv = await bootServer({ ADMIN_TOKENS: `ana=${ADM}`, LOG_LEVEL: 'warn' });
  const A = admin(srv.url, ADM);
  const mk = async (sol) => { const c = apiClient(srv.url); const s = await c.signIn(); c.address = s.address; c.first = s.r; if (sol) await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
  const P = await mk(3);
  check(/^[0-9a-f]{64}$/.test(P.first.nextSeedHash || ''), 'sign-in shows the hash of the next seed');
  const me0 = await P.api('/api/me');
  check(me0.nextSeedHash === P.first.nextSeedHash, '/api/me shows the same hash until a start uses it');

  // runs: each start uses the seed shown before it, and shows the next one's hash
  let told = me0.nextSeedHash;
  for (let i = 0; i < 3; i++) {
    const s = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'commit' + i });
    check(s.serverSeedHash === told, `run ${i + 1} uses the seed whose hash was shown before it`);
    check(/^[0-9a-f]{64}$/.test(s.nextSeedHash || '') && s.nextSeedHash !== told, `run ${i + 1}'s answer shows a fresh next seed`);
    let r = await P.api('/api/run/level', { runId: s.runId, level: 1, taps: [0] }); // falls at once: the run is lost
    if (r.status === 'checkpoint' || r.status === 'playing') r = await P.api('/api/run/cashout', { runId: s.runId });
    const seed = r.serverSeed || (await P.api('/api/run/' + s.runId)).serverSeed;
    check(seed && h(seed) === told, `run ${i + 1}'s revealed seed hashes to the one shown before its start (${r.status})`);
    told = s.nextSeedHash;
  }
  check((await P.api('/api/me')).nextSeedHash === told, '/api/me follows the latest commitment');

  // round 679: a page that was shown a seed another window has since used is refused, with nothing charged, and the
  // current hash stands; the right hash, or none (an older page), starts as before
  const bal0 = (await P.api('/api/me')).balance;
  const stale = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'commitstale', seedHash: me0.nextSeedHash });
  check(stale.status === 409 && stale.code === 'seed', 'a start with a used seed hash is refused: ' + stale.status + ' ' + stale.code);
  const after = await P.api('/api/me');
  check(after.balance === bal0 && after.nextSeedHash === told && !after.open, 'nothing was charged, no run opened, and the next seed is unchanged');
  const ok = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'commitright', seedHash: told });
  check(!ok.error && ok.serverSeedHash === told, 'the current hash starts the run with that seed');
  { let r = await P.api('/api/run/level', { runId: ok.runId, level: 1, taps: [0] }); if (r.status === 'checkpoint' || r.status === 'playing') await P.api('/api/run/cashout', { runId: ok.runId }); }
  told = ok.nextSeedHash;
  const old = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'commitold' });
  check(!old.error && old.serverSeedHash === told, 'a page that sends no hash still starts (and uses the committed seed)');
  { let r = await P.api('/api/run/level', { runId: old.runId, level: 1, taps: [0] }); if (r.status === 'checkpoint' || r.status === 'playing') await P.api('/api/run/cashout', { runId: old.runId }); }
  told = old.nextSeedHash;

  // duels: a new mark uses the committed seed; a rival racing it flies the mark's and keeps their own next seed
  const dBad = await P.api('/api/duel/start', { clientSeed: 'commitduelbad', stakeLamports: 50_000_000, seedHash: 'e'.repeat(64) });
  check(dBad.status === 409 && dBad.code === 'seed', 'a new duel mark with a wrong hash is refused');
  const d = await P.api('/api/duel/start', { clientSeed: 'commitduel', stakeLamports: 50_000_000, seedHash: told });
  if (d.error) check(false, 'duel start: ' + d.error);
  else {
    check(d.serverSeedHash === told && !d.rival, 'a new duel mark uses the seed shown before it');
    told = d.nextSeedHash;
    const f = await P.api('/api/duel/finish', { runId: d.runId, taps: [0] });
    check(!f.error, 'the mark is set: ' + (f.error || f.status));
    const R = await mk(1), rTold = R.first.nextSeedHash;
    const rd = await R.api('/api/duel/start', { clientSeed: 'commitrival', stakeLamports: 50_000_000 });
    check(!rd.error && rd.rival && rd.serverSeedHash === d.serverSeedHash, 'a rival flies the mark\'s seed: ' + (rd.error || JSON.stringify(rd.rival)));
    check(rd.nextSeedHash === rTold, 'and keeps their own next seed for their own next start');
  }

  // round 682: a restored backup drops the held seeds; a page still holding the old hash is refused (not given a fresh
  // seed it would then call different), reads no hash, and starts without one
  { const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
    await db.query(`update users set doc = doc - 'seedNext' where address = $1`, [P.address]); await db.end(); }
  const gone = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'commitgone', seedHash: told });
  check(gone.status === 409 && gone.code === 'seed', 'with no seed held, a start that names a hash is refused: ' + gone.status + ' ' + gone.code);
  check((await P.api('/api/me')).nextSeedHash === null, 'and /api/me then shows no hash');
  const fresh = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'commitfresh' });
  check(!fresh.error && /^[0-9a-f]{64}$/.test(fresh.nextSeedHash || ''), 'a start with no hash goes ahead and a new seed is held after it');
  { const r = await P.api('/api/run/level', { runId: fresh.runId, level: 1, taps: [0] }); if (r.status === 'checkpoint' || r.status === 'playing') await P.api('/api/run/cashout', { runId: fresh.runId }); }

  // the seed stays on the server
  const raw = JSON.stringify(await A('/users/' + P.address));
  check(!/seedNext/.test(raw), 'the operator\'s view of the player leaves the next seed out');
  const ex = await fetch(srv.url + '/api/admin/users/' + P.address + '/export', { headers: { authorization: 'Bearer ' + ADM } }).then((r) => r.text());
  check(ex.length > 100 && !/seedNext/.test(ex), 'the operator\'s export leaves it out');
  const own = await fetch(srv.url + '/api/me/export', { headers: { authorization: 'Bearer ' + P.token } }).then((r) => r.text());
  check(own.length > 100 && !/seedNext/.test(own), 'the player\'s own export leaves it out');
  check(!JSON.stringify(await P.api('/api/me')).includes('"seedNext"'), '/api/me shows only its hash');
} catch (e) { check(false, 'threw: ' + (e && e.stack || e)); }
await stopAll();
if (failed()) console.error(`seed commit: ${failed()} check(s) failed`); else console.log('seed commit: all checks passed');
process.exit(failed() ? 1 : 0);
