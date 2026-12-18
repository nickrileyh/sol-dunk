// Postgres storage. Every request runs in one transaction: it locks the rows it changes (the player's row first), works
// on plain objects, and writes them back at commit. Balances can't go negative (a CHECK constraint), a player can have
// only one open run (a unique index), a deposit's signature is credited once (a primary key), and every balance change
// is written to the ledger with the balance after it.
import pg from 'pg';
import { createRequire } from 'module';

const TR = createRequire(import.meta.url)('../../src/trophies.cjs');

pg.types.setTypeParser(20, (v) => { // int8 as a JS number; refuse anything a double can't hold exactly
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('int8 out of the safe range: ' + v);
  return n;
});

export const OPEN = ['playing', 'checkpoint'];
const HELD = [...OPEN, 'waiting', 'matched']; // and a duel mark waiting for its rival: its entry is still owed

// when this server last cleared expired sign-in messages (putNonce)
const NONCE_SWEEP_MS = 10_000;
let nonceSweptAt = 0;

const MIGRATIONS = [
  // 1: everything the server keeps
  `
  create table users (
    address text primary key,
    balance bigint not null default 0 check (balance >= 0),
    doc jsonb not null default '{}',
    flagged jsonb,
    hold jsonb,
    kyc text not null default 'none',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create table runs (
    id uuid primary key,
    address text not null references users(address),
    kind text not null default 'run',
    status text not null,
    bet bigint not null,
    exposure bigint not null default 0,
    doc jsonb not null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create unique index runs_one_open on runs(address) where status in ('playing', 'checkpoint');
  create index runs_open on runs(status) where status in ('playing', 'checkpoint');
  create index runs_by_address on runs(address, created_at desc);
  create table pots (day text primary key, settled boolean not null default false, doc jsonb not null);
  create table pot_entries (
    day text not null references pots(day),
    address text not null references users(address),
    doc jsonb not null,
    primary key (day, address)
  );
  create table deposits (
    signature text not null,
    address text not null references users(address),
    lamports bigint not null check (lamports > 0),
    slot bigint,
    source text not null,
    created_at timestamptz not null default now(),
    primary key (signature, address)
  );
  create index deposits_by_address on deposits(address, created_at desc);
  create table unmatched_deposits (
    signature text not null,
    from_address text not null,
    lamports bigint not null,
    slot bigint,
    status text not null default 'open',
    note text,
    created_at timestamptz not null default now(),
    primary key (signature, from_address)
  );
  create table withdrawals (
    id uuid primary key,
    address text not null references users(address),
    lamports bigint not null check (lamports > 0),
    status text not null,
    auto boolean not null default true,
    reason text,
    signature text unique,
    last_valid bigint,
    attempts int not null default 0,
    error text,
    history jsonb not null default '[]',
    reviewed_by text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    sent_at timestamptz
  );
  create index withdrawals_by_status on withdrawals(status);
  create index withdrawals_by_address on withdrawals(address, created_at desc);
  create table transfers (
    id uuid primary key,
    kind text not null,
    to_address text not null,
    lamports bigint not null check (lamports > 0),
    status text not null,
    signature text unique,
    last_valid bigint,
    attempts int not null default 0,
    error text,
    history jsonb not null default '[]',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    sent_at timestamptz
  );
  create table ledger (
    id bigserial primary key,
    address text not null,
    delta bigint not null,
    kind text not null,
    ref text,
    balance_after bigint not null,
    created_at timestamptz not null default now()
  );
  create index ledger_by_address on ledger(address, id desc);
  create table settings (key text primary key, value jsonb not null);
  create table nonces (address text primary key, message text not null, exp bigint not null);
  create table allowlist (address text primary key, note text, created_at timestamptz not null default now());
  create table reviews (
    id bigserial primary key,
    kind text not null,
    address text,
    ref text,
    details jsonb,
    status text not null default 'open',
    created_at timestamptz not null default now(),
    resolved_at timestamptz,
    resolved_by text,
    note text
  );
  create index reviews_open on reviews(status) where status = 'open';
  create table audit (id bigserial primary key, actor text, action text not null, target text, details jsonb, created_at timestamptz not null default now());
  `,
  // 2: duels. A flight that set the mark waits for a rival ('waiting', then 'matched' while one is flying); its
  // entry is still the player's until the duel settles, so it counts as owed (see owed()).
  `
  create index runs_held on runs(status) where status in ('waiting', 'matched');
  create index runs_duel_marks on runs(created_at) where kind = 'duel' and status = 'waiting';
  `,
  // the slot a withdrawal or transfer landed in: owed(slot) counts a withdrawal that landed after a reserves reading
  `
  alter table withdrawals add column landed_slot bigint;
  alter table transfers add column landed_slot bigint;
  create index withdrawals_landed on withdrawals(landed_slot) where status = 'sent';
  `,
  // the amounts owed() adds up over every account, kept as columns that Postgres works out from the doc whenever a
  // user is written: reading them out of each account's JSON on every bet took about 0.4 s at 10,000 accounts and
  // 1.1 s at 50,000, under the lock every run start waits on (speed round 47). Same sums, about 30 times faster.
  `
  alter table users
    add column rb_owed numeric generated always as (coalesce((doc->'rb'->>'acc')::numeric, 0) + coalesce((doc->'rb'->>'ready')::numeric, 0)) stored,
    add column ms_ready numeric generated always as (coalesce((doc->'ms'->>'ready')::numeric, 0)) stored,
    add column tr_open numeric generated always as (coalesce((doc->>'trOpen')::numeric, 0)) stored,
    add column tr_base numeric generated always as (coalesce((doc->>'wagered')::numeric, 0) - coalesce((doc->>'cp1')::numeric, 0)) stored,
    add column tr_paid numeric generated always as (coalesce((doc->>'trophyPaid')::numeric, 0)) stored;
  `,
  // what each player paid in (deposits, faucet, operator credits) without reading their bets and wins: the withdrawal
  // checks add this up, and a heavy player's ledger is nearly all bets (speed round 48)
  `
  create index ledger_paid_in on ledger(address) include (delta, kind) where kind in ('deposit', 'faucet', 'adjust');
  `,
  // whether a pot entry has a best flight, so the open pot's entrant count reads no flights (speed round 49)
  `
  alter table pot_entries add column has_best boolean generated always as (jsonb_typeof(doc->'best') = 'object') stored;
  create index pot_entries_best on pot_entries(day) where has_best;
  `,
  // marks waiting for a rival, by stake: the duel page counts them and a new entry finds the oldest at its stake from the
  // bet column instead of each mark's saved flight (speed round 50)
  `
  create index runs_duel_stakes on runs(bet, created_at) where kind = 'duel' and status = 'waiting';
  `
];

