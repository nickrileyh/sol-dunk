// A stand-in for a connection pooler in transaction mode (PgBouncer pool_mode=transaction, the "pooler" address many
// managed databases hand out), for tests. Clients connect to it as to Postgres; each transaction (or statement outside
// one) runs on whichever of its few real database connections is free next, taken in turn, and goes back to the pool
// at its end. So, as behind a real one, anything tied to a session (an advisory lock, a SET) stays behind on a
// connection that other clients then use. It speaks just enough of the protocol for node-postgres.
import net from 'node:net';
import pg from 'pg';

function frames(onMsg) {
  let buf = Buffer.alloc(0);
  return (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 5) {
      const len = buf.readInt32BE(1);
      if (buf.length < 1 + len) break;
      onMsg(buf.subarray(0, 1 + len)); buf = buf.subarray(1 + len);
    }
  };
}
const msg = (type, body) => { const b = Buffer.alloc(5 + body.length); b.write(type, 0, 'latin1'); b.writeInt32BE(4 + body.length, 1); body.copy(b, 5); return b; };
const cstr = (...s) => Buffer.concat(s.map((x) => Buffer.from(x + '\0')));

export async function txPooler(dbUrl, { size = 3, lifo = false } = {}) {
  // lifo: the connection freed last is handed out first, as PgBouncer does by default (server_round_robin = 0);
  // otherwise they're taken in turn
  const backends = [];
  for (let i = 0; i < size; i++) {
    const c = new pg.Client({ connectionString: dbUrl }); c.on('error', () => {}); await c.connect();
    const sock = c.connection.stream; sock.removeAllListeners('data');
    const b = { c, sock, owner: null };
    sock.on('data', frames((m) => {
      if (b.owner) b.owner.sock.write(m);
      if (m[0] === 0x5a /* Z */ && m[5] === 0x49 /* I: idle, the transaction is over */) release(b);
    }));
    backends.push(b);
  }
  const free = [...backends], waiting = [];
  function release(b) {
    if (b.owner) b.owner.backend = null;
    b.owner = null;
    const next = waiting.shift(); if (next) next(b); else free.push(b);
  }
  function acquire(client) {
    return new Promise((resolve) => {
      const give = (b) => { b.owner = client; client.backend = b; resolve(b); };
      if (free.length) give(lifo ? free.pop() : free.shift()); else waiting.push(give);
    });
  }
  const server = net.createServer((sock) => {
    const client = { sock, backend: null, started: false, queue: Promise.resolve(), pending: [] };
    let head = Buffer.alloc(0);
    const forward = frames((m) => {
      const t = String.fromCharCode(m[0]);
      if (t === 'X') { sock.end(); return; }
      client.pending.push(m);
      if (t === 'Q' || t === 'S') { // a simple query, or the end of an extended one: send it all on a free connection
        const batch = client.pending; client.pending = [];
        client.queue = client.queue.then(async () => { const b = client.backend || await acquire(client); for (const x of batch) b.sock.write(x); });
      }
    });
    sock.on('data', (d) => {
      if (client.started) return forward(d);
      head = Buffer.concat([head, d]);
      if (head.length < 8) return;
      const len = head.readInt32BE(0); if (head.length < len) return;
      const code = head.readInt32BE(4), rest = head.subarray(len); head = Buffer.alloc(0);
      if (code === 80877103) { sock.write('N'); if (rest.length) sock.emit('data', rest); return; } // no TLS here
      client.started = true;
      sock.write(Buffer.concat([msg('R', Buffer.from([0, 0, 0, 0])), msg('S', cstr('client_encoding', 'UTF8')), msg('S', cstr('server_version', '17.0')),
        msg('S', cstr('standard_conforming_strings', 'on')), msg('S', cstr('integer_datetimes', 'on')), msg('K', Buffer.alloc(8)), msg('Z', Buffer.from('I'))]));
      if (rest.length) forward(rest);
    });
    sock.on('error', () => {});
    sock.on('close', () => { client.sock = { write() {} }; if (client.backend) client.backend.sock.write(msg('Q', cstr('rollback'))); }); // freed at its answer
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port, u = new URL(dbUrl);
  return {
    url: `postgres://${u.username}:${u.password}@127.0.0.1:${port}${u.pathname}`,
    async close() { server.close(); for (const b of backends) b.sock.destroy(); }
  };
}
