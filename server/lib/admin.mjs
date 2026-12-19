// The operator's API, under /api/admin, behind ADMIN_TOKEN (and ADMIN_IPS if set). Without ADMIN_TOKEN it doesn't
// exist. Every change is written to the audit table. scripts/admin.mjs is a command-line client for it.
import express from 'express';
import { safeEqual, createLimiter, logPath } from './http.mjs';
import { validAddress } from './chain.mjs';
import { botScore, swishReset } from './botcheck.mjs';
import { sharpReset } from './sharp.mjs';

export function mountAdmin(app, ctx) {
  const { tx, db, chain, payments, CFG, log, wrap, HttpError, bankroll, settlePots, resetPauses, publicMe, marksBack } = ctx;
  const bad = (m) => new HttpError(400, m);
  const r = express.Router();
  const limit = createLimiter(CFG);
  r.use(limit('admin', 120, 60_000));
  r.use((req, res, next) => {
    if (!CFG.adminToken) return res.status(404).json({ error: 'Not found' });
    if (CFG.adminIps.length && !CFG.adminIps.includes(req.ip)) return res.status(403).json({ error: 'Forbidden' });
    const h = req.get('authorization') || '';
    if (!h.startsWith('Bearer ') || !safeEqual(h.slice(7), CFG.adminToken)) {
      log.warn('admin sign-in refused', { ip: req.ip, p: logPath(req) });
      return res.status(401).json({ error: 'Unauthorized' });
    }
    res.locals.who = 'admin';
    next();
  });
  const actor = (req) => 'admin@' + req.ip;
  // a change that opens a money path (a hold released, a limit lifted, an identity verified) is told to the owner after
  // it commits, naming who made it: with a leaked admin token these are the steps before money leaves
  const tellOwner = (t, req, text) => { const by = actor(req); t.afterCommit(() => log.alert('admin-' + Date.now() + Math.random(), text + ' by ' + by, { everyMs: 0 })); };
  const addr = (a) => { if (!validAddress(a)) throw bad('Invalid address'); return a; };
  const resolveRefs = (t, ref, by, note) => t.q(`update reviews set status = 'resolved', resolved_at = now(), resolved_by = $2, note = $3 where ref = $1 and status = 'open'`, [String(ref), by, note || null]);

  r.get('/overview', wrap(async () => {
    const b = await bankroll({ fresh: true });
    const q = async (sql, args) => (await db.pool.query(sql, args)).rows;
    const [counts] = await q(`select
      (select count(*) from users)::int as users,
      (select count(*) from runs where status in ('playing', 'checkpoint'))::int as open_runs,
      (select count(*) from withdrawals where status = 'review')::int as w_review,
      (select count(*) from withdrawals where status = 'queued')::int as w_queued,
      (select count(*) from withdrawals where status = 'sending')::int as w_sending,
      (select count(*) from reviews where status = 'open')::int as reviews,
      (select count(*) from unmatched_deposits where status = 'open')::int as unmatched,
      (select count(*) from users where jsonb_typeof(hold) = 'object')::int as held, -- a released hold is saved as JSON null (round 341)
      (select count(*) from users where jsonb_typeof(flagged) = 'object')::int as limited`);
    const s = await tx(async (t) => ({ pause: await t.setting('pause', {}), houseRake: Number(await t.setting('houseRake', 0)), missionPaid: Number(await t.setting('missionPaid', 0)), rakebackPaid: Number(await t.setting('rakebackPaid', 0)), trophyPaid: Number(await t.setting('trophyPaid', 0)) }));
    return { network: CFG.network, house: chain.address, cold: CFG.coldAddress || null, access: CFG.access, bankroll: b, counts, ...s };
  }));

  r.get('/reviews', wrap(async () => {
    const q = async (sql) => (await db.pool.query(sql)).rows;
    return {
      // Holds and limits first: the withdrawal list below already shows every withdrawal in review with its reasons, so
      // their review rows come after, and voided levels last. Ordered by id alone, 500 cheap withdrawals of 0.01 SOL from a
      // limited account (its own money, handed back when rejected) put a later hold off the list (round 331).
      reviews: await q(`select * from reviews where status = 'open' order by case kind when 'hold' then 0 when 'flag' then 1 when 'void' then 3 else 2 end, id limit 500`),
      // how many are open of each kind, so a list cut at 500 says what it left out
      open: Object.fromEntries((await q(`select kind, count(*)::int as n from reviews where status = 'open' group by kind`)).map((x) => [x.kind, x.n])),
      withdrawals: await q(`select w.*, u.balance, u.flagged, u.hold, u.kyc from withdrawals w join users u on u.address = w.address where w.status = 'review' order by w.created_at`),
      unmatched: await q(`select * from unmatched_deposits where status = 'open' order by created_at`)
    };
  }));
  r.post('/reviews/:id/resolve', wrap(async (req) => tx(async (t) => {
    // Review ids are whole numbers: anything else (a typo, 1.5, 1e30) is simply not found, not a database error.
    if (!/^\d{1,15}$/.test(String(req.params.id))) throw new HttpError(404, 'No open review with that id');
    const u = await t.q(`update reviews set status = 'resolved', resolved_at = now(), resolved_by = $2, note = $3 where id = $1 and status = 'open' returning id`, [Number(req.params.id), actor(req), (req.body || {}).note || null]);
    if (!u.rowCount) throw new HttpError(404, 'No open review with that id');
    await t.audit(actor(req), 'review.resolve', String(req.params.id), req.body || {});
    return { ok: true };
  })));

  // ---- withdrawals waiting for review
  r.post('/withdrawals/:id/approve', wrap(async (req) => {
    const id = req.params.id;
    await tx(async (t) => {
      const w = await t.withdrawal(id);
      if (!w) throw new HttpError(404, 'No such withdrawal');
      if (w.status !== 'review') throw bad('That withdrawal is ' + w.status + ', not waiting for review');
      await t.setWithdrawal(id, { status: 'queued', reviewed_by: actor(req), auto: false });
      // a person has seen how far ahead this player is: the WIN_REVIEW_LAMPORTS review counts on from here (server.mjs).
      // Only withdrawals approved or sent count: another one still waiting may yet be rejected and refunded (round 126)
      const u = await t.user(w.address, { create: false });
      if (u) u.winSeen = Math.max(u.winSeen || 0, Number(await t.sentTotal(w.address)) - Number(await t.paidInTotal(w.address)));
      await resolveRefs(t, id, actor(req), 'approved');
      await t.audit(actor(req), 'withdrawal.approve', id, { lamports: w.lamports, address: w.address, note: (req.body || {}).note });
      // money leaves on this one call, past every automatic check that held it, so the owner hears about each one
      const by = actor(req);
      t.afterCommit(() => log.alert('approve-' + id, `Held withdrawal of ${Number(w.lamports) / 1e9} SOL to ${w.address} approved by ${by}`, { everyMs: 0 }));
    });
    return { ok: true, withdrawal: await payments.kick(id).catch(() => null) };
  }));
  r.post('/withdrawals/:id/reject', wrap(async (req) => tx(async (t) => {
    const id = req.params.id, note = (req.body || {}).note || null;
    const w = await t.withdrawal(id);
    if (!w) throw new HttpError(404, 'No such withdrawal');
    if (!['review', 'queued'].includes(w.status)) throw bad('Only a withdrawal waiting for review or still queued can be rejected (this one is ' + w.status + ')');
    const u = await t.user(w.address);
    await t.setWithdrawal(id, { status: 'rejected', reviewed_by: actor(req), error: note });
    await t.credit(u, w.lamports, 'withdraw_refund', id); // back to the player's balance
    await resolveRefs(t, id, actor(req), 'rejected');
    await t.audit(actor(req), 'withdrawal.reject', id, { lamports: w.lamports, address: w.address, note });
    return { ok: true, ...publicMe(u) };
  })));

  // ---- players
  r.get('/users/:address', wrap(async (req) => {
    const a = addr(req.params.address);
    const q = async (sql) => (await db.pool.query(sql, [a])).rows;
    const u = await tx((t) => t.peekUser(a));
    if (!u) throw new HttpError(404, 'No such player');
    return {
      user: { ...u, bot: botScore(u.bot) },
      ledgerCheck: (await q(`select coalesce(sum(delta), 0)::bigint as sum from ledger where address = $1`))[0].sum === u.balance,
      // the newest 100 rows, plus the rows of any run a hold, limit or void review points to, and totals by kind over the
      // whole ledger: a held player's small runs and withdrawals would otherwise put what it paid in and the payout it was
      // held for off this page (round 338)
      ledger: await q(`select id, delta, kind, ref, balance_after, created_at from ledger where address = $1 and (id in (select id from ledger where address = $1 order by id desc limit 100)
          or ref in (select ref from reviews where address = $1 and kind in ('hold', 'flag', 'void') and ref is not null order by id desc limit 50))
        order by id desc`),
      ledgerTotals: await q(`select kind, count(*)::int as n, sum(delta)::bigint as sum from ledger where address = $1 group by kind order by kind`),
      // the newest 20 runs, and any run that a hold, limit or void review of the account points to: a held player could
      // otherwise play 20 small runs after a big win to put the run it was held for off this page (round 332)
      runs: (await q(`select doc from runs where address = $1 and (id in (select id from runs where address = $1 order by created_at desc limit 20)
          or id::text in (select ref from reviews where address = $1 and kind in ('hold', 'flag', 'void') and ref is not null order by id desc limit 50))
        order by created_at desc`)).map((x) => { const { serverSeed, ...d } = x.doc; return { ...d, serverSeed: ['playing', 'checkpoint'].includes(d.status) ? undefined : serverSeed }; }),
      // every withdrawal waiting for review stays on the page, however many newer ones there are (round 338)
      withdrawals: await q(`select * from withdrawals where address = $1 and (id in (select id from withdrawals where address = $1 order by created_at desc limit 50)
          or id in (select id from withdrawals where address = $1 and status = 'review' order by created_at limit 500)) order by created_at desc`),
      deposits: await q(`select * from deposits where address = $1 order by created_at desc limit 50`),
      // open holds and limits first, so 50 withdrawals in review made after a hold don't put it off this page (round 332)
      reviews: await q(`select * from reviews where address = $1 order by (status = 'open' and kind in ('hold', 'flag')) desc, id desc limit 50`)
    };
  }));
  const userAction = (name, fn) => r.post('/users/:address/' + name, wrap(async (req) => tx(async (t) => {
    const u = await t.user(addr(req.params.address), { create: false });
    if (!u) throw new HttpError(404, 'No such player');
    const out = await fn(t, u, req.body || {}, req);
    await t.audit(actor(req), 'user.' + name, u.address, req.body || {});
    return { ok: true, ...publicMe(u), ...(out || {}) };
  })));
  // an operator's own hold or limit on an account already held or limited keeps the earlier reasons (round 330): replacing
  // them hid the automatic ones from the next withdrawal's review, which names every reason (round 329)
  const addWhy = (cur, reason) => {
    if (!cur) return { reason, at: Date.now() };
    const all = [cur.reason, ...(Array.isArray(cur.also) ? cur.also : [])];
    return all.includes(reason) ? cur : { ...cur, also: [...all.slice(1), reason] };
  };
  const whyText = (x) => [x.reason, ...(Array.isArray(x.also) ? x.also : [])].join(', ');
  // a hold or a limit gives the account's waiting duel marks back (security round 341)
  userAction('hold', async (t, u, b) => { u.hold = addWhy(u.hold, String(b.reason || 'manual')); if (marksBack) t.afterCommit(marksBack); });
  userAction('release', async (t, u, b, req) => { if (u.hold) tellOwner(t, req, `Hold (${whyText(u.hold).slice(0, 160)}) released for ${u.address}`); u.hold = null; await t.q(`update reviews set status = 'resolved', resolved_at = now(), resolved_by = $2, note = 'released' where address = $1 and kind = 'hold' and status = 'open'`, [u.address, actor(req)]); });
  userAction('flag', async (t, u, b) => { u.flagged = addWhy(u.flagged, String(b.reason || 'manual')); if (marksBack) t.afterCommit(marksBack); });
  userAction('unflag', async (t, u, b, req) => { if (u.flagged) tellOwner(t, req, `Limit (${whyText(u.flagged).slice(0, 160)}) lifted for ${u.address}`); u.flagged = null; sharpReset(u); swishReset(u); }); // judged afresh from here (return and swish rate), or the next result flags them again
  userAction('kyc', async (t, u, b, req) => {
    if (!['none', 'pending', 'verified', 'rejected'].includes(b.status)) throw bad('status must be none, pending, verified or rejected');
    if (b.status === 'verified' && u.kyc !== 'verified') tellOwner(t, req, `Identity marked verified for ${u.address}: large withdrawals are now open to this wallet`);
    u.kyc = b.status;
  });
  // signs the player out everywhere; like the player's own sign-out, their duel marks still waiting are noted, so whoever
  // beats one of 0.1 SOL or more is held for review (security round 411): a thief's marks flown badly with the stolen
  // token otherwise stayed up after the revoke for the thief's own wallet to win
  userAction('revoke', async (t, u) => {
    u.tv = (u.tv || 0) + 1;
    // as at the player's own sign-out, a mark being flown (round 432) or raced (round 447) counts too (round 448); the
    // operator acts on a suspected theft, so every network's marks are noted
    const w = await t.q(`select id, status from runs where address = $1 and kind = 'duel' and doc->>'mark' is null and status in ('waiting', 'playing', 'matched') order by created_at for update`, [u.address]);
    let marksNoted = 0;
    for (const row of w.rows) { const run = await t.run(row.id); if (run && !run.mark && ['waiting', 'playing', 'matched'].includes(run.status)) { run.ownerOut = Date.now(); marksNoted++; } }
    return { marksWaiting: w.rows.filter((x) => x.status === 'waiting').length, marksNoted };
  });
  userAction('adjust', async (t, u, b, req) => {
    const lamports = Number(b.lamports);
    if (!Number.isSafeInteger(lamports) || lamports === 0) throw bad('lamports must be a whole, non-zero number');
    if (!b.note || String(b.note).length < 5) throw bad('Give a note saying why');
    await t.credit(u, lamports, 'adjust', String(b.note).slice(0, 200));
    // after the commit, so a refused or rolled-back change never reads as made
    const by = actor(req);
    t.afterCommit(() => log.alert('adjust-' + u.address + Date.now(), `Manual balance adjustment of ${lamports / 1e9} SOL for ${u.address} by ${by}: ${String(b.note).slice(0, 200)}`, { everyMs: 0 }));
  });

  // ---- deposits from wallets that never signed in
  r.post('/unmatched/resolve', wrap(async (req) => tx(async (t) => {
    const { signature, from, action, note } = req.body || {};
    const d = (await t.q(`select * from unmatched_deposits where signature = $1 and from_address = $2 for update`, [String(signature), String(from)])).rows[0];
    if (!d) throw new HttpError(404, 'No such unmatched deposit');
    if (d.status !== 'open') throw bad('Already ' + d.status);
    if (action === 'credit') {
      // the sender has since signed in: credit them as an ordinary deposit
      const u = await t.user(d.from_address, { create: false });
      if (!u) throw bad('That wallet hasn’t signed in yet: it needs an account before it can be credited');
      if (!(await t.insertDeposit({ signature: d.signature, address: u.address, lamports: d.lamports, slot: d.slot, source: 'admin' }))) throw bad('Already credited');
      await t.credit(u, d.lamports, 'deposit', d.signature);
    } else if (action !== 'refunded' && action !== 'ignore') throw bad('action must be credit, refunded or ignore');
    await t.q(`update unmatched_deposits set status = $3, note = $4 where signature = $1 and from_address = $2`, [d.signature, d.from_address, action === 'credit' ? 'credited' : action, note || null]);
    await resolveRefs(t, d.signature, actor(req), action);
    await t.audit(actor(req), 'unmatched.' + action, d.signature, { from: d.from_address, lamports: d.lamports, note });
    return { ok: true };
  })));

  // ---- switches and lists
  r.post('/pause', wrap(async (req) => tx(async (t) => {
    const cur = await t.setting('pause', {}), b = req.body || {}, next = { ...cur };
    for (const k of ['play', 'deposits', 'withdrawals']) if (typeof b[k] === 'boolean') next[k] = b[k];
    await t.putSetting('pause', next);
    await t.audit(actor(req), 'pause', null, next);
    t.afterCommit(() => { resetPauses(); log.alert('pause-' + JSON.stringify(next), `Pause switches set: ${JSON.stringify(next)}`, { everyMs: 0 }); });
    return { pause: next };
  })));
  r.get('/allowlist', wrap(async () => ({ access: CFG.access, addresses: (await db.pool.query(`select * from allowlist order by created_at`)).rows })));
  r.post('/allowlist', wrap(async (req) => tx(async (t) => {
    const { add = [], remove = [], note } = req.body || {};
    if (!Array.isArray(add) || !Array.isArray(remove)) throw bad('add and remove must be lists of addresses');
    for (const a of add) await t.q(`insert into allowlist (address, note) values ($1, $2) on conflict do nothing`, [addr(a), note || null]);
    for (const a of remove) await t.q(`delete from allowlist where address = $1`, [addr(a)]);
    await t.audit(actor(req), 'allowlist', null, { add, remove });
    return { ok: true, count: (await t.q(`select count(*)::int as n from allowlist`)).rows[0].n };
  })));

  // ---- money checks and manual triggers
  r.get('/ledger-check', wrap(async () => {
    const rows = (await db.pool.query(`select u.address, u.balance, coalesce(l.sum, 0)::bigint as ledger from users u
      left join (select address, sum(delta) as sum from ledger group by address) l on l.address = u.address
      where u.balance <> coalesce(l.sum, 0)`)).rows;
    return { ok: rows.length === 0, mismatches: rows };
  }));
  r.post('/sweep', wrap(async (req) => { const id = await payments.sweep(); await tx((t) => t.audit(actor(req), 'sweep.manual', id, {})); return { ok: true, transfer: id }; }));
  r.post('/reconcile', wrap(async () => { await payments.reconcile(); await payments.processQueue(); await settlePots(); return { ok: true }; }));
  r.post('/watch-deposits', wrap(async () => { await payments.watchDeposits(); return { ok: true }; }));

  app.use('/api/admin', r);
}
