// The config check's warnings must reach someone (launch prep round 91). They were only log lines at the start, and the
// start's lines scroll away: a mainnet server with a check set far past its default, a sanctions list missing or no
// backups watched started with nobody told. Now every start with warnings sends them to the alert channel, each one
// listed, in parts small enough for a Discord webhook, and the admin overview keeps them (configWarnings). And an alert
// over 2000 characters, which Discord refuses outright, is cut to fit instead of lost.
import http from 'node:http';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';
import * as L from '../lib/log.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const ADM = 'config-alert-admin-' + 'a'.repeat(40);
let hook = null;
try {
  // ---- a webhook that keeps what it's sent, and answers like Discord: over 2000 characters is refused
  const posted = [];
  hook = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      let j = {};
      try { j = JSON.parse(b); } catch {}
      posted.push(j);
      res.writeHead(String(j.content || '').length > 2000 ? 400 : 200);
      res.end();
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hook.address().port}/alert`;

  // ---- parts: a long list is sent in alerts that each fit, every line once, in order, none split
  check(typeof L.alertParts === 'function' && L.ALERT_MAX === 2000, 'the log can split a long list into alerts that fit (2000 characters, a Discord webhook\'s limit)');
  if (typeof L.alertParts === 'function') {
    const lines = Array.from({ length: 30 }, (_, i) => `${i + 1}. ` + 'x'.repeat(240));
    const parts = L.alertParts((i, of) => `Head${of > 1 ? ` (part ${i} of ${of})` : ''}: `, lines);
    check(parts.length > 1 && parts.every((p) => p.length <= 2000 - 60), 'each part leaves room for the network\'s prefix under 2000: ' + parts.map((p) => p.length));
    check(parts.every((p, i) => p.startsWith(`Head (part ${i + 1} of ${parts.length}): `)), 'each part says which it is');
    const back = parts.map((p) => p.replace(/^Head \(part \d+ of \d+\): /, '')).join(' ');
    check(back === lines.join(' '), 'every line is there once, in order, and none is split between two parts');
    check(L.alertParts((i, of) => `H${of > 1 ? i : ''}: `, ['1. short']).join('|') === 'H: 1. short', 'a short list is one alert with no part number');
  }

  // ---- a single alert too long for Discord is cut to fit, not lost
  const lg = L.createLog(loadConfig({ ALERT_WEBHOOK_URL: url, LOG_LEVEL: 'error', ALERT_RETRY_MS: '200' }).CFG);
  lg.alert('long-one', 'y'.repeat(3000), { everyMs: 0 });
  check(await until(() => posted.some((j) => /^SOL DUNK \(devnet\): y+/.test(j.content || ''))), 'a long alert arrives');
  const lj = posted.find((j) => /^SOL DUNK \(devnet\): y+/.test(j.content || ''));
  check(lj && lj.content.length === 2000 && lj.content.endsWith('…'), 'its Discord text is cut at 2000 with a mark: ' + (lj && lj.content.length));
  check(lj && lj.text.length > 3000, '(the Slack text, which takes far more, is whole)');
  await until(() => lg.alerts.sent + lg.alerts.failed > 0);
  check(lg.alerts.failed === 0, 'so the webhook took it, and nothing is counted as lost: ' + lg.alerts.failed);

  // ---- a start with a warning: on the channel, listed, and kept in the overview
  posted.length = 0;
  const s1 = await bootServer({ ADMIN_TOKEN: ADM, ALERT_WEBHOOK_URL: url, ALERT_ON_START: '1', NEW_ACCOUNTS_HOUR_ALERT: '300', NEW_ACCOUNTS_DAY_ALERT: '100' });
  const want = loadConfig({ NEW_ACCOUNTS_HOUR_ALERT: '300', NEW_ACCOUNTS_DAY_ALERT: '100' }).warnings;
  check(want.length === 1 && /NEW_ACCOUNTS_DAY_ALERT is not above/.test(want[0]), '(the settings raise one warning)');
  check(await until(() => posted.some((j) => /Server started/.test(j.content || ''))), '(the start is said)');
  check(await until(() => posted.some((j) => /The server started with 1 setting to look at before real SOL moves; the admin overview lists them too \(configWarnings\): 1\. NEW_ACCOUNTS_DAY_ALERT is not above NEW_ACCOUNTS_HOUR_ALERT/.test(j.content || ''))), 'the warning is sent to the alert channel at the start: ' + JSON.stringify(posted.map((j) => (j.content || '').slice(0, 120))));
  const ov = await admin(s1.url, ADM)('/overview');
  check(Array.isArray(ov.configWarnings) && ov.configWarnings.length === 1 && ov.configWarnings[0] === want[0], 'the admin overview lists it: ' + JSON.stringify(ov.configWarnings));
  s1.kill();

  // ---- a start with none: nothing said, an empty list
  posted.length = 0;
  const s2 = await bootServer({ ADMIN_TOKEN: ADM, ALERT_WEBHOOK_URL: url, ALERT_ON_START: '1' });
  check(await until(() => posted.some((j) => /Server started/.test(j.content || ''))), '(the start is said)');
  await sleep(1000);
  check(!posted.some((j) => /setting.? to look at/.test(j.content || '')), 'a start with no warnings sends none');
  const ov2 = await admin(s2.url, ADM)('/overview');
  check(Array.isArray(ov2.configWarnings) && ov2.configWarnings.length === 0, 'and the overview\'s list is empty: ' + JSON.stringify(ov2.configWarnings));
} catch (e) {
  check(false, 'threw: ' + (e && e.stack || e));
} finally {
  await stopAll();
  if (hook) hook.close();
}
console.log(failed() ? 'config warnings reach someone: FAILED' : 'config warnings reach someone: all checks passed');
process.exit(failed() ? 1 : 0);
