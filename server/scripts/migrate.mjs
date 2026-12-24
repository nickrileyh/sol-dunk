#!/usr/bin/env node
// Run the database's migrations as the owner of its tables, then set what the app role may do (security round 624,
// launch prep round 164). With the tables owned by a role the app never connects as, the app can add and read ledger and
// audit rows but can't change or remove them, or switch off the guard that refuses it (migration 16): only this script,
// run before the app starts (the deploy kit's migrate service), can change the schema.
//
//   DATABASE_OWNER_URL=postgres://soldunk_owner:...@db:5432/soldunk APP_ROLE=soldunk_app node scripts/migrate.mjs
//
// The app then connects as APP_ROLE (DATABASE_URL); it checks at start that every migration has run and refuses if not.
import { openDb } from '../lib/db.mjs';

const url = process.env.DATABASE_OWNER_URL;
const appRole = process.env.APP_ROLE || 'soldunk_app';
if (!url) { console.error('Set DATABASE_OWNER_URL to the owner role\'s address (not the app\'s)'); process.exit(2); }
// on mainnet, the owner's password can't be the example's (.env.example's change-me) or guessable, as DATABASE_URL's can't
if (process.env.NETWORK === 'mainnet-beta') {
  let pw = ''; try { pw = decodeURIComponent(new URL(url).password || ''); } catch { /* not a URL: openDb says so */ }
  if (!pw || /^(change-?me|changeit|password|postgres|soldunk|admin|secret|pw|pass)$/i.test(pw) || new Set(pw).size < 8) {
    console.error('migrate: the owner\'s password in DATABASE_OWNER_URL (OWNER_DB_PASSWORD in the deploy kit) is missing, the example\'s or guessable: make it with openssl rand -hex 24');
    process.exit(1);
  }
}
const out = (level) => (msg, f) => console.log(JSON.stringify({ level, msg, ...(f || {}) }));
const log = { info: out('info'), warn: out('warn'), error: out('error'), debug() {}, alert: out('alert') };
try {
  const db = await openDb(url, log, { migrating: true, appRole, roleCheck: process.env.NETWORK === 'mainnet-beta' ? 'refuse' : 'warn' });
  await db.pool.end();
  console.log(`migrations done; ${appRole} may read and write the game's tables, and only add and read ledger and audit rows`);
} catch (e) { console.error('migrate: ' + e.message); process.exit(1); }
