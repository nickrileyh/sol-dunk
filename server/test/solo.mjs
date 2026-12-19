// Small credits by one admin add up. The two-person rule held back any one credit of TWO_PERSON_LAMPORTS or more, but
// one admin (or one stolen admin token) could credit 0.49 SOL again and again, alone, and withdraw it; withdrawal
// approvals under TWO_PERSON_WITHDRAW_LAMPORTS were the same. Now what each admin does alone is counted over 24 hours:
// past TWO_PERSON_DAY_LAMPORTS of credits (or TWO_PERSON_WITHDRAW_DAY_LAMPORTS of approvals), every one needs a second admin.
// Debits by hand count toward the same budget as credits (security round 711).
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const T = (c) => c.repeat(40);
const SOL = 1e9;
try {
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  const d = cfg({}).CFG;
  check(d.twoPersonDayLamports === 1 * SOL && d.twoPersonWithdrawDayLamports === 20 * SOL, 'the 24-hour limits default to 1 SOL of credits and 20 SOL of approvals');
  check(/TWO_PERSON_DAY_LAMPORTS must be a whole number/.test(cfg({ TWO_PERSON_DAY_LAMPORTS: '-1' }).errors.join(' ')), 'a negative limit is refused');

  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, TWO_PERSON_LAMPORTS: String(0.5 * SOL), TWO_PERSON_DAY_LAMPORTS: String(1 * SOL),
    TWO_PERSON_WITHDRAW_LAMPORTS: String(1 * SOL), TWO_PERSON_WITHDRAW_DAY_LAMPORTS: String(1.5 * SOL), WITHDRAW_REVIEW_LAMPORTS: String(0.1 * SOL) });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c'));
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const c = apiClient(s.url); const { address } = await c.signIn();
  const bal = async () => (await c.api('/api/me')).balance;
  const adj = (who, n, note = 'goodwill credit') => who(`/users/${address}/adjust`, { lamports: n, note });

  // ---- credits by hand
  let ok = 0;
  for (let i = 0; i < 3; i++) { const r = await adj(alice, 0.3 * SOL); if (r.ok && !r.pending) ok++; }
  check(ok === 3 && await bal() === 0.9 * SOL, 'three small credits by one admin happen at once: ' + await bal());
  const fourth = await adj(alice, 0.3 * SOL, 'one more small one');
  check(fourth.pending === true && fourth.soloUsedLamports === 0.9 * SOL && fourth.soloLimitLamports === 1 * SOL && /0.9 SOL of these alone today/.test(fourth.text) && await bal() === 0.9 * SOL,
    'the fourth would take her past 1 SOL in a day, so it waits for a second admin: ' + JSON.stringify(fourth).slice(0, 200));
  await new Promise((r) => setTimeout(r, 300));
  check(/alice has done 0.9 SOL of these alone in the last 24 hours/.test(s.output()), 'an alert names her total and the limit');
  check((await adj(alice, 0.3 * SOL, 'one more small one') ).pending === true, 'asking again doesn\'t get round it');
  const own = await alice(`/users/${address}/adjust`, { lamports: 0.3 * SOL, note: 'one more small one', approval: fourth.approval });
  check(own.status === 403 && await bal() === 0.9 * SOL, 'she can\'t confirm her own request');
  const conf = await bob(`/users/${address}/adjust`, { lamports: 0.3 * SOL, note: 'one more small one', approval: fourth.approval });
  check(conf.ok && !conf.pending && await bal() === 1.2 * SOL, 'a second admin confirms it, and it happens');
  check((await adj(bob, 0.3 * SOL)).ok && await bal() === 1.5 * SOL, 'the other admin has a count of his own');
  // taking SOL off counts toward the same budget (security round 711: a stolen admin token could otherwise empty every
  // balance alone, in a loop, and putting it back takes two admins)
  const back = await adj(alice, -0.2 * SOL, 'taking back a mistake');
  check(back.pending === true && back.soloUsedLamports === 0.9 * SOL && await bal() === 1.5 * SOL, 'taking SOL back counts toward her day too: past 1 SOL it waits: ' + JSON.stringify(back).slice(0, 160));
  check((await bob(`/users/${address}/adjust`, { lamports: -0.2 * SOL, note: 'taking back a mistake', approval: back.approval })).ok && await bal() === 1.3 * SOL, 'and a second admin confirms it');
  check((await adj(bob, -0.1 * SOL, 'a small correction')).ok && await bal() === 1.2 * SOL, 'a small correction within the day\'s budget happens at once');
  check((await adj(bob, -0.6 * SOL, 'a big correction')).pending === true && await bal() === 1.2 * SOL, 'a debit of TWO_PERSON_LAMPORTS or more needs a second admin, like a credit');
  check((await adj(alice, 2 * SOL)).pending === true, 'a big one still needs a second admin as before');

  // ---- an unmatched deposit is a credit too, and shares the count
  const c2 = apiClient(s.url); const { address: a2 } = await c2.signIn();
  await pool.query(`insert into unmatched_deposits (signature, from_address, lamports, slot) values ('sigSolo1', $1, $2, 1)`, [a2, 0.2 * SOL]);
  const um = await alice('/unmatched/resolve', { signature: 'sigSolo1', from: a2, action: 'credit' });
  check(um.pending === true && um.soloUsedLamports === 0.9 * SOL && (await c2.api('/api/me')).balance === 0, 'crediting an unmatched deposit counts toward the same limit: ' + JSON.stringify(um).slice(0, 160));
  const um2 = await bob('/unmatched/resolve', { signature: 'sigSolo1', from: a2, action: 'credit', approval: um.approval });
  check(um2.ok && (await c2.api('/api/me')).balance === 0.2 * SOL, 'and a second admin confirms it');

  // ---- the count covers the last 24 hours only
  await pool.query(`update approvals set created_at = now() - interval '25 hours' where status = 'solo' and requested_by = 'alice'`);
  check((await adj(alice, 0.3 * SOL)).ok, 'credits more than a day old no longer count');

  // ---- two at once can't both slip under
  await pool.query(`update approvals set created_at = now() - interval '25 hours' where status = 'solo'`);
  const before = await bal();
  const many = await Promise.all(Array.from({ length: 6 }, () => adj(alice, 0.3 * SOL, 'all at once')));
  const alone = many.filter((x) => x.ok && !x.pending).length, waiting = many.filter((x) => x.pending).length;
  check(alone === 3 && waiting === 3 && Math.round((await bal() - before) / 1e6) === 900, `six at once: three happen alone and three wait (${alone} / ${waiting})`);
  const solo = (await pool.query(`select count(*)::int as n from approvals where status = 'solo' and created_at > now() - interval '1 day'`)).rows[0].n;
  check(solo === 3, 'each one done alone is on record: ' + solo);

  // ---- withdrawal approvals have their own count
  const wd = async (cl) => { await cl.api('/api/dev/faucet', { lamports: 1 * SOL }); return cl.api('/api/withdraw', { lamports: 0.8 * SOL }); };
  const p1 = apiClient(s.url); await p1.signIn(); const p2 = apiClient(s.url); await p2.signIn();
  const w1 = await wd(p1), w2 = await wd(p2);
  check(w1.status === 'review' && w2.status === 'review', 'two withdrawals wait for review: ' + JSON.stringify([w1.status, w2.status]));
  const st = async (id) => (await pool.query(`select status from withdrawals where id = $1`, [id])).rows[0].status;
  const ap1 = await alice(`/withdrawals/${w1.id}/approve`, { note: 'checked' });
  check(ap1.ok && !ap1.pending && await st(w1.id) !== 'review', 'one admin approves the first alone (credits don\'t count against approvals)');
  const ap2 = await alice(`/withdrawals/${w2.id}/approve`, { note: 'checked' });
  check(ap2.pending === true && ap2.soloUsedLamports === 0.8 * SOL && ap2.soloLimitLamports === 1.5 * SOL && await st(w2.id) === 'review', 'the second would take her past 1.5 SOL of approvals, so it waits: ' + JSON.stringify(ap2).slice(0, 160));
  const ap3 = await bob(`/withdrawals/${w2.id}/approve`, { note: 'checked', approval: ap2.approval });
  check(ap3.ok && await st(w2.id) !== 'review', 'a second admin sends it');

  // ---- one stolen admin token emptying balances in a loop (security round 711): stopped at the day's budget
  await pool.query(`update approvals set created_at = now() - interval '25 hours' where status = 'solo'`);
  const vs = [];
  for (let i = 0; i < 4; i++) { const v = apiClient(s.url); const { address: va } = await v.signIn(); await v.api('/api/dev/faucet', { lamports: 0.4 * SOL }); vs.push([v, va]); }
  let taken = 0, held = 0;
  for (const [, va] of vs) { const r = await alice(`/users/${va}/adjust`, { lamports: -0.4 * SOL, note: 'emptying it' }); if (r.ok && !r.pending) taken++; else if (r.pending) held++; }
  const left = (await Promise.all(vs.map(([v]) => v.api('/api/me')))).map((m) => m.balance / SOL);
  check(taken === 2 && held === 2 && left.filter((x) => x === 0.4).length === 2, `one admin alone empties balances only up to the day's 1 SOL: ${taken} emptied, ${held} wait (${left.join(', ')})`);
  await pool.end();
  s.kill();

  // ---- with one admin there's nobody to ask, so nothing is held (and mainnet warns at start)
  const s2 = await bootServer({ ADMIN_TOKEN: T('a'), TWO_PERSON_LAMPORTS: String(0.5 * SOL), TWO_PERSON_DAY_LAMPORTS: String(1 * SOL) });
  const root = admin(s2.url, T('a'));
  const c3 = apiClient(s2.url); const { address: a3 } = await c3.signIn();
  let all = true;
  for (let i = 0; i < 5; i++) { const r = await root(`/users/${a3}/adjust`, { lamports: 0.3 * SOL, note: 'one admin only' }); all = all && r.ok && !r.pending; }
  check(all && (await c3.api('/api/me')).balance === 1.5 * SOL, 'with one admin, small credits are never held');
  s2.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`one admin alone: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('one admin alone: all checks passed');
