// Launch prep round 104: a client that asks for something and never reads the answer. Node never times out a write, so
// once an answer was bigger than the network would take (the 835 KB page, a few asked for at once on one connection),
// the connection, its socket and the unsent answer stayed on the server for as long as the client liked: a few thousand
// cost nothing to hold open and could run the server out of sockets. The server now closes a connection whose finished
// answer goes unread for REQUEST_TIMEOUT_MS; a client still reading, however slowly, keeps it.
import net from 'node:net'; import fs from 'node:fs';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';

const sv = await bootServer({ REQUEST_TIMEOUT_MS: '3000' });
const port = sv.port, hex = port.toString(16).toUpperCase().padStart(4, '0');
// the server's own end of each open connection: established TCP sockets whose local port is the server's. Both tables:
// where the machine has IPv6 (GitHub's runners do) the server listens on :: and a connection to 127.0.0.1 is listed in
// /proc/net/tcp6 as ::ffff:127.0.0.1, so reading /proc/net/tcp alone counted 0 there (launch prep round 119)
const table = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').slice(1); } catch { return []; } };
const open = () => [...table('/proc/net/tcp'), ...table('/proc/net/tcp6')].filter((l) => { const f = l.trim().split(/\s+/); return f[1] && f[1].endsWith(':' + hex) && f[3] === '01'; }).length;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const page = Buffer.from(await (await fetch(sv.url + '/', { headers: { 'accept-encoding': 'identity' } })).arrayBuffer()).length;
check(page > 300_000, 'the page is served (' + page + ' bytes)');
const ask = 'GET / HTTP/1.1\r\nHost: x\r\naccept-encoding: identity\r\n\r\n'.repeat(12);
try {
  await wait(300);
  const base = open();
  // five clients that ask for the page twelve times over and read none of it
  const stuck = [];
  for (let i = 0; i < 5; i++) { const s = net.connect(port, '127.0.0.1'); s.on('error', () => {}); s.pause(); s.on('connect', () => s.write(ask)); stuck.push(s); }
  // one that reads, a megabyte every half second: about five seconds for all twelve, past the 3 s limit
  let got = 0; const slow = net.connect(port, '127.0.0.1'); slow.on('error', () => {}); slow.pause();
  slow.on('connect', () => slow.write(ask));
  let tick = 0; slow.on('data', (c) => { got += c.length; tick += c.length; if (tick >= 1_000_000) slow.pause(); });
  const reader = setInterval(() => { tick = 0; slow.resume(); }, 500);
  await wait(1500);
  check(open() - base >= 6, 'the unread answers hold their connections at first (' + (open() - base) + ' open)');
  await wait(9000);
  clearInterval(reader);
  const left = open() - base;
  check(left <= 1, 'connections whose answers went unread are closed after REQUEST_TIMEOUT_MS (' + left + ' still open, the slow reader\'s may be one)');
  check(got >= page * 12, 'a client still reading slowly gets all twelve pages (' + got + ' of ' + page * 12 + ' bytes)');
  stuck.forEach((s) => s.destroy()); slow.destroy();
  const after = await fetch(sv.url + '/healthz');
  check(after.status === 200, 'the server answers as before');
} finally { await stopAll(); }
console.log(failed() ? `slow reader: ${failed()} check(s) failed` : 'slow reader: all checks passed');
process.exit(failed() ? 1 : 0);
