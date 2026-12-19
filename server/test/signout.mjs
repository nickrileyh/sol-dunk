// A player can end every sign-in of theirs at once (security round 403). A stolen token can't withdraw anywhere else,
// but it could lose duels on purpose to the thief's marks and pass the player's balance on, and only an operator could
// end it. POST /api/auth/signout ends every token of that wallet; signing in with the wallet again gives a fresh one.
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs');
const fly = (seed, salt) => { const st = E.createState(DU.generate(seed)), bot = B.createBot('pro', E.makeRng(salt)), taps = [0]; let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };

const SOL = 1e9;
try {
  const srv = await bootServer({ LOG_LEVEL: 'error', IP_HEADER: 'x-real-ip' }); // round 429: a thief's requests come from another network
  const THIEF_NET = { 'x-real-ip': '203.0.113.7' };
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

  // round 406/407: marks the thief posted from the player's account (flown badly on purpose) stayed waiting after the
  // player signed out, and the thief's own wallet took them and won. Refunding them on sign-out (round 406) let any
  // player take back a bad mark for free, so they stay up and whoever beats one is held for review.
  const V = apiClient(srv.url); await V.signIn(); await V.api('/api/dev/faucet', { lamports: 4 * SOL });
  const T = apiClient(srv.url); await T.signIn(); await T.api('/api/dev/faucet', { lamports: 4 * SOL });
  const copy = apiClient(srv.url); copy.setToken(V.token);
  let posted = 0;
  for (let i = 0; i < 3; i++) {
    const m = await copy.api('/api/duel/start', { clientSeed: 'dumped' + i, stakeLamports: SOL }, THIEF_NET);
    if (m.runId) { await copy.api('/api/duel/finish', { runId: m.runId, taps: [0] }, THIEF_NET); posted++; }
  }
  check(posted === 3, 'the copied token posted 3 marks of 1 SOL, flown badly, from the thief\'s network');
  const vo = await V.api('/api/auth/signout', {});
  check(vo.ok === true && vo.marksWaiting === 3 && vo.marksNoted === 3 && vo.marksRefunded === undefined, 'signing out everywhere from the player\'s own network notes the 3 marks posted from another and gives none back: ' + JSON.stringify(vo));
  await V.signIn(V.kp);
  check((await V.api('/api/me')).balance === 1 * SOL, 'a bad mark can\'t be taken back by signing out (the 3 SOL stay staked)');
  let won = 0;
  for (let i = 0; i < 3; i++) {
    const r = await T.api('/api/duel/start', { clientSeed: 'taker' + i, stakeLamports: SOL });
    if (r.runId && r.rival) { const f = await T.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 't' + i) }); if (f.status === 'won') won++; }
    else if (r.runId) await T.api('/api/duel/finish', { runId: r.runId, taps: [0] });
    else break; // held: no more duels
  }
  const tm = await T.api('/api/me');
  check(won >= 1 && tm.hold === true, 'the thief\'s wallet that beat one is held for review (' + won + ' won, hold ' + tm.hold + ')');
  const wd = await T.api('/api/withdraw', { lamports: SOL });
  check(wd.status !== 200 || (wd.withdrawal && wd.withdrawal.status !== 'sent') || wd.status === undefined && wd.error, 'its withdrawal doesn\'t go out: ' + JSON.stringify(wd).slice(0, 160));

  // round 432: a mark the thief started and left unfinished (it lands as a flight of no rings when swept) is noted too
  {
    const V3 = apiClient(srv.url); await V3.signIn(); await V3.api('/api/dev/faucet', { lamports: SOL });
    const cp3 = apiClient(srv.url); cp3.setToken(V3.token);
    const open = await cp3.api('/api/duel/start', { clientSeed: 'leftopen1', stakeLamports: SOL / 10 }, THIEF_NET);
    const so3 = await V3.api('/api/auth/signout', {});
    const db = new pg.Pool({ connectionString: srv.dbUrl, max: 1 });
    const row = (await db.query(`select status, doc->>'ownerOut' as out from runs where id = $1`, [open.runId])).rows[0];
    await db.end();
    check(open.runId && so3.marksNoted === 1 && so3.marksWaiting === 0 && row.status === 'playing' && Number(row.out) > 0, 'a mark still being flown from the thief\'s network is noted at the sign-out: ' + JSON.stringify([so3, row]));
  }

  // round 447: a mark the thief's own wallet is racing at the moment of the sign-out (matched) is noted too
  {
    const V4 = apiClient(srv.url); await V4.signIn(); await V4.api('/api/dev/faucet', { lamports: SOL });
    const T4 = apiClient(srv.url); await T4.signIn(); await T4.api('/api/dev/faucet', { lamports: SOL });
    const cp4 = apiClient(srv.url); cp4.setToken(V4.token);
    const m4 = await cp4.api('/api/duel/start', { clientSeed: 'racedmark1', stakeLamports: SOL / 10 }, THIEF_NET);
    await cp4.api('/api/duel/finish', { runId: m4.runId, taps: [0] }, THIEF_NET);
    const r4 = await T4.api('/api/duel/start', { clientSeed: 'racing1', stakeLamports: SOL / 10 }, THIEF_NET);
    const so4 = await V4.api('/api/auth/signout', {});
    const f4 = r4.rival ? await T4.api('/api/duel/finish', { runId: r4.runId, taps: fly(r4.seed, 'r4') }, THIEF_NET) : {};
    check(r4.rival && so4.marksNoted === 1 && f4.status === 'won' && (await T4.api('/api/me')).hold === true, 'a mark being raced by the thief\'s wallet at the sign-out is noted, and the winner is held: ' + JSON.stringify([so4.marksNoted, f4.status]));
  }

  // round 429: an ordinary sign-out (marks posted from the same network) notes nothing, so the honest winner isn't held
  const Op = apiClient(srv.url); await Op.signIn(); await Op.api('/api/dev/faucet', { lamports: SOL });
  const omk = await Op.api('/api/duel/start', { clientSeed: 'ordinary1', stakeLamports: SOL / 10 });
  await Op.api('/api/duel/finish', { runId: omk.runId, taps: [0, 20, 40] });
  const oo = await Op.api('/api/auth/signout', {});
  check(oo.marksWaiting === 1 && oo.marksNoted === 0, 'an ordinary sign-out notes none of the player\'s own marks: ' + JSON.stringify(oo));
  const Hw = apiClient(srv.url); await Hw.signIn(); await Hw.api('/api/dev/faucet', { lamports: SOL });
  const hwr = await Hw.api('/api/duel/start', { clientSeed: 'honestw1', stakeLamports: SOL / 10 });
  const hwf = hwr.rival ? await Hw.api('/api/duel/finish', { runId: hwr.runId, taps: fly(hwr.seed, 'hw') }) : {};
  check(hwf.status === 'won' && (await Hw.api('/api/me')).hold === false, 'the honest player who beats that mark isn\'t held (' + hwf.status + ')');

  // round 408: below MARK_OUT_REVIEW (0.1 SOL) the winner isn't held, or 0.01 SOL marks and a sign-out froze honest players
  const Gf = apiClient(srv.url); await Gf.signIn(); await Gf.api('/api/dev/faucet', { lamports: SOL });
  const gm = await Gf.api('/api/duel/start', { clientSeed: 'grief1', stakeLamports: SOL / 100 });
  await Gf.api('/api/duel/finish', { runId: gm.runId, taps: [0] });
  await Gf.api('/api/auth/signout', {});
  const H = apiClient(srv.url); await H.signIn(); await H.api('/api/dev/faucet', { lamports: SOL });
  const hr = await H.api('/api/duel/start', { clientSeed: 'honest1', stakeLamports: SOL / 100 });
  const hf = hr.rival ? await H.api('/api/duel/finish', { runId: hr.runId, taps: fly(hr.seed, 'honest') }) : {};
  check(hf.status === 'won' && (await H.api('/api/me')).hold === false, 'an honest player who beats a 0.01 SOL mark after its owner signed out isn\'t held (' + hf.status + ')');

  // round 411: the operator's revoke (for a stolen token) notes the waiting marks the same way
  {
    const ADM = 'r411-admin-' + 'k'.repeat(40);
    const sv = await bootServer({ LOG_LEVEL: 'error', ADMIN_TOKEN: ADM });
    const A = admin(sv.url, ADM);
    const V2 = apiClient(sv.url); const { address: va } = await V2.signIn(); await V2.api('/api/dev/faucet', { lamports: SOL });
    const T2 = apiClient(sv.url); await T2.signIn(); await T2.api('/api/dev/faucet', { lamports: SOL });
    const cp = apiClient(sv.url); cp.setToken(V2.token);
    const m2 = await cp.api('/api/duel/start', { clientSeed: 'dumped9', stakeLamports: SOL / 10 });
    await cp.api('/api/duel/finish', { runId: m2.runId, taps: [0] });
    const rv = await A('/users/' + va + '/revoke', {});
    check(rv.status === 200 && rv.marksWaiting === 1 && (await cp.api('/api/me')).status === 401, 'the operator\'s revoke ends the copy and names the waiting mark: ' + JSON.stringify([rv.status, rv.marksWaiting]));
    const r2 = await T2.api('/api/duel/start', { clientSeed: 'taker9', stakeLamports: SOL / 10 });
    const f2 = r2.rival ? await T2.api('/api/duel/finish', { runId: r2.runId, taps: fly(r2.seed, 't9') }) : {};
    check(f2.status === 'won' && (await T2.api('/api/me')).hold === true, 'whoever beats that mark is held for review (' + f2.status + ')');
    // round 448: a mark the thief's wallet is racing at the revoke, and one left unfinished, are noted the same way
    const V5 = apiClient(sv.url); const { address: v5 } = await V5.signIn(); await V5.api('/api/dev/faucet', { lamports: SOL });
    const T5 = apiClient(sv.url); await T5.signIn(); await T5.api('/api/dev/faucet', { lamports: SOL });
    const cp5 = apiClient(sv.url); cp5.setToken(V5.token);
    const m5 = await cp5.api('/api/duel/start', { clientSeed: 'raced448', stakeLamports: SOL / 10 });
    await cp5.api('/api/duel/finish', { runId: m5.runId, taps: [0] });
    const r5 = await T5.api('/api/duel/start', { clientSeed: 'racer448', stakeLamports: SOL / 10 });
    const o5 = await cp5.api('/api/duel/start', { clientSeed: 'open448', stakeLamports: SOL / 10 });
    const rv5 = await A('/users/' + v5 + '/revoke', {});
    const f5 = r5.rival ? await T5.api('/api/duel/finish', { runId: r5.runId, taps: fly(r5.seed, 't448') }) : {};
    check(r5.rival && o5.runId && rv5.status === 200 && rv5.marksNoted === 2 && f5.status === 'won' && (await T5.api('/api/me')).hold === true, 'the operator\'s revoke notes a raced mark and an unfinished one, and the racer who wins is held: ' + JSON.stringify([!!r5.rival, !!o5.runId, rv5.marksWaiting, rv5.marksNoted, f5.status]));
    sv.kill();
  }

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
