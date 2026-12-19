// A player asks for the data held on them (GDPR's right of access, CCPA's right to know). Before, the operator could see
// a player only 100 ledger lines and 20 runs at a time, scattered over several screens, with no way to hand over the
// whole record, and a player had no copy of their play beyond the money statement. Now:
// 1. the operator's export (admin users/<address>/export, CLI `export`) holds every row that names the wallet, the runs
//    with their taps, reviews and operator actions, with other players' addresses shortened, and goes in the audit log;
// 2. a support token can make one too (answering requests is support work), under its own name;
// 3. the player's own copy (GET /api/me/export) needs their sign-in, leaves out the anti-cheat checks, reviews and the
//    operator's actions, and is limited to three an hour;
// 4. a big history comes out whole, a page at a time; a cut file is plain (no "complete").
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { bootServer, apiClient, admin, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const SOL = 1e9, ADM = 'export-test-admin-' + 'e'.repeat(40), SUP = 'export-test-support-' + 's'.repeat(40);
const fly = (def, skill, salt) => {
  const st = E.createState(def), bot = B.createBot(skill, E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done && st.tick < 120 * 140) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return { taps, result: st.result };
};
const getRaw = async (url, token) => { const r = await fetch(url, { headers: { authorization: 'Bearer ' + token } }); return { status: r.status, text: await r.text(), type: r.headers.get('content-type') || '' }; };
const SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'admin.mjs');

