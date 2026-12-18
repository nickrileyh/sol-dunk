// Duels move money from one player to another, so one person with two accounts (or two people working together) could
// pass SOL between them: one account loses on purpose, the other wins, and only the house's 10% is lost. That launders
// a deposit out through another wallet, and carries money round a limit on the losing account. Now each settled duel
// looks at the pair: after DUEL_PAIR_MIN duels in DUEL_PAIR_DAYS with one side up DUEL_PAIR_NET_LAMPORTS, or two from
// the same network with any money moved, the account ahead is held for review and the operator is told.
import http from 'node:http';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fly = (seed, skill, salt) => {
  const st = E.createState(DU.generate(seed)), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
const servers = [];
let salt = 0;
// one duel: `mark` sets it, `rival` races it; the dumper's flight ends at once (one flap and down), the other flies well
async function duel(mark, rival, stake, dump) {
  const m = await mark.api('/api/duel/start', { clientSeed: 'mark' + (++salt), stakeLamports: stake });
  if (!m.runId) return { error: 'mark ' + m.status + ' ' + m.error };
  await mark.api('/api/duel/finish', { runId: m.runId, taps: dump === 'mark' ? [0] : fly(m.seed, 'pro', 'm' + salt) });
  const r = await rival.api('/api/duel/start', { clientSeed: 'rival' + salt, stakeLamports: stake });
  if (!r.runId) return { error: 'rival ' + r.status + ' ' + r.error };
  if (!r.rival) return { error: 'the rival didn\'t get the mark' };
  const f = await rival.api('/api/duel/finish', { runId: r.runId, taps: dump === 'rival' ? [0] : fly(r.seed, 'pro', 'r' + salt) });
  return { status: f.status, paid: f.payoutLamports };
}
try {
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const waitFor = async (re, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) { const m = got.find((x) => re.test(x)); if (m) return m; } return null; };
  const ADM = 'duel-pair-admin-' + 'k'.repeat(40);
  const hookUrl = `http://127.0.0.1:${hook.address().port}/`;

  // ---- settings
  const { loadConfig } = await import('../lib/config.mjs');
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env }).errors.join(' ');
  check(/DUEL_PAIR_MIN/.test(cfg({ DUEL_PAIR_MIN: '1' })), 'a pair limit of one duel is refused');
  check(/DUEL_PAIR_DAYS/.test(cfg({ DUEL_PAIR_DAYS: '0' })), 'a window of no days is refused');

  // ---- two accounts on one network (one person on one computer): the second duel that moves money holds the winner
  // the fan-in check (launch prep round 128, test/fan-in.mjs) is set out of reach here: these duels test the pair rule alone
  let srv = await bootServer({ ADMIN_TOKEN: ADM, DUEL_FANIN_LAMPORTS: String(1000 * SOL), ALERT_WEBHOOK_URL: hookUrl, LOG_LEVEL: 'warn' });
  let A = admin(srv.url, ADM);
  const S = apiClient(srv.url), R = apiClient(srv.url);
  const sAddr = (await S.signIn()).address, rAddr = (await R.signIn()).address;
  for (const c of [S, R]) await c.api('/api/dev/faucet', { lamports: 10 * SOL });
  let d = await duel(S, R, SOL, 'mark');
  check(d.status === 'won' && d.paid === 1.8 * SOL, 'the first dumped duel pays the partner: ' + JSON.stringify(d));
  check((await R.api('/api/me')).hold === false, 'one duel alone holds nothing');
  // the partner ahead also leaves a mark of its own waiting at another stake (round 73: once it's held, the other side
  // must not be able to feed it by racing that mark)
  const half = SOL / 2, rm = await R.api('/api/duel/start', { clientSeed: 'pairmark', stakeLamports: half });
  await R.api('/api/duel/finish', { runId: rm.runId, taps: fly(rm.seed, 'pro', 'pm') });
  const rBal = async () => Number((await A('/users/' + rAddr)).user.balance);
  d = await duel(S, R, SOL, 'mark');
  check(d.status === 'won', 'the second dumped duel pays too: ' + JSON.stringify(d));
  check((await R.api('/api/me')).hold === true, 'two duels from one network with money moved: the account ahead is held');
  check((await S.api('/api/me')).hold === false, 'and the account behind is not');
  {
    const b0 = await rBal(); let back = 0;
    // the hold sends its waiting mark back once it commits (the duel's own winnings were paid in the same step)
    for (let i = 0; i < 30 && !(await S.api('/api/duel')).stakes.every((x) => x.stakeLamports !== half || x.waiting === 0); i++) await sleep(100);
    back = await rBal() - b0;
    const sm = await S.api('/api/duel/start', { clientSeed: 'pairfeed', stakeLamports: half });
    check(sm.runId && !sm.rival, 'the account behind can\'t race the held account\'s waiting mark: ' + JSON.stringify([sm.status, sm.error, !!sm.rival]));
    if (sm.runId) await S.api('/api/duel/finish', { runId: sm.runId, taps: [0] });
    const st = (await A('/users/' + rAddr)).user;
    check(back === half || (await A('/runs/' + rm.runId)).run.status === 'refunded', 'and the mark went back to the held account: ' + JSON.stringify([back / SOL, st.balance]));
  }
  const rd = await R.api('/api/duel/start', { clientSeed: 'heldagain', stakeLamports: SOL });
  check(rd.status === 400, 'the held account can\'t duel on (or withdraw) until a person looks: ' + JSON.stringify([rd.status, rd.error]));
  const al = await waitFor(/have settled 2 duels against each other from the same network/);
  check(al && al.includes(rAddr) && /up 1\.6 SOL from these duels/.test(al) && /2 of the losing flights went out at the first ring/.test(al), 'the operator hears who, how many duels and how much moved: ' + (al || ''));
  let rv = await A('/reviews');
  const pr = JSON.stringify(rv);
  check(/duel-pair/.test(pr) && pr.includes(sAddr), 'a pair review names both accounts');

  // released by a person: the pair starts afresh from there
  await A(`/users/${rAddr}/release`, {});
  check((await R.api('/api/me')).hold === false, 'released');
  d = await duel(S, R, SOL, 'mark');
  check(d.status === 'won' && (await R.api('/api/me')).hold === false, 'after a release, one more duel doesn\'t hold it straight back');
  d = await duel(S, R, SOL, 'mark');
  check((await R.api('/api/me')).hold === true, 'but two more do');
  srv.kill();

  // ---- different networks (no network known): DUEL_PAIR_MIN duels with one side up DUEL_PAIR_NET_LAMPORTS
  srv = await bootServer({ ADMIN_TOKEN: ADM, DUEL_FANIN_LAMPORTS: String(1000 * SOL), NET_COVER_SHARE: '0', DUEL_PAIR_MIN: '3', DUEL_PAIR_NET_LAMPORTS: String(1.5 * SOL) });
  A = admin(srv.url, ADM);
  const [P, Q, C, D, X, Y, Z] = Array.from({ length: 7 }, () => apiClient(srv.url));
  const addr = {};
  for (const [k, c] of Object.entries({ P, Q, C, D, X, Y, Z })) { addr[k] = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 10 * SOL }); }
  await duel(P, Q, SOL, 'mark'); await duel(P, Q, SOL, 'mark');
  check((await Q.api('/api/me')).hold === false, 'two duels from different networks, up 1.6 SOL: not yet');
  await duel(Q, P, SOL, 'rival'); // P sets nothing this time: Q's mark, P dumps as the rival
  check((await Q.api('/api/me')).hold === true, 'the third, up 2.4 SOL: held');

  // honest play: two players who trade wins, and a strong player who beats many different rivals
  for (let i = 0; i < 6; i++) await duel(C, D, SOL, i % 2 ? 'mark' : 'rival');
  check((await C.api('/api/me')).hold === false && (await D.api('/api/me')).hold === false, 'six duels between two players who trade wins hold neither');
  for (const v of [X, Y, Z]) await duel(v, C, SOL, 'mark');
  check((await C.api('/api/me')).hold === false, 'a player who beats three different rivals isn\'t held for it');
  check((await A('/reviews')).status === 200, 'reviews read');
  srv.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
for (const s of servers) s.close();
await stopAll();
if (failed() || process.exitCode) { console.log(`duel pairs: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('duel pairs: all checks passed');
