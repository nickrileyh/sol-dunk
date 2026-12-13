// A withdrawal can wait in the queue a long time (withdrawals paused, the hot wallet low). A hold, a limit or a wallet
// move put on the account after it was asked for must still stop it: the send checks again, and holds it for review
// instead (launch prep round 68). One a reviewer let through still goes despite a hold, as they decided.
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9, T = (c) => c.repeat(40), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, MOVE_WAIT_HOURS: '0' });
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const player = async () => { const c = apiClient(s.url); const { address } = await c.signIn(); await c.api('/api/dev/faucet', { lamports: 1 * SOL }); return { c, address }; };
  const wd = async (a) => (await pool.query(`select status, reason, auto from withdrawals where address = $1 order by created_at`, [a])).rows;

  const held = await player(), limited = await player(), stolen = await player(), plain = await player(), okd = await player();
  const thief = apiClient(s.url); const newWallet = (await thief.signIn()).address;
  // a withdrawal a reviewer lets through while the account stays held (round 60): asked under the hold, approved
  await alice(`/users/${okd.address}/hold`, { reason: 'checking a complaint' });
  await okd.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  const okId = (await pool.query(`select id from withdrawals where address = $1`, [okd.address])).rows[0].id;

  await alice('/pause', { withdrawals: true });
  await sleep(2200); // the server reads the pause at most every 2 seconds
  for (const p of [held, limited, stolen, plain]) {
    const w = await p.c.api('/api/withdraw', { lamports: 0.1 * SOL });
    check(!w.error && w.status === 'queued', 'a withdrawal is queued while paused: ' + JSON.stringify(w).slice(0, 120));
  }
  const appr = await alice(`/withdrawals/${okId}/approve`, {});
  check(appr.ok && (await wd(okd.address))[0].status === 'queued', 'the reviewer lets the held account\'s withdrawal through: ' + JSON.stringify(appr).slice(0, 120));

  // then, while they wait: a hold, a limit and a stolen-wallet move
  await alice(`/users/${held.address}/hold`, { reason: 'bot-like play found after it asked' });
  await alice(`/users/${limited.address}/flag`, { reason: 'beat the house' });
  const mb = { to: newWallet, mode: 'stolen', note: 'player proved who they are, key stolen' };
  const ask = await alice(`/users/${stolen.address}/move`, mb);
  await bob(`/users/${stolen.address}/move`, { ...mb, approval: ask.approval });

  await alice('/pause', { withdrawals: false });
  await sleep(2200);
  for (let i = 0; i < 20 && (await wd(plain.address))[0].status !== 'sent'; i++) { await alice('/reconcile', {}); await sleep(300); }
  await sleep(1500);

  const [h] = await wd(held.address), [l] = await wd(limited.address), [st] = await wd(stolen.address);
  check(h.status === 'review' && /hold: bot-like/.test(h.reason), 'a hold put on after the request stops the send: ' + JSON.stringify(h));
  check(l.status === 'review' && /limited account: beat/.test(l.reason), 'so does a limit: ' + JSON.stringify(l));
  check(st.status === 'review' && /wallet move: stolen/.test(st.reason), 'and a stolen wallet\'s withdrawal waits while its balance is moved: ' + JSON.stringify(st));
  check((await wd(plain.address))[0].status === 'sent', 'an account with nothing new is paid as before');
  check((await wd(okd.address))[0].status === 'sent', 'and one a reviewer let through goes despite the hold');
  const revs = Number((await pool.query(`select count(*) from reviews where kind = 'withdrawal' and status = 'open' and address = any($1)`, [[held.address, limited.address, stolen.address]])).rows[0].count);
  check(revs === 3, 'each is in the review list for a person: ' + revs);
  const sent = Number((await pool.query(`select count(*) from withdrawals where status in ('sending', 'sent') and address = any($1)`, [[held.address, limited.address, stolen.address]])).rows[0].count);
  check(sent === 0, 'none of the three went out: ' + sent);
  const al = s.output();
  check(/queued withdrawal of 0\.1000 SOL .* was held for review instead of sent: wallet move/.test(al), 'the operator is told');
  // the reviewer turns the stolen wallet's one down; the move can then finish with the SOL back on the balance
  const sid = (await pool.query(`select id from withdrawals where address = $1`, [stolen.address])).rows[0].id;
  const rej = await alice(`/withdrawals/${sid}/reject`, { reason: 'key reported stolen' });
  check(rej.ok, 'the reviewer turns it down: ' + JSON.stringify(rej).slice(0, 120));
  const mv = (await bob('/moves')).moves.find((m) => m.from === stolen.address);
  const fin = await alice(`/moves/${mv.id}/finish`, {});
  check(fin.ok && fin.lamports === 1 * SOL, 'and the whole balance moves to the new wallet: ' + JSON.stringify(fin).slice(0, 140));

  await pool.end();
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`queued hold: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('queued hold: all checks passed');
