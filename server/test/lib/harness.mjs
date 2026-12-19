// Shared test plumbing: one throwaway Postgres per test process (a fresh database per server), servers in child
// processes, and an API client that signs in with a fresh ed25519 wallet.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { startDevPostgres, freePort } from '../../lib/devpg.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER = path.join(here, '..', '..', 'server.mjs');

let pg = null, dbN = 0;
const procs = new Set();
// every temporary folder a test makes (the database cluster, each server's DATA_DIR), removed when the test stops: the
// database's own clean-up runs in an exit hook that process.exit skips, so each run left 50-100 MB behind and repeated
// suite runs filled the disk until a run died mid-suite with "No space left on device" (security round 548)
const temps = new Set();
const tempDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); temps.add(d); return d; };
const removeTemps = () => { for (const d of temps) try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* in use or gone */ } temps.clear(); };
export async function testPostgres() {
  if (!pg) pg = await startDevPostgres(tempDir('soldunk-pg-') + '/data', { persistent: false });
  return pg;
}
export async function stopAll() {
  for (const p of procs) p.kill('SIGKILL');
  procs.clear();
  if (pg) { await pg.stop().catch(() => {}); pg = null; }
  removeTemps();
}
process.on('exit', () => { for (const p of procs) try { p.kill('SIGKILL'); } catch { /* gone */ } if (!pg) removeTemps(); });

// The daily pot takes no entry in its last minutes (POTS.CUTOFF_MS) and closes at midnight UTC, so a test that enters a
// pot fails when CI happens to run just before midnight (Dec 16 23:56). A pot test calls this on its server: that close
// to midnight it moves the server's day clock (a dev endpoint) a minute past it, so the test plays on a pot with the whole
// day ahead. Pot tests read the close from /api/pot, so they hold; the day clock also drives missions, specials and duel
// days, so a test that checks those against a local replay of today mustn't call it.
const NEAR_MIDNIGHT_MS = Number(process.env.SOLDUNK_TEST_NEAR_MIDNIGHT_MS || 12 * 60000);
export async function clearOfMidnight(url) {
  const left = 864e5 - (Date.now() % 864e5);
  if (left >= NEAR_MIDNIGHT_MS) return;
  try { await fetch(url + '/api/dev/pot/advance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ms: left + 60000 }) }); } catch { /* no dev endpoints: nothing to move */ }
}

// a server in mock mode unless env says otherwise; returns { port, url, proc, dbUrl, kill() }. server: another copy of
// server.mjs (an older release, for the upgrade test); dbUrl and dataDir: carry on with an earlier server's database
// freePort finds a port that is free now, but another process can take it before the server listens on it: the server
// then exits with EADDRINUSE (a launch suite stopped on this, Dec 19). Start again on a new port (security round 578).
export async function bootServer(env = {}, opts = {}) {
  for (let tries = 1; ; tries++) {
    try { return await bootOnce(env, opts); } catch (e) {
      if (tries >= 3 || !/EADDRINUSE/.test(String(e && e.message))) throw e;
    }
  }
}
async function bootOnce(env = {}, { quiet = true, server = SERVER, dbUrl: useDb = null, dataDir: useDir = null, waitMs = 20_000 } = {}) {
  const port = await freePort();
  const p = await testPostgres();
  const dbUrl = useDb || await p.createDb('t' + process.pid + '_' + (++dbN));
  const dataDir = useDir || tempDir('soldunk-data-');
  const proc = spawn(process.execPath, [server], {
    env: { ...process.env, MOCK_CHAIN: '1', PORT: String(port), DATABASE_URL: dbUrl, DATA_DIR: dataDir, MIN_REALTIME: '0', RATE_LIMIT: '0', LOG_LEVEL: quiet ? 'error' : 'info', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  procs.add(proc);
  let out = '';
  proc.stdout.on('data', (d) => { out += d; if (!quiet) process.stdout.write(d); });
  proc.stderr.on('data', (d) => { out += d; process.stderr.write(d); });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < waitMs / 100; i++) {
    if (proc.exitCode !== null) throw new Error('server exited: ' + out.slice(-2000));
    try { await fetch(url + '/healthz'); return { port, url, proc, dbUrl, dataDir, output: () => out, kill: () => { proc.kill('SIGKILL'); procs.delete(proc); } }; }
    catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server did not start: ' + out.slice(-2000));
}

export function apiClient(base) {
  let token = null;
  const api = async (p, body, headers = {}) => {
    const res = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    return { status: res.status, ...j };
  };
  return {
    api,
    kp: null,
    async signIn(kp = nacl.sign.keyPair()) {
      this.kp = kp;
      const address = bs58.encode(kp.publicKey);
      const { message, status, error } = await api('/api/auth/nonce', { address });
      if (!message) return { address, r: { status, error } };
      const sig = nacl.sign.detached(new TextEncoder().encode(message), kp.secretKey);
      const r = await api('/api/auth/verify', { address, signature: bs58.encode(sig) });
      token = r.token;
      return { address, r, message };
    },
    setToken(t) { token = t; }, get token() { return token; }
  };
}

export function admin(base, adminToken) {
  return async (p, body) => {
    const res = await fetch(base + '/api/admin' + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + adminToken }, body: body ? JSON.stringify(body) : undefined });
    const j = await res.json().catch(() => ({}));
    return { status: res.status, ...j };
  };
}

let failures = 0;
export const check = (cond, msg) => { if (!cond) { failures++; console.log('  FAIL', msg); } else if (process.env.VERBOSE) console.log('  ok  ', msg); };
export const failed = () => failures;
// A suite that can't run here says why and stops. That fails the run unless ALLOW_SKIP=1 is set, so a release check
// never reads as passed when the restore drill or the upgrade test didn't run (launch round 117).
export function skip(name, why) {
  const ok = process.env.ALLOW_SKIP === '1';
  console.log(`${name}: SKIPPED, ${why}${ok ? ' (allowed by ALLOW_SKIP=1)' : '. Set ALLOW_SKIP=1 to let a skipped suite pass.'}`);
  process.exit(ok ? 0 : 1);
}