const RETRY = new Set(['40001', '40P01']); // serialization failure, deadlock: safe to run the whole transaction again
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = (v) => JSON.stringify(v === undefined ? null : v);

function userFrom(row) {
  return { ...row.doc, address: row.address, balance: row.balance, flagged: row.flagged, hold: row.hold, kyc: row.kyc, createdAt: row.created_at.getTime() };
}
function userDoc(u) {
  const { address, balance, flagged, hold, kyc, createdAt, ...doc } = u; // eslint-disable-line no-unused-vars
  return doc;
}

// What a player put in, per address, over ledger rows of kind deposit, faucet or adjust: deposits and test SOL, plus what
// operators credited by hand net of what they took back (at least 0). Counting only the positive adjustments let a credit
// that was put right by a second adjustment (a mistake undone) stay counted as money put in, and that much of the
// player's winnings then went out past the winner reviews (round 129).
const PAID_IN = `coalesce(sum(delta) filter (where kind in ('deposit', 'faucet') and delta > 0), 0) + greatest(0, coalesce(sum(delta) filter (where kind = 'adjust'), 0))`;

// A run or withdrawal id is a UUID in its usual form. Postgres refuses anything else, so a look-alike (36 hex digits and
// dashes in any order) used to reach it and come back as a 500 logged as a server error (security round 185).
const isUuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
export class Tx {
  constructor(c) { this.c = c; this.users = new Map(); this.runs = new Map(); this.after = []; }
  q(sql, args) { return this.c.query(sql, args); }
  // run fn after the transaction commits (alerts, kicking off a withdrawal)
  afterCommit(fn) { this.after.push(fn); }

