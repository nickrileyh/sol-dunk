// security round 442: keygen writes a new key file only, never through a link at that name (a dangling symlink passed
// its exists check and the key was written wherever the link pointed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { check, failed } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), keygen = path.join(here, '../scripts/keygen.mjs');
const run = (f) => { try { return { code: 0, out: execFileSync(process.execPath, [keygen, f], { stdio: 'pipe' }).toString() }; } catch (e) { return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') }; } };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygen-'));
const ok = run(path.join(dir, 'house.json'));
const mode = fs.statSync(path.join(dir, 'house.json')).mode & 0o777;
check(ok.code === 0 && /hot wallet/.test(ok.out) && mode === 0o600, 'a new key file is made, owner-only: ' + mode.toString(8));
check(run(path.join(dir, 'house.json')).code === 1, 'an existing key file is never overwritten');
fs.mkdirSync(path.join(dir, 'elsewhere'));
fs.symlinkSync(path.join(dir, 'elsewhere', 'key.json'), path.join(dir, 'link.json'));
const viaLink = run(path.join(dir, 'link.json'));
check(viaLink.code === 1 && !fs.existsSync(path.join(dir, 'elsewhere', 'key.json')), 'a dangling link at that name is refused and nothing is written where it points: ' + viaLink.out.trim().split('\n')[0]);
fs.rmSync(dir, { recursive: true, force: true });
console.log(failed() ? `keygen: ${failed()} check(s) failed` : 'keygen: all checks passed');
process.exit(failed() ? 1 : 0);
