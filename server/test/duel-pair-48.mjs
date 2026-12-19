// The duel pair check's same-network rule (two duels with money moved hold the account ahead) compares the network
// each flight came from. An IPv4 address or an IPv6 /64 is one network, so two accounts on one free IPv6 tunnel (a /48
// is 65,536 /64s) never counted as one (security round 594). Duels keep the /48 too (round 635): two accounts on
// different /64s of one /48 are held after two dumped duels, as on one network; a pair on two /48s is not.
import { createRequire } from 'node:module';
import { bootServer, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const require = createRequire(import.meta.url);
const E = require('../../src/engine.cjs');
const B = require('../../src/bot.cjs');
const DU = require('../../src/duel.cjs');
const SOL = 1e9;
const fly = (seed, salt) => {
  const st = E.createState(DU.generate(seed)), bot = B.createBot('pro', E.makeRng(salt)), taps = [0];
  let tap = true;
  while (!st.done) { E.step(st, tap); tap = B.decide(bot, st); if (tap && !st.done) taps.push(st.tick); }
  return taps;
};
let salt = 0;
async function dumped(mark, rival) {
  const m = await mark.api('/api/duel/start', { clientSeed: 'pair48mark' + (++salt), stakeLamports: SOL });
  if (!m.runId) return 'mark ' + m.error;
  await mark.api('/api/duel/finish', { runId: m.runId, taps: [0] });
  const r = await rival.api('/api/duel/start', { clientSeed: 'pair48rival' + salt, stakeLamports: SOL });
  if (!r.runId || !r.rival) return 'rival ' + (r.error || 'got no mark');
  const f = await rival.api('/api/duel/finish', { runId: r.runId, taps: fly(r.seed, 'r' + salt) });
  return f.status;
}
try {
  const srv = await bootServer({ TRUST_PROXY: '1', DUEL_FANIN_LAMPORTS: String(1000 * SOL), LOG_LEVEL: 'warn' });
  const mk = async (ip) => {
    const c = apiClient(srv.url), api = c.api, h = { 'x-forwarded-for': ip };
    c.api = (p, b) => api(p, b, h);
    await c.signIn(); await c.api('/api/dev/faucet', { lamports: 10 * SOL });
    return c;
  };
  // one /48 (2606:4700:10::/48), two /64s
  const S = await mk('2606:4700:10:1::5'), R = await mk('2606:4700:10:2::5');
  check(await dumped(S, R) === 'won', 'the first dumped duel pays the partner');
  check((await R.api('/api/me')).hold === false, 'one duel alone holds nothing');
  check(await dumped(S, R) === 'won', 'the second dumped duel pays too');
  check((await R.api('/api/me')).hold === true, 'two duels from different /64s of one IPv6 /48 with money moved: the account ahead is held');
  // two /48s: two duels are under DUEL_PAIR_MIN, so nothing yet
  const S2 = await mk('2606:4700:20:1::5'), R2 = await mk('2a00:1450:4001:1::5');
  check(await dumped(S2, R2) === 'won' && await dumped(S2, R2) === 'won', 'a pair on two /48s duels twice');
  check((await R2.api('/api/me')).hold === false, 'and isn\'t taken for one network');
} finally {
  await stopAll();
}
if (failed()) { console.error('duel pair /48: FAILED'); process.exit(1); }
console.log('duel pair /48: all checks passed');
process.exit(0);
