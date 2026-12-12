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
