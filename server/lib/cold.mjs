// The cold wallet address, pinned in the database.
//
// Every sweep and an evacuation send the house's SOL to COLD_ADDRESS, and the bankroll counts what is there. An edit to
// the server's .env (a typo, a copy from the wrong file, or someone with access to the host) would quietly send them
// all somewhere else from the next start, and a valid address can't be told from the right one by its spelling. So the
// first COLD_ADDRESS a database runs with is recorded, and a different one later is not used until it is confirmed
// through the operator API (`npm run admin -- cold-address <address>`; with two admin tokens a second person confirms
// it, lib/admin.mjs). Until then sweeps and evacuations keep going to the pinned address, the bankroll keeps counting
// it, and an alert says what changed. Changing it takes both the .env and the operator API, not one of them.
const KEY = 'coldAddress';

export async function pinCold({ db, CFG, log, house }) {
  const want = CFG.coldAddress || '';
  const holder = { address: want, configured: want, pending: null };
  if (!want) return holder;
  if (house && want === house) throw new Error('Refusing to start: COLD_ADDRESS is the hot wallet itself. Set it to the cold wallet (a multisig vault).');
  const pin = await db.tx(async (t) => {
    const cur = await t.setting(KEY, null);
    if (cur && cur.address) return { cur, fresh: false };
    const v = { address: want, at: new Date().toISOString(), by: 'system' };
    await t.putSetting(KEY, v);
    await t.audit('system', 'cold.pin', want, {});
    return { cur: v, fresh: true };
  });
  holder.address = pin.cur.address;
  if (pin.fresh) log.alert('cold-pinned', `Sweeps and evacuations go to the cold wallet ${want}. Check that this is your multisig vault: from now on a different COLD_ADDRESS isn't used until it is confirmed (npm run admin -- cold-address <address>).`, { everyMs: 0 });
  if (holder.address !== want) {
    holder.pending = want;
    log.alert('cold-changed', `COLD_ADDRESS is now ${want}, but the cold wallet this server has been sending to is ${holder.address}. Sweeps and evacuations still go to ${holder.address}, and the bankroll still counts it, until the new address is confirmed with npm run admin -- cold-address ${want}. If nobody on your team changed it, someone has edited the server's settings: put the old address back and look at who can reach the host.`, { level: 'error', everyMs: 6 * 60 * 60 * 1000 });
  }
  return holder;
}

// the confirmed change, inside the operator's transaction
export async function confirmCold(t, holder, address, by) {
  const from = holder.address;
  const v = { address, at: new Date().toISOString(), by, from };
  await t.putSetting(KEY, v);
  await t.audit(by, 'cold.change', address, { from });
  return v;
}

// RESERVE_ADDRESSES, the other house addresses the bankroll counts (max bets follow the bankroll), pinned the same way:
// an address added in the .env (one that holds a lot, like an exchange's wallet, would let players bet far more than
// the house can pay) isn't counted until it is confirmed through the operator API; one taken out stops counting at
// once, since that only makes the bankroll smaller. Without RESERVE_ADDRESSES the bankroll counts the cold wallet.
// A database that counted only the cold wallet (no RESERVE_ADDRESSES) records that too (security round 493): with no
// record, the first RESERVE_ADDRESSES written into the .env later, whatever it listed, was counted at once, and one
// taken out by going back to the cold wallet alone wasn't forgotten, so putting it back was counted with no one asked.
const RKEY = 'reserveAddresses';
export async function pinReserves({ db, CFG, log, house, cold }) {
  const holder = { list: [], pending: [] };
  const vault = (cold && cold.address) || '';
  if (CFG.reservesFromCold || !CFG.reserveAddresses.length) {
    // the bankroll counts the cold wallet alone (or nothing else): recorded as no other address, so any listed later
    // waits, and any listed before is forgotten
    if (!CFG.reservesFromCold) return holder;
    await db.tx(async (t) => {
      const cur = await t.setting(RKEY, null);
      if (cur && Array.isArray(cur.addresses) && !cur.addresses.length) return;
      await t.putSetting(RKEY, { addresses: [], at: new Date().toISOString(), by: 'system', fromCold: true });
      if (cur && Array.isArray(cur.addresses)) await t.audit('system', 'reserves.remove', cur.addresses.join(','), {});
    });
    return holder;
  }
  const want = [...new Set(CFG.reserveAddresses)].filter((a) => a !== house);
  const pin = await db.tx(async (t) => {
    const cur = await t.setting(RKEY, null);
    if (cur && Array.isArray(cur.addresses)) return { cur, fresh: false };
    const v = { addresses: want, at: new Date().toISOString(), by: 'system' };
    await t.putSetting(RKEY, v);
    await t.audit('system', 'reserves.pin', want.join(','), {});
    return { cur: v, fresh: true };
  });
  // the pinned cold wallet is confirmed on its own (pinCold, confirmCold), so listing it here needs nothing more
  const known = new Set([...pin.cur.addresses, ...(vault ? [vault] : [])]);
  holder.list = want.filter((a) => known.has(a));
  holder.pending = want.filter((a) => !known.has(a));
  // one taken out is forgotten, so putting it back later needs confirming again
  const gone = pin.cur.addresses.filter((a) => !want.includes(a));
  if (!pin.fresh && (gone.length || holder.list.some((a) => !pin.cur.addresses.includes(a)))) {
    await db.tx(async (t) => { await t.putSetting(RKEY, { ...pin.cur, fromCold: undefined, addresses: holder.list }); if (gone.length) await t.audit('system', 'reserves.remove', gone.join(','), {}); });
  }
  if (pin.fresh) log.alert('reserves-pinned', `The bankroll counts these house addresses besides the hot wallet: ${want.join(', ')}. Check that each one is yours: from now on an address added to RESERVE_ADDRESSES isn't counted until it is confirmed (npm run admin -- reserve-addresses <address>...).`, { everyMs: 0 });
  if (holder.pending.length) log.alert('reserves-added', `RESERVE_ADDRESSES now also lists ${holder.pending.join(', ')}, which the bankroll has never counted. It isn't counted (so max bets don't grow on it) until it is confirmed with npm run admin -- reserve-addresses ${holder.pending.join(' ')}. If nobody on your team added it, someone has edited the server's settings: take it out and look at who can reach the host.`, { level: 'error', everyMs: 6 * 60 * 60 * 1000 });
  return holder;
}

