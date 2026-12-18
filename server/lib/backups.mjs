// Backups and disk, watched. The backup service (deploy/backup.sh) writes status.json after every try; a failed dump
// or a failed copy off the server only wrote a log line before, so backups could stop for weeks unnoticed. The disk
// the database and backups sit on fills with logs and dumps, and Postgres stops when it is full. This reads both and
// alerts; it never changes anything.
import fs from 'node:fs';
import path from 'node:path';

const H = 3_600_000;
const hours = (ms) => ms < 2 * H ? Math.round(ms / 60_000) + ' minutes' : Math.round(ms / H) + ' hours';

// the parts of status.json that matter, or why it can't be read
export function readStatus(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { missing: true, error: e.code || String(e.message) }; }
  try {
    const s = JSON.parse(raw);
    const n = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
    return { lastOk: n(s.lastOk) * 1000, file: String(s.file || '').slice(0, 120), bytes: n(s.bytes), prevBytes: n(s.prevBytes),
      copy: ['ok', 'failed', 'none', 'copying'].includes(s.copy) ? s.copy : 'none', lastErrorAt: n(s.lastErrorAt) * 1000, everyHours: n(s.everyHours) || 24, at: n(s.at) * 1000, encrypted: s.encrypted === true };
  } catch { return { missing: false, unreadable: true }; }
}

export function createBackupWatch(CFG, log, { now = () => Date.now(), started = Date.now() } = {}) {
  const maxAge = CFG.backupMaxAgeHours * H;
  const diskPath = CFG.backupStatusFile ? path.dirname(CFG.backupStatusFile) : CFG.dataDir;

  async function disk() {
    try {
      const s = await fs.promises.statfs(diskPath);
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
      return { path: diskPath, total, free, freePct: total ? (100 * free) / total : 100 };
    } catch (e) { return { path: diskPath, error: e.code || String(e.message) }; }
  }

  // what the operator sees (admin overview) and what the check alerts on
  async function view() {
    const out = { disk: await disk() };
    if (!CFG.backupStatusFile) return { ...out, backups: null };
    const s = readStatus(CFG.backupStatusFile);
    return { ...out, backups: { ...s, ageMs: s.lastOk ? now() - s.lastOk : null } };
  }

  async function check() {
    const v = await view();
    const d = v.disk;
    if (!d.error && d.freePct < CFG.diskMinFreePct) {
      log.alert('disk-low', `The server's disk is ${Math.round(100 - d.freePct)}% full (${(d.free / 1e9).toFixed(1)} GB free). When it fills, the database stops and so does the game. Delete old backups or logs, or give the server a bigger disk.`, { level: 'error', everyMs: 6 * H });
    }
    if (!CFG.backupStatusFile) return v;
    const b = v.backups;
    if (b.unreadable) log.alert('backup-status', `The backup status file (${CFG.backupStatusFile}) can't be read. Check the backup service: docker compose logs backup.`, { level: 'error', everyMs: 6 * H });
    else if (!b.lastOk) {
      // no backup yet: give a new server one round before calling it late
      if (now() - started > maxAge) log.alert('backup-stale', `No database backup has been written in the ${hours(now() - started)} the server has been up. Check the backup service: docker compose logs backup.`, { level: 'error', everyMs: 6 * H });
    } else if (now() - b.lastOk > maxAge) {
      log.alert('backup-stale', `The last good database backup is ${hours(now() - b.lastOk)} old${b.lastErrorAt > b.lastOk ? ', and the latest try failed' : ''}. Check the backup service: docker compose logs backup.`, { level: 'error', everyMs: 6 * H });
    }
    // the script records a backup before copying it and gives the copy BACKUP_COPY_TIMEOUT_SECONDS: still "copying" hours
    // later means the backup service stopped in the middle of it (security round 316)
    if (b.lastOk && b.copy === 'copying' && b.at && now() - b.at > 3 * H) log.alert('backup-copy', `The latest backup (${b.file}) started copying off the server ${hours(now() - b.at)} ago and hasn't finished. Check the backup service: docker compose logs backup.`, { level: 'error', everyMs: 12 * H });
    if (b.lastOk && b.copy === 'failed') log.alert('backup-copy', `The latest backup (${b.file}) wasn't copied off the server: BACKUP_COPY_CMD failed. A backup only on this disk is lost with the disk.`, { level: 'error', everyMs: 12 * H });
    // a copy off the server holds every wallet address, balance and IP: on mainnet it should leave encrypted
    if (CFG.mainnet && b.lastOk && b.copy === 'ok' && !b.encrypted) log.alert('backup-plain', 'Database backups are copied off the server unencrypted: anyone who reads the copies (a leaked bucket, a stolen laptop) sees every wallet address, balance and IP. Set BACKUP_ENCRYPT_KEY to a GnuPG public key whose private key you keep off the server.', { level: 'warn', everyMs: 24 * H });
    if (b.lastOk && b.prevBytes > 0 && b.bytes < b.prevBytes / 2) log.alert('backup-shrank-' + b.file, `The latest backup (${b.file}) is less than half the size of the one before (${b.bytes} bytes against ${b.prevBytes}). Data may be missing from the database, or the dump was cut short. Run the restore drill on it.`, { level: 'error', everyMs: 7 * 24 * H });
    return v;
  }
  return { check, view };
}
