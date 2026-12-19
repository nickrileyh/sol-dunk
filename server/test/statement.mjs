// The player's statement (GET /api/statement and /api/statement.csv): every change to their own balance, newest
// first, in words, with the balance after it; a page at a time or all of it as a file. Nobody else's lines, and an
// operator's note never shows.
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, ADM = 'statement-test-admin-' + 'k'.repeat(40);
try {
  const s = await bootServer({ ADMIN_TOKEN: ADM });
  const op = admin(s.url, ADM);
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  const w = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  // under load the send can finish after the answer (it comes back queued): wait for its transaction (security round 637)
  for (let i = 0; i < 60 && w.id && !w.signature; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const mine = ((await c.api('/api/me')).withdrawals || []).find((x) => x.id === w.id);
    if (mine && mine.signature) w.signature = mine.signature;
  }
  check(!!w.signature, 'a withdrawal goes: ' + w.error);
  const run = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'stmtseed0' });
  check(run.status === 200 && run.runId, 'a run starts');
  await op(`/users/${address}/adjust`, { lamports: 5000, note: 'internal: goodwill for the outage ticket' });

  // someone else's play never shows
  const other = apiClient(s.url); await other.signIn();
  await other.api('/api/dev/faucet', { lamports: 0.5 * SOL });

  const st = await c.api('/api/statement');
  check(st.status === 200 && Array.isArray(st.lines), 'the statement answers');
  const words = st.lines.map((l) => l.what);
  check(JSON.stringify(words) === JSON.stringify(['Correction by support', 'Run bet', 'Withdrawal', 'Test SOL']), 'newest first, in words: ' + JSON.stringify(words));
  const [adj, bet, wd, fa] = st.lines;
  check(bet.lamports === -0.02 * SOL && bet.balance === 0.88 * SOL, 'the bet with the balance after it: ' + JSON.stringify(bet));
  check(bet.run === run.runId && wd.run === null && fa.run === null && adj.run === null, 'the bet names its run, for a complaint; other lines name none');
  check(wd.lamports === -0.1 * SOL && wd.signature === w.signature, 'the withdrawal carries its transaction: ' + wd.signature);
  check(fa.lamports === 1 * SOL && fa.balance === 1 * SOL && fa.signature === null, 'the test SOL');
  check(adj.lamports === 5000 && !JSON.stringify(st).includes('goodwill'), 'a correction shows, its note never does');
  check(st.more === false && st.next === null, 'one page holds it all');
  check(!JSON.stringify(st).includes('500000000'), 'nothing of the other player');

  // a page at a time
  const p1 = await c.api('/api/statement?limit=3'), p2 = await c.api('/api/statement?limit=3&before=' + p1.next);
  check(p1.lines.length === 3 && p1.more && p2.lines.length === 1 && !p2.more && p2.lines[0].what === 'Test SOL', 'pages follow on: ' + JSON.stringify([p1.next, p2.lines.map((l) => l.what)]));
  check((await c.api('/api/statement?before=-4')).status === 400 && (await c.api('/api/statement?before=x')).status === 400, 'a bad page is refused');

  // the file
  const f = await fetch(s.url + '/api/statement.csv', { headers: { authorization: 'Bearer ' + c.token } });
  const csv = await f.text(), rows = csv.trim().split('\r\n');
  check(f.status === 200 && /text\/csv/.test(f.headers.get('content-type')) && /attachment; filename="sol-dunk-statement-\d{4}-\d\d-\d\d\.csv"/.test(f.headers.get('content-disposition')), 'a CSV file to keep');
  check(rows[0] === 'date (UTC),what,amount (SOL),balance after (SOL),transaction,run' && rows.length === 5, 'a header and a row each: ' + rows.length);
  check(rows[2].endsWith(',Run bet,-0.020000000,0.880000000,,' + run.runId) && rows[3].includes(',Withdrawal,-0.100000000,0.900000000,' + w.signature), 'amounts and balances in SOL: ' + rows.slice(2, 4).join(' | '));
  check(!csv.includes('goodwill'), 'no note in the file');
  check((await fetch(s.url + '/api/statement.csv')).status === 401 && (await apiClient(s.url).api('/api/statement')).status === 401, 'it needs a signed-in player');
  s.kill();

  // the file is limited to six a minute per wallet, and signing out on every device and in again gives no more
  // (security round 283: each new sign-in version got six more, 173 a minute, and other players got "busy")
  const lim = await bootServer({ RATE_LIMIT: '1' });
  const kpL = (await import('tweetnacl')).default.sign.keyPair(), L = apiClient(lim.url); await L.signIn(kpL);
  const got = [];
  for (let i = 0; i < 7; i++) {
    got.push((await fetch(lim.url + '/api/statement.csv', { headers: { authorization: 'Bearer ' + L.token } })).status);
    await L.api('/api/auth/signout', { everywhere: true }); await L.signIn(kpL);
  }
  check(got.join(',') === '200,200,200,200,200,200,429', 'six statement files a minute, sign-outs or not (' + got + ')');
  lim.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`statement: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('statement: all checks passed');
