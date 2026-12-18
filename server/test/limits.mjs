// Every service in the bundled kit has a cap on memory, and the database has room for its shared memory
// (launch prep round 116). The kit capped processes (round 98) but not memory: the app container could take the
// whole host (on a 16 GB test host Node's own heap limit came out at 4.3 GB, and the container held 3 GB without
// complaint), so a leak or a runaway request in the server, or a huge query in the database, would starve the other
// services until the kernel's out-of-memory killer picked a victim, often Postgres, the biggest process, mid-write.
// With the caps a 3 GB allocation in the app container was killed alone (exit 137) while the database, Caddy and
// the server itself stayed up, and Node sizes its heap to the cap (549 MB under 1 GB). Docker also gives every
// container a 64 MB /dev/shm, which Postgres's parallel queries use: a report with a raised work_mem failed there
// with "could not resize shared memory segment", so the database gets 256 MB.
// No Docker needed: the kit's files are read directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, failed } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const deploy = path.join(root, 'deploy');
const strip = (s) => s.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
const compose = strip(fs.readFileSync(path.join(deploy, 'docker-compose.yml'), 'utf8'));
const env = fs.readFileSync(path.join(deploy, '.env.example'), 'utf8');
const launch = fs.readFileSync(path.join(root, 'docs', 'LAUNCH.md'), 'utf8');

// the services: block, split into one block per service (two-space keys under it)
const sv = compose.slice(compose.search(/^services:\s*$/m));
const nl = sv.indexOf('\n') + 1, end = sv.slice(nl).search(/^\S/m);
const body = end < 0 ? sv : sv.slice(0, nl + end);
const services = {};
let cur = null;
for (const line of body.split('\n').slice(1)) {
  const m = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
  if (m) { cur = m[1]; services[cur] = ''; } else if (cur) services[cur] += line + '\n';
}
const names = Object.keys(services);
check(['db', 'app', 'backup', 'caddy'].every((n) => names.includes(n)), 'the kit has its four services: ' + names.join(', '));

const MB = 1024 * 1024;
const bytes = (s) => {
  const m = String(s).trim().match(/^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i);
  if (!m) return NaN;
  return Math.round(Number(m[1]) * { '': 1, k: 1024, m: MB, g: 1024 * MB }[m[2].toLowerCase()]);
};
// a value may be a setting with a default, ${NAME:-1g}: the default is what runs when .env doesn't set it
const value = (txt, key) => {
  const m = txt.match(new RegExp('^\\s+' + key + ':\\s*["\']?([^"\'\\n#]+?)["\']?\\s*$', 'm'));
  if (!m) return null;
  const v = m[1].match(/^\$\{([A-Z0-9_]+):-([^}]+)\}$/);
  return v ? { name: v[1], def: v[2], b: bytes(v[2]) } : { name: null, def: m[1], b: bytes(m[1]) };
};

let total = 0;
for (const n of names) {
  const lim = value(services[n], 'mem_limit') || value(services[n], 'memory');
  check(!!lim, n + ' has a cap on memory (mem_limit)');
  if (!lim) continue;
  check(lim.b >= 128 * MB, n + "'s memory cap is a real size, at least 128 MB: " + lim.def);
  check(!!lim.name, n + "'s memory cap is a setting the operator can size to the server: " + lim.def);
  if (lim.name) check(new RegExp('^#?\\s*' + lim.name + '=', 'm').test(env), 'deploy/.env.example lists ' + lim.name);
  if (lim.name) check(launch.includes(lim.name), 'docs/LAUNCH.md says how to size ' + lim.name);
  total += lim.b || 0;
}
// out of the box the caps together leave room on a 4 GB server for the host itself
check(total > 0 && total <= 3.5 * 1024 * MB, 'the default caps add up to at most 3.5 GB: ' + (total / MB) + ' MB');
// the app may not be given more than the database: a leak there should never be able to crowd out the ledger
const app = value(services.app || '', 'mem_limit'), db = value(services.db || '', 'mem_limit');
check(!!(app && db) && app.b <= db.b, "the app's default cap is no bigger than the database's");

// Postgres's parallel workers share memory through /dev/shm, 64 MB by default in a container
const shm = value(services.db || '', 'shm_size');
check(!!shm && shm.b >= 256 * MB, 'the database has at least 256 MB of shared memory (shm_size): ' + (shm ? shm.def : 'none'));
check(!!shm && !!db && shm.b < db.b, "the database's shared memory fits inside its cap (it counts against it)");

if (failed()) { console.log('limits: ' + failed() + ' FAILED'); process.exit(1); }
console.log('limits: all checks passed');