  // ---- players
  // lock: the row is locked until commit and written back then. Without lock the object is read-only.
  async user(address, { lock = true, create = true } = {}) {
    if (this.users.has(address)) return this.users.get(address);
    const sel = `select * from users where address = $1${lock ? ' for update' : ''}`;
    let r = await this.q(sel, [address]);
    if (!r.rows.length && create) {
      await this.q(`insert into users (address, doc) values ($1, $2::jsonb) on conflict do nothing`,
        [address, j({ nonce: 0, wagered: 0, returned: 0, runs: 0, hoops: 0, swishes: 0 })]);
      r = await this.q(sel, [address]);
    }
    if (!r.rows.length) return null;
    const u = userFrom(r.rows[0]);
    if (lock) this.users.set(address, u);
    return u;
  }
  peekUser(address) { return this.user(address, { lock: false, create: false }); }
  // every balance change: the new balance can't be negative, and the ledger gets a line
  async credit(u, delta, kind, ref) {
    if (this.users.get(u.address) !== u) throw new Error('credit on a player row that is not locked');
    if (!Number.isSafeInteger(delta)) throw new Error('credit: bad amount ' + delta);
    if (delta === 0) return;
    const after = u.balance + delta;
    if (after < 0) throw Object.assign(new Error('Not enough balance'), { status: 400 });
    u.balance = after;
    await this.q(`insert into ledger (address, delta, kind, ref, balance_after) values ($1, $2, $3, $4, $5)`, [u.address, delta, kind, ref == null ? null : String(ref), after]);
  }

