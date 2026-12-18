// Security round 401: with Sentry on (optional: @sentry/node and SENTRY_DSN), an event from a failed request carried the
// player's sign-in token, cookies and the whole request body (checked against @sentry/node 8 with the game's own init).
// The event and its breadcrumbs are now cut down to the method and path, and outgoing requests to their host.
import { sentryScrub, sentryCrumb } from '../lib/log.mjs';
import { check, failed } from './lib/harness.mjs';
const TOK = 'tok' + Math.random(), KEY = 'key' + Math.random(), SIG = 'sig' + Math.random();
const ev = sentryScrub({
  exception: { values: [{ type: 'Error', value: 'boom' }] },
  request: { method: 'POST', url: 'https://game.example/api/withdraw?x=' + KEY, query_string: 'x=' + KEY, cookies: { sid: TOK }, data: JSON.stringify({ signature: SIG }),
    headers: { authorization: 'Bearer ' + TOK, cookie: 'sid=' + TOK, 'x-origin-secret': KEY, 'user-agent': 'x' } },
  user: { ip_address: '203.0.113.9' },
  contexts: { trace: { data: { 'http.url': 'https://rpc.example/?api-key=' + KEY, 'http.query': 'api-key=' + KEY, 'http.method': 'POST' } } },
  breadcrumbs: [{ category: 'http', data: { url: 'https://rpc.example/v1/' + KEY + '?api-key=' + KEY, method: 'POST', status_code: 200 } }, { category: 'console', message: 'calling https://rpc.example/?api-key=' + KEY }]
});
const all = JSON.stringify(ev);
check(!all.includes(TOK), 'no sign-in token or cookie in a Sentry event');
check(!all.includes(KEY), 'no query string, origin secret or RPC key in a Sentry event or its breadcrumbs');
check(!all.includes(SIG), 'no request body in a Sentry event');
check(!all.includes('203.0.113.9'), 'no player address in a Sentry event');
check(ev.request.method === 'POST' && ev.request.url === 'https://game.example/api/withdraw', 'the method and path stay: ' + JSON.stringify(ev.request));
check(ev.breadcrumbs[0].data.host === 'rpc.example' && ev.breadcrumbs[0].data.method === 'POST' && ev.breadcrumbs[0].data.status_code === 200, 'an outgoing request keeps its host, method and status: ' + JSON.stringify(ev.breadcrumbs[0]));
check(ev.exception.values[0].value === 'boom', 'the error itself stays');
check(sentryCrumb(null) === null, 'an empty breadcrumb passes');
console.log(failed() ? `sentry scrub: ${failed()} check(s) failed` : 'sentry scrub: all checks passed');
process.exit(failed() ? 1 : 0);
