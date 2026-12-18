// Who can reach whom in the bundled docker-compose (launch prep round 111). Every service used to share one network:
// Caddy, the one service the internet talks to, could open a connection to Postgres (and to the backup service), and
// the database could reach the internet, so a query that got to run a program on it could send what it read anywhere.
// Run here on a test chain, from inside the Caddy container `nc -z db 5432` connected and from the database a
// connection to 1.1.1.1:443 went out. Now the kit has three networks: edge (Caddy and the app, with a way out), data
// (the database, the app and the backups, internal: no way out) and offsite (the backup service's way out for its copy
// command); and Caddy runs with only the capability to bind 80 and 443, no way up through setuid, and a read-only
// filesystem. Round 112: the database and backup services too run with no spare capability and no-new-privileges.
// Security round 285: and no service is privileged, shares a host namespace, or reaches Docker's socket or host devices.
// No Docker needed: the kit's file is read directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, failed } from './lib/harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const deploy = path.join(here, '..', '..', 'deploy');
const compose = fs.readFileSync(path.join(deploy, 'docker-compose.yml'), 'utf8');
const lines = compose.split('\n');

// the block under a key at a given indent: "  name:" under services, "  edge:" under networks
function block(start, indent) {
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (l.search(/\S/) <= indent) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}
function topLevel(key) {
  const at = lines.findIndex((l) => l === `${key}:`);
  return at < 0 ? null : block(at, 0);
}
function children(key) {
  const top = topLevel(key); if (!top) return {};
  const out = {}, start = lines.indexOf(`${key}:`);
  const n = top.split('\n').length;
  for (let i = start + 1; i < start + n; i++) {
    const m = /^ {2}([A-Za-z0-9_-]+):/.exec(lines[i]);
    if (m) out[m[1]] = block(i, 2);
  }
  return out;
}
const services = children('services');
const nets = children('networks');
// a service's networks: "networks: [a, b]" or a list under networks:; none means Docker's one shared default network
function netsOf(svc) {
  const s = services[svc] || '';
  const inline = /^ {4}networks: \[([^\]]*)\]/m.exec(s);
  if (inline) return inline[1].split(',').map((x) => x.trim()).filter(Boolean);
  const at = s.split('\n').findIndex((l) => /^ {4}networks:\s*$/.test(l));
  if (at < 0) return ['default'];
  const out = [];
  for (const l of s.split('\n').slice(at + 1)) { const m = /^ {6}(?:- )?([A-Za-z0-9_-]+)/.exec(l); if (!m) break; out.push(m[1]); }
  return out;
}
const internal = (n) => n !== 'default' && /^\s+internal: true/m.test(nets[n] || '');
const shares = (a, b) => netsOf(a).some((n) => netsOf(b).includes(n));

for (const s of ['db', 'app', 'backup', 'caddy']) check(services[s], `the kit has the ${s} service`);
for (const s of Object.keys(services)) for (const n of netsOf(s)) check(n === 'default' || nets[n] !== undefined, `${s}'s network ${n} is declared`);

// the internet-facing proxy reaches the app and nothing that holds the money's records
check(shares('caddy', 'app'), 'Caddy reaches the app');
check(!shares('caddy', 'db'), 'Caddy shares no network with the database (it could connect to Postgres before)');
check(!shares('caddy', 'backup'), 'nor with the backup service (which holds the superuser\'s password)');
// the database: reached by the app and the backups, reaching nothing outside
check(shares('app', 'db') && shares('backup', 'db'), 'the app and the backup service reach the database');
check(netsOf('db').every(internal), 'every network the database is on is internal: it has no way out (it reached 1.1.1.1 before): ' + netsOf('db').join(', '));
// the ones that need a way out keep one
check(netsOf('app').some((n) => !internal(n)), 'the app keeps a way out (RPC providers, the alert webhook)');
check(netsOf('backup').some((n) => !internal(n)), 'the backup service keeps a way out (its copy command)');
check(netsOf('caddy').some((n) => !internal(n)), 'Caddy keeps a way out (its certificates)');
// nothing publishes the database's port to the host
check(!/^\s+ports:/m.test(services.db || '') && !/5432:5432/.test(compose), 'the database publishes no port');

// Caddy, the internet-facing process, with the least it needs
const c = services.caddy || '';
check(/^\s+cap_drop: \[ALL\]$/m.test(c), 'Caddy drops every Linux capability');
check(/^\s+cap_add: \[NET_BIND_SERVICE\]$/m.test(c), 'but binding ports 80 and 443');
check(/^\s+security_opt: \["no-new-privileges:true"\]$/m.test(c), 'with no way up through a setuid program');
check(/^\s+read_only: true$/m.test(c), 'and a read-only filesystem');
check(/caddy_data:\/data/.test(c) && /caddy_config:\/config/.test(c) && /^\s+- \/tmp(:|$)/m.test(c), 'keeping its certificates, its config and /tmp writable');
const caddyfile = fs.readFileSync(path.join(deploy, 'Caddyfile'), 'utf8');
check(/^\s*skip_install_trust\s*$/m.test(caddyfile), 'and not trying to write its own test CA into the read-only trust store');

