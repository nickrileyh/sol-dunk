// Money moving on chain: withdrawals and sweeps out of the hot wallet, deposits in.
//
// Sending (withdrawals and sweeps share it):
//   queued   -> sign with a fresh blockhash, record the signature and the blockhash's last valid height, commit,
//               and only then broadcast           -> sending
//   sending  -> the chain shows it confirmed        -> sent
//            -> it failed on chain (finalized)      -> queued (a failed transaction can never land later)
//            -> not found once the finalized chain is past its last valid height, seen twice, by a node that has
//               itself processed past that point (a lagging node can't make a landed transfer look lost) -> queued
// A transfer is never signed again while an older signature for it could still land, so a crash, a timeout or a lost
// RPC answer can delay a withdrawal but never pay it twice. Broadcast errors don't change the state: the reconciler
// decides from what the chain shows.
//
// Deposits: the player's wallet sends a plain transfer to the hot wallet. The client reports the signature
// (/api/deposit/confirm) and a watcher also scans the hot wallet's history, so a deposit is credited even if the
// player closed the page. A deposit is keyed by (signature, sender), so it is credited once whichever path sees it.
import crypto from 'node:crypto';
import { TX_FEE_MARGIN, TOKEN_PROGRAMS, feeFor, tokenOwnersFee } from './chain.mjs';
import { createJobs } from './jobs.mjs';