try {
  const srv = await bootServer({ ADMIN_TOKENS: `ana=${ADM}`, SUPPORT_TOKENS: `sam=${SUP}`, POT_ENTRY_LAMPORTS: '50000000', LOG_LEVEL: 'warn' });
  const A = admin(srv.url, ADM);
  const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
  const mk = async (sol) => { const c = apiClient(srv.url); c.address = (await c.signIn()).address; if (sol) await c.api('/api/dev/faucet', { lamports: sol * SOL }); return c; };

  // ---- a player with some history: runs (one still open), a pot attempt, a withdrawal, a hold, and a rival
  const P = await mk(5), R = await mk(2);
  for (let i = 0; i < 3; i++) {
    const s = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'export' + i });
    await P.api('/api/run/level', { runId: s.runId, level: 1, taps: fly(E.generateLevel(s.levelSeed, 0, 1), i ? 'casual' : 'perfect', 'x' + i).taps });
    const d = (await db.query('select status from runs where id = $1', [s.runId])).rows[0];
    if (d.status === 'checkpoint') await P.api('/api/run/cashout', { runId: s.runId });
  }
  const pa = await P.api('/api/pot/start', {});
  const pf = await P.api('/api/pot/finish', { runId: pa.runId, taps: [0] });
  check(pf.status === 200, 'a pot attempt is in (' + pf.status + ' ' + (pf.error || pa.error || '') + ')');
  const ra = await R.api('/api/pot/start', {});
  await R.api('/api/pot/finish', { runId: ra.runId, taps: [0] });
  const w = await P.api('/api/withdraw', { lamports: 0.5 * SOL });
  check(!w.error, 'a withdrawal goes out (' + w.status + ' ' + (w.error || '') + ')');
  const open = await P.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'exportopen' });
  await A(`/users/${P.address}/hold`, { reason: 'looking at pot with ' + R.address });
  await db.query(`insert into reviews (kind, address, ref, details) values ('pot-pair', $1, 'pot:x', $2)`, [P.address, JSON.stringify({ with: R.address, note: 'test' })]);
  const counts = {
    ledger: Number((await db.query('select count(*) from ledger where address = $1', [P.address])).rows[0].count),
    runs: Number((await db.query('select count(*) from runs where address = $1', [P.address])).rows[0].count),
    taps: Number((await db.query('select count(*) from run_taps t join runs r on r.id = t.run_id where r.address = $1', [P.address])).rows[0].count)
  };

  // ---- 1. the operator's export
  const x = await getRaw(`${srv.url}/api/admin/users/${P.address}/export`, ADM);
  check(x.status === 200 && /application\/json/.test(x.type), 'the operator export answers JSON (' + x.status + ')');
  const J = JSON.parse(x.text);
  check(J.complete === true && J.address === P.address, 'it is whole and names the wallet');
  check(J.ledger.length === counts.ledger && J.counts.ledger === counts.ledger, 'every ledger line (' + J.ledger.length + ' of ' + counts.ledger + ')');
  const me = await P.api('/api/me');
  check(J.ledger.reduce((s, l) => s + Number(l.delta), 0) === me.balance && J.account.balance == me.balance, 'the ledger adds up to the balance in the file');
  check(J.runs.length === counts.runs && J.runs.reduce((s, r) => s + r.taps.length, 0) === counts.taps, 'every run, with every level\'s kept taps (' + J.runs.length + ' runs, ' + counts.taps + ' levels)');
  const oRun = J.runs.find((r) => r.id === open.runId), done = J.runs.find((r) => r.status === 'bust' || r.status === 'cashout');
  check(oRun && oRun.serverSeed === undefined && done && /^[0-9a-f]{64}$/.test(done.serverSeed || ''), 'the open run\'s server seed stays out; a settled one\'s is in');
  check(!J.runs.some((r) => r.reply), 'no stored answers in the runs');
  check(J.withdrawals.length === 1 && J.potEntries.length === 1, 'the withdrawal and the pot entry are in');
  check(J.reviews.some((r) => r.kind === 'pot-pair') && J.operatorActions.some((a) => a.action === 'user.hold'), 'the reviews and the operator\'s actions are in');
  check(!x.text.includes(R.address), 'the other player\'s wallet address appears nowhere');
  check(x.text.includes(R.address.slice(0, 4) + '…' + R.address.slice(-4)), 'it appears shortened, in a note as well');
  check(J.withdrawals[0].signature && !J.withdrawals[0].signature.includes('…') && J.runs.every((r) => !String(r.serverSeed || '').includes('…')), 'transaction signatures and seeds are left whole');
  check(!/ana@|sam@|127\.0\.0\.1/.test(x.text), 'no operator\'s name or address (who did it is the operator\'s own record)');
  const aud = await A('/audit?limit=5');
  check(aud.audit.some((a) => a.action === 'user.export' && a.target === P.address && /^ana@/.test(a.actor)), 'the export is in the audit log under the operator\'s name');
  const none = await getRaw(`${srv.url}/api/admin/users/${(await mk(0)).address.replace(/.$/, (ch) => (ch === 'z' ? 'y' : 'z'))}/export`, ADM);
  check(none.status === 404 || none.status === 400, 'a wallet with no account answers no such player (' + none.status + ')');

  // ---- 2. a support token can make one, under its own name
  const xs = await getRaw(`${srv.url}/api/admin/users/${P.address}/export`, SUP);
  check(xs.status === 200 && JSON.parse(xs.text).complete === true, 'a support token can export');
  check((await A('/audit?limit=5')).audit.some((a) => a.action === 'user.export' && /^sam@/.test(a.actor)), 'under its own name');

  // ---- the CLI writes the file, readable by its owner only, and checks it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-export-')), file = path.join(dir, 'p.json');
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true })); // left nothing in /tmp (launch prep round 142)
  const said = execFileSync(process.execPath, [SCRIPT, 'export', P.address, file], { env: { ...process.env, ADMIN_URL: srv.url, ADMIN_TOKEN: ADM }, encoding: 'utf8' });
  const st = fs.statSync(file);
  check(JSON.parse(fs.readFileSync(file, 'utf8')).complete === true && /ledger/.test(said) && (st.mode & 0o077) === 0, 'the CLI writes the file for its owner only and says what\'s in it: ' + said.split('\n')[0]);
  // security round 443: a file already there and readable by others kept its permissions (mode only applies to a new
  // file), and a link at that name was written through
  const wide = path.join(dir, 'open.json'); fs.writeFileSync(wide, '{}', { mode: 0o644 }); fs.chmodSync(wide, 0o644);
  execFileSync(process.execPath, [SCRIPT, 'export', P.address, wide], { env: { ...process.env, ADMIN_URL: srv.url, ADMIN_TOKEN: ADM }, encoding: 'utf8' });
  check((fs.statSync(wide).mode & 0o077) === 0 && JSON.parse(fs.readFileSync(wide, 'utf8')).complete === true, 'an export over a file others could read leaves it readable by its owner only: ' + (fs.statSync(wide).mode & 0o777).toString(8));
  fs.mkdirSync(path.join(dir, 'shared'), { mode: 0o755 });
  const away = path.join(dir, 'shared', 'copy.json'); fs.writeFileSync(away, '{}', { mode: 0o644 }); fs.chmodSync(away, 0o644);
  fs.symlinkSync(away, path.join(dir, 'link.json'));
  execFileSync(process.execPath, [SCRIPT, 'export', P.address, path.join(dir, 'link.json')], { env: { ...process.env, ADMIN_URL: srv.url, ADMIN_TOKEN: ADM }, encoding: 'utf8' });
  check(fs.readFileSync(away, 'utf8') === '{}' && !fs.lstatSync(path.join(dir, 'link.json')).isSymbolicLink(), 'an export to a link replaces the link and writes nothing where it pointed');

  // ---- 3. the player's own copy
  const own = await getRaw(`${srv.url}/api/me/export`, P.token);
  const O = JSON.parse(own.text);
  check(own.status === 200 && O.complete === true && O.address === P.address, 'a signed-in player gets their own copy');
  check(O.ledger.length === counts.ledger && O.runs.length === counts.runs && O.withdrawals.length === 1 && O.potEntries.length === 1, 'with their ledger, runs, withdrawal and pot entry');
  check(O.reviews === undefined && O.operatorActions === undefined && O.depositsSetAside === undefined, 'without the reviews or the operator\'s actions');
  check(O.account.hold === undefined && O.account.flagged === undefined && O.account.doc === undefined && O.account.bot === undefined && O.account.sharp === undefined, 'without the holds, flags or anti-cheat checks: ' + Object.keys(O.account).join(','));
  check(O.account.wagered > 0 && O.account.balance === me.balance && O.account.missions && O.account.trophies, 'with the record of play, missions and trophies (bet in all ' + O.account.wagered + ')');
  check(O.account.skill === undefined && O.account.tv === undefined && O.account.out === undefined, 'without the skill rating or sign-in bookkeeping');
  check(!O.potEntries.some((e) => e.doc.nets), 'the network codes on pot entries stay out');
  // security round 591: behind a proxy the pot entry and a duel flight carry the network codes the pair checks compare
  {
    const px = await bootServer({ TRUST_PROXY: '1', POT_ENTRY_LAMPORTS: '50000000', LOG_LEVEL: 'warn' });
    const h = { 'x-forwarded-for': '1.1.1.1' }, N = apiClient(px.url), api = N.api;
    N.api = (p, b) => api(p, b, h);
    await N.signIn(); await N.api('/api/dev/faucet', { lamports: 2 * SOL });
    const pa = await N.api('/api/pot/start', {}); await N.api('/api/pot/finish', { runId: pa.runId, taps: [0] });
    const d = await N.api('/api/duel/start', { clientSeed: 'r591', stakeLamports: 10_000_000 }); await N.api('/api/duel/finish', { runId: d.runId, taps: [0] });
    const rs = await N.api('/api/run/start', { difficulty: 0, lamports: 20_000_000, clientSeed: 'r610' }); // open: its cover is counted by network
    const res = await fetch(px.url + '/api/me/export', { headers: { authorization: 'Bearer ' + N.token, ...h } });
    const X = JSON.parse(await res.text());
    const pdb = new pg.Client({ connectionString: px.dbUrl }); pdb.on('error', () => {}); await pdb.connect();
    const raw = (await pdb.query('select doc from runs where id = $1', [d.runId])).rows[0]; await pdb.end();
    check(raw && raw.doc.net && X.runs.some((r) => r.kind === 'duel'), 'behind a proxy a duel flight has its network code kept (' + res.status + ')');
    const rawRun = (await (async () => { const c = new pg.Client({ connectionString: px.dbUrl }); c.on('error', () => {}); await c.connect(); const r = (await c.query('select doc from runs where id = $1', [rs.runId])).rows[0]; await c.end(); return r; })());
    check(rs.runId && rawRun && rawRun.doc.src, 'behind a proxy an open run keeps its cover network code (' + (rs.error || '') + ')');
    check(!X.runs.some((r) => r.net || r.onet || r.src || r.src48) && !X.potEntries.some((e) => e.doc.pnets || e.doc.nets), 'a player\'s own export leaves out the network codes the duel pair, pot pair and cover checks compare');
  }
  check(!own.text.includes(R.address), 'no other player\'s address');
  check((await getRaw(`${srv.url}/api/me/export`, '')).status === 401, 'without a sign-in, nothing');
  check((await A('/audit?limit=5')).audit.some((a) => a.action === 'player.export' && a.target === P.address), 'the player\'s own export is noted in the audit log too');

  // ---- security round 697: what an operator wrote (an adjustment's note, a closure's note) stays in the operator's copy
  await A(`/users/${P.address}/adjust`, { lamports: 1000, note: 'QQadjustnoteQQ' });
  await A(`/users/${P.address}/close`, { days: 2, note: 'QQclosenoteQQ' });
  const mine = (await getRaw(`${srv.url}/api/me/export`, P.token)).text, ops = (await getRaw(`${srv.url}/api/admin/users/${P.address}/export`, ADM)).text;
  check(!/QQ(adjust|close)noteQQ/.test(mine) && /"kind": ?"adjust"/.test(mine) && /"closed": ?\{[^}]*"until"/.test(mine), 'the player\'s copy shows the adjustment and the closure without the operator\'s notes');
  check(/QQadjustnoteQQ/.test(ops) && /QQclosenoteQQ/.test(ops), 'the operator\'s copy keeps them');
  await A(`/users/${P.address}/reopen`, { note: 'end of the export test' });
  // security round 698: a withdrawal a person approved shows that it was approved, not who (name and address) approved it
  const Q = await mk(1);
  await A(`/users/${Q.address}/hold`, { reason: 'export test hold' });
  const qw = await Q.api('/api/withdraw', { lamports: 0.1 * SOL });
  const wid = qw.id || ((await A('/reviews')).withdrawals || []).map((x) => x.id)[0];
  const ap = await A(`/withdrawals/${wid}/approve`, { note: 'export test approve' });
  const qx = JSON.parse((await getRaw(`${srv.url}/api/me/export`, Q.token)).text);
  const hist = (qx.withdrawals[0] || {}).history || [];
  check(!ap.error && hist.some((e) => e.reviewed === true) && !JSON.stringify(qx).includes('ana@') && !JSON.stringify(qx).includes('127.0.0.1'), 'an approved withdrawal says a person approved it, not who or from where: ' + JSON.stringify(hist).slice(0, 160) + ' ' + (ap.error || ''));
  const qo = JSON.parse((await getRaw(`${srv.url}/api/admin/users/${Q.address}/export`, ADM)).text);
  check(JSON.stringify(qo.withdrawals).includes('ana@'), 'the operator\'s copy names who approved it');

  // ---- 4. a big history comes out whole, a page at a time
  await db.query(`insert into ledger (address, delta, kind, ref, balance_after) select $1, 0, 'adjust', 'filler ' || g, $2 from generate_series(1, 1234) g`, [P.address, me.balance]).catch(async (e) => {
    // the ledger may refuse a line that doesn't move a balance: fill with a pair that nets to nothing
    await db.query(`insert into ledger (address, delta, kind, ref, balance_after) select $1, case when g % 2 = 0 then 1 else -1 end, 'adjust', 'filler ' || g, $2 from generate_series(1, 1234) g`, [P.address, me.balance]);
  });
  const nLedger = Number((await db.query('select count(*) from ledger where address = $1', [P.address])).rows[0].count);
  const big = JSON.parse((await getRaw(`${srv.url}/api/admin/users/${P.address}/export`, ADM)).text);
  const ids = new Set(big.ledger.map((l) => l.id));
  check(big.complete === true && big.ledger.length === nLedger && ids.size === nLedger, 'a history past several pages comes out whole, every line once (' + big.ledger.length + ' of ' + nLedger + ')');

  // ---- the limit: three an hour for a player's own copy
  const lim = await bootServer({ RATE_LIMIT: '1', LOG_LEVEL: 'warn' });
  const L = apiClient(lim.url); await L.signIn();
  const tries = [];
  for (let i = 0; i < 4; i++) tries.push((await getRaw(`${lim.url}/api/me/export`, L.token)).status);
  check(tries.join(',') === '200,200,200,429', 'a player\'s own copy is limited to three an hour (' + tries + ')');
  // signing out on every device and in again (a new sign-in version) gives no more (security round 282: it gave three
  // more each time, 29 exports of a long history in one go)
  const kpR = (await import('tweetnacl')).default.sign.keyPair(), RR = apiClient(lim.url); await RR.signIn(kpR);
  const rot = [];
  for (let i = 0; i < 4; i++) {
    rot.push((await getRaw(`${lim.url}/api/me/export`, RR.token)).status);
    await RR.api("/api/auth/signout", { everywhere: true }); await RR.signIn(kpR);
  }
  check(rot.join(',') === '200,200,200,429', 'signing out everywhere and in again between exports still allows three an hour (' + rot + ')');
  await db.end();
} catch (e) {
  console.error(e);
  check(false, 'threw: ' + e.message);
} finally {
  await stopAll();
}
if (failed()) { console.error('export: FAILED'); process.exit(1); }
console.log('export: all checks passed');
