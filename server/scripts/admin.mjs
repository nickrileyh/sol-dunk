#!/usr/bin/env node
// Command-line client for the operator API (/api/admin). Needs ADMIN_URL (the server's address) and ADMIN_TOKEN.
//
//   node scripts/admin.mjs jobs                          the background jobs: when each last finished, failures in a row, last error
//   node scripts/admin.mjs whoami                        the name this token signs the audit log with, and whether it can change anything
//   node scripts/admin.mjs overview                      solvency, pause switches, queues
//   node scripts/admin.mjs reviews                       everything waiting for a person
//   node scripts/admin.mjs approve <withdrawal-id> [note]
//   node scripts/admin.mjs audit [name] [count]          what was done through the operator API, newest first (one person's with a name)
//   node scripts/admin.mjs approvals                     requests waiting for a second admin (big credits by hand, big withdrawal approvals)
//   node scripts/admin.mjs confirm <request-id>          confirm another admin's request: it happens now, under your name
//   node scripts/admin.mjs cancel-request <request-id>   drop a request that shouldn't happen
//   node scripts/admin.mjs reject <withdrawal-id> <note> refunds it to the player's balance
//   node scripts/admin.mjs user <address>                balance, ledger, runs, withdrawals, deposits, bot score
//   node scripts/admin.mjs money <address>               where their SOL is: balance, bets in play, withdrawals on the way, SOL to claim
//   node scripts/admin.mjs hold|release|flag|unflag|revoke <address> [reason]
//   node scripts/admin.mjs close <address> [days] [note]   closed to play (self-exclusion); no days = for good
//   node scripts/admin.mjs reopen <address> [note]       a note is needed before the closure ends; lifted early it ends
//                                                        24 hours later, and with two admins a second one confirms it
//   node scripts/admin.mjs kyc <address> none|pending|verified|rejected
//   node scripts/admin.mjs adjust <address> <lamports> <note>
//   node scripts/admin.mjs move <old address> <new address> lost|stolen <how they proved who they are>
//                                                        move a player's balance to a new wallet: two admins, then MOVE_WAIT_HOURS
//   node scripts/admin.mjs moves [all]  /  moves finish|cancel <id> [note]   waiting moves; finish once the wait is over
//   node scripts/admin.mjs pause play|deposits|withdrawals ...    and   resume ...
//                                                        (resume deposits/withdrawals on a hot wallet key that was
//                                                        evacuated is refused; --force resumes anyway)
//   node scripts/admin.mjs allow|disallow <address> ...  /  allowlist
//   node scripts/admin.mjs blocked-wallets [reload|accept] how many wallets are screened out; reload re-reads BLOCKED_WALLETS_FILE now;
//                                                        accept takes on a file that drops more than BLOCKED_WALLETS_MAX_DROP addresses
//   node scripts/admin.mjs resolve-review <id> [note]
//   node scripts/admin.mjs unmatched <signature> <from-address> credit|refunded|ignore [note]
//   node scripts/admin.mjs unmatched <signature> <from-address> credit-to <player> <proof you saw>   sent for a player from an exchange (two admins)
//   node scripts/admin.mjs ledger-check | sweep | reconcile | watch-deposits
//   node scripts/admin.mjs evacuate [why]                 the hot wallet's key is out: move everything in it to COLD_ADDRESS now,
//                                                        with the top fee, and pause withdrawals
//   node scripts/admin.mjs cold-address <address>         after changing COLD_ADDRESS in .env and restarting: confirm the new cold
//                                                        wallet (until then sweeps keep going to the old one; two admins: a second confirms)
//   node scripts/admin.mjs hot-address <address>          after a new hot wallet key (HOUSE_SECRET or HOUSE_KEY_FILE) and a restart:
//                                                        confirm it (deposits and withdrawals wait until then; two admins: a second confirms)
//   node scripts/admin.mjs behind [done]                 what the start check found when the database was behind the chain (a restored
//                                                        backup): sends matched to waiting withdrawals, and sends that match nothing; done clears it
//   node scripts/admin.mjs alert-test                    send a test alert now and say whether the webhook took it
//   node scripts/admin.mjs tokens [all]                  tokens (USDC and the like) sent to the hot wallet by mistake: never credited
//   node scripts/admin.mjs tokens from <wallet> | sig <signature>   find one arrival when spam has pushed it out of the list
//   node scripts/admin.mjs tokens return <signature> [token-account]   send one back to the token account it came from
//   node scripts/admin.mjs tokens done <signature> kept|returned|ignore [note]   mark one handled by hand
//   node scripts/admin.mjs reserve-addresses <address>... confirm addresses added to RESERVE_ADDRESSES (not counted in the bankroll until then)
//   node scripts/admin.mjs report [from] [to] [--csv]      money by UTC day (YYYY-MM-DD, to included; the last 30 days by default):
//                                                        staked, paid, rake, rewards, cash; --csv prints a spreadsheet file
//   node scripts/admin.mjs export <address> [file]       everything kept about one wallet, for a player asking for their data:
//                                                        written to the file (sol-dunk-<address>-<day>.json by default), then checked
//   node scripts/admin.mjs run <run id>                  one run, attempt or duel flight: its record, money, reviews and a replay
//                                                        from its kept taps (for a complaint: does what it paid match the replay?)
const base = (process.env.ADMIN_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const token = process.env.ADMIN_TOKEN;
if (!token) { console.error('Set ADMIN_TOKEN (and ADMIN_URL)'); process.exit(2); }
// the token goes in every request: over plain http anyone on the way could read it (a redirect to https comes too late,
// the first request already carried it), so a plain address is only for this machine
{
  let u = null; try { u = new URL(base); } catch { /* checked below */ }
  const local = u && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!u || (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))) {
    console.error(`ADMIN_URL must be https:// (plain http only for localhost): ${u ? u.origin : 'not a web address'} would send the admin token unencrypted`);
    process.exit(2);
  }
}
const [cmd, ...a] = process.argv.slice(2);

