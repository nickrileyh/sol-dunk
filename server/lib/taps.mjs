// A flight's taps, kept so the operator can replay any run, attempt or duel later (a complaint, a licence audit):
// the tick of each tap, delta-encoded in base 36 ("0.f.7.k...": first tick, then the gap to each next one). About a
// third of the size of the plain list; a level of a few dozen taps is a hundred bytes or so.
export function packTaps(taps) {
  let prev = 0;
  return taps.map((t, i) => { const d = i ? t - prev : t; prev = t; return d.toString(36); }).join('.');
}
export function unpackTaps(s) {
  if (!s) return [];
  let acc = 0;
  return s.split('.').map((d, i) => (acc = i ? acc + parseInt(d, 36) : parseInt(d, 36)));
}
