// Everything the server keeps about one wallet, as one JSON file: for a player's request for their data (GDPR's right
// of access, CCPA's right to know; usually due within a month). Two forms:
//
// - full (the operator's, admin export): every table that names the wallet, in full: the account with the game's own
//   notes on it (bot and skill checks, holds, flags), every ledger line, deposit (and any set aside), withdrawal, run
//   with its kept taps, pot entry, review, operator action and request about it. The operator decides, with advice,
//   what of the reviews and checks to hand over (fraud prevention can be an exception).
// - the player's own (GET /api/me/export, signed in with the wallet, which proves it's theirs): the account's money and
//   play, the ledger, deposits, withdrawals, runs with their taps and pot entries, without the reviews, the operator's
//   actions or the anti-cheat checks.
//
// Other players' wallet addresses inside it (a pot rival in a review) are cut to their first and last four characters:
// they're someone else's. The server seed of a run still open stays out, as everywhere. It's written out as it's read,
// a page at a time, so a player with years of runs doesn't fill the server's memory, and the file ends with
// "complete": true, so one cut short is plain.
import { validAddress } from './chain.mjs';

// a wallet address standing on its own (not part of a longer base58 run such as a transaction signature)
const BASE58_ADDR = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{32,44}(?![1-9A-HJ-NP-Za-km-z])/g;
const HEX = /^[0-9a-f]+$/;
export const EXPORT_PAGE = 500;
const OPEN = ['playing', 'checkpoint', 'waiting', 'matched'];
// a run's keyed network codes: the cover check's src and src48, the duel pair check's net and onet
const NET_CODES = ['src', 'src48', 'net', 'net48', 'onet'];
// the account fields a player's own export carries (the rest are the anti-cheat checks' working notes)
// (the user doc's own key, then the name in the file)
const OWN_DOC = [['wagered', 'wagered'], ['returned', 'returned'], ['runs', 'runs'], ['hoops', 'hoops'], ['swishes', 'swishes'], ['xp', 'xp'],
  ['terms', 'terms'], ['closed', 'closed'], ['createdAt', 'createdAt'], ['potWon', 'potWon'], ['missionPaid', 'missionSolPaid'],
  ['trophyPaid', 'trophySolPaid'], ['ms', 'missions'], ['tro', 'trophies'], ['rb', 'rakeback'], ['special', 'specialLevels']];