  // ---- runs (changed only while their player's row is locked)
  async run(id, { lock = true } = {}) {
    if (this.runs.has(id)) return this.runs.get(id);
    if (!isUuid(id)) return null;
    const r = await this.q(`select doc from runs where id = $1${lock ? ' for update' : ''}`, [id]);
    if (!r.rows.length) return null;
    const run = r.rows[0].doc;
    if (lock) this.runs.set(id, run);
    return run;
  }
  async openRun(address) {
    const r = await this.q(`select doc from runs where address = $1 and status in ('playing', 'checkpoint') for update`, [address]);
    if (!r.rows.length) return null;
    const run = r.rows[0].doc;
    if (this.runs.has(run.id)) return this.runs.get(run.id);
    this.runs.set(run.id, run);
    return run;
  }
  // the cover held by open runs and specials started from one network (run.src, a keyed hash of the address)
  // (field 'src48': from one IPv6 /48, round 205)
  async openExposureFrom(src, field = 'src') {
    if (field !== 'src' && field !== 'src48') throw new Error('bad field');
    const r = await this.q(`select coalesce(sum(exposure), 0)::bigint as e from runs where status in ('playing', 'checkpoint') and doc->>'${field}' = $1`, [src]);
    return Number(r.rows[0].e);
  }
  async insertRun(run) {
    await this.q(`insert into runs (id, address, kind, status, bet, exposure, doc) values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [run.id, run.address, run.kind || 'run', run.status, run.bet, run.exposure || 0, j(run)]);
    this.runs.set(run.id, run);
  }
  // what counts toward the special levels' unlock: regular runs that are over, less voided or refunded ones and the
  // cash-outs that settle() doesn't count as play (checkpoint 1, or back no more than the bet; security round 306)
  async runBets(address) {
    const r = await this.q(`select coalesce(sum(bet), 0)::bigint as s from runs where address = $1 and kind = 'run'
      and status not in ('playing', 'checkpoint', 'void', 'refunded')
      and not (doc ? 'pc' and status = 'cashout' and (coalesce((doc->>'level')::int, 0) = 1 or coalesce((doc->>'payout')::bigint, 0) <= bet))`, [address]);
    return Number(r.rows[0].s);
  }
  async recentRuns(address, limit = 20) {
    const r = await this.q(`select doc from runs where address = $1 order by created_at desc limit $2`, [address, limit]);
    return r.rows.map((x) => x.doc);
  }

  // ---- challenge pots
  async pot(day, { lock = false, create = null } = {}) {
    const sel = `select doc, settled from pots where day = $1${lock ? ' for update' : ''}`;
    let r = await this.q(sel, [day]);
    if (!r.rows.length && create) {
      await this.q(`insert into pots (day, doc) values ($1, $2::jsonb) on conflict do nothing`, [day, j(create)]);
      r = await this.q(sel, [day]);
    }
    if (!r.rows.length) return null;
    return { ...r.rows[0].doc, settled: r.rows[0].settled };
  }
  putPot(p) { return this.q(`update pots set doc = $2::jsonb, settled = $3 where day = $1`, [p.day, j(p), !!p.settled]); }
  // add to a pot's money without reading it first (row-locked by the update itself)
  addToPot(day, field, lamports) {
    return this.q(`update pots set doc = jsonb_set(doc, $2::text[], to_jsonb(coalesce((doc->>$3)::bigint, 0) + $4)) where day = $1`, [day, [field], field, lamports]);
  }
  async potEntry(day, address) {
    const r = await this.q(`select doc from pot_entries where day = $1 and address = $2`, [day, address]);
    return r.rows.length ? r.rows[0].doc : null;
  }
  putPotEntry(day, address, e) {
    return this.q(`insert into pot_entries (day, address, doc) values ($1, $2, $3::jsonb) on conflict (day, address) do update set doc = excluded.doc`, [day, address, j(e)]);
  }
  // a settled pot's places and winnings, added to many entries in one statement per 2,000 (speed round 73: writing each
  // entrant's whole entry back on its own took about 13 s at 20,000 entrants). rows: [address, won, place]
  async markPotEntries(day, rows) {
    for (let i = 0; i < rows.length; i += 2000) {
      const part = rows.slice(i, i + 2000);
      await this.q(`update pot_entries e set doc = e.doc || jsonb_build_object('won', x.w, 'place', x.p) from unnest($2::text[], $3::bigint[], $4::int[]) as x(a, w, p) where e.day = $1 and e.address = x.a`,
        [day, part.map((r) => r[0]), part.map((r) => r[1]), part.map((r) => r[2])]);
    }
  }
  async potEntries(day) {
    const r = await this.q(`select address, doc from pot_entries where day = $1`, [day]);
    return r.rows.map((x) => ({ address: x.address, ...x.doc }));
  }
  // how many have a best flight in a day's pot (the standings' length)
  async potEntrants(day) {
    const r = await this.q(`select count(*)::int as n from pot_entries where day = $1 and has_best`, [day]);
    return r.rows[0].n;
  }
  async potCounts(day) {
    const r = await this.q(`select count(*)::int as n, count(*) filter (where (doc->>'done')::boolean)::int as done from pot_entries where day = $1`, [day]);
    return { entrants: r.rows[0].n, completed: r.rows[0].done };
  }
  async unsettledPots() {
    const r = await this.q(`select doc from pots where not settled order by day`);
    return r.rows.map((x) => ({ ...x.doc, settled: false }));
  }
  async lastSettledPot() {
    const r = await this.q(`select doc from pots where settled order by day desc limit 1`);
    return r.rows.length ? { ...r.rows[0].doc, settled: true } : null;
  }

  // ---- deposits
  async insertDeposit(d) {
    const r = await this.q(`insert into deposits (signature, address, lamports, slot, source) values ($1, $2, $3, $4, $5) on conflict do nothing returning signature`,
      [d.signature, d.address, d.lamports, d.slot || null, d.source]);
    return r.rowCount === 1;
  }
  async depositSeen(signature, address) {
    const r = await this.q(`select 1 from deposits where signature = $1 and address = $2 union all select 1 from unmatched_deposits where signature = $1 and from_address = $2`, [signature, address]);
    return r.rowCount > 0;
  }
  async depositedSince(address, since) {
    const r = await this.q(`select coalesce(sum(lamports), 0)::bigint as s from deposits where address = $1 and created_at >= $2`, [address, new Date(since)]);
    return r.rows[0].s;
  }
  async insertUnmatched(d) {
    const r = await this.q(`insert into unmatched_deposits (signature, from_address, lamports, slot) values ($1, $2, $3, $4) on conflict do nothing`, [d.signature, d.from, d.lamports, d.slot || null]);
    return r.rowCount === 1;
  }

  // ---- withdrawals
  async insertWithdrawal(w) {
    await this.q(`insert into withdrawals (id, address, lamports, status, auto, reason) values ($1, $2, $3, $4, $5, $6)`, [w.id, w.address, w.lamports, w.status, w.auto, w.reason || null]);
  }
  async withdrawal(id, { lock = true } = {}) {
    if (!isUuid(id)) return null;
    const r = await this.q(`select * from withdrawals where id = $1${lock ? ' for update' : ''}`, [id]);
    return r.rows[0] || null;
  }
  setWithdrawal(id, f) {
    const keys = Object.keys(f), sets = keys.map((k, i) => `${k} = $${i + 2}`);
    return this.q(`update withdrawals set ${sets.join(', ')}, updated_at = now() where id = $1`, [id, ...keys.map((k) => f[k])]);
  }
  async withdrawalsWithStatus(statuses, { lock = false, limit = 100 } = {}) {
    const r = await this.q(`select * from withdrawals where status = any($1) order by created_at limit $2${lock ? ' for update skip locked' : ''}`, [statuses, limit]);
    return r.rows;
  }
  // automatic withdrawals (not ones a reviewer let through) since a time, for one player or everyone
  async autoWithdrawnSince(address, since) {
    const r = address
      ? await this.q(`select coalesce(sum(lamports), 0)::bigint as s from withdrawals where address = $1 and auto and status in ('queued', 'sending', 'sent') and created_at >= $2`, [address, new Date(since)])
      : await this.q(`select coalesce(sum(lamports), 0)::bigint as s from withdrawals where auto and status in ('queued', 'sending', 'sent') and created_at >= $1`, [new Date(since)]);
    return r.rows[0].s;
  }
  // of the automatic withdrawals since `since`, the part beyond what each of those players ever put in: winnings, as
  // against players' own deposits going back out (round 127: four wallets returning their own 5 SOL trip the breaker)
  async autoBeyondSince(since) {
    const r = await this.q(`with today as (select address, sum(lamports) as s from withdrawals where auto and status in ('queued', 'sending', 'sent') and created_at >= $1 group by address),
      outs as (select address, sum(lamports) as o from withdrawals where status in ('review', 'queued', 'sending', 'sent') and address in (select address from today) group by address),
      ins as (select address, ${PAID_IN} as i from ledger where kind in ('deposit', 'faucet', 'adjust') and address in (select address from today) group by address)
      select coalesce(sum(least(t.s, greatest(0, coalesce(o.o, 0) - coalesce(i.i, 0)))), 0)::bigint as s from today t left join outs o using (address) left join ins i using (address)`, [new Date(since)]);
    return r.rows[0].s;
  }
  async withdrawnTotal(address) {
    const r = await this.q(`select coalesce(sum(lamports), 0)::bigint as s from withdrawals where address = $1 and status in ('review', 'queued', 'sending', 'sent')`, [address]);
    return r.rows[0].s;
  }
  // withdrawals on their way or sent (not ones still waiting for review, which a person may yet reject)
  async sentTotal(address) {
    const r = await this.q(`select coalesce(sum(lamports), 0)::bigint as s from withdrawals where address = $1 and status in ('queued', 'sending', 'sent')`, [address]);
    return r.rows[0].s;
  }
  // what a player put in: deposits, test SOL from the faucet and operator credits (net of what operators took back)
  async paidInTotal(address) {
    const r = await this.q(`select (${PAID_IN})::bigint as s from ledger where address = $1 and kind in ('deposit', 'faucet', 'adjust')`, [address]);
    return r.rows[0].s;
  }
  // what new accounts that withdrew since `since` have taken out beyond what they put in (each counted from 0, the
  // asking account left out): the budget for new accounts' winnings, so many fresh wallets can't each take a small
  // edge. New = made since `since`, or less than `wagered` lamports bet against the house (duel and pot stakes, and runs cashed out at checkpoint 1, left
  // out), so a wallet that stops before the winner flag and waits out the days still counts.
  async youngProfitTaken(since, wagered, except) {
    // what was paid in is read only for the accounts that pass the other tests, from ledger_paid_in (speed round 48:
    // grouping the whole ledger took about 0.3 s at 2 million lines, under the lock every new account's withdrawal waits on)
    const r = await this.q(`select coalesce(sum(greatest(w.s - coalesce(p.s, 0), 0)), 0)::bigint as s
      from users u
      join (select address, sum(lamports) as s, max(created_at) as last from withdrawals where status in ('queued', 'sending', 'sent') group by address) w on w.address = u.address
      left join lateral (select ${PAID_IN} as s from ledger where address = u.address and kind in ('deposit', 'faucet', 'adjust')) p on true
      where w.last >= $1 and u.address <> $3
        and (u.created_at >= $1 or coalesce((u.doc->>'wagered')::numeric, 0) - coalesce((u.doc->'sharp'->>'pb')::numeric, 0) - coalesce((u.doc->>'cp1')::numeric, 0) < $2)`, [new Date(since), wagered, except]);
    return r.rows[0].s;
  }
  youngProfitLock() { return this.q(`select pg_advisory_xact_lock(7311064)`); }
  withdrawDayLock() { return this.q(`select pg_advisory_xact_lock(7311065)`); }
  async recentWithdrawals(address, limit = 10) {
    const r = await this.q(`select id, lamports, status, signature, reason, created_at from withdrawals where address = $1 order by created_at desc limit $2`, [address, limit]);
    return r.rows;
  }

  // ---- house transfers (sweeps to the cold wallet)
  async insertTransfer(t) { await this.q(`insert into transfers (id, kind, to_address, lamports, status) values ($1, $2, $3, $4, $5)`, [t.id, t.kind, t.to, t.lamports, t.status]); }
  async transfersWithStatus(statuses) { return (await this.q(`select * from transfers where status = any($1) order by created_at for update skip locked`, [statuses])).rows; }
  setTransfer(id, f) {
    const keys = Object.keys(f), sets = keys.map((k, i) => `${k} = $${i + 2}`);
    return this.q(`update transfers set ${sets.join(', ')}, updated_at = now() where id = $1`, [id, ...keys.map((k) => f[k])]);
  }

  // ---- the house's obligations: every balance, every open run at its biggest possible payout, open pots, withdrawals
  // not yet sent (already taken off balances, but the SOL is still in the house wallet), rakeback set aside and mission
  // SOL waiting to be claimed
  // slot: the chain slot of the reserves reading this is compared with (chain.reserves().slot). A withdrawal that
  // landed after it has left what's owed but may still be in that reading, so it stays owed here (sentLately).
  async owed(slot = null) {
    // the accounts' part in one pass over users, on the columns Postgres keeps from each doc (the last migration above)
    const r = await this.q(`select u.balances, u.rakeback, u.missions, u.trophies,
      (select coalesce(sum(exposure), 0) from runs where status in ('playing', 'checkpoint', 'waiting', 'matched'))::bigint as runs,
      (select coalesce(sum(coalesce((doc->>'carryIn')::bigint, 0) + coalesce((doc->>'paidIn')::bigint, 0)), 0) from pots where not settled)::bigint as pots,
      (select coalesce(sum(lamports), 0) from withdrawals where status in ('review', 'queued', 'sending'))::bigint as withdrawals,
      (select coalesce(sum(lamports), 0) from withdrawals where status = 'sent' and landed_slot > $2::bigint)::bigint as "sentLately"
      from (select coalesce(sum(balance), 0)::bigint as balances,
        coalesce(ceil(sum(rb_owed)), 0)::bigint as rakeback,
        coalesce(ceil(sum(ms_ready)), 0)::bigint as missions,
        coalesce(ceil(sum(least(tr_open, greatest(0, $1::numeric * tr_base - tr_paid)))), 0)::bigint as trophies
        from users) u`, [TR.RATE, Number.isSafeInteger(slot) ? slot : null]);
    const o = r.rows[0];
    // rakeback: set aside for players, released or not; missions: mission SOL released and not yet claimed; trophies:
    // trophy SOL earned and not yet claimed, as far as TR.RATE of the player's bets already covers it (trOpen, kept by
    // the server whenever trophies are earned or claimed)
    return { ...o, total: o.balances + o.runs + o.pots + o.withdrawals + o.rakeback + o.missions + o.trophies + o.sentLately };
  }
  // one transaction at a time past this point (run starts: the cover check must see every other start)
  bankrollLock() { return this.q(`select pg_advisory_xact_lock(7311001)`); }

  // ---- settings (small shared values)
  async setting(key, def = null) {
    const r = await this.q(`select value from settings where key = $1`, [key]);
    return r.rows.length ? r.rows[0].value : def;
  }
  putSetting(key, value) { return this.q(`insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [key, j(value)]); }
  incSetting(key, delta) {
    return this.q(`insert into settings (key, value) values ($1, to_jsonb($2::bigint)) on conflict (key) do update set value = to_jsonb(coalesce((settings.value)::text::bigint, 0) + $2::bigint)`, [key, delta]);
  }

