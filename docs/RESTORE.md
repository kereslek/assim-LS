# Restoring the data branch from a backup

This file is public, like the repo: it holds no private data. Every backup is sealed: without the passphrase it
is unreadable.

## What is kept, and where (the owner's decisions, 15 Nov 2026)

| Tier | Where | Kept | Made by |
|---|---|---|---|
| Hourly | Actions artifact `backup-<stamp>` | 2 days | `backup.yml`, which `loop.yml` dispatches once after each scan (economy pace, three a day, since 25 Dec 2026), or when it starts and every 2 hours (full pace; the home server does too); `watchdog.yml` starts one when the last is 26 hours old |
| Daily | folder `<stamp>/` on the `backup` branch | the first copy of each UTC day for 90 days | `backup.yml`, on the day's first copy |
| Weekly | the same folders | the first copy of each ISO week for 365 days | (kept by the same rule) |

- **The rule:** `scripts/backup.mjs` `planRetention` keeps every folder of the last 48 hours, each day's first for 90 days, each week's first for a year, and always the newest. Each daily commit drops what the rule lets go. On the 1st of each month `backup-trim.yml` folds the branch's history into one commit with the same folders (tag `backup-pre-trim-YYYYMMDD` first) and deletes all but the newest 2 pre-trim tags.
- **At most one scan lost at economy pace:** every scan's data is copied within minutes of its publish (at full pace a copy lands every 2 hours, so at most about 2 hours of passes). When the loop is down, nothing new is made, so there is nothing new to lose.
- **A stamp** is `YYYY-MM-DDTHHMMZ` (UTC): the time the copy was taken. A folder holds the data branch's files (`live.json`, `history.json`, `snapshots.json`, `backtest.json`, `log.json`, `lock.json`) and `lock/` (the repo's lock files); once a week also `d1/archive.json`, the D1 archive's sealed copy (below). Every hourly copy (from 20 Dec 2026) also holds `cache/market.json`, the market caches' sealed copy ("The market caches" below); the branch's folders never do (its size).
- **Size (15 Nov 2026):** one copy is about 10.2 MB, about 7.6 MB stored by git. The branch's folders come to about 130 copies, about 1.3 GB, or about 1.0 GB stored. The hourly artifacts add about 0.6 GB outside git.
- **Drill:** `restore-drill.yml` runs on Sundays and on dispatch. It decrypts the newest hourly copy and the newest branch folder, checks them against `docs/DATA.md`, rebuilds each as the data branch, has the loop's own code restore it and start a dry-run pass, and compares the counts with the live data. Public log: pass/fail, counts and ages only.

## When to restore

Only when the data branch itself is bad: a pass published broken or emptied files, or the page shows history that
is gone. A stale page is not a reason: that is the loop or the watchdog, not the data. **A real restore needs the
owner's explicit yes.** Claude may run the dry run at any time.

## Steps (the owner, or Claude after the owner's yes)

1. **Pick the stamp.** It must be from before the bad pass.
   - Branch folders: the `backup` branch on GitHub lists them by name.
   - Hourly copies: Actions → `backup` runs → each run's artifact `backup-<stamp>`.
   - Claude lists the stamps (names only): `gh api repos/kereslek/assim-LS/git/trees/backup --jq '.tree[].path'` and `gh api 'repos/kereslek/assim-LS/actions/artifacts?per_page=100' --jq '.artifacts[].name'`.
2. **Stop the loop, so it cannot publish over the restore.**
   - Disable the watchdog and the loop: Actions → `watchdog` → ⋯ → Disable workflow, then the same for `loop`. Claude: `gh api -X PUT repos/kereslek/assim-LS/actions/workflows/watchdog.yml/disable`, then the same for `loop.yml`.
   - Cancel the running loop run: Actions → `loop` → the running run → Cancel. Claude: `gh api -X POST repos/kereslek/assim-LS/actions/runs/<id>/cancel`.
   - The restore refuses while a loop run is queued or in progress.