export async function streamExport({ db, CFG, chain, log }, a, res, { full = false } = {}) {
  const ours = new Set([a, chain && chain.address, CFG.coldAddress].filter(Boolean));
  const cut = (v) => {
    // any wallet address in it, on its own or inside a note ("looking at pot with ..."), but our own and the house's
    if (typeof v === 'string') return HEX.test(v) ? v : v.replace(BASE58_ADDR, (m) => !ours.has(m) && validAddress(m) ? m.slice(0, 4) + '…' + m.slice(-4) : m);
    if (Array.isArray(v)) return v.map(cut);
    if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)]));
    return v;
  };
  const q = async (sql, args = [a]) => (await db.pool.query(sql, args)).rows;
  res.status(200).type('application/json').set('content-disposition', `attachment; filename="sol-dunk-${a.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}.json"`);
  // a reader that goes away stops the export (its file is cut short, without "complete")
  // a reader that takes nothing for EXPORT_STALL_MS is taken to be gone, and the file is cut off: one that never read
  // held this export open for good, and with it every restart, which waited on it and then gave up (security round 176)
  res.locals.export = true;
  const out = (s) => new Promise((ok, no) => {
    if (res.destroyed || res.writableEnded) return no(new Error('export reader went away'));
    if (res.write(s)) return ok();
    if (res.locals.restarting) { res.destroy(); return no(new Error('export reader went away')); } // the server is restarting: no waiting on a reader now
    const stall = setTimeout(() => res.destroy(), CFG.exportStallMs || 30_000);
    const done = () => { clearTimeout(stall); res.off('drain', done); res.off('close', done); res.destroyed ? no(new Error('export reader went away')) : ok(); };
    res.on('drain', done); res.on('close', done);
  });
  const field = (k, v, first = false) => out((first ? '' : ',\n') + JSON.stringify(k) + ': ' + JSON.stringify(v));
  // a long list, a page at a time: next(from) reads EXPORT_PAGE rows from that place in a fixed order
  const list = async (k, next) => {
    await out(',\n' + JSON.stringify(k) + ': [');
    let n = 0;
    for (;;) {
      const rows = await next(n);
      for (const x of rows) await out((n++ ? ',\n' : '\n') + JSON.stringify(cut(x)));
      if (rows.length < EXPORT_PAGE) break;
    }
    await out('\n]');
    return n;
  };
  const P = (o) => `limit ${EXPORT_PAGE} offset ${o}`;
  try {
    await out('{\n');
    await field('kind', full ? 'SOL DUNK player data (operator copy)' : 'SOL DUNK player data', true);
    await field('address', a);
    await field('network', CFG.network);
    await field('exportedAt', new Date().toISOString());
    await field('about', {
      account: full ? 'The account: balance, when it was made, identity check status, holds and flags, and the game\'s record of play and its checks on it. Networks are kept only as one-way codes, never as IP addresses.'
        : 'The account: balance, when it was made, identity check status and the game\'s record of play.',
      ledger: 'Every change to the balance, with what it was for and the balance after it.' + (full ? '' : ' A change made by the team shows without the team\'s own note.'),
      deposits: 'SOL received from this wallet' + (full ? ', and any set aside for the operator.' : '.'),
      withdrawals: 'SOL sent to this wallet, with the transactions on chain.',
      runs: 'Every run, special attempt, pot attempt and duel flight, with the taps kept for each level so it can be replayed. The server seed of one still open is left out.',
      potEntries: 'The daily pots entered: attempts, best flight, place and winnings.',
      ...(full ? { reviews: 'Anything held for a person to look at, and what they decided.', operatorActions: 'What operators did to this account through the operator API.' } : {}),
      notHere: 'The server\'s logs also hold the IP addresses of requests for as long as the logs are kept, and backups hold copies of the above. Ledger and play records are kept for as long as the law on gambling and money requires. Other players\' wallet addresses are shortened.'
    });
    const acct = (await q(`select address, balance, kyc, flagged, hold, doc, created_at, updated_at from users where address = $1`))[0];
    if (!acct) throw new Error('no such player');
    if (full) { const { seedNext, ...doc } = acct.doc || {}; await field('account', cut({ ...acct, doc })); } // eslint-disable-line no-unused-vars -- the next seed stays on the server (security round 675)
    else {
      const doc = acct.doc || {};
      // what an operator wrote stays in the operator's copy (security round 697): a closure's note, as the statement
      // already leaves an adjustment's note out; the player's copy says when it closed and until when
      const own = (k) => k === 'closed' && doc.closed ? { at: doc.closed.at, until: doc.closed.until } : doc[k];
      await field('account', cut({ address: acct.address, balance: acct.balance, kyc: acct.kyc, created_at: acct.created_at, ...Object.fromEntries(OWN_DOC.filter(([k]) => doc[k] !== undefined).map(([k, name]) => [name, own(k)])) }));
    }
    const counts = {};
    // the two lists that grow with play are read after the last row seen, not by offset (security round 240): an offset
    // reads every row before it again, so a 200,000-line history took over a minute and grew with the square of its length
    let ledgerAfter = 0;
    counts.ledger = await list('ledger', async () => {
      const rows = await q(`select id, delta, kind, ref, balance_after, created_at from ledger where address = $1 and id > $2 order by id limit ${EXPORT_PAGE}`, [a, ledgerAfter]);
      if (rows.length) ledgerAfter = rows[rows.length - 1].id;
      // an adjustment's ref is the operator's note (security round 697): the player's copy shows the line without it
      return full ? rows : rows.map((x) => (x.kind === 'adjust' ? { ...x, ref: null } : x));
    });
    counts.deposits = await list('deposits', (o) => q(`select signature, lamports, slot, source, created_at from deposits where address = $1 order by created_at, signature ${P(o)}`));
    if (full) counts.depositsSetAside = await list('depositsSetAside', (o) => q(`select signature, lamports, slot, status, note, created_at from unmatched_deposits where from_address = $1 order by created_at, signature ${P(o)}`));
    // a withdrawal's history in the player's copy (security round 698): each transaction tried and when, and that a
    // person approved it, but not who (the operator's name and address) nor the send errors, which are the server's
    // working notes (and the reason and error columns already stay in the operator's copy)
    const ownHistory = (h) => (Array.isArray(h) ? h : []).map((e) => (e && e.reviewed ? { reviewed: true, at: e.at } : { signature: e && e.signature, at: e && e.at }));
    counts.withdrawals = await list('withdrawals', async (o) => {
      const rows = await q(`select id, lamports, status, ${full ? 'reason, ' : ''}signature, history, ${full ? 'error, ' : ''}created_at, sent_at, updated_at from withdrawals where address = $1 order by created_at, id ${P(o)}`);
      return full ? rows : rows.map((x) => ({ ...x, history: ownHistory(x.history) }));
    });
    let runsAfter = ['-infinity', '00000000-0000-0000-0000-000000000000']; // created_at as text keeps its microseconds
    counts.runs = await list('runs', async () => {
      const rows = await q(`select id, kind, status, bet, doc, created_at, created_at::text as after from runs where address = $1 and (created_at, id) > ($2::timestamptz, $3::uuid) order by created_at, id limit ${EXPORT_PAGE}`, [a, ...runsAfter]);
      if (rows.length) runsAfter = [rows[rows.length - 1].after, rows[rows.length - 1].id];
      const taps = rows.length ? await q(`select run_id, level, taps, stop, created_at from run_taps where run_id = any($1::uuid[]) order by run_id, level`, [rows.map((x) => x.id)]) : [];
      return rows.map((x) => {
        const { serverSeed, reply, ...doc } = x.doc || {};
        // the network codes the duel pair and cover checks compare stay in the operator's copy only (security rounds 591,
        // 610): in a player's own, a farm could see which of its accounts the server takes for one network (or IPv6 /48)
        if (!full) for (const k of NET_CODES) delete doc[k];
        return { id: x.id, kind: x.kind, status: x.status, bet: x.bet, created_at: x.created_at, ...doc, serverSeed: OPEN.includes(x.status) ? undefined : serverSeed,
          taps: taps.filter((t) => t.run_id === x.id).map(({ run_id, ...t }) => t) };
      });
    });
    counts.potEntries = await list('potEntries', (o) => q(`select day, doc from pot_entries where address = $1 order by day ${P(o)}`).then((rows) => rows.map((x) => { if (full) return x; const { nets, pnets, ...d } = x.doc || {}; return { day: x.day, doc: d }; })));
    if (full) {
      counts.reviews = await list('reviews', (o) => q(`select id, kind, ref, details, status, created_at, resolved_at, note from reviews where address = $1 order by id ${P(o)}`));
      counts.operatorActions = await list('operatorActions', (o) => q(`select id, action, details, created_at from audit where target = $1 order by id ${P(o)}`));
      counts.requests = await list('requests', (o) => q(`select id, action, lamports, status, created_at from approvals where target = $1 order by id ${P(o)}`));
      await field('allowlist', (await q(`select note, created_at from allowlist where address = $1`))[0] || null);
    }
    await field('counts', counts);
    await out(',\n"complete": true\n}\n');
    res.end();
  } catch (e) {
    res.destroy();
    log.warn('player data export cut off', { address: a, err: e });
  }
}
