// A stake handed back because the game was updated mid-play (refundRun) was never at risk, so it isn't play. Security
// round 309: such a refund left the bet in u.wagered (the trophy SOL base and the new-account sum), and a special's entry
// kept the rakeback volume and mission play it got when paid; a refunded regular run also booked its bet as a payout
// against the player's run losses, cutting their rakeback. Anyone with stakes open across an update got all that free.
// Round 311: a pot attempt refunded the same way kept its mission play and rakeback volume too.
import pg from 'pg';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';
const SOL = 1e9, OLD = '0ld0ld0ld0ld';
const srv = await bootServer({ SPECIAL_UNLOCK_LAMPORTS: '10000000', POT_ENTRY_LAMPORTS: '50000000', LOG_LEVEL: 'error' });
const db = new pg.Client({ connectionString: srv.dbUrl }); db.on('error', () => {}); await db.connect();
const age = (id) => db.query(`update runs set doc = jsonb_set(doc, '{rules}', '"${OLD}"') where id = $1`, [id]);
const P = apiClient(srv.url); P.address = (await P.signIn()).address; await P.api('/api/dev/faucet', { lamports: 3 * SOL });
const ud = async () => (await db.query('select doc, balance from users where address=$1', [P.address])).rows[0];
const view = (r) => { const d = r.doc; return { bal: Number(r.balance), wagered: d.wagered, cp1: d.cp1 || 0, trBase: (d.wagered || 0) - (d.cp1 || 0), young: (d.wagered || 0) - ((d.sharp && d.sharp.pb) || 0) - (d.cp1 || 0), dp: d.ms && d.ms.dp, vol: d.rb && d.rb.v, w: JSON.stringify(d.rb && d.rb.w) }; };
try {
  // open the specials honestly, at a stake that needs 0.5 SOL of regular play (one lost run)
  const u0 = await P.api('/api/run/start', { difficulty: 0, lamports: 500_000_000, clientSeed: 'unlock1' });
  await P.api('/api/run/level', { runId: u0.runId, level: 1, taps: [0] });
  const v0 = view(await ud()); 
  const BET = 100_000_000, N = 5;
  for (let i = 0; i < N; i++) {
    const s = await P.api('/api/run/start', { difficulty: 0, lamports: BET, clientSeed: 'stale' + i });
    check(s.status === 200, 'run starts: ' + s.error);
    await age(s.runId);
    const l = await P.api('/api/run/level', { runId: s.runId, level: 1, taps: [0] });
    check(l.status === 400 && /bet was returned/.test(l.error || ''), 'the run is refunded: ' + l.error);
  }
  const v1 = view(await ud());
  let sp = 0;
  for (let i = 0; i < N; i++) {
    const s = await P.api('/api/special/start', { clientSeed: 'stalesp' + i, slot: 0 });
    check(s.status === 200, 'special starts: ' + s.error);
    sp = s.feeLamports || sp; await age(s.runId);
    const f = await P.api('/api/special/finish', { runId: s.runId, taps: [0] });
    check(f.status === 400 && /entry was returned/.test(f.error || ''), 'the attempt is refunded: ' + f.error);
  }
  const v2 = view(await ud());
  for (let i = 0; i < 3; i++) {
    const s = await P.api('/api/pot/start', {});
    check(s.status === 200, 'pot attempt starts: ' + s.error);
    await age(s.runId);
    const f = await P.api('/api/pot/finish', { runId: s.runId, taps: [0] });
    check(f.status === 400 && /entry was returned/.test(f.error || ''), 'the pot attempt is refunded: ' + f.error);
  }
  const v3 = view(await ud());
  check(v3.bal === v2.bal, 'pot entries came back whole');
  check(v3.dp === v2.dp, 'refunded pot attempts earn no mission play: +' + (v3.dp - v2.dp));
  check(v3.vol === v2.vol && v3.w === v2.w, 'nor rakeback volume, and its loss record is unchanged: ' + v2.w + ' -> ' + v3.w);
  check(v1.bal === v0.bal && v2.bal === v1.bal, 'every stake came back whole');
  check(v1.trBase === v0.trBase, 'refunded runs leave the trophy SOL base alone: +' + (v1.trBase - v0.trBase));
  check(v1.young === v0.young, 'refunded runs don\'t work off the new-account limit: +' + (v1.young - v0.young));
  check(v2.trBase === v1.trBase && v2.young === v1.young, 'refunded specials leave both alone: +' + (v2.trBase - v1.trBase));
  check(v1.w === v0.w, 'refunded runs leave rakeback\'s loss record alone: ' + v0.w + ' -> ' + v1.w);
  check(v2.w === v1.w, 'refunded specials too: ' + v1.w + ' -> ' + v2.w);
  check(v2.dp === v1.dp, 'refunded specials earn no mission play: +' + (v2.dp - v1.dp));
  check(v2.vol === v1.vol, 'refunded specials earn no rakeback volume: +' + (v2.vol - v1.vol));
} catch (e) { check(false, 'threw ' + (e.stack || e)); }
await db.end(); srv.kill(); await stopAll();
if (failed()) { console.log(`stale-refund-play: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('stale-refund-play: all checks passed');
