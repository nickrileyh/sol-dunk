// The operator's API, under /api/admin, behind ADMIN_TOKEN (and ADMIN_IPS if set). Without ADMIN_TOKEN it doesn't
// exist. Every change is written to the audit table. scripts/admin.mjs is a command-line client for it.
import express from 'express';
import crypto from 'node:crypto';
import { safeEqual, createLimiter, logPath } from './http.mjs';
import { validAddress } from './chain.mjs';
import { canonIp } from './config.mjs';
import { botScore, swishReset, swishWhy } from './botcheck.mjs';
import { sharpReset, sharpWhy } from './sharp.mjs';
import { streamExport } from './export.mjs';
import { confirmCold, confirmReserves, confirmHot } from './cold.mjs';
import { createRequire } from 'node:module';
const TR = createRequire(import.meta.url)('../../src/trophies.cjs');

// refusals in the last windowMs, kept as a count per slotMs slot: the same work and memory however many arrive (round 287)
export function refusedCounter(windowMs = 10 * 60_000, slotMs = 10_000) {
  const slots = new Map();
  return {
    hit(now) {
      const slot = Math.floor(now / slotMs), keep = Math.ceil(windowMs / slotMs);
      slots.set(slot, (slots.get(slot) || 0) + 1);
      let n = 0;
      for (const [k, v] of slots) if (k <= slot - keep) slots.delete(k); else n += v;
      return n;
    },
    get slots() { return slots.size; }
  };
}

