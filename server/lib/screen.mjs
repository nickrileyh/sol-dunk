// Wallet screening: addresses that may not use the game at all, such as wallets on a sanctions list (OFAC's SDN list
// names Solana addresses) or a screening provider's export. The list is BLOCKED_WALLETS plus BLOCKED_WALLETS_FILE (one
// address per line; # starts a comment), re-read every BLOCKED_WALLETS_RELOAD_MS so the operator can update it without
// a restart. A file that can't be read keeps the last good list and alerts: a broken update never empties it.
//
// A blocked wallet can't sign in or use a session it already has, its withdrawals are held for review instead of
// sent, and SOL it sends is frozen, neither credited nor offered to send back: sanctions rules usually require keeping
// and reporting it, so what happens next is the operator's call, with a lawyer.
import fs from 'node:fs';

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function parseList(text) {
  const out = new Set();
  let skipped = 0;
  for (const line of String(text).split(/\r?\n/)) {
    const a = line.replace(/#.*/, '').trim();
    if (!a) continue;
    if (ADDRESS.test(a)) out.add(a); else skipped++;
  }
  return { set: out, skipped };
}

export function createScreen(CFG, log) {
  let set = new Set(CFG.blockedWallets || []);
  let loadedAt = 0, fromFile = 0;
  function reload() {
    if (!CFG.blockedWalletsFile) return { size: set.size, changed: false };
    let text;
    try { text = fs.readFileSync(CFG.blockedWalletsFile, 'utf8'); }
    catch (e) {
      log.alert('blocked-wallets-file', `Couldn't read BLOCKED_WALLETS_FILE (${e.code || e.message}); still screening against the last list (${set.size} addresses).`, { level: 'error', everyMs: 60 * 60 * 1000 });
      return { size: set.size, changed: false, error: true };
    }
    const { set: next, skipped } = parseList(text);
    for (const a of CFG.blockedWallets || []) next.add(a);
    if (skipped) log.warn('blocked wallets: lines that are not Solana addresses were skipped', { skipped });
    const changed = next.size !== set.size || [...next].some((a) => !set.has(a));
    const added = [...next].filter((a) => !set.has(a));
    set = next; loadedAt = Date.now(); fromFile = next.size;
    if (changed) log.info('blocked wallets list loaded', { size: set.size, added: added.length });
    return { size: set.size, changed, added };
  }
  reload();
  return {
    has: (a) => typeof a === 'string' && set.has(a),
    reload,
    list: () => [...set],
    get size() { return set.size; },
    get loadedAt() { return loadedAt; },
    get fromFile() { return fromFile; }
  };
}

export const BLOCKED_TEXT = 'This wallet can’t be used on SOL DUNK. Contact support if you think this is a mistake.';
