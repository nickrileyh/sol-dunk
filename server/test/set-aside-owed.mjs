// SOL set aside for support counts as owed, not as the house's bankroll (launch prep round 83). SOL that reaches the
// hot wallet from a wallet that never signed in, a blocked wallet, a moved or stolen wallet's sender, or a transfer the
// server can't explain is set aside for a person to settle: credited to its owner later, or sent back. It was in the
// reserves reading but not in what's owed, so it counted as free bankroll: the largest bet and the cover check grew with
// strangers' SOL, and a house short by exactly that much read as solvent (the solvency alert stayed quiet). Now it is
// owed until support settles it; SOL set aside at a retired hot wallet (not in the reserves reading) isn't counted.
// And the operator's overview and the books check read the reserves afresh, not from a reading up to 15 s old.
// On LiteSVM behind test/lib/svm-rpc.mjs.
import bs58 from 'bs58';
import pg from 'pg';
import { Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(150); } return false; };
const T = (c) => c.repeat(40);
let rpc = null, pool = null;
try {
  rpc = await startSvmRpc();
  const house = Keypair.generate(), H = house.publicKey.toBase58();
  const old = Keypair.generate(), O = old.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: H, lamports: 10 * SOL } });
  await rpc.ctl({ airdrop: { address: O, lamports: 1 * SOL } });
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey), DEV_ENDPOINTS: '1',
    ADMIN_TOKENS: `alice=${T('b')},bob=${T('c')}`, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(50 * SOL),
    RETIRED_HOUSE_ADDRESSES: O, METRICS_TOKEN: 'metrics-' + 'm'.repeat(40), TOKEN_SCAN_MS: '0', WATCH_DEPOSITS: '0', DEPOSIT_WAIT_MS: '2000', LOG_LEVEL: 'warn' });
  const alice = admin(srv.url, T('b'));
  pool = new pg.Pool({ connectionString: srv.dbUrl }); pool.on('error', () => {});
  const status = async (sig, from) => ((await pool.query(`select status from unmatched_deposits where signature = $1 and from_address = $2`, [sig, from])).rows[0] || {}).status;
  const send = async (from, to, lamports) => {
    const { blockhash, lastValidBlockHeight } = rpc.blockhash();
    const tx = new Transaction({ feePayer: from.publicKey, blockhash, lastValidBlockHeight }).add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports }));
    tx.sign(from);
    return rpc.sendRaw(tx.serialize());
  };
  const view = async () => (await alice('/overview')).bankroll;

  const b0 = await view();
  check(b0 && b0.reserves && b0.reserves.total >= 10 * SOL - 1e6, 'the overview reads the reserves: ' + JSON.stringify(b0 && b0.reserves).slice(0, 120));

  // ---- a stranger sends 3 SOL: set aside, and owed until support settles it
  const stranger = Keypair.generate(), S = stranger.publicKey.toBase58();
  await rpc.ctl({ airdrop: { address: S, lamports: 5 * SOL } });
  const sig = await send(stranger, house.publicKey, 3 * SOL);
  await alice('/watch-deposits', {});
  check(await until(async () => await status(sig, S) === 'open'), 'SOL from a wallet that never signed in is set aside');
  const b1 = await view();
  check(b1.reserves.total >= b0.reserves.total + 3 * SOL - 1e6, 'the operator\'s overview reads the reserves afresh, with the 3 SOL in them: ' + (b1.reserves.total - b0.reserves.total) / SOL);
  check(Number(b1.owed.setAside) === 3 * SOL, 'the set-aside SOL is owed: ' + JSON.stringify(b1.owed).slice(0, 200));
  check(Math.abs(b1.free - b0.free) < 0.01 * SOL, 'so a stranger\'s SOL doesn\'t raise the free bankroll that bets are sized from: ' + (b1.free - b0.free) / SOL + ' SOL more');
  const cfg = await (await fetch(srv.url + '/api/config')).json();
  check(Array.isArray(cfg.difficulties), 'the public config still answers');
  const m = await (await fetch(srv.url + '/metrics', { headers: { authorization: 'Bearer metrics-' + 'm'.repeat(40) } })).text();
  check(/soldunk_owed_lamports\{part="setAside"\} 3000000000/.test(m), 'the metrics show it as its own part of what is owed: ' + (m.match(/soldunk_owed_lamports\{part="setAside"\}[^\n]*/) || ['none'])[0]);

  // ---- SOL sent to a retired hot wallet isn't in the reserves reading, so it isn't counted as owed either
  const sig2 = await send(stranger, old.publicKey, 1 * SOL);
  await alice('/watch-deposits', {});
  check(await until(async () => await status(sig2, S) === 'open'), 'SOL sent to the retired hot wallet is set aside too');
  const b2 = await view();
  check(Number(b2.owed.setAside) === 3 * SOL, 'but it isn\'t owed out of the reserves, which don\'t hold it: ' + Number(b2.owed.setAside) / SOL);

  // ---- once support sends it back (refunded), it is no longer owed
  const r = await alice('/unmatched/resolve', { signature: sig, from: S, action: 'refunded', note: 'sent back to the sender by hand' });
  check(r.ok === true, 'support marks it sent back: ' + JSON.stringify(r).slice(0, 120));
  const b3 = await view();
  check(Number(b3.owed.setAside) === 0, 'and it leaves what is owed: ' + Number(b3.owed.setAside) / SOL);
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
if (pool) await pool.end().catch(() => {});
if (rpc) rpc.close();
await stopAll();
console.log(failed() ? 'set-aside SOL is owed: FAILED' : 'set-aside SOL is owed: all checks passed');
process.exit(failed() ? 1 : 0);
