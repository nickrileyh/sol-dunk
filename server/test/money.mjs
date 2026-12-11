// Where one player's money is (admin GET /users/:address/money and the CLI's `money`): what they can withdraw now,
// bets still in play, withdrawals not yet sent and SOL to claim, adding up to everything they put in while nothing
// has been won or lost yet.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, ADM = 'money-test-admin-' + 'k'.repeat(40);
const CLI = fileURLToPath(new URL('../scripts/admin.mjs', import.meta.url));
try {
  const s = await bootServer({ ADMIN_TOKEN: ADM });
  const op = admin(s.url, ADM);
  const c = apiClient(s.url); const { address } = await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });

  let m = await op(`/users/${address}/money`);
  check(m.balance === 1 * SOL && m.held.length === 0 && m.outgoing.length === 0 && m.totalLamports === 1 * SOL, 'a fresh account: all of it on the balance ' + JSON.stringify(m));

  // a withdrawal waiting while withdrawals are paused
  await op('/pause', { withdrawals: true });
  await new Promise((r) => setTimeout(r, 2200)); // the server reads the pause at most every 2 seconds
  const w = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!w.error, 'a withdrawal is taken while paused: ' + w.error);
  m = await op(`/users/${address}/money`);
  check(m.outgoing.length === 1 && m.outgoing[0].lamports === 0.1 * SOL && m.outgoingLamports === 0.1 * SOL, 'the unsent withdrawal shows: ' + JSON.stringify(m.outgoing));
  check(m.balance === 0.9 * SOL && m.totalLamports === 1 * SOL, 'and still counts as theirs: ' + m.totalLamports);

  // a run in play
  const run = await c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'moneyseed0' });
  check(run.status === 200 && run.runId, 'a run starts');
  m = await op(`/users/${address}/money`);
  check(m.held.length === 1 && m.held[0].id === run.runId && m.held[0].kind === 'run' && m.held[0].status === 'playing' && m.held[0].betLamports === 0.02 * SOL,
    'the run shows as in play with its bet: ' + JSON.stringify(m.held));
  check(m.balance === 0.88 * SOL && m.heldLamports === 0.02 * SOL && m.totalLamports === 1 * SOL, 'balance, bet and the withdrawal add up to what was put in: ' + m.totalLamports);

  // the full view carries the same summary
  const full = await op(`/users/${address}`);
  check(full.money && full.money.totalLamports === m.totalLamports && full.money.outgoingLamports === m.outgoingLamports, 'the player view has it too');

  // the command line reads it in words
  const out = execFileSync(process.execPath, [CLI, 'money', address], { env: { ...process.env, ADMIN_URL: s.url, ADMIN_TOKEN: ADM }, encoding: 'utf8' });
  check(out.includes('theirs 1.0000 SOL') && out.includes('balance 0.8800 SOL') && /in play 0\.0200 SOL\s+run playing/.test(out) && /withdrawal 0\.1000 SOL\s+queued/.test(out),
    'the CLI prints it: ' + out);

  // resume: the withdrawal goes, and leaves the summary
  await op('/pause', { withdrawals: false });
  await new Promise((r) => setTimeout(r, 2200));
  await op('/reconcile', {});
  m = await op(`/users/${address}/money`);
  check(m.outgoing.length === 0 && m.totalLamports === 0.9 * SOL, 'once sent it is no longer theirs to count: ' + JSON.stringify(m.outgoing));

  check((await op(`/users/${'1'.repeat(32)}/money`)).status === 404, 'an unknown player is a 404');
  check((await op(`/users/not-an-address/money`)).status === 400, 'a bad address is refused');
  check((await apiClient(s.url).api(`/api/admin/users/${address}/money`)).status === 401, 'and it needs the admin token');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`money: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('money: all checks passed');
