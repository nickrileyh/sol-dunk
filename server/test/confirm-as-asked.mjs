// A second admin confirms exactly what the first asked (security round 351). second() checked the confirm's action,
// target and amount against the request, but not the rest of what was sent: bob could confirm alice's 2 SOL credit
// "refund for a lost run" with his own note, and the ledger and the alert then gave his reason, not the one alice asked
// with and he was shown. Every field must now match the request, except a note: the second admin's note is kept in the
// audit as their comment, and the action runs with the note it was asked with. The server's own notes on the request
// (seenAtRequest) are left out of the comparison.
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import pg from 'pg';
const SOL = 1e9, T = (c) => c.repeat(40);
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, TWO_PERSON_LAMPORTS: String(0.5 * SOL) });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const c = apiClient(s.url); const { address } = await c.signIn();
  const db = new pg.Client({ connectionString: s.dbUrl }); await db.connect();
  const bal = async () => (await c.api('/api/me')).balance;
  const req = await alice(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'refund for a lost run' });
  check(req.pending && req.approval > 0, 'a 2 SOL credit waits for a second admin');
  const extra = await bob(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'refund for a lost run', approval: req.approval, mode: 'x' });
  check(extra.status === 400 && /mode/.test(extra.error || ''), 'a confirm with an extra field is refused: ' + JSON.stringify([extra.status, extra.error]));
  check(await bal() === 0, 'and nothing was credited');
  const swapped = await bob(`/users/${address}/adjust`, { lamports: 2 * SOL, note: 'bonus for my friend', approval: req.approval });
  check(swapped.ok && await bal() === 2 * SOL, 'a confirm with his own note goes through: ' + JSON.stringify(swapped).slice(0, 200));
  const led = (await db.query(`select ref from ledger where address = $1 and kind = 'adjust'`, [address])).rows;
  check(led.length === 1 && led[0].ref === 'refund for a lost run', 'but the credit carries the reason alice gave: ' + JSON.stringify(led));
  const au = (await bob('/audit')).audit.find((x) => x.action === 'approval.confirm');
  check(au && au.details && au.details.confirmNote === 'bonus for my friend', 'and his note is kept in the audit as his comment: ' + JSON.stringify(au && au.details));
  await new Promise((r) => setTimeout(r, 200));
  check(!/bonus for my friend/.test(s.output().split('\n').filter((l) => /Manual balance adjustment/.test(l)).join(' ')), 'the adjustment alert gives alice\'s reason, not his');
  // the CLI's way (the request's own body, with the approval id) still goes through
  const req2 = await alice(`/users/${address}/adjust`, { lamports: 1 * SOL, note: 'second refund' });
  const a = (await bob('/approvals/' + req2.approval)).approval;
  const ok = await bob(a.path, { ...a.body, approval: req2.approval });
  check(ok.ok && await bal() === 3 * SOL, 'confirmed as the CLI does, it goes through: ' + JSON.stringify(ok).slice(0, 200));
  await db.end();
  s.kill();
} catch (e) { check(false, 'threw: ' + (e.stack || e)); }
await stopAll();
if (failed()) { console.log(`confirm-as-asked: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('confirm-as-asked: all checks passed');
process.exit(failed() ? 1 : 0);
