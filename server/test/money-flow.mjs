// Money on a real Solana runtime (LiteSVM behind a JSON-RPC endpoint, test/lib/svm-rpc.mjs): deposits signed by the
// player's wallet, the deposit watcher, withdrawals that land, land late, get lost or lose their answer, the hot
// wallet running dry, reviews, limits, sweeps to the cold wallet, the bankroll, parallel requests and the ledger.
// Every withdrawal is checked against the player's on-chain balance: paid exactly once.
import { createRequire } from 'node:module';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import { Keypair, Message, Transaction, SystemProgram, Connection } from '@solana/web3.js';
import { bootServer, apiClient, admin as adminClient, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 8000, step = 150) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return v; await sleep(step); }
}

(async () => {
  const rpc = await startSvmRpc();
  const conn = new Connection(rpc.url, 'confirmed');
  const house = Keypair.generate(), cold = Keypair.generate();
  const ADMIN = 'test-admin-token-' + 'x'.repeat(32);
  const srv = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADMIN, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(4 * SOL),
    DEPOSIT_COMMITMENT: 'finalized', DEPOSIT_WAIT_MS: '5000', WITHDRAW_WAIT_MS: '3000', WITHDRAW_REVIEW_LAMPORTS: String(2 * SOL),
    PRIORITY_FEE_MICROLAMPORTS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', DEPOSIT_SCAN_PAGE: '2', DEPOSIT_SCAN_PAGES: '3', RISK_FRACTION: '1', MAX_BET_LAMPORTS: String(10 * SOL), EASY_MAX_BET_LAMPORTS: String(0.05 * SOL) // below the bankroll's Easy limit here, so the cap shows
  });
  const A = adminClient(srv.url, ADMIN);
  const hotAddr = house.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: hotAddr, lamports: 3 * SOL } });

  // a player with a funded wallet, signed in
  async function player(lamports = 10 * SOL) {
    const kp = nacl.sign.keyPair(), c = apiClient(srv.url);
    const wallet = Keypair.fromSecretKey(kp.secretKey);
    await rpc.ctl({ airdrop: { address: wallet.publicKey.toBase58(), lamports } });
    await c.signIn(kp);
    return { c, wallet, address: wallet.publicKey.toBase58() };
  }
  // what Phantom does with the server's deposit message: sign it and send it
  async function walletDeposit(p, lamports) {
    const prep = await p.c.api('/api/deposit/prepare', { lamports });
    if (!prep.message) return { prep };
    const tx = Transaction.populate(Message.from(bs58.decode(prep.message)));
    tx.sign(p.wallet);
    const signature = await conn.sendRawTransaction(tx.serialize());
    return { prep, signature };
  }
  async function transfer(fromKp, to, lamports) {
    const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
    const tx = new Transaction({ feePayer: fromKp.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: fromKp.publicKey, toPubkey: typeof to === 'string' ? new (require('@solana/web3.js').PublicKey)(to) : to, lamports }));
    tx.sign(fromKp);
    return conn.sendRawTransaction(tx.serialize());
  }
  const bal = async (p) => (await p.c.api('/api/me')).balance;
  const wStatus = async (p, id) => ((await p.c.api('/api/me')).withdrawals || []).find((w) => w.id === id);
  const settle = async () => { await A('/reconcile', {}); };

  // ---- sign-in message names the site and the network
  const p1 = await player();
  const signin = await apiClient(srv.url).api('/api/auth/nonce', { address: p1.address });
  check(/wants you to sign in with your Solana account/.test(signin.message) && /Chain ID: localnet/.test(signin.message), 'sign-in message is SIWS-style: ' + signin.message.split('\n')[0]);

  // ---- deposit through the wallet, credited once it's final
  const d1 = await walletDeposit(p1, 2 * SOL);
  const c1 = await p1.c.api('/api/deposit/confirm', { signature: d1.signature });
  check(c1.status === 'credited' && c1.credited === 2 * SOL && c1.balance === 2 * SOL, 'deposit credited: ' + JSON.stringify([c1.status, c1.credited, c1.balance, c1.error]));
  check(rpc.balance(hotAddr) === 5 * SOL, 'the SOL is in the hot wallet: ' + rpc.balance(hotAddr) / SOL + ' cold ' + rpc.balance(cold.publicKey.toBase58()) / SOL);
  const c1b = await p1.c.api('/api/deposit/confirm', { signature: d1.signature });
  check(c1b.status === 'credited' && c1b.credited === 0 && c1b.balance === 2 * SOL, 'the same deposit again is not credited twice');
  const p2 = await player();
  const steal = await p2.c.api('/api/deposit/confirm', { signature: d1.signature });
  check(steal.status === 400 && (await bal(p2)) === 0, 'someone else can\'t claim your deposit: ' + steal.error);
  check((await p1.c.api('/api/deposit/prepare', { lamports: 1000 })).status === 400, 'deposit below the minimum refused');

  // ---- the watcher credits a transfer the client never reported, and ignores the house's own money
  const direct = await transfer(p1.wallet, hotAddr, 0.5 * SOL);
  await rpc.ctl({ airdrop: { address: cold.publicKey.toBase58(), lamports: 5 * SOL } });
  await transfer(cold, hotAddr, 1 * SOL); // a top-up from the cold wallet: not a deposit
  await sleep(200);
  await A('/watch-deposits', {});
  check((await bal(p1)) === 2.5 * SOL, 'the watcher credited a deposit the client never confirmed');
  const late = await p1.c.api('/api/deposit/confirm', { signature: direct });
  check(late.credited === 0 && (await bal(p1)) === 2.5 * SOL, 'confirming it afterwards doesn\'t credit it again');
  const stranger = Keypair.generate();
  await rpc.ctl({ airdrop: { address: stranger.publicKey.toBase58(), lamports: 2 * SOL } });
  const strangerSig = await transfer(stranger, hotAddr, 0.3 * SOL);
  await sleep(200);
  await A('/watch-deposits', {});
  const rv = await A('/reviews');
  check(rv.unmatched.length === 1 && rv.unmatched[0].from_address === stranger.publicKey.toBase58() && rv.unmatched[0].lamports === 0.3 * SOL, 'a transfer from a wallet that never signed in is kept aside for review');
  check(!rv.unmatched.some((u) => u.from_address === cold.publicKey.toBase58()), 'the cold-wallet top-up is not a deposit');
  // the stranger signs in later: the operator credits it
  const sc = apiClient(srv.url); await sc.signIn(nacl.sign.keyPair.fromSecretKey(stranger.secretKey));
  const res = await A('/unmatched/resolve', { signature: strangerSig, from: stranger.publicKey.toBase58(), action: 'credit', note: 'signed in later' });
  check(res.ok && (await sc.api('/api/me')).balance === 0.3 * SOL, 'the operator credits it once the wallet has signed in');
  // a deposit the operator has sent back can't also be credited when its wallet signs in later
  const back = Keypair.generate();
  await rpc.ctl({ airdrop: { address: back.publicKey.toBase58(), lamports: 2 * SOL } });
  const backSig = await transfer(back, hotAddr, 0.4 * SOL);
  await sleep(200);
  await A('/watch-deposits', {});
  const rf = await A('/unmatched/resolve', { signature: backSig, from: back.publicKey.toBase58(), action: 'refunded', note: 'sent back by hand' });
  const bc = apiClient(srv.url); await bc.signIn(nacl.sign.keyPair.fromSecretKey(back.secretKey));
  const bconf = await bc.api('/api/deposit/confirm', { signature: backSig });
  check(rf.ok && !bconf.credited && (await bc.api('/api/me')).balance === 0, 'a deposit already sent back isn\'t credited too: ' + JSON.stringify([bconf.status, bconf.credited, bconf.error]));

  // ---- dust from wallets that never signed in isn't listed for review (anyone could bury the queue for a fee apiece)
  const duster = Keypair.generate();
  await rpc.ctl({ airdrop: { address: duster.publicKey.toBase58(), lamports: 1 * SOL } });
  await transfer(duster, hotAddr, 1000);
  await sleep(200);
  await A('/watch-deposits', {});
  check(!(await A('/reviews')).unmatched.some((u) => u.from_address === duster.publicKey.toBase58()), 'a transfer below the minimum deposit from a wallet that never signed in is not listed for review');
  // ---- more transfers between two looks than one look reads (2 pages of 2 here): none is skipped
  const p3 = await player();
  for (let i = 0; i < 9; i++) await transfer(p3.wallet, hotAddr, 0.01 * SOL + i);
  await sleep(200);
  await A('/watch-deposits', {});
  await A('/watch-deposits', {});
  check((await bal(p3)) === 9 * 0.01 * SOL + 36, 'all nine transfers are credited although one look reads only six: ' + (await bal(p3)));
  await A('/watch-deposits', {});
  check((await bal(p3)) === 9 * 0.01 * SOL + 36, 'and none twice');

  // ---- a run on the real-chain server (bets are bank balance; nothing on chain)
  const di = 0, bet = 0.01 * SOL;
  const s = await p1.c.api('/api/run/start', { difficulty: di, lamports: bet, clientSeed: 'money1' });
  check(s.status === 200 && s.balance === 2.49 * SOL, 'a bet comes off the balance: ' + JSON.stringify([s.status, s.error]));
  {
    const def = E.generateLevel(s.levelSeed, di, 1), st = E.createState(def), bot = B.createBot('perfect', E.makeRng('m1')), taps = [0];
    let tap = true;
    while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
    const r = await p1.c.api('/api/run/level', { runId: s.runId, level: 1, taps });
    if (r.status === 'checkpoint') await p1.c.api('/api/run/cashout', { runId: s.runId });
  }
  let before = await bal(p1);

  // ---- withdrawal: lands, paid exactly once
  const w0 = rpc.balance(p1.address);
  const w1 = await p1.c.api('/api/withdraw', { lamports: 0.5 * SOL });
  check(w1.status === 'sent' && w1.signature && w1.balance === before - 0.5 * SOL, 'withdrawal sent: ' + JSON.stringify([w1.status, w1.error]));
  check(rpc.balance(p1.address) === w0 + 0.5 * SOL, 'the player\'s wallet got exactly 0.5 SOL');
  check((await p1.c.api('/api/withdraw', { lamports: 1000 })).status === 400, 'withdrawal below the minimum refused');

  // ---- the answer to the broadcast is lost, but the transaction landed: marked sent, never sent again
  let w = rpc.balance(p1.address);
  await rpc.ctl({ lose: 1 });
  const w2 = await p1.c.api('/api/withdraw', { lamports: 0.3 * SOL });
  check(w2.status === 'sent' || w2.status === 'sending', 'lost answer: the withdrawal is on its way: ' + w2.status);
  await settle();
  check((await wStatus(p1, w2.id)).status === 'sent', 'lost answer: the reconciler finds it landed');
  await rpc.ctl({ advance: 400 }); await settle(); await sleep(200); await settle();
  check((await wStatus(p1, w2.id)).status === 'sent' && rpc.balance(p1.address) === w + 0.3 * SOL, 'lost answer: paid exactly once, even after its blockhash expired');

  // ---- the network drops it: it expires, then goes out again with a new signature, paid once
  w = rpc.balance(p1.address);
  await rpc.ctl({ drop: 1 });
  const w3 = await p1.c.api('/api/withdraw', { lamports: 0.2 * SOL });
  check(w3.status === 'sending', 'dropped: still sending after the wait: ' + w3.status);
  await settle();
  check((await wStatus(p1, w3.id)).status === 'sending', 'dropped: not given up while its blockhash is still valid');
  await rpc.ctl({ advance: 400 }); await settle();
  const w3b = await waitFor(async () => { await settle(); const x = await wStatus(p1, w3.id); return x.status === 'sent' ? x : null; });
  check(w3b && w3b.signature !== w3.signature && rpc.balance(p1.address) === w + 0.2 * SOL, 'dropped: re-sent after expiry and paid exactly once');

  // ---- it lands late (after the server stopped waiting) but before expiry: sent, once
  w = rpc.balance(p1.address);
  await rpc.ctl({ hold: 1 });
  const w4 = await p1.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  await settle();
  check((await wStatus(p1, w4.id)).status === 'sending', 'late: waiting while nothing is on chain');
  await rpc.ctl({ land: true }); await sleep(150); await settle();
  check((await wStatus(p1, w4.id)).status === 'sent' && rpc.balance(p1.address) === w + 0.1 * SOL, 'late: found once it landed, paid exactly once');

  // ---- a lagging RPC node says a landed transfer doesn't exist, long after its blockhash expired: never re-signed
  w = rpc.balance(p1.address);
  await rpc.ctl({ hold: 1 });
  const w5 = await p1.c.api('/api/withdraw', { lamports: 0.1 * SOL });
  const sig5 = (await wStatus(p1, w5.id)).signature;
  await rpc.ctl({ land: true, lag: true }); // it lands, but the node answering status lookups is far behind
  await rpc.ctl({ advance: 400 });
  for (let i = 0; i < 4; i++) { await settle(); await sleep(350); }
  const w5s = await wStatus(p1, w5.id);
  check(w5.status === 'sending' && w5s.status === 'sending' && w5s.signature === sig5, 'lagging node: the transfer is not signed again: ' + [w5.status, w5s.status]);
  await rpc.ctl({ lag: false }); await settle();
  check((await wStatus(p1, w5.id)).status === 'sent' && rpc.balance(p1.address) === w + 0.1 * SOL, 'lagging node: paid exactly once');

  // ---- the hot wallet can't pay: queued, then sent once it's topped up
  const hot = rpc.balance(hotAddr);
  const rich = await player(30 * SOL);
  const big = await walletDeposit(rich, 12 * SOL); await rich.c.api('/api/deposit/confirm', { signature: big.signature });
  // move most of the hot wallet away so it can't pay (as if swept)
  const hotNow = rpc.balance(hotAddr);
  await A('/pause', { withdrawals: true });
  const wq = await rich.c.api('/api/withdraw', { lamports: 1.5 * SOL });
  check(wq.status === 'queued' && /paused/.test(wq.message), 'paused: the withdrawal is queued: ' + wq.message);
  await sleep(2100); await settle();
  check((await wStatus(rich, wq.id)).status === 'queued', 'paused: nothing goes out while paused');
  // sweep everything above what the hot wallet must keep (its target, or what's queued plus HOT_MIN) to cold
  const cold0 = rpc.balance(cold.publicKey.toBase58());
  const sw = await A('/sweep', {});
  await sleep(200); await A('/reconcile', {});
  const keep = Math.max(2 * SOL, 1.5 * SOL + 1 * SOL);
  check(sw.transfer && rpc.balance(cold.publicKey.toBase58()) > cold0 + 10 * SOL, 'sweep: the excess went to the cold wallet: ' + JSON.stringify(sw));
  check(Math.abs(rpc.balance(hotAddr) - keep) < 0.01 * SOL, `sweep: the hot wallet keeps what it needs (${rpc.balance(hotAddr) / SOL} SOL)`);
  check((await A('/sweep', {})).transfer === null, 'sweep: nothing more to sweep');
  const rw0 = rpc.balance(rich.address);
  await A('/pause', { withdrawals: false });
  await sleep(2100);
  const sentQ = await waitFor(async () => { await settle(); return (await wStatus(rich, wq.id)).status === 'sent'; }, 8000);
  check(sentQ && rpc.balance(rich.address) === rw0 + 1.5 * SOL, 'unpaused: the queued withdrawal went out once');
  // now ask for more than the hot wallet holds (but under the review size)
  const hotLeft = rpc.balance(hotAddr);
  const want = Math.min(1.9 * SOL, hotLeft + 0.5 * SOL);
  if (want > hotLeft) {
    const wl = await rich.c.api('/api/withdraw', { lamports: want });
    check(wl.status === 'queued', 'hot wallet short: queued: ' + wl.status);
    const me = await A('/overview');
    check(me.counts.w_queued >= 1, 'hot wallet short: the operator sees it queued');
    await transfer(cold, hotAddr, 2 * SOL);
    await sleep(200);
    const ok = await waitFor(async () => { await settle(); return (await wStatus(rich, wl.id)).status === 'sent'; }, 8000);
    check(ok, 'hot wallet topped up: the queued withdrawal goes out');
  } else check(false, `test setup: hot wallet ${hotLeft} too full to test a shortfall`);

  // ---- reviews: large withdrawals wait; approve sends, reject refunds
  const r0 = await bal(rich);
  const wrj = await rich.c.api('/api/withdraw', { lamports: 2 * SOL });
  check(wrj.status === 'review' && (await bal(rich)) === r0 - 2 * SOL, 'a large withdrawal waits for review (taken off the balance)');
  // one waiting for review at a time (launch prep round 86)
  const wr2 = await rich.c.api('/api/withdraw', { lamports: 2 * SOL });
  check(wr2.status === 409 && (await bal(rich)) === r0 - 2 * SOL, 'a second one that would wait is refused meanwhile, the balance untouched');
  const rej = await A(`/withdrawals/${wrj.id}/reject`, { note: 'test' });
  check(rej.ok && (await bal(rich)) === r0, 'rejected: refunded to the balance');
  const wr = await rich.c.api('/api/withdraw', { lamports: 2 * SOL });
  check(wr.status === 'review' && (await bal(rich)) === r0 - 2 * SOL, 'after it, a new large one can wait');
  const rr = await A('/reviews');
  check(rr.withdrawals.some((x) => x.id === wr.id), 'it is in the review queue');
  const rw1 = rpc.balance(rich.address);
  await transfer(cold, hotAddr, 2 * SOL); await sleep(150);
  const ap = await A(`/withdrawals/${wr.id}/approve`, {});
  check(ap.ok, 'approved');
  const apOk = await waitFor(async () => { await settle(); return (await wStatus(rich, wr.id)).status === 'sent'; });
  check(apOk && rpc.balance(rich.address) === rw1 + 2 * SOL, 'approved: sent once');
  check((await A(`/withdrawals/${wr.id}/approve`, {})).status === 400, 'approving twice is refused');

  // ---- the bankroll: max bets come from reserves (hot + cold) less everything owed
  const cfg = await p1.c.api('/api/config');
  const ov = await A('/overview');
  const free = ov.bankroll.free;
  check(ov.bankroll.reserves.cold.length === 1 && ov.bankroll.reserves.total === rpc.balance(hotAddr) + rpc.balance(cold.publicKey.toBase58()), 'reserves count the hot and cold wallets');
  check(free > 0 && ov.bankroll.owed.balances === (await bal(p1)) + (await bal(p2)) + (await bal(rich)) + (await bal(p3)) + (await sc.api('/api/me')).balance, 'owed is every player balance');
  const want1 = Math.min(10 * SOL, Math.floor(Math.floor(1 * free) / E.DIFFS[1].maxWin));
  check(Math.abs(cfg.difficulties[1].maxBet - want1) <= want1 * 0.02 + 1, `Hard's max bet follows the bankroll: ${cfg.difficulties[1].maxBet} vs ${want1}`);
  check(Math.floor(Math.floor(1 * free) / E.DIFFS[0].maxWin) > 0.05 * SOL && cfg.difficulties[0].maxBet === 0.05 * SOL, `Easy's max bet stops at EASY_MAX_BET_LAMPORTS when the bankroll would allow more: ${cfg.difficulties[0].maxBet}`);
  const easyOver = await rich.c.api('/api/run/start', { difficulty: 0, lamports: 0.05 * SOL + 1_000_000, clientSeed: 'easybig' });
  check(easyOver.status === 400 && /Maximum bet on Easy is 0\.05 SOL/.test(easyOver.error || ''), 'an Easy bet over the Easy cap is refused: ' + easyOver.error);
  const over = await rich.c.api('/api/run/start', { difficulty: 1, lamports: cfg.difficulties[1].maxBet * 3 + 1000, clientSeed: 'toobig' });
  check(over.status === 400 && /Maximum bet/.test(over.error), 'a bet whose top win is too much for the bankroll is refused: ' + over.error);

  // ---- a withdrawal that lands while the reserves reading is still cached isn't counted as house money
  // The reserves are read from the chain and kept for a few seconds. A withdrawal that lands and is marked sent in
  // that time leaves what's owed but is still in the cached reading, so without care the cover check sees its SOL twice.
  {
    const W = 0.5 * SOL, maxWin = E.DIFFS[1].maxWin;
    await rpc.ctl({ hold: 1 });
    const wl = await p1.c.api('/api/withdraw', { lamports: W });
    check(wl.status === 'sending', 'held: the withdrawal is on its way: ' + wl.status);
    const prime = await rich.c.api('/api/run/start', { difficulty: 1, lamports: 1e6 * SOL, clientSeed: 'prime1' }); // reads the reserves (W still in the hot wallet)
    check(prime.status === 400, 'reserves read while the withdrawal is in flight');
    await rpc.ctl({ land: true }); await sleep(150); await settle();
    check((await wStatus(p1, wl.id)).status === 'sent', 'the withdrawal landed and is marked sent');
    const ow = (await A('/overview')).bankroll.owed;
    const trueFree = rpc.balance(hotAddr) + rpc.balance(cold.publicKey.toBase58()) - (ow.total - (ow.sentLately || 0));
    const trueMax = Math.floor(trueFree / maxWin), bet = trueMax + Math.floor(W / maxWin / 2);
    const st = await rich.c.api('/api/run/start', { difficulty: 1, lamports: bet, clientSeed: 'stale1' });
    check(st.status === 400 && /Maximum bet/.test(st.error || ''), `a bet only the landed withdrawal's SOL would cover is refused: ${st.status} ${st.error || ''} (bet ${bet}, true max ${trueMax})`);
    if (st.status === 200) await rich.c.api('/api/run/cashout', { runId: st.runId });
  }

  // ---- parallel withdrawals can't overdraw
  const par = await player();
  const dp = await walletDeposit(par, 1 * SOL); await par.c.api('/api/deposit/confirm', { signature: dp.signature });
  await transfer(cold, hotAddr, 1 * SOL); await sleep(150);
  const many = await Promise.all(Array.from({ length: 10 }, () => par.c.api('/api/withdraw', { lamports: 0.4 * SOL })));
  const okN = many.filter((x) => x.status === 'sent' || x.status === 'sending' || x.status === 'queued').length;
  check(okN === 2 && (await bal(par)) === 0.2 * SOL, `10 parallel withdrawals of 0.4 from 1 SOL: ${okN} went through`);

  // ---- daily per-player limit sends the rest to review
  // (a second server with the limit set, on the same chain)
  const srv2 = await bootServer({
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
    ADMIN_TOKEN: ADMIN, WITHDRAW_DAY_USER_LAMPORTS: String(0.5 * SOL), KYC_WITHDRAW_LAMPORTS: String(1 * SOL), DEPOSIT_DAY_LIMIT_LAMPORTS: String(3 * SOL), LOG_LEVEL: 'warn', WATCH_DEPOSITS: '0', WITHDRAW_WAIT_MS: '2000', HOT_MAX_LAMPORTS: String(100 * SOL), HOT_TARGET_LAMPORTS: String(50 * SOL)
  });
  const q = { c: apiClient(srv2.url), wallet: null };
  const kpq = nacl.sign.keyPair(); q.wallet = Keypair.fromSecretKey(kpq.secretKey); q.address = q.wallet.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: q.address, lamports: 5 * SOL } }); await q.c.signIn(kpq);
  const dq = await walletDeposit(q, 2 * SOL); await q.c.api('/api/deposit/confirm', { signature: dq.signature });
  const q1 = await q.c.api('/api/withdraw', { lamports: 0.4 * SOL });
  const q2 = await q.c.api('/api/withdraw', { lamports: 0.4 * SOL });
  check(q1.status === 'sent' && q2.status === 'review', 'daily limit: the first goes out, the second waits for review: ' + [q1.status, q2.status]);
  // ---- the daily deposit limit: the page refuses past it; a transfer sent straight to the hot wallet is credited and the operator alerted
  check((await q.c.api('/api/deposit/prepare', { lamports: 1.5 * SOL })).status === 400, 'a deposit past the daily limit is refused on the page');
  const dqd = await transfer(q.wallet, hotAddr, 1.5 * SOL);
  const cqd = await q.c.api('/api/deposit/confirm', { signature: dqd }); await sleep(300);
  check(cqd.status === 'credited' && cqd.credited === 1.5 * SOL && /past the daily deposit limit/.test(srv2.output()), 'one sent straight past it is credited and the operator alerted: ' + JSON.stringify([cqd.status, cqd.error]));
  // ---- a manual balance change: refused past the balance with no alert; a real one is alerted after it is made, naming who made it
  {
    const A2 = adminClient(srv2.url, ADMIN), before = (await q.c.api('/api/me')).balance;
    const big = await A2('/users/' + q.address + '/adjust', { lamports: -(before + 1), note: 'test take back too much' });
    await sleep(200);
    check(big.status === 400 && (await q.c.api('/api/me')).balance === before && !/Manual balance adjustment of -/.test(srv2.output()), 'a manual change past the balance is refused, and no alert says it was made');
    const ok = await A2('/users/' + q.address + '/adjust', { lamports: 0.01 * SOL, note: 'test goodwill credit' });
    await sleep(200);
    check(ok.ok && (await q.c.api('/api/me')).balance === before + 0.01 * SOL && /Manual balance adjustment of 0\.01 SOL for \S+ by admin@/.test(srv2.output()), 'a manual change is made and alerted with who made it');
    // approving a held withdrawal sends money past the checks that held it: the owner hears about each one
    const ap2 = await A2(`/withdrawals/${q2.id}/approve`, {}); await sleep(300);
    check(ap2.ok && /Held withdrawal of 0\.4 SOL to \S+ approved by admin@/.test(srv2.output()), 'approving a held withdrawal is alerted with the amount and who approved it');
    // releasing a hold or lifting a limit opens the way to a withdrawal: alerted when there was one, quiet when not
    await A2('/users/' + q.address + '/release', {}); await sleep(200);
    check(!/Hold \(.*\) released for/.test(srv2.output()), 'releasing a player who had no hold says nothing');
    await A2('/users/' + q.address + '/hold', { reason: 'test look' });
    await A2('/users/' + q.address + '/release', {}); await sleep(200);
    check(/Hold \(test look\) released for \S+ by admin@/.test(srv2.output()), 'releasing a hold is alerted with who released it');
    await A2('/users/' + q.address + '/flag', { reason: 'test sharp' });
    await A2('/users/' + q.address + '/unflag', {}); await sleep(200);
    check(/Limit \(test sharp\) lifted for \S+ by admin@/.test(srv2.output()), 'lifting a limit is alerted with who lifted it');
    // past KYC_WITHDRAW_LAMPORTS in total, a withdrawal needs a verified identity; once verified it goes through
    const kb = (await q.c.api('/api/me')).balance, kw = await q.c.api('/api/withdraw', { lamports: 0.4 * SOL });
    check(kw.status === 403 && /verified identity/.test(kw.error || '') && (await q.c.api('/api/me')).balance === kb, 'a withdrawal past the identity limit is refused and nothing is taken: ' + JSON.stringify([kw.status, kw.error]));
    await A2('/users/' + q.address + '/kyc', { status: 'verified' }); await sleep(200);
    check(/Identity marked verified for \S+.* by admin@/.test(srv2.output()), 'marking an identity verified is alerted');
    const kv = await q.c.api('/api/withdraw', { lamports: 0.4 * SOL });
    check(kv.status !== 403 && kv.id != null, 'with the identity verified, the same withdrawal is taken: ' + JSON.stringify([kv.status, kv.error]));
  }
  srv2.kill();

  // ---- parallel withdrawals against a hot wallet that holds enough for two: two go out, the rest wait for a top-up.
  // (Each send used to read the balance on its own, so several signed and the extras failed on chain and sat stuck.)
  {
    const house3 = Keypair.generate(), hot3 = house3.publicKey.toBase58();
    const srv3 = await bootServer({
      MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house3.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
      ADMIN_TOKEN: ADMIN, HOT_MIN_LAMPORTS: String(0.1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(40 * SOL), WATCH_DEPOSITS: '0', WITHDRAW_WAIT_MS: '3000'
    });
    const A3 = adminClient(srv3.url, ADMIN);
    await rpc.ctl({ airdrop: { address: hot3, lamports: 1.2 * SOL } });
    const six = [];
    for (let i = 0; i < 6; i++) {
      const kp = nacl.sign.keyPair(), c = apiClient(srv3.url), wk = Keypair.fromSecretKey(kp.secretKey), a = wk.publicKey.toBase58();
      await rpc.ctl({ airdrop: { address: a, lamports: 0.01 * SOL } }); await c.signIn(kp);
      await A3('/users/' + a + '/adjust', { lamports: 0.5 * SOL, note: 'test credit for the parallel withdrawals' });
      six.push({ c, a });
    }
    const outs = await Promise.all(six.map((p) => p.c.api('/api/withdraw', { lamports: 0.5 * SOL })));
    // the sends go out in the background: wait until two have landed (a slow CI runner can take several seconds), then
    // a while longer, so a third that would wrongly go out has the time to (tests round 24: a fixed 1.5 s wait was flaky)
    const snap = async () => {
      const rows = [];
      for (const p of six) rows.push(...((await A3('/users/' + p.a)).withdrawals || []));
      return { paid: six.filter((p) => rpc.balance(p.a) > 0.2 * SOL).length, signed: rows.filter((w) => w.signature).length, queued: rows.filter((w) => w.status === 'queued').length };
    };
    await waitFor(async () => { const x = await snap(); return x.paid >= 2 && x.signed >= 2; }, 20000, 250);
    await sleep(4000);
    const { paid, signed, queued } = await snap();
    check(paid === 2 && signed === 2 && queued === 4, `6 parallel withdrawals of 0.5 from a 1.2 SOL hot wallet: ${paid} paid, ${signed} signed (should be 2 and 2): ` + JSON.stringify(outs.map((x) => x.status)));
    srv3.kill();
  }

  // ---- the public config (every page load asks for it) reads the house's balances. When the cached reading runs out,
  // a burst of requests used to each ask the RPC node for every balance and each sum everything owed; one reading now
  // serves them all
  {
    const house4 = Keypair.generate();
    const srv4 = await bootServer({
      MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house4.secretKey), COLD_ADDRESS: cold.publicKey.toBase58(),
      HOT_MIN_LAMPORTS: String(0.1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(40 * SOL), WATCH_DEPOSITS: '0'
    });
    await rpc.ctl({ airdrop: { address: house4.publicKey.toBase58(), lamports: 1 * SOL } });
    await fetch(srv4.url + '/api/config'); await sleep(15_500); // past both cached readings
    const before = rpc.calls.getBalance || 0;
    const burst = await Promise.all(Array.from({ length: 30 }, () => fetch(srv4.url + '/api/config').then((r) => r.status)));
    const asked = (rpc.calls.getBalance || 0) - before;
    check(burst.every((x) => x === 200) && asked <= 3, `30 config requests at once read the balances once (hot and cold: 2 lookups, 3 if the sweep looks then), not once each: ${asked} lookups`);
    srv4.kill();
  }

  // ---- the readiness probe is open to anyone, so a flood of probes can't each ask the RPC node
  {
    const h0 = rpc.calls.getBlockHeight || 0;
    const rz = await Promise.all(Array.from({ length: 200 }, () => fetch(srv.url + '/readyz').then((r) => r.status)));
    const h = (rpc.calls.getBlockHeight || 0) - h0;
    check(rz.every((x) => x === 200) && h <= 3, `200 readiness probes at once asked the RPC node ${h} times (each probe asked it before)`);
  }

  // ---- made-up deposit signatures can't flood the RPC node: each wallet waits on one deposit at a time, and one
  // signature is looked up once however many ask (before: every request asked the node every 1.5 s for the full wait)
  {
    const fakes = await Promise.all([1, 2, 3].map(() => player(0.5 * SOL)));
    const fake = () => bs58.encode(nacl.randomBytes(64)), same = fake();
    const n0 = rpc.calls.getTransaction || 0, t0 = Date.now();
    const rs = await Promise.all(fakes.flatMap((p) => [...Array.from({ length: 6 }, () => p.c.api('/api/deposit/confirm', { signature: fake() })), p.c.api('/api/deposit/confirm', { signature: same })]));
    const n = (rpc.calls.getTransaction || 0) - n0;
    check(rs.every((x) => x.status === 'pending') && n < 50, `21 confirmations of made-up deposits from 3 wallets: ${n} lookups in ${Date.now() - t0} ms (over 100 before)`);
    const dd = await walletDeposit(fakes[0], 0.1 * SOL), cd = await fakes[0].c.api('/api/deposit/confirm', { signature: dd.signature });
    check(cd.status === 'credited' && cd.credited === 0.1 * SOL, 'a real deposit afterwards is still credited: ' + JSON.stringify([cd.status, cd.error]));
  }

  // ---- the ledger matches every balance, and the books balance
  const lc = await A('/ledger-check');
  check(lc.ok, 'every balance equals the sum of its ledger: ' + JSON.stringify(lc.mismatches));
  const ov2 = await A('/overview');
  check(ov2.bankroll.free > 0 && ov2.bankroll.reserves.total >= ov2.bankroll.owed.total, 'solvent: reserves cover everything owed');

  // ---- signing out everywhere
  const tok = p1.c.token;
  await A(`/users/${p1.address}/revoke`, {});
  check((await p1.c.api('/api/me')).status === 401, 'a revoked token no longer works');
  p1.c.setToken(tok);

  rpc.close();
  await stopAll();
  console.log(failed() ? `${failed()} check(s) failed` : 'money flow: all checks passed');
  process.exitCode = failed() ? 1 : 0;
})().catch(async (e) => { console.error(e); await stopAll(); process.exitCode = 1; });
