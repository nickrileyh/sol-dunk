// A TCP gate between the server and Postgres, to play out what a managed database's failover or maintenance restart
// does to the server's connections: 'open' passes bytes both ways; 'hang' keeps every socket open but passes nothing
// (the old primary's address gone silent, no reset; a socket that hung stays dead, as after a failover); 'reset' cuts
// every connection and takes new ones again; 'refuse' cuts them and turns new ones away (the database restarting).
// arm('after' | 'before', mark): the next COMMIT on a connection whose transaction sent text containing mark is cut
// after the database got it (it committed, the answer is lost) or before (it never arrived).
import net from 'node:net';

const COMMIT = Buffer.from('commit\0');
export async function dbGate(target) {
  const t = new URL(target);
  const pairs = new Set();
  let mode = 'open', armed = null;
  const cut = (p) => { pairs.delete(p); p.a.destroy(); p.b.destroy(); };
  const srv = net.createServer((a) => {
    if (mode === 'refuse') return a.destroy();
    const b = net.connect(Number(t.port), t.hostname);
    const p = { a, b, hung: mode === 'hang', mark: false, cutNext: false };
    pairs.add(p);
    a.on('error', () => cut(p)); b.on('error', () => cut(p)); a.on('close', () => cut(p)); b.on('close', () => cut(p));
    a.on('data', (d) => {
      if (p.hung) return;
      if (armed && d.includes(armed.mark)) p.mark = true;
      if (d[0] === 0x51 && d.includes(COMMIT)) {
        if (armed && p.mark) {
          const k = armed.kind; armed.hit = true; armed = null;
          if (k === 'before') return cut(p);
          p.cutNext = true;
        }
        p.mark = false;
      }
      b.write(d);
    });
    b.on('data', (d) => { if (p.hung) return; if (p.cutNext) return cut(p); a.write(d); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = new URL(target); url.host = '127.0.0.1:' + srv.address().port;
  return {
    url: url.toString(),
    get open() { return pairs.size; },
    set(m) {
      mode = m;
      if (m === 'hang') for (const p of pairs) p.hung = true;
      if (m === 'reset' || m === 'refuse') for (const p of [...pairs]) cut(p);
      if (m === 'reset') mode = 'open';
    },
    arm(kind, mark) { armed = { kind, mark: Buffer.from(mark), hit: false }; return armed; },
    close: () => { for (const p of [...pairs]) cut(p); srv.close(); }
  };
}
