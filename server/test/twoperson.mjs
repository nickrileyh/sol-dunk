// The two-person rule. With per-person admin tokens, one admin could still credit an account by hand and approve its
// withdrawal, so one person (or one stolen token) could take the house's SOL. Now, with two or more admins, a credit by
// hand of at least TWO_PERSON_LAMPORTS and a withdrawal approval of at least TWO_PERSON_WITHDRAW_LAMPORTS are only
// requests until a different admin confirms them, exactly as asked and within a day.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const T = (c) => c.repeat(40);
const SOL = 1e9;
try {
  // ---- settings
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  const d = cfg({}).CFG;
  check(d.twoPersonLamports === 0.5 * SOL && d.twoPersonWithdrawLamports === 10 * SOL, 'the thresholds default to 0.5 SOL by hand and 10 SOL for an approval');
  check(/TWO_PERSON_LAMPORTS must be a whole number/.test(cfg({ TWO_PERSON_LAMPORTS: '-1' }).errors.join(' ')), 'a negative threshold is refused');
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' };
  check(/Only one admin token/.test(loadConfig({ ...main, ADMIN_TOKEN: T('a') }).warnings.join(' ')), 'on mainnet one admin token alone is warned about');
  check(!/Only one admin token/.test(loadConfig({ ...main, ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}` }).warnings.join(' ')), 'two are not');

  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, SUPPORT_TOKENS: `sam=${T('d')}`, TWO_PERSON_LAMPORTS: String(0.5 * SOL), TWO_PERSON_WITHDRAW_LAMPORTS: String(1 * SOL), WITHDRAW_REVIEW_LAMPORTS: String(0.1 * SOL) });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c')), sam = admin(s.url, T('d'));
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 0.1 * SOL });
  const bal = async () => (await c.api('/api/me')).balance;

  // ---- credits by hand
  check((await alice(`/users/${address}/adjust`, { lamports: 0.2 * SOL, note: 'small goodwill' })).ok && await bal() === 0.3 * SOL, 'a credit under the threshold happens at once');
  const req = await alice(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'refund for a lost run' });
  check(req.pending === true && req.approval > 0 && /second person/.test(req.text), 'a big credit is only a request: ' + JSON.stringify(req));
  check(await bal() === 0.3 * SOL, 'and the balance hasn\'t moved');
  const list = await bob('/approvals');
  check(list.approvals.length === 1 && list.approvals[0].requested_by === 'alice' && Number(list.approvals[0].lamports) === 2 * SOL && list.approvals[0].body.note === 'refund for a lost run', 'the request is listed with who asked and why');
  check((await bob('/overview')).approvalsPending === 1, 'the overview counts it');
  await new Promise((r) => setTimeout(r, 300));
  check(/alice asks to user adjust 2 SOL/.test(s.output()), 'an alert says a request is waiting: ' + s.output().split('\n').filter((l) => /approval/.test(l)).join(' | ').slice(0, 300));
  const self = await alice(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'refund for a lost run', approval: req.approval });
  check(self.status === 403 && /needs a second person/.test(self.error) && await bal() === 0.3 * SOL, 'the one who asked can\'t confirm it: ' + JSON.stringify(self));
  check((await sam(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'x', approval: req.approval })).status === 403, 'a support token can\'t confirm it');
  const other = await bob(`/users/${address}/adjust`, { lamports: 5 * SOL, note: 'refund for a lost run', approval: req.approval });
  check(other.status === 400 && /was for something else/.test(other.error) && await bal() === 0.3 * SOL, 'a confirmation for another amount is refused: ' + other.error);
  const out = execFileSync('node', [path.join(here, '../scripts/admin.mjs'), 'confirm', String(req.approval)], { env: { ...process.env, ADMIN_URL: s.url, ADMIN_TOKEN: T('c') } }).toString();
  check(/confirming #\d+: user.adjust 2.0000 SOL/.test(out) && await bal() === 2.3 * SOL, 'a second admin confirms it from the command line, and it happens: ' + out.split('\n')[0]);
  const twice = await bob(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'refund for a lost run', approval: req.approval });
  check(twice.status === 400 && /is approved/.test(twice.error) && await bal() === 2.3 * SOL, 'a request is used once');
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const trail = (await pool.query(`select actor, action from audit where action like 'approval.%' or action = 'user.adjust' order by id`)).rows.map((r) => r.actor.split('@')[0] + ':' + r.action);
  check(trail.join() === 'alice:user.adjust,alice:approval.request,bob:approval.confirm,bob:user.adjust', 'the audit log has who asked and who confirmed: ' + trail.join());
  // taking SOL back is held like a credit of the same size (security round 711: a stolen admin token could empty every
  // balance alone, and putting it back takes two admins)
  const back = await alice(`/users/${address}/adjust`, { lamports: -1 * SOL, note: 'taking back a mistake' });
  check(back.pending === true && await bal() === 2.3 * SOL, 'taking 1 SOL back needs a second person too');
  check((await bob(`/users/${address}/adjust`, { lamports: -1 * SOL, note: 'taking back a mistake', approval: back.approval })).ok && await bal() === 1.3 * SOL, 'and happens once one confirms it');

  // ---- dropped, and too old
  const r2 = await alice(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'maybe a mistake' });
  check((await bob(`/approvals/${r2.approval}/cancel`, {})).ok, 'a request can be dropped');
  // dropping another admin's request is told to the team (security round 740): a stolen token could otherwise quietly
  // drop the team's own requests again and again; dropping your own isn't
  await new Promise((res) => setTimeout(res, 200));
  check(new RegExp(`bob dropped alice's request ${r2.approval} \\(user adjust 1 SOL`).test(s.output()), 'dropping another admin\'s request raises an alert naming both');
  { const own = await alice(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'my own mistake' });
    check((await alice(`/approvals/${own.approval}/cancel`, {})).ok, 'an admin can drop their own request');
    await new Promise((res) => setTimeout(res, 200));
    check(!new RegExp(`dropped alice's request ${own.approval}\\b`).test(s.output()), 'and dropping your own raises no alert'); }
  // an id that isn't a whole number is no such request, not a server error (security round 566)
  { const g = await bob('/approvals/x'), u = await bob('/approvals/00000000-0000-0000-0000-000000000000/cancel', {});
    check(g.status === 404 && u.status === 404, 'an approval id that isn\'t a number answers 404, not 500: ' + JSON.stringify([g.status, u.status])); }
  check(/is cancelled/.test((await bob(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'maybe a mistake', approval: r2.approval })).error), 'and can\'t be confirmed after');
  const r3 = await alice(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'an old one' });
  await pool.query(`update approvals set created_at = now() - interval '25 hours' where id = $1`, [r3.approval]);
  check(/more than a day old/.test((await bob(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'an old one', approval: r3.approval })).error) && await bal() === 1.3 * SOL, 'a request more than a day old can\'t be confirmed');
  check((await bob('/approvals')).approvals.length === 0, 'and none is left waiting');
  // security round 704: a confirmation whose approval isn't a request number is refused plainly, not a server error
  { const odd = [];
    for (const v of ['x', 1.5, 1e308, '99999999999999999999', {}, ['1']]) odd.push((await bob(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'odd approval', approval: v })).status);
    check(odd.every((x) => x === 400), 'an approval that isn\'t a request number is refused with 400, never 500: ' + odd.join(',')); }

  // ---- withdrawal approvals
  const w = await c.api('/api/withdraw', { lamports: 1.2 * SOL });
  check(w.status === 'review' && !!w.id, 'a withdrawal past the review line waits for review: ' + JSON.stringify(w).slice(0, 120));
  const wid = w.id;
  const a1 = await alice(`/withdrawals/${wid}/approve`, { note: 'checked the runs' });
  check(a1.pending === true, 'approving a big one is only a request: ' + JSON.stringify(a1));
  const st = async () => (await pool.query(`select status from withdrawals where id = $1`, [wid])).rows[0].status;
  check(await st() === 'review', 'and it still waits');
  const a2 = await bob(`/withdrawals/${wid}/approve`, { note: 'checked the runs', approval: a1.approval });
  check(a2.ok && !a2.pending && ['queued', 'sending', 'sent'].includes(await st()), 'a second admin\'s confirmation sends it: ' + await st());
  await pool.end();
  s.kill();

  // ---- with one admin there is nobody to ask, so the rule is off (and mainnet warns)
  const s2 = await bootServer({ ADMIN_TOKEN: T('a'), TWO_PERSON_LAMPORTS: String(0.5 * SOL) });
  const root = admin(s2.url, T('a'));
  const c2 = apiClient(s2.url); const { address: a2d } = await c2.signIn();
  const one = await root(`/users/${a2d}/adjust`, { lamports: 2 * SOL, note: 'one admin only' });
  check(one.ok && !one.pending && (await c2.api('/api/me')).balance === 2 * SOL, 'with one admin a big credit happens at once');
  s2.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`two-person: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('two-person: all checks passed');
