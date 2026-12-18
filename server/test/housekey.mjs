// The hot wallet's key at start-up. A damaged key file used to be reported with JSON.parse's own message, which quotes
// the start of the file: part of the secret key went into the logs. A key file the server's user couldn't read (the
// Docker setup runs as uid 1000; a file made by root is mode 600) stopped the server with a bare EACCES. Now: any bad
// key is reported without its contents, an unreadable file says how to fix it, a mainnet key file other users can
// read raises a warning, a key in HOUSE_SECRET is warned about on mainnet, and the server drops HOUSE_SECRET from its
// environment once the key is loaded.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';
import { loadHouseKey } from '../lib/chain.mjs';
import { loadConfig } from '../lib/config.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-key-'));
const alerts = []; const log = { info() {}, warn() {}, error() {}, alert: (k, t) => alerts.push(k + ': ' + t) };
const kp = Keypair.generate(), good = JSON.stringify(Array.from(kp.secretKey));
const MARK = 'K3YM4T3R14L';
const thrown = (f) => { try { f(); return null; } catch (e) { return e; } };
try {
  // a damaged key never shows up in an error
  const damaged = path.join(dir, 'damaged.json');
  fs.writeFileSync(damaged, '[12,34,' + MARK + ',56]', { mode: 0o600 });
  const e1 = thrown(() => loadHouseKey({ houseKeyFile: damaged, network: 'devnet' }, log));
  check(e1 && /doesn't hold a valid Solana secret key/.test(e1.message) && !e1.message.includes(MARK) && !String(e1.stack).includes(MARK), 'a damaged key file is reported without its contents: ' + (e1 && e1.message));
  const short = path.join(dir, 'short.json');
  fs.writeFileSync(short, JSON.stringify(Array.from(kp.secretKey.slice(0, 40))), { mode: 0o600 });
  const e2 = thrown(() => loadHouseKey({ houseKeyFile: short, network: 'devnet' }, log));
  check(e2 && /doesn't hold a valid/.test(e2.message) && !e2.message.includes(String(kp.secretKey[0]) + ',' + String(kp.secretKey[1])), 'so is a key of the wrong length');
  const e3 = thrown(() => loadHouseKey({ houseSecret: 'not base58 0OIl ' + MARK, network: 'devnet' }, log));
  check(e3 && /HOUSE_SECRET doesn't hold a valid/.test(e3.message) && !e3.message.includes(MARK), 'and a bad HOUSE_SECRET');
  // a file the server can't read says what to do (a directory stands in for an unreadable file: the tests may run as root)
  const e4 = thrown(() => loadHouseKey({ houseKeyFile: dir, network: 'devnet' }, log));
  check(e4 && /can't be read \(EISDIR\)/.test(e4.message) && /chown 1000 deploy\/secrets\/house\.json/.test(e4.message), 'a key file that can\'t be read says how to fix it: ' + (e4 && e4.message));
  // a good key loads; on mainnet, one other users can read is warned about
  const open = path.join(dir, 'open.json'); fs.writeFileSync(open, good); fs.chmodSync(open, 0o644);
  check(loadHouseKey({ houseKeyFile: open, network: 'mainnet-beta', mainnet: true }, log).publicKey.equals(kp.publicKey), 'a good key file loads');
  check(alerts.some((a) => /^house-key-mode: .*mode 644\). Make it readable by the server's user alone: chmod 600/.test(a)), 'on mainnet, a key file other users can read is warned about: ' + alerts.join(' | '));
  alerts.length = 0;
  const shut = path.join(dir, 'shut.json'); fs.writeFileSync(shut, good, { mode: 0o600 });
  loadHouseKey({ houseKeyFile: shut, network: 'mainnet-beta', mainnet: true }, log);
  check(alerts.length === 0, 'a mode 600 key file is not');
  // security round 269: a key in HOUSE_SECRET beside a key file used to win quietly, so a replaced key left in .env kept signing
  const eBoth = thrown(() => loadHouseKey({ houseSecret: JSON.stringify(Array.from(Keypair.generate().secretKey)), houseKeyFile: shut, network: 'mainnet-beta', mainnet: true }, log));
  check(eBoth && /HOUSE_SECRET and HOUSE_KEY_FILE are both set/.test(eBoth.message), 'a key in HOUSE_SECRET and a key file together stop the start instead of the environment\'s key winning');
  check(loadHouseKey({ houseKeyFile: shut, network: 'mainnet-beta', mainnet: true }, log).publicKey.equals(kp.publicKey), 'the key file alone still loads');
  // a key in the environment on mainnet is warned about
  const main = { NETWORK: 'mainnet-beta', RPC_URL: 'https://rpc.example.com' };
  check(/HOUSE_SECRET holds the hot wallet key in an environment variable/.test(loadConfig({ ...main, HOUSE_SECRET: 'x' }).warnings.join(' ')) &&
    !/HOUSE_SECRET holds/.test(loadConfig({ ...main, HOUSE_KEY_FILE: '/run/secrets/house_key' }).warnings.join(' ')), 'mainnet warns about a key kept in HOUSE_SECRET, not about a key file');

  // through the server: a damaged key stops it with the plain message and nothing of the key in its output
  const badBoot = await bootServer({ HOUSE_KEY_FILE: damaged }).then(() => null, (e) => e);
  check(badBoot && /doesn't hold a valid Solana secret key/.test(badBoot.message) && !badBoot.message.includes(MARK), 'a server given a damaged key stops, saying so without quoting it: ' + (badBoot ? badBoot.message.slice(-200) : 'it started'));
  // and once it has loaded a key from HOUSE_SECRET, the variable is gone from its environment
  const b58 = (await import('bs58')).default.encode(kp.secretKey);
  const s = await bootServer({ HOUSE_SECRET: b58, ADMIN_TOKEN: 'a'.repeat(40) });
  const cfgOut = await fetch(s.url + '/api/config').then((r) => r.text());
  check(!cfgOut.includes(b58) && !s.output().includes(b58), 'the key appears in no answer and no log line');
  s.kill();
} catch (e) { console.log('  FAIL', e.stack || e); process.exitCode = 1; }
fs.rmSync(dir, { recursive: true, force: true });
await stopAll();
if (failed() || process.exitCode) { console.log(`house key: ${failed()} check(s) failed`); process.exitCode = 1; } else console.log('house key: all checks passed');
