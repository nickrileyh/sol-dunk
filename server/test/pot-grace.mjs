// The daily pot closes 30 seconds after its day ends (0975c01). These checks hold the other side of that grace: a
// try started in the grace goes into the new day's pot, yesterday's pot isn't settled before the grace is over, and
// a try handed in after the pot has settled counts for nothing and isn't in its results.
import { bootServer, clearOfMidnight, apiClient, stopAll, check, failed } from './lib/harness.mjs';

const SOL = 1e9;

(async () => {
  const s = await bootServer({ POT_THEME: 'doors' }); await clearOfMidnight(s.url);
  const A = apiClient(s.url), B = apiClient(s.url);
  await A.signIn(); await B.signIn();
  await A.api('/api/dev/faucet', { lamports: 1 * SOL }); await B.api('/api/dev/faucet', { lamports: 1 * SOL });

  const p0 = await A.api('/api/pot');
  const a1 = await A.api('/api/pot/start', {});
  const fa = await A.api('/api/pot/finish', { runId: a1.runId, taps: [0, 40, 80] });
  check(fa.improved === true, `A's try counts on the day ${JSON.stringify({ improved: fa.improved, error: fa.error })}`);
  const b1 = await B.api('/api/pot/start', {}); // B starts before the end of the day and hands in much later

  // 5 s after midnight: in the grace
  await A.api('/api/dev/pot/advance', { ms: p0.closesAt - Date.now() + 5000 });
  const g = await A.api('/api/pot');
  check(g.key && g.key !== p0.key, `in the grace the pot on show is the new day's ${JSON.stringify({ now: g.key, was: p0.key })}`);
  check(!g.last || g.last.key !== p0.key, `yesterday's pot isn't settled before the grace is over ${JSON.stringify(g.last && { key: g.last.key })}`);
  const a2 = await A.api('/api/pot/start', {});
  check(a2.runId && a2.pot && a2.pot.key === g.key, `a try started in the grace goes into the new day's pot ${JSON.stringify({ key: a2.pot && a2.pot.key, error: a2.error })}`);
  await A.api('/api/pot/finish', { runId: a2.runId, taps: [0] });

  // 45 s after midnight: past the grace, so yesterday's pot is settled
  await A.api('/api/dev/pot/advance', { ms: 40_000 });
  const L = (await A.api('/api/pot')).last;
  check(L && L.key === p0.key, `yesterday's pot is settled once the grace is over ${JSON.stringify(L && { key: L.key })}`);
  check(L && L.me && L.me.place === 1, `A's try from the day is in it ${JSON.stringify(L && L.me)}`);

  const fb = await B.api('/api/pot/finish', { runId: b1.runId, taps: [0, 40, 80, 120] });
  check(fb.error || fb.late === true || fb.improved === false, `B's try handed in after the pot settled counts for nothing ${JSON.stringify({ late: fb.late, improved: fb.improved, error: fb.error })}`);
  const L2 = (await B.api('/api/pot')).last;
  check(L2 && L2.key === p0.key && !(L2.me && L2.me.won > 0), `B wins nothing from yesterday's pot ${JSON.stringify(L2 && L2.me)}`);
  check(L2 && L2.results.length === 1, `yesterday's results list A alone ${JSON.stringify(L2 && L2.results.map((r) => r.place))}`);

  await stopAll();
  console.log(failed() ? `${failed()} check(s) failed` : 'pot grace: all checks passed');
  process.exitCode = failed() ? 1 : 0;
})().catch(async (e) => { console.error(e); await stopAll(); process.exitCode = 1; });
