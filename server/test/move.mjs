// Moving a player's balance to a new wallet. A player who loses their wallet, or whose key is stolen, had no way to
// get their balance back but a one-person `adjust` with no wait: a request made on a false story (someone posing as
// the player) moved the money at once, and the old wallet could go on spending in the meantime. Now a move takes two
// admins and then a wait (MOVE_WAIT_HOURS): it signs the old wallet out everywhere, a "lost" wallet that signs in
// during the wait cancels it, a "stolen" one can't sign in at all, and finishing it moves the whole balance with a
// ledger line each side, carries a limit, a hold or a closure over and closes the old account for good. SOL that
// arrives later from a moved wallet is set aside, never credited to the old account.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import pg from 'pg';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const T = (c) => c.repeat(40);
const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const cli = (url, token, ...args) => { try { return execFileSync('node', [path.join(here, '../scripts/admin.mjs'), ...args], { env: { ...process.env, ADMIN_URL: url, ADMIN_TOKEN: token } }).toString(); } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } };
const servers = [];
let rpc = null;
try {
  // ---- the setting
  const cfg = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(cfg({}).CFG.moveWaitHours === 72, 'a move waits 72 hours by default');
  check(/MOVE_WAIT_HOURS/.test(cfg({ MOVE_WAIT_HOURS: '-1' }).errors.join(' ')), 'a negative wait is refused');
  check(/MOVE_WAIT_HOURS/.test(loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example', MOVE_WAIT_HOURS: '2' }).errors.join(' ')), 'on mainnet a wait under a day is refused');

  // ---- two admins, the mock chain
  const s = await bootServer({ LOG_LEVEL: 'warn', ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, SUPPORT_TOKENS: `sam=${T('d')}` });
  const alice = admin(s.url, T('b')), bob = admin(s.url, T('c')), sam = admin(s.url, T('d'));
  const pool = new pg.Pool({ connectionString: s.dbUrl }); pool.on('error', () => {});
  const player = async (sol) => { const c = apiClient(s.url); const kp = nacl.sign.keyPair(); const { address } = await c.signIn(kp); if (sol) await c.api('/api/dev/faucet', { lamports: sol * SOL }); return { c, kp, address, bal: async () => Number((await pool.query(`select balance from users where address = $1`, [address])).rows[0].balance) }; };
  const old = await player(1), neu = await player(0.1);
  const stranger = bs58.encode(nacl.sign.keyPair().publicKey);
  const ask = (by, body, from = old.address) => by(`/users/${from}/move`, body);

  check(/hasn’t signed in yet/.test((await ask(alice, { to: stranger, mode: 'stolen', note: 'passport and old deposits checked' })).error), 'the new wallet must have signed in, so it is the player\'s');
  check(/same wallet/.test((await ask(alice, { to: old.address, mode: 'stolen', note: 'passport and old deposits checked' })).error), 'not the same wallet');
  check(/mode must be/.test((await ask(alice, { to: neu.address, mode: 'gone', note: 'passport and old deposits checked' })).error), 'the mode is lost or stolen');
  check(/how the player proved/.test((await ask(alice, { to: neu.address, mode: 'stolen', note: 'ok' })).error), 'a note on how the player proved who they are is needed');
  check((await ask(sam, { to: neu.address, mode: 'stolen', note: 'passport and old deposits checked' })).status === 403, 'a support token can\'t start one');

  // a run in play on the old account, and a limit on it
  const run = await old.c.api('/api/run/start', { difficulty: 0, lamports: 0.02 * SOL, clientSeed: 'moveseed0' });
  check(run.status === 200, 'the old wallet has a run in play: ' + JSON.stringify(run).slice(0, 120));
  check((await alice(`/users/${old.address}/flag`, { reason: 'beats the house' })).ok, 'and a limit');
  const before = await old.bal();

  // ---- stolen: two admins
  const req = await ask(alice, { to: neu.address, mode: 'stolen', note: 'passport and old deposits checked' });
  check(req.pending === true && req.approval > 0, 'one admin only asks, even with no SOL named: ' + JSON.stringify(req).slice(0, 160));
  check((await old.c.api('/api/me')).status === 200, 'and nothing has changed yet');
  const self = await ask(alice, { to: neu.address, mode: 'stolen', note: 'passport and old deposits checked', approval: req.approval });
  check(self.status === 403, 'the one who asked can\'t confirm it');
  check(/was for something else/.test((await ask(bob, { to: neu.address, mode: 'lost', note: 'passport and old deposits checked', approval: req.approval })).error), 'a confirmation for another mode is refused');
  const conf = cli(s.url, T('c'), 'confirm', String(req.approval));
  check(/confirming #\d+: wallet.move/.test(conf), 'a second admin confirms it from the command line: ' + conf.split('\n')[0]);
  const waiting = (await bob('/moves')).moves;
  check(waiting.length === 1 && waiting[0].mode === 'stolen' && waiting[0].from === old.address && waiting[0].to === neu.address && waiting[0].notBefore > Date.now() + 71 * 3_600_000, 'the move waits 72 hours: ' + JSON.stringify(waiting[0]).slice(0, 200));
  const id = waiting[0].id;
  check((await bob('/overview')).counts.moves === 1, 'the overview counts it');
  check(/1 balance move/.test(cli(s.url, T('c'), 'overview')) && /finish from/.test(cli(s.url, T('c'), 'moves')), 'and the command line shows it');
  await sleep(300);
  check(/was started \(stolen wallet\)/.test(s.output()) && /can’t sign in from now on/.test(s.output()), 'an alert says a move started and how to stop it');
  check((await old.c.api('/api/me')).status === 401, 'the old wallet is signed out everywhere');
  const back = apiClient(s.url), again = await back.signIn(old.kp).catch((e) => ({ error: String(e) }));
  const tried = await back.api('/api/me');
  check(tried.status === 401 && !!again, 'a stolen wallet can\'t sign in during the wait');
  await sleep(300);
  check(/tried to sign in, but its balance is being moved/.test(s.output()), 'and the attempt raises an alert');
  check(/already waiting/.test((await ask(alice, { to: neu.address, mode: 'lost', note: 'passport and old deposits checked' })).error), 'one move at a time for a wallet');

  const early = await alice(`/moves/${id}/finish`, {});
  check(early.status === 400 && /wait isn’t over/.test(early.error) && await old.bal() === before, 'it can\'t be finished before the wait is over: ' + early.error);
  await pool.query(`update wallet_moves set not_before = now() - interval '1 minute' where id = $1`, [id]);
  const busy = await alice(`/moves/${id}/finish`, {});
  check(busy.status === 400 && /run in play/.test(busy.error), 'nor while the old account has a run in play: ' + busy.error);
  await pool.query(`update runs set status = 'lost' where address = $1 and status in ('playing', 'checkpoint')`, [old.address]);
  const nBefore = await neu.bal(), moving = await old.bal();
  const done = await alice(`/moves/${id}/finish`, {});
  check(done.ok && done.lamports === moving && moving > 0.9 * SOL, 'once it is over, it finishes: ' + JSON.stringify(done).slice(0, 160));
  check(await old.bal() === 0 && await neu.bal() === nBefore + moving, 'the whole balance moved');
  const lines = (await pool.query(`select address, delta, kind from ledger where ref = $1 order by id`, [id])).rows.map((r) => r.kind + ':' + Number(r.delta));
  check(lines.join() === `move-out:${-moving},move-in:${moving}`, 'with a ledger line each side: ' + lines.join());
  const nu = (await pool.query(`select flagged, doc from users where address = $1`, [neu.address])).rows[0];
  check(nu.flagged && /moved from/.test(nu.flagged.reason), 'the limit came along to the new wallet: ' + JSON.stringify(nu.flagged));
  const ou = (await pool.query(`select doc from users where address = $1`, [old.address])).rows[0].doc;
  check(ou.closed && ou.closed.until == null && ou.moved && ou.moved.to === neu.address && !ou.moving, 'the old account is closed for good');
  check(/is done/.test((await alice(`/moves/${id}/finish`, {})).error), 'a move finishes once');
  check((await alice('/ledger-check')).ok, 'the ledger still adds up');
  const after = apiClient(s.url); await after.signIn(old.kp).catch(() => {});
  check((await after.api('/api/me')).status === 401, 'and the stolen wallet can\'t sign in after it either');
  const trail = (await pool.query(`select split_part(actor, '@', 1) || ':' || action as a from audit where action like 'move.%' or action = 'user.move' or (action like 'approval.%' and target = $1) order by id`, [String(req.approval)])).rows.map((r) => r.a);
  check(trail.join() === 'alice:approval.request,bob:approval.confirm,bob:user.move,alice:move.finish', 'the audit log has who asked, who confirmed and who finished: ' + trail.join());

  // ---- lost: the old wallet signs in during the wait, so it isn't lost
  const lostOld = await player(0.5), lostNew = await player(0);
  const r2 = await ask(alice, { to: lostNew.address, mode: 'lost', note: 'selfie with ID, old deposit amounts' }, lostOld.address);
  check((await ask(bob, { to: lostNew.address, mode: 'lost', note: 'selfie with ID, old deposit amounts', approval: r2.approval }, lostOld.address)).ok, 'a second admin confirms a lost-wallet move');
  check((await lostOld.c.api('/api/me')).status === 401, 'it signs the old wallet out');
  const back2 = apiClient(s.url); await back2.signIn(lostOld.kp);
  check((await back2.api('/api/me')).status === 200, 'a "lost" wallet can still sign in');
  const l2 = (await bob('/moves?all=1')).moves.find((m) => m.from === lostOld.address);
  check(l2 && l2.status === 'cancelled' && /signed in/.test(l2.reason), 'and that cancels the move: ' + JSON.stringify(l2).slice(0, 160));
  await sleep(300);
  check(/someone tried to take this balance/.test(s.output()), 'with an alert');
  check(await lostNew.bal() === 0 && await lostOld.bal() === 0.5 * SOL, 'nothing moved');

  // ---- cancelled by an admin, from the command line
  const r3 = await ask(alice, { to: lostNew.address, mode: 'lost', note: 'selfie with ID, old deposit amounts' }, lostOld.address);
  await ask(bob, { to: lostNew.address, mode: 'lost', note: 'selfie with ID, old deposit amounts', approval: r3.approval }, lostOld.address);
  const id3 = (await bob('/moves')).moves[0].id;
  check(/"ok": true/.test(cli(s.url, T('b'), 'moves', 'cancel', id3, 'the player called back')), 'an admin can cancel a waiting move');
  await pool.query(`update wallet_moves set not_before = now() - interval '1 minute' where id = $1`, [id3]);
  check(/is cancelled/.test((await alice(`/moves/${id3}/finish`, {})).error), 'and a cancelled move can\'t be finished');
  const oc = (await pool.query(`select doc from users where address = $1`, [lostOld.address])).rows[0].doc;
  check(!oc.moving, 'the old account is free again');
  const r4 = cli(s.url, T('b'), 'move', lostOld.address, stranger, 'lost', 'selfie with ID, old deposit amounts');
  check(/hasn’t signed in yet/.test(r4), 'the command line starts one too: ' + r4.trim().slice(0, 120));
  s.kill();

  // ---- on the chain: SOL from a wallet whose balance was moved is set aside, not credited to the old account
  const got = [];
  const hook = http.createServer((q, res) => { let b = ''; q.on('data', (d) => { b += d; }); q.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  rpc = await startSvmRpc();
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  const ADM = T('e');
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), ADMIN_TOKEN: ADM, DEV_ENDPOINTS: '1',
    HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL), TOKEN_SCAN_MS: '0', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` });
  const A = admin(srv.url, ADM);
  const p2 = new pg.Pool({ connectionString: srv.dbUrl }); p2.on('error', () => {});
  const okp = nacl.sign.keyPair(), oc2 = apiClient(srv.url); const { address: O } = await oc2.signIn(okp);
  const ncl = apiClient(srv.url); const { address: N } = await ncl.signIn();
  const m = await A(`/users/${O}/move`, { to: N, mode: 'stolen', note: 'passport and old deposits checked' });
  check(m.ok && m.move && m.move.id, 'with one admin, a move starts on one word (and still waits): ' + JSON.stringify(m).slice(0, 120));
  await p2.query(`update wallet_moves set not_before = now() - interval '1 minute' where id = $1`, [m.move.id]);
  check((await A(`/moves/${m.move.id}/finish`, {})).ok, 'and finishes after the wait');
  const thief = Keypair.fromSecretKey(okp.secretKey);
  await rpc.ctl({ airdrop: { address: O, lamports: 2 * SOL } });
  const { blockhash, lastValidBlockHeight } = rpc.blockhash();
  const tx = new Transaction({ feePayer: thief.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: thief.publicKey, toPubkey: house.publicKey, lamports: 0.3 * SOL }));
  tx.sign(thief);
  const sig = await rpc.sendRaw(tx.serialize());
  await A('/watch-deposits', {});
  const um = await until(async () => (await p2.query(`select status, note from unmatched_deposits where signature = $1`, [sig])).rows[0]);
  const row = (await p2.query(`select status, note from unmatched_deposits where signature = $1`, [sig])).rows[0];
  check(um && row.status === 'open' && /balance was moved to/.test(row.note), 'SOL from the moved wallet is set aside: ' + JSON.stringify(row));
  const bal = async (a) => Number((await p2.query(`select balance from users where address = $1`, [a])).rows[0].balance);
  check(await bal(O) === 0 && await bal(N) === 0, 'and credited to no one');
  check((await p2.query(`select count(*)::int as n from reviews where kind = 'moved_wallet_deposit' and ref = $1`, [sig])).rows[0].n === 1, 'it is listed for review');
  check(await until(async () => got.some((g) => /a wallet whose balance was moved/.test(g) && /may be the thief/.test(g))), 'with an alert that says it may be the thief\'s');
  const cr = await A('/unmatched/resolve', { signature: sig, from: O, action: 'credit', note: 'x' });
  check(cr.status === 400 && /was moved to/.test(cr.error) && await bal(O) === 0, 'and it can\'t be credited back to the old account: ' + cr.error);
  await oc2.api('/api/deposit/confirm', { signature: sig });
  check(await bal(O) === 0, 'not from the page either');
  // ---- round 69: SOL from the old wallet while its move is still waiting
  const send = async (kp, lamports) => {
    const k = Keypair.fromSecretKey(kp.secretKey);
    await rpc.ctl({ airdrop: { address: k.publicKey.toBase58(), lamports: 1 * SOL } });
    const bh = rpc.blockhash();
    const x = new Transaction({ feePayer: k.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: k.publicKey, toPubkey: house.publicKey, lamports }));
    x.sign(k);
    const g = await rpc.sendRaw(x.serialize());
    await A('/watch-deposits', {});
    return g;
  };
  const moveRow = async (id) => (await p2.query(`select status, reason from wallet_moves where id = $1`, [id])).rows[0];
  // stolen: set aside, and it doesn't go with the move (it may be the thief's, or the real owner's if the report was false)
  const skp = nacl.sign.keyPair(), sc = apiClient(srv.url); const { address: S } = await sc.signIn(skp);
  const { address: SN } = await apiClient(srv.url).signIn();
  const sm = await A(`/users/${S}/move`, { to: SN, mode: 'stolen', note: 'passport and old deposits checked' });
  const ssig = await send(skp, 0.3 * SOL);
  await until(async () => (await p2.query(`select 1 from unmatched_deposits where signature = $1`, [ssig])).rows[0]);
  const srow = (await p2.query(`select status, note from unmatched_deposits where signature = $1`, [ssig])).rows[0];
  check(srow && srow.status === 'open' && /reported stolen/.test(srow.note) && await bal(S) === 0, 'SOL from a wallet reported stolen, while its move waits, is set aside: ' + JSON.stringify(srow) + ' ' + await bal(S));
  check(await until(async () => got.some((g) => /reported stolen whose balance is waiting to be moved/.test(g) && /stolen report may be false/.test(g))), 'with an alert to check with the player before finishing');
  // crediting it now would send it with the move before anyone has decided whose it is
  const sEarly = await A('/unmatched/resolve', { signature: ssig, from: S, action: 'credit' });
  check(/move of this wallet’s balance .* is waiting: finish or cancel it first/.test(sEarly.error || '') && await bal(S) === 0, 'it can\'t be credited while the move waits: ' + JSON.stringify(sEarly).slice(0, 160));
  // nor can SOL sent from somewhere else (an exchange) be credited to the account while its move waits
  const xkp = nacl.sign.keyPair(), xsig = await send(xkp, 0.1 * SOL), X = Keypair.fromSecretKey(xkp.secretKey).publicKey.toBase58();
  await until(async () => (await p2.query(`select 1 from unmatched_deposits where signature = $1`, [xsig])).rows[0]);
  const early2 = await A('/unmatched/resolve', { signature: xsig, from: X, action: 'credit-to', to: S, note: 'exchange withdrawal record seen' });
  check(/move of that wallet’s balance .* is waiting/.test(early2.error || '') && await bal(S) === 0, 'nor credited to it from another sender: ' + JSON.stringify(early2).slice(0, 160));
  await p2.query(`update wallet_moves set not_before = now() - interval '1 minute' where id = $1`, [sm.move.id]);
  const sf = await A(`/moves/${sm.move.id}/finish`, {});
  check(sf.ok && sf.lamports === 0 && await bal(SN) === 0, 'and it doesn\'t go to the new wallet with the move: ' + JSON.stringify(sf).slice(0, 120));
  // lost: a wallet that sends SOL isn't lost, so the move is called off, like a sign-in, and the deposit is credited
  const lkp = nacl.sign.keyPair(), lc = apiClient(srv.url); const { address: L } = await lc.signIn(lkp);
  const { address: LN } = await apiClient(srv.url).signIn();
  const lm = await A(`/users/${L}/move`, { to: LN, mode: 'lost', note: 'selfie with ID, old deposit amounts' });
  const lsig = await send(lkp, 0.2 * SOL);
  await until(async () => (await moveRow(lm.move.id)).status === 'cancelled');
  const lr = await moveRow(lm.move.id);
  check(lr.status === 'cancelled' && /sent a deposit/.test(lr.reason), 'a "lost" wallet that sends SOL cancels its move: ' + JSON.stringify(lr));
  check(await until(async () => await bal(L) === 0.2 * SOL) && await bal(LN) === 0, 'and the deposit is credited to it as usual');
  check(await until(async () => got.some((g) => /"lost" wallet sent a deposit/.test(g))), 'the operator is told: ' + lsig.slice(0, 8));
  await p2.end(); await pool.end();
  srv.kill();
} finally {
  for (const x of servers) x.close();
  if (rpc) await rpc.close();
  await stopAll();
}
console.log(failed() ? `move: ${failed()} FAILED` : 'move: all checks passed');
process.exit(failed() ? 1 : 0);
