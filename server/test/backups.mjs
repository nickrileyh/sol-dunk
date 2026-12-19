// Backups and disk. deploy/backup.sh writes status.json after every try (a good dump, a failed one, a copy off the
// server that worked or not), keeping the last good backup across a failure; the app reads it and alerts when backups
// stop, a copy fails or a dump shrinks by half, and when the disk is nearly full. The operator's overview shows it all.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { bootServer, admin, stopAll, check, failed } from './lib/harness.mjs';
import { createBackupWatch, readStatus } from '../lib/backups.mjs';
import { loadConfig } from '../lib/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '..', '..', 'deploy', 'backup.sh');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
const ADM = 'backups-test-admin-' + 'b'.repeat(40);
const H = 3_600_000;
try {
  // ---- the backup script, once, against a real database
  const s = await bootServer();
  s.kill();
  const u = new URL(s.dbUrl);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-bk-'));
  const pgEnv = { PATH: process.env.PATH, PGHOST: u.hostname, PGPORT: u.port, PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: u.pathname.slice(1), BACKUP_DIR: dir, BACKUP_ONCE: '1' };
  // pg_dump here may be older than the test database (the bundled backup service uses postgres:17's own), so the script
  // runs with stand-ins for pg_dump and pg_restore that write and read a dump-sized file, or fail when the host is wrong.
  // That's the script's own logic (status, copies, the last good backup kept); a real dump is tried too where it can be.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-bin-'));
  fs.writeFileSync(path.join(bin, 'pg_dump'), '#!/bin/sh\n[ "$PGPORT" = "1" ] && exit 1\nfor a; do case "$a" in --file=*) f="${a#--file=}";; esac; done\nhead -c 40000 /dev/zero | tr "\\0" "x" > "$f"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pg_restore'), '#!/bin/sh\n[ -s "$2" ]\n', { mode: 0o755 });
  const realDump = (() => { try { execFileSync('pg_dump', ['--schema-only', '--file=/dev/null'], { env: pgEnv, stdio: 'pipe' }); return true; } catch { return false; } })();
  const run = (env, real = false) => { try { execFileSync('sh', [SCRIPT], { env: { ...pgEnv, PATH: real ? process.env.PATH : bin + ':' + process.env.PATH, ...env }, stdio: 'pipe' }); return true; } catch { return false; } };
  check(run({}), 'the script runs once and exits');
  let st = readStatus(path.join(dir, 'status.json'));
  const dumps = fs.readdirSync(dir).filter((f) => f.endsWith('.dump'));
  check(dumps.length === 1 && st.file === dumps[0] && st.bytes > 1000 && st.copy === 'none' && Math.abs(st.lastOk - Date.now()) < 60_000, 'a good dump is written and recorded: ' + JSON.stringify(st));
  const first = st;
  await sleep(1100); // the dump's name has the second in it
  check(run({ BACKUP_COPY_CMD: 'false' }), 'a failed copy doesn\'t stop the script');
  st = readStatus(path.join(dir, 'status.json'));
  check(st.copy === 'failed' && st.prevBytes === first.bytes && st.file !== first.file, 'a copy off the server that fails is recorded: ' + JSON.stringify(st));
  await sleep(1100);
  check(run({ BACKUP_COPY_CMD: 'true' }), 'and one that works');
  check(readStatus(path.join(dir, 'status.json')).copy === 'ok', 'is recorded too');
  // a copy that never returns (security round 316): before, the script waited on it for ever, wrote no status.json and
  // made no more backups. Now the backup is recorded before the copy starts, and the copy is stopped at its time limit.
  {
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-bk-hang-'));
    const p = spawn('sh', [SCRIPT], { env: { ...pgEnv, BACKUP_DIR: d3, PATH: bin + ':' + process.env.PATH, BACKUP_COPY_CMD: 'sleep 600; true', BACKUP_COPY_TIMEOUT_SECONDS: '3' }, stdio: 'ignore' });
    const t0 = Date.now(); let code = null; p.on('exit', (c) => { code = c; });
    check(await until(() => { const x = readStatus(path.join(d3, 'status.json')); return x.copy === 'copying' && x.lastOk > 0; }, 10000), 'while a copy runs, the new backup is already recorded, marked as copying');
    check(await until(() => code !== null, 60000), 'a copy that never returns is stopped at BACKUP_COPY_TIMEOUT_SECONDS: ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
    const x = readStatus(path.join(d3, 'status.json'));
    check(code === 0 && x.copy === 'failed' && x.lastOk > 0, 'and counts as a failed copy, so the app alerts: ' + JSON.stringify(x));
    if (code === null) p.kill('SIGKILL');
    fs.rmSync(d3, { recursive: true, force: true });
  }
  const good = readStatus(path.join(dir, 'status.json'));
  check(run({ PGHOST: '127.0.0.1', PGPORT: '1' }), 'a database it can\'t reach doesn\'t stop the script');
  st = readStatus(path.join(dir, 'status.json'));
  check(st.lastErrorAt >= good.lastOk && st.lastOk === good.lastOk && st.file === good.file, 'a failed dump is recorded, and the last good one kept: ' + JSON.stringify(st));
  check(!fs.readdirSync(dir).some((f) => f.endsWith('.part')), 'no half-written file is left behind');
  // round 114: a dump holds every wallet, balance and sign-in IP. They were world-readable (0644) on the host and in the
  // app's container; now only their owner reads them, the folder can't be listed, and status.json stays readable
  const mode = (f) => fs.statSync(f).mode & 0o777;
  const dumpModes = fs.readdirSync(dir).filter((f) => f.endsWith('.dump')).map((f) => mode(path.join(dir, f)).toString(8));
  check(dumpModes.length >= 2 && dumpModes.every((m) => m === '600'), 'every dump is readable by its owner alone: ' + dumpModes.join(','));
  check(mode(path.join(dir, 'status.json')) === 0o644, 'status.json stays readable for the app: ' + mode(path.join(dir, 'status.json')).toString(8));
  check(mode(dir) === 0o711, 'the folder can be passed through but not listed: ' + mode(dir).toString(8));
  const older = path.join(dir, 'soldunk-20200101T000000Z.dump');
  fs.writeFileSync(older, 'x'.repeat(2000), { mode: 0o644 }); fs.chmodSync(older, 0o644);
  fs.chmodSync(dir, 0o755);
  await sleep(1100);
  run({});
  check(mode(older) === 0o600 && mode(dir) === 0o711, 'a dump written before this is closed up on the next run, and the folder too: ' + mode(older).toString(8));
  fs.unlinkSync(older);
  // ---- encrypted copies: only <dump>.gpg leaves the server, and it opens with the private key alone
  const hasGpg = (() => { try { execFileSync('gpg', ['--version'], { stdio: 'pipe' }); return true; } catch { return false; } })();
  if (hasGpg) {
    const gh = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-gpg-')); fs.chmodSync(gh, 0o700);
    const gpg = (args, opts = {}) => execFileSync('gpg', ['--homedir', gh, '--batch', '--quiet', '--no-tty', ...args], { stdio: 'pipe', ...opts });
    gpg(['--passphrase', '', '--quick-gen-key', 'Sol Dunk backup test <backup@example.invalid>', 'default', 'default', 'never']);
    const pub = path.join(gh, 'public.asc'); fs.writeFileSync(pub, gpg(['--armor', '--export']));
    const ed = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-bk-enc-')), away = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-away-'));
    check(run({ BACKUP_DIR: ed, BACKUP_ENCRYPT_KEY: pub, BACKUP_COPY_CMD: 'cp -t ' + away }), 'the script runs with an encryption key');
    st = readStatus(path.join(ed, 'status.json'));
    const sent = fs.readdirSync(away);
    check(st.copy === 'ok' && st.encrypted === true && sent.length === 1 && sent[0] === st.file + '.gpg', 'only the encrypted dump is copied off the server: ' + JSON.stringify({ st, sent }));
    const blob = fs.readFileSync(path.join(away, sent[0]));
    check(!blob.includes('xxxxxxxx'), 'the copy holds none of the dump in the clear');
    check((fs.statSync(path.join(ed, st.file + '.gpg')).mode & 0o777) === 0o600, 'the encrypted dump kept on the server is its owner\'s alone too');
    check(gpg(['--decrypt', path.join(away, sent[0])]).equals(fs.readFileSync(path.join(ed, st.file))), 'the private key opens it to the same dump');
    // a key the script can't use: the plain dump is not copied in its place, and the copy counts as failed
    const junk = path.join(gh, 'junk.asc'); fs.writeFileSync(junk, 'not a key');
    const away2 = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-away-'));
    await sleep(1100);
    check(run({ BACKUP_DIR: ed, BACKUP_ENCRYPT_KEY: junk, BACKUP_COPY_CMD: 'cp -t ' + away2 }), 'a bad encryption key doesn\'t stop the script');
    st = readStatus(path.join(ed, 'status.json'));
    check(fs.readdirSync(away2).length === 0 && st.copy === 'failed' && st.encrypted === false && st.lastOk > 0, 'nothing is copied, and the copy is recorded as failed (so the app alerts): ' + JSON.stringify(st));
    check(/encrypting the dump failed/.test(fs.readFileSync(path.join(ed, 'status.json'), 'utf8')), 'the status says why');
    check(!fs.readdirSync(ed).some((f) => f.endsWith('.part')), 'no half-written file is left behind');
    for (const d of [gh, ed, away, away2]) fs.rmSync(d, { recursive: true, force: true });
  } else console.log('  (no gpg here: encrypted copies are left to the postgres:17 backup service, which has it)');
  if (realDump) {
    const rd = fs.mkdtempSync(path.join(os.tmpdir(), 'soldunk-bk-real-'));
    check(run({ BACKUP_DIR: rd }, true) && readStatus(path.join(rd, 'status.json')).bytes > 1000, 'a real pg_dump works through the script too');
    fs.rmSync(rd, { recursive: true, force: true });
  } else console.log('  (this pg_dump is older than the test database: the real dump is left to the postgres:17 backup service)');
  fs.rmSync(bin, { recursive: true, force: true });

  // ---- the watch, with a clock of its own
  const write = (f, o) => fs.writeFileSync(f, JSON.stringify(o));
  const sf = path.join(dir, 'w.json');
  const alerts = [];
  const log = { alert: (key, text, o) => alerts.push({ key, text, level: o && o.level }) };
  let t = Date.now();
  const cfg = { backupStatusFile: sf, backupMaxAgeHours: 26, diskMinFreePct: 0, dataDir: dir };
  const w = createBackupWatch(cfg, log, { now: () => t, started: t });
  const sec = (ms) => Math.round(ms / 1000);
  write(sf, { lastOk: sec(t - 2 * H), file: 'a.dump', bytes: 5000, prevBytes: 4800, copy: 'ok' });
  await w.check();
  check(alerts.length === 0, 'a fresh backup that was copied raises nothing: ' + alerts.map((a) => a.key));
  write(sf, { lastOk: sec(t - 30 * H), file: 'a.dump', bytes: 5000, prevBytes: 4800, copy: 'ok', lastErrorAt: sec(t - H) });
  await w.check();
  check(alerts.some((a) => a.key === 'backup-stale' && /30 hours old, and the latest try failed/.test(a.text) && a.level === 'error'), 'a backup older than the limit raises an alert: ' + JSON.stringify(alerts));
  alerts.length = 0;
  write(sf, { lastOk: sec(t - H), file: 'b.dump', bytes: 5000, prevBytes: 4800, copy: 'failed' });
  await w.check();
  check(alerts.length === 1 && alerts[0].key === 'backup-copy' && /b\.dump/.test(alerts[0].text), 'a failed copy off the server raises one');
  alerts.length = 0;
  write(sf, { lastOk: sec(t - 5 * H), at: sec(t - 5 * H), file: 'h.dump', bytes: 5000, prevBytes: 5000, copy: 'copying' });
  alerts.length = 0; await w.check();
  check(alerts.length === 1 && alerts[0].key === 'backup-copy' && /h\.dump/.test(alerts[0].text), 'a copy still running hours later raises one (security round 316)');
  write(sf, { lastOk: sec(t), at: sec(t), file: 'h.dump', bytes: 5000, prevBytes: 5000, copy: 'copying' });
  alerts.length = 0; await w.check();
  check(alerts.length === 0, 'and one that just started raises nothing');
  write(sf, { lastOk: sec(t - H), file: 'c.dump', bytes: 2000, prevBytes: 5000, copy: 'ok' });
  await w.check();
  check(alerts.length === 1 && alerts[0].key === 'backup-shrank-c.dump', 'a dump less than half the one before raises one');
  alerts.length = 0;
  // on mainnet, copies off the server should leave encrypted
  const mw = createBackupWatch({ ...cfg, mainnet: true }, log, { now: () => t, started: t });
  write(sf, { lastOk: sec(t - H), file: 'e.dump', bytes: 5000, prevBytes: 5000, copy: 'ok', encrypted: false });
  await mw.check();
  check(alerts.length === 1 && alerts[0].key === 'backup-plain' && /BACKUP_ENCRYPT_KEY/.test(alerts[0].text), 'on mainnet, a backup copied off unencrypted raises one');
  alerts.length = 0;
  write(sf, { lastOk: sec(t - H), file: 'e.dump', bytes: 5000, prevBytes: 5000, copy: 'ok', encrypted: true });
  await mw.check();
  await w.check();
  write(sf, { lastOk: sec(t - H), file: 'e.dump', bytes: 5000, prevBytes: 5000, copy: 'ok', encrypted: false });
  await w.check();
  check(alerts.length === 0, 'an encrypted copy raises nothing, and nor does a plain one off mainnet');
  fs.writeFileSync(sf, '{not json');
  await w.check();
  check(alerts.length === 1 && alerts[0].key === 'backup-status', 'a status file it can\'t read raises one');
  alerts.length = 0;
  fs.rmSync(sf);
  await w.check();
  check(alerts.length === 0, 'no backup yet on a new server: nothing yet');
  t += 27 * H;
  await w.check();
  check(alerts.length === 1 && alerts[0].key === 'backup-stale' && /No database backup has been written/.test(alerts[0].text), 'nothing a day later raises one');
  alerts.length = 0;
  const full = createBackupWatch({ ...cfg, diskMinFreePct: 100 }, log, { now: () => t, started: t });
  write(sf, { lastOk: sec(t - H), file: 'd.dump', bytes: 5000, prevBytes: 5000, copy: 'ok' });
  const v = await full.check();
  check(v.disk.total > 0 && alerts.length === 1 && alerts[0].key === 'disk-low', 'a disk under the free-space line raises one: ' + JSON.stringify(v.disk));

  // ---- settings
  const c = (env) => loadConfig({ NETWORK: 'devnet', MOCK_CHAIN: '1', ...env });
  check(/BACKUP_MAX_AGE_HOURS must be above 0/.test(c({ BACKUP_MAX_AGE_HOURS: '0' }).errors.join(' ')), 'a zero backup age is refused');
  check(/DISK_MIN_FREE_PCT must be from 0 to 100/.test(c({ DISK_MIN_FREE_PCT: '120' }).errors.join(' ')), 'a free-space line past 100% is refused');
  check(/BACKUP_STATUS_FILE is not set/.test(loadConfig({ NETWORK: 'mainnet-beta', RPC_URL: 'https://a.example' }).warnings.join(' ')), 'mainnet warns without the backup status');

  // ---- a server reading the real status file
  const posted = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { posted.push(b); res.end('ok'); }); });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  // the latest dump came out half the size of the one before: the server notices
  const real = readStatus(path.join(dir, 'status.json'));
  write(path.join(dir, 'status.json'), { lastOk: sec(real.lastOk), file: real.file, bytes: Math.floor(real.bytes / 3), prevBytes: real.bytes, copy: 'ok' });
  const s2 = await bootServer({ ADMIN_TOKEN: ADM, BACKUP_STATUS_FILE: path.join(dir, 'status.json'), BACKUP_CHECK_MS: '1000', ALERT_WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/a` });
  check(await until(() => posted.some((b) => /less than half the size/.test(b))), 'the server alerts on a shrunken backup');
  const o = await admin(s2.url, ADM)('/overview');
  check(o.backups && o.backups.file === real.file && o.backups.ageMs >= 0 && o.disk && o.disk.free > 0, 'the overview shows the last backup and the disk: ' + JSON.stringify([o.backups, o.disk]));
  const j = await admin(s2.url, ADM)('/jobs');
  check(j.jobs.some((x) => x.name === 'backups and disk' && x.runs > 0), 'the check runs as a background job');
  s2.kill();
  hook.close();
  fs.rmSync(dir, { recursive: true, force: true });
} catch (e) { check(false, 'error: ' + (e.stack || e)); } finally {
  await stopAll();
}
if (failed()) { console.log(`backups: ${failed()} check(s) failed`); process.exit(1); }
console.log('backups: all checks passed');