export function mountAdmin(app, ctx) {
  const { tx, db, chain, payments, cold = { address: '' }, reserves = { list: [], pending: [] }, hot = { pending: null }, CFG, log, wrap, HttpError, bankroll, settlePots, verifyRun, sweepDuels = async () => {}, resetPauses, publicMe, rakeView, claimAll, screen, syncScreen, jobs, backups, configWarnings = [], restarts = null } = ctx;
  const bad = (m) => new HttpError(400, m);
  const r = express.Router();
  const limit = createLimiter(CFG);
  r.use(limit('admin', 120, 60_000));
  const keys = CFG.adminKeys || (CFG.adminToken ? [{ name: 'admin', token: CFG.adminToken, role: 'admin' }] : []);
  // A stolen or guessed token should be noticed. Refused sign-ins are counted over 10 minutes, and ADMIN_REFUSED_ALERT
  // of them raise an alert (someone guessing, or an old token still in a script). Without ADMIN_IPS, the first time a
  // token is used from an address it hasn't used before raises an alert naming the token and the address; the
  // addresses each token has used are kept in the database, so a restart doesn't make them new again.
  // Counted in 10-second slots, not one entry each (security round 287): every refusal filtered a list of all the
  // refusals of the last 10 minutes, so wrong tokens sent as fast as the server took them grew the list to 97,000
  // entries in 90 s, the server's pace fell from 2,700 to 650 a second and a player's balance took 1 s instead of 3 ms.
  const refusedCount = refusedCounter();
  const refusedHit = (ip) => {
    const n = refusedCount.hit(Date.now());
    if (n >= CFG.adminRefusedAlert) {
      log.alert('admin-refused', `The operator API refused ${n} sign-ins in the last 10 minutes (the last from ${ip}). Someone may be guessing tokens, or a script is using a token that was taken out. Set ADMIN_IPS if it isn't set.`, { level: 'error', everyMs: 30 * 60_000 });
    }
  };
  let seen = null; // name -> Set of addresses
  const MAX_SEEN = 50;
  async function checkSeen(name, ip) {
    if (CFG.adminIps.length) return;
    if (!seen) {
      const v = await tx((t) => t.setting('adminSeen', {}));
      seen = new Map(Object.entries(v || {}).map(([k, list]) => [k, new Set(list)]));
    }
    const s = seen.get(name) || new Set();
    if (s.has(ip)) return;
    // kept first, then remembered: if the write fails, the next request from there tries (and alerts) again
    const next = new Set([...s, ip]);
    while (next.size > MAX_SEEN) next.delete(next.values().next().value);
    const all = Object.fromEntries([...seen, [name, next]].map(([k, v]) => [k, [...v]]));
    await tx((t) => t.putSetting('adminSeen', all));
    seen.set(name, next);
    log.alert('admin-new-ip-' + name + '-' + ip, `Operator token "${name}" was used from an address it hasn't used before: ${ip}. If that wasn't ${name}, take the token out of ADMIN_TOKENS and restart the server, then look at the audit log.`, { level: 'error', everyMs: 24 * 60 * 60_000 });
  }
  r.use((req, res, next) => {
    if (!keys.length) return res.status(404).json({ error: 'Not found' });
    if (CFG.adminIps.length && !CFG.adminIps.includes(canonIp(req.ip))) { refusedHit(req.ip); return res.status(403).json({ error: 'Forbidden' }); }
    const h = req.get('authorization') || '';
    // every token compared, so how long the check takes says nothing about which one nearly matched
    let key = null;
    if (h.startsWith('Bearer ')) for (const k of keys) if (safeEqual(h.slice(7), k.token) && !key) key = k;
    if (!key) {
      log.warn('admin sign-in refused', { ip: req.ip, p: logPath(req) });
      refusedHit(req.ip);
      return res.status(401).json({ error: 'Unauthorized' });
    }
    res.locals.who = key.name; res.locals.role = key.role;
    if (key.role !== 'admin' && req.method !== 'GET') {
      log.warn('admin change refused for a support token', { who: key.name, ip: req.ip, p: logPath(req) });
      return res.status(403).json({ error: 'This is a support token: it can look, not change anything.' });
    }
    // a busy database here mustn't lock the operator out: the alert waits for the next request
    checkSeen(key.name, req.ip).then(() => next(), (e) => { log.warn('admin: could not note the address a token is used from', { err: e }); next(); });
  });
  const actor = (req) => ((req.res && req.res.locals.who) || 'admin') + '@' + req.ip;
  // a change that opens a money path (a hold released, a limit lifted, an identity verified) is told to the owner after
  // it commits, naming who made it: with a leaked admin token these are the steps before money leaves
  const tellOwner = (t, req, text) => { const by = actor(req); t.afterCommit(() => log.alert('admin-' + Date.now() + Math.random(), text + ' by ' + by, { everyMs: 0 })); };
  const addr = (a) => { if (!validAddress(a)) throw bad('Invalid address'); return a; };
  const resolveRefs = (t, ref, by, note) => t.q(`update reviews set status = 'resolved', resolved_at = now(), resolved_by = $2, note = $3 where ref = $1 and status = 'open'`, [String(ref), by, note || null]);

  // ---- the two-person rule. With two or more admin tokens, a credit by hand of at least TWO_PERSON_LAMPORTS (an
  // adjustment, an unmatched deposit credited) and a withdrawal approval of at least TWO_PERSON_WITHDRAW_LAMPORTS
  // don't happen on one person's word: the first call is recorded as a request (and an alert), and it happens only
  // when a second admin sends the same call with { approval: <id> } (`npm run admin -- confirm <id>`). The request
  // keeps the amount and the target, so the second person confirms exactly what the first asked for, within a day.
  const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
  const REOPEN_WAIT_MS = 24 * 60 * 60 * 1000; // a self-exclusion lifted early ends this long after (security round 695)
  const adminCount = keys.filter((k) => k.role === 'admin').length;
  const nameOf = (req) => (req.res && req.res.locals.who) || 'admin';
  // One person's own small credits add up, though: one leaked admin token (or one person) could otherwise credit 0.49
  // SOL a hundred times, to their own account, and withdraw it. So what each admin does alone is counted over the last
  // 24 hours, per kind (credits by hand: adjustments and unmatched deposits; withdrawal approvals), and once it would
  // pass TWO_PERSON_DAY_LAMPORTS (credits) or TWO_PERSON_WITHDRAW_DAY_LAMPORTS (approvals), the rest of the day's need
  // a second admin too, small or not. Each one done alone is kept as an approvals row with status 'solo'.
  const SOLO = { 'user.adjust': 'credit', 'unmatched.credit': 'credit', 'withdrawal.approve': 'approve' };
  const soloDay = (kind) => kind === 'approve' ? CFG.twoPersonWithdrawDayLamports : CFG.twoPersonDayLamports;
  async function second(t, req, { action, target, lamports, threshold, always = false }) {
    if (adminCount < 2) return null; // one person may do it (the server warns at start that there is only one admin)
    const b = req.body || {};
    let over = null;
    if (b.approval == null && !always) {
      // Taking SOL off an account isn't a way to take it out, but one stolen admin token could empty every balance in a
      // loop, and putting it back takes two admins (security round 711). A debit by hand counts against the same
      // 24-hour budget as credits, at its size, so a single small correction stays quick and a run of them stops.
      const debit = action === 'user.adjust' && lamports < 0, size = debit ? -lamports : lamports;
      if (!(size > 0)) return null;
      if (size < threshold) {
        const kind = SOLO[action];
        if (!kind) return null;
        const name = nameOf(req), acts = Object.keys(SOLO).filter((k) => SOLO[k] === kind);
        await t.q(`select pg_advisory_xact_lock(hashtext($1))`, ['solo:' + name]); // two calls at once can't both slip under
        const used = Number((await t.q(`select coalesce(sum(lamports), 0)::bigint as s from approvals where status = 'solo' and requested_by = $1 and action = any($2::text[]) and created_at > now() - interval '1 day'`, [name, acts])).rows[0].s);
        if (used + size <= soloDay(kind)) {
          await t.q(`insert into approvals (action, target, lamports, path, body, requested_by, status, decided_by, decided_at) values ($1, $2, $3, $4, '{}'::jsonb, $5, 'solo', $6, now())`,
            [action, String(target), size, req.originalUrl.replace(/^.*\/api\/admin/, '').split('?')[0], name, actor(req)]);
          return null;
        }
        over = { used, limit: soloDay(kind) };
      }
    }
    if (b.approval != null) {
      // a request's number, or a plain refusal (security round 704): a word, a fraction or a number past bigint reached
      // the database as it was and came back as a server error
      const aid = Number(b.approval);
      if (!(Number.isSafeInteger(aid) && aid > 0) || typeof b.approval === 'object') throw bad('approval must be the number of a request (npm run admin -- confirm <id>)');
      const a = (await t.q(`select * from approvals where id = $1 for update`, [aid])).rows[0];
      if (!a) throw new HttpError(404, 'No such request');
      if (a.status !== 'pending') throw bad('That request is ' + a.status);
      if (Date.now() - new Date(a.created_at).getTime() > APPROVAL_TTL_MS) { await t.q(`update approvals set status = 'expired' where id = $1`, [a.id]); throw bad('That request is more than a day old: ask again'); }
      if (a.action !== action || a.target !== String(target) || Number(a.lamports) !== lamports) throw bad('That request was for something else (' + a.action + ' ' + a.target + ', ' + Number(a.lamports) / 1e9 + ' SOL)');
      if (a.requested_by === nameOf(req)) throw new HttpError(403, 'You asked for this one, so it needs a second person: another admin confirms it with their own token.');
      // and exactly as asked (security round 351): a confirm whose amount note, mode or any other field differed did what
      // the second admin sent, not what the first asked and the second was shown (bob confirmed alice's 2 SOL credit
      // "refund for a lost run" as "bonus for my friend", and the ledger and the alert gave his reason). Every field must
      // match the request, except a note: the second admin's note is their comment (kept in the audit), and the action
      // runs with the note it was asked with. seenAtRequest is the server's own note on the request.
      const { seenAtRequest: _s, note: askedNote, ...asked } = a.body || {}, { approval: _a, seenAtRequest: _t, note: confirmNote, ...now } = b; // eslint-disable-line no-unused-vars
      const same = (x, y) => JSON.stringify(x === undefined ? null : x) === JSON.stringify(y === undefined ? null : y);
      const off = [...new Set([...Object.keys(asked), ...Object.keys(now)])].filter((k) => !same(asked[k], now[k]));
      if (off.length) throw bad(`That request was asked with other details (${off.slice(0, 5).join(', ')}): confirm it as asked, with npm run admin -- confirm ${a.id}`);
      if (askedNote === undefined) delete b.note; else b.note = askedNote;
      await t.q(`update approvals set status = 'approved', decided_by = $2, decided_at = now() where id = $1`, [a.id, actor(req)]);
      await t.audit(actor(req), 'approval.confirm', String(a.id), { action, target, lamports, requestedBy: a.requested_by, ...(confirmNote != null ? { confirmNote: String(confirmNote).slice(0, 200) } : {}) });
      return null;
    }
    const { approval, ...rest } = b; // eslint-disable-line no-unused-vars
    const id = (await t.q(`insert into approvals (action, target, lamports, path, body, requested_by) values ($1, $2, $3, $4, $5::jsonb, $6) returning id`,
      [action, String(target), lamports, req.originalUrl.replace(/^.*\/api\/admin/, '').split('?')[0], JSON.stringify(rest), nameOf(req)])).rows[0].id;
    await t.audit(actor(req), 'approval.request', String(id), { action, target, lamports });
    const why = over ? ` ${nameOf(req)} has done ${over.used / 1e9} SOL of these alone in the last 24 hours, and ${over.limit / 1e9} SOL is the most one person may, so this one needs a second admin however small.` : '';
    t.afterCommit(() => log.alert('approval-' + id, `${nameOf(req)} asks to ${action.replace('.', ' ')} ${lamports ? lamports / 1e9 + ' SOL (' + target + ')' : target}.${why} It waits for a second admin: npm run admin -- confirm ${id}`, { level: over ? 'error' : 'warn', everyMs: 0 }));
    return { pending: true, approval: Number(id), ...(over ? { soloUsedLamports: over.used, soloLimitLamports: over.limit } : {}), text: `This needs a second person${over ? ` (you have done ${over.used / 1e9} SOL of these alone today, and ${over.limit / 1e9} SOL is the most one person may)` : ''}: another admin confirms it with \`npm run admin -- confirm ${id}\` within a day.` };
  }
  // the audit log, newest first: everything done through this API, by whom (name@address); ?who=alice for one person
  r.get('/audit', wrap(async (req) => {
    const who = String(req.query.who || ''), n = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const rows = (await db.pool.query(`select id, actor, action, target, details, created_at from audit
      where ($1 = '' or split_part(actor, '@', 1) = $1) order by id desc limit $2`, [who, n])).rows;
    return { audit: rows };
  }));
  r.get('/approvals', wrap(async () => ({ approvals: (await db.pool.query(`select * from approvals where status = 'pending' and created_at > now() - interval '1 day' order by id`)).rows })));
  // an approval id is a whole number: anything else is no such request, not a database error (security round 566: 'x'
  // or a run's UUID answered 500 and logged a server error)
  const approvalId = (req) => { const n = Number(req.params.id); if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(404, 'No such request'); return n; };
  r.get('/approvals/:id', wrap(async (req) => {
    const a = (await db.pool.query(`select * from approvals where id = $1`, [approvalId(req)])).rows[0];
    if (!a) throw new HttpError(404, 'No such request');
    return { approval: a };
  }));
  r.post('/approvals/:id/cancel', wrap(async (req) => tx(async (t) => {
    const u = await t.q(`update approvals set status = 'cancelled', decided_by = $2, decided_at = now() where id = $1 and status = 'pending' returning id, action, target, lamports, requested_by`, [approvalId(req), actor(req)]);
    if (!u.rowCount) throw new HttpError(404, 'No pending request with that id');
    await t.audit(actor(req), 'approval.cancel', String(req.params.id), {});
    // any admin may drop any request, so one stolen token could quietly drop the team's own (a hot key change, a
    // withdrawal someone was waiting for) again and again: dropping another admin's request is told to the team, so the
    // person who asked hears of it (security round 740)
    const a = u.rows[0], by = nameOf(req);
    if (a.requested_by !== by) {
      const what = `${a.action.replace('.', ' ')} ${Number(a.lamports) ? Number(a.lamports) / 1e9 + ' SOL (' + a.target + ')' : a.target}`;
      t.afterCommit(() => log.alert('approval-cancel-' + a.id, `${by} dropped ${a.requested_by}'s request ${a.id} (${what}). If ${a.requested_by} didn't expect that, treat ${by}'s token as stolen: take it out of ADMIN_TOKENS and restart, then look at the audit log.`, { everyMs: 0 }));
    }
    return { ok: true };
  })));

  // who this token is: its name (what the audit log records) and whether it can change anything
  r.get('/me', (req, res) => res.json({ name: res.locals.who, role: res.locals.role }));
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
      (select count(*) from unmatched_deposits where status = 'frozen')::int as frozen,
      (select count(*) from users where hold is not null and hold <> 'null'::jsonb)::int as held,
      (select count(*) from users where flagged is not null and flagged <> 'null'::jsonb)::int as limited,
      (select count(*) from wallet_moves where status = 'waiting')::int as moves`);
    const s = await tx(async (t) => ({ pause: await t.setting('pause', {}), houseRake: Number(await t.setting('houseRake', 0)), missionPaid: Number(await t.setting('missionPaid', 0)), rakebackPaid: Number(await t.setting('rakebackPaid', 0)), trophyPaid: Number(await t.setting('trophyPaid', 0)) }));
    const h = jobs ? jobs.health() : { ok: true, bad: [] };
    return { network: CFG.network, house: chain.address, cold: cold.address || null, coldPending: cold.pending || null, hotPending: hot.pending ? { now: hot.pending, pinned: hot.address } : null, reservesPending: reserves.pending.length ? reserves.pending : null, access: CFG.access, bankroll: b, counts, ...s, jobs: { ok: h.ok, unwell: h.bad.map((x) => x.name) }, heartbeat: !!CFG.heartbeatUrl, alerts: alertView(), behind: await behindView(), tokens: (await q(`select count(*)::int as n from token_deposits where status in ('open', 'returning', 'frozen', 'evacuated')`))[0].n, approvalsPending: (await q(`select count(*)::int as n from approvals where status = 'pending' and created_at > now() - interval '1 day'`))[0].n, ...(backups ? await backups.view() : {}), configWarnings, restarts };
  }));

  // The money report, by UTC day, straight from the ledger (every balance change has a line): what was staked and paid
  // back on the house's games, what player-against-player games (duels, the pot) took in and paid out, the rewards
  // paid (missions, trophies, rakeback), and the cash that came in and went out. Gross gaming revenue is what was
  // staked less what was paid back; net is that less the rewards. Money still in open pots or waiting duel marks
  // counts as kept until it settles. Each day also gives how much the players' balances changed (cash in, less cash
  // out, less net revenue), and a ledger kind the report doesn't know is listed under `other` rather than lost.
  // ?from=YYYY-MM-DD&to=YYYY-MM-DD (to included; the last 30 days by default, at most REPORT_MAX_DAYS), &format=csv.
  const REPORT_KINDS = {
    bet: ['house', 'staked', -1], special_entry: ['house', 'staked', -1], payout: ['house', 'paid', 1], special_prize: ['house', 'paid', 1],
    duel_entry: ['duels', 'entries', -1], duel_prize: ['duels', 'paid', 1], duel_refund: ['duels', 'refunded', 1],
    pot_entry: ['pot', 'entries', -1], pot_win: ['pot', 'paid', 1], pot_refund: ['pot', 'refunded', 1],
    mission: ['rewards', 'missions', 1], trophy: ['rewards', 'trophies', 1], rakeback: ['rewards', 'rakeback', 1],
    deposit: ['cash', 'deposits', 1], withdraw: ['cash', 'withdrawals', -1], withdraw_refund: ['cash', 'withdrawals', -1],
    adjust: ['cash', 'adjustments', 1], faucet: ['cash', 'testSol', 1]
  };
  const REPORT_MAX_DAYS = 400;
  const blankDay = (day) => ({
    day, house: { staked: 0, paid: 0, ggr: 0, bets: 0 }, duels: { entries: 0, paid: 0, refunded: 0, kept: 0 }, pot: { entries: 0, paid: 0, refunded: 0, kept: 0 },
    rewards: { missions: 0, trophies: 0, rakeback: 0, total: 0 }, cash: { deposits: 0, withdrawals: 0, adjustments: 0, testSol: 0 },
    ggr: 0, net: 0, balanceChange: 0, other: {}
  });
  function finishDay(d) {
    d.house.ggr = d.house.staked - d.house.paid;
    d.duels.kept = d.duels.entries - d.duels.paid - d.duels.refunded;
    d.pot.kept = d.pot.entries - d.pot.paid - d.pot.refunded;
    d.rewards.total = d.rewards.missions + d.rewards.trophies + d.rewards.rakeback;
    d.ggr = d.house.ggr + d.duels.kept + d.pot.kept;
    d.net = d.ggr - d.rewards.total;
    return d;
  }
  const dayOk = (x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x + 'T00:00:00Z')) && new Date(x + 'T00:00:00Z').toISOString().slice(0, 10) === x;
  r.get('/report', wrap(async (req, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const to = req.query.to == null ? today : String(req.query.to);
    if (!dayOk(to)) throw bad('from and to are days, written YYYY-MM-DD (UTC)');
    const from = req.query.from == null ? new Date(Date.parse(to + 'T00:00:00Z') - 29 * 86_400_000).toISOString().slice(0, 10) : String(req.query.from);
    if (!dayOk(from) || !dayOk(to)) throw bad('from and to are days, written YYYY-MM-DD (UTC)');
    const t0 = Date.parse(from + 'T00:00:00Z'), t1 = Date.parse(to + 'T00:00:00Z') + 86_400_000;
    if (t1 <= t0) throw bad('from must be on or before to');
    if ((t1 - t0) / 86_400_000 > REPORT_MAX_DAYS) throw bad(`A report covers at most ${REPORT_MAX_DAYS} days`);
    const rows = (await db.slowQuery(`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, kind, sum(delta)::bigint as s, count(*)::int as n
      from ledger where created_at >= $1 and created_at < $2 group by 1, 2 order by 1, 2`, [new Date(t0), new Date(t1)])).rows;
    const days = new Map();
    for (let t = t0; t < t1; t += 86_400_000) { const d = new Date(t).toISOString().slice(0, 10); days.set(d, blankDay(d)); }
    for (const x of rows) {
      const d = days.get(x.day), v = Number(x.s), k = REPORT_KINDS[x.kind];
      if (!d) continue;
      d.balanceChange += v;
      if (!k) { d.other[x.kind] = (d.other[x.kind] || 0) + v; continue; }
      d[k[0]][k[1]] += k[2] * v;
      if (x.kind === 'bet') d.house.bets += x.n;
    }
    const list = [...days.values()].map(finishDay);
    const total = blankDay(from + '/' + to);
    for (const d of list) {
      for (const g of ['house', 'duels', 'pot', 'rewards', 'cash']) for (const f of Object.keys(total[g])) total[g][f] += d[g][f];
      total.balanceChange += d.balanceChange;
      for (const [k, v] of Object.entries(d.other)) total.other[k] = (total.other[k] || 0) + v;
    }
    finishDay(total);
    if (req.query.format === 'csv') {
      const sol = (l) => (l < 0 ? '-' : '') + (Math.abs(l) / 1e9).toFixed(9);
      const cols = [['bets', (d) => d.house.bets], ['house staked', (d) => sol(d.house.staked)], ['house paid', (d) => sol(d.house.paid)], ['duel entries', (d) => sol(d.duels.entries)], ['duels paid', (d) => sol(d.duels.paid + d.duels.refunded)],
        ['pot entries', (d) => sol(d.pot.entries)], ['pot paid', (d) => sol(d.pot.paid + d.pot.refunded)], ['gross gaming revenue', (d) => sol(d.ggr)], ['rewards', (d) => sol(d.rewards.total)], ['net revenue', (d) => sol(d.net)],
        ['deposits', (d) => sol(d.cash.deposits)], ['withdrawals', (d) => sol(d.cash.withdrawals)], ['adjustments', (d) => sol(d.cash.adjustments + d.cash.testSol)], ['balances change', (d) => sol(d.balanceChange)]];
      // every field is a day or a number, so nothing needs quoting and nothing reads as a formula
      const csv = [['day (UTC)', ...cols.map((c) => c[0] + (c[0] === 'bets' ? '' : ' (SOL)'))].join(',')]
        .concat(list.map((d) => [d.day, ...cols.map((c) => c[1](d))].join(',')), [['total', ...cols.map((c) => c[1](total))].join(',')]).join('\r\n') + '\r\n';
      res.set('content-disposition', `attachment; filename="sol-dunk-report-${from}-to-${to}.csv"`).type('text/csv').send(csv);
      return undefined;
    }
    return { network: CFG.network, from, to, unknownKinds: Object.keys(total.other), total, days: list };
  }));

  // the background jobs: when each last finished, how many times in a row it has failed, and its last error
  r.get('/jobs', wrap(async () => { const h = jobs.health(); return { ok: h.ok, unwell: h.bad, jobs: jobs.list(), heartbeat: !!CFG.heartbeatUrl }; }));

  // reviews about an account's play or its money going out, which nobody else can stand in for, ahead of arrivals that
  // anyone can send (tokens, set-aside deposits)
  const REVIEW_FIRST = ['hold', 'flag', 'withdrawal', 'unknown_send', 'deposit_claim', 'moved_wallet_deposit', 'blocked_wallet_deposit', 'blocked_wallet_token'].map((k) => `'${k}'`).join(', ');
  r.get('/reviews', wrap(async () => {
    const q = async (sql) => (await db.pool.query(sql)).rows;
    const counts = Object.fromEntries((await q(`select kind, count(*)::int as n from reviews where status = 'open' group by kind order by kind`)).map((x) => [x.kind, x.n]));
    return {
      // the list holds 500. Holds come first, then limits, then the other kinds a person must act on (withdrawals,
      // unknown sends and the like, which also have lists of their own), then everything else oldest first, voided levels
      // last: by age alone, 510 wallets that each sent one unit of a made-up token filled all 500 places and a later hold
      // on a cheating account wasn't listed (security round 295), and withdrawals in review could do the same to a hold
      // (round 331). counts (open, as main calls it) says how many of each kind are open, so a kind past the 500 still shows
      reviews: await q(`select * from reviews where status = 'open' order by case when kind = 'hold' then 0 when kind = 'flag' then 1 when kind in (${REVIEW_FIRST}) then 2 when kind = 'void' then 4 else 3 end, id limit 500`),
      counts, open: counts,
      withdrawals: await q(`select w.*, u.balance, u.flagged, u.hold, u.kyc from withdrawals w join users u on u.address = w.address where w.status = 'review' order by w.created_at`),
      unmatched: await q(`select d.*, (select coalesce(array_agg(c.address order by c.created_at), '{}') from deposit_claims c where c.signature = d.signature and c.from_address = d.from_address) as claims from unmatched_deposits d where d.status = 'open' order by d.created_at`),
      frozen: await q(`select * from unmatched_deposits where status = 'frozen' order by created_at`)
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
  // What the first admin saw when asking (round 339; round 343 for withdrawal approvals): a request keeps the account's
  // reasons and how far ahead it was, and the second admin's confirm is refused when a reason has been added since or
  // the account is TWO_PERSON_LAMPORTS further ahead, so nothing new goes through on a request made before it.
  const whyAll = (u) => !u ? [] : [...(u.hold ? [u.hold.reason, ...(Array.isArray(u.hold.also) ? u.hold.also : [])] : []),
    ...(u.flagged ? [u.flagged.reason, ...(Array.isArray(u.flagged.also) ? u.flagged.also : [])].map((x) => 'limit: ' + x) : [])];
  async function seenGuard(t, req, action, target, reasons, ahead) {
    const b = req.body || {};
    if (b.approval == null) return;
    if (!(Number.isSafeInteger(Number(b.approval)) && Number(b.approval) > 0) || typeof b.approval === 'object') return; // second() refuses it (round 704)
    const a = (await t.q(`select requested_by, body from approvals where id = $1 and action = $2 and target = $3 and status = 'pending'`, [Number(b.approval), action, String(target)])).rows[0];
    const seen = a && a.body && a.body.seenAtRequest;
    if (!seen) return;
    const fresh = reasons.filter((x) => !(seen.reasons || []).includes(x)), grew = ahead - Number(seen.aheadLamports || 0);
    if (fresh.length || grew >= CFG.twoPersonLamports) {
      throw bad(`Since ${a.requested_by} asked for this, ${[fresh.length ? 'the account has a new reason (' + fresh.join(', ') + ')' : '', grew >= CFG.twoPersonLamports ? `it has gone ${grew / 1e9} SOL further ahead (now ${ahead / 1e9} SOL ahead of what it put in)` : ''].filter(Boolean).join(' and ')}. Look at it, then ask again, so both of you have seen it.`);
    }
  }
  const seenKeep = (t, pend, reasons, ahead) => t.q(`update approvals set body = body || $2::jsonb where id = $1`, [pend.approval, JSON.stringify({ seenAtRequest: { reasons, aheadLamports: ahead } })]);
  r.post('/withdrawals/:id/approve', wrap(async (req) => {
    const id = req.params.id;
    let pend = null;
    await tx(async (t) => {
      const w = await t.withdrawal(id);
      if (!w) throw new HttpError(404, 'No such withdrawal');
      if (w.status !== 'review') throw bad('That withdrawal is ' + w.status + ', not waiting for review');
      if (screen && screen.has(w.address)) throw bad('That wallet is on the blocked wallets list, so it can’t be paid out. Take legal advice; reject it to return it to the frozen balance.');
      // a hold, a limit or the winner reviews (new account ahead, WIN_REVIEW_LAMPORTS) are there to stop a bot's winnings leaving. Lifting the hold on an account
      // well ahead takes two admins (user.release), so approving the withdrawal it held, which takes the same SOL out
      // with the hold still on, must too, however small: one admin could otherwise pay it out alone under the line
      const u = await t.user(w.address, { create: false });
      const held = !!u && !!(u.hold || u.flagged || /new account|far ahead of deposits|player-game winnings/.test(w.reason || ''));
      const ahead = u ? Number(u.balance) + Number(await t.stakedTotal(u.address)) + Number(await t.withdrawnTotal(u.address)) - Number(await t.paidInTotal(u.address)) : 0;
      const guarded = held && ahead >= CFG.twoPersonLamports;
      await seenGuard(t, req, 'withdrawal.approve', id, whyAll(u), ahead);
      pend = await second(t, req, { action: 'withdrawal.approve', target: id, lamports: Number(w.lamports), threshold: CFG.twoPersonWithdrawLamports, always: guarded });
      if (pend) await seenKeep(t, pend, whyAll(u), ahead);
      if (pend && guarded) pend = { ...pend, aheadLamports: ahead, text: `${w.address} is ${ahead / 1e9} SOL ahead of what it put in and was held (${String(w.reason || '').slice(0, 80)}). ` + pend.text };
      if (pend) return;
      await t.setWithdrawal(id, { status: 'queued', reviewed_by: actor(req), auto: false });
      // a fresh SEND_TRIES_REVIEW tries from here, for one held after failing again and again (payments.mjs requeue)
      await t.q(`update withdrawals set history = history || jsonb_build_array(jsonb_build_object('reviewed', $2::text, 'at', now())) where id = $1`, [id, actor(req)]);
      // a person has seen how far ahead this player is: the WIN_REVIEW_LAMPORTS review counts on from here (server.mjs).
      // Only withdrawals approved or sent count: another one still waiting may yet be rejected and refunded (round 126)
      if (u) u.winSeen = Math.max(u.winSeen || 0, Number(await t.sentTotal(w.address)) - Number(await t.paidInTotal(w.address)));
      await resolveRefs(t, id, actor(req), 'approved');
      await t.audit(actor(req), 'withdrawal.approve', id, { lamports: w.lamports, address: w.address, note: (req.body || {}).note });
      // money leaves on this one call, past every automatic check that held it, so the owner hears about each one
      const by = actor(req);
      t.afterCommit(() => log.alert('approve-' + id, `Held withdrawal of ${Number(w.lamports) / 1e9} SOL to ${w.address} approved by ${by}`, { everyMs: 0 }));
    });
    if (pend) return { ok: true, ...pend };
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
  // Where one player's money is, for answering "where is my SOL?": what they can withdraw now, what's still riding on
  // a run, special or duel, withdrawals not yet sent, and rakeback and mission SOL waiting to be claimed. Pot attempts
  // are left out: an entry is in the pot as soon as it's paid, and the pot pays its places when it closes.
  const moneyOf = async (q, u) => {
    const held = (await q(`select id, kind, status, bet, doc->>'total' as total, doc->>'level' as level from runs where address = $1 and status in ('playing', 'checkpoint', 'waiting', 'matched') order by created_at`))
      .map((x) => ({ id: x.id, kind: x.kind, status: x.status, betLamports: x.bet, level: x.level == null ? null : Number(x.level),
        cashOutLamports: x.kind === 'run' && x.status === 'checkpoint' ? Math.floor(x.bet * Number(x.total || 0)) : null }));
    const outgoing = (await q(`select id, status, lamports, created_at from withdrawals where address = $1 and status in ('review', 'queued', 'sending') order by created_at`))
      .map((w) => ({ id: w.id, status: w.status, lamports: w.lamports, at: w.created_at }));
    const rb = rakeView(u), missions = Math.floor((u.ms && u.ms.ready) || 0);
    const m = { balance: u.balance, held, heldLamports: held.reduce((s, x) => s + x.betLamports, 0), outgoing,
      outgoingLamports: outgoing.reduce((s, w) => s + w.lamports, 0), rakebackReady: Math.floor(rb.readyLamports),
      rakebackBuilding: rb.accLamports, missionsReady: missions };
    // theirs for sure: the balance, bets still in play (returned or settled by the game), withdrawals on their way and
    // SOL released to claim. Rakeback still building is paid only on a level up, so it's shown apart.
    m.totalLamports = m.balance + m.heldLamports + m.outgoingLamports + m.rakebackReady + m.missionsReady;
    return m;
  };
  r.get('/users/:address/money', wrap(async (req) => {
    const a = addr(req.params.address);
    const q = async (sql) => (await db.pool.query(sql, [a])).rows;
    const u = await tx((t) => t.peekUser(a));
    if (!u) throw new HttpError(404, 'No such player');
    return { address: a, ...(await moneyOf(q, u)) };
  }));
  r.get('/users/:address', wrap(async (req) => {
    const a = addr(req.params.address);
    const q = async (sql) => (await db.pool.query(sql, [a])).rows;
    const u = await tx((t) => t.peekUser(a));
    if (!u) throw new HttpError(404, 'No such player');
    return {
      // the next run's server seed stays on the server (security round 675): a support person who passed it to the
      // player would let them pick a client seed for an easy course
      user: { ...u, seedNext: undefined, bot: botScore(u.bot) },
      blocked: !!(screen && screen.has(a)),
      money: await moneyOf(q, u),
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
  // everything the server keeps about one wallet, for a player's request for their data (lib/export.mjs); the export
  // goes in the audit log
  r.get('/users/:address/export', wrap(async (req, res) => {
    const a = addr(req.params.address);
    if (!(await tx((t) => t.peekUser(a)))) throw new HttpError(404, 'No such player');
    await tx((t) => t.audit(actor(req), 'user.export', a, {}));
    await streamExport({ db, CFG, chain, log }, a, res, { full: true });
    return undefined;
  }));
  // one run, special attempt, pot attempt or duel flight, for a complaint or an audit: its record, the money it moved,
  // any review, and a replay from its kept taps (server.mjs verifyRun). The server seed stays hidden while it's open.
  r.get('/runs/:id', wrap(async (req) => {
    const id = String(req.params.id || '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw bad('A run id looks like 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed');
    return tx(async (t) => {
      const run = await t.run(id, { lock: false });
      if (!run) throw new HttpError(404, 'No such run');
      const shut = ['playing', 'checkpoint', 'waiting', 'matched'].includes(run.status);
      const { serverSeed, reply, ...doc } = run;
      const q = async (sql) => (await t.q(sql, [id])).rows;
      return {
        run: { ...doc, serverSeed: shut ? undefined : serverSeed, serverSeedHash: crypto.createHash('sha256').update(serverSeed).digest('hex') },
        ledger: await q(`select id, address, delta, kind, ref, balance_after, created_at from ledger where ref = $1 order by id`),
        reviews: await q(`select id, kind, address, status, details, created_at from reviews where ref = $1 order by id`),
        other: run.kind === 'duel' ? (run.mark || run.takenBy || null) : null,
        replay: await verifyRun(t, run)
      };
    });
  }));
  const userAction = (name, fn) => r.post('/users/:address/' + name, wrap(async (req) => tx(async (t) => {
    const u = await t.user(addr(req.params.address), { create: false });
    if (!u) throw new HttpError(404, 'No such player');
    const out = await fn(t, u, req.body || {}, req);
    if (out && out.pending) return { ok: true, ...out }; // waits for a second admin: nothing changed yet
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
  // a hold also sends the account's duel marks still waiting for a rival back to it, and nobody is matched with them
  // while it stands (launch prep round 73): a rival's stake would otherwise go into an account under review
  const marksBack = async (t, u, why) => {
    const m = await t.q(`select count(*)::int as n, coalesce(sum((doc->>'bet')::bigint), 0)::bigint as l from runs where address = $1 and kind = 'duel' and status = 'waiting'`, [u.address]);
    if (m.rows[0].n) t.afterCommit(() => sweepDuels().catch((e) => log.error('duel refund after a ' + why + ' failed', { err: e, address: u.address })));
    return { marksRefunded: m.rows[0].n, marksRefundedLamports: Number(m.rows[0].l) };
  };
  userAction('hold', async (t, u, b) => { u.hold = addWhy(u.hold, String(b.reason || 'manual')); return marksBack(t, u, 'hold'); });
  // lifting a hold or a limit is what lets a held win go out with no review (withdrawals under WITHDRAW_REVIEW_LAMPORTS
  // send by themselves), so on an account ahead by TWO_PERSON_LAMPORTS or more (taken out and still in it, past what it
  // put in) it takes a second admin, like a credit that size
  // The request keeps what the first admin saw (the hold's or limit's reasons, and how far ahead the account was), and
  // a confirm is refused if a reason has been added since or the account is TWO_PERSON_LAMPORTS further ahead (security
  // round 339): the account keeps playing ordinary runs while the request waits, so a big win made after the first
  // admin looked was lifted by the second admin's confirm with nobody who asked for it having seen it.
  const liftCheck = async (t, u, req, action, on, mark) => {
    if (!on) return null;
    // a stake out on an open run counts as the balance it will be again (security round 151)
    const ahead = Number(u.balance) + Number(await t.stakedTotal(u.address)) + Number(await t.withdrawnTotal(u.address)) - Number(await t.paidInTotal(u.address));
    if (ahead < CFG.twoPersonLamports) return null;
    const reasons = mark ? [mark.reason, ...(Array.isArray(mark.also) ? mark.also : [])] : [];
    await seenGuard(t, req, action, u.address, reasons, ahead);
    const pend = await second(t, req, { action, target: u.address, lamports: 0, always: true });
    if (pend) await seenKeep(t, pend, reasons, ahead);
    return pend ? { ...pend, aheadLamports: ahead, text: `${u.address} is ${ahead / 1e9} SOL ahead of what it put in. ` + pend.text } : null;
  };
  userAction('release', async (t, u, b, req) => { const pend = await liftCheck(t, u, req, 'user.release', !!u.hold, u.hold); if (pend) return pend; if (u.hold) tellOwner(t, req, `Hold (${whyText(u.hold).slice(0, 160)}) released for ${u.address}`); /* every reason (rounds 327, 330) */ u.hold = null; await t.q(`update reviews set status = 'resolved', resolved_at = now(), resolved_by = $2, note = 'released' where address = $1 and kind in ('hold', 'duel-pair', 'pot-pair', 'duel-fan-in', 'pot-fan-in') and status = 'open'`, [u.address, actor(req)]); });
  userAction('flag', async (t, u, b) => { u.flagged = addWhy(u.flagged, String(b.reason || 'manual')); return marksBack(t, u, 'limit'); }); // round 341
  userAction('unflag', async (t, u, b, req) => { const pend = await liftCheck(t, u, req, 'user.unflag', !!u.flagged, u.flagged); if (pend) return pend; if (u.flagged) tellOwner(t, req, `Limit (${whyText(u.flagged).slice(0, 160)}) lifted for ${u.address}`); /* every reason (rounds 328, 330) */ u.flagged = null; sharpReset(u); swishReset(u); }); // judged afresh from here (return and swish rate), or the next result flags them again
  userAction('kyc', async (t, u, b, req) => {
    if (!['none', 'pending', 'verified', 'rejected'].includes(b.status)) throw bad('status must be none, pending, verified or rejected');
    // marking an identity verified opens withdrawals past KYC_WITHDRAW_LAMPORTS, so on an account well ahead of what it
    // put in it takes a second admin, like lifting a hold: one person (or one stolen token) can't wave a bot's winnings
    // past the identity check (launch prep round 63). Any other status, or an account not ahead, needs nobody.
    const pend = await liftCheck(t, u, req, 'user.kyc', b.status === 'verified' && u.kyc !== 'verified');
    if (pend) return pend;
    if (b.status === 'verified' && u.kyc !== 'verified') tellOwner(t, req, `Identity marked verified for ${u.address}: large withdrawals are now open to this wallet`);
    u.kyc = b.status;
  });
  // close an account to play at the player's own request (self-exclusion): for some days, or for good with no days.
  // Deposits and paid play stop; withdrawals, claims and an open run's finish go on. Reopening early needs a note.
  userAction('close', async (t, u, b) => {
    const days = b.days == null ? null : Number(b.days);
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw bad('days must be a whole number from 1 to 3650, or left out for good');
    u.closed = { until: days === null ? null : Date.now() + days * 86_400_000, at: Date.now(), note: b.note ? String(b.note).slice(0, 200) : null };
    // duel marks still waiting for a rival go back to the player once this commits, and from now on nobody is matched
    // with them (launch prep round 72): a rival taking one on after the closure would stake the player's SOL on a
    // result decided after they asked to stop. A duel already under way finishes, like a run already open.
    return marksBack(t, u, 'closure');
  });
  userAction('reopen', async (t, u, b, req) => {
    if (!u.closed) throw bad('This account isn’t closed');
    // a moved account is closed for good: its record and its balance went to the new wallet, and a lost wallet may now
    // be in someone else's hands (launch prep round 67)
    if (u.moved) throw bad(`This account’s balance was moved to ${u.moved.to}, so it stays closed: the player plays from that wallet`);
    const early = u.closed.until == null || u.closed.until > Date.now();
    if (!early) { u.closed = null; return; }
    if (!b.note || String(b.note).length < 5) throw bad('The closure hasn’t ended. Give a note saying why it’s lifted early');
    // A self-exclusion lifted early (security round 695): on one operator's word, with a short note, a player who asked
    // to be kept from playing could be let back in at once, by a mistake, a persuasive call or a leaked token. It now
    // needs a second admin (when there are two), and even then it ends 24 hours later, not at once, as a cooling-off
    // period; a reopen already counting down is left as it is.
    if (u.closed.reopening) throw bad(`This closure is already being lifted: it ends at ${new Date(u.closed.until).toISOString()}`);
    // the request is for the closure as it stood when asked (security round 706): closed again since (for longer, or for
    // good, at the player's request), an old request mustn't lift the new closure
    if (b.approval != null && Number.isSafeInteger(Number(b.approval)) && typeof b.approval !== 'object') {
      const q = (await t.q(`select requested_by, body from approvals where id = $1 and action = 'user.reopen' and target = $2 and status = 'pending'`, [Number(b.approval), u.address])).rows[0];
      const was = q && q.body && q.body.seenAtRequest && q.body.seenAtRequest.closedAt;
      if (q && was !== u.closed.at) throw bad(`The account was closed again after ${q.requested_by} asked to lift it: that request is for the old closure. Ask again if the new one should be lifted too`);
    }
    const wait = await second(t, req, { action: 'user.reopen', target: u.address, lamports: 0, always: true });
    if (wait) { await t.q(`update approvals set body = body || $2::jsonb where id = $1`, [wait.approval, JSON.stringify({ seenAtRequest: { closedAt: u.closed.at } })]); return wait; }
    const until = Date.now() + REOPEN_WAIT_MS;
    u.closed = { ...u.closed, until: u.closed.until == null ? until : Math.min(u.closed.until, until), reopening: { at: Date.now() } }; // who and why go in the audit log only: the player's export carries closed
    tellOwner(t, req, `Self-exclusion of ${u.address} lifted early: it ends ${new Date(u.closed.until).toISOString()} (note: ${String(b.note).slice(0, 120)})`);
    return { closedUntil: new Date(u.closed.until).toISOString() };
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
    // SOL credited to a moved account is paid to whoever holds the old wallet now (a lost one may have been found by
    // someone else; a stolen one is the thief's), and it can be taken out from a closed account: credit the new wallet
    // (launch prep round 67). Taking SOL back from it stays possible.
    if (u.moved && lamports > 0) throw bad(`This account’s balance was moved to ${u.moved.to}: credit that wallet instead`);
    // taking SOL off a held, limited or well-ahead account alone would bring it under the line liftCheck uses, so one
    // admin could then lift the hold or verify its identity alone and ask a second only for an innocent-looking credit
    // back (security round 132): on such an account it takes a second admin too
    const lowers = lamports < 0 && (!!u.hold || !!u.flagged || Number(u.balance) + Number(await t.stakedTotal(u.address)) + Number(await t.withdrawnTotal(u.address)) - Number(await t.paidInTotal(u.address)) >= CFG.twoPersonLamports);
    const pend = await second(t, req, { action: 'user.adjust', target: u.address, lamports, threshold: CFG.twoPersonLamports, always: lowers });
    if (pend) return pend;
    await t.credit(u, lamports, 'adjust', String(b.note).slice(0, 200));
    // after the commit, so a refused or rolled-back change never reads as made
    const by = actor(req);
    t.afterCommit(() => log.alert('adjust-' + u.address + Date.now(), `Manual balance adjustment of ${lamports / 1e9} SOL for ${u.address} by ${by}: ${String(b.note).slice(0, 200)}`, { everyMs: 0 }));
  });

  // ---- moving a balance to a new wallet: the player lost their old wallet or its key was stolen, and has proved to
  // support who they are (what proof is enough is the owner's call: docs/LAUNCH.md). Always two admins, then a wait
  // (MOVE_WAIT_HOURS) before it can be finished, so a request made on a false story can be stopped:
  // - lost: the old wallet is said to be gone. If it signs in during the wait, it isn't gone, and the move is cancelled.
  // - stolen: someone else has the old key. The old wallet can't sign in from the request on, and never again once moved.
  // Starting a move signs the old wallet out everywhere. Finishing it moves the whole balance (move-out, move-in / move-win in the
  // ledger), carries a limit, a hold or a closure over, and closes the old account for good. Rakeback, mission and
  // trophy SOL the player could claim is claimed for them first and moves with the balance (claimAll in server.mjs).
  // What the winner check, the tap check and the new-account rules judge a player by goes with the balance, so a move
  // doesn't start them afresh (security round 128: the record stayed on the old account and only the limit, the hold
  // and a closure came over). The two accounts' play is added up. takenOut: what the old wallet already took out beyond
  // what it put in, which the new wallet's own figures don't show, so the point a person last approved (winSeen) moves
  // down by it and the next review comes no later than it would have on the old wallet.
  const SUMS = ['wagered', 'returned', 'runs', 'cp1', 'hoops', 'swishes'];
  const addObj = (a, b, keys) => { const o = {}; for (const k of keys) o[k] = (Number(a && a[k]) || 0) + (Number(b && b[k]) || 0); return o; };
  function carryRecord(from, to, takenOut) {
    const toBase = to.sharpBase, fromBase = from.sharpBase, toSw = to.swishBase, fromSw = from.swishBase;
    for (const k of SUMS) if (from[k] != null || to[k] != null) to[k] = (Number(from[k]) || 0) + (Number(to[k]) || 0);
    if (from.sharp) {
      const a = from.sharp, b = to.sharp || {};
      const s = addObj(a, b, ['n', 'dev', 'sq', 'over', 'pb', 'pw']);
      if (a.bs != null && (b.bs != null || !b.n)) { s.bs = a.bs + (b.bs || 0); s.bq = (a.bq || 0) + (b.bq || 0); }
      to.sharp = s;
    }
    // a base (from an unflag) stands for history already judged; an account with none had none judged
    if (toBase || fromBase) to.sharpBase = addObj(fromBase, toBase, ['n', 'dev', 'sq', 'over', 'pb', 'pw', 'wagered', 'returned', 'runs']);
    if (toSw || fromSw) to.swishBase = addObj(fromSw, toSw, ['hoops', 'swishes']);
    if (from.bot) to.bot = addObj(from.bot, to.bot, ['n', 's1', 's2', 'sw', 'rings']);
    to.winSeen = (to.winSeen || 0) + Math.max(0, (from.winSeen || 0) - takenOut);
    // trophy SOL is paid out of a share of the bets (TR.RATE x bets, server.mjs trBets). The old account's bets now count
    // on the new one too, so the share the old account already claimed is spent there: without this, the new wallet
    // claimed trophy SOL a second time on the same bets (security round 134)
    to.trOff = (Number(to.trOff) || 0) + (Number(from.trOff) || 0) + TR.claimed(from.tro) / TR.RATE;
  }
  const moveView = (m) => m && { id: m.id, from: m.from_address, to: m.to_address, mode: m.mode, status: m.status, note: m.note, requestedBy: m.requested_by, notBefore: new Date(m.not_before).getTime(), lamports: m.lamports == null ? null : Number(m.lamports), reason: m.reason, createdAt: new Date(m.created_at).getTime() };
  userAction('move', async (t, u, b, req) => {
    const to = addr(String(b.to || ''));
    if (!['lost', 'stolen'].includes(b.mode)) throw bad('mode must be lost (the old wallet is gone) or stolen (someone else has its key)');
    if (!b.note || String(b.note).length < 10) throw bad('Give a note saying how the player proved who they are');
    if (to === u.address) throw bad('That is the same wallet');
    if (screen && (screen.has(u.address) || screen.has(to))) throw bad('One of these wallets is on the blocked wallets list. Take legal advice before moving anything.');
    const w = await t.user(to, { create: false });
    if (!w) throw bad('The new wallet hasn’t signed in yet: the player signs in with it first, so it is theirs');
    if (w.moved) throw bad('The new wallet’s own balance was moved away: pick a wallet the player still controls');
    const busy = (await t.q(`select id from wallet_moves where status = 'waiting' and (from_address in ($1, $2) or to_address in ($1, $2))`, [u.address, to])).rows[0];
    if (busy) throw bad('A move involving one of these wallets is already waiting (' + busy.id + '): cancel it first');
    // what the two admins should see before agreeing: how far the old account is ahead of what it put in, and any
    // withdrawals a winner review held or a person turned down (a move asked for right after one is worth a closer look)
    const ahead = Number(u.balance) + Number(await t.sentTotal(u.address)) - Number(await t.paidInTotal(u.address));
    const held = (await t.q(`select status, count(*)::int as n, coalesce(sum(lamports), 0)::bigint as s from withdrawals
      where address = $1 and status in ('review', 'rejected') and reason ~ '(new account ahead|far ahead of deposits|player-game winnings ahead|winnings limit|hold:|limited account)' group by status`, [u.address])).rows;
    const winnerReviews = held.map((r) => ({ status: r.status, count: r.n, lamports: Number(r.s) }));
    const seen = { aheadLamports: ahead, winnerReviews };
    const pend = await second(t, req, { action: 'wallet.move', target: u.address + '>' + to + ':' + b.mode, lamports: 0, always: true });
    if (pend) return { ...pend, ...seen };
    const id = crypto.randomUUID();
    const until = Date.now() + CFG.moveWaitHours * 3_600_000;
    const note = String(b.note).slice(0, 300);
    await t.q(`insert into wallet_moves (id, from_address, to_address, mode, note, requested_by, not_before) values ($1, $2, $3, $4, $5, $6, $7)`, [id, u.address, to, b.mode, note, actor(req), new Date(until)]);
    u.moving = { id, mode: b.mode, to, until };
    u.tv = (u.tv || 0) + 1; // signed out everywhere: the old wallet's sessions can't spend during the wait
    // and its duel marks still waiting are noted, so whoever beats one of 0.1 SOL or more is held for review (security
    // round 412): marks a thief flew badly with the stolen key stayed up, and the thief's own wallet beat them unreviewed
    // while the move waited for them to settle
    // (marks being flown or raced too, round 448)
    const marks = await t.q(`select id from runs where address = $1 and kind = 'duel' and doc->>'mark' is null and status in ('waiting', 'playing', 'matched') order by created_at for update`, [u.address]);
    for (const row of marks.rows) { const run = await t.run(row.id); if (run && !run.mark && ['waiting', 'playing', 'matched'].includes(run.status)) run.ownerOut = Date.now(); }
    const when = new Date(until).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const aheadText = ahead > 0 ? ` The old account is ${ahead / 1e9} SOL ahead of what it put in; that part stays counted as winnings on the new wallet.` : '';
    const heldText = winnerReviews.length ? ` It had withdrawals held for review or turned down: ${winnerReviews.map((r) => `${r.count} ${r.status} (${r.lamports / 1e9} SOL)`).join(', ')}.` : '';
    t.afterCommit(() => log.alert('move-' + id, `A move of ${u.address}'s balance (${u.balance / 1e9} SOL now) to ${to} was started (${b.mode} wallet): ${note}.${aheadText}${heldText} It can be finished from ${when}: npm run admin -- moves finish ${id}. ${b.mode === 'lost' ? 'If the old wallet signs in before then, it is cancelled.' : 'The old wallet can’t sign in from now on.'} If this isn't right: npm run admin -- moves cancel ${id}`, { everyMs: 0 }));
    return { move: { id, from: u.address, to, mode: b.mode, notBefore: until }, ...seen };
  });
  r.get('/moves', wrap(async (req) => {
    const all = req.query.all === '1';
    const rows = (await db.pool.query(`select * from wallet_moves where ($1 or status = 'waiting') order by created_at desc limit 200`, [all])).rows;
    return { moves: rows.map(moveView) };
  }));
  // the old account's row, locked first (the order every move takes, so two moves can't wait on each other)
  async function lockMove(t, id) {
    const m = (await t.q(`select * from wallet_moves where id = $1`, [String(id)])).rows[0];
    if (!m) throw new HttpError(404, 'No such move');
    const from = await t.user(m.from_address, { create: false });
    const to = await t.user(m.to_address, { create: false });
    const fresh = (await t.q(`select * from wallet_moves where id = $1 for update`, [m.id])).rows[0];
    if (fresh.status !== 'waiting') throw bad('That move is ' + fresh.status);
    return { m: fresh, from, to };
  }
  r.post('/moves/:id/cancel', wrap(async (req) => tx(async (t) => {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) throw new HttpError(404, 'No such move');
    const { m, from } = await lockMove(t, req.params.id);
    const reason = String((req.body || {}).note || 'cancelled by an admin').slice(0, 200);
    await t.q(`update wallet_moves set status = 'cancelled', reason = $2, updated_at = now() where id = $1`, [m.id, reason]);
    if (from.moving && from.moving.id === m.id) from.moving = null;
    await t.audit(actor(req), 'move.cancel', m.id, { from: m.from_address, to: m.to_address, reason });
    tellOwner(t, req, `The move of ${m.from_address}'s balance to ${m.to_address} was cancelled (${reason})`);
    return { ok: true, move: moveView({ ...m, status: 'cancelled', reason }) };
  })));
  r.post('/moves/:id/finish', wrap(async (req) => tx(async (t) => {
    if (!/^[0-9a-f-]{36}$/.test(req.params.id)) throw new HttpError(404, 'No such move');
    const { m, from, to } = await lockMove(t, req.params.id);
    const left = new Date(m.not_before).getTime() - Date.now();
    if (left > 0) throw bad(`The wait isn’t over: it can be finished in ${Math.ceil(left / 3_600_000)} hours (${new Date(m.not_before).toISOString()})`);
    if (screen && (screen.has(m.from_address) || screen.has(m.to_address))) throw bad('One of these wallets is now on the blocked wallets list. Take legal advice before moving anything.');
    if (await t.openRun(m.from_address)) throw bad('The old account has a run in play. It ends by itself (or cash it out as the player); then finish the move.');
    const open = (await t.q(`select
      (select count(*) from withdrawals where address = $1 and status in ('review', 'queued', 'sending'))::int as w,
      (select count(*) from runs where address = $1 and status in ('waiting', 'matched'))::int as d,
      (select count(*) from pot_entries e join pots p on p.day = e.day where e.address = $1 and not p.settled)::int as p`, [m.from_address])).rows[0];
    if (open.w) throw bad('The old account has a withdrawal in review, queued or sending. Settle it first.');
    if (open.d) throw bad('The old account has a duel mark waiting. It settles or is refunded by itself; then finish the move.');
    // a pot the old account entered pays its prize, or refunds its entries, to the old account when it settles: finished
    // first, that SOL landed on a closed account after the balance had gone (launch prep round 66)
    if (open.p) throw bad('The old account has attempts in a daily pot that hasn’t settled. It settles at midnight UTC (its prize or refund goes to the old account); then finish the move.');
    // rewards the old account could claim go with the balance, claimed for the player (they count as winnings below)
    const claimed = claimAll ? await claimAll(t, from) : { rakeback: 0, mission: 0, trophy: 0 };
    const lamports = from.balance;
    // Only the part of the balance that is the player's own money (what the old wallet put in and hasn't taken out)
    // arrives as paid in; the rest stays winnings ('move-win'), so the winner reviews still see it. Counted all as paid
    // in, a move washed winnings: an admin rejected a far-ahead withdrawal, the player had the balance moved to a new
    // wallet, and the new wallet took all 1.4 SOL out at once with no review (security round 128).
    const net = Number(await t.paidInTotal(m.from_address)) - Number(await t.sentTotal(m.from_address));
    const own = Math.max(0, Math.min(lamports, net)), won = lamports - own;
    if (lamports > 0) {
      await t.credit(from, -lamports, 'move-out', m.id);
      if (own > 0) await t.credit(to, own, 'move-in', m.id);
      if (won > 0) await t.credit(to, won, 'move-win', m.id);
    }
    carryRecord(from, to, Math.max(0, -net));
    // the lifetime withdrawals KYC_WITHDRAW_LAMPORTS counts come along, so a move doesn't start them again: counted per
    // wallet, a player who had taken out all they could unverified had support move them and took the limit out again,
    // after each move (security round 155). A verified identity comes along too: it's the same person
    to.wdBefore = (Number(to.wdBefore) || 0) + (Number(from.wdBefore) || 0) + Number(await t.withdrawnTotal(m.from_address));
    if (from.kyc === 'verified' && to.kyc !== 'verified') to.kyc = 'verified';
    await t.q(`update users set created_at = least(created_at, $2) where address = $1`, [to.address, new Date(from.createdAt)]);
    if (from.createdAt < to.createdAt) to.createdAt = from.createdAt;
    // a limit, a hold or a closure doesn't come off by changing wallets, and neither does the record the winner check
    // judges by: if the two accounts' play together would be limited, the new one is
    if (!from.flagged && !to.flagged) { const why = sharpWhy(to, CFG) || swishWhy(to); if (why) to.flagged = { reason: why + ' (with the play of ' + m.from_address + ')', at: Date.now() }; }
    if (from.flagged && !to.flagged) to.flagged = { ...from.flagged, reason: 'moved from ' + m.from_address + ': ' + String(from.flagged.reason || '').slice(0, 80) };
    if (from.hold && !to.hold) to.hold = { ...from.hold, reason: 'moved from ' + m.from_address + ': ' + String(from.hold.reason || '').slice(0, 80) };
    const shut = from.closed && (from.closed.until == null || from.closed.until > Date.now());
    if (shut && !(to.closed && (to.closed.until == null || (from.closed.until != null && to.closed.until >= from.closed.until)))) to.closed = { ...from.closed };
    from.moving = null;
    from.moved = { id: m.id, to: m.to_address, mode: m.mode, at: Date.now() };
    from.closed = { until: null, at: Date.now(), note: 'wallet moved to ' + m.to_address };
    from.tv = (from.tv || 0) + 1;
    await t.q(`update wallet_moves set status = 'done', lamports = $2, updated_at = now() where id = $1`, [m.id, lamports]);
    await t.audit(actor(req), 'move.finish', m.id, { from: m.from_address, to: m.to_address, lamports, own, won, claimed, mode: m.mode });
    tellOwner(t, req, `${lamports / 1e9} SOL moved from ${m.from_address} to ${m.to_address} (${m.mode} wallet); the old account is closed${won > 0 ? `. ${won / 1e9} SOL of it was winnings and is still counted as winnings` : ''}`);
    return { ok: true, lamports, ownLamports: own, winningsLamports: won, claimed, move: moveView({ ...m, status: 'done', lamports }) };
  })));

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
      if (u.moved) throw bad(`That wallet’s balance was moved to ${u.moved.to}: credit the new wallet by hand (adjust), then mark this one ignore`);
      // SOL from a wallet reported stolen is set aside while its move waits: credited now, it would go with the move to
      // the new wallet, before anyone has decided whose it is. Decide the move first.
      if (u.moving) throw bad(`A move of this wallet’s balance to ${u.moving.to} is waiting: finish or cancel it first. If it finishes, this SOL may be the thief’s or, if the report was false, the owner’s; check before crediting anyone`);
      const pend = await second(t, req, { action: 'unmatched.credit', target: d.signature + ':' + d.from_address, lamports: Number(d.lamports), threshold: CFG.twoPersonLamports });
      if (pend) return { ok: true, ...pend };
      if (!(await t.insertDeposit({ signature: d.signature, address: u.address, lamports: d.lamports, slot: d.slot, source: 'admin' }))) throw bad('Already credited');
      await t.credit(u, d.lamports, 'deposit', d.signature);
    } else if (action === 'credit-to') {
      // sent for a player from somewhere else (an exchange, another of their wallets): credited to that player, never
      // on one person's word, and only once the operator has seen proof (anyone can read the transaction on chain)
      const to = addr(String((req.body || {}).to || ''));
      if (!note || String(note).length < 10) throw bad('Give a note saying what proof you saw that it is this player’s (the exchange’s withdrawal record, say)');
      if (d.from_address.startsWith('unexplained:') === false && to === d.from_address) throw bad('That is the sender: use credit');
      if (screen && (screen.has(to) || (!d.from_address.startsWith('unexplained:') && screen.has(d.from_address)))) throw bad('One of these wallets is on the blocked wallets list. Take legal advice.');
      const u = await t.user(to, { create: false });
      if (!u) throw bad('That player hasn’t signed in: they sign in, then claim it from the Wallet page');
      if (u.moved) throw bad(`That wallet’s balance was moved to ${u.moved.to}: credit that one`);
      if (u.moving) throw bad(`A move of that wallet’s balance to ${u.moving.to} is waiting: finish or cancel it first, then credit the wallet that holds the account`);
      const pend = await second(t, req, { action: 'unmatched.credit-to', target: d.signature + ':' + d.from_address + '>' + to, lamports: Number(d.lamports), threshold: CFG.twoPersonLamports, always: true });
      if (pend) return { ok: true, ...pend };
      if (!(await t.insertDeposit({ signature: d.signature, address: u.address, lamports: d.lamports, slot: d.slot, source: 'claim' }))) throw bad('That player already has a deposit from this transaction');
      await t.credit(u, d.lamports, 'deposit', d.signature);
      const claimed = (await t.q(`select 1 from deposit_claims where signature = $1 and from_address = $2 and address = $3`, [d.signature, d.from_address, to])).rows.length > 0;
      const by = actor(req);
      t.afterCommit(() => log.alert('credit-to-' + d.signature, `${Number(d.lamports) / 1e9} SOL set aside in ${d.signature} (from ${d.from_address}) was credited to ${to}${claimed ? '' : ', who hadn’t claimed it from the Wallet page'}, by ${by}: ${String(note).slice(0, 200)}`, { everyMs: 0 }));
    } else if (action !== 'refunded' && action !== 'ignore') throw bad('action must be credit, credit-to, refunded or ignore');
    else {
      // a player says it's theirs: sending it back to an exchange's wallet usually loses it, so say what was decided
      const claims = (await t.q(`select address from deposit_claims where signature = $1 and from_address = $2`, [d.signature, d.from_address])).rows.map((r) => r.address);
      if (claims.length && (!note || String(note).length < 10)) throw bad(`${claims.join(', ')} claimed this as theirs (sent from an exchange or another wallet). Sending it back to the sender, often an exchange, usually loses it: credit it to the player (credit-to) once you've seen proof, or give a note saying why not`);
    }
    const status = action === 'credit' ? 'credited' : action === 'credit-to' ? 'credited-to' : action;
    const noteText = action === 'credit-to' ? 'to ' + String(req.body.to) + ': ' + String(note).slice(0, 200) : note || null;
    await t.q(`update unmatched_deposits set status = $3, note = $4 where signature = $1 and from_address = $2`, [d.signature, d.from_address, status, noteText]);
    await resolveRefs(t, d.signature, actor(req), action);
    await t.audit(actor(req), 'unmatched.' + action, d.signature, { from: d.from_address, lamports: d.lamports, note, ...(action === 'credit-to' ? { to: req.body.to } : {}) });
    return { ok: true };
  })));

  // ---- switches and lists
  r.post('/pause', wrap(async (req) => tx(async (t) => {
    const cur = await t.setting('pause', {}), b = req.body || {}, next = { ...cur };
    for (const k of ['play', 'deposits', 'withdrawals']) if (typeof b[k] === 'boolean') next[k] = b[k];
    // an evacuated hot wallet's key is in someone else's hands: deposits would go to it and withdrawals would be paid
    // from what's topped up into it. Neither resumes on that key unless forced (security launch round 98)
    const onGone = (await t.setting('evacuatedHot', [])).includes(chain.address);
    const resuming = ['deposits', 'withdrawals'].filter((k) => cur[k] && next[k] === false);
    let forced = null;
    if (onGone && resuming.length) {
      if (b.force !== true) throw Object.assign(new HttpError(409, `The hot wallet ${chain.address} was evacuated, so its key may be in someone else's hands: ${resuming.join(' and ')} stay paused until the server runs on a new hot wallet key (keygen, put the old address in RETIRED_HOUSE_ADDRESSES, restart, top it up from the cold wallet). To resume on this key anyway, add --force (with two admins, a second confirms it)`), { code: 'evacuated' });
      // with two admins it takes both: one stolen admin token alone can't turn deposits back on into a wallet whose
      // key someone else holds (security launch round 99)
      const pend = await second(t, req, { action: 'pause.force', target: chain.address + ' ' + resuming.join('+'), lamports: 0, always: true });
      if (pend) return pend;
      forced = chain.address;
    }
    // play that paused itself because the house lost fast: turning it back on also starts the loss count afresh (below),
    // so one stolen admin token, with a bot that beats the game, could turn it back on each time it trips and let the
    // house lose a fifth of its reserves an hour, again and again. With two admins it takes both (security round 742).
    // An admin's own pause is lifted as before.
    if (cur.play && next.play === false && cur.playWhy === 'house-loss') {
      const pend = await second(t, req, { action: 'pause.resume-play', target: 'house-loss', lamports: 0, always: true });
      if (pend) return pend;
    }
    if (next.play !== true || !cur.play) delete next.playWhy; // a pause set or lifted by hand is the admin's own
    await t.putSetting('pause', next);
    // play back on after the breaker paused it: what the house lost before now has been looked at, so the loss breaker
    // counts from here. Lifting an admin's own pause doesn't start the count afresh (security round 761): pausing and
    // resuming alone, every so often, would otherwise keep the hour's and the day's counts from ever reaching the line
    if (cur.play && next.play === false && cur.playWhy === 'house-loss') await t.putSetting('houseLossFrom', { at: Date.now(), by: actor(req) });
    await t.audit(actor(req), 'pause', null, forced ? { ...next, forced } : next);
    t.afterCommit(() => { resetPauses(); log.alert('pause-' + JSON.stringify(next) + (forced ? '-forced' : ''), `Pause switches set: ${JSON.stringify(next)}${forced ? `. ${resuming.join(' and ')} resumed by ${nameOf(req)} on the hot wallet ${forced}, which was evacuated: its key may be in someone else's hands` : ''}`, { level: forced ? 'error' : undefined, everyMs: 0 }); });
    return { pause: next };
  })));
  // the blocked wallets list: how many, and re-read the file now (after updating it) instead of waiting for the timer
  // the blocked wallets list: how many, re-read the file now (after updating it) instead of waiting for the timer, and
  // accept a file that drops more addresses than BLOCKED_WALLETS_MAX_DROP (held until then: lib/screen.mjs)
  const sync = syncScreen || (async () => screen.reload());
  r.get('/blocked-wallets', wrap(async () => ({ size: screen.size, file: !!CFG.blockedWalletsFile, loadedAt: screen.loadedAt ? new Date(screen.loadedAt).toISOString() : null,
    fileUpdatedAt: screen.fileAt ? new Date(screen.fileAt).toISOString() : null, held: screen.held })));
  r.post('/blocked-wallets/reload', wrap(async (req) => {
    const r2 = await sync();
    await tx((t) => t.audit(actor(req), 'blocked-wallets.reload', null, { size: r2.size, added: (r2.added || []).length, held: r2.held || 0, error: !!r2.error }));
    if (r2.error) throw new HttpError(409, 'Couldn’t read BLOCKED_WALLETS_FILE; still using the last list (' + r2.size + ' addresses)');
    return { size: r2.size, added: (r2.added || []).length, held: r2.held || 0 };
  }));
  r.post('/blocked-wallets/accept', wrap(async (req) => {
    const r0 = await sync();
    if (r0.error) throw new HttpError(409, 'Couldn’t read BLOCKED_WALLETS_FILE; nothing to accept');
    if (!r0.held) return { size: r0.size, held: 0, accepted: false };
    const dropped = r0.held;
    await tx(async (t) => {
      await t.putSetting('blockedWalletsAccept', { sha: r0.sha, by: actor(req), at: new Date().toISOString() });
      await t.audit(actor(req), 'blocked-wallets.accept', null, { sha: r0.sha, dropped });
    });
    const r2 = await sync();
    log.alert('blocked-wallets-accepted', `${actor(req)} accepted a BLOCKED_WALLETS_FILE that drops ${dropped} address(es): they can use the game again.`, { level: 'warn', everyMs: 0 });
    return { size: r2.size, held: r2.held || 0, accepted: true, dropped };
  }));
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
    const rows = (await db.slowQuery(`select u.address, u.balance, coalesce(l.sum, 0)::bigint as ledger from users u
      left join (select address, sum(delta) as sum from ledger group by address) l on l.address = u.address
      where u.balance <> coalesce(l.sum, 0)`)).rows;
    // and the running total of what's owed (db.mjs migration 8) against a full count
    const o = await tx(async (t) => { const [a, b] = [await t.owed(), await t.owedScan()]; return { tracked: { balances: a.balances, rakeback: a.rakeback, missions: a.missions, trophies: a.trophies }, counted: b }; }, { slow: true });
    const owedOk = ['balances', 'rakeback', 'missions', 'trophies'].every((k) => o.tracked[k] === o.counted[k]);
    return { ok: rows.length === 0 && owedOk, mismatches: rows, owed: { ok: owedOk, ...o } };
  }));
  // whether alerts are reaching anyone: a webhook that answers with an error or not at all looks fine until the night
  // something goes wrong, so count deliveries and let the operator send one to see
  function alertView() {
    const a = log.alerts || {};
    return { webhook: !!CFG.alertWebhook, sent: a.sent || 0, failed: a.failed || 0, failingInRow: a.failRow || 0, lastOk: a.lastOk ? new Date(a.lastOk).toISOString() : null, lastFail: a.lastFail ? new Date(a.lastFail).toISOString() : null, lastStatus: a.lastStatus ?? null, heartbeatHeld: !!(CFG.alertWebhook && CFG.heartbeatUrl && (a.failRow || 0) >= CFG.alertFailHold) };
  }
  r.get('/alerts', wrap(async () => alertView()));
  // what the start check found when the database was behind the chain (lib/payments.mjs startCheck): sends matched to
  // waiting withdrawals, and sends that match nothing (after a restore: withdrawals asked for after the backup)
  async function behindView() {
    const b = await tx((t) => t.setting('behind', null));
    return b ? { at: b.at, matched: b.matched.length, unmatched: b.unmatched.length } : null;
  }
  r.get('/behind', wrap(async () => ({ behind: await tx((t) => t.setting('behind', null)) })));
  r.post('/behind/done', wrap(async (req) => tx(async (t) => {
    const b = await t.setting('behind', null);
    if (!b) throw new HttpError(400, 'Nothing to clear: the start check found the database up to date');
    await t.q(`delete from settings where key = 'behind'`);
    await t.audit(actor(req), 'behind.done', null, { at: b.at, matched: b.matched.length, unmatched: b.unmatched.length });
    return { ok: true, note: 'Cleared. Withdrawals stay paused until you resume them (npm run admin -- resume withdrawals).' };
  })));
  // tokens (USDC and the like) sent to the hot wallet by mistake: never credited, sent back or marked handled
  // The list holds 200, newest first, and a made-up token costs a stranger a network fee to send: 210 of them (0.001 SOL)
  // pushed a newcomer's mistaken token out of it, and support had no other way to find it (security round 296). Support
  // can now look one up by its sender or its signature, those being sent back or held come first, and the count says
  // how many are on record
  r.get('/tokens', wrap(async (req) => {
    const all = req.query.all === '1';
    const by = typeof req.query.from === 'string' && req.query.from ? req.query.from : null;
    const sig = typeof req.query.signature === 'string' && req.query.signature ? req.query.signature : null;
    if ((by && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(by)) || (sig && !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig))) throw bad('from must be a wallet address and signature a transaction signature');
    const where = [], args = [];
    if (!all) where.push(`status in ('open', 'returning', 'frozen', 'evacuated')`);
    if (by) { args.push(by); where.push(`from_address = $${args.length}`); }
    if (sig) { args.push(sig); where.push(`signature = $${args.length}`); }
    const w = where.length ? 'where ' + where.join(' and ') : '';
    const tokens = (await db.pool.query(`select signature, account, mint, program, amount::text, decimals, from_address, from_account, slot, status, note, return_signature, created_at, updated_at
      from token_deposits ${w} order by case when status in ('returning', 'frozen') then 0 else 1 end, created_at desc limit 200`, args)).rows;
    const total = Number((await db.pool.query(`select count(*)::int as n from token_deposits ${w}`, args)).rows[0].n);
    return { tokens, total };
  }));
  r.post('/tokens/return', wrap(async (req) => {
    const b = req.body || {};
    if (typeof b.signature !== 'string' || !b.signature) throw bad('signature is required');
    const r1 = await payments.returnToken(actor(req), b.signature, typeof b.account === 'string' && b.account ? b.account : null, typeof b.why === 'string' ? b.why.slice(0, 200) : null);
    if (r1.error) throw new HttpError(r1.status || 400, r1.error);
    if (r1.state === 'returned') await tx((t) => resolveRefs(t, b.signature, actor(req), 'sent back'));
    return r1;
  }));
  r.post('/tokens/resolve', wrap(async (req) => tx(async (t) => {
    const { signature, account, action, note } = req.body || {};
    if (!['kept', 'returned', 'ignore'].includes(action)) throw bad('action must be kept, returned (sent back by hand) or ignore');
    const rows = (await t.q(`select * from token_deposits where signature = $1 ${account ? 'and account = $2' : ''} for update`, account ? [String(signature), String(account)] : [String(signature)])).rows;
    if (!rows.length) throw new HttpError(404, 'No token arrival on record with that signature');
    if (rows.length > 1) throw bad('That transaction brought more than one token: name the token account too');
    const d = rows[0];
    if (!['open', 'frozen', 'evacuated'].includes(d.status)) throw bad(d.status === 'returning' ? 'A return is on its way: run tokens return again to see whether it landed' : 'Already ' + d.status);
    await t.q(`update token_deposits set status = $3, note = $4, updated_at = now() where signature = $1 and account = $2`, [d.signature, d.account, action, note ? String(note).slice(0, 300) : d.note]);
    await resolveRefs(t, d.signature, actor(req), action);
    await t.audit(actor(req), 'token.' + action, d.signature, { account: d.account, mint: d.mint, amount: String(d.amount), note: note || null });
    return { ok: true };
  })));
  r.post('/alert-test', wrap(async (req) => {
    if (!log.alertTest) throw new HttpError(500, 'Alerts can\'t be tested on this server');
    const r1 = await log.alertTest(`Test alert from ${actor(req)}. If you can read this, alerts reach this channel.`);
    await tx((t) => t.audit(actor(req), 'alert.test', null, { ok: r1.ok, status: r1.status }));
    return { ...r1, alerts: alertView() };
  }));
  // everything in the hot wallet to the cold wallet, now (a key in someone else's hands); support tokens are refused above
  r.post('/evacuate', wrap(async (req) => {
    const why = typeof req.body?.why === 'string' ? req.body.why.slice(0, 200) : '';
    return payments.evacuate(actor(req), why || null);
  }));
  // a new cold wallet: COLD_ADDRESS was changed in the .env and the server keeps sending to the pinned one until this
  // confirms it (lib/cold.mjs). The address must be the one in the .env, so the change takes both; with two admin
  // tokens a second person confirms it.
  r.post('/cold-address', wrap(async (req) => tx(async (t) => {
    const address = String(req.body?.address || '');
    if (!cold.pending) throw bad(cold.address ? `Sweeps already go to the cold wallet in COLD_ADDRESS (${cold.address}). To change it, set the new address in COLD_ADDRESS, restart, then confirm it here.` : 'COLD_ADDRESS is not set');
    if (address !== cold.pending) throw bad(`That isn't the address in COLD_ADDRESS (${cold.pending}). Type the new cold wallet address exactly as it is there.`);
    const pend = await second(t, req, { action: 'cold.change', target: address, lamports: 0, always: true });
    if (pend) return pend;
    const v = await confirmCold(t, cold, address, actor(req));
    t.afterCommit(() => {
      cold.address = address; cold.pending = null;
      if (CFG.reservesFromCold && chain.reserveList) { chain.reserveList = [address]; chain.invalidate?.(); }
      log.alert('cold-change-' + Date.now(), `The cold wallet is now ${address} (was ${v.from}), confirmed by ${nameOf(req)}. Sweeps and evacuations go there from now on.`, { everyMs: 0 });
    });
    return { ok: true, cold: address, was: v.from };
  })));
  // a new hot wallet key: the server started with a key this database hasn't run with, and deposits and withdrawals wait
  // until this confirms it (lib/cold.mjs, launch prep round 138). The address must be the one the server now runs with,
  // so the change takes both the key on the host and this; with two admin tokens a second person confirms it.
  r.post('/hot-address', wrap(async (req) => tx(async (t) => {
    const address = String(req.body?.address || '');
    if (!hot.pending) throw bad(`No hot wallet key is waiting: the server runs with the one it has always used (${chain.address}).`);
    if (address !== hot.pending) throw bad(`That isn't the hot wallet the server now runs with (${hot.pending}). Type its address exactly.`);
    const pend = await second(t, req, { action: 'hot.change', target: address, lamports: 0, always: true });
    if (pend) return pend;
    const v = await confirmHot(t, hot, address, actor(req));
    t.afterCommit(() => {
      hot.address = address; hot.pending = null;
      log.alert('hot-change-' + Date.now(), `The hot wallet is now ${address} (was ${v.from}), confirmed by ${nameOf(req)}. Deposits and withdrawals go on. Put ${v.from} in RETIRED_HOUSE_ADDRESSES and move what's left in it to the cold wallet.`, { everyMs: 0 });
    });
    return { ok: true, hot: address, was: v.from };
  })));
  // addresses added to RESERVE_ADDRESSES: counted in the bankroll only once confirmed here (lib/cold.mjs), exactly the
  // ones the .env added, by a second admin when there are two
  r.post('/reserve-addresses', wrap(async (req) => tx(async (t) => {
    const add = Array.isArray(req.body?.addresses) ? req.body.addresses.map(String) : [];
    if (!reserves.pending.length) throw bad('No address in RESERVE_ADDRESSES is waiting: the bankroll already counts every one listed there.');
    if ([...add].sort().join(',') !== [...reserves.pending].sort().join(',')) throw bad(`Confirm exactly the addresses added to RESERVE_ADDRESSES: ${reserves.pending.join(' ')}`);
    const pend = await second(t, req, { action: 'reserves.add', target: [...reserves.pending].sort().join(','), lamports: 0, always: true });
    if (pend) return pend;
    const all = await confirmReserves(t, reserves, actor(req));
    const added = reserves.pending.slice();
    t.afterCommit(() => {
      reserves.list = all; reserves.pending = [];
      chain.reserveList = all; chain.invalidate?.();
      log.alert('reserves-add-' + Date.now(), `The bankroll now also counts ${added.join(', ')}, confirmed by ${nameOf(req)}.`, { everyMs: 0 });
    });
    return { ok: true, counted: all };
  })));
  r.post('/sweep', wrap(async (req) => { const id = await payments.sweep(); await tx((t) => t.audit(actor(req), 'sweep.manual', id, {})); return { ok: true, transfer: id }; }));
  r.post('/reconcile', wrap(async () => { await payments.reconcile(); await payments.processQueue(); await settlePots(); return { ok: true }; }));
  r.post('/watch-deposits', wrap(async () => { await payments.watchDeposits(); if (payments.retired.size) await payments.watchRetired(); await payments.watchTokens(); return { ok: true }; }));

  app.use('/api/admin', r);
}