export async function confirmReserves(t, holder, by) {
  const addresses = [...holder.list, ...holder.pending];
  await t.putSetting(RKEY, { addresses, at: new Date().toISOString(), by });
  await t.audit(by, 'reserves.add', holder.pending.join(','), { counted: addresses });
  return addresses;
}

// The hot wallet's address, pinned the same way (launch prep round 138, from security round 494). A start with a
// different HOUSE_SECRET or key file (a .env copied from devnet or staging, whose key others may hold, or a typo) used
// it at once: players were shown it for deposits and withdrawals were paid from it, with only a daily warning. So the
// first hot address a database runs with is recorded, and with a different one deposits and withdrawals pause, with an
// error alert, until it is confirmed through the operator API (`npm run admin -- hot-address <address>`; with two
// admin tokens a second person confirms it). Play and sweeps go on. After a theft, evacuate first (the old key, still
// pinned), then start with the new key and confirm it: deposits and withdrawals are paused in between anyway.
const HKEY = 'hotAddress';
export async function pinHot({ db, CFG, log, house }) {
  const holder = { address: house, current: house, pending: null };
  if (!CFG.hotPin || CFG.mock || !house) return holder;
  const pin = await db.tx(async (t) => {
    const cur = await t.setting(HKEY, null);
    if (cur && cur.address) return { cur, fresh: false };
    const v = { address: house, at: new Date().toISOString(), by: 'system' };
    await t.putSetting(HKEY, v);
    await t.audit('system', 'hot.pin', house, {});
    return { cur: v, fresh: true };
  });
  holder.address = pin.cur.address;
  if (pin.fresh) log.alert('hot-pinned', `The hot wallet is ${house}. Check that this is the key you made for this server: from now on a start with a different key pauses deposits and withdrawals until it is confirmed (npm run admin -- hot-address <address>).`, { everyMs: 0 });
  if (holder.address !== house) {
    holder.pending = house;
    log.alert('hot-changed', `The hot wallet key is now ${house}, but this server has been running with ${holder.address}. Deposits and withdrawals are paused until the new key is confirmed with npm run admin -- hot-address ${house} (play goes on). If nobody on your team changed HOUSE_SECRET or HOUSE_KEY_FILE, someone has edited the server's settings or a .env from another server was copied in: put the right key back and look at who can reach the host.`, { level: 'error', everyMs: 6 * 60 * 60 * 1000 });
  }
  return holder;
}
// the confirmed change, inside the operator's transaction
export async function confirmHot(t, holder, address, by) {
  const from = holder.address;
  const v = { address, at: new Date().toISOString(), by, from };
  await t.putSetting(HKEY, v);
  await t.audit(by, 'hot.change', address, { from });
  return v;
}