3. **Dry run first.** Actions → `restore` → Run workflow, with `stamp` = the stamp and `dry_run` ticked (the default). The log must say every check passes and `dry run; would tag the data branch's tip as data-pre-restore-…, then replace the data branch with backup <stamp>; pushed: no`.
4. **Restore.** Run `restore` again with the same `stamp`, `confirm` = `RESTORE <stamp>` typed exactly (for example `RESTORE 2026-11-15T0911Z`), and `dry_run` unticked.
   - It tags the current data branch as `data-pre-restore-<now>` and reads the tag back.
   - Then it replaces the data branch with the backup (one commit with no parent, pushed with a lease on the tagged tip) and reads it back with the lock.
   - If the branch moved in between, it stops and restores nothing: run it again.
5. **Fix the cause before the loop runs again.** If a code change caused the bad pass, the fix goes into `loop/PIN` first.
6. **Start the loop again.**
   - Enable `loop` and `watchdog`.
   - Dispatch `loop` with mode `live`: Claude runs `gh api -X POST repos/kereslek/assim-LS/actions/workflows/loop.yml/dispatches -f ref=claude/ecstatic-dirac-wkrqja -f 'inputs[mode]=live' -f 'inputs[by]=manual'`.
   - The loop restores its state from the restored data branch at its start ("data branch present: yes; files restored …").
7. **Check.** The page shows the restored data with its own times, then a new pass. A `restore-drill` run passes.
8. **Later, with a yes:** delete the tag `data-pre-restore-<now>`. It holds the bad data, sealed.

## What Claude does and does not do

- **Does, without asking:**
  - runs `backup.yml`, `restore-drill.yml` and the restore's dry run;
  - lists stamps (names only);
  - reads the drill's pass/fail and counts.
- **Does only on the owner's explicit yes:**
  - a real restore (steps 2 and 4);
  - deleting a `data-pre-restore-*` tag;
  - `backup-trim` by hand.
- **Never:**
  - opens a backup's contents in the session (decryption happens in Actions only);
  - passes a private value as a workflow input. The stamp and the confirmation text are not private.

## If the backup branch itself is damaged

- A bad trim: the tag `backup-pre-trim-YYYYMMDD` holds the branch as it was before. Restoring it is a push of that tag's commit to `refs/heads/backup`, which needs the owner's yes.
- The hourly artifacts are independent of the branch for their 2 days.

## The D1 archive (`assim-ls-archive`): its sealed copies and its restore (the owner's yes, 11 Dec 2026)

The archive (docs/DATA.md "D1 archive") keeps for good what `history.json` lets go: hours older than 14 days and days older than a year. Before this, it was in no backup: it could be rebuilt from `history.json` only for what that still holds.

**The copy**

