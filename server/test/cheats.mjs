// Cheats that have been closed, kept as checks so they stay closed (server/SECURITY.md, "What an attacker wants"):
// copying the pot leader's flight from the ghost to tie for first, dodging the per-player rate limits by signing in
// more than once, playing a level in slow motion, blocking someone else's wallet sign-in, and replaying a duel mark's
// flight from the ghost.
import { createRequire } from 'node:module';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { bootServer, clearOfMidnight, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const POTS = require('../../src/pots.cjs');
const DU = require('../../src/duel.cjs');

const flyPot = (seed, skill, salt) => {
  const st = E.createState(POTS.course(seed, 'doors')), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, rings: st.outcomes.length };
};

(async () => {
  // ---- the daily pot: nobody gets another player's taps while the pot is open, so a flight can't be copied
  const fee = 50_000_000;
  const srv = await bootServer({ POT_THEME: 'doors', POT_ENTRY_LAMPORTS: String(fee) }); await clearOfMidnight(srv.url);
  const A = apiClient(srv.url), X = apiClient(srv.url), Y = apiClient(srv.url), anon = apiClient(srv.url);
  for (const c of [A, X, Y]) { await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1e9 }); }
  const p0 = await anon.api('/api/pot');
  // an honest player flies the course well, a few times
  let best = null;
  for (let i = 0; i < 4; i++) {
    const s = await A.api('/api/pot/start', {});
    const f = flyPot(p0.seed, 'good', 'honest' + i);
    const r = await A.api('/api/pot/finish', { runId: s.runId, taps: f.taps });
    if (r.improved) best = f;
  }
  const seen = await anon.api('/api/pot');
  check(seen.leader && seen.leader.rings === best.rings && Number.isInteger(seen.leader.score) && seen.board[0].score === seen.leader.score, 'pot: the live board shows the leader\'s exact rings and score');
  check(seen.leader && !seen.leader.taps, 'pot: the leader\'s taps are not handed to anyone who asks for the pot');
  const xs = await X.api('/api/pot/start', {});
  check(!xs.ghost || xs.ghost.name !== 'Leader', 'pot: another player\'s attempt doesn\'t get the leader\'s flight as its ghost');
  check(xs.pot.leader && !xs.pot.leader.taps, 'pot: an attempt\'s view of the pot has no taps of another player');
  // two accounts of one person try to copy whatever flight they were given, to tie the leader and share first place
  const stolen = (seen.leader && seen.leader.taps) || (xs.ghost && xs.ghost.name === 'Leader' && xs.ghost.taps) || null;
  check(!stolen, 'pot: there is no leader\'s flight to copy');
  await X.api('/api/pot/finish', { runId: xs.runId, taps: stolen || [0] });
  const ys = await Y.api('/api/pot/start', {});
  await Y.api('/api/pot/finish', { runId: ys.runId, taps: stolen || [0] });
  const before = await Promise.all([A, X, Y].map(async (c) => (await c.api('/api/me')).balance));
  await A.api('/api/dev/pot/advance', {});
  const after = await Promise.all([A, X, Y].map(async (c) => (await c.api('/api/me')).balance));
  const won = after.map((b, i) => b - before[i]), pool = Math.floor(6 * fee * (1 - POTS.RAKE));
  check(won[0] >= Math.floor(pool * 0.5), 'pot: the honest leader keeps first place\'s share ' + JSON.stringify({ won, pool }));
  check(won[1] < won[0] && won[2] < won[0], 'pot: neither copying account ties the leader for first ' + JSON.stringify({ won, pool }));
  // a player still races their own best
  const a5 = await A.api('/api/pot/start', {});
  check(a5.ghost === null || a5.ghost.name === 'Your best', 'pot: a player\'s ghost is their own best');
  srv.kill();

  // ---- rate limits count per wallet, however many sign-in tokens it holds
  const rl = await bootServer({ RATE_LIMIT: '1' });
  const P = apiClient(rl.url), kp = (await P.signIn()).r && P.kp;
  const t1 = P.token;
  const Q = apiClient(rl.url); await Q.signIn(kp);
  const t2 = Q.token;
  check(t1 && t2 && t1 !== t2, 'two sign-ins give two tokens for one wallet');
  let refused = 0;
  for (let i = 0; i < 40; i++) {
    P.setToken(i % 2 ? t1 : t2);
    const r = await P.api('/api/rakeback/claim', {});
    if (r.status === 429) refused++;
  }
  check(refused >= 10, 'rate limits: one wallet\'s calls are counted together across its tokens (' + refused + ' of 40 refused, limit 30 a minute)');
  rl.kill();

  // ---- slow motion: a level handed in far later than it takes to fly is void (the real-money page has no pause)
  const sm = await bootServer({ MIN_REALTIME: '0.9', MAX_LATE_MS: '1000', LATE_RATIO: '0' });
  const S = apiClient(sm.url); await S.signIn(); await S.api('/api/dev/faucet', { lamports: 1e9 });
  const flyLevel = (seed) => {
    const st = E.createState(E.generateLevel(seed, 0, 1)), bot = B.createBot('good', E.makeRng('slow')), taps = [0];
    let tap = true;
    while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
    return { taps, ms: st.tick * E.DT * 1000 };
  };
  const ok1 = await S.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'ontime1' }), f1 = flyLevel(ok1.levelSeed);
  await new Promise((r) => setTimeout(r, f1.ms));
  const r1 = await S.api('/api/run/level', { runId: ok1.runId, level: 1, taps: f1.taps });
  check(r1.outcomes && !r1.error, 'slow motion: a level handed in on time counts ' + JSON.stringify([r1.status, r1.error]));
  if (r1.status === 'checkpoint') await S.api('/api/run/cashout', { runId: ok1.runId });
  const sl = await S.api('/api/run/start', { difficulty: 0, lamports: 10_000_000, clientSeed: 'slowmo1' }), f2 = flyLevel(sl.levelSeed);
  const bal0 = (await S.api('/api/me')).balance;
  await new Promise((r) => setTimeout(r, f2.ms * 1.5 + 1500));
  const r2 = await S.api('/api/run/level', { runId: sl.runId, level: 1, taps: f2.taps });
  check(r2.status === 400 && /too late/.test(r2.error), 'slow motion: a level handed in 1.5x slower than it flies is voided ' + JSON.stringify([r2.status, r2.error]));
  check((await S.api('/api/me')).balance === bal0 && (await S.api('/api/run/' + sl.runId)).status === 'void', 'slow motion: the voided run pays nothing');
  // ---- sign-in: anyone can ask for any wallet's sign-in message, but can't replace it or use it up
  const vk = nacl.sign.keyPair(), victim = bs58.encode(vk.publicKey), G = apiClient(sm.url);
  const m1 = (await G.api('/api/auth/nonce', { address: victim })).message;
  const m2 = (await G.api('/api/auth/nonce', { address: victim })).message;
  check(m1 && m1 === m2, 'sign-in: asking again hands out the same message, not a new one');
  const junk = bs58.encode(nacl.sign.detached(new TextEncoder().encode(m1), nacl.sign.keyPair().secretKey));
  const bad = await G.api('/api/auth/verify', { address: victim, signature: junk });
  check(bad.status === 401, 'sign-in: a wrong signature is refused ' + JSON.stringify([bad.status, bad.error]));
  const good = bs58.encode(nacl.sign.detached(new TextEncoder().encode(m1), vk.secretKey));
  const v1 = await G.api('/api/auth/verify', { address: victim, signature: good });
  check(v1.token && v1.address === victim, 'sign-in: the owner still signs in after someone tried to spoil it ' + JSON.stringify([v1.status, v1.error]));
  const v2 = await G.api('/api/auth/verify', { address: victim, signature: good });
  check(!v2.token && v2.status === 400, 'sign-in: a signed message works once ' + JSON.stringify([v2.status, v2.error]));
  sm.kill();

  // ---- a held account can't pass its balance to a partner by losing duels on purpose or by entering the pot
  const ADM = 'hold-test-admin-token-0123456789';
  const sh = await bootServer({ ADMIN_TOKEN: ADM });
  const H = apiClient(sh.url), T = apiClient(sh.url), AH = admin(sh.url, ADM);
  const hme = await H.signIn(); await T.signIn();
  await H.api('/api/dev/faucet', { lamports: 1e9 }); await T.api('/api/dev/faucet', { lamports: 1e9 });
  await AH(`/users/${hme.address}/hold`, { reason: 'test' });
  check((await H.api('/api/me')).hold === true, 'held: the account is on hold');
  const hd = await H.api('/api/duel/start', { clientSeed: 'heldmark1' });
  if (hd.runId) { // the hole, before the fix: a mark that crashes at once, for the partner to take
    await H.api('/api/duel/finish', { runId: hd.runId, taps: [0] });
    const td = await T.api('/api/duel/start', { clientSeed: 'partner1' });
    const st = E.createState(DU.generate(td.seed)), bot = B.createBot('perfect', E.makeRng('pt')), tt = [0];
    let tap = true;
    while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) tt.push(st.tick); }
    const tr = await T.api('/api/duel/finish', { runId: td.runId, taps: tt });
    console.log('  held account lost a duel on purpose; partner', tr.status, 'paid', tr.payoutLamports);
  }
  check(hd.status === 400, 'held: no duels while the account waits for review ' + JSON.stringify([hd.status, hd.error]));
  const hp = await H.api('/api/pot/start', {});
  check(hp.status === 400, 'held: no pot entries while the account waits for review ' + JSON.stringify([hp.status, hp.error]));
  await AH(`/users/${hme.address}/release`, {});
  const hd2 = await H.api('/api/duel/start', { clientSeed: 'heldmark2' });
  check(hd2.status === 200 && hd2.runId, 'released: duels open again ' + JSON.stringify([hd2.status, hd2.error]));
  sh.kill();

  // ---- a duel rival gets the mark's taps for the ghost: replaying them and taking over just before the mark went out
  // can't lose. A flight that repeats the mark's taps counts for nothing and goes to review; an honest one counts.
  const ADC = 'copy-test-admin-token-0123456789';
  // the mark and the rival come from two networks: from one, two settled duels with money moved hold the one ahead for
  // review (duel-pair), and the short marks the rival takes on below then stopped the mark now and then (a flaky check)
  const sc = await bootServer({ ADMIN_TOKEN: ADC, MIN_REALTIME: '0', TRUST_PROXY: 'true' });
  const AC = admin(sc.url, ADC);
  const fly = (seed, skill, salt, prefix, upto) => {
    const st = E.createState(DU.generate(seed)), bot = B.createBot(skill, E.makeRng(salt)), out = [0];
    let tap = true, pi = 1;
    while (!st.done) {
      E.step(st, tap);
      if (prefix && st.tick < upto) { tap = pi < prefix.length && prefix[pi] === st.tick; if (tap) { out.push(st.tick); pi++; } continue; }
      tap = B.decide(bot, st); if (tap && !st.done) out.push(st.tick);
    }
    return out;
  };
  const duelOnce = async (mk, rv, k, copy) => {
    // the mark: a good player's flight, long enough to be worth copying
    // A short one is taken on and settled by the rival straight away, so it never waits: the rival is always matched
    // with the oldest mark at the stake, and a mark left waiting would be the one it got (and a player can have only
    // three waiting), which made this test fail now and then.
    let ms = null;
    for (let i = 0; i < 20; i++) {
      const d = await mk.api('/api/duel/start', { clientSeed: 'mark' + k + 'x' + i });
      check(d.status === 200 && d.seed, 'copy: the mark starts a duel ' + JSON.stringify([d.status, d.error]));
      const tp = fly(d.seed, 'good', 'm' + k + i);
      await mk.api('/api/duel/finish', { runId: d.runId, taps: tp });
      if (tp.length >= 30 || i === 19) { ms = d.seed; break; }
      const s = await rv.api('/api/duel/start', { clientSeed: 'skip' + k + 'x' + i });
      check(s.status === 200 && s.seed === d.seed, 'copy: the rival takes on the short mark ' + JSON.stringify([s.status, s.error]));
      await rv.api('/api/duel/finish', { runId: s.runId, taps: fly(s.seed, 'good', 's' + k + i) });
    }
    const r = await rv.api('/api/duel/start', { clientSeed: 'rival' + k });
    check(r.rival && Array.isArray(r.rival.taps) && r.seed === ms, 'copy: the rival flies the mark\'s course and gets its flight for the ghost');
    const mf = DU.fly(DU.generate(r.seed), r.rival.taps);
    // the copier plans offline, as a cheat would: it takes over a little before the mark went out, at the first point
    // where the plan can't lose (one in about 150 takeovers 240 ticks back would, which made this check flaky)
    const plan = (back) => fly(r.seed, 'perfect', 'c' + k + 'b' + back, r.rival.taps, Math.max(1, mf.ticks - back));
    const works = (x) => DU.copied(r.rival.taps, x).copy && DU.compare(DU.fly(DU.generate(r.seed), x), mf) >= 0;
    const tp = copy ? ([240, 480, 120, 960, 60, 360, 720].map(plan).find(works) || plan(240)) : fly(r.seed, 'good', 'h' + k);
    const mb0 = (await mk.api('/api/me')).balance;
    const out = await rv.api('/api/duel/finish', { runId: r.runId, taps: tp });
    const mb1 = (await mk.api('/api/me')).balance;
    return { out, mf, mine: DU.fly(DU.generate(r.seed), tp), cp: DU.copied(r.rival.taps, tp), markGot: mb1 - mb0 };
  };
  const fromNet = (c, ip) => { const api = c.api; c.api = (p, b, h = {}) => api(p, b, { 'x-forwarded-for': ip, ...h }); return c; };
  const MK = fromNet(apiClient(sc.url), '203.0.113.7'), CP = fromNet(apiClient(sc.url), '198.51.100.9');
  for (const c of [MK, CP]) { await c.signIn(); await c.api('/api/dev/faucet', { lamports: 2e9 }); }
  const cr = await duelOnce(MK, CP, 1, true);
  check(cr.cp.copy && DU.compare(cr.mine, cr.mf) >= 0, 'copy: the replayed flight would have won or drawn ' + JSON.stringify({ cp: cr.cp, mine: cr.mine.rings, mark: cr.mf.rings }));
  check(cr.out.status === 'lost' && cr.out.you.rings === 0 && !cr.out.payoutLamports, 'copy: the replayed flight counts for nothing and the mark wins ' + JSON.stringify([cr.out.status, cr.out.you, cr.out.payoutLamports]));
  check(cr.markGot > 0, 'copy: the mark is paid as the winner ' + JSON.stringify({ markGot: cr.markGot }));
  const rv = await AC('/reviews');
  check((rv.reviews || []).some((x) => /copied/.test(JSON.stringify(x.details || x))), 'copy: the replayed flight goes to review');
  const hr = await duelOnce(MK, CP, 2, false);
  check(!hr.cp.copy && hr.out.you && hr.out.you.rings === hr.mine.rings, 'copy: an honest rival flight on the same course counts as flown ' + JSON.stringify({ cp: hr.cp, you: hr.out.you, mine: hr.mine.rings }));
  sc.kill();

  await stopAll();
  if (failed()) { console.log(`cheats: ${failed()} check(s) failed`); process.exit(1); }
  console.log('cheats: all checks passed');
})().catch(async (e) => { console.error(e); await stopAll(); process.exit(1); });
