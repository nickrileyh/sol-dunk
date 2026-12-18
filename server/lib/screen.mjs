// Wallet screening: addresses that may not use the game at all, such as wallets on a sanctions list (OFAC's SDN list
// names Solana addresses) or a screening provider's export. The list is BLOCKED_WALLETS plus BLOCKED_WALLETS_FILE (one
// address per line; # starts a comment), re-read every BLOCKED_WALLETS_RELOAD_MS so the operator can update it without
// a restart. A file that can't be read keeps the last good list and alerts: a broken update never empties it.
//
// A blocked wallet can't sign in or use a session it already has, its withdrawals are held for review instead of
// sent, and SOL it sends is frozen, neither credited nor offered to send back: sanctions rules usually require keeping
// and reporting it, so what happens next is the operator's call, with a lawyer.
import fs from 'node:fs';
import crypto from 'node:crypto';

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function parseList(text) {
  const out = new Set();
  let skipped = 0, n = 0;
  const lines = []; // the first few skipped lines' numbers, for the alert
  for (const line of String(text).split(/\r?\n/)) {
    n++;
    const a = line.replace(/#.*/, '').trim();
    if (!a) continue;
    if (ADDRESS.test(a)) out.add(a); else { skipped++; if (lines.length < 5) lines.push(n); }
  }
  return { set: out, skipped, lines };
}

// A list only grows by much in one update; a big drop is nearly always a broken update (a download that wrote an
// empty file or an error page, a cut-off copy, the wrong export), and taking it would quietly let sanctioned wallets
// play. So an update that drops more than BLOCKED_WALLETS_MAX_DROP addresses of the last good list is held: what it
// adds takes effect at once, but every address it drops stays blocked until the operator accepts that exact file
// (admin blocked-wallets accept). The last good list is kept in the database too (server.mjs, seed()), so a restart
// with a broken file still screens against it. A file not updated for BLOCKED_WALLETS_MAX_AGE_H is raised: the list
// is only as good as the update that writes it, and an update job that stopped fails quietly.
export function createScreen(CFG, log, opts = {}) {
  const now = opts.now || (() => Date.now());
  const extra = new Set(CFG.blockedWallets || []);
  const maxDrop = CFG.blockedWalletsMaxDrop == null ? 5 : CFG.blockedWalletsMaxDrop;
  const maxAgeMs = (CFG.blockedWalletsMaxAgeH == null ? 168 : CFG.blockedWalletsMaxAgeH) * 3_600_000;
  let good = new Set();   // the last list from the file that was taken on
  let set = new Set(extra), held = [], loadedAt = 0, fromFile = 0, sha = null, fileAt = null, seeded = false;
  const union = (...ss) => { const o = new Set(); for (const x of ss) for (const a of x) o.add(a); return o; };
  function reload({ accept = null, quiet = false } = {}) {
    if (!CFG.blockedWalletsFile) return { size: set.size, changed: false };
    let text, st;
    try { text = fs.readFileSync(CFG.blockedWalletsFile, 'utf8'); st = fs.statSync(CFG.blockedWalletsFile); }
    catch (e) {
      log.alert('blocked-wallets-file', `Couldn't read BLOCKED_WALLETS_FILE (${e.code || e.message}); still screening against the last list (${set.size} addresses).`, { level: 'error', everyMs: 60 * 60 * 1000 });
      return { size: set.size, changed: false, error: true };
    }
    sha = crypto.createHash('sha256').update(text).digest('hex');
    fileAt = st.mtimeMs;
    const { set: next, skipped, lines } = parseList(text);
    if (skipped) log.warn('blocked wallets: lines that are not Solana addresses were skipped', { skipped, lines });
    // A skipped line may be a listed wallet written another way ("<address>, <name>", in quotes, a CSV column), and that
    // wallet then plays unscreened: with only the log line above nobody heard of it (security round 260). Only the
    // operator can say what the line meant, so it is raised, not guessed at. (An all-junk file is raised below too.)
    if (skipped && next.size) log.alert('blocked-wallets-skipped', `BLOCKED_WALLETS_FILE has ${skipped} line(s) that aren't one Solana address (line ${lines.join(', ')}${skipped > lines.length ? ', ...' : ''}), so those lines block nobody. If any of them names a wallet (with a note after it, in quotes, or as a CSV column), write it as the address alone, one a line; a note goes after #.`, { level: 'error', everyMs: 6 * 60 * 60 * 1000 });
    const removed = [...good].filter((a) => !next.has(a));
    const prev = set;
    let out;
    if (removed.length > maxDrop && accept !== sha) {
      // held: take what it adds, keep blocking everything it drops
      held = removed;
      set = union(good, next, extra);
      log.alert('blocked-wallets-shrink', `The new BLOCKED_WALLETS_FILE drops ${removed.length} of the ${good.size} addresses on the last good list${next.size ? ` (it holds ${next.size})` : ' (it holds none)'}${skipped ? `, and ${skipped} line(s) in it aren't Solana addresses` : ''}. That looks like a broken update, such as an empty file or an error page, so those ${removed.length} wallets stay blocked. Fix the update, or if the removals are real, run: npm run admin -- blocked-wallets accept`, { level: 'error', everyMs: 6 * 60 * 60 * 1000 });
      out = { held: removed.length };
    } else {
      if (removed.length && accept === sha && removed.length > maxDrop) log.info('blocked wallets: a smaller list was accepted', { removed: removed.length });
      good = next; held = [];
      set = union(next, extra);
      out = { removed: removed.length, good: true };
    }
    if (!quiet && !next.size && !good.size) log.alert('blocked-wallets-empty', `BLOCKED_WALLETS_FILE holds no Solana addresses${skipped ? ` (${skipped} line(s) that aren't addresses)` : ''}, so no wallet is screened by it. Check the file your screening update writes.`, { level: 'error', everyMs: 6 * 60 * 60 * 1000 });
    if (maxAgeMs > 0 && now() - fileAt > maxAgeMs) log.alert('blocked-wallets-stale', `BLOCKED_WALLETS_FILE hasn't been updated for ${Math.floor((now() - fileAt) / 86_400_000)} days, so wallets put on a sanctions list since then can still play. Check the job that updates it from OFAC or your screening provider.`, { level: 'warn', everyMs: 24 * 60 * 60 * 1000 });
    const added = [...set].filter((a) => !prev.has(a));
    const changed = added.length > 0 || set.size !== prev.size;
    loadedAt = now(); fromFile = next.size;
    if (changed) log.info('blocked wallets list loaded', { size: set.size, added: added.length, held: held.length });
    return { size: set.size, changed, added, sha, ...out };
  }
  // the last good list from the database, once at the start: a broken file at a restart is held against it
  function seed(list, opts) {
    if (seeded || !Array.isArray(list)) return null;
    seeded = true;
    for (const a of list) if (ADDRESS.test(a)) good.add(a);
    return reload(opts);
  }
  // quiet: a server checks an empty file against the last good list in its database first (seed)
  reload({ quiet: !!opts.seedFollows });
  return {
    has: (a) => typeof a === 'string' && set.has(a),
    reload,
    seed,
    list: () => [...set],
    good: () => [...good],
    get held() { return held.length; },
    get sha() { return sha; },
    get fileAt() { return fileAt; },
    get size() { return set.size; },
    get loadedAt() { return loadedAt; },
    get fromFile() { return fromFile; }
  };
}

export const BLOCKED_TEXT = 'This wallet can’t be used on SOL DUNK. Contact support if you think this is a mistake.';
