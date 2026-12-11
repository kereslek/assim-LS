# Restoring the data branch from a backup

This file is public, like the repo: it holds no private data. Every backup is sealed: without the passphrase it
is unreadable.

## What is kept, and where (the owner's decisions, 15 Nov 2026)

| Tier | Where | Kept | Made by |
|---|---|---|---|
| Hourly | Actions artifact `backup-<stamp>` | 2 days | `backup.yml`, which the live loop dispatches when it starts and every 2 hours (`loop.yml`, "Start the sealed copies"), plus a 2-hourly cron as a fallback (every 50 minutes until 28 Nov 2026) |
| Daily | folder `<stamp>/` on the `backup` branch | the first copy of each UTC day for 90 days | `backup.yml`, on the day's first copy |
| Weekly | the same folders | the first copy of each ISO week for 365 days | (kept by the same rule) |

- **The rule:** `scripts/backup.mjs` `planRetention` keeps every folder of the last 48 hours, each day's first for 90 days, each week's first for a year, and always the newest. Each daily commit drops what the rule lets go. On the 1st of each month `backup-trim.yml` folds the branch's history into one commit with the same folders (tag `backup-pre-trim-YYYYMMDD` first) and deletes all but the newest 2 pre-trim tags.
- **At most about 2 hours of data lost:** while the loop runs, a new copy lands every 2 hours, give or take a few minutes of dispatch lag, and one when each loop run starts. When the loop is down, nothing new is made, so there is nothing new to lose.
- **A stamp** is `YYYY-MM-DDTHHMMZ` (UTC): the time the copy was taken. A folder holds the data branch's files (`live.json`, `history.json`, `snapshots.json`, `backtest.json`, `log.json`, `lock.json`) and `lock/` (the repo's lock files); once a week also `d1/archive.json`, the D1 archive's sealed copy (below).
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

