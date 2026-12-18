// What the app's container can read and do (launch prep round 110). The bundled docker-compose loads all of .env into the
// app with env_file, and .env holds the database superuser's password (POSTGRES_PASSWORD, for the db and backup
// services) and the command that copies backups off the server (BACKUP_COPY_CMD, which can carry the storage's keys).
// Started from that kit, code that got to run in the app (a bug in a dependency) read the superuser's password from its
// environment, connected as the superuser and ran a shell command on the database server, the very thing the app's own
// limited role (round 107) is there to stop. Now the app service blanks both, runs with no Linux capabilities, no way up
// through a setuid program and a read-only filesystem, and a mainnet server refuses to start with either in its
// environment. No server or Docker needed: the kit's file and the config check are read directly.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, failed } from './lib/harness.mjs';
import { loadConfig } from '../lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const compose = fs.readFileSync(path.join(here, '..', '..', 'deploy', 'docker-compose.yml'), 'utf8');

// one service's lines: from "  name:" to the next service (or the next top-level key)
function service(name) {
  const lines = compose.split('\n');
  const at = lines.findIndex((l) => l === `  ${name}:`);
  if (at < 0) return '';
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) if (/^ {2}\S/.test(lines[i]) || /^\S/.test(lines[i])) { end = i; break; }
  return lines.slice(at, end).join('\n');
}
const app = service('app'), db = service('db'), backup = service('backup');
check(app && db && backup, 'the kit has the app, db and backup services');
check(/^\s+env_file: \.env$/m.test(app), 'the app loads .env (so everything in it reaches the app unless blanked)');

// every secret the db and backup services take from .env: their passwords and commands. The app's own database
// password is the app's, and BACKUP_ENCRYPT_KEY is the path of a public key.
const theirs = new Set();
for (const s of [db, backup]) for (const m of s.matchAll(/\$\{([A-Z0-9_]+)/g)) theirs.add(m[1]);
const secret = [...theirs].filter((k) => /PASSWORD|SECRET|_CMD$|TOKEN/.test(k) && k !== 'APP_DB_PASSWORD');
check(secret.includes('POSTGRES_PASSWORD') && secret.includes('BACKUP_COPY_CMD'), 'the other services take the superuser\'s password and the copy command from .env: ' + secret.join(', '));
for (const k of secret) check(new RegExp(`^\\s+${k}: ""\\s*(#.*)?$`, 'm').test(app), `the app service blanks ${k}`);
check(!/\$\{POSTGRES_PASSWORD/.test(app), 'and builds nothing of its own from the superuser\'s password');
check(/postgres:\/\/soldunk_app:\$\{APP_DB_PASSWORD\}@db/.test(app), 'its DATABASE_URL is the app\'s own role');

// what code running in the app may do
check(/^\s+cap_drop: \[ALL\]$/m.test(app), 'the app runs with no Linux capabilities');
check(/^\s+security_opt: \["no-new-privileges:true"\]$/m.test(app), 'and no way up through a setuid program (su, mount and passwd are in the image)');
check(/^\s+read_only: true$/m.test(app), 'its filesystem is read-only');
check(/^\s+- \/tmp(:|$)/m.test(app), 'with a scratch /tmp');

// a mainnet server refuses either in its environment, whatever started it
const ok = { NETWORK: 'mainnet-beta' };
const errs = (env) => loadConfig({ ...ok, ...env }).errors.join(' | ');
check(/POSTGRES_PASSWORD is in the server's environment/.test(errs({ POSTGRES_PASSWORD: 'f'.repeat(16) + 'abcdef0123456789' })), 'mainnet refuses to start with the superuser\'s password in its environment');
check(/BACKUP_COPY_CMD is in the server's environment/.test(errs({ BACKUP_COPY_CMD: 'rclone copy /backups remote:x' })), 'and with the backups\' copy command');
check(!/in the server's environment/.test(errs({ POSTGRES_PASSWORD: '', BACKUP_COPY_CMD: '' })), 'blank ones (the kit\'s) pass');
check(!/in the server's environment/.test(loadConfig({ POSTGRES_PASSWORD: 'x'.repeat(30) }).errors.join(' | ')), 'off mainnet nothing changes (a dev machine may share one environment)');
check(!/POSTGRES_PASSWORD|BACKUP_COPY_CMD/.test(errs({}).replace(/POSTGRES_PASSWORD in the deploy kit/g, '')), 'and a mainnet environment without them raises nothing new');

if (failed()) { console.error(`app environment: ${failed()} check(s) FAILED`); process.exit(1); }
console.log('app environment: all checks passed');
