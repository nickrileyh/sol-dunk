// An update that changes the game's rules (the physics, the paytable, a special's, duel's or the pot's course) while
// players are on. Before, a page left open from the old release kept playing the old physics against a server that
// judged its taps with the new ones, so a player could see a clear and be paid a bust; a run, special, duel flight or
// pot attempt begun before the update was judged on a course the new code builds differently from the same seed; and a
// duel mark flown on the old course was raced on the new one. Now the page carries the rules it was served with and
// the server asks an old page to reload before it starts anything, and play begun under other rules is never judged
// by the new ones: its stake comes back (or a run past a checkpoint is cashed out at what it had reached).
import { createRequire } from 'node:module';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const SOL = 1e9, ADM = 'rules-test-admin-' + 'r'.repeat(40), OLD = '0ld0ld0ld0ld';
const fly = (def, skill, salt) => {
  const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < 120 * 140) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, result: st.result };
};

try {
  const srv = await bootServer({ ADMIN_TOKEN: ADM, POT_ENTRY_LAMPORTS: '50000000', SPECIAL_UNLOCK_LAMPORTS: '10000000', LOG_LEVEL: 'warn' });
  const A = admin(srv.url, ADM);
  const mk = async (sol) => { const c = apiClient(srv.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };
  const bal = async (c) => (await c.api('/api/me')).balance;
  const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
  const age = (table, key, id) => db.query(`update ${table} set doc = jsonb_set(doc, '{rules}', '"${OLD}"') where ${key} = $1`, [id]); // as if begun under another release
  const runDoc = async (id) => (await db.query('select doc from runs where id = $1', [id])).rows[0].doc;

  // ---- the page and the config carry this release's rules
  const cfg = await (await fetch(srv.url + '/api/config')).json();
  check(/^[0-9a-f]{12}$/.test(cfg.rules || ''), 'the config names the rules: ' + cfg.rules);
  const page = await (await fetch(srv.url + '/')).text();
  check(page.includes('"rules":"' + cfg.rules + '"'), 'the page is served with them');

  // ---- a page from another release starts nothing; this release's page, or one that doesn't say, starts as before
  const P = await mk(3);
  const b0 = await bal(P);
  for (const [p, body] of [['/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'rulesold1' }], ['/api/special/start', { clientSeed: 'rulesold2', slot: 0 }], ['/api/duel/start', { clientSeed: 'rulesold3', stakeLamports: 100_000_000 }], ['/api/pot/start', {}]]) {
    const r = await P.api(p, body, { 'x-rules': OLD });
    check(r.status === 409 && r.code === 'updated' && /Reload the page/.test(r.error), p + ' from an old page is asked to reload: ' + JSON.stringify([r.status, r.code, r.error]));
  }
  check(await bal(P) === b0, 'and nothing was taken');
  const okRun = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'rulesnew1' }, { 'x-rules': cfg.rules });
  check(okRun.status === 200 && (await runDoc(okRun.runId)).rules === cfg.rules, 'this release\'s page starts a run, stamped with the rules');
  await P.api('/api/run/level', { runId: okRun.runId, level: 1, taps: [0] }); // a bust, to close it

  // ---- a run begun under other rules, still on its first level: its bet comes back
  const s1 = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'rulesrun1' });
  const before1 = await bal(P);
  await age('runs', 'id', s1.runId);
  const t1 = fly(E.generateLevel(s1.levelSeed, 0, 1), 'perfect', 'a').taps;
  const l1 = await P.api('/api/run/level', { runId: s1.runId, level: 1, taps: t1 });
  check(l1.status === 400 && /updated while this run/.test(l1.error) && /bet was returned/.test(l1.error), 'its level isn\'t judged; the player is told: ' + l1.error);
  check(await bal(P) === before1 + 20_000_000, 'and the bet is back');
  check((await runDoc(s1.runId)).status === 'refunded', 'the run is closed as refunded');
  const again = await P.api('/api/run/level', { runId: s1.runId, level: 1, taps: t1 });
  check(again.status === 400 && /updated while this run/.test(again.error) && await bal(P) === before1 + 20_000_000, 'asked again, the same answer, paid once');

  // ---- a run past a checkpoint, begun under other rules: Continue cashes it out at what it had reached
  let cp = null;
  for (let i = 0; i < 10 && !cp; i++) {
    const s = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'rulescp' + i });
    const l = await P.api('/api/run/level', { runId: s.runId, level: 1, taps: fly(E.generateLevel(s.levelSeed, 0, 1), 'perfect', 'c' + i).taps });
    if (l.status === 'checkpoint') cp = { id: s.runId, pot: l.potLamports };
  }
  check(!!cp, 'a run reached checkpoint 1');
  if (cp) {
    const before2 = await bal(P);
    await age('runs', 'id', cp.id);
    const c = await P.api('/api/run/continue', { runId: cp.id });
    check(c.status === 400 && /cashed out at your last checkpoint/.test(c.error), 'Continue isn\'t opened on the new rules: ' + c.error);
    check(await bal(P) === before2 + cp.pot && (await runDoc(cp.id)).status === 'cashout', 'it was cashed out at the checkpoint\'s ' + cp.pot);
  }

  // ---- a special attempt begun under other rules: its entry comes back (the specials open after 0.5 SOL of runs)
  for (let i = 0; i < 5; i++) { const s = await P.api('/api/run/start', { difficulty: 0, lamports: 100_000_000, clientSeed: 'rulesunlock' + i }); await P.api('/api/run/level', { runId: s.runId, level: 1, taps: [0] }); }
  const sp = await P.api('/api/special/start', { clientSeed: 'rulesspec', slot: 0 });
  check(sp.status === 200, 'a special starts: ' + sp.error);
  if (sp.status === 200) {
    const before3 = await bal(P);
    await age('runs', 'id', sp.runId);
    const f = await P.api('/api/special/finish', { runId: sp.runId, taps: [0] });
    check(f.status === 400 && /entry was returned/.test(f.error) && await bal(P) === before3 + sp.feeLamports, 'it isn\'t judged, and the entry is back: ' + f.error);
  }

  // ---- duels: a mark flown under other rules isn't raced, and goes back to its owner
  const Q = await mk(2), R = await mk(2);
  const m1 = await P.api('/api/duel/start', { clientSeed: 'rulesmark1', stakeLamports: 100_000_000 });
  await P.api('/api/duel/finish', { runId: m1.runId, taps: fly(DU.generate(m1.seed), 'average', 'm1').taps });
  const pAfterMark = await bal(P);
  await age('runs', 'id', m1.runId);
  const q1 = await Q.api('/api/duel/start', { clientSeed: 'rulesq1', stakeLamports: 100_000_000 });
  check(q1.status === 200 && !q1.rival, 'a new player isn\'t matched with the old mark (sets a mark of their own)');
  await Q.api('/api/duel/finish', { runId: q1.runId, taps: fly(DU.generate(q1.seed), 'average', 'q1').taps });
  await P.api('/api/dev/duel/sweep', {});
  check((await runDoc(m1.runId)).status === 'refunded' && await bal(P) === pAfterMark + 100_000_000, 'the old mark is refunded at once');
  check((await runDoc(q1.runId)).status === 'waiting', 'a mark on these rules keeps waiting');
  // a rival's flight begun under other rules: the duel is called off and both stakes come back
  const r1 = await R.api('/api/duel/start', { clientSeed: 'rulesr1', stakeLamports: 100_000_000 });
  check(r1.status === 200 && !!r1.rival, 'a rival takes on the current mark');
  const qBefore = await bal(Q), rBefore = await bal(R);
  await age('runs', 'id', r1.runId);
  const rf = await R.api('/api/duel/finish', { runId: r1.runId, taps: fly(DU.generate(r1.seed), 'good', 'r1').taps });
  check(rf.status === 400 && /stake was returned/.test(rf.error), 'the rival\'s flight isn\'t judged: ' + rf.error);
  check(await bal(R) === rBefore + 100_000_000 && await bal(Q) === qBefore + 100_000_000, 'both stakes are back, nothing passed between them');
  check((await runDoc(q1.runId)).status === 'refunded' && (await runDoc(r1.runId)).status === 'refunded', 'both flights closed as refunded');

  // ---- the pot: an attempt begun under other rules comes back out of the pot; a pot opened under other rules takes no entries
  const pa = await Q.api('/api/pot/start', {});
  check(pa.status === 200, 'a pot attempt starts: ' + pa.error);
  const day = (await runDoc(pa.runId)).day;
  const potDoc = async () => (await db.query('select doc from pots where day = $1', [day])).rows[0].doc;
  const p0 = await potDoc(), qb = await bal(Q);
  check(p0.rules === cfg.rules, 'the pot is stamped with the rules it opened under');
  await age('runs', 'id', pa.runId);
  const pf = await Q.api('/api/pot/finish', { runId: pa.runId, taps: [0] });
  const p1 = await potDoc();
  check(pf.status === 400 && /entry was returned/.test(pf.error) && await bal(Q) === qb + 50_000_000, 'the attempt isn\'t judged, and its entry is back: ' + pf.error);
  check(p1.paidIn === p0.paidIn - 50_000_000 && p1.attempts === p0.attempts - 1, 'and it\'s out of the pot');
  await age('pots', 'day', day);
  const pb = await Q.api('/api/pot/start', {});
  check(pb.status === 400 && /takes no new entries/.test(pb.error) && await bal(Q) === qb + 50_000_000, 'a pot opened under other rules takes no new entries: ' + pb.error);

  // ---- the books still add up
  const lc = await A('/ledger-check');
  check(lc.ok === true, 'every balance matches its ledger, and what\'s owed is tracked right: ' + JSON.stringify(lc.mismatches || lc));
  await db.end();
} catch (e) {
  check(false, 'threw: ' + (e && e.stack || e));
} finally { await stopAll(); }
if (failed()) { console.log(failed() + ' check(s) failed'); process.exit(1); }
console.log('rules: all checks passed');
