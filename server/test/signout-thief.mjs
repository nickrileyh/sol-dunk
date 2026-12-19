// Launch prep round 129 (from security rounds 404 and 407), with this branch's sign-out (one sign-in, or every one with
// everywhere: true). A thief holding a copy of one of the player's sign-ins:
// - round 404: flooding the shared per-wallet count with it made the player's own Sign out on every device answer "too
//   many requests". Sign-out now skips that count and has one of its own, kept per sign-in, because a per-wallet one
//   (main's) let the thief end their copy and go on filling it, so the player still couldn't sign out everywhere.
// - round 407: duel marks the thief posted from the player's account, flown badly on purpose, stayed up after the player
//   signed out everywhere, and the thief's own wallet took them. They stay up (giving them back let any player take back
//   a bad mark for free), and whoever beats one is held for review.
import nacl from 'tweetnacl';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs'), B = require('../../src/bot.cjs'), DU = require('../../src/duel.cjs');
const fly = (seed, salt) => { const st = E.createState(DU.generate(seed)), bot = B.createBot('pro', E.makeRng(salt)), taps = [0]; let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); } return taps; };
const SOL = 1e9;
try {
  // round 404, with the rate limits on
  const lim = await bootServer({ LOG_LEVEL: 'error', RATE_LIMIT: '1' });
  const kp = nacl.sign.keyPair();
  const phone = apiClient(lim.url); await phone.signIn(kp);
  const laptop = apiClient(lim.url); await laptop.signIn(kp);
  const thief = apiClient(lim.url); thief.setToken(laptop.token); // a copy of the laptop's sign-in
  let shut = 0;
  for (let i = 0; i < 650; i++) if ((await thief.api('/api/me')).status === 429) shut++;
  check(shut > 0 && (await phone.api('/api/me')).status === 429, 'the flood fills the wallet\'s count for the player too (' + shut + ' refused)');
  // the thief ends its own copy, then keeps asking to sign out with it
  let ended = 0; for (let i = 0; i < 40; i++) if ((await thief.api('/api/auth/signout', {})).status === 200) ended++;
  const so = await phone.api('/api/auth/signout', { everywhere: true });
  check(so.status === 200 && so.everywhere === true, 'the player can still sign out on every device: ' + JSON.stringify(so));
  const tr = await thief.api('/api/me');
  check(tr.status === 401 || tr.status === 429, 'the thief\'s copy is refused (' + tr.status + ')');
  check(ended <= 30, 'the thief\'s own sign-outs are limited (' + ended + ' of 40 answered)');

  // round 407
  const srv = await bootServer({ LOG_LEVEL: 'error', IP_HEADER: 'x-real-ip' }); // round 429: a thief's requests come from another network
  const THIEF_NET = { 'x-real-ip': '203.0.113.7' };
  const vk = nacl.sign.keyPair();
  const V = apiClient(srv.url); await V.signIn(vk); await V.api('/api/dev/faucet', { lamports: 4 * SOL });
  const Vl = apiClient(srv.url); await Vl.signIn(vk);
  const T = apiClient(srv.url); await T.signIn(); await T.api('/api/dev/faucet', { lamports: 4 * SOL });
  const copy = apiClient(srv.url); copy.setToken(Vl.token);
  let posted = 0;
  for (let i = 0; i < 3; i++) {
    const m = await copy.api('/api/duel/start', { clientSeed: 'dumped' + i, stakeLamports: SOL }, THIEF_NET);
    if (m.runId) { await copy.api('/api/duel/finish', { runId: m.runId, taps: [0] }, THIEF_NET); posted++; }
  }
  check(posted === 3, 'the copied sign-in posted 3 marks of 1 SOL, flown badly, from the thief\'s network');
  const vo = await V.api('/api/auth/signout', { everywhere: true });
  check(vo.everywhere === true && vo.marksWaiting === 3 && vo.marksNoted === 3, 'signing out everywhere from the player\'s own network notes the 3 marks from another and gives none back: ' + JSON.stringify(vo));
  await V.signIn(vk);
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
  check(!['queued', 'sending', 'sent'].includes(wd.status), 'its withdrawal doesn\'t go out: ' + JSON.stringify(wd).slice(0, 160));
  // round 408: below 0.1 SOL a mark whose owner signed out holds nobody (a griefer posting 0.01 SOL marks and signing
  // out held 12 honest players for 0.12 SOL)
  const gk = nacl.sign.keyPair();
  const G = apiClient(srv.url); await G.signIn(gk); await G.api('/api/dev/faucet', { lamports: SOL });
  const gm = await G.api('/api/duel/start', { clientSeed: 'griefmark', stakeLamports: SOL / 100 });
  await G.api('/api/duel/finish', { runId: gm.runId, taps: [0] });
  await G.api('/api/auth/signout', { everywhere: true });
  const H = apiClient(srv.url); await H.signIn(); await H.api('/api/dev/faucet', { lamports: SOL });
  const hr = await H.api('/api/duel/start', { clientSeed: 'griefrival', stakeLamports: SOL / 100 });
  const hf = hr.runId && hr.rival ? await H.api('/api/duel/finish', { runId: hr.runId, taps: fly(hr.seed, 'g') }) : null;
  check(hf && hf.status === 'won' && (await H.api('/api/me')).hold === false, 'beating a 0.01 SOL mark whose owner signed out holds nobody: ' + JSON.stringify(hf && hf.status));
  // round 429: an ordinary sign-out everywhere (the player's own marks, from the same network) notes nothing, so whoever
  // beats one isn't held; round 432: a thief's mark still being flown is noted too
  const ok_ = nacl.sign.keyPair();
  const Op = apiClient(srv.url); await Op.signIn(ok_); await Op.api('/api/dev/faucet', { lamports: SOL });
  const Opc = apiClient(srv.url); await Opc.signIn(ok_);
  const omk = await Op.api('/api/duel/start', { clientSeed: 'ordinary1', stakeLamports: SOL / 10 });
  await Op.api('/api/duel/finish', { runId: omk.runId, taps: [0, 20, 40] });
  const half = await Opc.api('/api/duel/start', { clientSeed: 'halfflown', stakeLamports: SOL / 10 }, THIEF_NET); // left unfinished
  const oo = await Op.api('/api/auth/signout', { everywhere: true });
  check(half.runId && oo.marksWaiting === 1 && oo.marksNoted === 1, 'a sign-out everywhere notes the mark still being flown from another network, not the player\'s own: ' + JSON.stringify(oo));
  const Hw = apiClient(srv.url); await Hw.signIn(); await Hw.api('/api/dev/faucet', { lamports: SOL });
  const hwr = await Hw.api('/api/duel/start', { clientSeed: 'honestw1', stakeLamports: SOL / 10 });
  const hwf = hwr.rival ? await Hw.api('/api/duel/finish', { runId: hwr.runId, taps: fly(hwr.seed, 'hw') }) : {};
  check(hwf.status === 'won' && (await Hw.api('/api/me')).hold === false, 'the honest player who beats the player\'s own mark isn\'t held (' + hwf.status + ')');
  // round 447: a mark the thief's own wallet is already racing (matched) when the player signs out everywhere is noted
  // too, and the race it wins is held
  const mk = nacl.sign.keyPair();
  const Mp = apiClient(srv.url); await Mp.signIn(mk); await Mp.api('/api/dev/faucet', { lamports: SOL });
  const Mc = apiClient(srv.url); await Mc.signIn(mk);
  const Tm = apiClient(srv.url); await Tm.signIn(); await Tm.api('/api/dev/faucet', { lamports: SOL });
  const mm = await Mc.api('/api/duel/start', { clientSeed: 'racedmark', stakeLamports: SOL / 5 }, THIEF_NET);
  await Mc.api('/api/duel/finish', { runId: mm.runId, taps: [0] }, THIEF_NET);
  const tr2 = await Tm.api('/api/duel/start', { clientSeed: 'racing1', stakeLamports: SOL / 5 }, THIEF_NET);
  const mo = await Mp.api('/api/auth/signout', { everywhere: true });
  check(tr2.rival && mo.marksNoted === 1, 'a mark being raced at the sign-out is noted: ' + JSON.stringify(mo));
  const tf2 = await Tm.api('/api/duel/finish', { runId: tr2.runId, taps: fly(tr2.seed, 'tm') }, THIEF_NET);
  check(tf2.status === 'won' && (await Tm.api('/api/me')).hold === true, 'the wallet that was racing it and won is held (' + tf2.status + ')');
  // a player who signed out only one device has nothing noted: a mark beaten after that holds nobody
  const nk = nacl.sign.keyPair();
  const N = apiClient(srv.url); await N.signIn(nk); await N.api('/api/dev/faucet', { lamports: 2 * SOL });
  const N2 = apiClient(srv.url); await N2.signIn(nk);
  const nm = await N.api('/api/duel/start', { clientSeed: 'honestmark', stakeLamports: SOL / 10 });
  await N.api('/api/duel/finish', { runId: nm.runId, taps: fly(nm.seed, 'n') });
  await N2.api('/api/auth/signout', {});
  const R = apiClient(srv.url); await R.signIn(); await R.api('/api/dev/faucet', { lamports: 2 * SOL });
  const rr = await R.api('/api/duel/start', { clientSeed: 'honestrival', stakeLamports: SOL / 10 });
  if (rr.runId) await R.api('/api/duel/finish', { runId: rr.runId, taps: fly(rr.seed, 'rr') });
  check((await R.api('/api/me')).hold === false, 'beating a mark whose owner signed out one device holds nobody');

  // round 411: an operator's revoke notes the waiting marks the same way; round 412 (this branch): so does the start of a
  // wallet move for a stolen key, which signs the old wallet out
  {
    const Tk = (c) => c.repeat(40);
    const sv = await bootServer({ ADMIN_TOKENS: `alice=${Tk('b')},bob=${Tk('c')}`, LOG_LEVEL: 'error' });
    const alice = admin(sv.url, Tk('b')), bob = admin(sv.url, Tk('c'));
    const taker = apiClient(sv.url); await taker.signIn(); await taker.api('/api/dev/faucet', { lamports: SOL });
    const race = async (tag) => {
      const r = await taker.api('/api/duel/start', { clientSeed: 'take' + tag, stakeLamports: SOL / 10 });
      return r.rival ? (await taker.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'tk' + tag) })).status : 'no rival ' + r.error;
    };
    const rv = apiClient(sv.url); const { address: ra } = await rv.signIn(); await rv.api('/api/dev/faucet', { lamports: SOL });
    const m1 = await rv.api('/api/duel/start', { clientSeed: 'revokemark', stakeLamports: SOL / 10 });
    await rv.api('/api/duel/finish', { runId: m1.runId, taps: [0] });
    const rk = await alice(`/users/${ra}/revoke`, {});
    check(rk.status === 200 && rk.marksWaiting === 1, 'an operator\'s revoke names the waiting mark: ' + JSON.stringify(rk).slice(0, 100));
    const s1 = await race('1');
    check(s1 === 'won' && (await taker.api('/api/me')).hold === true, 'whoever beats a revoked player\'s waiting mark is held for review (' + s1 + ')');
    await alice(`/users/${(await taker.api('/api/me')).address}/release`, {});
    // round 448: revoke notes a mark already being raced too
    const rv2 = apiClient(sv.url); const { address: ra2 } = await rv2.signIn(); await rv2.api('/api/dev/faucet', { lamports: SOL });
    const m2 = await rv2.api('/api/duel/start', { clientSeed: 'revokemark2', stakeLamports: SOL / 5 });
    await rv2.api('/api/duel/finish', { runId: m2.runId, taps: [0] });
    const T3 = apiClient(sv.url); await T3.signIn(); await T3.api('/api/dev/faucet', { lamports: SOL });
    const r2 = await T3.api('/api/duel/start', { clientSeed: 'take2x', stakeLamports: SOL / 5 });
    const rk2 = await alice(`/users/${ra2}/revoke`, {});
    check(r2.rival && rk2.marksNoted === 1, 'an operator\'s revoke notes a mark already being raced: ' + JSON.stringify(rk2).slice(0, 100));
    const f2 = await T3.api('/api/duel/finish', { runId: r2.runId, taps: fly(r2.seed, 't3') });
    check(f2.status === 'won' && (await T3.api('/api/me')).hold === true, 'whoever was racing it and won is held (' + f2.status + ')');
    const key = apiClient(sv.url); const { address: oa } = await key.signIn(); await key.api('/api/dev/faucet', { lamports: SOL });
    const nw = apiClient(sv.url); const { address: na } = await nw.signIn();
    const T2 = apiClient(sv.url); await T2.signIn(); await T2.api('/api/dev/faucet', { lamports: SOL });
    const m3 = await key.api('/api/duel/start', { clientSeed: 'dumpmark1', stakeLamports: SOL / 10 });
    await key.api('/api/duel/finish', { runId: m3.runId, taps: [0] });
    const rq = await alice(`/users/${oa}/move`, { to: na, mode: 'stolen', note: 'passport and old deposits checked' });
    const cf = await bob(`/users/${oa}/move`, { to: na, mode: 'stolen', note: 'passport and old deposits checked', approval: rq.approval });
    check(cf.status === 200 && (await key.api('/api/me')).status !== 200, 'a stolen-wallet move starts and signs the old wallet out: ' + JSON.stringify(cf).slice(0, 100));
    const r3 = await T2.api('/api/duel/start', { clientSeed: 'takemark1', stakeLamports: SOL / 10 });
    const f3 = r3.rival ? await T2.api('/api/duel/finish', { runId: r3.runId, taps: fly(r3.seed, 'tw') }) : {};
    check(f3.status === 'won' && (await T2.api('/api/me')).hold === true, 'whoever beats the stolen wallet\'s waiting mark is held for review (' + f3.status + ')');
  }
} catch (e) { console.error(e); check(false, 'no exception'); }
await stopAll();
console.log(failed() ? `signout thief: ${failed()} check(s) failed` : 'signout thief: all checks passed'); process.exit(failed() ? 1 : 0);
