// Security round 229 (main), checked against the launch branch's own loadHouseKey: a house key with one mistake in it
// (a stray character, a trailing comma, a byte short, a base58 typo) must be refused without any of the key in the
// message, its stack or its cause, from HOUSE_SECRET and from HOUSE_KEY_FILE, and a server started with one stops
// without printing it. Launch already reworded these errors (test/housekey.mjs); this adds main's five kinds of typo.
import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os';
import bs58 from 'bs58';
import { Keypair } from '@solana/web3.js';
import { loadHouseKey } from '../lib/chain.mjs';
import { bootServer, stopAll, check, failed } from './lib/harness.mjs';

const kp = Keypair.generate(), arr = Array.from(kp.secretKey), b58 = bs58.encode(kp.secretKey);
const bad = { typo: '[' + arr.slice(0, 40).join(',') + ',x,' + arr.slice(40).join(',') + ']', trailing: '[' + arr.join(',') + ',]',
  short: '[' + arr.slice(0, 63).join(',') + ']', b58typo: b58.slice(0, 40) + '0' + b58.slice(41), b58short: b58.slice(0, 80) };
const shows = (msg) => { for (let i = 0; i + 3 <= arr.length; i++) if (msg.includes(arr.slice(i, i + 3).join(','))) return true;
  for (let i = 0; i + 8 <= b58.length; i++) if (msg.includes(b58.slice(i, i + 8))) return true; return false; };
const keyFile = path.join(os.tmpdir(), 'sd-launch-r229-' + process.pid + '.json');
try {
  for (const [k, v] of Object.entries(bad)) {
    let e1 = null, e2 = null;
    try { loadHouseKey({ houseSecret: v }, null); } catch (e) { e1 = e; }
    fs.writeFileSync(keyFile, v, { mode: 0o600 }); try { loadHouseKey({ houseKeyFile: keyFile }, null); } catch (e) { e2 = e; }
    check(e1 && e2 && /^HOUSE_SECRET doesn't hold a valid/.test(e1.message) && /^HOUSE_KEY_FILE .* doesn't hold a valid/.test(e2.message)
      && !shows(String(e1.stack) + String(e2.stack)) && !e1.cause && !e2.cause, 'a house key with a mistake (' + k + ') is refused without showing any of it');
  }
  check(loadHouseKey({ houseSecret: JSON.stringify(arr) }, null).publicKey.equals(kp.publicKey) && loadHouseKey({ houseSecret: '  ' + b58 + '\n' }, null).publicKey.equals(kp.publicKey), 'a good house key still loads, either way it is written');
  let eMissing = null; try { loadHouseKey({ houseKeyFile: '/nonexistent/sd-house.json' }, null); } catch (e) { eMissing = e; }
  check(eMissing && /HOUSE_KEY_FILE .* can't be read \(ENOENT\)/.test(eMissing.message), 'a missing key file says so');
  let out = '', started = false;
  try { const sv = await bootServer({ HOUSE_SECRET: bad.b58typo }); started = true; out = sv.output(); sv.kill(); } catch (e) { out = String(e && e.message); }
  check(!started && /HOUSE_SECRET doesn't hold a valid/.test(out) && !shows(out), 'a server started with a mistyped key stops without printing it: ' + (shows(out) ? 'KEY SHOWN' : (out.split('\n').find((l) => /HOUSE_SECRET|Error/.test(l)) || '').slice(0, 200)));
} finally { fs.rmSync(keyFile, { force: true }); await stopAll(); }
console.log(failed() ? `house key typos: ${failed()} check(s) failed` : 'house key typos: all checks passed');
process.exit(failed() ? 1 : 0);
