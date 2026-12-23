// The house losing fast in play. An exploit, a payout bug or a ring of bots that beats the game pays out as fast as it
// can play, and nothing stopped play until someone read an alert: every SOL it won was owed, and withdrawals followed.
// Now past HOUSE_LOSS_HOUR_SHARE of the reserves lost in play in an hour (or HOUSE_LOSS_DAY_SHARE in 24 hours), play
// pauses itself with an alert. Balances, deposits and withdrawals carry on; an operator looks and turns play back on,
// and what was lost before then isn't counted again. Duels and the pot (players against each other) don't count.
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const T = (c) => c.repeat(40);
const SOL = 1e9;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  const d = cfg({}).CFG;
  check(d.houseLossHourShare === 0.2 && d.houseLossDayShare === 0.35 && d.houseLossMinLamports === 1 * SOL, 'the lines default to a fifth of the reserves in an hour, 35% in a day, never under 1 SOL');
  check(/HOUSE_LOSS_HOUR_SHARE must be from 0 to 1/.test(cfg({ HOUSE_LOSS_HOUR_SHARE: '2' }).errors.join(' ')) && /HOUSE_LOSS_MIN_LAMPORTS must be a whole number/.test(cfg({ HOUSE_LOSS_MIN_LAMPORTS: '-5' }).errors.join(' ')), 'bad settings are refused');

  // reserves 20 SOL: the hour's line is 4 SOL, the day's 7 SOL
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKEN: T('a'), MOCK_RESERVE_LAMPORTS: String(20 * SOL), BOOKS_CHECK_MS: '1000' });
  const op = admin(s.url, T('a'));
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const c = apiClient(s.url); await c.signIn();
  await c.api('/api/dev/faucet', { lamports: 1 * SOL });
  let seed = 0;
  // each start from a fresh player, so no run is left open in the way
  const start = async () => { const p = apiClient(s.url); await p.signIn(); await p.api('/api/dev/faucet', { lamports: 0.1 * SOL }); return p.api('/api/run/start', { difficulty: 0, lamports: 0.005 * SOL, clientSeed: 'lossseed' + seed++ }); };
  const paid = (lamports, kind = 'payout', ago = '0 seconds', ref = 'test') => pool.query(`insert into ledger (address, delta, kind, ref, balance_after, created_at) values ('LossTestWallet', $1, $2, $4, 0, now() - $3::interval)`, [lamports, kind, ago, ref]);
  // the ledger refuses removals (migration 16, security round 624): the test's own made-up rows go as the superuser,
  // with triggers set aside for that one transaction
  const clearLoss = async () => { const k = await pool.connect(); try { await k.query('begin'); await k.query(`set local session_replication_role = replica`); await k.query(`delete from ledger where address = 'LossTestWallet'`); await k.query('commit'); } catch (e) { await k.query('rollback'); throw e; } finally { k.release(); } };
  const paused = async () => !!(await op('/overview')).pause.play;
  if (process.env.DEBUG_LOSS) setTimeout(() => console.log(s.output().slice(-3000)), 4000);
  const lines = (re) => s.output().split('\n').filter((l) => re.test(l));

  const first = await start();
  check(first.status === 200, 'play starts: ' + JSON.stringify(first).slice(0, 120));
  // a pot paid out at midnight and a duel prize are players' own money: no line for those
  await paid(30 * SOL, 'pot_win'); await paid(10 * SOL, 'duel_prize');
  await wait(2500);
  check(!(await paused()) && !lines(/house-loss|Play paused itself/).length, 'a 30 SOL pot and a 10 SOL duel prize paid out don\'t pause play');
  // half the hour's line: a warning only
  await paid(2.5 * SOL);
  await wait(2500);
  check(!(await paused()) && lines(/house is down 2\.49\d* SOL in play in the last hour, half the line where play pauses itself \(4 SOL\)/).length >= 1, 'down 2.5 SOL in an hour: a warning, and play goes on');
  // past the hour's line
  await paid(2 * SOL);
  await wait(2500);
  check(await paused(), 'down 4.5 SOL in an hour against 20 SOL of reserves: play pauses itself');
  check(lines(/Play paused itself: the house lost 4\.49\d* SOL in the last hour \(the line is 4 SOL\)/).length === 1, 'an alert says how much and where the line is: ' + lines(/paused itself/).join(' ').slice(0, 200));
  const refused = await start();
  check(refused.status === 503 && /Play is paused/.test(refused.error) && refused.code === 'paused', 'a new run is refused while it\'s paused: ' + JSON.stringify(refused).slice(0, 120));
  check((await c.api('/api/withdraw', { lamports: 0.1 * SOL })).id, 'withdrawals carry on');
  const audit = (await pool.query(`select actor, details from audit where action = 'pause.house-loss'`)).rows;
  check(audit.length === 1 && audit[0].actor === 'server' && Math.round(Number(audit[0].details.hour) / 1e8) === 45, 'the audit log records that the server paused it, and why');
  await wait(2500);
  check(lines(/Play paused itself/).length === 1, 'it alerts once, not every minute it stays paused');

  // the operator looks, then turns play back on: the loss already looked at isn't counted again
  await op('/pause', { play: false });
  await wait(2500);
  check(!(await paused()) && (await start()).status === 200, 'once an operator turns play back on, the same hour\'s loss doesn\'t pause it again');
  await paid(4.2 * SOL);
  await wait(2500);
  check(await paused(), 'a fresh loss past the line after that pauses it again');
  await op('/pause', { play: false });

  // the day's line: losses spread over the day
  await clearLoss();
  await pool.query(`update settings set value = '{"at": 0}'::jsonb where key = 'houseLossFrom'`);
  await paid(3 * SOL, 'payout', '3 hours'); await paid(3 * SOL, 'mission', '9 hours'); await paid(1.5 * SOL, 'special_prize', '20 hours');
  await wait(2500);
  check(await paused() && lines(/7\.4\d* SOL in the last 24 hours \(the line is 7 SOL\)/).length === 1, 'down 7.5 SOL over the day, none of it this hour: play pauses (rewards and specials count)');
  await op('/pause', { play: false });

  // runs kept open past the hour (security round 499): every cleared level is a checkpoint, held up to 10 minutes, so one
  // run can last over an hour. Ten 0.5 SOL runs staked 65 minutes ago and cashed out now for their stakes lost the house
  // nothing, but the hour saw only the payouts: 5 SOL, past the 4 SOL line
  await clearLoss();
  await pool.query(`update settings set value = '{"at": 0}'::jsonb where key = 'houseLossFrom'`);
  for (let i = 0; i < 10; i++) { await paid(-0.5 * SOL, 'bet', '65 minutes', 'long-' + i); await paid(0.5 * SOL, 'payout', '0 seconds', 'long-' + i); }
  await wait(2500);
  check(!(await paused()), 'runs staked over an hour ago and cashed out now for their stakes are no loss, and play goes on');
  // a run that really won does count: staked 65 minutes ago, paid 4.5 times its stake now
  await paid(-1 * SOL, 'bet', '65 minutes', 'won-1'); await paid(5.5 * SOL, 'payout', '0 seconds', 'won-1');
  await wait(2500);
  check(await paused(), 'a long run that wins 4.5 SOL past its stake still pauses it');
  await op('/pause', { play: false });
  await pool.end();
  s.kill();

  // with two admins, turning back on play that paused itself takes both (security round 742): turning it on starts the
  // loss count afresh, so one stolen admin token with a bot that beats the game could otherwise let the house lose a
  // fifth of its reserves again each time it tripped. An admin's own pause is lifted alone, as before.
  { const s3 = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `ann=${T('e')},ben=${T('f')}`, MOCK_RESERVE_LAMPORTS: String(20 * SOL), BOOKS_CHECK_MS: '1000' });
    const ann = admin(s3.url, T('e')), ben = admin(s3.url, T('f'));
    const p3 = new pg.Pool({ connectionString: s3.dbUrl }); p3.on('error', () => {});
    const on = async () => !!(await ann('/overview')).pause.play;
    await p3.query(`insert into ledger (address, delta, kind, ref, balance_after) values ('LossTestWallet', $1, 'payout', 't', 0)`, [4.5 * SOL]);
    await wait(2500);
    check(await on(), 'two admins: the loss pauses play by itself');
    const ask = await ann('/pause', { play: false });
    check(ask.pending === true && await on(), 'one admin alone can\'t turn it back on: it\'s a request: ' + JSON.stringify(ask).slice(0, 120));
    check((await ann('/pause', { play: false, approval: ask.approval })).status === 403, 'and can\'t confirm their own request');
    const ok = await ben('/pause', { play: false, approval: ask.approval });
    check(ok.pause && ok.pause.play === false && !ok.pause.playWhy && !(await on()), 'a second admin confirms it and play is back on');
    check((await ann('/pause', { play: true })).pause.play === true && (await ann('/pause', { play: false })).pause.play === false, 'an admin\'s own pause is lifted alone');
    // but lifting it doesn't start the loss count afresh (security round 761): one admin pausing and resuming alone every
    // so often would otherwise keep the count from ever reaching the line
    await p3.query(`insert into ledger (address, delta, kind, ref, balance_after) values ('LossTestWallet', $1, 'payout', 't2', 0)`, [3 * SOL]);
    await wait(2500);
    check(!(await on()), '3 SOL lost since play came back: under the 4 SOL line');
    await ann('/pause', { play: true }); await ann('/pause', { play: false });
    await p3.query(`insert into ledger (address, delta, kind, ref, balance_after) values ('LossTestWallet', $1, 'payout', 't3', 0)`, [1.5 * SOL]);
    await wait(2500);
    check(await on(), 'an admin\'s own pause and resume in between doesn\'t hide the first 3 SOL: 4.5 SOL pauses it');
    await p3.end(); s3.kill(); }

  // the line is a share of the house's own SOL, not of players' balances beside it (security round 763): with 1,000 SOL
  // of players' balances in the hot wallet and 20 SOL of the house's own, the hour's line was 204 SOL
  { const s4 = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKEN: T('g'), MOCK_RESERVE_LAMPORTS: String(1020 * SOL), BOOKS_CHECK_MS: '1000' });
    const op4 = admin(s4.url, T('g')), p4 = new pg.Pool({ connectionString: s4.dbUrl }); p4.on('error', () => {});
    for (let i = 0; i < 10; i++) { const w = apiClient(s4.url); await w.signIn(); await w.api('/api/dev/faucet', { lamports: 100 * SOL }); }
    await p4.query(`insert into ledger (address, delta, kind, ref, balance_after) values ('LossTestWallet', $1, 'payout', 't', 0)`, [3 * SOL]);
    await wait(2500);
    check(!(await op4('/overview')).pause.play, 'players hold 1,000 SOL beside the house\'s 20: 3 SOL lost doesn\'t pause play');
    await p4.query(`insert into ledger (address, delta, kind, ref, balance_after) values ('LossTestWallet', $1, 'payout', 't2', 0)`, [2.5 * SOL]);
    await wait(2500);
    check((await op4('/overview')).pause.play && /Play paused itself: the house lost 5\.5\d* SOL in the last hour \(the line is 5\.1\d* SOL\), against 25\.5\d* SOL of the house's own/.test(s4.output()), '5.5 SOL lost, past a fifth of the house\'s own 20 SOL: play pauses, though the reserves are 1,020 SOL: ' + s4.output().split('\n').filter((l) => /paused itself/.test(l)).join(' ').slice(0, 200));
    await p4.end(); s4.kill(); }

  // off, and a small bankroll
  const s2 = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKEN: T('a'), MOCK_RESERVE_LAMPORTS: String(2 * SOL), BOOKS_CHECK_MS: '1000', HOUSE_LOSS_DAY_SHARE: '0' });
  const op2 = admin(s2.url, T('a'));
  const p2 = new pg.Pool({ connectionString: s2.dbUrl }); p2.on('error', () => {});
  await p2.query(`insert into ledger (address, delta, kind, ref, balance_after) values ('LossTestWallet', $1, 'payout', 't', 0)`, [0.8 * SOL]);
  await wait(2500);
  check(!(await op2('/overview')).pause.play, 'with 2 SOL of reserves, 0.8 SOL lost doesn\'t pause it: the line is never under 1 SOL');
  await p2.query(`insert into ledger (address, delta, kind, ref, balance_after, created_at) values ('LossTestWallet', $1, 'payout', 't', 0, now() - interval '5 hours')`, [5 * SOL]);
  await wait(2500);
  check(!(await op2('/overview')).pause.play, 'with the day\'s line set to 0, losses earlier in the day don\'t pause it');
  await p2.end();
  s2.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
await stopAll();
if (failed()) { console.log(`house losing fast: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('house losing fast: all checks passed');