- **What:** every table (`pools`, `pool_day`, `pool_hour`, `meta`, `schema_migrations`), its schema (`sqlite_master`) and every row, as one sealed file `<stamp>/d1/archive.json` in the dated backup folder. Sealed with the lock under the folder's `keys.json` owner slot (the private key, like the owner files: a guest's market key does not open it), gzip first, each table stored by columns. Inside: each table's row count and a SHA-256 over its rows in key order (`lib/d1backup.mjs`).
- **How it is read:** through the archive's own REST client, read-only: each table in its primary key's order, 2,500 rows a request, each page after the last key (never `OFFSET`), so D1 reads each row once. Before reading, an estimate from per-pool `MIN`/`MAX` seeks (about 5 rows a pool).
- **When:** once an ISO week. The backup run that adds the day's first copy to the backup branch makes it while no folder of this ISO week there holds one, so a copy that fails is tried again with the next day's first copy (that run ends red; the data copy is never affected). Every backup run started by hand also makes one: it reaches the branch only if it is the day's first copy, otherwise it stays in that run's hourly artifact for 2 days. `scripts/backup.mjs` `d1Due` decides; `D1_EVERY = 'day'` would make it daily.
- **Why weekly:** every 2-hourly copy already holds `history.json` (14 days of hours, a year of days), so an archive copy up to a week old (two, with a failed week) loses nothing: the archive comes back as that copy plus `d1 import` of the restored `history.json`. Each copy reads the whole archive again and adds its full size to the backup branch again: weekly costs a seventh of daily in both.
- **Kept:** in the same folders under the same rule (`planRetention`). A week's copy is normally in the week's first folder (Monday's first copy), kept a year; a retry on a later day sits in a folder kept 90 days.
- **Read budget** (D1's free plan: 5,000,000 rows read a day): one copy reads about the archive's rows. A copy is refused above **1,500,000 rows read** (30% of a day), checked against the estimate before reading and against D1's own count while reading: nothing is written then. The archive grows by about 7,500 rows a day (about 300 pools' hours and days), so the copy reaches that cap around **late May 2027**; before then the owner picks: (a) copy each closed month of hours once and carry it forward (an hour no longer changes after about 16 days), or (b) D1's paid plan (costs money).
- **Size:** a sealed copy over 45,000 KB is not written (GitHub warns at 50 MB a file, refuses 100 MB). At about 9 bytes a row, the cap's 1,500,000 rows would be about 13 MB.
- **The first copy** (backup run 48877565122, 11 Dec 2026, by hand): 274,904 rows (`pools` 623, `pool_day` 77,640, `pool_hour` 196,619, `meta` 20, `schema_migrations` 2), 277,924 rows read (5.6% of a day) in 116 requests and 28 s, sealed 2,455 KB. `restore-check` (d1 run 48877773286): 5 of 5 tables the same as the database, row for row; the restore's dry run (d1 run 48877958212): the database lacks none of its rows.
- **Checks:** the backup run opens the sealed copy again with the lock and compares every table's rows and checksum with what it read before it writes the file; its rehearsal checks the copy is an envelope sealed within 30 minutes after the stamp. The weekly `restore-drill.yml` opens the newest archive copy on the branch, recomputes every table's rows and checksum, and fails if it is over 8 days old (no D1 reads). By hand, `d1.yml` mode `restore-check` does the same and then reads the database again and compares it row by row, per table: the same (and their checksums, copy = live), new since the copy, revised since (its `revisions` counter moved: the archive's own rule), filled since, bookkeeping (`meta`'s counters), missing from the database, absent from the copy, differ. Any missing, absent or differing row fails it. It reads the whole archive again, so it runs only on dispatch.

**Restoring the archive (only on the owner's explicit yes)**

When: the archive lost rows or a table, or the database is gone or unusable. A wrong figure is the sanity fix's job (`d1.yml` `audit`/`fix`), not a restore's.

1. **Pick the copy.** Names only: `gh api 'repos/kereslek/assim-LS/git/trees/backup?recursive=1' --jq '.tree[].path | select(endswith("/d1/archive.json"))'`. An hourly artifact `backup-<stamp>` holds one when that run made it (its log says `d1 copy due: yes`).
2. **Check it:** Actions → `d1` → mode `restore-check`, `stamp` (empty: the newest on the branch), `db` = `assim-ls-archive`. Rows "missing from live" are what a restore brings back.
3. **Dry run:** mode `restore`, the same `stamp` and `db`, `confirm` empty. It lists per table what the database lacks and how many days of the write budget that takes, and ends with the exact confirmation text.
4. **Restore:** the same with `confirm` = `RESTORE D1 <stamp> INTO <db>`, typed exactly. It writes only the rows the database lacks (`ON CONFLICT DO NOTHING`: nothing is ever overwritten, the archive's rule) and refuses, writing nothing, if the database's schema version is not the copy's (run mode `setup` first) or if a pool has another `pool_key` there than in the copy (restore into a new database instead).
   - **Into the existing `assim-ls-archive`** (rows lost): the loop may keep running.
   - **Into a new database** (`db` = an `assim-ls*` name, for example `assim-ls-archive-restore`): the job creates it and applies `db/schema.sql`, then fills it. The loop and the Worker use the database named `assim-ls-archive`, so to replace a broken one (each step on the owner's yes): delete it in the Cloudflare dashboard, run mode `setup` (a new empty `assim-ls-archive`), restore into it, then redeploy the Worker (`worker.yml`) so it binds the new database.
   - **The write budget:** D1's free plan writes 100,000 rows a day for the whole account. A restore takes what is left of 68,000 after the day's own writes and stops there: run it again after 00:00 UTC each day until it says `complete`. The whole archive (about 275,000 rows in Dec 2026) takes about 5 days. D1's paid plan would take one run (costs money: the owner's call).
5. **Bring back the newest days:** mode `import` (the data branch's `history.json`: 14 days of hours, a year of days).
6. **Check:** mode `restore-check` against the restored database (every table passes; a database the restore created shows its migrations as bookkeeping), then mode `verify`.

**What Claude does and does not do here**

- **Without asking:** a backup run by hand (it makes a copy), `restore-check`, the restore's dry run, listing stamps.
- **Only on the owner's explicit yes:** a restore that writes; creating or deleting a database by hand; switching the copies to daily.
- **Never:** opens a copy in the session (they are opened in Actions only); prints a value, a pool or an id.
