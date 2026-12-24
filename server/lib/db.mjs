// Postgres storage. Every request runs in one transaction: it locks the rows it changes (the player's row first), works
// on plain objects, and writes them back at commit. Balances can't go negative (a CHECK constraint), a player can have
// only one open run (a unique index), a deposit's signature is credited once (a primary key), and every balance change
// is written to the ledger with the balance after it.
import pg from 'pg';
import crypto from 'node:crypto';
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
  // 3: the slot a withdrawal or transfer landed in: owed(slot) counts a withdrawal that landed after a reserves reading
  `
  alter table withdrawals add column landed_slot bigint;
  alter table transfers add column landed_slot bigint;
  create index withdrawals_landed on withdrawals(landed_slot) where status = 'sent';
  `,
  // 4: the amounts owed() adds up over every account, kept as columns that Postgres works out from the doc whenever a
  // user is written: reading them out of each account's JSON on every bet took about 0.4 s at 10,000 accounts and
  // 1.1 s at 50,000, under the lock every run start waits on (speed round 47). Same sums, about 30 times faster.
  // On the launch branch owed() reads the running total below (5) instead, but this migration stays here at 4, as on
  // main, so a database main set up carries on with this branch's migrations after it (launch prep round 93: main's
  // migrations come first in the list, this branch's are numbered after them).
  `
  alter table users
    add column rb_owed numeric generated always as (coalesce((doc->'rb'->>'acc')::numeric, 0) + coalesce((doc->'rb'->>'ready')::numeric, 0)) stored,
    add column ms_ready numeric generated always as (coalesce((doc->'ms'->>'ready')::numeric, 0)) stored,
    add column tr_open numeric generated always as (coalesce((doc->>'trOpen')::numeric, 0)) stored,
    add column tr_base numeric generated always as (coalesce((doc->>'wagered')::numeric, 0) - coalesce((doc->>'cp1')::numeric, 0)) stored,
    add column tr_paid numeric generated always as (coalesce((doc->>'trophyPaid')::numeric, 0)) stored;
  `,
  // 5: what each player paid in (deposits, faucet, operator credits) without reading their bets and wins: the withdrawal
  // checks add this up, and a heavy player's ledger is nearly all bets (speed round 48)
  `
  create index ledger_paid_in on ledger(address) include (delta, kind) where kind in ('deposit', 'faucet', 'adjust');
  `,
  // 6: whether a pot entry has a best flight, so the open pot's entrant count reads no flights (speed round 49)
  `
  alter table pot_entries add column has_best boolean generated always as (jsonb_typeof(doc->'best') = 'object') stored;
  create index pot_entries_best on pot_entries(day) where has_best;
  `,
  // 7: marks waiting for a rival, by stake: the duel page counts them and a new entry finds the oldest at its stake from the
  // bet column instead of each mark's saved flight (speed round 50)
  `
  create index runs_duel_stakes on runs(bet, created_at) where kind = 'duel' and status = 'waiting';
  `,
  // 8: what the house owes its players, kept as a running total. Every bet checks the house can cover it under one lock,
  // and adding up every account there cost about 1 ms per 1,000 accounts on every bet. A trigger writes each change to a
  // player's balance, rakeback, mission SOL or trophy SOL as a row of owed_deltas (append-only, so writers never wait on each other);
  // owed() reads owed_base plus the deltas in one statement, and compactOwed() folds the deltas into the base now and then.
  // The parts are numeric, so the sums are exact and ceil() rounds the same total a full scan would.
  `
  -- Trophy SOL counts as owed only as far as TR.RATE of the player's bets covers it, so owed_tr() carries the rate. This
  -- migration makes it 0; syncOwedRate() below writes the real rate and counts that part of the base afresh at every
  -- start where the rate has changed (and so on the first start after this migration).
  create table owed_base (id int primary key check (id = 1), balances numeric not null, rakeback numeric not null, missions numeric not null, trophies numeric not null default 0);
  create table owed_deltas (id bigserial primary key, balances numeric not null, rakeback numeric not null, missions numeric not null, trophies numeric not null default 0);
  create function owed_rb(d jsonb) returns numeric language sql immutable as
    $$ select coalesce((d->'rb'->>'acc')::numeric, 0) + coalesce((d->'rb'->>'ready')::numeric, 0) $$;
  create function owed_ms(d jsonb) returns numeric language sql immutable as
    $$ select coalesce((d->'ms'->>'ready')::numeric, 0) $$;
  create function owed_tr(d jsonb) returns numeric language sql immutable as $$ select 0::numeric $$;
  create function owed_track() returns trigger language plpgsql as $$
  declare b numeric := 0; r numeric := 0; m numeric := 0; tr numeric := 0;
  begin
    if tg_op in ('UPDATE', 'DELETE') then b := b - old.balance; r := r - owed_rb(old.doc); m := m - owed_ms(old.doc); tr := tr - owed_tr(old.doc); end if;
    if tg_op in ('UPDATE', 'INSERT') then b := b + new.balance; r := r + owed_rb(new.doc); m := m + owed_ms(new.doc); tr := tr + owed_tr(new.doc); end if;
    if b <> 0 or r <> 0 or m <> 0 or tr <> 0 then insert into owed_deltas (balances, rakeback, missions, trophies) values (b, r, m, tr); end if;
    return null;
  end $$;
  create trigger users_owed after insert or update or delete on users for each row execute function owed_track();
  insert into owed_base select 1, coalesce(sum(balance), 0), coalesce(sum(owed_rb(doc)), 0), coalesce(sum(owed_ms(doc)), 0), 0 from users;
  `,
  // 9: a withdrawal request carries the key the page made for it, so sending it again (a double tap, or a retry after
  // a dropped answer) finds the first one instead of making a second
  `
  alter table withdrawals add column client_key text;
  create unique index withdrawals_client_key on withdrawals (address, client_key) where client_key is not null;
  `,
  // 10: money the operator moves by hand past a set size waits for a second person (lib/admin.mjs, two-person rule)
  `
  create table approvals (id bigserial primary key, action text not null, target text not null, lamports bigint not null,
    path text not null, body jsonb not null, requested_by text not null, status text not null default 'pending',
    decided_by text, decided_at timestamptz, created_at timestamptz not null default now());
  create index approvals_pending on approvals (status, created_at);
  `,
  // 11: the money report (admin /report) reads the ledger by day. The ledger is the biggest table, and a plain create
  // index stops every write to it (every bet, payout and deposit) until the index is built; worse, while it waits for
  // a running transaction, every later write queues behind it. Built concurrently, writes carry on: a server still
  // running the old code (a rolling deploy) keeps taking bets. Concurrently can't run inside a transaction, and an
  // attempt cut short leaves an index marked invalid, which "if not exists" would keep: drop that one and build again.
  { noTx: true, run: async (c) => {
    const bad = (await c.query(`select 1 from pg_index i join pg_class x on x.oid = i.indexrelid where x.relname = 'ledger_by_time' and not i.indisvalid`)).rowCount;
    if (bad) await c.query('drop index concurrently if exists ledger_by_time');
    await c.query('create index concurrently if not exists ledger_by_time on ledger(created_at)');
  } },
  // 12: the taps of every level, attempt and flight (lib/taps.mjs), so the operator can replay any of them later: a run's
  // doc kept only how many taps there were, so a complaint about a payout or a void couldn't be checked. One row per
  // level as it's handed in (a voided one too), in the same transaction as its result; a duel's stop, if it had one.
  `
  create table run_taps (
    run_id uuid not null references runs(id),
    level int not null,
    taps text not null,
    stop int,
    created_at timestamptz not null default now(),
    primary key (run_id, level)
  );
  `,
  // 13: tokens (USDC and the like) sent to the hot wallet by mistake (lib/payments.mjs watchTokens). The game only takes
  // SOL, so they are never credited: each is kept here until the operator sends it back to the token account it came
  // from (the return's signature is recorded before it is broadcast, like every house send) or marks it handled.
  `
  create table token_deposits (
    signature text not null,
    account text not null,
    mint text not null,
    program text not null,
    amount numeric not null check (amount > 0),
    decimals int not null,
    from_address text,
    from_account text,
    slot bigint,
    status text not null default 'open',
    note text,
    return_signature text,
    return_last_valid bigint,
    return_history text[] not null default '{}',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    primary key (signature, account)
  );
  create index token_deposits_return on token_deposits(return_signature) where return_signature is not null;
  `,
  // 14: moving a player's balance to a new wallet (a lost wallet, or one whose key was stolen): asked for by support,
  // confirmed by a second admin, carried out only after a waiting time in which the old wallet can stop it
  `
  create table wallet_moves (
    id uuid primary key,
    from_address text not null references users(address),
    to_address text not null references users(address),
    mode text not null check (mode in ('lost', 'stolen')),
    status text not null default 'waiting',
    note text not null,
    requested_by text,
    not_before timestamptz not null,
    lamports bigint,
    reason text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create unique index wallet_moves_one on wallet_moves(from_address) where status = 'waiting';
  `,
  // 15: a player's claim on SOL set aside under another sender (sent from an exchange or another of their wallets):
  // anyone can see a transaction on chain, so a claim is only a lead for the operator, who checks it before crediting
  `
  create table deposit_claims (
    signature text not null,
    from_address text not null,
    address text not null references users(address),
    created_at timestamptz not null default now(),
    primary key (signature, from_address, address)
  );
  create index deposit_claims_by_address on deposit_claims(address);
  `,
  // 16: the ledger and the audit log are add-only (security round 624). The app's role owns its tables, so a bug that
  // let SQL through, or anyone running code as the app, could rewrite a balance's history or wipe who did what. No code
  // path changes or removes a row of either; now the database refuses to. The owner can still switch a trigger off,
  // so the books watch alerts while one is off (server.mjs watchLedger); a separate owner role for migrations, with
  // the app given only add and read on these two, is on the launch checklist.
  `
  create or replace function soldunk_add_only() returns trigger language plpgsql as $$
  begin
    raise exception 'the % is add-only: rows are never changed or removed (security round 624)', tg_table_name using errcode = '42501';
  end $$;
  create trigger ledger_add_only before update or delete on ledger for each row execute function soldunk_add_only();
  create trigger ledger_no_truncate before truncate on ledger for each statement execute function soldunk_add_only();
  create trigger audit_add_only before update or delete on audit for each row execute function soldunk_add_only();
  create trigger audit_no_truncate before truncate on audit for each statement execute function soldunk_add_only();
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

// What a player put in, per address, over ledger rows of kind deposit, faucet, move-in or adjust: deposits, test SOL and
// a moved balance's own money (move-in; its winnings are move-win, launch prep round 64), plus what
// operators credited by hand net of what they took back (at least 0). Counting only the positive adjustments let a credit
// that was put right by a second adjustment (a mistake undone) stay counted as money put in, and that much of the
// player's winnings then went out past the winner reviews (round 129).
const PAID_IN = `coalesce(sum(delta) filter (where kind in ('deposit', 'faucet', 'move-in') and delta > 0), 0) + greatest(0, coalesce(sum(delta) filter (where kind = 'adjust'), 0))`;

// A run or withdrawal id is a UUID in its usual form. Postgres refuses anything else, so a look-alike (36 hex digits and
// dashes in any order) used to reach it and come back as a 500 logged as a server error (security round 185).
const isUuid = (id) => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
export class Tx {
  constructor(c, qt = 0) { this.c = c; this.qt = qt; this.wrote = false; this.users = new Map(); this.runs = new Map(); this.after = []; }
  // qt: a longer wait for the database's answer (the slow jobs); wrote: anything but a plain read was sent, so a commit
  // whose answer is lost may have changed something
  q(sql, args) {
    if (!this.wrote && !/^\s*select\b/i.test(sql)) this.wrote = true;
    return this.qt ? this.c.query({ text: sql, values: args, query_timeout: this.qt }) : this.c.query(sql, args);
  }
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
  // the open run as it stands, read only (for /api/me: no lock, nothing written back)
  async openRunView(address) {
    const r = await this.q(`select doc from runs where address = $1 and status in ('playing', 'checkpoint') limit 1`, [address]);
    return r.rows.length ? r.rows[0].doc : null;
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
  // a level's taps as handed in (migration 12); the first hand-in of a level wins (a resend gets the first answer anyway)
  putTaps(runId, level, packed, stop = null) {
    return this.q(`insert into run_taps (run_id, level, taps, stop) values ($1, $2, $3, $4) on conflict do nothing`, [runId, level, packed, stop]);
  }
  async runTaps(runId) { return (await this.q(`select level, taps, stop, created_at from run_taps where run_id = $1 order by level`, [runId])).rows; }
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
    await this.q(`insert into withdrawals (id, address, lamports, status, auto, reason, client_key) values ($1, $2, $3, $4, $5, $6, $7)`, [w.id, w.address, w.lamports, w.status, w.auto, w.reason || null, w.clientKey || null]);
  }
  async withdrawalByKey(address, key) {
    return (await this.q(`select * from withdrawals where address = $1 and client_key = $2`, [address, key])).rows[0] || null;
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
  // whether the player has a withdrawal waiting for a person (launch prep round 86: one at a time, or a player whose
  // withdrawals all go to review could bury the reviewers and the alert channel in thousands of small ones)
  async withdrawalInReview(address) {
    return (await this.q(`select 1 from withdrawals where address = $1 and status = 'review' limit 1`, [address])).rowCount > 0;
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
      ins as (select address, ${PAID_IN} as i from ledger where kind in ('deposit', 'faucet', 'adjust', 'move-in') and address in (select address from today) group by address)
      select coalesce(sum(least(t.s, greatest(0, coalesce(o.o, 0) - coalesce(i.i, 0)))), 0)::bigint as s from today t left join outs o using (address) left join ins i using (address)`, [new Date(since)]);
    return r.rows[0].s;
  }
  // SOL the player has out on runs still open (a run in play or at a checkpoint, a duel mark waiting for a rival or
  // being flown against: security round 156): it comes back to the balance when the run is cashed out or the mark
  // refunded, so it counts toward how far an account is ahead (security round 151: a held winner's stake on an open
  // run hid it from the second-admin check)
  async stakedTotal(address) {
    const r = await this.q(`select coalesce(sum((doc->>'bet')::bigint), 0)::bigint as s from runs where address = $1 and status in ('playing', 'checkpoint', 'waiting', 'matched')`, [address]);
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
    const r = await this.q(`select (${PAID_IN})::bigint as s from ledger where address = $1 and kind in ('deposit', 'faucet', 'adjust', 'move-in')`, [address]);
    return r.rows[0].s;
  }
  // a player's own ledger, newest first, a page at a time (before: the last id of the page before)
  async ledgerPage(address, before, limit) {
    const r = await this.q(`select id, delta, kind, ref, balance_after, created_at from ledger where address = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
      [address, before == null ? null : before, limit]);
    return r.rows;
  }
  async recentDeposits(address, limit = 10) {
    const r = await this.q(`select signature, lamports, created_at from deposits where address = $1 order by created_at desc limit $2`, [address, limit]);
    return r.rows;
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
      left join lateral (select ${PAID_IN} as s from ledger where address = u.address and kind in ('deposit', 'faucet', 'adjust', 'move-in')) p on true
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
    // the players' part from the running total (migration 8): it runs under the bankroll lock on every bet
    const r = await this.q(`with d as (select coalesce(sum(balances), 0) as b, coalesce(sum(rakeback), 0) as r, coalesce(sum(missions), 0) as m, coalesce(sum(trophies), 0) as tr from owed_deltas),
      p as (select (o.balances + d.b)::bigint as balances, ceil(o.rakeback + d.r)::bigint as rakeback, ceil(o.missions + d.m)::bigint as missions,
        ceil(o.trophies + d.tr)::bigint as trophies from owed_base o, d)
      select p.balances, p.rakeback, p.missions, p.trophies,
      (select coalesce(sum(exposure), 0) from runs where status in ('playing', 'checkpoint', 'waiting', 'matched'))::bigint as runs,
      (select coalesce(sum(coalesce((doc->>'carryIn')::bigint, 0) + coalesce((doc->>'paidIn')::bigint, 0)), 0) from pots where not settled)::bigint as pots,
      (select coalesce(sum(lamports), 0) from withdrawals where status in ('review', 'queued', 'sending'))::bigint as withdrawals,
      (select coalesce(sum(lamports), 0) from withdrawals where status = 'sent' and landed_slot > $1::bigint)::bigint as "sentLately",
      (select coalesce(sum(lamports), 0) from unmatched_deposits where status in ('open', 'frozen') and coalesce(note, '') not like '%retired hot wallet%'
        and (slot is null or $1::bigint is null or slot <= $1::bigint))::bigint as "setAside"
      from p`, [Number.isSafeInteger(slot) ? slot : null]);
    const o = r.rows[0];
    // rakeback: set aside for players, released or not; missions: mission SOL released and not yet claimed; trophies:
    // trophy SOL earned and not yet claimed, as far as TR.RATE of the player's bets already covers it (trOpen, kept by
    // the server whenever trophies are earned or claimed)
    // setAside: SOL that reached the hot wallet and was set aside for a person to decide (a sender who never signed in,
    // a blocked wallet, a moved or stolen wallet's sender, an unexplained transfer): it belongs to whoever sent it or is
    // credited later, so it is no part of the bankroll until support settles it (launch prep round 83). SOL set aside at
    // a retired hot wallet isn't in the reserves reading, so it isn't counted; nor is SOL that landed after the reading
    return { ...o, total: o.balances + o.runs + o.pots + o.withdrawals + o.rakeback + o.missions + o.trophies + o.sentLately + o.setAside };
  }
  // the same players' part added up from every account: what the running total must equal (checked by ledger-check)
  async owedScan() {
    const r = await this.q(`select coalesce(sum(balance), 0)::bigint as balances, ceil(coalesce(sum(owed_rb(doc)), 0))::bigint as rakeback,
      ceil(coalesce(sum(owed_ms(doc)), 0))::bigint as missions, ceil(coalesce(sum(owed_tr(doc)), 0))::bigint as trophies from users`);
    return r.rows[0];
  }
  // fold the deltas into the base: one statement, so a reader sees the total before or after, never half of it
  compactOwed() {
    return this.q(`with d as (delete from owed_deltas returning balances, rakeback, missions, trophies)
      update owed_base set balances = balances + coalesce((select sum(balances) from d), 0), rakeback = rakeback + coalesce((select sum(rakeback) from d), 0),
        missions = missions + coalesce((select sum(missions) from d), 0), trophies = trophies + coalesce((select sum(trophies) from d), 0) where id = 1`);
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

// owed_tr() (migration 8) carries TR.RATE as a number. When the rate the server runs with isn't the one it was written
// with, write it again and count the trophy part of the base afresh, with players' rows locked so no change slips in
// between the count and the new function. Runs under the migration lock, at every start.
const OWED_TR_FORM = 'cp1';
// A schema change waits for every other hold on its tables, and the nightly pg_dump holds one on every table until it
// ends (minutes on a big database). Waiting is right, the change must run, but not in silence: each step gets a short
// lock_timeout, and while it can't have its lock the log says who holds what, every try, so a start that seems stuck
// during a backup says why (security round 317). fn must be safe to run again after a lock timeout (a transaction rolled
// back, or a noTx migration's repeatable steps).
export async function waitForLocks(c, log, fn, what, { waitMs = 10_000, pauseMs = 2_000 } = {}) {
  for (let tries = 1; ; tries++) {
    await c.query(`set lock_timeout = ${Math.floor(waitMs)}`);
    try { return await fn(); }
    catch (e) {
      if (e.code !== '55P03') throw e;
      let holders = [];
      try { holders = (await c.query(`select pid, coalesce(nullif(application_name, ''), usename) as who, state, extract(epoch from now() - xact_start)::int as for_seconds from pg_stat_activity where pid <> pg_backend_pid() and xact_start is not null and datname = current_database() order by xact_start limit 5`)).rows; } catch { /* the list is only for the log */ }
      log.warn('a database change at start is waiting for a table lock (a backup in progress?); trying again', { what, tries, waitedSeconds: Math.round(tries * (waitMs + pauseMs) / 1000), holders });
      await sleep(pauseMs);
    } finally { await c.query('set lock_timeout = 0').catch(() => {}); }
  }
}

export async function syncOwedRate(c, log, rate = Number(TR.RATE)) {
  if (!(rate >= 0 && rate < 1)) throw new Error('TR.RATE must be a fraction: ' + rate);
  // OWED_TR_FORM names the formula: a new one (checkpoint 1 cash-outs left out of the bets, 'cp1') is written again too
  const cur = (await c.query(`select value from settings where key = 'owed_tr_rate'`)).rows[0];
  const form = (await c.query(`select value from settings where key = 'owed_tr_form'`)).rows[0];
  if (cur && Number(cur.value) === rate && form && form.value === OWED_TR_FORM) return false;
  await c.query('begin');
  try {
    await c.query('lock table users in share mode');
    await c.query(`create or replace function owed_tr(d jsonb) returns numeric language sql immutable as
      $$ select least(coalesce((d->>'trOpen')::numeric, 0), greatest(0, ${rate.toString()}::numeric * (coalesce((d->>'wagered')::numeric, 0) - coalesce((d->>'cp1')::numeric, 0)) - coalesce((d->>'trophyPaid')::numeric, 0))) $$`);
    // fold what's waiting into the base, then count the trophy part again from every account
    await c.query(`with d as (delete from owed_deltas returning balances, rakeback, missions)
      update owed_base set balances = balances + coalesce((select sum(balances) from d), 0), rakeback = rakeback + coalesce((select sum(rakeback) from d), 0),
        missions = missions + coalesce((select sum(missions) from d), 0) where id = 1`);
    await c.query(`update owed_base set trophies = (select coalesce(sum(owed_tr(doc)), 0) from users) where id = 1`);
    await c.query(`insert into settings (key, value) values ('owed_tr_rate', to_jsonb($1::numeric)) on conflict (key) do update set value = excluded.value`, [rate]);
    await c.query(`insert into settings (key, value) values ('owed_tr_form', to_jsonb($1::text)) on conflict (key) do update set value = excluded.value`, [OWED_TR_FORM]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; }
  log.info('owed trophy rate set', { rate, was: cur ? Number(cur.value) : null });
  return true;
}

// the answer a player gets when the database is too busy to take a request now: nothing was changed (the transaction
// rolled back), so the page tries again by itself on the requests it may repeat
export const BUSY = new Set(['55P03', '57014']); // lock_not_available (lock_timeout), query_canceled (statement_timeout)

// The connection to the database lost (a managed database failing over to its standby or restarting for maintenance, a
// network blip): the database ended our session (57P01-57P03, class 08), the socket was cut or refused, or no answer
// came at all within the wait (an address gone silent, as a failed-over primary's can: without a wait of our own a
// request would hang on that socket for many minutes, holding a pooled connection, until the pool ran out).
const LOST_CODES = new Set(['57P01', '57P02', '57P03', '25006']); // admin/crash shutdown, can't connect now, read-only (a demoted primary)
const LOST_NODE = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED']);
const LOST_TEXT = /Connection terminated|Query read timeout|not queryable|connection error|timeout expired|server closed the connection/i;
export function lostError(e) {
  if (!e) return false;
  if (e.dbLost) return true;
  if (LOST_CODES.has(e.code) || LOST_NODE.has(e.code) || /^08/.test(String(e.code || ''))) return true;
  return LOST_TEXT.test(String(e.message || ''));
}
// a loss that came at once (cut, refused, ended by the database) is worth another go at once; one that came from waiting
// out a silent connection already took its time, so it ends there
const slowLost = (e) => e.code === 'ETIMEDOUT' || /timeout/i.test(String(e.message || ''));

// "busy" promises the player that nothing was changed: a lock or statement limit, every connection taken, or a lost
// connection known to have changed nothing (tx() marks those 'nothing'; pool.query is only used for reads)
export function busyError(e) {
  if (!e) return false;
  if (BUSY.has(e.code)) return true;
  if (e.dbLost) return e.dbLost === 'nothing';
  if (lostError(e)) return true; // a lost read outside tx() (pool.query), or no connection made at all
  return /timeout exceeded when trying to connect/i.test(String(e.message || '')); // every connection taken for DB_WAIT_MS
}
// the connection was lost while a transaction that changed something was committing: it may have gone through or not.
// The requests the page repeats get their recorded answer when asked again; for the rest the player checks first.
export const unsureError = (e) => !!e && e.dbLost === 'unsure';

// What the connected role can do beyond owning its own tables: each is a way from a SQL bug to the database server itself
// (launch prep round 107). pg_has_role counts a role granted through another, so a power can't hide one grant down.
export async function rolePowers(c) {
  const r = (await c.query(`select r.rolname as name, r.rolsuper as super, r.rolcreaterole as createrole, r.rolreplication as replication,
      array(select b.rolname::text from pg_roles b where b.rolname = any($1) and pg_has_role(r.oid, b.oid, 'member') order by b.rolname) as roles
    from pg_roles r where r.rolname = current_user`, [['pg_execute_server_program', 'pg_read_server_files', 'pg_write_server_files']])).rows[0];
  const list = [];
  if (r.super) list.push('do anything (it is a superuser: COPY ... TO PROGRAM runs a shell command on the database server)');
  else {
    if (r.createrole) list.push('make and change roles (CREATEROLE)');
    if (r.replication) list.push('stream the whole database (REPLICATION)');
    const what = { pg_execute_server_program: 'run programs on the database server (pg_execute_server_program)', pg_read_server_files: 'read the database server\'s files (pg_read_server_files)', pg_write_server_files: 'write the database server\'s files (pg_write_server_files)' };
    for (const x of r.roles) list.push(what[x]);
  }
  // A role it may become (SET ROLE) lends it that role's powers: superuser, CREATEROLE and REPLICATION aren't inherited,
  // so the row above showed none of them, yet one SET ROLE to a superuser it was granted ran COPY ... TO PROGRAM and the
  // check let it start (security round 253). Any such role, granted directly or through another, is named.
  const up = (await c.query(`select b.rolname as name, b.rolsuper as super, b.rolcreaterole as createrole, b.rolreplication as replication
    from pg_roles b where b.rolname <> current_user and pg_has_role(current_user, b.oid, 'member') and (b.rolsuper or b.rolcreaterole or b.rolreplication)
    order by b.rolname`)).rows;
  for (const b of up) list.push(`become ${b.name} (SET ROLE), which ${b.super ? 'is a superuser' : b.createrole ? 'may make and change roles' : 'may stream the whole database'}`);
  return { name: r.name, list };
}

const migrationSum = (m) => crypto.createHash('sha256').update((typeof m === 'string' ? m : String(m.run)).replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
// the app role's check at start (see openDb): every migration this release knows has run, and the owed trophy rate is
// this release's, since both need the owner to change
async function appModeCheck(c, limits) {
  if (limits.migrating) throw new Error('scripts/migrate.mjs must connect as the owner of the tables (DATABASE_OWNER_URL), not as the app role');
  // the owner grants the schema only once its migrations have run (grantApp), so a role without it is one they haven't
  const may = (await c.query(`select has_schema_privilege(current_user, 'public', 'usage') as u`)).rows[0].u;
  if (!may) throw new Error('Refusing to start: this server connects as the app role, and the migrations of this release haven\'t run (the app role has no use of the schema yet). Run them as the owner first: DATABASE_OWNER_URL=... node scripts/migrate.mjs (the deploy kit\'s migrate service does this before the app starts).');
  const has = (await c.query(`select to_regclass('public.schema_migrations') is not null as t`)).rows[0].t;
  const done = new Set(has ? (await c.query('select sum from schema_migrations')).rows.map((r) => r.sum) : []);
  const missing = MIGRATIONS.map((m, i) => [i + 1, migrationSum(m)]).filter(([, x]) => !done.has(x)).map(([i]) => i);
  if (missing.length) throw Object.assign(new Error(`Refusing to start: ${missing.length} migration${missing.length === 1 ? '' : 's'} of this release (${missing.join(', ')}) haven't run, and this server connects as the app role, which can't run them. Run them as the owner first: DATABASE_OWNER_URL=... node scripts/migrate.mjs (the deploy kit's migrate service does this before the app starts).`), { migrationsMissing: missing });
  const rate = (await c.query(`select value from settings where key = 'owed_tr_rate'`)).rows[0], form = (await c.query(`select value from settings where key = 'owed_tr_form'`)).rows[0];
  if (!rate || Number(rate.value) !== Number(TR.RATE) || !form || form.value !== OWED_TR_FORM) throw new Error(`Refusing to start: the database counts what's owed for trophies at another rate than this release (${rate ? Number(rate.value) : 'none'} against ${Number(TR.RATE)}), and only the owner can change it. Run node scripts/migrate.mjs with DATABASE_OWNER_URL first.`);
}
// What the app role may do (run by the owner, in scripts/migrate.mjs, after the migrations): read and write the game's
// tables, but only add and read ledger and audit rows; use the sequences. Run again every time, so new tables are covered.
export async function grantApp(c, role) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error('APP_ROLE must be a plain role name: ' + role);
  const exists = (await c.query('select 1 from pg_roles where rolname = $1', [role])).rows.length;
  if (!exists) throw new Error(`No role ${role}: deploy/db-init.sh makes it (APP_ROLE names another)`);
  await c.query(`grant usage on schema public to "${role}"`);
  await c.query(`grant select, insert, update, delete on all tables in schema public to "${role}"`);
  await c.query(`revoke update, delete, truncate, trigger, references on ledger, audit from "${role}"`);
  await c.query(`grant usage, select on all sequences in schema public to "${role}"`);
  await c.query(`grant execute on all functions in schema public to "${role}"`);
}

export async function openDb(url, log, limits = {}) {
  const { statementMs = 30_000, lockMs = 10_000, idleTxMs = 60_000, slowMs = 600_000 } = limits;
  // connectionTimeoutMillis: when every connection is busy, a request gives up after this long instead of waiting forever,
  // so a burst can slow the server down but never freeze it (its transaction rolls back and frees its connection)
  // statement_timeout, lock_timeout and idle_in_transaction_session_timeout are set on every connection: a hung query is
  // cancelled, a wait for another request's row lock ends as "busy", and a transaction left open (a crash between
  // begin and commit) is ended by the database, so its row locks can't hold a player's balance for good
  // query_timeout: the server's own wait for an answer, a little past statement_timeout (which normally answers first,
  // with its own code). keepAlive: the operating system checks idle connections, so a dead one is noticed sooner.
  const queryWaitMs = statementMs + 5_000;
  const pool = new pg.Pool({ connectionString: url, max: limits.max || Number(process.env.DB_POOL_MAX) || 20, idleTimeoutMillis: 30_000, connectionTimeoutMillis: limits.waitMs || Number(process.env.DB_WAIT_MS) || 15_000,
    statement_timeout: statementMs, lock_timeout: lockMs, idle_in_transaction_session_timeout: idleTxMs, application_name: 'soldunk',
    query_timeout: queryWaitMs, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
  pool.on('error', (e) => log.error('postgres pool error', { err: e }));
  // migrations, one server at a time, on a connection of their own with no wait limit (an index built concurrently on a
  // big table may take a while)
  const c = new pg.Client({ connectionString: url, application_name: 'soldunk' });
  c.on('error', (e) => log.error('postgres migration connection error', { err: e }));
  await c.connect();
  try {
    // The role the server connects as (launch prep round 107). As a superuser (the deploy kit's db service made one, and
    // the app used it), any SQL a bug let through could run a shell command on the database server (COPY ... TO PROGRAM),
    // read its files or make itself a new role, and no ledger or check here would see it. The app only needs to own its
    // own tables, so on mainnet it refuses to start as a role with any of those powers; elsewhere it says so.
    const powers = await rolePowers(c);
    if (powers.list.length && limits.roleCheck === 'refuse') throw Object.assign(new Error(`Refusing to start: the database role ${powers.name} can ${powers.list.join(', ')}. With real SOL the server must connect as a role that only owns its own tables, so a bug can never reach the database server's shell or files. The deploy kit makes one (soldunk_app, deploy/db-init.sh); docs/LAUNCH.md, "The app's database role", has the SQL for a database made before it.`), { rolePowers: powers.list });
    if (powers.list.length && limits.roleCheck === 'warn') log.warn('the server connects to its database as a role that can do more than it needs (on mainnet it would refuse to start)', { role: powers.name, can: powers.list });
    // A role that doesn't own the schema (security round 624, launch prep round 164): the tables belong to an owner role
    // that only scripts/migrate.mjs connects as, and the app role may add and read ledger and audit rows but never change
    // or remove them, nor switch their guards off. Such a server runs no migrations: it checks that every migration it
    // knows has run, and the owed trophy rate it counts with is the one in the database, and refuses to start if not.
    const own = (await c.query(`select pg_has_role(current_user, n.nspowner, 'usage') as own from pg_namespace n where n.nspname = 'public'`)).rows[0];
    if (own && own.own === false) {
      await appModeCheck(c, limits);
      log.info('connected as the app role: migrations are run by their owner (scripts/migrate.mjs)');
    } else {
    if (limits.roleCheck === 'refuse' && !limits.migrating) log.warn('the server connects as the owner of its tables, so a bug that let SQL through could change or remove ledger and audit rows and switch their guard off: run migrations as a separate owner role and connect the app as a role that only adds and reads them (docs/LAUNCH.md, "The app\'s database role")', { role: powers.name });
    // a migration or a recount over every account may take longer than a request may, and waits for the other server
    await c.query("set statement_timeout = 0; set lock_timeout = 0; set idle_in_transaction_session_timeout = 0");
    await c.query('select pg_advisory_lock(7311000)');
    await c.query('create table if not exists schema_migrations (v int primary key, at timestamptz not null default now())');
    // Each migration is known by a fingerprint of its text, not by its place in the list (security round 189). Main and
    // this branch each add migrations, and this branch keeps main's first, so every migration main adds pushes this
    // branch's own further down (launch prep rounds 93 and after: 5-12 became 8-15). Counted by place, a database this
    // branch had set up then took main's new ones as done and ran this branch's last ones a second time: the server
    // refused to start ("relation token_deposits already exists"), or, had that migration been safe to repeat, carried on
    // without main's new columns and indexes, with nothing said. By fingerprint, whatever hasn't run runs, wherever it sits.
    // only when the column is missing: even with "if not exists" an alter waits for every other hold on the table, and
    // the nightly pg_dump holds one on every table until it ends, so each restart during a backup sat here, saying
    // nothing, for as long as the dump took (security round 317)
    if (!(await c.query(`select 1 from pg_attribute where attrelid = 'schema_migrations'::regclass and attname = 'sum' and not attisdropped`)).rows.length) {
      await waitForLocks(c, log, () => c.query('alter table schema_migrations add column if not exists sum text'), 'schema_migrations');
    }
    const sumOf = migrationSum;
    const sums = MIGRATIONS.map(sumOf);
    // rows from before fingerprints were kept were counted by place: they name the migration at that place in this list
    // (true of every database main set up, whose migrations this list starts with, word for word: test/migrations-main.mjs)
    const legacy = (await c.query('select v from schema_migrations where sum is null')).rows.map((r) => r.v);
    for (const v of legacy) if (v >= 1 && v <= sums.length) await c.query('update schema_migrations set sum = $2 where v = $1 and sum is null', [v, sums[v - 1]]);
    const rows = (await c.query('select v, sum from schema_migrations')).rows;
    const done = new Set(rows.map((r) => r.sum).filter(Boolean));
    // a database a newer release has set up (a rollback after a bad deploy, an old image restarted by mistake): this code
    // doesn't know the newer tables and columns, so it would carry on without them (a moved wallet, a count of what's
    // owed, a hold the newer code keeps there) and pay by older rules, with nothing said. Refuse, unless the operator
    // has checked that release's migrations and names its schema version in SCHEMA_AHEAD_OK (a stale 1 left set
    // doesn't wave through the next one). A migration this code doesn't know is one whose fingerprint isn't in its list.
    const top = Math.max(0, ...rows.map((r) => r.v));
    const unknown = rows.filter((r) => !r.sum || !sums.includes(r.sum)).map((r) => r.v);
    if (unknown.length) {
      if (Number(limits.schemaAheadOk) !== top) throw Object.assign(new Error(`Refusing to start: this database was set up by a newer release (schema version ${top}; this release knows up to ${MIGRATIONS.length}, and doesn't know migration${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}). Running older code on it could skip the newer release's records and checks. Start the newer release again, or, if you have checked that those migrations only added things this release can safely ignore, set SCHEMA_AHEAD_OK=${top} for this start.`), { schemaAhead: top });
      log.error('starting an older release on a database set up by a newer one (SCHEMA_AHEAD_OK)', { schema: top, knows: MIGRATIONS.length, unknown });
    }
    let next = top;
    for (let i = 0; i < MIGRATIONS.length; i++) {
      if (done.has(sums[i])) continue;
      const m = MIGRATIONS[i], v = ++next;
      if (m.noTx) { // its own steps can't share a transaction (see 11); each is safe to run again if the server stops mid-way
        await waitForLocks(c, log, () => m.run(c), 'migration ' + (i + 1));
        await c.query('insert into schema_migrations (v, sum) values ($1, $2) on conflict do nothing', [v, sums[i]]);
      } else {
        await waitForLocks(c, log, async () => {
          await c.query('begin');
          try { await c.query(m); await c.query('insert into schema_migrations (v, sum) values ($1, $2)', [v, sums[i]]); await c.query('commit'); }
          catch (e) { await c.query('rollback'); throw e; }
        }, 'migration ' + (i + 1));
      }
      done.add(sums[i]);
      log.info('migrated', { v, place: i + 1 });
    }
    await syncOwedRate(c, log);
    if (limits.appRole) await grantApp(c, limits.appRole);
    }
  } finally {
    await c.query('select pg_advisory_unlock(7311000)').catch(() => {});
    await c.end().catch(() => {});
  }

  // run fn in a transaction, retrying on a deadlock or serialization failure. { slow: true } is for the few jobs that
  // read or settle everything at once (the midnight pot payout, a full count of what's owed): their queries may run up
  // to slowMs instead of the request limit, which on a big database would cancel them every time. Lock waits keep their
  // short limit, so a long job never holds up a player for long: it ends as busy and runs again on its next round.
  //
  // A lost connection (see lostError) before the commit changed nothing: the transaction runs again on a fresh
  // connection after a short wait, so a failover or a cut connection the database recovers from in a second or two
  // costs a player nothing. Still lost after that, it ends as busy ('nothing' changed). Lost while committing a
  // transaction that wrote, it may have gone through: it ends as 'unsure'. A dead connection is thrown away (release
  // with the error), never sent a rollback it can't answer and never handed to the next request.
  const LOST_TRIES = 3, LOST_WAIT = 300;
  async function tx(fn, { slow = false } = {}) {
    for (let attempt = 0, lost = 0; ; attempt++) {
      let client, stage = 'connect';
      try { client = await pool.connect(); }
      catch (e) {
        if (busyError(e) && !lostError(e)) throw e; // every connection taken: it already waited DB_WAIT_MS
        if (lostError(e) && !slowLost(e) && lost < LOST_TRIES) { await sleep(LOST_WAIT * 2 ** lost++); continue; }
        if (lostError(e)) e.dbLost = 'nothing';
        throw e;
      }
      // pg-pool listens for a connection's 'error' only while it sits idle: one that dies while a request holds it
      // (the database restarting mid-transaction) emitted an 'error' nobody heard, which ended the whole server.
      // Listen while it's out; its query fails on its own, and the catch below throws it away.
      const onLost = (e) => log.warn('database connection lost during a transaction', { err: e });
      client.on('error', onLost);
      const give = (e) => { client.removeListener('error', onLost); client.release(e); };
      const t = new Tx(client, slow ? slowMs + 5_000 : 0);
      try {
        stage = 'work';
        await client.query('begin');
        if (slow) await client.query(`set local statement_timeout = ${Math.floor(slowMs)}`);
        const out = await fn(t);
        await t.flush();
        stage = 'commit';
        await client.query('commit');
        give();
        for (const f of t.after) { try { f(); } catch (e) { log.error('after-commit hook failed', { err: e }); } }
        return out;
      } catch (e) {
        if (lostError(e)) {
          give(e);
          const unsure = stage === 'commit' && t.wrote;
          log.warn('database connection lost', { stage, unsure, err: e });
          if (!unsure && !slowLost(e) && lost < LOST_TRIES) { await sleep(LOST_WAIT * 2 ** lost++); continue; }
          e.dbLost = unsure ? 'unsure' : 'nothing';
          throw e;
        }
        await client.query('rollback').catch(() => {});
        give();
        if (RETRY.has(e.code) && attempt < 5) { await sleep(10 + Math.random() * 40 * (attempt + 1)); continue; }
        throw e;
      }
    }
  }
  // one long read outside a transaction of the server's own (the ledger checks), under the same longer limit
  const slowQuery = (sql, args) => tx((t) => t.q(sql, args), { slow: true });
  return { pool, tx, slowQuery, close: () => pool.end() };
}