- **What:** every table (`pools`, `pool_day`, `pool_hour`, `meta`, `schema_migrations`, and from migration 3 the raw scraped facts `raw_exact_day`, `raw_tvl_day`, `raw_gt_day`, `raw_price_day`, `raw_day_block`: docs/DATA.md "D1 raw", and from migration 4 `pool_score_day`, what the page showed each day: "D1 scores"; a copy from before a migration has none of its tables and is whole), its schema (`sqlite_master`) and every row, as one sealed file `<stamp>/d1/archive.json` in the dated backup folder. Sealed with the lock under the folder's `keys.json` owner slot (the private key, like the owner files: a guest's market key does not open it), gzip first, each table stored by columns. Inside: each table's row count and a SHA-256 over its rows in key order (`lib/d1backup.mjs`).
- **How it is read:** through the archive's own REST client, read-only: each table in its primary key's order, 2,500 rows a request, each page after the last key (never `OFFSET`), so D1 reads each row once. Before reading, an estimate from per-pool `MIN`/`MAX` seeks (about 5 rows a pool).
- **When:** once an ISO week. The backup run that adds the day's first copy to the backup branch makes it while no folder of this ISO week there holds one, so a copy that fails is tried again with the next day's first copy (that run ends red; the data copy is never affected). Every backup run started by hand also makes one: it reaches the branch only if it is the day's first copy, otherwise it stays in that run's hourly artifact for 2 days. `scripts/backup.mjs` `d1Due` decides; `D1_EVERY = 'day'` would make it daily.
- **Why weekly:** every copy already holds `history.json` (14 days of hours, a year of days), so an archive copy up to a week old (two, with a failed week) loses nothing: the archive comes back as that copy plus `d1 import` of the restored `history.json`. Each copy reads the whole archive again and adds its full size to the backup branch again: weekly costs a seventh of daily in both.
- **Kept:** in the same folders under the same rule (`planRetention`). A week's copy is normally in the week's first folder (Monday's first copy), kept a year; a retry on a later day sits in a folder kept 90 days.
- **Read budget** (D1's free plan: 5,000,000 rows read a day): one copy reads about the archive's rows. A copy is refused above **1,500,000 rows read** (30% of a day), checked against the estimate before reading and against D1's own count while reading: nothing is written then. The archive grows by about 7,500 rows a day (about 300 pools' hours and days), the raw tables by about 1,400 and the daily scores by 300, so the copy reaches that cap around **early April 2027** (the scores bring it forward by about 4 days); before then the owner picks: (a) copy each closed month of hours once and carry it forward (an hour no longer changes after about 16 days), or (b) D1's paid plan (costs money).
- **Size:** a sealed copy over 45,000 KB is not written (GitHub warns at 50 MB a file, refuses 100 MB). At about 9 bytes a row, the cap's 1,500,000 rows would be about 13 MB.
- **The first copy** (backup run 48877565122, 11 Dec 2026, by hand): 274,904 rows (`pools` 623, `pool_day` 77,640, `pool_hour` 196,619, `meta` 20, `schema_migrations` 2), 277,924 rows read (5.6% of a day) in 116 requests and 28 s, sealed 2,455 KB. `restore-check` (d1 run 48877773286): 5 of 5 tables the same as the database, row for row; the restore's dry run (d1 run 48877958212): the database lacks none of its rows.
- **Checks:** the backup run opens the sealed copy again with the lock and compares every table's rows and checksum with what it read before it writes the file; its rehearsal checks the copy is an envelope sealed within 30 minutes after the stamp. The weekly `restore-drill.yml` opens the newest archive copy on the branch, recomputes every table's rows and checksum, and fails if it is over 8 days old (no D1 reads). By hand, `d1.yml` mode `restore-check` does the same and then reads the database again and compares it row by row, per table: the same (and their checksums, copy = live), new since the copy, revised since (its `revisions` counter moved: the archive's own rule), filled since, bookkeeping (`meta`'s counters), missing from the database, absent from the copy, differ. Any missing, absent or differing row fails it. It reads the whole archive again, so it runs only on dispatch.

**Restoring the archive (only on the owner's explicit yes)**

When: the archive lost rows or a table, or the database is gone or unusable. A wrong figure is the sanity fix's job (`d1.yml` `audit`/`fix`), not a restore's.

1. **Pick the copy.** Names only: `gh api 'repos/kereslek/assim-LS/git/trees/backup?recursive=1' --jq '.tree[].path | select(endswith("/d1/archive.json"))'`. An hourly artifact `backup-<stamp>` holds one when that run made it (its log says `d1 copy due: yes`).
2. **Check it:** Actions → `d1` → mode `restore-check`, `stamp` (empty: the newest on the branch), `db` = `assim-ls-archive`. Rows "missing from live" are what a restore brings back.
3. **Dry run:** mode `restore`, the same `stamp` and `db`, `confirm` empty. It lists per table what the database lacks and how many days of the write budget that takes, and ends with the exact confirmation text.
4. **Restore:** the same with `confirm` = `RESTORE D1 <stamp> INTO <db>`, typed exactly. It writes only the rows the database lacks (`ON CONFLICT DO NOTHING`: nothing is ever overwritten, the archive's rule) and refuses, writing nothing, if the database's schema version is older than the copy's (run mode `setup` first) or newer than this code knows, or if a pool has another `pool_key` there than in the copy (restore into a new database instead). A copy older than the database's schema restores as it is (from 25 Dec 2026): migrations only ever add tables and columns that may be null, and the tables it lacks stay as they are.
   - **Into the existing `assim-ls-archive`** (rows lost): the loop may keep running.
   - **Into a new database** (`db` = an `assim-ls*` name, for example `assim-ls-archive-restore`): the job creates it and applies `db/schema.sql`, then fills it. The loop and the Worker use the database named `assim-ls-archive`, so to replace a broken one (each step on the owner's yes): delete it in the Cloudflare dashboard, run mode `setup` (a new empty `assim-ls-archive`), restore into it, then redeploy the Worker (`worker.yml`) so it binds the new database.
   - **The write budget:** D1's free plan writes 100,000 rows a day for the whole account. A restore takes what is left of 68,000 after the day's own writes and stops there: run it again after 00:00 UTC each day until it says `complete`. The whole archive (about 275,000 rows in Dec 2026) takes about 5 days. D1's paid plan would take one run (costs money: the owner's call).
5. **Bring back the newest days:** mode `import` (the data branch's `history.json`: 14 days of hours, a year of days).
6. **Check:** mode `restore-check` against the restored database (every table passes; a database the restore created shows its migrations as bookkeeping), then mode `verify`.

**What Claude does and does not do here**

- **Without asking:** a backup run by hand (it makes a copy), `restore-check`, the restore's dry run, listing stamps.
- **Only on the owner's explicit yes:** a restore that writes; creating or deleting a database by hand; switching the copies to daily.
- **Never:** opens a copy in the session (they are opened in Actions only); prints a value, a pool or an id.

## The market caches (`out/cache`) and the raw facts in D1 (the owner's "so we don't have to re-scrape everything", 20 Dec 2026)

The loop's `out/cache` holds public market data that is slow to read again: each token's daily and hourly price history (`history.json`, `history-1h.json`), the CoinGecko universe, the v3 pools' creation events (`v3-created-<chain>.json`: a cold pool-list rebuild reads them all again), the verified-contract checks, the senders' fingerprints, the token links, the v4 book, the API day counts (CoinGecko's monthly mark). It lives only in GitHub's actions cache (`loop-cache-*`, evicted after 7 days unused, lost on a miss) or on a server's disk. `snapshots.json`'s caches (`sx` exact days, `tv` TVL readings, `gt` candles) are sealed on the `data` branch and in every backup, but keep a window only (a year; a pool 30 days after its last scan). Two layers keep them:

1. **The raw tables in D1** (docs/DATA.md "D1 raw: the scraped facts"): every exact day, TVL reading, candle day, settled price day and day block the scanner read, kept for good. **Restore first is automatic:** a pass that finds a cache entry missing (a new host, an empty actions cache, `snapshots.json` lost, a pool back after 30 days) fills it from D1 before it asks the network. Nothing to do by hand while D1 is there.
2. **The sealed copy `<stamp>/cache/market.json`** (`scripts/cachecopy.mjs`): every backup run restores the loop's newest actions cache (read-only) and seals its market files (each one's exact text, size, SHA-256 and time; the keyed RPC counters and the D1 raw memory are bookkeeping, left out) with the lock under the folder's `keys.json` owner slot, the D1 copy's key; it is opened and checked again before it is written; over 45,000 KB it is not written. So it is in every hourly artifact (2 days), in R2's `data/latest/` (the newest hourly copy, at most about 2 hours behind) and in the vault's nightly folders; **never on the backup branch** (`daily --without cache`): the first copy (backup run 50687090608, 20 Dec 2026) was 11 files, 52,704 KB, sealed 22,827 KB, which on the branch would add about 1.2 GB a year to it and to every code bundle in R2 (the 5 GB guard within months). In R2 (offsite run 50687713207, forced, 20 Dec 2026): `data/latest/cache/market.json` 23,375,022 bytes; the bucket 1.18 GB with 22 objects. Never plaintext off GitHub. A cache miss copies nothing (`market caches: none in GitHub's actions cache`); a failed seal ends the backup run red, never its data copy. Checks: the backup run's rehearsal (an envelope sealed within 30 minutes after the stamp); the Sunday drill opens R2's copy and recomputes every file's size and checksum (`r2 restore` fails on a broken copy; a copy from before it passes). **On a server** the loop's `out/cache` is on its own disk and GitHub's actions cache goes stale; layer 1 still holds the slow facts (an open point: the server's caches are not sealed into the backups yet).

**Restoring the caches onto a new host** (a new server, or GitHub's cache gone):

1. Nothing for the exact days, TVL readings, candles and hourly prices: the first pass restores them from D1 (its public line: `d1 raw: … · M rows restored (…)`).
2. The rest of `out/cache`, from the newest copy (R2's `data/latest`, the vault's, or a backup folder): `LOCK_PASSPHRASE=… node scripts/cachecopy.mjs check --backup <folder> --lock lock` (every file's size and checksum), then `node scripts/cachecopy.mjs open --backup <folder> --lock lock --to out/cache` (on the server: `--to /opt/assim-ls/state/cache`, as the user `assim`). A file already there is kept unless `--force`. Then start the loop.
3. **If D1 is lost too:** restore the archive from its copy ("Restoring the archive" above: the raw tables come with it), or rebuild them from the newest `snapshots.json` and caches: `d1.yml` mode `setup`, then mode `raw-backfill` (only what D1 lacks, within the day's 30,000 raw rows; run it again each day until it says `complete`). Days older than those caches' windows come back only from a D1 copy.

**What Claude does and does not do here:** without asking: backup runs (they make the copy), `cachecopy.mjs check` in a job, `d1.yml` `raw-backfill`; only on the owner's yes: `open` onto the live server's cache folder, a D1 restore that writes; never: opens a copy in the session or prints a file's content.

## Off-site copy (R2) (the owner's request, 12 Dec 2026)

Assume GitHub could lock the account without warning: the repository, the `data` and `backup` branches, the artifacts and Actions would all go at once. Once a UTC day, and with fresh data after every later backup that day, `offsite.yml` (`scripts/offsite.mjs`, `lib/r2.mjs`) copies everything needed to start again into the Cloudflare R2 bucket **`assim-ls-backups`** (private: no r2.dev URL, no custom domain), which the owner's vault pulls nightly (`tools/vault/75-assim-ls.sh`).

**Status: running since 12 Dec 2026.** The owner added the bucket and its Object Read & Write token (`ASSIM_R2_RW_*`); the first verified copy was offsite run 49003996305 (`offsite: code 332 MB (refs 4), data 2026-12-12T1720Z, archive 2026-12-12T1729Z, 19 files, 0.35 GB in bucket, verified`). `CF_API_TOKEN` still has no R2 permission (not needed). rclone is the pinned official release (v1.68.2, its zip checked against rclone's SHA256SUMS): Ubuntu's 1.60 package cannot upload to R2 (501 NotImplemented). If the R2 keys ever stop working, the runs after a backup skip without a red mark and the scheduled and dispatched ones end red with `offsite due: no (R2 not reachable with the credentials here: auth; …)`.

**The owner's step (done 12 Dec 2026; kept for a new bucket or token: a token for this bucket only, so nothing here can reach the other project's buckets)**

1. Cloudflare dashboard → **R2 Object Storage** → **Create bucket** → name `assim-ls-backups`, location Automatic (or the hint Eastern Europe), storage class Standard → **Create bucket**. Leave public access as it is: the bucket → **Settings** → *Public access*: R2.dev subdomain disabled, no custom domain.
2. **R2 Object Storage** → **Manage API tokens** (on the R2 overview page) → **Create API token** → permission **Object Read & Write** → *Apply to specific buckets only*: `assim-ls-backups` → TTL Forever → **Create**. The page shows an Access Key ID and a Secret Access Key once.
3. GitHub → kereslek/assim-LS → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**: `ASSIM_R2_RW_ACCESS_KEY_ID` = the Access Key ID; again for `ASSIM_R2_RW_SECRET_ACCESS_KEY` = the Secret Access Key. (Never paste them into a chat.)
4. For the vault, the same as step 2 with **Object Read only**: its keys go into the vault's `/etc/vault/secrets.env` (`ASSIM_R2_ACCESS_KEY_ID`, `ASSIM_R2_SECRET_ACCESS_KEY`, `ASSIM_R2_ENDPOINT` = `https://<account id>.r2.cloudflarestorage.com`, shown on the token's page).
5. Tell Claude "done": it dispatches `offsite` (mode `probe`, then `run` with `force`) and checks the log.

The alternative, adding *Account → Workers R2 Storage → Edit* to `CF_API_TOKEN`, also works (the probe then creates the bucket itself and confirms public access is off), but that token could then reach every bucket of the account; the code refuses any bucket but `assim-ls-backups` either way.

**What the bucket holds, exactly**

| Key | What | Kept |
|---|---|---|
| `code/latest.bundle` | `git bundle create --all` of a `git clone --mirror`: every branch (`refs/heads/*`: the code, `data`, `backup`) and tag, all history; `git bundle verify` before upload | replaced daily |
| `code/weekly-<YYYY-MM-DD>.bundle` | the same, on Sundays (UTC) | the newest 4 (only `weekly-*.bundle` keys are ever deleted) |
| `data/latest/…` | the newest sealed data backup folder (the newest hourly artifact `backup-<stamp>`, else the backup branch's newest folder), byte for byte: it stays sealed; with it the market caches' sealed copy `cache/market.json` ("The market caches" above) | replaced by the day's copy and by every data refresh after a newer backup (keys it lacks are removed first) |
| `archive/latest/d1/archive.json`, `keys.json`, `lock/lock.json` | a fresh sealed export of the D1 archive (`scripts/d1.mjs backup`, the owner slot, read-only on D1, the same 1,500,000-row cap), with the `keys.json` and lock it is sealed under, so it opens on its own | replaced daily; when the export fails the previous one stays, marked `stale` (the run ends red, the rest uploads) |
| `HANDOVER.md` | the default branch's | replaced daily (kept if the branch loses it) |
| `MANIFEST.json` | uploaded last: `{version, project, created_utc, code {file, branch, head, refs}, data {dir, stamp}, archive {dir, stamp, stale}, files [{path, size, sha256, time_utc}]}`; `files` lists every other object | written by the day's copy; rewritten by each data refresh (`data.stamp` and `files`; `created_utc`, `code` and `archive` stay the day's copy's) |

**When and checks**

- `workflow_run` after each successful `backup` run (one after each scan at economy pace; every 2 hours at full pace). The first of a UTC day makes **the day's copy** (everything above). Every later one that day is a **data refresh**, when the newest hourly copy's stamp is newer than the manifest's `data.stamp` (the workflow lists the artifact names first, so a run with nothing newer downloads nothing): the new folder's files go up into `data/latest/`, the keys it lacks are deleted, then `MANIFEST.json` is rewritten and uploaded last, and checked like the day's copy. So R2 holds data as new as the newest backup (the vault: one night's pull, under about 24 hours). Public log: `offsite data refresh: data 2026-12-12T1920Z (was 2026-12-12T1720Z), 14 files, 1.69 GB in bucket, verified`, or `offsite data refresh: no (quiet window 00:30-03:30 UTC)` / `no (not newer: …)`.
- **Quiet window, 00:30–03:30 UTC:** no run starts in it (the vault pulls at 03:00 Budapest: 02:00 UTC in winter, 01:00 in summer), so a nightly pull never sees a half-replaced `data/latest`. The day's copy is made by the first run after 00:00 UTC that starts before 00:30, else by the first after 03:30; the vault's 48-hour age limit leaves room either way. No cron since 25 Dec 2026: `watchdog.yml` starts it when it has not run well for 26 hours; `workflow_dispatch` with `force` makes the day's copy again at any hour (also in the window: a deliberate act). Own concurrency group: it never waits for or blocks the loop or the backups.
- After uploading: `MANIFEST.json` downloaded and compared byte for byte; the bucket listed and every key's size compared with the manifest (nothing missing, nothing extra); every object written in the run downloaded again and its SHA-256 compared (the bundle too). Any mismatch ends the run red.
- **Size guard:** a run that would take the bucket over 5 GB uploads nothing and ends red; so does a bucket over 5 GB after a run.
- **Guards:** every R2 call names `assim-ls-backups` only (a constant, checked when the client is made and on every rclone argument; tests prove another name is refused); writes and deletes only the keys above. The account's other buckets are never named in a log (the probe prints a count).
- **Public log:** one line, e.g. `offsite: code 332 MB (refs 4), data 2026-12-13T0017Z, archive 2026-12-13T0031Z, 14 files, 1.69 GB in bucket, verified; weekly bundles 1; handover: yes`, then the manifest (keys, sizes, hashes, times, stamps, the branch and a public commit sha: the same files are public on the `data` and `backup` branches already). Never the account id, a key, the token or the endpoint (every line goes through a redactor; rclone's own messages are never printed; derived keys are masked).
- **Sunday drill** (`restore-drill.yml`): from R2 alone, every object of the manifest downloaded and checked, the bundle cloned (`git log -1`, its head and refs against the manifest) and verified; then, with the code from that clone, `data/latest` drilled like the other copies, its market caches' copy opened (every file's size and checksum; none yet passes) and `archive/latest` opened with its own keys and lock; `r2 restore: PASS/FAIL`.

**Size and cost** (Cloudflare's docs, read in the probe run, 12 Dec 2026): the free tier is *Storage 10 GB-month / month, Class A operations 1 million requests / month, Class B operations 10 million requests / month, egress free*; it applies to Standard storage only; DeleteObject is free. Limits: *Object size 5 TiB; maximum upload size 5 GiB (single-part) / 4.995 TiB (multi-part)*. Expected use: the bundle is 332 MB (12 Dec 2026), so latest + 4 weekly + about 15 MB of data and archive ≈ **1.7 GB** (17% of the free storage; the refreshes only replace the ~10 MB of `data/latest`). Requests, counted from rclone against a local S3 stand-in: the day's copy about 40 Class A and 100 Class B; a data refresh about 19 Class A (listings and 13 uploads) and 66 Class B (HEADs and the check's downloads); a run with nothing to do 2 and 2. With about 10 refreshes a day: about **7,800 Class A and 25,000 Class B a month** with the vault's nightly pull (0.8% and 0.25% of the free tier). The bundle grows with the `backup` branch; at about 990 MB a bundle the 5 GB guard would stop the run (then: keep fewer weekly bundles, or the owner's call). D1: one more export a day reads about 0.28 million rows (5.6% of the free 5 million a day).

**Restoring from R2 (any Linux box with node 22, git and rclone 1.68 or newer; Ubuntu's 1.60 package cannot write to R2)**

1. The code first: with the keys in the environment only (`RCLONE_CONFIG=/dev/null RCLONE_S3_PROVIDER=Cloudflare RCLONE_S3_REGION=auto RCLONE_S3_NO_CHECK_BUCKET=true RCLONE_S3_ACCESS_KEY_ID=… RCLONE_S3_SECRET_ACCESS_KEY=… RCLONE_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com`), `rclone copyto :s3:assim-ls-backups/code/latest.bundle latest.bundle`, then `git clone latest.bundle assim-LS` (every branch is in it: `git clone --mirror latest.bundle assim-LS.git` and `git -C assim-LS.git push --mirror <new remote>` recreate the repository with all branches and tags).
2. In the clone, with `ASSIM_R2_RW_*` (or the vault's read-only `ASSIM_R2_ACCESS_KEY_ID`/`ASSIM_R2_SECRET_ACCESS_KEY`) and `CF_ACCOUNT_ID` or `ASSIM_R2_ENDPOINT`: `node scripts/offsite.mjs restore --to ../r2` downloads and checks everything against the manifest.
3. Data: `LOCK_PASSPHRASE=… node scripts/restore.mjs drill --label r2 --backup ../r2/data/latest --stamp <the manifest's data.stamp> --lock lock`. The folder is a dated backup folder like those above: steps 2–7 of "Steps" apply on the new remote (the owner's yes).
4. Archive: `node scripts/d1.mjs restore-check --offline --backup ../r2/archive/latest --lock ../r2/archive/latest/lock`; then, on the owner's yes, `d1.mjs restore --backup ../r2/archive/latest --lock ../r2/archive/latest/lock --db <an assim-ls* name>` (a dry run; to write, `--apply --confirm "RESTORE D1 latest INTO <db>"`), as in "Restoring the archive".

**Running it elsewhere** (the project may move to a rented server): `node scripts/offsite.mjs run --repo <git URL or path> --data <newest dated backup folder> --data-stamp <stamp> --lock lock --work <dir>` with `ASSIM_R2_RW_ACCESS_KEY_ID`, `ASSIM_R2_RW_SECRET_ACCESS_KEY`, `CF_ACCOUNT_ID` (or `ASSIM_R2_ENDPOINT`), and for the archive's export `CF_API_TOKEN` and `LOCK_PASSPHRASE` (`OFFSITE_GIT_TOKEN` for a private repository). `due` and `restore` need only the R2 keys and the endpoint.

**What Claude does and does not do here**

- **Without asking:** dispatches `offsite` (`probe`, `run`, `force`) and the drill; reads their pass/fail, sizes and counts.
- **Only on the owner's yes:** deleting objects by hand or the bucket; changing the retention or the schedule; a restore that writes.
- **Never:** downloads the bucket into the session; prints or commits the account id, a key, the token or the endpoint; names another bucket.