  // ---- sign-in nonces
  async putNonce(address, message, exp) {
    // anyone can ask for a message for any address, so expired ones are cleared as new ones go in (they'd pile up).
    // At most once every NONCE_SWEEP_MS per server (security round 243): cleared on every ask, each ask read the whole
    // table (there's no index on exp) and waited on the other asks deleting the same rows, so a flood of asks for made-up
    // addresses slowed every player's sign-in to about a second while the table grew.
    if (Date.now() - nonceSweptAt > NONCE_SWEEP_MS) { nonceSweptAt = Date.now(); await this.q(`delete from nonces where exp < $1`, [Date.now() - 60_000]); }
    // the message being replaced stays good until its own expiry, under '~' and the address ('~' isn't in base58, so no
    // wallet has that key): its owner may be signing it, and a stranger who asked for a new one as it neared its end
    // made that sign-in fail (security round 220)
    await this.q(`insert into nonces (address, message, exp) select '~' || address, message, exp from nonces where address = $1 and exp > $2
      on conflict (address) do update set message = excluded.message, exp = excluded.exp`, [address, Date.now()]);
    return this.q(`insert into nonces (address, message, exp) values ($1, $2, $3) on conflict (address) do update set message = excluded.message, exp = excluded.exp`, [address, message, exp]);
  }
  // lock: two asks at once for one wallet's message wait for each other (until the transaction ends), so the second
  // sees the first's new message instead of replacing it too and pushing out the one its owner is signing (security
  // round 221). A lock on the address rather than the row, so it holds before the wallet has a message too.
  async peekNonce(address, { lock = false } = {}) {
    if (lock) await this.q(`select pg_advisory_xact_lock(7311221, hashtext($1))`, [address]);
    const r = await this.q(`select message, exp from nonces where address = $1`, [address]);
    return r.rows[0] || null;
  }
  // the messages a sign-in for this address may have signed: the newest, then the one it replaced while that lasts
  async peekNonces(address) {
    const r = await this.q(`select message, exp from nonces where address in ($1, '~' || $1) order by (address = $1) desc`, [address]);
    return r.rows;
  }
  // used up only by the sign-in that signed this very message, so a wrong signature can't burn someone else's; a sign-in
  // that used either message clears both
  async takeNonce(address, message) {
    const r = await this.q(`delete from nonces where address in ($1, '~' || $1) and message = $2 returning message, exp`, [address, message]);
    if (r.rows[0]) await this.q(`delete from nonces where address in ($1, '~' || $1)`, [address]);
    return r.rows[0] || null;
  }

