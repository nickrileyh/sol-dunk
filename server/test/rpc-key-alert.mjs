// An RPC provider's key must not reach the alert channel (security round 178). The start asks the RPC node which
// network it is on; when fetch can't use RPC_URL, its error names the whole address, key and all ("... a URL that
// includes credentials: https://user:KEY@...", "Failed to parse URL from ...?api-key=KEY"). Since launch prep round 91
// that warning goes to the alert channel (a Discord or Slack webhook) as well as the log. Now the address in it is cut
// to its host, here and in the log. Since security round 227 an RPC_URL with a password is refused at the start, so the
// alert is checked with a key in the query of an address that doesn't answer.
import http from 'node:http';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { startSvmRpc } from './lib/svm-rpc.mjs';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { noKeys, checkNetwork } from '../lib/chain.mjs';
import { redactor } from '../lib/log.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = 'S3CRETKEY' + 'q'.repeat(12);
const posted = [];
const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { posted.push(b); res.end(); }); });
await new Promise((r) => hook.listen(0, '127.0.0.1', r));
try {
  // the words alone
  check(noKeys('Failed to parse URL from https//rpc.example/?api-key=' + KEY, 'https//rpc.example/?api-key=' + KEY) === 'Failed to parse URL from the RPC address', 'an address fetch couldn\'t read is named only as the RPC address');
  check(noKeys('see https://mainnet.example.com/v2/' + KEY + '?x=1 now') === 'see https://mainnet.example.com now', 'an address with a key in its path or query is cut to its host');
  check(noKeys('fetch failed') === 'fetch failed', 'words without an address are left as they are');
  const w = await checkNetwork({ rpc: 'https://rpc.example/?api-key=' + KEY, network: 'devnet' }, async () => { throw new TypeError('Failed to parse URL from https://rpc.example/?api-key=' + KEY); });
  check(w.warning && !w.warning.includes(KEY) && /rpc\.example/.test(w.warning), 'the network check\'s warning keeps the host and drops the key: ' + w.warning);

  // every log line and alert: the configured addresses are cut to their host, and a password in any address goes
  const red = redactor({ rpc: 'https://main.example/?api-key=' + KEY, rpcBackup: ['https://alt.example/rpc/' + KEY] });
  const said = red('{"err":"fetch https://main.example/?api-key=' + KEY + ' then https://alt.example/rpc/' + KEY + ' and http://u:' + KEY + '@x.example/"}');
  check(!said.includes(KEY) && /main\.example/.test(said) && /alt\.example/.test(said) && /x\.example/.test(said), 'the log keeps each host and drops each key: ' + said);

  // a server whose RPC_URL holds a password doesn't start (security round 227), and says so without the password
  const rpc = await startSvmRpc();
  const u = new URL(rpc.url); u.username = 'acct'; u.password = KEY;
  let refused = '';
  try { const s0 = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: u.href, HOUSE_SECRET: bs58.encode(Keypair.generate().secretKey), COLD_ADDRESS: Keypair.generate().publicKey.toBase58(), WATCH_DEPOSITS: '0' }, { waitMs: 8000 }); s0.kill(); } catch (e) { refused = String(e && e.message || e); }
  check(/can't carry a user name or password/.test(refused) && !refused.includes(KEY), 'an RPC_URL with a password is refused at the start, without the password: ' + refused.replace(KEY, '<KEY>').slice(0, 200));
  // and one whose key is in the query, at an address that doesn't answer
  const srv = await bootServer({ MOCK_CHAIN: '0', NETWORK: 'localnet', RPC_URL: 'http://127.0.0.1:1/?api-key=' + KEY, HOUSE_SECRET: bs58.encode(Keypair.generate().secretKey), COLD_ADDRESS: Keypair.generate().publicKey.toBase58(),
    WATCH_DEPOSITS: '0', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/`, LOG_LEVEL: 'warn' });
  for (let i = 0; i < 50 && !posted.some((b) => /couldn't ask the RPC node/.test(b)); i++) await sleep(100);
  check(posted.some((b) => /couldn't ask the RPC node/.test(b)), 'the start\'s alert still says the network check couldn\'t ask the node');
  check(!posted.some((b) => b.includes(KEY)), 'and no alert holds the key');
  check(!srv.output().includes(KEY), 'nor does the log'); if (srv.output().includes(KEY)) console.log(srv.output().split('\n').filter((l) => l.includes(KEY)).map((l) => l.slice(0, 260).replace(KEY, '<KEY>')).join('\n'));
} catch (e) { check(false, 'error: ' + (e.stack || e)); }
hook.close(); await stopAll();
console.log(failed() ? 'rpc key in alerts: FAILED' : 'rpc key in alerts: all checks passed');
process.exit(failed() ? 1 : 0);
