# Taking SOL DUNK live with real SOL

The technical steps, in order. Each stage has an exit check; don't move on until it passes. The legal side (a licence,
which countries to block, identity checks) is separate and comes first for mainnet: this document assumes a gaming
lawyer has told you where you may operate. Settings are in `deploy/.env.example`; the threat model is in
`server/SECURITY.md`.

## What runs where

- **The app** (`server/server.mjs`): serves the game page and the API. It holds the **hot wallet's key** and nothing else of value.
- **Postgres**: every balance, run, deposit, withdrawal and a ledger line for each balance change.
- **The hot wallet**: a small float that receives deposits and pays withdrawals automatically.
- **The cold wallet**: a multisig vault (for example Squads) that holds most of the bankroll. The server knows only
  its address: it sweeps the hot wallet's excess there and counts its balance in the bankroll. Moving money back to
  the hot wallet takes the multisig's signers, by hand.

## Stage 0: on your own machine (no SOL at all)

```
cd server && npm install
npm test                 # game logic, money on a real Solana runtime, the protections (about 30 minutes)
npm run dev              # mock chain; open http://localhost:8787, "Connect wallet" needs Phantom or Solflare
```

`npm test` starts its own throwaway Postgres and a local Solana runtime (LiteSVM), so it needs nothing installed.
A few suites need more than that: the restore drills need PostgreSQL's server and `pg_restore` of one version, and
the upgrade checks need the release that's running (`UPGRADE_FROM`, `origin/main` by default). Where they can't run,
they say SKIPPED and fail the run, so a skipped drill never reads as passed. `ALLOW_SKIP=1` lets them pass on a
laptop; never set it on the release check.
GitHub runs the same suites on every push in four parts side by side (`node scripts/test-part.mjs 2/4` runs the
second part here, `--list` prints them all); the check is green only when all four parts and the unit job pass.
`python3 tools/server_flow.py` (from the repo root) plays the real-SOL page in a browser against the server.

Exit check: both pass.

## Stage 1: devnet (test SOL, the real network)

1. Make a hot wallet and start the server on devnet:
   ```
   cd server
   node scripts/keygen.mjs data/house-devnet.json     # or let the server make one on first start
   NETWORK=devnet npm start                           # prints the house address
   ```
2. Fund the house address with devnet SOL at https://faucet.solana.com (the bankroll: a few SOL).
3. Run the scripted check. It signs in, deposits, plays a run in real time, cashes out, withdraws everything and
   checks the wallet's balance on chain:
   ```
   node scripts/keygen.mjs player.json
   SERVER_URL=http://127.0.0.1:8787 PLAYER_KEY=player.json npm run e2e
   ```
4. Do the same by hand with a real wallet: set Phantom to devnet (Settings → Developer settings), open the page,
   connect, deposit 0.1 SOL, play, withdraw. Repeat with Solflare and Backpack (the page finds any Wallet Standard
   wallet), and on a phone: Safari or Chrome shows "Open in Phantom / Solflare", which opens the page in the wallet's
   own browser. Switch account in the wallet while signed in: the page should sign out and say why. Then test the paths the script can't: close the tab right after
   approving a deposit (the watcher should credit it within a minute), and send SOL to the house address from a
   wallet that never signed in (it should appear in `npm run admin -- reviews` as unmatched).
5. Deploy it the way production will run (next stage) but with `NETWORK=devnet`, and repeat steps 3 and 4 against
   the public address. Against a public address, add `EXPECT_HOUSE=<the house address the server printed>` to the
   script's line: it then refuses a server that names another house (a typo in SERVER_URL, a look-alike name), and
   on mainnet it won't run without it (security round 685).

Exit check: the script passes against the deployed server, a Phantom deposit and withdrawal work, and
`npm run admin -- ledger-check` says `ok: true`.

## Stage 2: the production setup

On a server with Docker (2 CPUs and 4 GB are plenty), with the domain's DNS pointing at it:

```
cd deploy
cp .env.example .env                                   # fill it in
mkdir -p secrets && node ../server/scripts/keygen.mjs secrets/house.json
sudo chown 1000 secrets/house.json && chmod 600 secrets/house.json   # the app runs as uid 1000; nobody else may read it
timedatectl set-ntp true && timedatectl                # time sync on: the pot and missions change over by this clock
docker compose up -d --build
docker compose logs -f app                             # config warnings and errors show here
```

Before real money:

- **Cold wallet.** Create a Squads multisig (2 of 3 signers on hardware wallets) and put its vault address in
  `COLD_ADDRESS`. Send the bankroll there, then top the hot wallet up to `HOT_TARGET_LAMPORTS` from it.
  On its first start the server records that address and alerts naming it: check it against the vault in Squads
  before you send the bankroll. From then on a different `COLD_ADDRESS` in `.env` is not used: sweeps and evacuations
  keep going to the recorded vault, the bankroll keeps counting it, and an alert names both addresses until you confirm
  the new one with `node scripts/admin.mjs cold-address <address>` (with two admin tokens, a second person confirms it
  with `confirm <id>`). So a typo, or someone who can edit the server's settings, can't quietly send the house's SOL
  somewhere else. `RESERVE_ADDRESSES`, if you set it, works the same way: an address added later isn't counted in the
  bankroll (and so in the max bets) until you confirm it with `node scripts/admin.mjs reserve-addresses <address>...`;
  one you take out stops counting at once.
- **Back up the hot key** (`deploy/secrets/house.json`) offline. If the server's disk is lost, so is whatever the hot
  wallet holds; that's why it stays small.
- **The app's database role.** The database has two roles of its own, and the app never connects as its superuser:
  as the superuser, SQL a bug let through could run a shell command on the database server, read its files or make new
  roles. `soldunk_owner` owns the database and its tables; only the `migrate` service connects as it, runs the
  migrations (`server/scripts/migrate.mjs`) and stops, and the app starts once it has finished. `soldunk_app`, the role
  the app connects as, owns nothing: it reads and writes the game's tables, but on the ledger and the audit log it can only
  add and read rows. So code that gets to run in the app can't change or remove the money record, or switch off, replace
  or drop the guard that refuses that (security round 624). The app refuses to start if a migration of its release hasn't
  run, and a mainnet server warns if it connects as the tables' owner. With the bundled database, `deploy/db-init.sh`
  makes both roles when the database is first made: set `APP_DB_PASSWORD` and `OWNER_DB_PASSWORD` in `.env` (each
  `openssl rand -hex 24`, all three database passwords different). The app's service blanks `OWNER_DB_PASSWORD`. A mainnet
  server refuses to start as a superuser or a role that can run programs on, or read or write files on, the database
  server, or make roles; on devnet it says so in the log. A database made before round 165, where `soldunk_app` owns the
  tables, needs the owner once. Stop the app (`docker compose stop app`), then as the superuser
  (`docker compose exec db psql -U soldunk soldunk`):
  `create role soldunk_owner login nosuperuser nocreatedb nocreaterole noreplication nobypassrls password '<OWNER_DB_PASSWORD>';`
  then `reassign owned by soldunk_app to soldunk_owner; grant connect on database soldunk to soldunk_app;`, and then
  `docker compose up -d`: the migrate service grants the app what it may do before the app starts. A database older
  still, made before round 107 (the app on the superuser), first needs `soldunk_app` made with
  `create role soldunk_app login password '<APP_DB_PASSWORD>';`, then the owner as above with
  `alter database soldunk owner to soldunk_owner; alter schema public owner to soldunk_owner;` and, for every table,
  `do $$ declare t text; begin for t in select tablename from pg_tables where schemaname = 'public' loop execute format('alter table %I owner to soldunk_owner', t); end loop; end $$;`
  and the same with `pg_sequences` (`alter sequence`) in place of the `reassign`. On a managed Postgres, make two roles
  with no extra powers: the owner of the database, for `DATABASE_OWNER_URL` and the migrations, and the app's, for
  `DATABASE_URL`; never connect as the provider's admin user.
- **What the app's container can reach.** `.env` reaches the app whole (`env_file`), but it also holds the
  superuser's password and `BACKUP_COPY_CMD`, which only the `db` and `backup` services use. The app service blanks both,
  so a bug that runs code in the app can't read them (with the superuser's password it could run shell commands on the
  database server; with the copy command, reach the off-site backups), and a mainnet server refuses to start with either
  in its environment. If you run the app some other way, keep them out of its environment too. The app also runs with no
  Linux capabilities, no way to gain more (`no-new-privileges`) and a read-only filesystem: it keeps nothing on disk.
