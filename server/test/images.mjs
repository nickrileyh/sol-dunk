// Every image the bundled kit runs is pinned to an exact build (launch prep round 115, from security round 301's note).
// The kit named its images by tag alone (postgres:17, caddy:2, node:22-slim), so each `docker compose pull` or rebuild
// took whatever build the tag pointed at that day: an update nobody chose, untested against the restore drill, and,
// if a registry account or mirror were ever taken over, someone else's image running beside the house's money. Now
// every image and every FROM carries its tag and its sha256 digest, so a server runs the build that was tested until
// someone changes the digest on purpose (docs/LAUNCH.md says how), and the database and backup services run the very
// same Postgres build, so a dump always restores with the pg_restore that matches it.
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
const dockerfiles = fs.readdirSync(deploy).filter((f) => /^Dockerfile/.test(f)).map((f) => [f, strip(fs.readFileSync(path.join(deploy, f), 'utf8'))]);
const PINNED = /^[a-z0-9][a-z0-9._\/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

// ---- compose: every image: line names a tag and a digest
const images = [...compose.matchAll(/^\s+image:\s*["']?([^\s"'#]+)["']?\s*$/gm)].map((m) => m[1]);
check(images.length >= 3, 'the kit names its images (db, backup, caddy): ' + images.length);
// every image: line is one of those, so a line the pattern skips (a comment after the image, a YAML anchor, a
// variable) is refused, not passed over (security round 315)
const imageLines = [...compose.matchAll(/^\s+image:.*$/gm)].length;
check(imageLines === images.length, 'every image: line names just one image, with nothing after it: ' + imageLines + ' lines, ' + images.length + ' read');
for (const im of images) check(PINNED.test(im), 'compose image pinned to a tag and an exact digest: ' + im);

// ---- the app's Dockerfile: every FROM is pinned too (a build stage's base is just as much code that runs)
check(dockerfiles.length >= 1, 'the kit has a Dockerfile');
for (const [f, txt] of dockerfiles) {
  const froms = [...txt.matchAll(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/gim)].map((m) => m[1]);
  check(froms.length >= 1, f + ' has a FROM');
  for (const b of froms) check(PINNED.test(b), f + ': FROM pinned to a tag and an exact digest: ' + b);
  // files copied or mounted out of another image run in the build too: `COPY --from=` and `RUN --mount=...from=` may
  // name an earlier stage of this file, and anything else must be pinned like a FROM (security round 315)
  const stages = new Set([...txt.matchAll(/^\s*FROM\s+.*\s+AS\s+(\S+)\s*$/gim)].map((m) => m[1].toLowerCase()));
  const froms2 = [...txt.matchAll(/--from=(\S+)/gi), ...txt.matchAll(/--mount=\S*\bfrom=([^,\s]+)/gi)].map((m) => m[1]);
  for (const b of froms2) check(stages.has(b.toLowerCase()) || PINNED.test(b), f + ': files copied from an earlier stage or an image pinned to an exact digest: ' + b);
}

// ---- the database and the backup service run the very same Postgres build, so a dump's pg_dump and the restore's
// pg_restore always match the server that wrote it
const pg = images.filter((i) => /(^|\/)postgres:/.test(i));
check(pg.length >= 2 && new Set(pg).size === 1, 'db and backup run the same Postgres build: ' + JSON.stringify(pg));

// ---- a digest is only useful if it's changed on purpose: the launch notes say how to update one and what to rerun
const launch = fs.readFileSync(path.join(root, 'docs', 'LAUNCH.md'), 'utf8');
check(/imagetools inspect/.test(launch) && /restore/i.test(launch.slice(launch.indexOf('imagetools inspect') - 1500, launch.indexOf('imagetools inspect') + 1500)), 'docs/LAUNCH.md says how to update a pinned image, and to rerun the restore drill after');

if (failed()) { console.log('images: ' + failed() + ' FAILED'); process.exit(1); }
console.log('images: all checks passed');
