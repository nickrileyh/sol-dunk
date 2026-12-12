// The pot pays out what everyone put in, so one person with two accounts could pass SOL between them through it: on a
// quiet day one account enters again and again and flies badly, the other flies once and takes the pot. At the close a
// winner who took POT_PAIR_NET_LAMPORTS past its own entries from a pot one other account paid POT_PAIR_SHARE or more
// of, or anything past its entries from a pot an account on its own network paid into three or more times and lost on,
// is held for review and the operator is told. Busy pots and honest winners aren't.
import http from 'node:http';
import { createRequire } from 'node:module';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const POTS = require('../../src/pots.cjs');

const SOL = 1e9, fee = 100_000_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fly = (seed, skill, salt) => {
  const st = E.createState(POTS.course(seed, 'doors')), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < 120 * 120) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
const ADM = 'pot-pair-test-admin-' + 'k'.repeat(40);
let hook;
try {
  const got = [];
  hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  await new Promise((ok) => hook.listen(0, '127.0.0.1', ok));
  const waitFor = async (re, ms = 6000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) { const m = got.find((x) => re.test(x)); if (m) return m; } return null; };

  const { loadConfig } = await import('../lib/config.mjs');
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env }).errors.join(' ');
  check(/POT_PAIR_SHARE/.test(cfg({ POT_PAIR_SHARE: '1.5' })), 'a share over 1 is refused');
  check(/POT_PAIR_NET_LAMPORTS/.test(cfg({ POT_PAIR_NET_LAMPORTS: '0' })), 'a take of 0 is refused');

  let salt = 0;
  const boot = async (env) => {
    const s = await bootServer({ POT_THEME: 'doors', POT_ENTRY_LAMPORTS: String(fee), ADMIN_TOKEN: ADM, ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`, LOG_LEVEL: 'warn', ...env });
    const mk = async () => { const c = apiClient(s.url); c.address = (await c.signIn()).address; await c.api('/api/dev/faucet', { lamports: 5 * SOL }); return c; };
    const go = async (c, skill) => { const st = await c.api('/api/pot/start', {}); if (!st.runId) throw new Error('pot start ' + st.status + ' ' + st.error); return c.api('/api/pot/finish', { runId: st.runId, taps: skill ? fly(st.seed, skill, 's' + (++salt)) : [0] }); };
    const close = () => apiClient(s.url).api('/api/dev/pot/advance', {});
    const pairs = async () => (await admin(s.url, ADM)('/reviews')).reviews.filter((r) => r.kind === 'pot-pair');
    return { s, mk, go, close, pairs, A: admin(s.url, ADM) };
  };

  // ---- one network: an account pays four entries that go out at once, another flies once and wins
  let x = await boot({});
  const D = await x.mk(), W = await x.mk();
  for (let i = 0; i < 4; i++) await x.go(D, null);
  await x.go(W, 'good');
  await x.close();
  let pp = await x.pairs();
  check(pp.length === 1 && pp[0].address === W.address, 'the winner is held for review: ' + JSON.stringify(pp.map((r) => r.address)));
  check(pp[0] && pp[0].details && pp[0].details.with === D.address && pp[0].details.sameNetwork === true && pp[0].details.theirEntries === 4, 'the review names the account that paid and says it was the same network: ' + JSON.stringify(pp[0] && pp[0].details));
  check((await W.api('/api/me')).hold === true && (await D.api('/api/me')).hold === false, 'the winner is held, the one who paid isn\'t');
  const al = await waitFor(/won [\d.]+ SOL past its own entries/);
  check(al && al.includes(W.address) && al.includes(D.address) && /in 4 entries from the same network/.test(al), 'the operator hears who and how: ' + al);
  await x.A(`/users/${W.address}/release`, {});
  check((await W.api('/api/me')).hold === false && (await x.pairs()).length === 0, 'release clears the hold and the review');
  x.s.kill();

  // ---- no network known (NET_COVER_SHARE 0): one account paid most of the pot, the winner took 0.5 SOL or more of it
  x = await boot({ NET_COVER_SHARE: '0' });
  const D2 = await x.mk(), W2 = await x.mk();
  for (let i = 0; i < 15; i++) await x.go(D2, null);
  await x.go(W2, 'good');
  await x.close();
  pp = await x.pairs();
  check(pp.length === 1 && pp[0].address === W2.address && pp[0].details.sameNetwork === false && pp[0].details.theirShare > 0.9, 'a pot paid for by one account holds its winner: ' + JSON.stringify(pp.map((r) => [r.address === W2.address, r.details])));

  // a busy day: five players, two attempts each, flying as they fly
  const five = [];
  for (let i = 0; i < 5; i++) five.push(await x.mk());
  for (const c of five) { await x.go(c, i2s(five.indexOf(c))); await x.go(c, i2s(five.indexOf(c))); }
  await x.close();
  pp = await x.pairs();
  check(pp.every((r) => !five.some((c) => c.address === r.address)), 'nobody in a busy pot is held for it: ' + JSON.stringify(pp.map((r) => r.details)));

  // one heavy player who keeps trying against a field: the winners take little past their entries
  const H = await x.mk(), F = [await x.mk(), await x.mk(), await x.mk()];
  for (let i = 0; i < 5; i++) await x.go(H, 'average');
  for (const c of F) { await x.go(c, 'good'); await x.go(c, 'good'); }
  await x.close();
  pp = await x.pairs();
  check(pp.every((r) => !F.some((c) => c.address === r.address)), 'a keen player who keeps trying doesn\'t get the winners held: ' + JSON.stringify(pp.map((r) => r.details)));
  x.s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
function i2s(i) { return ['average', 'good', 'pro', 'average', 'good'][i]; }
if (hook) hook.close();
await stopAll();
if (failed() || process.exitCode) { console.log(`pot pairs: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('pot pairs: all checks passed');
