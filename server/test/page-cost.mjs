// Launch prep round 105: the page is the one thing anyone can ask for without a rate limit, and sending it as text made
// Express turn its 835 KB into bytes and hash them for an ETag on every request (about 4 ms of the server's one thread),
// while a browser without br got it unpacked and Caddy gzipped it again each time. One address asking a few hundred
// times a second held up every player's levels. Each form (plain, gzip, brotli) is now made once with its own ETag.
import fs from 'node:fs'; import zlib from 'node:zlib'; import http from 'node:http';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';

const sv = await bootServer({});
// fetch decodes for us; plain http shows what was sent
const get = (path, headers = {}) => new Promise((ok, no) => {
  http.get(sv.url + path, { headers }, (r) => { const bufs = []; r.on('data', (b) => bufs.push(b)); r.on('end', () => ok({ status: r.statusCode, h: r.headers, body: Buffer.concat(bufs) })); }).on('error', no);
});
const cpu = () => { const f = fs.readFileSync(`/proc/${sv.proc.pid}/stat`, 'utf8').split(') ')[1].split(' '); return (+f[11] + +f[12]) * 10; };
try {
  for (let i = 0; i < 100 && (await get('/', { 'accept-encoding': 'br' })).h['content-encoding'] !== 'br'; i++) await new Promise((r) => setTimeout(r, 100));
  const plain = await get('/', { 'accept-encoding': 'identity' }), gz = await get('/', { 'accept-encoding': 'gzip' }), br = await get('/', { 'accept-encoding': 'br, gzip' });
  check(plain.status === 200 && plain.body.length > 300_000 && !plain.h['content-encoding'], 'the plain page is served (' + plain.body.length + ' bytes)');
  check(gz.h['content-encoding'] === 'gzip' && zlib.gunzipSync(gz.body).equals(plain.body), 'a browser that takes only gzip gets it packed by the server, not by Caddy on every request');
  check(br.h['content-encoding'] === 'br' && zlib.brotliDecompressSync(br.body).equals(plain.body), 'a browser that takes br gets the brotli page');
  const tags = [plain, gz, br].map((r) => r.h.etag);
  check(tags.every((t) => /^"[\w-]+"$/.test(t || '')) && new Set(tags).size === 3, 'each form has its own strong ETag: ' + tags.join(' '));
  check((await get('/', { 'accept-encoding': 'identity' })).h.etag === tags[0], 'and the same one on every request');
  for (const [enc, r] of [['identity', plain], ['gzip', gz], ['br', br]]) {
    const again = await get('/', { 'accept-encoding': enc, 'if-none-match': r.h.etag });
    check(again.status === 304 && again.body.length === 0, 'a returning browser (' + enc + ') gets a 304 with nothing to download');
  }
  check((await get('/', { 'accept-encoding': 'identity', 'if-none-match': tags[2] })).status === 200, 'another form\'s ETag gets the page');
  // what a request costs the server's thread: the page against a small API answer
  const cost = async (path, headers) => { for (let i = 0; i < 20; i++) await get(path, headers); const c0 = cpu(); for (let i = 0; i < 200; i++) await get(path, headers); return (cpu() - c0) / 200; };
  const api = await cost('/api/config', {}), pagePlain = await cost('/', { 'accept-encoding': 'identity' });
  check(pagePlain < api * 3, 'the plain page costs the server less than 3 small API answers: ' + pagePlain.toFixed(2) + ' ms against ' + api.toFixed(2) + ' ms');
} finally { await stopAll(); }
console.log(failed() ? `page cost: ${failed()} check(s) failed` : 'page cost: all checks passed');
process.exit(failed() ? 1 : 0);
