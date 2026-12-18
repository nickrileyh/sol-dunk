// Alerts that don't arrive must not go unnoticed. A webhook address with a typo, or one that was revoked, answers 404
// or 403 (and fetch doesn't count that as failing), so before this every alert was lost without a word. Now a failed
// delivery is retried once and counted; after ALERT_FAIL_HOLD failures in a row the heartbeat is held back, so the
// uptime monitor raises what the alert channel can't; the first alert that gets through again says how many didn't;
// the operator can send a test (admin alert-test) and sees the count in the overview; and a server can say "started"
// on the channel at every start (on by default on mainnet), so a broken webhook shows at the deploy.
import http from 'node:http';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import { createLog } from '../lib/log.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const ADM = 'alerts-test-admin-' + 'a'.repeat(40), MT = 'alerts-test-scrape-' + 'm'.repeat(40);
let mon = null;
try {
  // ---- settings
  check(/ALERT_WEBHOOK_URL must be an http/.test(loadConfig({ ALERT_WEBHOOK_URL: 'hooks.slack.com/services/x' }).errors.join(' ')), 'a webhook address without https:// is refused (alerts would go nowhere)');
  check(!loadConfig({ ALERT_WEBHOOK_URL: 'https://hooks.example/x' }).errors.some((e) => /ALERT_WEBHOOK_URL/.test(e)), 'an https address is taken');
  check(loadConfig({ NETWORK: 'mainnet-beta' }).CFG.alertOnStart === true && loadConfig({}).CFG.alertOnStart === false, 'saying "started" is on by default on mainnet only');
  check(loadConfig({ ALERT_ON_START: '0', NETWORK: 'mainnet-beta' }).CFG.alertOnStart === false && loadConfig({ ALERT_ON_START: '1' }).CFG.alertOnStart === true, 'ALERT_ON_START turns it on or off');
  check(/ALERT_FAIL_HOLD must be/.test(loadConfig({ ALERT_FAIL_HOLD: '0' }).errors.join(' ')), 'ALERT_FAIL_HOLD of 0 is refused');

  // ---- an alert channel that can be broken, and an uptime monitor
  let mode = 'ok'; // ok | 404 | once (fail the next request only) | hang
  const posted = [], pings = [];
  let tries = 0;
  mon = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      if (req.url.startsWith('/ping')) { pings.push(Date.now()); return res.end('ok'); }
      tries++;
      if (mode === '404') { res.statusCode = 404; return res.end('no_service'); }
      if (mode === 'once') { mode = 'ok'; res.statusCode = 500; return res.end('busy'); }
      try { posted.push(JSON.parse(b).text); } catch { posted.push(b); }
      res.end('ok');
    });
  });
  await new Promise((r) => mon.listen(0, '127.0.0.1', r));
  const port = mon.address().port;
  const s = await bootServer({
    ADMIN_TOKEN: ADM, METRICS_TOKEN: MT, ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/alert`, ALERT_ON_START: '1', ALERT_RETRY_MS: '300', ALERT_FAIL_HOLD: '2',
    HEARTBEAT_URL: `http://127.0.0.1:${port}/ping`, HEARTBEAT_MS: '1000', ADMIN_REFUSED_ALERT: '1'
  });
  const A = admin(s.url, ADM);
  const bad = () => fetch(s.url + '/api/admin/overview', { headers: { authorization: 'Bearer wrong-token' } }); // raises the admin-refused alert

  check(await until(() => posted.some((t) => /Server started \(engine v\d+, house \w+\)\. Alerts reach this channel/.test(t))), 'the start is said on the alert channel: ' + JSON.stringify(posted));
  let ov = await A('/overview');
  check(ov.alerts && ov.alerts.webhook === true && ov.alerts.sent >= 1 && ov.alerts.failingInRow === 0 && ov.alerts.heartbeatHeld === false, 'the overview counts what was delivered: ' + JSON.stringify(ov.alerts));
  let t = await A('/alert-test', {});
  check(t.ok === true && t.status === 200 && posted.some((x) => /Test alert from admin@.*alerts reach this channel/.test(x)), 'a test alert arrives, and the answer says so: ' + JSON.stringify(t));
  check((await A('/audit')).audit.some((x) => x.action === 'alert.test'), 'the test is in the audit');
  check(await until(() => pings.length >= 2), 'the heartbeat pings while alerts arrive');

  // ---- a webhook that answers 404 (revoked, or a typo after the host): each alert is tried twice, then counted as lost
  mode = '404';
  let before = tries;
  await bad();
  check(await until(async () => (await A('/alerts')).failed >= 1), 'an alert the webhook refused is counted as failed');
  check(tries - before === 2, 'it was sent once more before giving up: ' + (tries - before));
  t = await A('/alert-test', {});
  check(t.ok === false && t.status === 404, 'a test says it wasn\'t delivered, with the webhook\'s answer: ' + JSON.stringify([t.ok, t.status]));
  // the refused alert isn't marked as told, so it goes again the next time, not 30 minutes later
  before = tries;
  await bad();
  check(await until(async () => (await A('/alerts')).failingInRow >= 3), 'the same alert is tried again at once, not held for its 30 minutes');
  check(tries - before === 2, 'and retried once: ' + (tries - before));
  ov = await A('/overview');
  check(ov.alerts.failingInRow >= 2 && ov.alerts.heartbeatHeld === true && ov.alerts.lastStatus === 404, 'the overview says they are not arriving and the heartbeat is held: ' + JSON.stringify(ov.alerts));
  await sleep(1500);
  const held = pings.length;
  await sleep(2500);
  check(pings.length === held, 'the heartbeat is held back, so the uptime monitor raises it: ' + (pings.length - held) + ' pings');
  const m = await (await fetch(s.url + '/metrics', { headers: { authorization: 'Bearer ' + MT } })).text();
  check(/soldunk_events_total\{event="alert_failed"\} [3-9]/.test(m), 'the graphs count alerts that failed');

  // ---- fixed: a test gets through, the channel is told how many were lost, the heartbeat comes back
  mode = 'ok';
  const n0 = posted.length;
  t = await A('/alert-test', {});
  check(t.ok === true && t.alerts.failingInRow === 0 && t.alerts.heartbeatHeld === false, 'once a test gets through, nothing is held: ' + JSON.stringify(t.alerts));
  check(await until(() => posted.slice(n0).some((x) => /\d+ alerts since .* didn't reach this channel .*"ALERT"/.test(x))), 'and the channel hears how many alerts it missed: ' + JSON.stringify(posted.slice(n0)));
  const p0 = pings.length;
  check(await until(() => pings.length > p0, 4000), 'the heartbeat pings again');

  // ---- a webhook that fails once (busy for a moment): the retry delivers it, and nothing counts as failed
  const f0 = (await A('/alerts')).failed;
  mode = 'once';
  t = await fetch(s.url + '/api/admin/overview', { headers: { authorization: 'Bearer wrong-token-2' } });
  check(await until(() => posted.some((x) => /refused \d+ sign-ins/.test(x))), 'an alert the webhook turned away once arrives on the retry');
  check((await A('/alerts')).failed === f0, 'and isn\'t counted as failed');
  // ---- security round 290: the de-duplication list keeps a key only while its quiet time lasts. Kept forever, each
  // distinct key (one per signature, review or withdrawal) cost about 570 bytes for the server's life
  {
    const lg = createLog({ logLevel: 'error', network: 'devnet' });
    for (let i = 0; i < 5000; i++) lg.alert('review-' + i, 'x', { everyMs: 0 });
    check(lg.alertKeys() === 0, 'alerts sent every time keep no entry: ' + lg.alertKeys());
    lg.alert('hold-a', 'x', { everyMs: 60_000 }); lg.alert('hold-a', 'x', { everyMs: 60_000 });
    check(lg.alertKeys() === 1, 'an alert with a quiet time keeps one entry while it lasts: ' + lg.alertKeys());
  }
} finally {
  if (mon) mon.close();
  await stopAll();
}
console.log(failed() ? `alerts: ${failed()} FAILED` : 'alerts: all passed');
process.exit(failed() ? 1 : 0);