// never follow a redirect: fetch drops the admin token on a move to another host but still sends ORIGIN_SECRET
// there, and a 307 sends the action again (security round 234). The real server never redirects /api/admin
async function adminFetch(url, opts) {
  const res = await fetch(url, { ...opts, redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) {
    let to = ''; try { to = new URL(res.headers.get('location') || '', base).origin; } catch { /* no usable address */ }
    console.error(`${res.status}: the server at ADMIN_URL tried to send this request on${to ? ' to ' + to : ''}. Nothing was sent there: check ADMIN_URL is the server's own address`);
    process.exit(1);
  }
  return res;
}

async function call(path, body) {
  const res = await adminFetch(base + '/api/admin' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...(process.env.ORIGIN_SECRET ? { 'x-origin-secret': process.env.ORIGIN_SECRET } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { console.error(res.status, j.error || j); process.exit(1); }
  return j;
}
const show = (x) => console.log(JSON.stringify(x, null, 2));
const sol = (l) => (Number(l) / 1e9).toFixed(4) + ' SOL';

const cmds = {
  async jobs() {
    const j = await call('/jobs');
    console.log(j.ok ? 'every background job is finishing' : 'unwell: ' + j.unwell.map((b) => `${b.name} (${b.why})`).join(', '));
    if (!j.heartbeat) console.log('no HEARTBEAT_URL: an uptime monitor won\'t hear if the server stops');
    for (const x of j.jobs) console.log(`${x.name.padEnd(18)} every ${String(x.everyMs / 1000).padStart(5)} s  last ok ${x.lastOkAgoMs == null ? 'never' : Math.round(x.lastOkAgoMs / 1000) + ' s ago'}${x.failsInARow ? `  failed ${x.failsInARow}x: ${x.lastError}` : ''}${x.busyMs != null && x.busyMs > x.everyMs ? `  running ${Math.round(x.busyMs / 1000)} s` : ''}`);
  },
  async audit() {
    const { audit } = await call(`/audit?who=${encodeURIComponent(a[0] || '')}&limit=${Number(a[1]) || 50}`);
    if (!audit.length) return console.log('nothing in the audit log' + (a[0] ? ' for ' + a[0] : ''));
    for (const x of audit) console.log(`${new Date(x.created_at).toISOString().slice(0, 19).replace('T', ' ')}  ${String(x.actor).padEnd(28)} ${x.action.padEnd(20)} ${x.target || ''}${x.details && Object.keys(x.details).length ? '  ' + JSON.stringify(x.details).slice(0, 120) : ''}`);
  },
  async approvals() {
    const { approvals } = await call('/approvals');
    if (!approvals.length) return console.log('nothing waiting for a second admin');
    for (const x of approvals) console.log(`#${x.id}  ${x.action.padEnd(19)} ${sol(x.lamports).padStart(14)}  ${x.target}  asked by ${x.requested_by} at ${new Date(x.created_at).toISOString().slice(0, 16)}  ${x.body && x.body.note ? '"' + x.body.note + '"' : ''}`);
  },
  // the second admin repeats the first one's call, as it was asked for, with the request's id
  async confirm() {
    const { approval: x } = await call('/approvals/' + a[0]);
    if (x.status !== 'pending') return console.log(`request #${x.id} is ${x.status}`);
    console.log(`confirming #${x.id}: ${x.action} ${Number(x.lamports) ? sol(x.lamports) + ' (' + x.target + ')' : x.target}, asked by ${x.requested_by}`);
    show(await call(x.path, { ...x.body, approval: x.id }));
  },
  'cancel-request': async () => show(await call(`/approvals/${a[0]}/cancel`, {})),
  async whoami() { const m = await call('/me'); console.log(`${m.name} (${m.role === 'admin' ? 'can change things' : 'support: can look, not change'})`); },
  async overview() {
    const o = await call('/overview');
    const b = o.bankroll;
    console.log(`network ${o.network}  access ${o.access}  pause ${JSON.stringify(o.pause)}`);
    console.log(`hot ${o.house}  ${sol(b.reserves.hot)}`);
    for (const c of b.reserves.cold) console.log(`cold ${c.address}  ${sol(c.lamports)}`);
    if (o.reservesPending) console.log(`RESERVE_ADDRESSES adds ${o.reservesPending.join(' ')}, not counted yet (npm run admin -- reserve-addresses ${o.reservesPending.join(' ')})`);
    if (o.hotPending) console.log(`The hot wallet key is now ${o.hotPending.now}, not confirmed: deposits and withdrawals are paused (it ran with ${o.hotPending.pinned}; npm run admin -- hot-address ${o.hotPending.now})`);
    if (o.coldPending) console.log(`COLD_ADDRESS is now ${o.coldPending}, not confirmed: sweeps still go to ${o.cold} (npm run admin -- cold-address ${o.coldPending})`);
    console.log(`reserves ${sol(b.reserves.total)}  owed ${sol(b.owed.total)} (balances ${sol(b.owed.balances)}, open runs at max win ${sol(b.owed.runs)}, pots ${sol(b.owed.pots)}, unsent withdrawals ${sol(b.owed.withdrawals)}, rakeback set aside ${sol(b.owed.rakeback || 0)}, mission SOL to claim ${sol(b.owed.missions || 0)}, trophy SOL to claim ${sol(b.owed.trophies || 0)}, sent after this reserves reading ${sol(b.owed.sentLately || 0)}, set aside for support ${sol(b.owed.setAside || 0)})`);
    console.log(`free ${sol(b.free)}  house rake ${sol(o.houseRake)}  mission SOL claimed ${sol(o.missionPaid)}  rakeback claimed ${sol(o.rakebackPaid || 0)}`);
    console.log('counts', JSON.stringify(o.counts));
    if (o.approvalsPending) console.log(`${o.approvalsPending} request(s) waiting for a second admin (npm run admin -- approvals)`);
    if (o.counts && o.counts.moves) console.log(`${o.counts.moves} balance move(s) to a new wallet waiting (npm run admin -- moves)`);
    if (o.tokens) console.log(`${o.tokens} token arrival(s) at the hot wallet (sent by mistake, not credited): npm run admin -- tokens`);
    if (o.behind) console.log(`THE DATABASE WAS BEHIND THE CHAIN at ${o.behind.at}: ${o.behind.matched} send(s) matched waiting withdrawals, ${o.behind.unmatched} match nothing (npm run admin -- behind)`);
    if (o.alerts) {
      const a = o.alerts;
      if (!a.webhook) console.log('alerts: ALERT_WEBHOOK_URL is not set, nobody hears about anything');
      else if (a.failingInRow) console.log(`alerts NOT ARRIVING: the last ${a.failingInRow} failed (webhook answered ${a.lastStatus ?? 'nothing'})${a.heartbeatHeld ? '; the heartbeat is held back' : ''}. Fix ALERT_WEBHOOK_URL, restart, then npm run admin -- alert-test`);
      else console.log(`alerts: ${a.sent} delivered${a.failed ? `, ${a.failed} failed` : ''}${a.lastOk ? ', last at ' + a.lastOk : ''}`);
    }
    if (o.jobs) console.log(o.jobs.ok ? 'background jobs: all finishing' : 'background jobs unwell: ' + o.jobs.unwell.join(', ') + ' (npm run admin -- jobs)');
    if (o.disk && !o.disk.error) console.log(`disk ${o.disk.path}: ${(o.disk.free / 1e9).toFixed(1)} GB free (${Math.round(o.disk.freePct)}%)`);
    if (o.backups) console.log(o.backups.lastOk ? `last backup ${o.backups.file}, ${Math.round(o.backups.ageMs / 3.6e6)} h ago, ${(o.backups.bytes / 1e6).toFixed(1)} MB, copy off the server: ${o.backups.copy}` : 'no backup found yet');
  },
  async reviews() {
    const r = await call('/reviews');
    for (const w of r.withdrawals) console.log(`withdrawal ${w.id}  ${sol(w.lamports)}  ${w.address}  ${w.reason || ''}`);
    for (const u of r.unmatched) console.log(`unmatched ${u.signature} from ${u.from_address}  ${sol(u.lamports)}${u.claims && u.claims.length ? '  claimed by ' + u.claims.join(', ') : ''}${u.note ? '  (' + u.note + ')' : ''}`);
    for (const x of r.reviews) console.log(`review #${x.id} ${x.kind} ${x.address || ''} ${x.ref || ''} ${JSON.stringify(x.details)}`);
    // more open than the list holds (500): say how many of each kind, so none is missed (security round 295)
    const open = Object.values(r.counts || {}).reduce((a, b) => a + b, 0);
    if (open > r.reviews.length) console.log(`${open} reviews are open and ${r.reviews.length} are listed: ${Object.entries(r.counts).map(([k, n]) => `${n} ${k}`).join(', ')}. Resolve some to see the rest.`);
    if (!r.withdrawals.length && !r.unmatched.length && !r.reviews.length) console.log('nothing to review');
  },
  approve: async () => show(await call(`/withdrawals/${a[0]}/approve`, { note: a.slice(1).join(' ') || undefined })),
  reject: async () => show(await call(`/withdrawals/${a[0]}/reject`, { note: a.slice(1).join(' ') })),
  user: async () => show(await call(`/users/${a[0]}`)),
  async money() {
    const m = await call(`/users/${a[0]}/money`);
    console.log(`${m.address}  theirs ${sol(m.totalLamports)}`);
    console.log(`  balance ${sol(m.balance)} (can withdraw now)`);
    for (const x of m.held) console.log(`  in play ${sol(x.betLamports)}  ${x.kind} ${x.status}${x.level != null ? ' level ' + x.level : ''}${x.cashOutLamports != null ? '  cash out now ' + sol(x.cashOutLamports) : ''}  ${x.id}`);
    for (const w of m.outgoing) console.log(`  withdrawal ${sol(w.lamports)}  ${w.status}  ${w.id}`);
    if (m.rakebackReady) console.log(`  rakeback to claim ${sol(m.rakebackReady)}`);
    if (m.missionsReady) console.log(`  mission SOL to claim ${sol(m.missionsReady)}`);
    console.log(`  rakeback building ${sol(m.rakebackBuilding)} (paid at the next level up)`);
  },
  hold: async () => show(await call(`/users/${a[0]}/hold`, { reason: a.slice(1).join(' ') || 'manual' })),
  release: async () => show(await call(`/users/${a[0]}/release`, {})),
  flag: async () => show(await call(`/users/${a[0]}/flag`, { reason: a.slice(1).join(' ') || 'manual' })),
  unflag: async () => show(await call(`/users/${a[0]}/unflag`, {})),
  close: async () => show(await call(`/users/${a[0]}/close`, /^\d+$/.test(a[1] || '') ? { days: Number(a[1]), note: a.slice(2).join(' ') || undefined } : { note: a.slice(1).join(' ') || undefined })),
  reopen: async () => show(await call(`/users/${a[0]}/reopen`, { note: a.slice(1).join(' ') || undefined })),
  revoke: async () => show(await call(`/users/${a[0]}/revoke`, {})),
  kyc: async () => show(await call(`/users/${a[0]}/kyc`, { status: a[1] })),
  adjust: async () => show(await call(`/users/${a[0]}/adjust`, { lamports: Number(a[1]), note: a.slice(2).join(' ') })),
  move: async () => show(await call(`/users/${a[0]}/move`, { to: a[1], mode: a[2], note: a.slice(3).join(' ') })),
  async moves() {
    if (a[0] === 'finish' || a[0] === 'cancel') return show(await call(`/moves/${a[1]}/${a[0]}`, { note: a.slice(2).join(' ') || undefined }));
    const r = await call('/moves' + (a[0] === 'all' ? '?all=1' : ''));
    if (!r.moves.length) return console.log(a[0] === 'all' ? 'no moves yet' : 'no moves waiting');
    for (const m of r.moves) console.log(`${m.id}  ${m.status}  ${m.mode}  ${m.from} -> ${m.to}  ${m.status === 'waiting' ? (m.notBefore > Date.now() ? 'finish from ' + new Date(m.notBefore).toISOString() : 'ready to finish') : m.lamports != null ? sol(m.lamports) : m.reason || ''}  by ${m.requestedBy}: ${m.note}`);
  },
  pause: async () => show(await call('/pause', Object.fromEntries(a.map((k) => [k, true])))),
  resume: async () => show(await call('/pause', { ...Object.fromEntries(a.filter((k) => k !== '--force').map((k) => [k, false])), ...(a.includes('--force') ? { force: true } : {}) })),
  allow: async () => show(await call('/allowlist', { add: a })),
  disallow: async () => show(await call('/allowlist', { remove: a })),
  allowlist: async () => show(await call('/allowlist')),
  'blocked-wallets': async () => show(a[0] === 'reload' || a[0] === 'accept' ? await call('/blocked-wallets/' + a[0], {}) : await call('/blocked-wallets')),
  'resolve-review': async () => show(await call(`/reviews/${a[0]}/resolve`, { note: a.slice(1).join(' ') || undefined })),
  unmatched: async () => show(await call('/unmatched/resolve', a[2] === 'credit-to' ? { signature: a[0], from: a[1], action: a[2], to: a[3], note: a.slice(4).join(' ') || undefined } : { signature: a[0], from: a[1], action: a[2], note: a.slice(3).join(' ') || undefined })),
  'ledger-check': async () => show(await call('/ledger-check')),
  run: async () => { if (!a[0]) { console.error('run <run id>'); process.exit(2); } show(await call('/runs/' + encodeURIComponent(a[0]))); },
  report: async () => {
    const days = a.filter((x) => x !== '--csv'), q = new URLSearchParams();
    if (days[0]) q.set('from', days[0]);
    if (days[1]) q.set('to', days[1]);
    if (a.includes('--csv')) {
      q.set('format', 'csv');
      const res = await adminFetch(base + '/api/admin/report?' + q, { headers: { authorization: 'Bearer ' + token, ...(process.env.ORIGIN_SECRET ? { 'x-origin-secret': process.env.ORIGIN_SECRET } : {}) } });
      if (!res.ok) { console.error(res.status, (await res.json().catch(() => ({}))).error); process.exit(1); }
      process.stdout.write(await res.text());
      return;
    }
    const j = await call('/report?' + q);
    if (j.unknownKinds.length) console.error('Ledger lines of a kind the report doesn\'t sort (under other): ' + j.unknownKinds.join(', '));
    show(j.total);
  },
  export: async () => {
    if (!a[0]) { console.error('export <address> [file]'); process.exit(2); }
    const fs = await import('node:fs');
    const file = a[1] || `sol-dunk-${a[0]}-${new Date().toISOString().slice(0, 10)}.json`;
    const res = await adminFetch(base + '/api/admin/users/' + encodeURIComponent(a[0]) + '/export', { headers: { authorization: 'Bearer ' + token, ...(process.env.ORIGIN_SECRET ? { 'x-origin-secret': process.env.ORIGIN_SECRET } : {}) } });
    if (!res.ok) { console.error(res.status, (await res.json().catch(() => ({}))).error); process.exit(1); }
    const text = await res.text();
    // it holds a player's records: written to a new file readable by you only, then moved into place (security round
    // 443: writing straight to the name kept a file that was already there readable by others, mode only applying to a
    // new file, and wrote through a link left at that name)
    const keep = (to) => { const tmp = `${to}.part-${process.pid}`; fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, to); };
    let j = null;
    try { j = JSON.parse(text); } catch { /* cut short */ }
    if (!j || j.complete !== true) { keep(file + '.partial'); console.error(`The export was cut short; what arrived is in ${file}.partial. Run it again.`); process.exit(1); }
    keep(file);
    console.log(`wrote ${file}: ${Object.entries(j.counts).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    console.log('It holds a player\'s records: send it to them only at the address their request came from, and delete your copy once it\'s sent.');
  },
  sweep: async () => show(await call('/sweep', {})),
  evacuate: async () => show(await call('/evacuate', { why: a.join(' ') || undefined })),
  'cold-address': async () => show(await call('/cold-address', { address: a[0] })),
  'hot-address': async () => show(await call('/hot-address', { address: a[0] })),
  'reserve-addresses': async () => show(await call('/reserve-addresses', { addresses: a })),
  async behind() {
    if (a[0] === 'done') return show(await call('/behind/done', {}));
    const { behind: b } = await call('/behind');
    if (!b) return console.log('The start check found the database up to date with the chain.');
    console.log(`At ${b.at} the hot wallet had sent transfers the database had no record of.`);
    for (const m of b.matched) console.log(`matched   ${m.signature}  ${sol(m.lamports)} to ${m.to}: ${m.table} ${m.id} marked sent (not paid twice)`);
    for (const u of b.unmatched) console.log(`UNMATCHED ${u.signature}  ${u.failed ? 'failed on chain' : sol(u.lamports) + ' to ' + u.to}${u.player ? ' (a player: a withdrawal after the backup? their balance is too high by this much: npm run admin -- adjust ' + u.to + ' -' + u.lamports + ' "withdrawn after the backup, ' + u.signature + '")' : ''}`);
    console.log('Withdrawals stay paused. When it is all accounted for: npm run admin -- behind done, then resume withdrawals.');
  },
  async tokens() {
    if (a[0] === 'return') return show(await call('/tokens/return', { signature: a[1], account: a[2] || undefined }));
    if (a[0] === 'done') return show(await call('/tokens/resolve', { signature: a[1], action: a[2], note: a.slice(3).join(' ') || undefined }));
    // tokens from <wallet> | tokens sig <signature>: find one when spam has pushed it out of the 200 listed (round 296)
    const q = a[0] === 'all' ? '?all=1' : a[0] === 'from' && a[1] ? '?all=1&from=' + encodeURIComponent(a[1]) : a[0] === 'sig' && a[1] ? '?all=1&signature=' + encodeURIComponent(a[1]) : '';
    const { tokens, total } = await call('/tokens' + q);
    if (total > tokens.length) console.log(`${total} on record and ${tokens.length} listed. Find one by its sender (npm run admin -- tokens from <wallet>) or signature (tokens sig <signature>).`);
    if (!tokens.length) return console.log(a[0] === 'all' ? 'No tokens have ever arrived at the hot wallet.' : 'No tokens waiting: nothing sent to the hot wallet by mistake.');
    for (const x of tokens) {
      const amt = (() => { const v = BigInt(x.amount), d = 10n ** BigInt(x.decimals); const f = x.decimals ? (v % d).toString().padStart(x.decimals, '0').replace(/0+$/, '') : ''; return (v / d) + (f ? '.' + f : ''); })();
      console.log(`${x.status.padEnd(9)} ${x.signature}  ${amt} of ${x.mint} from ${x.from_address || 'an unknown sender'}${x.return_signature ? '  return ' + x.return_signature : ''}${x.note ? '  (' + x.note + ')' : ''}`);
    }
    if (tokens.some((x) => x.status === 'open')) console.log('Send one back: npm run admin -- tokens return <signature>. The game only takes SOL, so none of these is credited.');
  },
  async 'alert-test'() {
    const r = await call('/alert-test', {});
    if (r.ok) console.log(`Sent: the webhook took it (${r.status}). Check it arrived where you expect.`);
    else { console.log(`Not delivered: ${r.why || 'the webhook answered ' + (r.status ?? 'nothing')}. Check ALERT_WEBHOOK_URL in the .env, restart, and try again.`); process.exitCode = 1; }
  },
  reconcile: async () => show(await call('/reconcile', {})),
  'watch-deposits': async () => show(await call('/watch-deposits', {}))
};
if (!cmds[cmd]) { console.error('Commands: ' + Object.keys(cmds).join(', ')); process.exit(2); }
await cmds[cmd]();
