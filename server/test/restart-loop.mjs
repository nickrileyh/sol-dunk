// Launch prep round 92: a server that crashes at start (a bad setting, a broken release, a full disk) is started again by
// Docker every few seconds. Every start said "Server started" like a planned one, or nothing with ALERT_ON_START off, so a
// crash loop looked like a run of deploys. Now the starts are noted in the database and a loop raises one error alert,
// again each time the count doubles; while it lasts the started line and the config warnings stay off the channel.
import http from 'node:http';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const ADM = 'restart-loop-admin-' + 'a'.repeat(40);
let hook = null;
try {
  // the settings
  const c = (env) => loadConfig(env);
  check(c({}).CFG.restartLoopAlert === 3 && c({}).CFG.restartLoopMs === 600_000, 'by default three starts in ten minutes raise the alert');
  check(c({ RESTART_LOOP_ALERT: '1' }).errors.some((e) => /RESTART_LOOP_ALERT/.test(e)), 'RESTART_LOOP_ALERT 1 (every start) is refused');
  check(c({ RESTART_LOOP_ALERT: '2.5' }).errors.some((e) => /RESTART_LOOP_ALERT/.test(e)), 'and so is a fraction');
  check(!c({ RESTART_LOOP_ALERT: '0' }).errors.length, '0 turns it off');
  check(c({ RESTART_LOOP_MS: '1000' }).errors.some((e) => /RESTART_LOOP_MS/.test(e)), 'a window under a minute is refused');
  const MAIN = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(c({ ...MAIN, RESTART_LOOP_ALERT: '0' }).warnings.some((w) => /RESTART_LOOP_ALERT is 0/.test(w)), 'on mainnet turning it off is warned about');
  check(c({ ...MAIN, RESTART_LOOP_ALERT: '100' }).warnings.some((w) => /RESTART_LOOP_ALERT is 100, more than ten times/.test(w)), 'and so is setting it far past its default');
  check(!c({ ...MAIN }).warnings.some((w) => /RESTART_LOOP/.test(w)), '(the default isn\'t)');

  const posted = [];
  hook = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch {} posted.push(j); res.writeHead(200); res.end(); });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hook.address().port}/alert`;
  const said = (re) => posted.filter((j) => re.test(j.content || '')).length;
  const LOOP = /The server has started (\d+) times in the last 10 minutes: it may be crashing/;

  // three quick starts on one database, the way Docker brings back a server that dies at start
  const env = { ADMIN_TOKEN: ADM, ALERT_WEBHOOK_URL: url, ALERT_ON_START: '1', NEW_ACCOUNTS_HOUR_ALERT: '300', NEW_ACCOUNTS_DAY_ALERT: '100' };
  const A = await bootServer(env);
  check(await until(() => said(/Server started/) === 1), 'the first start is said as usual');
  check(await until(() => said(/setting to look at/) === 1), '(with its config warning)');
  const ovA = await admin(A.url, ADM)('/overview');
  check(ovA.restarts && ovA.restarts.count === 1 && ovA.restarts.windowMs === 600_000, 'the overview counts one start in the window: ' + JSON.stringify(ovA.restarts));
  A.kill();
  const B = await bootServer(env, { dbUrl: A.dbUrl, dataDir: A.dataDir });
  check(await until(() => said(/Server started/) === 2), 'so is the second (one restart is no loop)');
  await sleep(500);
  check(said(LOOP) === 0, 'and no loop is said yet');
  B.kill();
  const C = await bootServer(env, { dbUrl: A.dbUrl, dataDir: A.dataDir });
  check(await until(() => said(LOOP) === 1), 'the third start in ten minutes says the server may be crashing and being started again: ' + JSON.stringify(posted.map((j) => (j.content || '').slice(0, 90))));
  const m = posted.map((j) => (j.content || '').match(LOOP)).find(Boolean);
  check(m && m[1] === '3', 'it gives the count: ' + (m && m[1]));
  await sleep(1000);
  check(said(/Server started/) === 2 && said(/setting to look at/) === 2, 'while it loops the started line and the config warnings stay off the channel: ' + said(/Server started/) + ' ' + said(/setting to look at/));
  check(/ALERT.*restart-loop|restart-loop/.test(C.output()) || said(LOOP) === 1, '(the loop alert is an error)');
  const ovC = await admin(C.url, ADM)('/overview');
  check(ovC.restarts && ovC.restarts.count === 3, 'the overview counts three: ' + JSON.stringify(ovC.restarts));
  C.kill();
  // the fourth and fifth add nothing, the sixth (twice three) says it again
  for (let i = 4; i <= 6; i++) { const S = await bootServer(env, { dbUrl: A.dbUrl, dataDir: A.dataDir }); await sleep(800); S.kill(); }
  check(await until(() => said(LOOP) === 2), 'the alert comes again when the count doubles, not at every start: ' + said(LOOP));
  check(posted.map((j) => (j.content || '').match(LOOP)).filter(Boolean).map((x) => x[1]).join(',') === '3,6', 'at 3 and 6');

  // a warning the earlier starts didn't post is still said inside a loop (security round 180): three deploys in ten
  // minutes count as one, and a setting changed on the third (here the daily new-account line set under the hourly one)
  // went unsaid
  posted.length = 0;
  const calm = { ...env, NEW_ACCOUNTS_DAY_ALERT: '1000' };
  const F = await bootServer(calm); await until(() => said(/Server started/) === 1); F.kill();
  const G = await bootServer(calm, { dbUrl: F.dbUrl, dataDir: F.dataDir }); await until(() => said(/Server started/) === 2); G.kill();
  check(said(/setting to look at/) === 0, '(two calm deploys post no config warning)');
  const H = await bootServer(env, { dbUrl: F.dbUrl, dataDir: F.dataDir });
  check(await until(() => said(LOOP) === 1), 'the third deploy counts as a loop');
  check(await until(() => said(/started with 1 new setting to look at.*NEW_ACCOUNTS_DAY_ALERT is not above/) === 1), 'and the warning it raised for the first time is still said: ' + JSON.stringify(posted.map((j) => (j.content || '').slice(0, 90))));
  H.kill();
  const I = await bootServer(env, { dbUrl: F.dbUrl, dataDir: F.dataDir }); await sleep(1500); I.kill();
  check(said(/setting to look at/) === 1, 'the next start in the loop doesn\'t say it again');

  // with ALERT_ON_START off the loop is still said
  posted.length = 0;
  const off = { ADMIN_TOKEN: ADM, ALERT_WEBHOOK_URL: url, ALERT_ON_START: '0' };
  const D = await bootServer(off); D.kill();
  for (let i = 0; i < 2; i++) { const S = await bootServer(off, { dbUrl: D.dbUrl, dataDir: D.dataDir }); await sleep(500); S.kill(); }
  check(await until(() => said(LOOP) === 1), 'with ALERT_ON_START off a loop is still said');
  check(said(/Server started/) === 0, '(and no start is)');

  // and with it turned off, nothing
  posted.length = 0;
  const no = { ...off, RESTART_LOOP_ALERT: '0' };
  const E = await bootServer(no); E.kill();
  for (let i = 0; i < 2; i++) { const S = await bootServer(no, { dbUrl: E.dbUrl, dataDir: E.dataDir }); await sleep(500); S.kill(); }
  await sleep(1000);
  check(said(LOOP) === 0, 'RESTART_LOOP_ALERT=0 says nothing');
} catch (e) {
  check(false, 'threw: ' + (e && e.stack || e));
} finally {
  await stopAll();
  if (hook) hook.close();
}
console.log(failed() ? 'a crash loop is told: FAILED' : 'a crash loop is told: all checks passed');
process.exit(failed() ? 1 : 0);