- **Who can reach whom.** The kit has three Docker networks: `edge` (Caddy and the app, with a way out to the internet
  for certificates, RPC and alerts), `data` (the database, the app and the backups; internal, so nothing on it can reach
  the internet) and `offsite` (the backup service's way out for `BACKUP_COPY_CMD`). Caddy, the one service the internet
  talks to, can't connect to the database or the backups, and the database can't send anything out. Caddy also runs with
  only the capability to bind ports 80 and 443, `no-new-privileges` and a read-only filesystem (its certificates are in
  the `caddy_data` volume). If you add a service, put it only on the networks it needs; a scraper goes on `edge`.
- **The database and backup containers.** They too run with no Linux capability they don't need and no way up through
  a setuid program (`no-new-privileges`): the database keeps only the five its start-up uses to set up its data folder
  as root and step down to the `postgres` user, the backup service keeps none. A query that gets to run a program on the
  database runs it as `postgres` with nothing more to reach for. Backups, the restore drill and a real restore all run
  this way. If you add a service, give it `cap_drop: [ALL]` and `no-new-privileges` too, and add back only what it needs.
- **Read-only images and a cap on processes.** Every service runs with a read-only filesystem: the database writes only
  its data volume, its socket folder and `/tmp`, the backups only `./backups` and `/tmp`, so a program that gets to run
  in one can't change the image's own files to stay on after a restart. Each also has a cap on processes (512 for the
  database, 256 for the others), so a fork loop in one can't starve the rest or the host. If you add a service, give it
  `read_only: true`, a `/tmp` tmpfs and a `pids_limit` too; `server/test/networks.mjs` checks every service.
- **Backups are root's alone.** Each dump holds every wallet address, balance and sign-in IP. `backup.sh` writes
  them readable by their owner only and makes the folder one that can be passed through but not listed, so neither the
  app (which still reads `status.json` by name) nor another user on the host reads a dump. Dumps written before this are
  closed up on its next run. Keep `deploy/backups` owned by root: if it belongs to another user, the backup service
  (root with no capabilities) can't set this and logs a warning. Your copy command (`BACKUP_COPY_CMD`) must exist in the
  postgres:17 image, which has no rclone, aws, curl, wget, scp or rsync, and must keep nothing in its read-only home folder.
- **A cap on memory for each container.** Without one, a leak or a runaway request in the server, or a huge query in
  the database, can take the whole server's memory, and the kernel then kills the biggest process, often Postgres in the
  middle of a write. Each service has a cap: `DB_MEM_LIMIT` (1536m out of the box), `APP_MEM_LIMIT` (1g),
  `BACKUP_MEM_LIMIT` (512m) and `CADDY_MEM_LIMIT` (256m), which together fit a 4 GB server with room for the host
  (`MIGRATE_MEM_LIMIT`, 256m, is the migrate service's, which runs only before the app starts and then stops). On a
  bigger server raise them in `deploy/.env`: about 40% of its memory for the database, 25% for the app (never more than
  the database), and leave at least 15% free for the host. Node sizes its heap to the app's cap, so a leak restarts the
  app alone (the healthcheck and `restart: unless-stopped` bring it back) while the database keeps running. The database
  also gets 256 MB of shared memory (`shm_size`) for its parallel queries, where Docker gives 64 MB; it counts against
  `DB_MEM_LIMIT`. If you raise Postgres's `work_mem` for reports, raise `shm_size` with it. After changing a cap,
  `docker stats --no-stream` shows each container's limit; `server/test/limits.mjs` checks every service has one.
- **Images pinned to exact builds.** Every image the kit runs (Postgres for the database and the backups, Caddy, and
  Node in `deploy/Dockerfile`) is named by its tag and its sha256 digest, so a pull or a rebuild runs the build that was
  tested, never whatever the tag points at that day, and the database and the backups always run the same Postgres
  build. To take a security update on purpose: `docker buildx imagetools inspect postgres:17` (or `caddy:2`,
  `node:22-slim`) prints the tag's current digest; put it after the `@` in every place that image is named, then
  `docker compose pull && docker compose up -d --build`, check sign-in, and rerun the restore drill
  (`docker compose exec -T backup sh /restore-check.sh /backups/<newest dump>`) before you call it done. Check the
  image's release notes first, and do it at least monthly so pinned builds don't fall behind on fixes;
  `server/test/images.mjs` fails if an image loses its digest.
- **Database.** Use a managed Postgres with point-in-time recovery (set `DATABASE_URL`, remove the `db` and `backup`
  services). Add `?sslmode=verify-full` to its address (and `&sslrootcert=/path/to/ca.pem` if the provider's
  certificate comes from its own CA): a mainnet server won't start with a database across a network in plain text. Use the provider's direct (session) address, not a transaction pooler (PgBouncer in transaction mode, a "pooler" port): the server holds a lock on its own connection for as long as it runs, and a pooler hands that connection to others, so a second server could run beside the first. The server checks at start and refuses such an address, saying so (a pooler in session mode is fine). With the bundled database, the `backup` service writes a checked `pg_dump` to `deploy/backups` every 24
  hours and keeps 14; set `BACKUP_COPY_CMD` to copy each one off the server (a backup on the same disk dies with it). A copy gets `BACKUP_COPY_TIMEOUT_SECONDS` (3600) to finish; one that runs longer is stopped and counts as failed, so the app alerts, and the next backup still runs on time.
  A dump holds every wallet address, balance and IP, so encrypt the copies: on your own computer make a key with
  `gpg --quick-gen-key "Sol Dunk backups"`, put only the public half on the server
  (`gpg --armor --export "Sol Dunk backups" > deploy/backup-key/public.asc`) and set
  `BACKUP_ENCRYPT_KEY=/backup-key/public.asc`. Only `<dump>.gpg` is then copied off; open one with
  `gpg --decrypt <file>.dump.gpg > <file>.dump` where the private key lives. Keep that private key (and a backup of it)
  off the server: without it the copies can't be restored. On mainnet the app warns while copies leave unencrypted.
  Run the restore drill once before launch: `docker compose exec backup sh /restore-check.sh /backups/<file>.dump`
  The drill loads the backup as a throwaway role with no powers, because a backup is SQL that runs as it is: one that
  someone changed could run a command on the database server if it were loaded as `soldunk`, the superuser (and
  encrypting to the public key doesn't stop anyone writing one). So restore for real only from a copy you made and kept
  yourself: check its sha256 against the one you noted when you took it, or sign copies with your own key.
  Each "backup written" line in the backup job's log gives the file's sha256: note it somewhere off the server (a
  password manager, a notebook). To restore for real, stop the app, then
  `docker compose exec backup sh /restore.sh /backups/<file>.dump <its sha256>`, then start the app. It loads the
  backup as `soldunk_owner`, the tables' owner, into a new database and grants `soldunk_app` what the migrate service
  does (loaded as `soldunk`, every table would belong to the superuser and the app couldn't read them, so it wouldn't
  start; it needs `OWNER_DB_PASSWORD`, which the backup service has), refuses a file whose sha256 isn't the one you give,
  a database the app is still connected to and a backup whose balances don't match their ledger, and only then swaps
  it in. The database it replaced is kept as `soldunk_before_<time>`; drop it once you're sure. A copy kept off the
  server is a `.dump.gpg`: decrypt it where the private key lives, copy the `.dump` into `deploy/backups`, and check
  its sha256 against the one you noted for that backup.
  `restore.sh` also drops every player's held next-run seed, since a player may have been shown it after the backup was
  made. If you restore any other way (a disk snapshot, your provider's point-in-time restore), run the same step before
  you start the app: `docker compose exec -T db psql -U soldunk -d soldunk -c "update users set doc = doc - 'seedNext' where doc ? 'seedNext'"`.
  Run a failover drill once on devnet too: with a few people playing, press your provider’s
  failover or reboot button. Expect a few "busy, try again" answers and the "lost its connection to the database"
  alert, no "Server error", the server still running, and `ledger-check` clean after. `node test/dblost.mjs` plays the
  same against a local database. Pick a maintenance window at a quiet hour, so the provider's own restarts fall there.
  With `BACKUP_STATUS_FILE=/backups/status.json` (in `.env.example`) the app alerts when no good backup has been written
  for `BACKUP_MAX_AGE_HOURS` (26), when a copy off the server fails, or when a dump comes out under half the size of the
  one before; `overview` shows the last backup and the free disk space. Every service's log is capped at 100 MB, and an
  alert goes out when the disk has under `DISK_MIN_FREE_PCT` (10%) free.
  loads it into a scratch database, checks every balance against its ledger and drops it. The database is the record
  of what every player is owed.
- **Cloudflare in front** (free plan is enough): it supplies the visitor's country for `BLOCKED_COUNTRIES` and
  absorbs floods. Keep `TRUST_PROXY=1` and set `IP_HEADER=cf-connecting-ip` (the bundled Caddy passes on only the
  address that reached it, so `TRUST_PROXY=2` alone would give every player a Cloudflare address), and either use a Cloudflare Tunnel (no open ports: remove `80:80` and `443:443` from docker-compose.yml, and set `ORIGIN_PRIVATE=1`) or set `ORIGIN_SECRET` and
  add a Transform Rule that sends it as the `x-origin-secret` header, so the country header can't be faked by going
  around Cloudflare. If either setting is missing, the server sees it in the requests and sends one alert a day
  ("TRUST_PROXY is not set" or "IP_HEADER is not set"): fix the setting and restart, because until then every player
  shares one sign-in count.
- **Alerts.** Put a Slack or Discord webhook in `ALERT_WEBHOOK_URL` and run `npm run admin -- alert-test`: it sends one
  and says whether the webhook took it. Alerts never ping the channel (`@everyone`, `<!channel>`) or carry a live link,
  whatever text reaches them, so turn on notifications for the channel itself. On mainnet the server also says "Server started" on the channel at every start
  (`ALERT_ON_START`), so a webhook that stopped working shows at the next deploy. A webhook that refuses an alert (a
  revoked or mistyped address answers 404) is tried once more, then counted: `npm run admin -- overview` says
  "alerts NOT ARRIVING", and after `ALERT_FAIL_HOLD` (3) failures in a row the heartbeat is held back, so the uptime
  monitor below raises it. Fix the address, restart, and run `alert-test`: the channel is then told how many alerts it
  missed (they're in the logs as lines with `ALERT`).
- **An uptime monitor.** Alerts come from the server, so a server that crashes or freezes can't send one. Make a check
  at an uptime monitor (healthchecks.io, Better Stack or Cronitor; a period of 1 minute and a grace of 5 works) and put
  its ping address in `HEARTBEAT_URL`. The server pings it every `HEARTBEAT_MS` (1 minute) while every background job is
  finishing, and holds the ping back when one isn't, so the monitor tells you when pings stop. `npm run admin -- jobs`
  shows each job, when it last finished and its last error.
- **A dedicated RPC provider** in `RPC_URL`. Use one provider rather than a pool of several: the server decides a
  withdrawal never landed from what the RPC says.
- **The operator's tools** work from your own machine:
  ```
  export ADMIN_URL=https://play.example.com ADMIN_TOKEN=...
  npm run admin -- overview        # reserves, what's owed, the free bankroll, queues
  npm run admin -- reviews         # withdrawals, holds, voided runs and unmatched deposits waiting for you
  npm run admin -- whoami          # which token you're using, and whether it can change anything
  ```
  Give each person their own token rather than sharing `ADMIN_TOKEN`: `ADMIN_TOKENS=nick=...,sam=...` for people who
  can change things, `SUPPORT_TOKENS=ana=...` for people who only look. The audit log then names who did each thing,
  and taking one person's token away (remove it and restart) leaves everyone else's working.

  With two or more admin tokens, the two-person rule is on: a credit by hand of 0.5 SOL or more (`adjust`, or an
  unmatched deposit credited) and approving a withdrawal of 10 SOL or more (`TWO_PERSON_LAMPORTS`,
  `TWO_PERSON_WITHDRAW_LAMPORTS`) only make a request, and an alert. A different admin looks at it and confirms it:
  ```
  npm run admin -- approvals             # requests waiting for a second admin
  npm run admin -- confirm <id>          # it happens now, under your name
  npm run admin -- cancel-request <id>   # drop it
  ```
  A request lasts a day. With one admin token the rule is off, and a mainnet server warns about it.

  Lifting a hold or a limit (`release`, `unflag`) on an account that is ahead of what it put in by
  `TWO_PERSON_LAMPORTS` or more is a request too: once lifted, its withdrawals under the review line go out by
  themselves, so a held win doesn't leave on one person's word. So is approving, however small, a withdrawal from
  such an account while it is held or limited, or that a winner review held (`NEW_WIN_REVIEW_LAMPORTS`,
  `WIN_REVIEW_LAMPORTS`): it takes the same SOL out. So is marking such an account's identity verified (`kyc`),
  which opens its withdrawals past `KYC_WITHDRAW_LAMPORTS`; any other identity status needs nobody.
  Putting a hold or a limit on never waits, and it stops withdrawals the account already asked for that haven't
  gone yet (queued while withdrawals were paused or the hot wallet was low): they go to `reviews` instead. So does
  starting a wallet move. A withdrawal you approved yourself still goes despite a hold.
  A hold (yours, or one the server sets for a big win or a one-sided duel pair) also sends the account's duel marks
  still waiting for a rival back to its balance, and nobody is matched with its marks until it's released, so no
  rival's stake goes into an account under review. A duel already being flown finishes.

  The checks that hold a bot's winnings are on by default: the new-account review (`NEW_WIN_REVIEW_LAMPORTS`,
  `NEW_WIN_RESULTS`, `NEW_WIN_SOFT_X`, `NEW_WIN_SOFT_Z`), the new-account budget (`YOUNG_PROFIT_LAMPORTS`), the winner check (`SHARP_RTP`, `SHARP_Z` and
  their run counts), the tap check (`BOT_SCORE_REVIEW`) and the big-win hold (`BIG_WIN_LAMPORTS`). A mainnet server
  warns at start-up when one of them is set to 0 or looser than it was measured at, so a slip in the settings doesn't
  quietly let winnings out.

  Small ones add up, so each admin's credits and approvals done alone are counted over 24 hours. Taking SOL off a
  balance by hand counts with the credits, at its size, so a stolen token can't empty every balance in a loop, and a
  debit of `TWO_PERSON_LAMPORTS` or more needs a second admin like a credit. Past 1 SOL of credits and debits
  (`TWO_PERSON_DAY_LAMPORTS`) or 20 SOL of withdrawal approvals (`TWO_PERSON_WITHDRAW_DAY_LAMPORTS`) by one
  admin alone, every further one is a request too, however small, and the alert says how much that admin has done
  alone. If you see that alert and nobody on the team expected it, treat that admin's token as stolen: take it out
  and restart, then look at the audit log (`npm run admin -- audit --who <name>`) for what it did. Any admin may drop a
  request, so dropping another admin's raises an alert naming both: if the one who asked didn't expect it, the same applies.

Exit check: `docker compose ps` shows all three healthy, the page loads over HTTPS, `overview` shows the hot and cold
balances, and the app's log has no `config:` warnings you haven't decided to accept.

## Stage 3: closed beta on mainnet (small limits, invited wallets)

Set `NETWORK=mainnet-beta` and the closed-beta values from `.env.example`:

| Setting | Closed beta | Why |
|---|---|---|
| `ACCESS` | `allowlist` | only wallets you add can sign in (`npm run admin -- allow <address>`). Taking a wallet off the list (`disallow`) stops its play and deposits, but it can still sign in and withdraw what it has; to stop its money leaving, hold the account |
| `BALANCE_MAX_LAMPORTS` | 5 SOL | the most a deposit may take one balance to (winnings can go past it) |
| `PLAYER_FUNDS_MAX_LAMPORTS` | 100 SOL | deposits are turned away while everything owed to players is at this: a bug nobody has found yet can't put more of other people's SOL at risk than you planned for. Raise both as the beta proves itself |
| `MAX_BET_LAMPORTS` | 0.05 SOL | |
| `MAX_PAYOUT_LAMPORTS` | 5 SOL | Hard's top win is 1000×, so its max bet is the payout cap ÷ 1000 = 0.005 SOL |
| `RISK_FRACTION` | 0.05 | no bet's top win may exceed 5% of the free bankroll |
| `WITHDRAW_REVIEW_LAMPORTS` | 2 SOL | you approve anything bigger |
| `WITHDRAW_REVIEW_OPEN` | 3 | withdrawals one player can have waiting for your review at once. This build already allows only one at a time (launch prep round 86), which is stricter, so it only matters if that rule is ever taken out |
| `WITHDRAW_DAY_USER_LAMPORTS` | 5 SOL | required on mainnet (the server won't start without it): one player's automatic withdrawals in a day, past which they wait for you. The security agent's bot got past the new-account review for free; this limit held it to 2.4 SOL out instead of 24.4 |
| `WITHDRAW_DAY_TOTAL_LAMPORTS` | 20 SOL | required on mainnet too: the circuit breaker, past which everyone's withdrawals wait for you. Both limits count the last 24 hours, not the calendar day, so nobody can take a day's limit just before midnight UTC and another just after |
| `WIN_REVIEW_LAMPORTS` | 5 SOL | any player's winnings taken out past this beyond what they put in wait for you, again every 5 SOL after you approve one: a bot that loses on purpose between planned wins was up 95 SOL in 1,500 runs without the winner check limiting it (security report, round 125) |
| `BIG_WIN_LAMPORTS` | 2 SOL | a payout this big holds that player's withdrawals until you've looked |
| `SPECIAL_DAY_TRIES` | 20 | limits how fast a strong newcomer can farm the special levels |
| `SPECIAL_MAX_STAKE_LAMPORTS` | 200000000 (0.2 SOL) | the biggest stake a player can pick at the special levels (from 0.01 SOL; each also needs ten of it in regular-run bets). A strong player who hides their skill gets a head start at each stake, about 6.6 stakes' worth per prize per account (`node sim/stakes.cjs --net`), so raise it only once accounts are verified |
| `SPECIAL_ENTRY_LAMPORTS` | 50000000 (0.05 SOL) | the stake a special starts at |
| `DUEL_ENTRY_LAMPORTS` | 50000000 (0.05 SOL) | the stake a duel starts at; the winner takes 90% of both stakes |
| `DUEL_MAX_STAKE_LAMPORTS` | 1000000000 (1 SOL) | the biggest stake a player can pick in a duel (the house can't lose on one; a mark is raced only at its stake) |
| `POT_ENTRY_LAMPORTS` | 50000000 (0.05 SOL) | each attempt at the daily pot; all of it goes into the pot, and the house keeps 10% at the close |

**How max bets follow the bankroll.** Free bankroll = hot + cold balances − everything owed (player balances, open
runs at their biggest possible payout, open pots, unsent withdrawals, unclaimed rewards, and SOL set aside for support
until it is credited or sent back: `setAside` in `overview`). A mode's max bet is
`min(MAX_BET, min(MAX_PAYOUT, RISK_FRACTION × free) ÷ the mode's top multiplier)`. Easy also stops at `EASY_MAX_BET_LAMPORTS` (0.5 SOL by default). With 100 SOL free and the values
above: Easy (100× cap) takes 0.05 SOL, Hard (1000×) takes 0.005 SOL. The lobby shows the live limit, and it falls by
itself if the bankroll does.

Daily routine during the beta:

1. `npm run admin -- overview`: free bankroll positive, nothing stuck in `w_queued` or `w_sending`.
2. `npm run admin -- reviews`: approve or reject held withdrawals; look at each hold (`npm run admin -- user <address>`
   shows the runs, the ledger and the tap-precision score), then `release` it or keep it.
3. `npm run admin -- ledger-check`: every balance equals the sum of its ledger lines.
4. Compare the house's take with the model. The tables give an average player 90% back at the first checkpoint and
   less after it, and a good player 97-99%. If, after a few hundred runs, players as a whole are getting back more
   than about 97% of what they bet, something is being beaten: pause and look.

Exit check (two weeks or 2,000 runs, whichever is later): no ledger mismatch, no stuck or doubled withdrawal, the
players' return under the level above, and every review understood.

## Stage 4: opening up

Raise one thing at a time, a week apart, watching the same numbers: `ACCESS=open`, then `MAX_BET_LAMPORTS`, then
`MAX_PAYOUT_LAMPORTS` (with a bankroll to match: keep the biggest single payout under 5% of it), then the review
thresholds. Before `ACCESS=open`, have the security review below done and the licence's requirements (identity
checks via `KYC_WITHDRAW_LAMPORTS` and `npm run admin -- kyc`, deposit limits, self-exclusion) in place.

## Updating the server

`docker compose up -d --build app` while players are on. A run in progress isn't lost: runs live in the database,
Caddy holds requests for up to 30 seconds while the app restarts, the page asks again for up to 30 seconds after a
dropped connection, and the app answers a level, Continue, cash-out or finish it already handled with the same answer
(nothing is played or paid twice). A level that was in flight while the app was down gets the downtime on top of the
late-level allowance (`RESTART_GRACE_MS`, 2 minutes by default), so it isn't voided. Withdrawals mid-send are settled
from the chain after the restart. For anything slower than a quick restart (a database move), pause play first. The old app drains as it stops: requests it's
already working on get their answers, a request that reaches it just then is turned away with "busy, nothing was
changed" (which the page asks again), and background jobs finish the round they're on (a withdrawal being sent, a pot
being settled). It exits as soon as that's done, within `SHUTDOWN_WAIT_MS` (10 s). If the deploy's output shows "shutdown
cut short", something was still running when the wait ran out and was cut off: it's settled the same way as a crash
(levels answered again, sends checked against the chain), but if it happens on every deploy, look at what the log line
names.

A server that gets stuck (its event loop held by a request that never finishes) answers nothing, and Docker's health
check only marks it unhealthy: Compose restarts a container that exits, never one that fails its check. So a watchdog
thread in the server ends it once it has been stuck for `WATCHDOG_MS` (30 s): one log line and one alert ("The server
stopped answering"), then Docker starts it again and it recovers as after a crash. The kill only lands if the server
isn't process 1 in its container, which is why the app service has `init: true`; a server started without it says so
in an alert at every start. If the alert comes more than once, the request in the log lines just before it is the one
to look at.

A release that changes the game's rules (the physics, the paytable, or how a special's, a duel's or the pot's course is
built: anything in `src/engine.cjs`, `paytable.cjs`, `special.cjs`, `duel.cjs` or `pots.cjs`) is handled by itself: a
page left open from the old release is asked to reload before it starts anything, and play begun before the update is
never judged on the new rules. A run, special attempt, duel flight or pot attempt still in progress gets its stake back
(a run past a checkpoint is cashed out at what it had reached), and a duel mark flown on the old course is refunded
instead of being raced on the new one. The day's pot, if it opened under the old rules, takes no new entries and still
pays out at midnight UTC, so ship a rules change soon after midnight UTC to lose the least of the day's pot.

One server runs on a database at a time. A second one pointed at the same database (an old container left running, a
second machine started as a spare) waits up to `SERVER_LOCK_WAIT_MS` (30 s) for the first to stop, then refuses to
start and names it, so a deploy that starts the new server while the old one drains just waits a moment. A server that
has gone quiet for `SERVER_LOCK_STALE_MS` (60 s: a machine that lost power or froze) is taken over with an alert, and if
it comes back it stops itself. To run a spare, keep it stopped until the main one is down.

A new release changes the database's layout as it starts (its migrations, kept in `server/lib/db.mjs`, run once each,
one server at a time). Before you deploy one over a database that holds players' SOL:

1. Take a backup and check it restores (`deploy/restore-check.sh`), so you can go back.
2. Run the upgrade test against the release that's running now: `cd server && UPGRADE_FROM=<its git commit> node test/upgrade.mjs`
   (by default it starts from `origin/main`). It starts that release, plays on it, stops it mid-run with a duel mark
   waiting, the pot open and a withdrawal queued, starts the new code on the same database and checks every balance,
   the ledger, what's owed, the open run, the mark, the pot and the withdrawal. It also checks the new indexes are
   built without stopping bets.
3. Deploy as above. A release that adds `TERMS_VERSION` asks players from before to accept the terms before their next
   bet; they can still cash out a run and withdraw without it.
4. Afterwards, `admin ledger-check` should answer ok.

Going back to the release before (a rollback) is safest from the backup taken in step 1, with play paused, if the new
release had been up only a short while. Started again on the migrated database instead, the older release refuses:
"Refusing to start: this database was set up by a newer release (schema version N; this release knows up to M)". It
doesn't know the newer tables and columns, so it would carry on without them and pay by its older rules. If you've read
migrations M+1 to N in the newer release's `server/lib/db.mjs` and they only add things the older release can ignore,
start it once with `SCHEMA_AHEAD_OK=N` (that exact number; any other still refuses), then take the setting out again.
Otherwise fix forward: deploy the newer release again with the fix.

A migration that would rewrite a big table (the ledger, runs) needs a quiet hour and play paused; one that only adds an
index builds it concurrently (see migration 7), so play carries on.

## Graphs for the operator

Alerts tell you when a line is crossed; graphs show it coming. The server reports its numbers at `GET /metrics` in the
Prometheus text format, for any scraper that reads it (Prometheus, Grafana Agent or Alloy, Grafana Cloud, Datadog,
Better Stack).

1. Make a token of its own: `openssl rand -hex 32`, and put it in `.env` as `METRICS_TOKEN`. It can't be an operator
   or support token, or `TOKEN_SECRET`: the scraper's config sits in more places than you'd like, and it opens nothing
   but the numbers. Restart.
2. Run the scraper on the kit's `edge` network (`networks: [edge]`; never `data`, the database's) and point it at `http://app:8787/metrics` with the header
   `Authorization: Bearer <METRICS_TOKEN>` (and `x-origin-secret: <ORIGIN_SECRET>` if you set that). Caddy answers
   `/metrics` with "not found", so it never leaves the server's network. Every 15 to 60 s is plenty: the money totals
   are read from the database at most every 15 s, and more than 120 scrapes a minute are refused.
3. Build a board and set these alert rules (they come on top of the server's own alerts, sooner):

| Rule | Why |
| --- | --- |
| `soldunk_totals_ok == 0` for 2 min | the money totals couldn't be read: the database is struggling |
| `soldunk_cover_ratio < 1.2` | reserves are getting close to what's owed; top up the cold wallet before bets are refused |
| `soldunk_reserves_lamports{wallet="hot"}` falling for an hour while withdrawals wait | the hot wallet needs a sweep back |
| `soldunk_withdrawal_oldest_waiting_seconds > 600` | a player has waited 10 minutes for their SOL |
| `soldunk_waiting_on_operator > 0` for an hour | a review, a deposit nobody matched or an approval is waiting for you |
| `soldunk_paused == 1` for an hour | something is still paused that you may have meant to turn back on |
| `soldunk_jobs_unwell > 0` | background work is failing (the heartbeat stops too) |
| 5xx share of `soldunk_http_requests_total` over 1% for 5 min | answers are failing |
| `soldunk_event_loop_delay_p99_seconds > 0.2` | the server is overloaded |
| `soldunk_db_connections{state="waiting"} > 0` for 5 min | requests are queueing for the database |
| `rate(soldunk_events_total{event="alert"}[10m]) > 0` | an alert went out: read the log next to the graph |

The numbers name no wallet address, no run and no path a visitor typed: answers are counted by route pattern
(`/api/run/:id`), and anything the server doesn't know is `other`. Money is in lamports.

## When something goes wrong

| What you see | What to do |
|---|---|
| Anything you don't understand involving money | `npm run admin -- pause play deposits withdrawals`. Balances are safe while paused; queued withdrawals wait. Pausing play stops new runs, specials, duels and pot attempts, and a run at a checkpoint can then only be cashed out (going on would be a new stake). A level already in flight is still finished and judged, so nobody is cut off mid-flight (security round 805). |
| "The hot wallet can't pay a queued withdrawal" | Send SOL from the cold multisig to the hot address. The queue sends by itself within seconds. |
| A withdrawal stuck in `sending` | It's waiting for the chain to settle it; it re-sends by itself only once the old transaction can no longer land. If it's stuck for more than 10 minutes, check the RPC provider's status. Never pay it by hand while it's `sending`. |
| An alert says RESERVE_ADDRESSES lists an address the bankroll has never counted | If your team added it, check it is the house's, then `node scripts/admin.mjs reserve-addresses <address>` (a second admin confirms). If nobody did, take it out and treat the `.env` as tampered with, as for COLD_ADDRESS below. Until then max bets don't grow on it. |
| An alert says COLD_ADDRESS changed and sweeps still go to the old cold wallet | If your team changed it (a new multisig vault), check the new address against Squads, then `node scripts/admin.mjs cold-address <new address>` (a second admin confirms with `confirm <id>`). If nobody did, someone edited the server's `.env`: put the old address back, restart, change every secret in that file and look at who can reach the host. Nothing went to the new address. |
| The hot wallet's key may be exposed | `node scripts/admin.mjs evacuate "why"`: it pauses deposits and withdrawals and moves everything in the hot wallet to `COLD_ADDRESS` at once, with the top priority fee (a thief with the key is racing you for it). Then make a new key (`keygen`), put the old address in `RETIRED_HOUSE_ADDRESSES`, restart with the new one, confirm it with `node scripts/admin.mjs hot-address <new address>` (with HOT_PIN on; a second admin confirms with `confirm <id>`), fund it from the cold wallet, then `resume deposits withdrawals`. Neither resumes while the server still runs on the evacuated key (`--force` overrides that, and the alert channel hears it; with two admins a second confirms a forced resume). Players' balances are in the database, not in the key. |
| "arrived from a wallet that has never signed in" | Someone sent SOL straight to the house address. If they sign in with that wallet and report the deposit it's credited automatically; otherwise `npm run admin -- unmatched <signature> <from> credit` after they sign in, or send it back by hand and mark it `refunded`. |
| Alert: "Play paused itself: the house lost ..." (or "The house is down ... half the line") | The house lost more in play than it should by chance: past a fifth of the house's own SOL (the reserves less what players are owed, as it stood when the hour began) in an hour or 35% in a day (`HOUSE_LOSS_HOUR_SHARE`, `HOUSE_LOSS_DAY_SHARE`, never under `HOUSE_LOSS_MIN_LAMPORTS`). It can be luck (a few top wins close together), a payout bug, or an account or a ring of accounts that has found a way to win. New runs and specials are refused; balances, deposits and withdrawals carry on, and duels and the pot don't count toward it. Look at `npm run admin -- report` for the day and `reviews` for accounts far ahead; hold any that look wrong (holds send their withdrawals to review) and pause withdrawals if you suspect a bug. Then `npm run admin -- resume play`; what was lost before then isn't counted again. With two admins, a second one confirms it (`npm run admin -- confirm <id>`): one admin alone can't turn back on play that paused itself, so a stolen token can't keep starting the count afresh. |
| Alert: "Reserves ... are below what players are owed" | Not every player could be paid at once. New bets are already refused. Send SOL from the cold multisig, and check `overview` for why (a big win, a cold wallet that moved). If it doesn't add up, pause withdrawals while you look. |
| Alert: a balance "doesn't match its ledger", or the running total of what's owed "doesn't match a full count" | Something changed a balance outside the server's own path. Pause play and withdrawals, run `ledger-check`, and look at the named accounts' ledgers and the audit log before resuming. |
| Alert: "Operator token ... was used from an address it hasn't used before" | Ask that person whether it was them (a new network, travel). If not, take their token out of `ADMIN_TOKENS` and restart (that alone shuts it out), then read the audit log (`npm run admin -- audit`) for what it did, and cancel any approval request it made. Setting `ADMIN_IPS` stops the alert and keeps every other address out. |
| Alert: "The operator API refused N sign-ins" | Someone is guessing tokens, or a script still uses one that was taken out. Tokens are 32+ random characters, so guessing won't work, but set `ADMIN_IPS` so the API stops answering other addresses at all. |
| Alert: "The hot wallet signed a transaction the server didn't make" | Someone other than the server has the hot wallet's key (or someone on the team sent from it by hand). Deposits and withdrawals are already paused, and the server has already moved what was left in the hot wallet to the cold multisig (a second alert says so; `EVACUATE_ON_UNKNOWN_SEND=0` turns that off, and `admin evacuate` does it by hand). If nobody on the team sent it: make a new hot wallet key (`node scripts/keygen.mjs`), set it, put the old address in `RETIRED_HOUSE_ADDRESSES`, restart, and find how the old one got out before you `resume deposits withdrawals`. The players' balances are untouched; the loss is the house's. |
| Alert: SOL "from a wallet on the blocked wallets list", a withdrawal "held instead of sent", or "An account on the blocked wallets list holds ..." | A sanctioned wallet tried to use the game. Nothing was credited or paid: the deposit is frozen (admin `reviews` lists it under `frozen`), the withdrawal waits in review and can't be approved, the account can't sign in. Don't send anything back or pay anything out: ask your lawyer, who will usually have you report it. Keep the list fresh: update `BLOCKED_WALLETS_FILE` from OFAC or your screening provider and run `blocked-wallets reload`. |
| Alert: "The new BLOCKED_WALLETS_FILE drops N of the M addresses" | Your screening update wrote a much shorter list than the last one, usually an empty file, an error page or a cut-off download. Nothing came off the list: every dropped wallet stays blocked, and anything the new file adds is blocked already. Fix the update and run `npm run admin -- blocked-wallets reload`. Only if the removals are real (a provider's list really did shrink), run `npm run admin -- blocked-wallets accept`; every operator hears that it was accepted. |
| Alert: "BLOCKED_WALLETS_FILE hasn't been updated for N days" or "holds no Solana addresses" | The job that writes the list has stopped, or writes nothing usable. Wallets sanctioned since then can still play. Run the update by hand, look at why the job stopped, then `blocked-wallets reload`. |
| Alert: "A duel between ... was called off because ... is on the blocked wallets list", or "... is on the blocked wallets list and had N entries in the ... pot" | A wallet was put on the list while it had SOL in play. Nothing passed to the other players: each duel stake, and the listed wallet's pot entries, went back to their own accounts, and the listed wallet's SOL stays frozen there. Treat it like the other blocked-wallet alerts: don't pay it out, and ask your lawyer. |
| Alert: "Accounts ... and ... have settled N duels against each other" | One account keeps winning duels from the same other account (or two accounts on one network moved SOL between them). That is how one person passes SOL from one wallet to another, round a hold, a limit or a frozen deposit: one account loses on purpose. The account ahead is held, so it can't withdraw, duel or enter the pot. Look at both accounts (admin `user`, `reviews`: when they signed up, where their SOL came from, whether the losing flights went out at the first ring). If it's two friends playing fair, `release` it (counting starts afresh from there); if not, keep it held and ask your lawyer about the SOL. |
| Alert: "... won N SOL past its own entries in the ... pot, and ... paid X% of that pot" | One account paid for most of a pot (or entered again and again from the winner's network) and another took it. That is the pot's way of passing SOL from one wallet to another. The winner is held. Look at both accounts as for duels above: many entries that went out at once, wallets made the same day, SOL from the same place. `release` it if it looks like a keen player and a good one; otherwise keep it held and ask your lawyer about the SOL. |
| Alert: "The background job ... has failed N times in a row" | One of the server's loops (the withdrawal queue, deposits, pot settlement, the books watch...) throws every time, so what it does has stopped. The alert has its last error; `npm run admin -- jobs` lists them all. Look at the logs, fix the cause (often the RPC or the database), and an alert says when it works again. |
| Alert: "Background work isn't finishing", or the uptime monitor says pings stopped | A job is stuck (a locked table, a call that never returns) or the server is down or frozen. Check `docker compose ps` and the logs, then `npm run admin -- jobs`; restarting the app is safe (sends are recorded before they go out). |
| Alert: "The last good database backup is ... old" or "No database backup has been written" | The backup service stopped or every dump fails. `docker compose logs backup` says why (often the disk, or the database password changed). Fix it, then `docker compose restart backup` writes one at once. |
| Alert: "wasn't copied off the server" | `BACKUP_COPY_CMD` failed (the bucket's credentials, or the network), or with `BACKUP_ENCRYPT_KEY` set the encryption failed (`docker compose logs backup`; usually the key file is missing or isn't a public key), and then nothing was copied. The dump is still on the server; copy it by hand once the command works. |
| Alert: "copied off the server unencrypted" | Set `BACKUP_ENCRYPT_KEY` (see Database above) and `docker compose up -d backup`. Copies already sent stay readable: delete them from the bucket once encrypted ones are there. |
| Alert: "less than half the size of the one before" | Data may be missing, or the dump was cut short. Run the restore drill on that file and on the one before, and compare the totals before trusting it. |
| Alert: "The server's disk is N% full" | Delete old dumps in `deploy/backups` (they should be copied off the server already) or give the server a bigger disk. Postgres stops when the disk fills, and so does the game. |
| Alert: "The database turned away N requests as busy" | Something is holding rows or running long (a slow query, a stuck transaction, an operator's query left open). Players see "busy, try again" and nothing is changed. In the database, `select pid, now() - xact_start, state, query from pg_stat_activity where datname = 'soldunk' order by 2 desc` shows the oldest; a transaction left idle is ended by itself after `DB_IDLE_TX_MS`. The midnight pot payout and the full ledger counts run under the longer `DB_SLOW_MS` (10 minutes); if one of them keeps failing, its job alert says so. If a big report needs longer than `DB_STATEMENT_MS`, run it on a copy (the restore drill makes one). |
| Alert: "The server lost its connection to the database on N requests" | The database restarted or failed over to its standby (managed databases do this for maintenance), or the network between them failed. The server waits a set time for any answer (`DB_STATEMENT_MS` plus 5 s), throws a dead connection away and opens a fresh one, and runs a request again when the loss came before it was saved, so a failover of a second or two goes unnoticed. While the database stays away players see "busy, try again" (nothing was changed), `/readyz` answers 503 so a load balancer stops sending them, and everything carries on by itself once it's back. A request cut just as it was being saved tells the player it can't tell yet whether it went through: the page asks again for levels, Continue and Cash out and gets the saved answer; for the rest they check their balance. If it doesn't stop, check your database provider's status page; nothing needs pausing. |
| Alert: "stopped answering; the server switched to ..."  or "No RPC provider is answering" | The RPC provider is down or too slow. With `RPC_URL_BACKUP` set, calls already moved to the backup; deposits keep being credited only while two providers can confirm each one, so with one backup they wait (they're credited once the provider is back) and with two they carry on; the server tries `RPC_URL` again every `RPC_RETRY_PRIMARY_MS` and says when it is back. With none answering, deposits and withdrawals wait (nothing is lost or paid twice): check the providers' status pages, and add or fix a backup. |
| Alert: "RPC_URL (...) serves mainnet-beta, but NETWORK is devnet" (or any other pair), or the server refuses to start with "serves ..., not ..." or "RPC_URL is a mainnet node but NETWORK is ..." (or "NETWORK is ... but RPC_URL is a ... node") | That provider is on another Solana cluster than `NETWORK`, usually an address copied from another environment's `.env`. The server never uses it: no deposit is credited and no withdrawal sent through it. Set `RPC_URL` (or `RPC_URL_BACKUP`) to a provider for `NETWORK` and restart. Keep each environment's provider keys apart so a test server can't reach mainnet. |
| Alert: "Two RPC providers describe transaction ... differently" | Every deposit is read from two providers (`RPC_URL_BACKUP`, `DEPOSIT_CROSSCHECK_LAMPORTS`), and these two disagree about what it moved. Nothing in it is credited, and the deposit watcher waits at it, while they disagree. Look the transaction up in a block explorer: the provider whose answer doesn't match it is broken or lying. Pause deposits (`npm run admin -- pause deposits`), take that provider out of `RPC_URL` / `RPC_URL_BACKUP`, restart, and resume; the deposit is credited as the chain shows it. A provider that lied may also have lied about withdrawals: run `npm run admin -- reconcile` and compare the hot wallet's balance in the explorer. |
| Alert: "Two RPC providers describe transfer ... from the hot wallet differently" | One provider says a send from the hot wallet (a withdrawal, a sweep, a token sent back) never landed or failed, the other says it landed. It is not signed again, so nothing is paid twice, and it stays `sending` until they agree. Look it up in a block explorer: if it landed, the provider that said otherwise is broken or lying. Pause withdrawals (`npm run admin -- pause withdrawals`), take that provider out of `RPC_URL` / `RPC_URL_BACKUP`, restart, resume, and run `npm run admin -- reconcile`: the send settles as sent. |
| Alert: "A transfer the hot wallet sent looks lost ..., but no second RPC provider answered" | RPC_URL finds a send gone, and the backup isn't answering, so it isn't signed again yet (one provider's word could pay a player twice). It is looked at again on every pass and goes out once a second provider agrees. If the backup stays down, fix or replace it; a player asking about their withdrawal can be told it's being checked. |
| Alert: "... says withdrawal ... landed, but ... still has no sign of it" or "... says it landed, ... says it failed" | The two providers disagree about a send from the hot wallet. It stays `sending`: it isn't shown to the player as paid, and isn't sent again, until they agree. Look the signature up in a block explorer. If it isn't there, the provider that said it landed is broken or lying (it may have taken the transaction without passing it on): take it out of `RPC_URL` / `RPC_URL_BACKUP` and restart; the withdrawal expires and goes out again once the providers left agree, paid once. If it is there and succeeded, take out the other one. Pause withdrawals while you look if more than one is affected. |
| Alert: "Two RPC providers give the house's balances very differently" | One provider says the hot or cold wallet holds far more (or less) than the other. The lower is counted, so the largest bet stays within what the house really holds. Check the balances on a block explorer: the provider whose number is wrong is broken or lying, so take it out of `RPC_URL` / `RPC_URL_BACKUP` and restart. |
| Alert: "No second RPC provider answered for the house's balances" | The backup isn't answering. Balances count at most what both providers last agreed on, so after big deposits the largest bet may stay lower until it is back. Check the backup's status page; if it stays down, add another provider from a different company. |
| Alert: "Two RPC providers disagree about the chain by far more than a provider can lag ..." | The two providers' block heights are further apart than a provider can lag (150 blocks plus `RESEND_HEIGHT_SLACK`), so one is broken, far behind or lying, and there's no telling which. Nothing is signed from the hot wallet until they agree, so withdrawals wait. Compare both with a block explorer, take the wrong one out of `RPC_URL` / `RPC_URL_BACKUP` and restart. |
| Alert: "... says it has never seen transaction ..., but ... has had it since ..." | One provider has hidden a transaction for over 2 minutes that the other has. If it's a deposit, the player is waiting: it is credited once both see it. Look it up in a block explorer; if the first provider is wrong, take it out of `RPC_URL` / `RPC_URL_BACKUP` and restart, and the deposit is credited on its next look. |
| Alert: "... left N of the hot wallet's transactions off its list that ... has had for over ..." | One provider is leaving transactions off the hot wallet's list. The server reads them anyway and credits any deposit in them once both providers agree, so players aren't kept waiting unless that provider also hides the transaction itself (a second alert says so). Look them up in a block explorer; if the first provider is wrong, take it out of `RPC_URL` / `RPC_URL_BACKUP` and restart. |
| Alert: "No second RPC provider answered for the chain's block height" | Nothing is signed from the hot wallet while no second provider answers, so withdrawals and sweeps wait (they go out once one does). Check the backup's status page; with two backups at different companies one outage doesn't stop them. |
| Alert: a deposit took a balance "over BALANCE_MAX_LAMPORTS", or everything owed to players is "over PLAYER_FUNDS_MAX_LAMPORTS" | Someone sent SOL straight from their wallet (past the page, which turns deposits away at the caps) or had two deposits ready at once. It is credited, since it's theirs, and new deposits stay off while the total is over. Nothing is needed unless it keeps happening; raise the cap if the beta is ready for more. |
| Alert: "The hot wallet is now ..., but this database also ran with ..." | The hot wallet key changed (on purpose, or a wrong `HOUSE_SECRET` / key file). If it's the new key you meant: put the old address in `RETIRED_HOUSE_ADDRESSES` and restart, so SOL players' wallets still send there is found, and move what's left in the old wallet to the cold wallet. If it isn't, put the right key back. |
| Alert: "The hot wallet key is now ..., but this server has been running with ..." | With `HOT_PIN` (on by default on mainnet) a start with a key this database hasn't run with pauses deposits and withdrawals; play goes on. If it's the new key you meant (a planned change, or after an evacuation): check the address against the key file you made, `node scripts/admin.mjs hot-address <new address>` (a second admin confirms with `confirm <id>`), put the old address in `RETIRED_HOUSE_ADDRESSES` and restart. If nobody on the team changed it, a `.env` or key file from another server (devnet, staging) was copied in, or someone edited it: put the right key back, restart, and look at who can reach the host. Nothing was paid from the new key. |
| Alert: SOL "arrived ... at ..., a hot wallet the server no longer uses" | A player sent to the old hot wallet address. It is set aside, not credited. If the old key is still only yours (a planned change), credit it: `npm run admin -- unmatched <signature> <address> credit`. If the key got out, check the sender first: whoever has the old key could have sent their own SOL there and taken it back. Then move what's left in the old wallet to the cold wallet. |
| Alert: "Account ... handed in a pot flight ... that repeats the best flight of account ..." | Two accounts handed in the same pot flight: usually one person, or friends passing a good flight round. The copy already counts for nothing (the first account keeps its place). Look at both accounts' reviews and deposits; if they are one person, `npm run admin -- flag <address> <reason>` the extra accounts so they can't enter. |
| Alert: "The server's clock just jumped ..." | Time sync stepped the clock (or the machine was paused). Levels in flight are still judged on a clock that didn't jump. Check that time sync is on and steady (`timedatectl`, `chronyc tracking`); a clock that keeps jumping means the host's time source is bad. |
| Alert: "The server's clock is ... s ahead of / behind the time of the chain's latest block" | Turn on time sync on the host (`timedatectl set-ntp true`, or install chrony). The pot, missions and specials change over at midnight UTC by this clock. If the host's time is right, the RPC provider is far behind the chain: switch `RPC_URL`. |
| A player asks "where is my SOL?" | They can download their own statement on the Wallet page (every change to their balance, as a CSV file). `npm run admin -- money <address>`: what they can withdraw now, each run, special or duel still in play (with what a checkpoint would cash out), withdrawals on their way and their status, and rakeback and mission SOL waiting for them to claim. Pot attempts are in the pot until it closes at midnight UTC. |
| A player asks to stop playing (self-exclusion) | `npm run admin -- close <address> <days> <note>`, or with no days for good. Deposits and bets stop at once; withdrawals, claims and a run already open still work, and the Wallet page tells them until when. Duel marks still waiting for a rival go back to their balance straight away and nobody is matched with them (the reply says how many); a duel a rival is already flying finishes. `reopen <address> <note>` lifts it; before the end date the note is required, a second admin confirms it (`confirm <id>`, when there are two), and the closure then ends 24 hours later, not at once (security round 695). All of it goes in the audit log. |
| An account is beating the house | It's already limited (small bets, no specials) and its withdrawals wait for review. `npm run admin -- user <address>` shows why; `unflag` if it's a fair player on a lucky streak. |
| The server won't start | It prints each setting it needs. On mainnet it refuses to run with anything unsafe (the mock chain, no database, no cold address, no admin token). |
| The database is lost (restoring a backup) | Stop the app, restore the latest backup whose sha256 you noted with `docker compose exec backup sh /restore.sh /backups/<file>.dump <its sha256>` (never `pg_restore` as `soldunk`: the app couldn't read the tables), and start the app. Before it signs anything it reads the hot wallet's transactions the database has no record of: a withdrawal still queued in the backup that was sent after it is matched to its send and marked sent, so it isn't paid twice, and withdrawals are paused. `npm run admin -- behind` lists what's left over: sends to players' wallets that match nothing are withdrawals asked for after the backup, so those balances are too high by that much (it prints the `adjust` line for each; a second admin confirms big ones). With `WATCH_DEPOSITS` on, deposits made since the backup are credited again by themselves (each is keyed by its signature, so none twice); otherwise run `npm run admin -- watch-deposits`. Play since the backup (bets, wins, claims) is gone from the restored database, which is why point-in-time recovery matters: restore to the latest moment you can. When it's all accounted for: `behind done`, then `resume withdrawals`. |
| Alert: "The database is behind the chain" | See the row above if you restored a backup. If you didn't, the hot wallet sent something the server has no record of while it was stopped: someone else may hold its key, so run `npm run admin -- evacuate` and make a new hot wallet key. |
| Alert: "… of a token (mint …) arrived at the hot wallet" | A player sent USDC or another token to the house's address by mistake (the game only takes SOL, so it isn't credited). Check the sender is the player who wrote in (`npm run admin -- tokens`), then `npm run admin -- tokens return <signature>`: it goes back to the token account it came from, and the hot wallet pays the small fee. If the alert says the sender is on the blocked wallets list, take legal advice first and mark it with `tokens done <signature> kept "<why>"`. |
| Alert: "… SOL reached the hot wallet in … with no transfer the server can read" | SOL arrived without a System transfer: someone closed an account (wrapped SOL, a token account) into the house's address, or a program paid out to it. Nobody can be sure whose it is, so it is set aside under the wallet that paid the fee, never credited. Open the signature in an explorer. If it is a player's, credit it by hand (`npm run admin -- adjust <player> <lamports> "<signature>"`) or send it back; then `npm run admin -- unmatched <signature> unexplained:<payer> refunded "<what you did>"` (or `ignore`). |

## The money report

`npm run admin -- report [from] [to]` gives the money by UTC day (days written YYYY-MM-DD, `to` included; the last 30 days
by default, at most 400), straight from the ledger: what was staked and paid back on the house's games, what duels and the
pot took in, paid out and kept, the rewards paid (missions, trophies, rakeback), deposits, withdrawals and operator
credits, gross gaming revenue (staked less paid back) and net revenue (less the rewards). Add `--csv` for a spreadsheet
file (`> report.csv`). This is what a tax return and a licence's periodic reports are built from; your accountant will
say which figures they need. Money still in an open pot or a waiting duel mark counts as kept until it settles, so the
pot's and duels' figures settle a day later. A ledger kind the report doesn't sort is listed under `other` and named
when you run it: tell whoever maintains the server.

## Looking into a complaint

Every run, special attempt, pot attempt and duel flight keeps the taps of each level as it was handed in (the table
`run_taps`), beside its seeds. `node scripts/admin.mjs run <run id>` (or `GET /api/admin/runs/<id>`) shows the run's
record, the ledger lines it moved (the bet or entry names the run), any review (a void says why), and a replay: each
level flown again from the seeds and the taps on this server's engine, beside what was recorded, and for runs and
specials what it should have paid against what it did. `consistent: true` means the replay matches the record and the
payout. A voided level's taps are kept too, so a void for timing can be shown (the replay's ticks are the flight's
length at the game's speed). For a duel, `other` is the other flight's id. The server seed of a run still open stays
hidden. A run played on another engine version names the release to replay it on (keep old releases' commits).
Runs from before taps were kept have none to replay. A player finds the run id in their statement download (the run
column, beside the bet or payout). How long you keep these records is a licence question: ask your lawyer (several years is common).

## A player asks for their data

Data protection law (GDPR in Europe, the UK's version, California's CCPA and others) lets a player ask what you hold on
them, usually with an answer due within a month. Signed in, a player can download their own copy from
`GET /api/me/export` (three an hour): their account and play record, every ledger line, deposit, withdrawal, run (with
its taps) and pot entry. It leaves out the anti-cheat checks, holds, reviews and the operator's actions. For a request
that comes by email, `node scripts/admin.mjs export <address> [file]` (or `GET /api/admin/users/<address>/export`; a
support token can do it) writes the operator's copy, which adds the reviews, the operator's actions, deposits set aside
and the withdrawal reasons; the file is written readable by you only, and the export goes in the audit log under your
name. Both name no operator and hold no IP address (only the logs have those), and shorten every other player's wallet
address. Before sending one: check the request comes from the wallet's owner (ask them to sign in and download it
themselves, or to sign a message with the wallet), and ask your lawyer what you must hand over and what you may hold
back (the anti-cheat checks and reviews are left out of the player's own copy for that reason). The file says it is
complete on its last line (`"complete": true`); one without it was cut short, and the CLI saves it as `.partial`.

## A player lost their wallet, or its key was stolen

A balance belongs to a wallet, so a player who loses theirs (a lost phone with no seed phrase) or whose key was stolen
can't reach it. Don't use `adjust` for this: it moves money on one word and at once. A move takes two admins and then
a wait (`MOVE_WAIT_HOURS`, 72 by default, at least 24 on mainnet):

1. The player signs in with their new wallet, so it is theirs, and proves to you who they are. Decide what proof is
   enough before launch (an identity check matched to the account, the amounts and dates of their deposits, the
   wallet they paid in from); someone posing as the player is the risk here, so a request made only by email isn't.
2. `node scripts/admin.mjs move <old> <new> lost|stolen "<how they proved it>"`, and a second admin confirms it
   (`confirm <id>`). The old wallet is signed out everywhere and you get an alert. The request and the alert show
   how far the old account is ahead of what it put in and any withdrawals a winner review held or a person turned
   down: a move asked for soon after a withdrawal was turned down deserves a closer look at the proof.
   - lost: if the old wallet signs in during the wait, it isn't lost: the move is cancelled, with an alert. Ask the
     player; if the request didn't come from them, someone tried to take their balance.
   - stolen: the old wallet can't sign in from now on, during the wait or after.
3. `node scripts/admin.mjs moves` lists what's waiting. After the wait, `moves finish <id>` moves the whole balance
   (a `move-out` line, and a `move-in` line for the player's own money, what the old wallet put in and hadn't taken
   out, with any winnings beyond that as `move-win`, so the winner reviews still see them on the new wallet), carries
   a limit, a hold or a closure over, and the record the winner check, the tap check and the new-account rules judge
   by (bets, results, tap score, the account's age), and closes the old account for good. If the two accounts' play
   together would be limited, the new one is. It refuses while the old account has a run in play, a withdrawal on its way, a duel mark waiting or
   attempts in a daily pot that hasn't settled (its prize or refund goes to the old account at midnight UTC).
   `moves cancel <id> "why"` stops one.

Rakeback, mission and trophy SOL the player could claim is claimed for them when the move finishes (rakeback,
mission and trophy lines on the old account) and moves with the balance as winnings: don't pay rewards by hand with
`adjust`, which counts as money the player put in. What can't be claimed yet (trophy SOL their bets don't cover yet,
rakeback building toward the next level) stays on the closed account. The old account stays closed for good: the server
refuses to reopen it or to credit it with `adjust` (a lost wallet may be someone else's now, and a closed account can
still withdraw), so anything owed to the player goes to the new wallet. SOL the old wallet sends while the move is waiting
is handled as soon as it lands: from a "lost" wallet it cancels the move (someone still holds that wallet, as if it
had signed in) and is credited as usual; from a wallet reported stolen it is set aside, not credited and not moved,
with an alert to check with the player another way before you finish the move. While the move waits, set-aside SOL
can't be credited to that account (`credit`, or `credit-to` it from another sender): it would go with the move before
you've decided whose it is, so finish or cancel the move first. SOL that arrives later from a moved wallet isn't credited to anyone; it is set aside with an
alert (from a stolen wallet it may be the thief's: take advice before crediting it to the player).

## A player sent SOL from an exchange or another wallet

The server credits SOL to the wallet that sent it. SOL a player withdraws from an exchange, or sends from a second
wallet that never signed in, arrives from an address that isn't theirs, so it is set aside (`reviews` lists it) and
nobody is credited. Sending it back usually loses it: an exchange's sending address isn't the player's account there.

1. The player opens Wallet, taps "Sent SOL from an exchange?" and pastes the transaction id. That is a claim, not a
   credit: anyone can read a transaction on chain, so several players may claim the same one. You get an alert, and
   `reviews` shows who claimed it. A player has at most five open claims.
2. Ask the player for proof: the exchange's withdrawal record showing this transaction id, the amount and time, in
   their name (or, for their own second wallet, a signed message from it or that wallet signing in).
3. `node scripts/admin.mjs unmatched <signature> <from> credit-to <player> "what proof you saw"`, and a second admin
   confirms it (`confirm <id>`), whatever the amount. The player is credited a normal deposit line, and the set-aside
   deposit is marked settled.

Sending a claimed deposit back (`refunded`) or ignoring it needs a reason. A set-aside deposit that was settled any way
(credited to a player, sent back, ignored after a manual credit) is never credited to its sender later, even if that
wallet signs in, so don't fix one with `adjust` and leave it open: settle it with `ignore` and a note.

## The sign-in key leaked

`TOKEN_SECRET` signs players' sign-in tokens. On its own it can't be used to take a balance: the server keeps every
sign-in it gives out (a hash of its id, on the player's record) and takes no token whose sign-in isn't there. A token
with a good signature that the server never gave out is refused and raises an alert ("A sign-in token with a good
signature that this server never gave out"). Unless you have just restored the database from a backup (then the
players who signed in after that backup simply sign in again), that alert means `TOKEN_SECRET` is known to someone
else. Change it anyway:

1. Make a new value (`openssl rand -base64 36`) and put it in place of `TOKEN_SECRET` wherever the server's settings
   are kept. Keep the old value nowhere.
2. Restart the server. Every player is signed out and signs in again with their wallet; nothing else changes. The
   "same network" checks on duels and pots (which also use this key) start afresh, so for a few days they hold fewer
   pairs.
3. Work out how it leaked (an `.env` committed or pasted, a log, a copy of the deploy folder, a former team member) and
   close that, then look at `admin audit` and the alerts for anything else from that time.

After an upgrade to this version every player is signed out once: tokens from before it can't be checked.

## Before opening to the public

- An independent security review of `server/` (the money paths in `lib/payments.mjs` and the withdrawal and deposit
  routes first). `server/SECURITY.md` lists what was designed against and what is still open.
- A load test: 200 players in parallel against the devnet deployment.
- A restore drill: restore the database backup to a fresh server and check `ledger-check` and `overview`.
- Real players' tap-precision numbers: recalibrate the bot check's bounds (`lib/botcheck.mjs`) from them.
- `npm audit --omit=dev` in `server/`: it reports 2 moderate issues, `stream-json` inside the RPC client of
  `@solana/web3.js` 1.x, and jayson for using it. The server never loads `stream-json` (web3.js uses only jayson's
  browser client), and `test/deps.mjs` fails if that changes; `uuid`'s issue is fixed by an override in
  `package.json`. If the audit lists anything else, read it before opening. Upgrading web3.js to 2+ would clear these
  too, but rewrites the chain code: only with the whole server suite run on it.
- Tell players, on the site and in the help or terms, to sign in only at your own address: a look-alike site can show
  the same "Sign in to SOL DUNK" request, and whoever holds that signature can play the player's balance (for example,
  lose it to themselves in a duel), even though withdrawals only go to the player's own wallet. Wallets show the site
  asking on the first line of the sign-in message (`DOMAIN` sets it): players should check it is your domain.
  Wallets with Sign In With Solana (the Wallet Standard's `solana:signIn`, which Phantom, Solflare and Backpack have)
  are asked to sign in that way: the wallet writes the message itself and checks its domain against the page it is on,
  warning the player on a look-alike site, and the server takes only text that names your domain, the player's own
  wallet and this sign-in's one-time code (`test/siws.mjs`); one that names another site raises a `signin-mismatch`
  alert, which means a look-alike site is asking your players to sign in. It comes at most once every 10 minutes for
  all wallets, with how many were refused (anyone can hand these in from fresh wallets for free, so one alert per wallet
  could bury the rest; `test/signin-alerts.mjs`); every refusal is still in the log. Wallets without it (and Ledgers, which sign
  the never-sent transaction) still sign the plain message, so the warning to players above still matters.