// every service, not just the app and Caddy (round 112): the database's start-up keeps the five capabilities it needs to set
// up its data folder as root and step down to postgres, and nothing else; the backup service needs none. Before, both ran
// with Docker's default set and could gain more through the setuid programs in the postgres image (su, mount, passwd...).
for (const s of Object.keys(services)) {
  check(/^\s+cap_drop: \[ALL\]$/m.test(services[s]), `${s} drops every Linux capability`);
  check(/^\s+security_opt: \["no-new-privileges:true"\]$/m.test(services[s]), `${s} has no way up through a setuid program`);
}
const added = (s) => { const m = /^\s+cap_add: \[([^\]]*)\]/m.exec(services[s] || ''); return m ? m[1].split(',').map((x) => x.trim()).sort().join(',') : ''; };
check(added('db') === 'CHOWN,DAC_OVERRIDE,FOWNER,SETGID,SETUID', 'the database keeps only what its start-up needs: ' + added('db'));
check(added('backup') === '' && added('app') === '', 'the backup service and the app add none back');
check(added('caddy') === 'NET_BIND_SERVICE', 'Caddy adds back only binding ports 80 and 443');

// Round 113: every service has a read-only filesystem (the database and backups wrote anywhere in their images before,
// so a program that got to run there could change psql, the start-up scripts or the shared libraries and stay on after a
// restart) and a cap on processes (none had one: a fork loop in any of them could starve the others and the host).
const tmpfsOf = (s) => { const t = services[s] || ''; const at = t.split('\n').findIndex((l) => /^ {4}tmpfs:\s*$/.test(l)); if (at < 0) return [];
  const out = []; for (const l of t.split('\n').slice(at + 1)) { const m = /^ {6}- ([^:\s]+)/.exec(l); if (!m) break; out.push(m[1]); } return out; };
const pidsOf = (s) => { const m = /^ {4}pids_limit: (\d+)\s*$/m.exec(services[s] || ''); return m ? Number(m[1]) : 0; };
for (const s of Object.keys(services)) {
  check(/^ {4}read_only: true$/m.test(services[s]), `${s} has a read-only filesystem`);
  check(pidsOf(s) > 0 && pidsOf(s) <= 1024, `${s} has a cap on processes: ${pidsOf(s) || 'none'}`);
  check(tmpfsOf(s).includes('/tmp'), `${s} keeps /tmp writable (in memory): ${tmpfsOf(s).join(', ') || 'none'}`);
}
// security round 292: restore.sh copies the whole backup first, and in the backup service's 64 MB /tmp a backup past
// about 150,000 runs didn't fit, so a restore failed when it was needed. Its copy goes to a volume on disk instead
{
  const b = services.backup || '';
  const work = (/^ {6}RESTORE_WORK: (\S+)/m.exec(b) || [])[1];
  check(!!work && !tmpfsOf('backup').includes(work) && !/^\/tmp(\/|$)/.test(work), 'the backup service gives restore.sh a work folder that isn\'t in memory: ' + (work || 'none'));
  const vol = (new RegExp('^ {6}- ([A-Za-z0-9_-]+):' + (work || '#none#').replace(/[/]/g, '\\/') + '\\s*$', 'm').exec(b) || [])[1];
  check(!!vol && new RegExp('^ {2}' + vol + ':', 'm').test(compose.split(/^volumes:/m)[1] || ''), 'and it is a named volume, not a folder on the host: ' + (vol || 'none'));
}
check(tmpfsOf('db').includes('/var/run/postgresql'), 'the database keeps its socket folder writable (Postgres won\'t start without it)');
check(pidsOf('db') >= 300, 'the database\'s cap leaves room for its 100 connections and its own workers: ' + pidsOf('db'));
// nothing that undoes all of the above (security round 285): privileged: true gives a service every capability and the
// host's devices whatever cap_drop says, a host pid, ipc or network namespace lets it see or reach the host's own, and
// Docker's socket is root on the host; any of these on the database made the lines above pass while meaning nothing
for (const [s, body] of Object.entries(services)) {
  const live = body.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  check(!/^\s+privileged:\s*true\b/m.test(live), `${s} isn't privileged`);
  check(!/^\s+(pid|ipc|network_mode|userns_mode|uts|cgroup):\s*["']?host\b/m.test(live), `${s} shares no namespace with the host`);
  check(!/docker\.sock|\/var\/run\/docker|^\s+devices:/m.test(live), `${s} reaches neither Docker's socket nor the host's devices`);
  const extra = added(s).split(',').filter((c) => c && !['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID', 'NET_BIND_SERVICE'].includes(c));
  check(extra.length === 0, `${s} adds back no other capability: ${extra.join(',') || 'none'}`);
}

if (failed()) { console.error(`networks: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('networks: all checks passed');
