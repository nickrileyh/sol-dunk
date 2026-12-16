// Security round 155: KYC_WITHDRAW_LAMPORTS counts a player's lifetime withdrawals, past which a verified identity is
// needed. It counted the withdrawals of one wallet address only, so a wallet move (lib/admin.mjs) started the count
// again: a player who had taken out all they could without verifying had support move their balance to a new wallet
// (a "lost" wallet) and took out the limit again, unverified, and again after each move. Now the old wallet's lifetime
// withdrawals come along with the balance and count toward the limit; a verified identity comes along too.
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, T = (c) => c.repeat(40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, MOVE_WAIT_HOURS: '0', KYC_WITHDRAW_LAMPORTS: String(0.5 * SOL) });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  async function move(from, to) {
    const body = { to, mode: 'lost', note: 'player lost the wallet' };
    const ask = await alice(`/users/${from}/move`, body);
    await bob(`/users/${from}/move`, { ...body, approval: ask.approval });
    const mv = (await bob('/moves')).moves.find((m) => m.from === from);
    return alice(`/moves/${mv && mv.id}/finish`, {});
  }
  const settle = async () => { for (let i = 0; i < 40; i++) { const o = await alice('/overview'); await sleep(250); if (!JSON.stringify(o).includes('"sending"')) break; } };

  const c = apiClient(s.url), a1 = (await c.signIn()).address;
  await c.api('/api/dev/faucet', { lamports: 2 * SOL });
  const w1 = await c.api('/api/withdraw', { lamports: 0.5 * SOL });
  const w2 = await c.api('/api/withdraw', { lamports: 0.1 * SOL });
  check(!w1.error && /verified identity/.test(w2.error || ''), 'first wallet: 0.5 SOL out unverified, then the limit: ' + JSON.stringify([w1.status, w1.error, w2.error]));
  await settle();

  const c2 = apiClient(s.url), a2 = (await c2.signIn()).address;
  const fin = await move(a1, a2);
  check(!fin.error, 'support moves the balance to the new wallet: ' + JSON.stringify(fin).slice(0, 160));
  const bal = (await c2.api('/api/me')).balance;
  const w3 = await c2.api('/api/withdraw', { lamports: 0.4 * SOL });
  console.log('  new wallet balance', bal / SOL, 'SOL; unverified withdrawal of 0.4 SOL after the move:', w3.error || w3.status);
  check(/verified identity/.test(w3.error || ''), 'after the move, the new wallet is still past the lifetime limit unverified: ' + JSON.stringify([w3.status, w3.error]));

  // a verified identity comes along: no need to verify again for the same person
  const c3 = apiClient(s.url), a3 = (await c3.signIn()).address;
  const v1 = await alice(`/users/${a2}/kyc`, { status: 'verified' });
  const v2 = v1.approval ? await bob(`/users/${a2}/kyc`, { status: 'verified', approval: v1.approval }) : v1;
  check(!v2.error, 'support marks the new wallet verified: ' + JSON.stringify(v2).slice(0, 160));
  await move(a2, a3);
  const w4 = await c3.api('/api/withdraw', { lamports: 0.4 * SOL });
  check(!w4.error, 'moved again after verifying: the identity comes along, and it can withdraw: ' + JSON.stringify([w4.status, w4.error]));
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`move kyc: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('move kyc: all checks passed');