const TABLES = new Set(['withdrawals', 'transfers']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOW = 'Waiting for the hot wallet to be topped up';

// one send decides at a time (an xact lock); never the number lib/single.mjs holds for the server's whole life
export const SEND_LOCK = 7311003;
const EVAC_MIN = 10_000; // lamports: below this there is nothing worth a transaction

export function createPayments({ db, chain, CFG, log, isPaused, screen = { has: () => false }, jobs = null, cold = { address: CFG.coldAddress }, fence = null }) {
  const house = chain.address;
  // the cold wallet sweeps and evacuations go to: the pinned one (lib/cold.mjs), not a COLD_ADDRESS nobody confirmed
  const coldTo = () => cold.address;
  // transfers from these are the house's own money, not deposits (cold-to-hot top-ups)
  const retired = new Set((CFG.retiredHouse || []).filter((a) => a !== house));
  const notDeposits = new Set([house, CFG.coldAddress, cold.address, ...CFG.reserveAddresses, ...retired].filter(Boolean));
  const inFlight = new Set();
  // Sends decide one at a time (SEND_LOCK, below). They now queue here, in this process, before they take a database
  // connection (security round 373): each used to wait for that lock holding a connection, while the one holding it read
  // the hot wallet's balance from the RPC, so 29 withdrawals asked for at once held most of the pool and every other
  // request waited too (about 3 s with 300 ms balance reads, 10 s with slow ones). The lock still keeps two servers apart.
  // One that has waited its turn here for more than SEND_WAIT_MS gives up and stays queued for the loop, as one waiting
  // for the lock did when lock_timeout ran out, so a player asking during a burst isn't kept waiting for a minute.
  let sendGate = Promise.resolve();
  const SEND_WAIT_MS = 5000;
  const oneAtATime = (f) => {
    const t0 = Date.now(), go = () => (Date.now() - t0 > SEND_WAIT_MS ? null : f());
    const run = sendGate.then(go, go); sendGate = run.then(() => {}, () => {}); return run;
  };
  const misses = new Map(); // signature -> { n, at }: looks that found an expired transfer gone
  const landed = (s) => !!s && !s.err && (s.status === 'finalized' || (s.status === 'confirmed' && CFG.withdrawCommitment !== 'finalized'));

  const set = (t, table, id, f) => (table === 'withdrawals' ? t.setWithdrawal(id, f) : t.setTransfer(id, f));
  const pendingOut = async (t) => {
    const r = await (t ? t.q.bind(t) : db.pool.query.bind(db.pool))(`select
      (select coalesce(sum(lamports), 0) from withdrawals where status in ('queued', 'sending'))::bigint as w,
      (select coalesce(sum(lamports), 0) from transfers where status in ('queued', 'sending'))::bigint as t,
      (select coalesce(sum(lamports), 0) from withdrawals where status = 'sending')::bigint as ws,
      (select coalesce(sum(lamports), 0) from transfers where status = 'sending')::bigint as ts`);
    return r.rows[0];
  };

  // ---- sign, record, broadcast one queued transfer
  // urgent: an evacuation, which goes without waiting for the start check (below). The check keeps a restored backup from
  // paying a withdrawal twice; an evacuation only goes to COLD_ADDRESS, the operator's own wallet, so it can't, and the
  // check can take a while, or keep failing, just when it matters: a key in someone else's hands means transactions
  // the database doesn't know, and a node that lists one it can't serve yet holds the check back (launch prep round 106)
  async function send(table, id, { urgent = false } = {}) {
    if (!TABLES.has(table) || inFlight.has(table + id)) return null;
    inFlight.add(table + id);
    try {
      // read before the transaction: a check that needs a second database connection while this one is held can use up
      // the pool when many withdrawals send at once, and every request then waits forever (found by test/load.mjs)
      if (table === 'withdrawals' && await isPaused('withdrawals')) return null;
      // nothing is signed until the start check has compared the database with the chain (startCheck, below)
      if (!checked.done && !urgent) return null;
      const [bh, recent] = await Promise.all([chain.latestBlockhash(), chain.recentFees()]);
      if (!bh) return null; // no second provider answered: it stays queued for the next pass
      // an evacuation (urgent) doesn't queue behind withdrawals, or give up after SEND_WAIT_MS: it waits for the lock itself
      const job = await (urgent ? (f) => f() : oneAtATime)(() => db.tx(async (t) => {
        // one send decides at a time, and reads what's on its way out after the last one committed: otherwise parallel
        // sends each saw the same balance and signed more than the hot wallet holds, leaving the extra ones failed and stuck
        await t.q(`select pg_advisory_xact_lock(${SEND_LOCK})`);
        // nothing is signed by a server that no longer holds the database (lib/single.mjs fence, security round 262)
        if (fence && !(await fence(t))) {
          t.afterCommit(() => log.alert('send-not-lock-holder', 'A payment was about to be signed by a SOL DUNK server that no longer holds the database (another server took over). It was left queued for the server that holds it.', { level: 'error', everyMs: 10 * 60 * 1000 }));
          return null;
        }
        const w = (await t.q(`select * from ${table} where id = $1 for update`, [id])).rows[0];
        if (!w || w.status !== 'queued') return null;
        if (!checked.done && !(table === 'transfers' && w.kind === 'evacuate')) return null; // only an evacuation skips the start check
        // the pause again, read on this transaction's own connection (no second one from the pool) and fresh, not from
        // the cache: an operator who pauses withdrawals while this one was on its way here still stops it. For share
        // waits for a pause being written right now and makes a pause wait for this send.
        if (table === 'withdrawals') {
          const p = (await t.q(`select value from settings where key = 'pause' for share`)).rows[0];
          if (p && p.value && p.value.withdrawals) return null;
          // a wallet put on the blocked wallets list after it asked: held for a person, never sent
          if (screen.has(w.address)) {
            await set(t, table, id, { status: 'review', error: 'blocked wallet' });
            await t.addReview('withdrawal', w.address, id, { reasons: ['blocked wallet'], lamports: Number(w.lamports) });
            t.afterCommit(() => log.alert('blocked-withdrawal-' + id, `A withdrawal of ${(w.lamports / 1e9).toFixed(4)} SOL to ${w.address}, a wallet on the blocked wallets list, was held instead of sent.`, { level: 'error', everyMs: 0 }));
            return null;
          }
          // a hold, a limit or a wallet move put on the account after this withdrawal was queued (it can wait a long
          // time: a pause, a low hot wallet). The request checked them, so a send that doesn't check again pays out what
          // a person just stopped: a stolen wallet's withdrawal while support moves the balance, or a bot's winnings
          // held after it asked (launch prep round 68). One a reviewer let through (auto false) goes despite a hold or
          // a limit, as they decided; nothing goes to a wallet whose balance is being moved.
          const pu = await t.peekUser(w.address);
          const why = !pu ? null : pu.moving || pu.moved ? 'wallet move: ' + ((pu.moving || pu.moved).mode || '') + ' wallet'
            : w.auto && pu.hold ? 'hold: ' + pu.hold.reason : w.auto && pu.flagged ? 'limited account: ' + pu.flagged.reason : null;
          if (why) {
            await set(t, table, id, { status: 'review', error: why.slice(0, 200), reason: ((w.reason ? w.reason + '; ' : '') + why).slice(0, 300) });
            await t.addReview('withdrawal', w.address, id, { reasons: [why], lamports: Number(w.lamports), afterQueued: true });
            t.afterCommit(() => log.alert('held-withdrawal-' + id, `A queued withdrawal of ${(w.lamports / 1e9).toFixed(4)} SOL to ${w.address} was held for review instead of sent: ${why}, put on after it was asked for.`, { everyMs: 0 }));
            return null;
          }
        }
        // what's on its way out first (on this connection, after the last send committed), then the balance: a send that
        // lands in between is counted twice (safe), never missed. Read before this point, a balance could predate a send
        // that has since landed and left 'sending'
        const out = await pendingOut(t);
        const hot = await chain.balance(house);
        const available = hot - Number(out.ws) - Number(out.ts); // count what's already on its way out as gone
        const evac = table === 'transfers' && w.kind === 'evacuate';
        if (evac) {
          // everything left at this moment, not what it was when the operator asked: a deposit since adds to it, and a
          // thief's send takes from it (a fixed amount the wallet no longer holds would wait for a top-up forever)
          // and only sends the chain hasn't seen yet count as on their way out: one that has landed (or failed) is already
          // in the balance, and counting it again would leave that much behind for the thief
          const going = (await t.q(`select signature, lamports from withdrawals where status = 'sending' and signature is not null
            union all select signature, lamports from transfers where status = 'sending' and signature is not null`)).rows;
          const st = going.length ? await chain.statuses(going.map((x) => x.signature)) : [];
          const unseen = going.reduce((a, x, i) => a + (st[i] ? 0 : Number(x.lamports)), 0);
          const all = hot - unseen - TX_FEE_MARGIN - evacKeep; // and the fee of the tokens' own transaction, if any
          if (all < EVAC_MIN) {
            await set(t, table, id, { status: 'empty', error: 'Nothing left in the hot wallet to move' });
            t.afterCommit(() => log.alert('evacuate-empty-' + id, `Nothing was left in the hot wallet to move to the cold wallet (${(hot / 1e9).toFixed(4)} SOL there, ${(unseen / 1e9).toFixed(4)} of it already on its way out).`, { level: 'error', everyMs: 0 }));
            return null;
          }
          w.lamports = all;
          await set(t, table, id, { lamports: all });
        }
        if (!evac && available < w.lamports + TX_FEE_MARGIN) {
          if (w.error !== LOW) await set(t, table, id, { error: LOW });
          t.afterCommit(() => log.alert('hot-low', `The hot wallet (${(hot / 1e9).toFixed(3)} SOL) can't pay a queued ${table === 'withdrawals' ? 'withdrawal' : 'transfer'} of ${(w.lamports / 1e9).toFixed(3)} SOL. Top it up from the cold wallet.`, { everyMs: 15 * 60 * 1000 }));
          return null;
        }
        // an evacuation races whoever else holds the key, so it bids the highest fee allowed from its first try
        const s = chain.signTransfer(table === 'withdrawals' ? w.address : w.to_address, w.lamports, bh, feeFor(recent, evac ? 10 : w.attempts, CFG));
        await set(t, table, id, { status: 'sending', signature: s.signature, last_valid: s.lastValid, attempts: w.attempts + 1, error: null });
        return s;
      }));
      if (!job) return null;
      try { await chain.broadcast(job.raw); }
      catch (e) {
        log.warn(`${table}: broadcast failed, waiting for the chain to settle it`, { id, signature: job.signature, err: e });
        await db.tx((t) => t.q(`update ${table} set error = $3, updated_at = now() where id = $1 and signature = $2`, [id, job.signature, String(e.message || e).slice(0, 300)]));
      }
      chain.invalidate();
      return job.signature;
    } finally { inFlight.delete(table + id); }
  }

  // slot: where it landed, so the cover check knows whether a reserves reading already shows it (db owed())
  const markSent = (table, r, slot) => db.tx((t) => t.q(`update ${table} set status = 'sent', sent_at = now(), landed_slot = $3, updated_at = now(), error = null where id = $1 and status = 'sending' and signature = $2`, [r.id, r.signature, Number.isSafeInteger(slot) ? slot : null]));
  // A withdrawal that keeps failing goes to a person after SEND_TRIES_REVIEW tries since one last looked at it (launch
  // prep round 87): it was signed again forever, every failure on chain costing the hot wallet a fee, and the player
  // left waiting on 'sending' with only an alert every half hour. Approving it gives it that many tries again (the
  // approval leaves a 'reviewed' mark in its history); rejecting it returns it to the balance. Sweeps keep trying.
  const tries = (h) => { let n = 0; for (let i = (h || []).length - 1; i >= 0 && !(h[i] && h[i].reviewed); i--) n++; return n; };
  const requeue = (table, r, why) => db.tx(async (t) => {
    const u = await t.q(`update ${table} set status = 'queued', signature = null, last_valid = null, error = $3,
      history = history || jsonb_build_array(jsonb_build_object('signature', signature::text, 'error', $3::text, 'at', now())), updated_at = now()
      where id = $1 and status = 'sending' and signature = $2 returning attempts, lamports, history${table === 'withdrawals' ? ', address, reason' : ''}`, [r.id, r.signature, why]);
    if (!u.rowCount) return;
    const w = u.rows[0], n = tries(w.history);
    if (table === 'withdrawals' && n >= CFG.sendTriesReview) {
      const what = `failed to go out ${n} times (last: ${why})`.slice(0, 200);
      await t.q(`update withdrawals set status = 'review', error = $2, reason = $3, updated_at = now() where id = $1 and status = 'queued'`, [r.id, what, ((w.reason ? w.reason + '; ' : '') + what).slice(0, 300)]);
      await t.addReview('withdrawal', w.address, r.id, { reasons: [what], lamports: Number(w.lamports), afterQueued: true });
      t.afterCommit(() => log.alert('send-gave-up-' + r.id, `A withdrawal of ${(w.lamports / 1e9).toFixed(4)} SOL to ${w.address} ${what}. It was held for review instead of signed again. Check the RPC providers and the hot wallet, then approve it to try again (npm run admin -- approve ${r.id}) or reject it to return it to the player's balance.`, { level: 'error', everyMs: 0 }));
      log.warn(`${table}: held for review after repeated failures`, { id: r.id, signature: r.signature, why, tries: n });
      return;
    }
    if (w.attempts >= 3) t.afterCommit(() => log.alert('send-retries-' + r.id, `A ${table === 'withdrawals' ? 'withdrawal' : 'sweep'} of ${(w.lamports / 1e9).toFixed(3)} SOL has failed ${w.attempts} times (${why}). Check the RPC and the hot wallet.`));
    log.warn(`${table}: re-queued`, { id: r.id, signature: r.signature, why });
  });

  // sends the provider says landed are marked sent once a second provider sees them landed too (chain.secondStatuses):
  // one that sees it failed is reported at once; one that still hasn't seen it after UNSEEN_MS is reported too.
  // Either way it stays 'sending', neither marked sent nor signed again, until the providers agree (with two, the
  // server can't tell which is lying: the operator looks it up and takes the wrong one out)
  const UNSEEN_MS = CFG.unseenMs || 120_000;
  const unseen = new Map(); // signature -> when the other provider was first found not to have it
  async function markLanded(table, list) {
    const other = chain.secondStatuses ? await chain.secondStatuses(list.map((x) => x.r.signature)) : null;
    if (other === 'none') return;
    for (let i = 0; i < list.length; i++) {
      const { r, s } = list[i];
      if (other === null || landed(other.st[i])) { unseen.delete(r.signature); await markSent(table, r, s.slot); continue; }
      const o = other.st[i], what = table === 'withdrawals' ? 'withdrawal' : 'transfer';
      if (o && o.err) {
        log.alert('rpc-disagree-' + r.signature, `Two RPC providers describe ${what} ${r.signature} from the hot wallet differently: ${other.a} says it landed, ${other.b} says it failed. It isn't marked sent until they agree. Look it up on a block explorer, take the provider that is wrong out of RPC_URL / RPC_URL_BACKUP and restart; if you can't tell, pause withdrawals (npm run admin -- pause withdrawals).`, { level: 'error', everyMs: 60 * 60 * 1000 });
        continue;
      }
      if (o) continue; // there, not settled yet
      const at = unseen.get(r.signature) || Date.now();
      unseen.set(r.signature, at);
      if (Date.now() - at >= UNSEEN_MS)
        log.alert('rpc-disagree-' + r.signature, `${other.a} says ${what} ${r.signature} from the hot wallet landed, but ${other.b} still has no sign of it after ${Math.round(UNSEEN_MS / 60000)} minutes. It isn't marked sent, or sent again, until they agree. Look it up on a block explorer; if it isn't there, ${other.a} may be lying: take it out of RPC_URL / RPC_URL_BACKUP and restart, and the withdrawal goes out again once the providers left agree it's gone.`, { level: 'error', everyMs: 60 * 60 * 1000 });
    }
  }
  // a send is given up (and signed again) only once a second RPC provider agrees it can never pay (chain.secondLook)
  async function gone(r, failed) { return !chain.secondLook || (await chain.secondLook(r.signature, r.last_valid, failed)) === 'gone'; }
  // ---- settle 'sending' transfers from what the chain shows
  async function reconcile() {
    for (const table of TABLES) {
      const rows = (await db.pool.query(`select id, signature, last_valid from ${table} where status = 'sending' order by updated_at limit 500`)).rows;
      if (!rows.length) continue;
      const { contextSlot, value: st } = await chain.statusesAt(rows.map((r) => r.signature));
      let fin = null;
      const done = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i], s = st[i];
        if (landed(s)) { misses.delete(r.signature); done.push({ r, s }); continue; }
        if (s && s.err) { if (s.status === 'finalized' && await gone(r, true)) { misses.delete(r.signature); await requeue(table, r, 'Failed on chain: ' + JSON.stringify(s.err)); } continue; }
        if (s) { misses.delete(r.signature); continue; } // on chain, not settled yet: wait
        // Nothing on chain. Give it up only once it can never land: the finalized chain is past the blockhash's last
        // valid height, the node that answered had itself processed past that slot, and two looks agree.
        if (r.last_valid == null) continue;
        if (fin === null) fin = await chain.finalizedInfo();
        if (!(fin.height > r.last_valid + 20 && contextSlot >= fin.slot)) continue;
        const m = misses.get(r.signature) || { n: 0, at: 0 };
        if (Date.now() - m.at < CFG.resendGapMs) continue;
        m.n++; m.at = Date.now(); misses.set(r.signature, m);
        if (m.n >= 2 && await gone(r, false)) { misses.delete(r.signature); await requeue(table, r, 'Expired before it landed'); }
      }
      if (done.length) await markLanded(table, done);
    }
  }

  async function processQueue() {
    for (const table of TABLES) {
      if (table === 'withdrawals' && await isPaused('withdrawals')) continue;
      const rows = (await db.pool.query(`select id, ${table === 'transfers' ? 'kind' : 'null as kind'} from ${table} where status = 'queued' order by created_at limit 20`)).rows;
      for (const r of rows) await send(table, r.id, { urgent: r.kind === 'evacuate' });
    }
  }

  // a new withdrawal: send it now and wait a little for it to confirm (the loops finish it otherwise)
  async function kick(id) {
    // just after a start the check may still be running: wait for it (a little), rather than leave this one queued
    if (!checked.done) await Promise.race([startCheck().catch(() => {}), sleep(CFG.withdrawWaitMs)]);
    const sig = await send('withdrawals', id);
    if (sig) {
      const end = Date.now() + CFG.withdrawWaitMs;
      while (Date.now() < end) {
        const s = (await chain.statuses([sig]))[0];
        if (landed(s)) { await markLanded('withdrawals', [{ r: { id, signature: sig }, s }]); break; }
        await sleep(CFG.mock ? 0 : 1000);
      }
    }
    return (await db.pool.query(`select id, status, signature, lamports, error from withdrawals where id = $1`, [id])).rows[0];
  }

  // ---- deposits
  // credit the transfers in a transaction that went to the hot wallet, one credit per sender. onlyFrom: the player
  // who reported it (other senders in the same transaction are left to the watcher).
  // dust from a wallet reported stolen (moved, or a move waiting): still kept aside with its note, so nothing is lost,
  // but no review of its own and one shared alert per wallet, or whoever holds the stolen key could bury the operator's
  // queue and alert channel for a network fee apiece (security round 196)
  async function movedDust(t, u, d, note) {
    if (await t.insertUnmatched(d)) {
      await t.q(`update unmatched_deposits set note = $3 where signature = $1 and from_address = $2`, [d.signature, d.from, note + ' (below the minimum deposit, not listed for review)']);
      t.afterCommit(() => log.alert('moved-dust-' + d.from, `Transfers below the minimum deposit are arriving from ${d.from}, a wallet reported stolen (latest ${d.signature}). They are kept aside, not credited, and not listed for review one by one: npm run admin -- unmatched lists them. Someone still holds that key.`, { level: 'error' }));
    }
    return { from: d.from, lamports: d.lamports, credited: false, unmatched: true, dust: true };
  }

  async function creditTransfers(signature, transfers, slot, source, onlyFrom) {
    const bySender = new Map();
    for (const x of transfers) if (x.to === house && !notDeposits.has(x.from)) bySender.set(x.from, (bySender.get(x.from) || 0) + x.lamports);
    const out = [];
    for (const [from, lamports] of bySender) {
      if (onlyFrom && from !== onlyFrom) continue;
      out.push(await db.tx(async (t) => {
        if (screen.has(from)) {
          // from a blocked wallet: frozen, neither credited nor offered to send back (sanctions rules usually require
          // keeping and reporting it); the operator decides with a lawyer
          if (await t.insertUnmatched({ signature, from, lamports, slot })) {
            await t.q(`update unmatched_deposits set status = 'frozen', note = 'blocked wallet' where signature = $1 and from_address = $2`, [signature, from]);
            await t.addReview('blocked_wallet_deposit', from, signature, { lamports });
            t.afterCommit(() => log.alert('blocked-deposit-' + signature, `${(lamports / 1e9).toFixed(4)} SOL arrived from ${from}, a wallet on the blocked wallets list (${signature}). It is frozen: not credited. Don't send it back before taking legal advice.`, { level: 'error', everyMs: 0 }));
          }
          return { from, lamports, credited: false, frozen: true };
        }
        const u = await t.user(from, { create: false });
        if (!u && lamports < CFG.minDeposit) {
          // dust from a wallet that never signed in: no review and no alert each, or anyone could bury the operator's
          // queue for a transaction fee apiece. Not lost: once that wallet signs in, confirming the signature credits it.
          t.afterCommit(() => log.alert('unmatched-dust', `Transfers below the minimum deposit are arriving from wallets that have never signed in (latest ${signature}). They aren't listed for review; a flood of them is someone spamming the hot wallet.`));
          return { from, lamports, credited: false, dust: true };
        }
        if (!u) {
          // money from a wallet that never signed in: kept aside for the operator to credit or send back
          if (await t.insertUnmatched({ signature, from, lamports, slot })) {
            await t.addReview('unmatched_deposit', from, signature, { lamports });
            t.afterCommit(() => log.alert('unmatched-' + signature, `${(lamports / 1e9).toFixed(4)} SOL arrived from ${from}, a wallet that has never signed in (${signature}). Credit it or send it back.`));
          }
          return { from, lamports, credited: false, unmatched: true };
        }
        if (u.moved) {
          // its balance was moved to a new wallet (a lost or stolen one): don't credit an account nobody should use.
          // Kept aside for the operator: credit the new wallet by hand (adjust) or send it back, then mark it done.
          if (lamports < CFG.minDeposit) return await movedDust(t, u, { signature, from, lamports, slot }, `from a wallet whose balance was moved to ${u.moved.to} (${u.moved.mode})`);
          if (await t.insertUnmatched({ signature, from, lamports, slot })) {
            await t.q(`update unmatched_deposits set note = $3 where signature = $1 and from_address = $2`, [signature, from, `from a wallet whose balance was moved to ${u.moved.to} (${u.moved.mode})`]);
            await t.addReview('moved_wallet_deposit', from, signature, { lamports, to: u.moved.to, mode: u.moved.mode });
            t.afterCommit(() => log.alert('moved-deposit-' + signature, `${(lamports / 1e9).toFixed(4)} SOL arrived from ${from}, a wallet whose balance was moved to ${u.moved.to} because it was reported ${u.moved.mode} (${signature}). It isn't credited. ${u.moved.mode === 'stolen' ? 'It may be the thief\'s: take advice before crediting it to the player. ' : ''}Credit the new wallet by hand (npm run admin -- adjust) or send it back, then: npm run admin -- unmatched ${signature} ${from} refunded|ignore "what you did".`, { everyMs: 0 }));
          }
          return { from, lamports, credited: false, unmatched: true };
        }
        // a move of this wallet's balance is waiting (launch prep round 69). Credited, the SOL went along with the balance
        // when the move finished. A "lost" wallet that sends SOL isn't lost: like a sign-in, it cancels the move, and the
        // deposit is credited as usual. A wallet reported stolen is set aside, like one already moved: it may be the
        // thief's, or the real owner's if the stolen report was false (who then can't sign in to cancel it), so a person
        // decides before the move is finished.
        if (u.moving && u.moving.mode === 'lost') {
          const m = u.moving;
          await t.q(`update wallet_moves set status = 'cancelled', reason = 'the old wallet sent a deposit', updated_at = now() where id = $1 and status = 'waiting'`, [m.id]);
          await t.audit('chain', 'move.cancel', m.id, { from, to: m.to, reason: 'the old wallet sent a deposit', signature });
          u.moving = null;
          t.afterCommit(() => log.alert('move-cancel-' + m.id, `The move of ${from}'s balance to ${m.to} was cancelled: the "lost" wallet sent a deposit (${signature}), so someone still holds it. If the request didn't come from the player, someone tried to take this balance.`, { level: 'error', everyMs: 0 }));
        } else if (u.moving) {
          const m = u.moving;
          if (lamports < CFG.minDeposit) return await movedDust(t, u, { signature, from, lamports, slot }, `from a wallet reported stolen, whose balance is being moved to ${m.to}`);
          if (await t.insertUnmatched({ signature, from, lamports, slot })) {
            await t.q(`update unmatched_deposits set note = $3 where signature = $1 and from_address = $2`, [signature, from, `from a wallet reported stolen, whose balance is being moved to ${m.to}`]);
            await t.addReview('moved_wallet_deposit', from, signature, { lamports, to: m.to, mode: m.mode, waiting: true });
            t.afterCommit(() => log.alert('moving-deposit-' + signature, `${(lamports / 1e9).toFixed(4)} SOL arrived from ${from}, a wallet reported stolen whose balance is waiting to be moved to ${m.to} (${signature}). It isn't credited, and it doesn't go with the move. Someone holding that key is still using it: if the player says the deposit was theirs, the stolen report may be false, so check with them another way before finishing the move. Then credit it by hand or send it back: npm run admin -- unmatched ${signature} ${from} refunded|ignore "what you did".`, { level: 'error', everyMs: 0 }));
          }
          return { from, lamports, credited: false, unmatched: true };
        }
        // set aside before this wallet signed in? Lock it, so the operator can't send it back while it is credited here,
        // and never credit one the operator has already sent back
        const set = (await t.q(`select status from unmatched_deposits where signature = $1 and from_address = $2 for update`, [signature, from])).rows[0];
        if (set && set.status === 'refunded') return { from, lamports, credited: false, refunded: true };
        // settled another way (credited to the player it came for, handled by hand and marked ignore, frozen): never
        // credited to the sender as well, which would pay it twice
        if (set && set.status !== 'open' && set.status !== 'credited') return { from, lamports, credited: false, settled: set.status };
        if (!(await t.insertDeposit({ signature, address: from, lamports, slot, source }))) return { from, lamports, credited: false, duplicate: true };
        await t.credit(u, lamports, 'deposit', signature);
        // past a launch ceiling (sent straight from the wallet, or two deposits prepared at once): the SOL is the
        // player's, so it is credited, and the operator hears it
        if (CFG.balanceMax && u.balance > CFG.balanceMax) {
          t.afterCommit(() => log.alert('over-balance-' + from, `A deposit took ${from}'s balance to ${(u.balance / 1e9).toFixed(4)} SOL, over BALANCE_MAX_LAMPORTS (${(CFG.balanceMax / 1e9).toFixed(4)} SOL). It is credited; it came straight from the wallet or from deposits prepared together (${signature}).`, { level: 'warn', everyMs: 60 * 60 * 1000 }));
        }
        // the running total takes the deposit in at commit, so it is read after
        if (CFG.fundsMax) t.afterCommit(() => db.tx((t2) => t2.owed()).then(({ total }) => {
          if (total > CFG.fundsMax) log.alert('over-funds', `Everything owed to players is ${(total / 1e9).toFixed(4)} SOL, over PLAYER_FUNDS_MAX_LAMPORTS (${(CFG.fundsMax / 1e9).toFixed(4)} SOL), after a deposit that came straight from a wallet or was prepared alongside others (${signature}). It is credited; new deposits stay off until the total is back under.`, { level: 'warn', everyMs: 60 * 60 * 1000 });
        }).catch((e) => log.warn('over-funds check failed', { error: e.message })));
        // the daily deposit limit is checked when the page prepares a deposit; a transfer sent straight to the hot wallet
        // can't be refused on chain, so it is credited and the operator is told the player went past the limit
        if (CFG.depositDayLimit) {
          const today = Number(await t.depositedSince(from, Date.now() - 86_400_000));
          if (today > CFG.depositDayLimit) t.afterCommit(() => log.alert('deposit-over-' + from, `${from} deposited ${(today / 1e9).toFixed(4)} SOL in the last 24 hours, past the daily deposit limit of ${(CFG.depositDayLimit / 1e9).toFixed(4)} SOL in any 24 hours, by sending straight to the hot wallet or with deposits prepared together (${signature}). Decide whether to send the excess back.`, { everyMs: 24 * 60 * 60 * 1000 }));
        }
        // if it was set aside before this wallet signed in, it's settled now
        const um = await t.q(`update unmatched_deposits set status = 'credited', note = 'credited once the wallet signed in' where signature = $1 and from_address = $2 and status = 'open'`, [signature, from]);
        if (um.rowCount) await t.q(`update reviews set status = 'resolved', resolved_at = now(), resolved_by = 'system', note = 'credited' where kind = 'unmatched_deposit' and ref = $1 and address = $2 and status = 'open'`, [signature, from]);
        return { from, lamports, credited: true, balance: u.balance };
      }));
    }
    if (out.some((x) => x.credited)) chain.invalidate();
    return out;
  }

  // the hot wallet signed it, in any place: fee payer, co-signer (someone else paid), or the account SOL left
  const signedByHouse = (tr) => tr.payer === house || (tr.signers || []).includes(house) || (tr.transfers || []).some((x) => x.from === house);

  // SOL that reached the hot wallet with no transfer the server can read: an account closed into it (wrapped SOL, a
  // token account), a program paying out of an account it owns, a nonce account emptied into it. Nobody can be sure
  // whose it is, so it is never credited by itself: it is set aside under the fee payer (most likely the sender), for
  // the operator to credit by hand or send back.
  async function setAsideUnexplained(signature, tr) {
    const into = (tr.transfers || []).filter((x) => x.to === house).reduce((a, x) => a + x.lamports, 0);
    const extra = Number(tr.houseDelta || 0) - into;
    if (!(extra > 0)) return null;
    const payer = tr.payer || 'unknown';
    const key = 'unexplained:' + payer;
    if (extra < CFG.minDeposit) {
      log.alert('unmatched-dust', `Transfers below the minimum deposit are arriving from wallets that have never signed in (latest ${signature}). They aren't listed for review; a flood of them is someone spamming the hot wallet.`);
      return { lamports: extra, dust: true };
    }
    const blocked = screen.has(payer);
    return db.tx(async (t) => {
      if (!(await t.insertUnmatched({ signature, from: key, lamports: extra, slot: tr.slot }))) return { lamports: extra, duplicate: true };
      await t.q(`update unmatched_deposits set note = $3${blocked ? ", status = 'frozen'" : ''} where signature = $1 and from_address = $2`,
        [signature, key, (blocked ? 'blocked wallet; ' : '') + 'arrived with no transfer the server can read; the transaction was paid for by ' + payer]);
      await t.addReview(blocked ? 'blocked_wallet_deposit' : 'unexplained_deposit', payer, signature, { lamports: extra, programs: tr.programs || [] });
      const sol = (extra / 1e9).toFixed(4);
      t.afterCommit(() => log.alert('unexplained-' + signature, blocked
        ? `${sol} SOL reached the hot wallet in ${signature}, a transaction paid for by ${payer}, a wallet on the blocked wallets list. It is frozen: not credited. Don't send it back before taking legal advice.`
        : `${sol} SOL reached the hot wallet in ${signature} with no transfer the server can read (an account closed into it, or a program paying out), so it isn't credited to anyone. The transaction was paid for by ${payer}, most likely the sender. Look at it in an explorer, then credit it by hand (npm run admin -- adjust) or send it back, and mark it done: npm run admin -- unmatched ${signature} ${key} refunded|ignore "what you did".`,
        { level: blocked ? 'error' : 'warn', everyMs: 0 }));
      return { lamports: extra, setAside: true, frozen: blocked };
    });
  }

  // credit one transaction the watcher found; false: it isn't at the deposit commitment yet (look again later)
  // (a failed one is read too: one the hot wallet signed has to be one of the server's own sends, failed or not)
  async function watchOne(s) {
    const tr = await chain.readTransfers(s.signature, CFG.depositCommitment);
    if (!tr.found) return false;
    // signed by the hot wallet (it paid the fee, co-signed, or SOL left it): it has to be one of the server's own sends
    const own = signedByHouse(tr);
    if (own) await checkOwnSend(s.signature, tr);
    if (!tr.failed) {
      const r = await creditTransfers(s.signature, tr.transfers, tr.slot, 'watcher');
      for (const x of r) if (x.credited) log.info('deposit credited by the watcher', { signature: s.signature, from: x.from, lamports: x.lamports });
      if (!own) await setAsideUnexplained(s.signature, tr);
    }
    return true;
  }
  // One look reads at most CFG.depositScan's worth of the newest transactions. If more arrived since the last look (a
  // busy hot wallet, or someone flooding it with tiny transfers), the older ones are kept as a gap and read in this and
  // later looks, so a deposit is never skipped. Crediting is keyed by (signature, sender), so order doesn't matter.
  async function watchDeposits() {
    const cursor = await db.tx((t) => t.setting('depositCursor', null));
    const { sigs, complete } = await chain.signaturesSince(cursor, 'confirmed', CFG.depositScan);
    if (!complete && cursor && sigs.length) {
      await db.tx(async (t) => {
        const gaps = await t.setting('depositGaps', []);
        gaps.push({ until: cursor, before: sigs[0].signature });
        await t.putSetting('depositGaps', gaps);
      });
      log.alert('deposit-gap', `More transactions reached the hot wallet since the deposit watcher's last look than one look reads. The older ones are being read in later looks. A flood of tiny transfers means someone is spamming the hot wallet.`);
    }
    for (const s of sigs) {
      if (!(await watchOne(s))) break;
      await db.tx((t) => t.putSetting('depositCursor', s.signature));
    }
    await watchGap();
    await watchOmitted();
  }
  // a second provider's list of the hot wallet's newest transactions against the one in use: one listed by the other
  // for HIDDEN_ALERT_MS, inside the window the first listed, but missing from the first's list was left off it (a
  // provider far behind, or one hiding deposits). The operator hears which, and it is read anyway: credited when both
  // describe it the same way, as every deposit is (launch prep round 82)
  const omitTold = new Set();
  async function watchOmitted() {
    const limit = CFG.omitScan, wait = CFG.hiddenAlertMs;
    if (!(limit > 0) || !(wait > 0)) return;
    const got = await chain.listedByTwo(limit).catch((e) => { log.warn('second look at the hot wallet\'s transactions failed', { err: String(e && e.message || e).slice(0, 200) }); return null; });
    if (!got) return;
    const mine = new Set(got.one.map((x) => x.signature));
    // a full page from the first reaches back only so far: older than that isn't missing, just past its page. A short
    // one (an empty one too) is its whole history
    const oldest = got.one.length >= limit ? Math.min(...got.one.map((x) => x.slot)) : 0;
    const missing = got.two.filter((x) => !mine.has(x.signature) && x.slot >= oldest && x.blockTime != null && Date.now() - x.blockTime * 1000 >= wait);
    if (!missing.length) return;
    const fresh = missing.filter((x) => !omitTold.has(x.signature));
    for (const x of fresh) omitTold.add(x.signature);
    if (omitTold.size > 10_000) omitTold.clear();
    if (fresh.length) log.alert('rpc-omitted', `${got.hosts[0]} left ${fresh.length} of the hot wallet's transactions off its list that ${got.hosts[1]} has had for over ${Math.round(wait / 60_000)} minute(s) (${fresh.slice(0, 5).map((x) => x.signature).join(', ')}${fresh.length > 5 ? ', …' : ''}). They are read anyway, and any deposit in them is credited once both providers describe it the same way. A provider that leaves transactions off is far behind or hiding deposits: look them up in a block explorer, and if ${got.hosts[0]} is wrong, take it out of RPC_URL / RPC_URL_BACKUP.`, { level: 'error', everyMs: 60 * 60_000 });
    // read them, but not all of them on every look: the second provider's list is its word alone, and one that lies could
    // list made-up transactions, each asked about on every look (200 calls every 20 s), or answer slowly about them so one
    // look ran 100 times RPC_TIMEOUT_MS (25 minutes at the default), with the deposit watcher stopped meanwhile (security
    // round 153). Now one look reads at most OMIT_READS of them and stops after OMIT_BUDGET_MS, one RPC_URL found is read
    // once, and one it says doesn't exist is asked about again after a wait that doubles each time, up to an hour
    const now = Date.now(), t0 = now;
    const due = missing.filter((x) => { const n = omitNext.get(x.signature); return !n || n.at <= now; }).reverse().slice(0, OMIT_READS);
    for (const x of due) {
      if (Date.now() - t0 > OMIT_BUDGET_MS) break;
      const n = omitNext.get(x.signature);
      const found = await watchOne(x).catch((e) => { log.warn('reading a transaction left off the list failed', { signature: x.signature, err: String(e && e.message || e).slice(0, 200) }); return false; });
      const wait = found ? Infinity : Math.min(60 * 60_000, n ? n.wait * 2 : 20_000);
      omitNext.delete(x.signature); omitNext.set(x.signature, { at: Date.now() + wait, wait });
      while (omitNext.size > 10_000) omitNext.delete(omitNext.keys().next().value);
    }
  }
  const omitNext = new Map(), OMIT_READS = 10, OMIT_BUDGET_MS = 20_000;
  // read one look's worth of the oldest gap (newest part first); the gap closes once it has all been read
  async function watchGap() {
    const gaps = await db.tx((t) => t.setting('depositGaps', []));
    if (!gaps.length) return;
    const g = gaps[0];
    const { sigs, complete } = await chain.signaturesSince(g.until, 'confirmed', { ...CFG.depositScan, before: g.before });
    for (let i = sigs.length - 1; i >= 0; i--) if (!(await watchOne(sigs[i]))) return; // not final yet: read it again next look
    await db.tx(async (t) => {
      const now = await t.setting('depositGaps', []);
      const k = now.findIndex((x) => x.until === g.until && x.before === g.before);
      if (k < 0) return;
      if (complete || !sigs.length) now.splice(k, 1); else now[k] = { until: g.until, before: sigs[0].signature };
      await t.putSetting('depositGaps', now);
    });
  }

  // ---- SOL sent to a hot wallet the server no longer uses (RETIRED_HOUSE_ADDRESSES): after a key change, a player who
  // sends to the old address (from the wallet's recent recipients, or a page opened before the change) would otherwise
  // never be found. It is never credited by itself: if the old key got out, whoever has it could send their own SOL
  // there, take it back with the key and withdraw the credit here. Each is set aside for the operator to credit or
  // send back from the current wallet, with an alert.
  async function setAsideRetired(signature, tr, onlyFrom) {
    const out = [];
    const bySender = new Map();
    for (const x of tr.transfers || []) {
      if (!retired.has(x.to) || notDeposits.has(x.from) || (onlyFrom && x.from !== onlyFrom)) continue;
      const k = x.from + ' ' + x.to;
      bySender.set(k, (bySender.get(k) || 0) + x.lamports);
    }
    for (const [k, lamports] of bySender) {
      const [from, to] = k.split(' ');
      out.push(await db.tx(async (t) => {
        if (await t.q(`select 1 from deposits where signature = $1 and address = $2`, [signature, from]).then((r) => r.rowCount)) return { from, lamports, duplicate: true };
        const frozen = screen.has(from);
        // dust from a wallet that never signed in: no review and no alert each, as at the current hot wallet. Each one
        // had both, so anyone could bury the operator's queue and alert channel for a network fee apiece (security round
        // 194: 30 transfers of 1,000 lamports, 30 reviews and 30 alerts). A player who signs in and confirms it on the
        // page still has it set aside (onlyFrom: they have an account by then)
        if (!frozen && lamports < CFG.minDeposit && !(await t.user(from, { create: false }))) {
          t.afterCommit(() => log.alert('retired-dust', `Transfers below the minimum deposit are arriving at ${to}, a hot wallet the server no longer uses, from wallets that have never signed in (latest ${signature}). They aren't listed for review; a flood of them is someone spamming that address.`));
          return { from, lamports, dust: true };
        }
        if (!(await t.insertUnmatched({ signature, from, lamports, slot: tr.slot }))) return { from, lamports, retired: true };
        await t.q(`update unmatched_deposits set status = $3, note = $4 where signature = $1 and from_address = $2`,
          [signature, from, frozen ? 'frozen' : 'open', frozen ? 'blocked wallet, sent to a retired hot wallet ' + to : 'sent to the retired hot wallet ' + to]);
        await t.addReview(frozen ? 'blocked_wallet_deposit' : 'retired_house_deposit', from, signature, { lamports, to });
        t.afterCommit(() => log.alert('retired-house-' + signature, `${(lamports / 1e9).toFixed(4)} SOL arrived from ${from} at ${to}, a hot wallet the server no longer uses (${signature}). It is set aside, not credited: ${frozen ? 'the sender is on the blocked wallets list, so don\'t send it back before taking legal advice' : 'if the old key is still yours, credit it with `npm run admin -- unmatched <signature> <address> credit` (or send it back); if the key got out, check the sender before crediting'}. Move what's left in that wallet to the cold wallet.`, { level: frozen ? 'error' : 'warn', everyMs: 0 }));
        return { from, lamports, retired: true, frozen };
      }));
    }
    return out;
  }
  // a signature the server already knows: a deposit it credited, one set aside, or one of its own sends
  async function knownSignature(signature) {
    const r = await db.pool.query(`select 1 from deposits where signature = $1 union all select 1 from unmatched_deposits where signature = $1
      union all select 1 from withdrawals where signature = $1 or history @> jsonb_build_array(jsonb_build_object('signature', $1::text))
      union all select 1 from transfers where signature = $1 or history @> jsonb_build_array(jsonb_build_object('signature', $1::text))
      union all select 1 from token_deposits where signature = $1 or return_signature = $1 or $1 = any(return_history)
      union all select 1 from settings where key = 'tokenEvacs' and value @> to_jsonb(array[$1::text]) limit 1`, [signature]);
    return r.rowCount > 0;
  }
  // One look reads at most DEPOSIT_SCAN_PAGES x DEPOSIT_SCAN_PAGE of an old address's newest transactions; more than that
  // since the last look is kept as a gap and read in later looks, as the deposit watcher does. They used to be skipped
  // for good (security round 194)
  async function watchRetired() {
    for (const addr of retired) {
      const key = 'retiredCursor:' + addr, gkey = 'retiredGaps:' + addr;
      const readOne = async (x) => {
        if (x.err || (await knownSignature(x.signature))) return true;
        const tr = await chain.readTransfers(x.signature, CFG.depositCommitment);
        if (!tr.found) return false; // not at the deposit commitment yet: look again next time
        if (!tr.failed) await setAsideRetired(x.signature, tr);
        return true;
      };
      const cursor = await db.tx((t) => t.setting(key, null));
      let { sigs, complete } = await chain.signaturesSince(cursor, 'confirmed', { ...CFG.depositScan, address: addr });
      // the first look goes back RETIRED_LOOKBACK_DAYS, not through the wallet's whole history
      if (!cursor) { const from = Date.now() / 1000 - CFG.retiredLookbackDays * 86400; sigs = sigs.filter((x) => x.blockTime == null || x.blockTime >= from); }
      if (!complete && cursor && sigs.length) {
        await db.tx(async (t) => {
          const gaps = await t.setting(gkey, []);
          gaps.push({ until: cursor, before: sigs[0].signature });
          await t.putSetting(gkey, gaps);
        });
        log.alert('retired-gap-' + addr, `More transactions reached ${addr}, a hot wallet the server no longer uses, since the last look than one look reads. The older ones are being read in later looks. A flood of tiny transfers means someone is spamming that address.`);
      }
      for (const x of sigs) {
        if (!(await readOne(x))) break;
        await db.tx((t) => t.putSetting(key, x.signature));
      }
      // one look's worth of the oldest gap (newest part first); the gap closes once it has all been read
      const gaps = await db.tx((t) => t.setting(gkey, []));
      if (!gaps.length) continue;
      const g = gaps[0];
      const r = await chain.signaturesSince(g.until, 'confirmed', { ...CFG.depositScan, address: addr, before: g.before });
      let read = true;
      for (let i = r.sigs.length - 1; i >= 0 && read; i--) read = await readOne(r.sigs[i]);
      if (!read) continue;
      await db.tx(async (t) => {
        const now = await t.setting(gkey, []);
        const k = now.findIndex((x) => x.until === g.until && x.before === g.before);
        if (k < 0) return;
        if (r.complete || !r.sigs.length) now.splice(k, 1); else now[k] = { until: g.until, before: r.sigs[0].signature };
        await t.putSetting(gkey, now);
      });
    }
  }

  // The server signs every transfer from the hot wallet itself and records its signature before sending it (a resend
  // keeps the old one in history), so a transaction the hot wallet signed that isn't on record was made by someone
  // else holding the key. The operator hears at once, and withdrawals pause (PAUSE_ON_UNKNOWN_SEND) so the server stops
  // paying out of a wallet someone else can spend while the operator moves what's left and changes the key.
  async function checkOwnSend(signature, tr) {
    const known = await db.pool.query(`select 1 from withdrawals where signature = $1 or history @> jsonb_build_array(jsonb_build_object('signature', $1::text))
      union all select 1 from transfers where signature = $1 or history @> jsonb_build_array(jsonb_build_object('signature', $1::text))
      union all select 1 from token_deposits where return_signature = $1 or $1 = any(return_history)
      union all select 1 from settings where key = 'tokenEvacs' and value @> to_jsonb(array[$1::text]) limit 1`, [signature]);
    if (known.rowCount) return false;
    const out = (tr.transfers || []).filter((x) => x.from === house);
    const lamports = out.reduce((a, x) => a + x.lamports, 0);
    const to = [...new Set(out.map((x) => x.to))];
    const names = { '11111111111111111111111111111111': 'System', [TOKEN_PROGRAMS[0]]: 'Token', [TOKEN_PROGRAMS[1]]: 'Token-2022', ComputeBudget111111111111111111111111111111: 'compute budget', ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: 'associated token' };
    const progs = (tr.programs || []).filter((p) => p !== 'ComputeBudget111111111111111111111111111111').map((p) => names[p] || p);
    const what = out.length ? `${(lamports / 1e9).toFixed(4)} SOL to ${to.join(', ')}`
      : `a transaction ${tr.payer && tr.payer !== house ? 'that ' + tr.payer + ' paid for and the hot wallet co-signed' : 'that moved no SOL from it'}${progs.length ? ' (programs: ' + progs.join(', ') + ')' : ''}`;
    const paused = await db.tx(async (t) => {
      await t.addReview('unknown_send', house, signature, { lamports, to, failed: !!tr.failed, payer: tr.payer || null, programs: tr.programs || [] });
      await t.audit('system', 'unknown-send', signature, { lamports, to });
      if (!CFG.pauseOnUnknownSend) return false;
      const cur = await t.setting('pause', {});
      if (cur.withdrawals && cur.deposits) return false;
      // deposits too: until someone has looked, players' new SOL would go to an address someone else may hold the key to
      await t.putSetting('pause', { ...cur, withdrawals: true, deposits: true });
      await t.audit('system', 'pause', null, { ...cur, withdrawals: true, deposits: true, why: 'unknown send ' + signature });
      return true;
    });
    const evac = CFG.evacuateOnUnknownSend && !!coldTo();
    log.alert('unknown-send-' + signature, `The hot wallet signed a transaction the server didn't make: ${what}${tr.failed ? ' (it failed on chain)' : ''} (${signature}). If nobody on your team sent it, the hot wallet's key is in someone else's hands: ${evac ? 'what\'s left is being moved to the cold wallet now; ' : 'move what\'s left to the cold wallet (admin evacuate), '}make a new hot wallet key and look at how it got out.${paused ? ' Deposits and withdrawals are paused until you resume them.' : ''}`, { level: 'error', everyMs: 0 });
    // whoever else holds the key can take the rest at any moment: move it first, without waiting for a person
    if (evac) await evacuate('system', 'the hot wallet signed a transaction the server didn\'t make (' + signature + ')').catch((e) => log.error('evacuate failed', { err: String(e.message || e) }));
    return true;
  }

  // ---- sweeps: keep the hot wallet small; everything above HOT_MAX goes to the cold address
  async function sweep() {
    if (!coldTo() || CFG.mock) return null;
    const [hot, out] = await Promise.all([chain.balance(house), pendingOut()]);
    if (hot <= CFG.hotMax) return null;
    const keep = Math.max(CFG.hotTarget, out.w + out.t + CFG.hotMin);
    const lamports = hot - keep - TX_FEE_MARGIN;
    if (lamports < 10_000_000) return null;
    const id = await db.tx(async (t) => {
      await t.q('select pg_advisory_xact_lock(7311002)'); // one sweep at a time across servers
      if ((await t.q(`select 1 from transfers where status in ('queued', 'sending') limit 1`)).rowCount) return null;
      const id = crypto.randomUUID();
      await t.insertTransfer({ id, kind: 'sweep', to: coldTo(), lamports, status: 'queued' });
      await t.audit('system', 'sweep', coldTo(), { lamports, hot });
      return id;
    });
    if (!id) return null;
    log.info('sweeping to the cold wallet', { lamports, to: coldTo() });
    await send('transfers', id);
    return id;
  }

  // ---- evacuate: everything in the hot wallet to the cold wallet, now. For a hot wallet key in someone else's hands:
  // the thief and the house race for what's left, so this sends at once with the highest fee allowed, whatever the
  // pause switches say (it only goes to COLD_ADDRESS, the operator's multisig), and goes ahead of any sweep still waiting.
  // Withdrawals then wait for a top-up from the cold wallet, under a new hot wallet key.
  async function evacuate(by, why) {
    if (!coldTo()) return { error: 'COLD_ADDRESS is not set, so there is nowhere safe to move it' };
    // the tokens the hot wallet holds (players' sends by mistake, waiting to go back) go too, in a transaction of their
    // own handed off first, so a token account that can't be moved never holds up the SOL (security launch round 97)
    const toks = await evacTokens(by).catch((e) => { log.error('evacuate: moving the tokens failed', { err: String(e.message || e) }); return null; });
    const r = await db.tx(async (t) => {
      await t.q(`select pg_advisory_xact_lock(${SEND_LOCK})`);
      const open = (await t.q(`select id, kind, status from transfers where status in ('queued', 'sending') for update`)).rows;
      const mine = open.find((x) => x.kind === 'evacuate' && x.status === 'queued');
      if (mine) return { id: mine.id, again: true };
      // a sweep that hasn't been signed yet would go the same way: drop it, so the whole balance goes in one transaction
      for (const x of open) if (x.status === 'queued') await t.setTransfer(x.id, { status: 'empty', error: 'Replaced by an evacuation' });
      const id = crypto.randomUUID();
      await t.insertTransfer({ id, kind: 'evacuate', to: coldTo(), lamports: EVAC_MIN, status: 'queued' }); // the amount is set when it is signed
      await t.audit(by, 'evacuate', coldTo(), { why: why || null });
      // withdrawals would only wait for a top-up and alert about it, and deposits would send players' new SOL to the
      // address whose key someone else holds: pause both until the operator has a new key in (security launch round 98).
      // The key is remembered, so neither resumes on it without being forced (admin /pause)
      const cur = await t.setting('pause', {});
      if (!cur.withdrawals || !cur.deposits) { await t.putSetting('pause', { ...cur, withdrawals: true, deposits: true }); await t.audit(by, 'pause', null, { ...cur, withdrawals: true, deposits: true, why: 'evacuation' }); }
      const gone = await t.setting('evacuatedHot', []);
      if (!gone.includes(house)) await t.putSetting('evacuatedHot', [...gone, house].slice(-50));
      return { id, again: false };
    });
    if (!r.again) log.alert('evacuate-' + r.id, `Moving everything in the hot wallet to the cold wallet (${coldTo()}) now${why ? ': ' + why : ''}. Deposits and withdrawals are paused, and won't resume on this key: make a new hot wallet key, restart with it and top it up from the cold wallet.`, { level: 'error', everyMs: 0 });
    await send('transfers', r.id, { urgent: true });
    const row = (await db.pool.query(`select id, status, lamports, signature, error from transfers where id = $1`, [r.id])).rows[0];
    return { transfer: row.id, status: row.status, lamports: Number(row.lamports), signature: row.signature, error: row.error, ...(toks ? { tokens: toks } : {}) };
  }
  // hand the hot wallet's token accounts to the cold wallet. Only accounts holding something and not frozen by their
  // token's issuer, and not a Token-2022 account whose owner is fixed (those the operator moves by hand): any of those
  // would fail the whole transaction. The signature is recorded before the broadcast, so the watcher knows the send as
  // the server's own, and the SOL evacuation leaves back exactly this transaction's fee.
  let evacKeep = 0;
  async function evacTokens(by) {
    const cold = coldTo();
    const [accounts, bh, recent] = await Promise.all([chain.tokenAccounts(), chain.latestBlockhash(), chain.recentFees()]);
    const held = accounts.filter((a) => BigInt(a.amount) > 0n);
    const move = held.filter((a) => a.state === 1 && !a.fixedOwner).slice(0, 20), left = held.filter((a) => !move.includes(a));
    if (left.length) log.alert('evacuate-tokens-left', `${left.length} token account(s) of the hot wallet can't be handed to the cold wallet by the evacuation (${left.map((a) => a.account + (a.state === 2 ? ' frozen by its issuer' : a.fixedOwner ? ' Token-2022, owner fixed' : '')).join(', ')}). Move what they hold by hand (a transfer signed by the hot wallet key) before whoever else holds the key does.`, { level: 'error', everyMs: 0 });
    if (!move.length || !bh) return move.length ? { moved: 0, left: held.length, error: 'No second RPC provider is answering to check the chain' } : (held.length ? { moved: 0, left: held.length } : null);
    const fee = feeFor(recent, 10, CFG); // racing whoever else holds the key, like the SOL
    const s = chain.signTokenOwners(move, cold, bh, fee);
    await db.tx(async (t) => {
      const known = await t.setting('tokenEvacs', []);
      await t.putSetting('tokenEvacs', [...known, s.signature].slice(-200));
      await t.q(`update token_deposits set status = 'evacuated', note = $2, updated_at = now() where account = any($1) and status = 'open'`,
        [move.map((a) => a.account), 'handed to the cold wallet ' + cold + ' by the evacuation (' + s.signature + '): send it back from there']);
      await t.audit(by, 'evacuate.tokens', cold, { accounts: move.map((a) => ({ account: a.account, mint: a.mint, amount: a.amount })), signature: s.signature });
    });
    evacKeep = tokenOwnersFee(move.length, fee);
    try { await chain.broadcast(s.raw); }
    catch (e) {
      log.alert('evacuate-tokens-' + s.signature, `Handing the hot wallet's token accounts to the cold wallet was refused by the network: ${String(e.message || e).slice(0, 200)}. Move them by hand.`, { level: 'error', everyMs: 0 });
      return { moved: 0, left: held.length, signature: s.signature, error: String(e.message || e).slice(0, 200) };
    }
    log.alert('evacuate-tokens-' + s.signature, `${move.length} token account(s) of the hot wallet are being handed to the cold wallet (${cold}) in ${s.signature}. Tokens players sent by mistake are sent back from there now, by hand.`, { level: 'error', everyMs: 0 });
    return { moved: move.length, left: left.length, signature: s.signature };
  }

  // ---- operator alerts
  async function watchHealth() {
    if (CFG.mock) return;
    const hot = await chain.balance(house);
    if (hot < CFG.hotMin) log.alert('hot-min', `The hot wallet is down to ${(hot / 1e9).toFixed(3)} SOL (alert level ${(CFG.hotMin / 1e9).toFixed(3)}). Top it up from the cold wallet.`, { everyMs: 60 * 60 * 1000 });
    const stuck = (await db.pool.query(`select count(*)::int as n from withdrawals where status in ('queued', 'sending') and created_at < now() - interval '10 minutes'`)).rows[0].n;
    if (stuck) log.alert('withdrawals-stuck', `${stuck} withdrawal(s) have waited more than 10 minutes to send.`);
    const review = (await db.pool.query(`select count(*)::int as n from withdrawals where status = 'review'`)).rows[0].n;
    if (review) log.alert('withdrawals-review', `${review} withdrawal(s) are waiting for review.`, { everyMs: 4 * 60 * 60 * 1000 });
  }

  // ---- the database behind the chain: a backup restored onto the live server (after a lost disk, a bad migration),
  // or a database rolled back some other way. A withdrawal still queued in the backup but sent after it would be signed
  // and sent again, and a player whose withdrawal came after the backup gets their balance back to withdraw again. Before
  // anything is signed, the start check reads the hot wallet's transactions since the watcher's last look (or the last
  // BEHIND_SCAN): any the hot wallet signed that the database has no record of are matched to a withdrawal or transfer
  // still waiting with the same address and amount (marked sent with it, so it isn't paid twice); if there were any,
  // withdrawals are paused and the operator is told what's left over (admin behind).
  // Transactions from before this database existed (a new database for a hot wallet with history) aren't its business.
  const checked = { done: !!CFG.mock };
  let checking = null;
  const matched = []; // kept across tries: a try cut short (a transaction not readable yet) has already marked these sent
  const startCheck = () => (checked.done ? Promise.resolve() : (checking ||= runStartCheck().finally(() => { checking = null; })));
  const bootAt = new Date();
  async function runStartCheck() {
    // a database that had never sent anything before this start (a new one) has nothing that could be paid twice
    const before = await db.pool.query(`select 1 from withdrawals where created_at < $1 union all select 1 from transfers where created_at < $1 limit 1`, [bootAt]);
    if (!before.rowCount) { checked.done = true; return; }
    const cursor = await db.tx((t) => t.setting('depositCursor', null));
    const born = (await db.pool.query(`select min(at) as at from schema_migrations`)).rows[0].at;
    const bornS = born ? new Date(born).getTime() / 1000 : 0;
    const { sigs } = cursor ? await chain.signaturesSince(cursor, 'confirmed', CFG.depositScan) : await chain.signaturesSince(null, 'confirmed', { pages: 1, limit: CFG.behindScan });
    const unmatched = [];
    for (const x of sigs) {
      if (x.blockTime != null && x.blockTime < bornS - 120) continue; // two minutes' slack: block times are whole seconds, and estimates
      if (await knownSignature(x.signature)) continue;
      let tr = await chain.readTransfers(x.signature, 'confirmed');
      for (let i = 0; i < 5 && !tr.found; i++) { await sleep(500); tr = await chain.readTransfers(x.signature, 'confirmed'); }
      if (!tr.found) throw new Error('start check: ' + x.signature + ' not readable yet'); // tried again in 10 s
      const outs = (tr.transfers || []).filter((y) => y.from === house);
      if (!signedByHouse(tr)) continue; // a deposit or someone else's transaction
      if (tr.failed || !outs.length) { unmatched.push({ signature: x.signature, failed: !!tr.failed, lamports: 0, to: null }); continue; }
      for (const o of outs) {
        const m = await db.tx(async (t) => {
          await t.q(`select pg_advisory_xact_lock(${SEND_LOCK})`);
          for (const [table, col, states] of [['withdrawals', 'address', ['queued', 'sending', 'review']], ['transfers', 'to_address', ['queued', 'sending']]]) {
            const r = (await t.q(`select id from ${table} where ${col} = $1 and lamports = $2 and status = any($3) order by created_at limit 1 for update`, [o.to, o.lamports, states])).rows[0];
            if (!r) continue;
            await t.q(`update ${table} set status = 'sent', sent_at = now(), landed_slot = $3, error = null, updated_at = now(),
              history = history || jsonb_build_array(jsonb_build_object('signature', signature::text, 'error', 'matched on chain at start: the database was behind', 'at', now())),
              signature = $2 where id = $1`, [r.id, x.signature, Number.isSafeInteger(tr.slot) ? tr.slot : null]);
            await t.audit('system', 'behind.matched', r.id, { table, signature: x.signature, to: o.to, lamports: o.lamports });
            return { table, id: r.id };
          }
          return null;
        });
        if (m) matched.push({ ...m, signature: x.signature, to: o.to, lamports: o.lamports });
        else {
          const player = (await db.pool.query(`select 1 from users where address = $1`, [o.to])).rowCount > 0;
          unmatched.push({ signature: x.signature, to: o.to, lamports: o.lamports, player });
        }
      }
    }
    if (matched.length || unmatched.length) {
      const paused = await db.tx(async (t) => {
        await t.putSetting('behind', { at: new Date().toISOString(), matched, unmatched });
        await t.audit('system', 'behind', null, { matched: matched.length, unmatched: unmatched.length });
        const cur = await t.setting('pause', {});
        if (cur.withdrawals) return false;
        await t.putSetting('pause', { ...cur, withdrawals: true });
        await t.audit('system', 'pause', null, { ...cur, withdrawals: true, why: 'the database is behind the chain' });
        return true;
      });
      const toPlayers = unmatched.filter((u) => u.player);
      log.alert('db-behind', `The database is behind the chain: the hot wallet sent ${matched.length + unmatched.length} transfer(s) it has no record of. ${matched.length ? `${matched.length} matched a withdrawal or transfer still waiting in it and ${matched.length === 1 ? 'is' : 'are'} marked sent, so ${matched.length === 1 ? 'it isn\'t' : 'they aren\'t'} paid twice. ` : ''}${paused ? 'Withdrawals are paused. ' : 'Withdrawals stay paused. '}If you restored a backup, follow "Restoring a backup" in docs/LAUNCH.md: ${toPlayers.length ? `${toPlayers.length} send(s) to players' wallets match nothing, probably withdrawals asked for after the backup, so those balances are too high` : 'nothing else is left over'} (npm run admin -- behind). If you didn't restore anything, someone else may hold the hot wallet's key: run admin evacuate.`, { level: 'error', everyMs: 0 });
    }
    checked.done = true;
    log.info('start check done: nothing is signed before it', { looked: sigs.length, matched: matched.length, unmatched: unmatched.length });
  }

  // ---- tokens sent to the hot wallet by mistake. The game only takes SOL, but a player can send USDC (or any token)
  // to the house's address from their wallet app. The wallet sends it to a token account the hot wallet owns, and
  // after the first one those transfers don't even name the hot wallet, so the deposit watcher never sees them and
  // the player's support request would find nothing on record. So every few minutes the server lists the hot wallet's
  // token accounts and reads each one's new transactions: each arrival is recorded (never credited), with a review and
  // an alert, until the operator sends it back to the token account it came from (returnToken) or marks it handled.
  // tokens with real value: an arrival from anyone gets its own review and alert (it may be a player's, sent from an
  // exchange). USDC and USDT on mainnet, and TOKEN_ALERT_MINTS
  const STABLE_MINTS = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
  const VALUABLE_MINTS = new Set([...STABLE_MINTS, ...(CFG.tokenAlertMints || [])]);
  // under 1 USDC or USDT is dust: a stranger sent 0.000001 USDC 30 times and got 30 reviews and 30 alerts, burying the
  // real ones as round 149's spam tokens did (security round 195). Mints in TOKEN_ALERT_MINTS keep every arrival: what
  // one unit of them is worth isn't known here
  const valuable = (x) => VALUABLE_MINTS.has(x.mint) && !(STABLE_MINTS.has(x.mint) && BigInt(x.delta) < 10n ** BigInt(x.decimals || 0));
  async function recordTokens(signature, tr, programOf) {
    const out = [];
    for (const x of tr.tokens || []) {
      if (x.owner !== house || !(BigInt(x.delta) > 0n)) continue;
      const src = (tr.tokens || []).find((y) => y.mint === x.mint && BigInt(y.delta) < 0n && y.owner !== house);
      const from = src ? src.owner : null;
      const program = x.program || programOf(x.account);
      if (!TOKEN_PROGRAMS.includes(program)) continue;
      const frozen = !!from && screen.has(from);
      out.push(await db.tx(async (t) => {
        const r = await t.q(`insert into token_deposits (signature, account, mint, program, amount, decimals, from_address, from_account, slot, status, note)
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict do nothing`,
          [signature, x.account, x.mint, program, x.delta, x.decimals, from, src ? src.account : null, tr.slot || null, frozen ? 'frozen' : 'open', frozen ? 'blocked wallet' : null]);
        if (!r.rowCount) return { account: x.account, duplicate: true };
        const amt = tokenText(x.delta, x.decimals);
        // a token from a wallet that never signed in, and not one with real value: most are spam airdrops, and anyone can
        // send one for a network fee, so each one's own review and alert let a stranger bury the real ones (security
        // round 149). It's on record for support to find (admin tokens), and the operator hears of them together
        // A wallet counts as a player's once it has paid SOL in (a deposit, or a balance moved to it), not once it has signed
        // in (security round 289): signing in is free, so a wallet that signed in and sent a made-up token 100 times for
        // network fees got 100 reviews and used up the alert budget, and a stranger's real USDC alert behind them was held
        const player = !!from && !!(await t.user(from, { create: false })) &&
          (await t.q(`select 1 from ledger where address = $1 and kind in ('deposit', 'move-in', 'faucet') limit 1`, [from])).rows.length > 0;
        if (!frozen && !valuable(x) && !player) {
          const n = Number((await t.q(`select count(*)::int as n from token_deposits d where status = 'open' and (from_address is null or not exists (select 1 from ledger l where l.address = d.from_address and l.kind in ('deposit', 'move-in', 'faucet')))`)).rows[0].n);
          t.afterCommit(() => log.alert('token-strangers', `${n} token arrival(s) from wallets that have never signed in or paid SOL in are on record (latest: ${amt} of mint ${x.mint}, ${signature}). Most are spam airdrops and are safe to leave; a player who says they sent one can be found with \`npm run admin -- tokens\`. The game only takes SOL, so none is credited.`, { level: 'info', everyMs: 3_600_000 }));
          return { account: x.account, mint: x.mint, amount: x.delta, from, stranger: true };
        }
        // a player's token of no known value: one open review per wallet (round 289), the rest are on record beside it
        if (!frozen && !valuable(x) && (await t.q(`select 1 from reviews where kind = 'token_deposit' and address = $1 and status = 'open' limit 1`, [from])).rows.length) {
          return { account: x.account, mint: x.mint, amount: x.delta, from, joined: true };
        }
        await t.addReview(frozen ? 'blocked_wallet_token' : 'token_deposit', from || house, signature, { mint: x.mint, amount: x.delta, decimals: x.decimals });
        t.afterCommit(() => log.alert('token-' + signature + '-' + x.account, `${amt} of a token (mint ${x.mint}) arrived at the hot wallet${from ? ' from ' + from : ''} (${signature}). The game only takes SOL, so it isn't credited. ${frozen ? 'The sender is on the blocked wallets list: don\'t send it back before taking legal advice.' : from ? `Send it back with \`npm run admin -- tokens return ${signature}\` once you've checked it's theirs.` : 'The sender couldn\'t be read from the transaction: look it up before doing anything with it.'}`, { level: frozen ? 'error' : 'warn', everyMs: 0 }));
        return { account: x.account, mint: x.mint, amount: x.delta, from, frozen };
      }));
    }
    return out;
  }
  // One look reads at most TOKEN_SCAN (5 pages of 100) of a token account's newest transactions. If more reached it since
  // the last look, the older ones are kept as a gap and read in later looks, as the deposit watcher does: they used to
  // be skipped for good, so 501 tiny transfers from a stranger (about 0.003 SOL in fees) hid a player's USDC sent just
  // before them, with no record, review or alert for support to find (security round 193). Recording is keyed by
  // (signature, token account), so reading one twice or out of order changes nothing.
  const TOKEN_SCAN = { pages: 5, limit: 100 };
  async function watchTokens() {
    const accounts = await chain.tokenAccounts();
    const programs = new Map(accounts.map((a) => [a.account, a.program]));
    for (const a of accounts) {
      const key = 'tokenCursor:' + a.account, gkey = 'tokenGaps:' + a.account;
      const readOne = async (s) => {
        const tr = await chain.readTransfers(s.signature, CFG.depositCommitment);
        if (!tr.found) return false; // not final yet: read again next time
        // the hot wallet paid for it: one of the server's own returns (the deposit watcher checks those)
        if (!tr.failed && !signedByHouse(tr)) await recordTokens(s.signature, tr, (acct) => programs.get(acct));
        return true;
      };
      const cursor = await db.tx((t) => t.setting(key, null));
      const { sigs, complete } = await chain.signaturesSince(cursor, 'confirmed', { ...TOKEN_SCAN, address: a.account });
      if (!complete && cursor && sigs.length) {
        await db.tx(async (t) => {
          const gaps = await t.setting(gkey, []);
          gaps.push({ until: cursor, before: sigs[0].signature });
          await t.putSetting(gkey, gaps);
        });
        log.alert('token-gap-' + a.account, `More transactions reached the hot wallet's token account ${a.account} since the token watcher's last look than one look reads. The older ones are being read in later looks. A flood of tiny token transfers means someone is spamming it.`);
      }
      for (const s of sigs) {
        if (!(await readOne(s))) break;
        await db.tx((t) => t.putSetting(key, s.signature));
      }
      // one look's worth of the oldest gap (newest part first); the gap closes once it has all been read
      const gaps = await db.tx((t) => t.setting(gkey, []));
      if (!gaps.length) continue;
      const g = gaps[0];
      const r = await chain.signaturesSince(g.until, 'confirmed', { ...TOKEN_SCAN, address: a.account, before: g.before });
      let read = true;
      for (let i = r.sigs.length - 1; i >= 0 && read; i--) read = await readOne(r.sigs[i]);
      if (!read) continue;
      await db.tx(async (t) => {
        const now = await t.setting(gkey, []);
        const k = now.findIndex((x) => x.until === g.until && x.before === g.before);
        if (k < 0) return;
        if (r.complete || !r.sigs.length) now.splice(k, 1); else now[k] = { until: g.until, before: r.sigs[0].signature };
        await t.putSetting(gkey, now);
      });
    }
  }
  const tokenText = (raw, decimals) => {
    const v = BigInt(raw), d = 10n ** BigInt(decimals || 0);
    const frac = decimals ? (v % d).toString().padStart(decimals, '0').replace(/0+$/, '') : '';
    return (v / d).toString() + (frac ? '.' + frac : '');
  };
  // send a recorded token back to the token account it came from. The signature is recorded before the broadcast, so
  // the deposit watcher knows the hot wallet's send as its own; asked again while one is out, it checks that one first
  // and only signs a new one once the old can never land.
  async function returnToken(by, signature, account, why) {
    const q = account ? [`signature = $1 and account = $2`, [signature, account]] : [`signature = $1`, [signature]];
    const rows = (await db.pool.query(`select * from token_deposits where ${q[0]}`, q[1])).rows;
    if (!rows.length) return { error: 'No token arrival on record with that signature', status: 404 };
    if (rows.length > 1) return { error: 'That transaction brought more than one token: name the token account too', status: 400 };
    const d = rows[0];
    if (d.status === 'returned') return { error: 'Already sent back (' + d.return_signature + ')', status: 400 };
    if (d.status === 'frozen') return { error: 'The sender is on the blocked wallets list: take legal advice before sending anything to them', status: 400 };
    if (d.status === 'evacuated') return { error: 'It went to the cold wallet with the evacuation: send it back from there, by hand', status: 400 };
    if (d.status !== 'open' && d.status !== 'returning') return { error: 'Already ' + d.status, status: 400 };
    if (!d.from_account) return { error: 'The token account it came from couldn\'t be read from the transaction, so it can\'t be sent back automatically', status: 400 };
    if (d.return_signature) {
      const [st] = await chain.statuses([d.return_signature]);
      if (st && !st.err) return await settleReturn(d, st);
      if (!st) {
        const fin = await chain.finalizedInfo();
        if (!(fin.height > Number(d.return_last_valid))) return { status: 202, ok: true, state: 'returning', signature: d.return_signature, message: 'The return is on its way; ask again in a minute' };
      }
      if (chain.secondLook && (await chain.secondLook(d.return_signature, d.return_last_valid, !!st)) !== 'gone')
        return { status: 202, ok: true, state: 'returning', signature: d.return_signature, message: 'The last return may still have landed: a second RPC provider hasn\'t confirmed it\'s gone yet, so it isn\'t sent again. Ask again in a minute' };
    }
    const [bh, recent] = await Promise.all([chain.latestBlockhash(), chain.recentFees()]);
    if (!bh) return { status: 202, ok: true, state: d.return_signature ? 'returning' : 'open', message: 'No second RPC provider is answering to check the chain, so the return waits. Ask again in a minute' };
    const job = await db.tx(async (t) => {
      const cur = (await t.q(`select * from token_deposits where signature = $1 and account = $2 for update`, [d.signature, d.account])).rows[0];
      if (!cur || (cur.return_signature || null) !== (d.return_signature || null) || !['open', 'returning'].includes(cur.status)) return null;
      const s = chain.signTokenTransfer({ source: d.account, mint: d.mint, dest: d.from_account, amount: d.amount, decimals: d.decimals, program: d.program }, bh, feeFor(recent, 0, CFG));
      await t.q(`update token_deposits set status = 'returning', return_signature = $3, return_last_valid = $4,
        return_history = case when return_signature is null then return_history else return_history || return_signature end, updated_at = now()
        where signature = $1 and account = $2`, [d.signature, d.account, s.signature, s.lastValid]);
      await t.audit(by, 'token.return', d.signature, { account: d.account, mint: d.mint, amount: String(d.amount), to: d.from_account, returnSignature: s.signature, why: why || null });
      return s;
    });
    if (!job) return { error: 'Someone else is sending it back right now', status: 409 };
    try { await chain.broadcast(job.raw); }
    catch (e) {
      log.warn('token return: broadcast failed, waiting for the chain to settle it', { signature: d.signature, returnSignature: job.signature, err: e });
      return { status: 502, error: 'The network refused the return: ' + String(e.message || e).slice(0, 200) + '. Nothing was sent; it can be tried again once the transaction has expired' };
    }
    for (let i = 0; i < 40; i++) {
      const [st] = await chain.statuses([job.signature]);
      if (st && st.err) return { status: 502, error: 'The return failed on chain: ' + JSON.stringify(st.err) };
      if (st && (st.status === 'finalized' || (st.status === 'confirmed' && CFG.withdrawCommitment !== 'finalized'))) return await settleReturn({ ...d, return_signature: job.signature }, st);
      await new Promise((r) => setTimeout(r, 500));
    }
    return { status: 202, ok: true, state: 'returning', signature: job.signature, message: 'Sent; it hasn\'t landed yet. Ask again in a minute' };
  }
  async function settleReturn(d, st) {
    if (st.status !== 'finalized' && !(st.status === 'confirmed' && CFG.withdrawCommitment !== 'finalized')) return { status: 202, ok: true, state: 'returning', signature: d.return_signature, message: 'Landed, not final yet' };
    await db.tx(async (t) => {
      const u = await t.q(`update token_deposits set status = 'returned', updated_at = now() where signature = $1 and account = $2 and status = 'returning' and return_signature = $3`, [d.signature, d.account, d.return_signature]);
      if (u.rowCount) await t.audit('system', 'token.returned', d.signature, { returnSignature: d.return_signature });
    });
    return { ok: true, state: 'returned', signature: d.return_signature };
  }

  // ---- the loops
  // the jobs runner (lib/jobs.mjs) alerts when a loop keeps failing or stops finishing; soon: run right after a restart,
  // to pick up what was in flight
  const own = jobs || createJobs(log);
  const every = (ms, name, fn, soon = true) => own.every(ms, name, fn, { soon });
  function start() {
    if (!checked.done) every(10_000, 'start check', startCheck);
    every(CFG.mock ? 1000 : 5000, 'withdrawal queue', processQueue);
    every(CFG.mock ? 1000 : 10_000, 'reconcile', reconcile);
    if (!CFG.mock && CFG.watchDeposits) every(20_000, 'deposit watcher', watchDeposits);
    if (!CFG.mock && CFG.watchDeposits && retired.size) every(60_000, 'retired wallet watcher', watchRetired);
    if (!CFG.mock) every(60_000, 'sweep', sweep, false);
    if (!CFG.mock) every(60_000, 'health', watchHealth);
    if (!CFG.mock && CFG.tokenScanMs) every(CFG.tokenScanMs, 'token watcher', watchTokens);
  }
  const stop = () => { if (!jobs) own.stop(); };
  return { send, kick, startCheck, checked, watchTokens, returnToken, tokenText, reconcile, processQueue, creditTransfers, setAsideRetired, watchDeposits, watchRetired, sweep, evacuate, watchHealth, start, stop, notDeposits, retired };
}
