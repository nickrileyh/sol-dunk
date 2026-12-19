// The cold wallet address is pinned: a COLD_ADDRESS changed in the .env (a typo, or someone with access to the host)
// isn't sent to, or counted in the bankroll, until it is confirmed through the operator API, by a second admin when
// there are two. On LiteSVM, the real Solana runtime behind test/lib/svm-rpc.mjs.
import http from 'node:http';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { loadConfig } from '../lib/config.mjs';

const SOL = 1e9, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T = (c) => c.repeat(40);
const servers = [];
let rpc = null;
try {
  // ---- settings: an address with a character missing or added is refused before anything is sent to it
  // a 44-character one: a 43-character address with one more letter can itself be 32 bytes, a real address (a flaky check)
  let good; do good = Keypair.generate().publicKey.toBase58(); while (good.length !== 44);
  check(!loadConfig({ COLD_ADDRESS: good }).errors.some((e) => /COLD_ADDRESS/.test(e)), 'a real address is taken');
  check(!loadConfig({ COLD_ADDRESS: '11111111111111111111111111111111' }).errors.some((e) => /COLD_ADDRESS/.test(e)), 'an address off the curve (a multisig vault) is taken');
  check(loadConfig({ COLD_ADDRESS: good.slice(0, -4) }).errors.some((e) => /COLD_ADDRESS: .* is not a Solana address/.test(e)), 'one cut short is refused');
  check(loadConfig({ COLD_ADDRESS: good + 'z' }).errors.some((e) => /COLD_ADDRESS: .* is not a Solana address/.test(e)), 'one with a character added is refused');
  check(loadConfig({ COLD_ADDRESS: good.replace(/.$/, '0') }).errors.some((e) => /COLD_ADDRESS/.test(e)), 'one with a character that is not base58 is refused');

  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { try { got.push(JSON.parse(b).text); } catch { got.push(b); } res.end('ok'); }); });
  servers.push(hook);
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));

  rpc = await startSvmRpc();
  const house = Keypair.generate(), vault = Keypair.generate(), other = Keypair.generate();
  const V = vault.publicKey.toBase58(), O = other.publicKey.toBase58(), H = house.publicKey.toBase58();
  const base = {
    MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: rpc.url, HOUSE_SECRET: bs58.encode(house.secretKey),
    ADMIN_TOKENS: `alice=${T('a')},bob=${T('b')}`, HOT_MIN_LAMPORTS: String(1 * SOL), HOT_TARGET_LAMPORTS: String(2 * SOL), HOT_MAX_LAMPORTS: String(3 * SOL),
    WITHDRAW_WAIT_MS: '1000', RESEND_GAP_MS: '300', WATCH_DEPOSITS: '0', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`
  };
  await rpc.ctl({ airdrop: { address: V, lamports: 5 * SOL } });
  await rpc.ctl({ airdrop: { address: O, lamports: 100 * SOL } }); // an address with a lot in it: it mustn't count toward the bankroll

  // ---- the first start records the cold wallet, and says so
  let srv = await bootServer({ ...base, COLD_ADDRESS: V });
  let A = admin(srv.url, T('a')), B = admin(srv.url, T('b'));
  let ov = await A('/overview');
  check(ov.cold === V && !ov.coldPending, 'the first COLD_ADDRESS is the cold wallet: ' + JSON.stringify([ov.cold, ov.coldPending]));
  check(got.some((t) => /Sweeps and evacuations go to the cold wallet .*Check that this is your multisig vault/.test(t)), 'and the operator is told to check it');
  check((await A('/audit')).audit.some((x) => x.action === 'cold.pin' && x.target === V), 'the audit records it');
  const dbUrl = srv.dbUrl, dataDir = srv.dataDir;
  srv.kill(); await sleep(300);

  // ---- the same address again: nothing to say
  got.length = 0;
  srv = await bootServer({ ...base, COLD_ADDRESS: V }, { dbUrl, dataDir });
  A = admin(srv.url, T('a'));
  check(!got.some((t) => /cold wallet/.test(t)), 'a restart with the same address raises nothing');
  srv.kill(); await sleep(300);

  // ---- COLD_ADDRESS changed in the .env: still sends to and counts the pinned vault
  srv = await bootServer({ ...base, COLD_ADDRESS: O }, { dbUrl, dataDir });
  A = admin(srv.url, T('a')); B = admin(srv.url, T('b'));
  ov = await A('/overview');
  check(ov.cold === V && ov.coldPending === O, 'a changed COLD_ADDRESS waits: ' + JSON.stringify([ov.cold, ov.coldPending]));
  check(got.some((t) => new RegExp(`COLD_ADDRESS is now ${O}.*still go to ${V}`).test(t)), 'and the operator is alerted, naming both');
  check(ov.bankroll.reserves.cold.length === 1 && ov.bankroll.reserves.cold[0].address === V, 'the bankroll still counts the pinned vault, not the new address: ' + JSON.stringify(ov.bankroll.reserves.cold));
  await rpc.ctl({ airdrop: { address: H, lamports: 6 * SOL } });
  const oBefore = rpc.balance(O), vBefore = rpc.balance(V);
  await A('/sweep', {});
  for (let i = 0; i < 30 && rpc.balance(V) === vBefore; i++) { await A('/reconcile', {}); await sleep(150); }
  check(rpc.balance(V) > vBefore && rpc.balance(O) === oBefore, 'a sweep goes to the pinned vault, nothing to the new address');

  // ---- confirming: the address must be the one in the .env, and a second admin confirms it
  let r = await A('/cold-address', { address: Keypair.generate().publicKey.toBase58() });
  check(r.status === 400 && /isn't the address in COLD_ADDRESS/.test(r.error || ''), 'an address other than the .env one is refused: ' + JSON.stringify(r));
  r = await A('/cold-address', { address: O });
  check(r.pending === true && r.approval > 0, 'with two admins, the change waits for a second: ' + JSON.stringify(r));
  await sleep(300);
  check(got.some((t) => new RegExp(`alice asks to cold change ${O}`).test(t)), 'and the request is announced: ' + got.slice(-2).join(' | ').slice(0, 300));
  r = await A('/cold-address', { address: O, approval: r.approval });
  check(r.status === 403, 'the asker can\'t confirm it');
  check((await A('/overview')).cold === V, 'still the pinned vault');
  const id = (await A('/approvals')).approvals.find((x) => x.action === 'cold.change').id;
  r = await B('/cold-address', { address: O, approval: id });
  check(r.ok && r.cold === O && r.was === V, 'a second admin confirms it: ' + JSON.stringify(r));
  ov = await A('/overview');
  check(ov.cold === O && !ov.coldPending, 'the new address is the cold wallet');
  check(ov.bankroll.reserves.cold[0].address === O, 'and the bankroll counts it');
  check(got.some((t) => new RegExp(`The cold wallet is now ${O} \\(was ${V}\\), confirmed by bob`).test(t)), 'the change is announced');
  const audit = (await A('/audit')).audit;
  check(audit.some((x) => x.action === 'cold.change' && x.target === O && x.details.from === V && /^bob/.test(x.actor)), 'the audit names who confirmed it, and the old address');
  r = await A('/cold-address', { address: O });
  check(r.status === 400 && /already go to/.test(r.error || ''), 'confirming again is refused');
  const ev = await A('/evacuate', { why: 'test' });
  check(/^(sent|sending)$/.test(ev.status) && ev.lamports > 0, 'an evacuation goes out: ' + JSON.stringify(ev));
  for (let i = 0; i < 20 && rpc.balance(O) === oBefore; i++) { await A('/reconcile', {}); await sleep(150); }
  check(rpc.balance(O) > oBefore, 'and goes to the confirmed address');
  srv.kill(); await sleep(300);

  // ---- a restart keeps the confirmed address; the old one in the .env is now the change that waits
  got.length = 0;
  srv = await bootServer({ ...base, COLD_ADDRESS: O }, { dbUrl, dataDir });
  ov = await admin(srv.url, T('a'))('/overview');
  check(ov.cold === O && !ov.coldPending && !got.some((t) => /COLD_ADDRESS is now/.test(t)), 'after a restart the confirmed address stays, with no alert');
  srv.kill(); await sleep(300);

  // ---- one admin token: that admin confirms it alone
  const one = await bootServer({ ...base, ADMIN_TOKENS: undefined, ADMIN_TOKEN: T('c'), COLD_ADDRESS: V }, { dbUrl, dataDir });
  r = await admin(one.url, T('c'))('/cold-address', { address: V });
  check(r.ok && r.cold === V, 'with one admin token the change goes through on its own: ' + JSON.stringify(r));
  one.kill(); await sleep(300);

  // ---- RESERVE_ADDRESSES: an address added later isn't counted in the bankroll until confirmed; one taken out stops at once
  const r1 = Keypair.generate().publicKey.toBase58(), big = O; // O holds 100 SOL: counted by mistake it would raise every max bet
  await rpc.ctl({ airdrop: { address: r1, lamports: 2 * SOL } });
  check(loadConfig({ RESERVE_ADDRESSES: r1 + ',' + r1.slice(0, -4) }).errors.some((e) => /RESERVE_ADDRESSES: .* is not a Solana address/.test(e)), 'a reserve address cut short is refused');
  // this database has only counted the cold wallet so far: an address first written into RESERVE_ADDRESSES now waits too
  // (security round 493: with nothing recorded for the cold wallet alone, the first list was counted at once, so a
  // copied .env naming a wallet with 100 SOL in it raised every max bet with no one asked)
  got.length = 0;
  let rs = await bootServer({ ...base, COLD_ADDRESS: V, RESERVE_ADDRESSES: `${V},${big}` }, { dbUrl, dataDir });
  let RA = admin(rs.url, T('a')), RB = admin(rs.url, T('b'));
  ov = await RA('/overview');
  check(!ov.bankroll.reserves.cold.some((c) => c.address === big) && JSON.stringify(ov.reservesPending) === JSON.stringify([big]), 'after the cold wallet alone, the first address added to RESERVE_ADDRESSES is not counted until confirmed: ' + JSON.stringify([ov.bankroll.reserves.cold, ov.reservesPending]));
  check(got.some((t) => new RegExp(`RESERVE_ADDRESSES now also lists ${big}`).test(t)), 'and an alert names it');
  rs.kill(); await sleep(300);
  // the operator's own first list: confirmed through the operator API, then counted
  got.length = 0;
  rs = await bootServer({ ...base, COLD_ADDRESS: V, RESERVE_ADDRESSES: `${V},${r1}` }, { dbUrl, dataDir });
  RA = admin(rs.url, T('a')); RB = admin(rs.url, T('b'));
  ov = await RA('/overview');
  check(JSON.stringify(ov.reservesPending) === JSON.stringify([r1]), 'the address that was never confirmed is forgotten, and the new one waits: ' + JSON.stringify(ov.reservesPending));
  r = await RA('/reserve-addresses', { addresses: [r1] });
  r = await RB('/reserve-addresses', { addresses: [r1], approval: r.approval });
  ov = await RA('/overview');
  check(r.ok && ov.bankroll.reserves.cold.map((c) => c.address).sort().join() === [V, r1].sort().join() && !ov.reservesPending, 'once confirmed, both are counted: ' + JSON.stringify(ov.bankroll.reserves.cold));
  rs.kill(); await sleep(300);
  got.length = 0;
  rs = await bootServer({ ...base, COLD_ADDRESS: V, RESERVE_ADDRESSES: `${V},${r1},${big}` }, { dbUrl, dataDir });
  RA = admin(rs.url, T('a')); RB = admin(rs.url, T('b'));
  ov = await RA('/overview');
  check(!ov.bankroll.reserves.cold.some((c) => c.address === big) && ov.bankroll.reserves.cold.length === 2, 'an address added to RESERVE_ADDRESSES is not counted: ' + JSON.stringify(ov.bankroll.reserves.cold));
  check(JSON.stringify(ov.reservesPending) === JSON.stringify([big]) && got.some((t) => new RegExp(`RESERVE_ADDRESSES now also lists ${big}`).test(t)), 'it waits, with an alert naming it');
  r = await RA('/reserve-addresses', { addresses: [r1] });
  check(r.status === 400 && /exactly the addresses added/.test(r.error || ''), 'confirming anything but the added addresses is refused');
  r = await RA('/reserve-addresses', { addresses: [big] });
  check(r.pending === true, 'with two admins it waits for a second');
  r = await RB('/reserve-addresses', { addresses: [big], approval: r.approval });
  check(r.ok && r.counted.includes(big), 'a second admin confirms it: ' + JSON.stringify(r));
  ov = await RA('/overview');
  check(ov.bankroll.reserves.cold.some((c) => c.address === big) && !ov.reservesPending, 'and the bankroll counts it from then on');
  rs.kill(); await sleep(300);
  rs = await bootServer({ ...base, COLD_ADDRESS: V, RESERVE_ADDRESSES: `${V},${r1}` }, { dbUrl, dataDir });
  ov = await admin(rs.url, T('a'))('/overview');
  check(!ov.bankroll.reserves.cold.some((c) => c.address === big) && !ov.reservesPending, 'an address taken out stops counting at once, with nothing to confirm');
  rs.kill(); await sleep(300);
  got.length = 0;
  rs = await bootServer({ ...base, COLD_ADDRESS: V, RESERVE_ADDRESSES: `${V},${r1},${big}` }, { dbUrl, dataDir });
  ov = await admin(rs.url, T('a'))('/overview');
  check(!ov.bankroll.reserves.cold.some((c) => c.address === big) && JSON.stringify(ov.reservesPending) === JSON.stringify([big]), 'putting it back later needs confirming again');
  rs.kill(); await sleep(300);
  // going back to the cold wallet alone forgets the others too (security round 493), so listing one again waits
  rs = await bootServer({ ...base, COLD_ADDRESS: V }, { dbUrl, dataDir }); rs.kill(); await sleep(300);
  rs = await bootServer({ ...base, COLD_ADDRESS: V, RESERVE_ADDRESSES: `${V},${r1}` }, { dbUrl, dataDir });
  ov = await admin(rs.url, T('a'))('/overview');
  check(!ov.bankroll.reserves.cold.some((c) => c.address === r1) && JSON.stringify(ov.reservesPending) === JSON.stringify([r1]), 'after a start on the cold wallet alone, an address listed again needs confirming again: ' + JSON.stringify([ov.bankroll.reserves.cold, ov.reservesPending]));
  rs.kill(); await sleep(300);

  // ---- the hot wallet itself is never the cold wallet
  let refused = '';
  try { await bootServer({ ...base, COLD_ADDRESS: H }, { waitMs: 8000 }); } catch (e) { refused = String(e.message); }
  check(/COLD_ADDRESS is the hot wallet itself/.test(refused), 'COLD_ADDRESS set to the hot wallet stops the start');
} catch (e) {
  console.error(e); check(false, 'threw: ' + e.message);
} finally {
  for (const s of servers) s.close();
  if (rpc) rpc.close();
  await stopAll();
}
if (failed()) { console.log(`cold-pin: ${failed()} check(s) failed`); process.exit(1); }
console.log('cold-pin: all checks passed');