  // ---- closed beta
  async allowed(address) { return (await this.q(`select 1 from allowlist where address = $1`, [address])).rowCount > 0; }

  // ---- reviews and the audit trail
  async addReview(kind, address, ref, details) {
    const r = await this.q(`insert into reviews (kind, address, ref, details) values ($1, $2, $3, $4::jsonb) returning id`, [kind, address || null, ref == null ? null : String(ref), j(details || {})]);
    return r.rows[0].id;
  }
  audit(actor, action, target, details) {
    return this.q(`insert into audit (actor, action, target, details) values ($1, $2, $3, $4::jsonb)`, [actor, action, target || null, j(details || {})]);
  }

  // write back every locked player and run
  async flush() {
    for (const u of this.users.values()) {
      await this.q(`update users set balance = $2, doc = $3::jsonb, flagged = $4::jsonb, hold = $5::jsonb, kyc = $6, updated_at = now() where address = $1`,
        [u.address, u.balance, j(userDoc(u)), j(u.flagged || null), j(u.hold || null), u.kyc || 'none']);
    }
    for (const run of this.runs.values()) {
      await this.q(`update runs set status = $2, exposure = $3, doc = $4::jsonb, updated_at = now() where id = $1`,
        [run.id, run.status, HELD.includes(run.status) ? run.exposure || 0 : 0, j(run)]);
    }
  }
}

export async function openDb(url, log, { max = 20, waitMs = 15_000 } = {}) {
  // connectionTimeoutMillis: a request that can't get a connection within waitMs fails instead of waiting for good, so a
  // request that waits on a second connection inside a transaction (round 372) slows the server and then lets go,
  // rather than freezing it until a restart (security round 384, as on the launch copy)
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: waitMs });
  pool.on('error', (e) => log.error('postgres pool error', { err: e }));
  // migrations, one server at a time
  const c = await pool.connect();
  try {
    await c.query('select pg_advisory_lock(7311000)');
    await c.query('create table if not exists schema_migrations (v int primary key, at timestamptz not null default now())');
    const done = new Set((await c.query('select v from schema_migrations')).rows.map((r) => r.v));
    for (let i = 0; i < MIGRATIONS.length; i++) {
      if (done.has(i + 1)) continue;
      await c.query('begin');
      try { await c.query(MIGRATIONS[i]); await c.query('insert into schema_migrations (v) values ($1)', [i + 1]); await c.query('commit'); }
      catch (e) { await c.query('rollback'); throw e; }
      log.info('migrated', { v: i + 1 });
    }
  } finally {
    await c.query('select pg_advisory_unlock(7311000)').catch(() => {});
    c.release();
  }

  // run fn in a transaction, retrying on a deadlock or serialization failure
  async function tx(fn) {
    for (let attempt = 0; ; attempt++) {
      const client = await pool.connect();
      const t = new Tx(client);
      try {
        await client.query('begin');
        const out = await fn(t);
        await t.flush();
        await client.query('commit');
        client.release();
        for (const f of t.after) { try { f(); } catch (e) { log.error('after-commit hook failed', { err: e }); } }
        return out;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        client.release();
        if (RETRY.has(e.code) && attempt < 5) { await sleep(10 + Math.random() * 40 * (attempt + 1)); continue; }
        throw e;
      }
    }
  }
  return { pool, tx, close: () => pool.end() };
}
