# assim-LS handover

This file lets someone else (a person or another AI, with no access to the previous sessions) take the project over and
restore it from backups alone, for example if the GitHub account were locked without warning. It is public (the repo is
public) and is also copied off-site with every backup. It holds **no secrets and no personal data**: secrets are named,
never shown. Where something is not recorded in the repo, it says **unknown — ask the owner**.

Written 12 Dec 2026; the Cloudflare Pages mirror and the page's two data sources added 13 Dec 2026; the server kit (section 4.1) 13 Dec 2026; the raw scraped facts in D1 and the market caches' sealed copy 20 Dec 2026; the server kit's shared mode for a home machine, the economy pace on GitHub and its minutes budget, and the daily scores in D1, 25 Dec 2026; the wallet simulator's data store 26 Dec 2026. Update it in the same commit as any change to hosting, deployment, the database, domains, external
services, secret names, how to restore, or the rules (CLAUDE.md, "Handover file").

## 1. What it is, status, date

**assim-LS** is a private, always-on **DeFi liquidity-pool scanner** with a dashboard. It reads public chain and market data
(Uniswap v3/v4 and PancakeSwap v3 on Ethereum and Base), maps each pool's liquidity, measures fees, volume and TVL, scores
pools, keeps their history, and shows it on a single-page dashboard. Everything it publishes is **encrypted** (AES-256-GCM);
the page decrypts in the browser after a passphrase. Read-only: it holds no wallet keys and makes no transactions.

| Part | State on 12 Dec 2026 |
|---|---|
| Scanner loop | Live on GitHub Actions (`loop.yml`), code pinned by `loop/PIN`; since 25 Dec 2026 three scans a day (`loop/PACE` = `economy`), until the home server takes over at full pace |
| Scanner on a server (primary) | **Kit built, not deployed** (13 Dec 2026): `tools/server/` runs the same loop as a systemd service on an Oracle Cloud Always Free VM (Ampere A1, Ubuntu 24.04), holding the Worker's lease; GitHub's loop becomes the standby. Waits for the owner to create the VM (`tools/server/README.md`) and for a `loop/PIN` with server mode |
| Dashboard | Live on GitHub Pages, page build `v0.8.9` (`site/app/index.html`: v0.8.8 reads GitHub and the Worker's `/live/` copy at once; v0.8.9 the "Should I LP here?" what-if card); candidate `v0.9.0` in `tools/candidate/index.html` (one price orientation per pair, decided on the page from the data it already reads; every pool chip a toggle, one pool alone re-fitted; nothing new published), not deployed |
| Cloudflare Pages mirror | **Live** (13 Dec 2026, first run 49166610098): `mirror.yml` deploys the same site to the Pages project `assim-ls` (`assim-ls.pages.dev`) after every Pages deploy; needs "Cloudflare Pages: Edit" on `CF_API_TOKEN` (section 3) |
| D1 archive + read API | Live: Cloudflare D1 `assim-ls-archive`, Worker `assim-ls-api`, KV `assim-ls-auth`. From 20 Dec 2026 the same database also keeps the raw scraped facts (migration 3: exact days, TVL readings, candles, token prices, day blocks; docs/DATA.md "D1 raw"), filled by `d1.yml` `raw-backfill`; the loop writes them and restores lost caches from them once `loop/PIN` names this code. Migration 4 (25 Dec 2026) adds `pool_score_day`: each pool's shown score and APRs, one row a day (docs/DATA.md "D1 scores"); the loop fills it once the migration is applied (`d1.yml` `setup`) and `loop/PIN` names this code |
| Backups | Live: sealed copies every ~2 h (artifacts, 2 days), daily/weekly folders on the `backup` branch (1 year), weekly sealed D1 copy; from 20 Dec 2026 every copy also seals the loop's market caches (`cache/market.json`, about 23 MB sealed: in the artifacts, R2's `data/latest` and the vault, never on the branch) |
| Off-site copies | Cloudflare R2 bucket `assim-ls-backups` (first verified upload 12 Dec 2026): the full copy daily, and the sealed data refreshed after every later backup, so data in R2 is at most about 2 h old (none 00:30–03:30 UTC); pulled nightly into the owner's vault, so data there is under about 24 h old |
| Unit tests | 761, all passing, on 20 Dec 2026 (`node --test test/*.test.mjs`, Node 22, about 4 min) |

Further reading in the repo: `docs/DATA.md` (data contract), `docs/RESTORE.md` (backup tiers and restores),
`docs/briefs/` (design briefs), `docs/handout.md` (know-how from the predecessor project), `.claude/skills/lp-scanner-ops/SKILL.md`.
`docs/STATE.md` is a status note from 1 Nov 2026 and is out of date.

## 2. Where everything lives

### 2.1 Repository and branches

Repo `kereslek/assim-LS` on GitHub, **public**. No dependencies to install (plain Node modules, no `package.json`);
Playwright is installed only inside the browser-test jobs.

| Branch / ref | Holds | Written by |
|---|---|---|
| `claude/ecstatic-dirac-wkrqja` | **All code; the repo's default branch** (scheduled workflows run from it). Also `lock/` (public lock files, sealed owner settings) and `inbox/` (sealed requests for the loop) | People/agents; the loop removes applied `inbox/` files |
| `data` | One orphan commit, replaced by every pass: the sealed data files (`live.json`, `history.json`, `snapshots.json`, `backtest.json`, `log.json`, `owner.json`, `guests.json`), plus `lock.json`, `keys.json` (wrapped keys only) and sometimes `status.json` | `scripts/publish-data.mjs` (force-push with lease, `data` only) |
| `backup` | Dated folders `YYYY-MM-DDTHHMMZ/` (UTC): the data branch's files, `lock/`, and weekly `d1/archive.json`; kept 48 h all, each day's first 90 days, each ISO week's first 1 year | `backup.yml`, `backup-trim.yml` |
| tags `backup-pre-trim-YYYYMMDD` | The backup branch before each monthly trim (newest 2 kept) | `backup-trim.yml` |
| tags `data-pre-restore-*` | The data branch before a restore (only after a restore) | `restore.yml` |
| Actions artifacts `backup-<stamp>` | The sealed copy after each scan, 2 days | `backup.yml` |
| Actions caches `loop-lists-*`, `tests-ok-*` | The pool lists between economy runs, sealed (rebuilt when lost); the marker that a commit passed its unit tests | `loop.yml`; `test.yml` |
| Actions caches `loop-cache-*`, `history-*` | `out/cache`: public market-data caches (prices, CoinGecko universe, API counts, v3 creation events). Evicted after 7 days unused: the slow facts are also in D1 (raw tables), and the loop's are sealed into every backup (`<stamp>/cache/market.json`, `scripts/cachecopy.mjs`) | `loop.yml`, `pools.yml` |

There is **no `gh-pages` branch**: Pages is deployed from an Actions artifact. Never open data files (see section 7).

### 2.2 GitHub Actions workflows (`.github/workflows/`)

All jobs use Node 22 and run their unit tests first. Cron times are UTC and best-effort (GitHub often skips them, or starts them hours
late). **Minutes budget (the owner's order, 25 Dec 2026):** all workflows together stay under GitHub Free's 2,000 Actions minutes a month
(each job bills whole minutes): the plan is about 1,700 without development. A test adds the crons up (`test/pace.test.mjs`); a new schedule
must fit it. The heavy ones are started by hand and count too: `site.yml` 60-250 a full run, `pools.yml` 35, `live-audit.yml` 25 after
every page deploy, `backtest.yml` 45, `diag.yml` 4-60.

| Workflow | Trigger | Purpose |
|---|---|---|
| `loop.yml` | dispatch (`mode` rehearsal/live, `by` manual/self/watchdog/cf-watchdog/cf-schedule); no cron | The scanner, at the pace `loop/PACE` names (section 2.3 "Pace on GitHub"). `economy` (since 25 Dec 2026): one run = one scan, no successor. `full`: passes every 6 min for ~5 h 20 min, then dispatches its successor. Unit tests once per pinned commit (the marker `tests-ok-<sha>` in the actions cache). Stands down (green, no publish) while the server holds the Worker's lease |
| `watchdog.yml` | cron `29 5,13,21 * * *` (half an hour after each scan's time); dispatch (dry run by default) | The fallback for the Worker's cron: starts `loop` when no loop run is queued/running and `live.json` on `data` is older than the current slot (economy: the slot has no scan, however late GitHub runs the look; 20 min at full pace: `loop/pace.mjs` `staleMin`); peeks the Worker's lease first and does nothing while the server holds it. Also starts `backup.yml` (or `offsite.yml`) when its last good run is over 26 h old |
| `backup.yml` | dispatched by the loop once after each scan (economy), or at start and every 2 h (full pace, the server); `watchdog.yml` when none for 26 h; dispatch | Sealed copy → artifact; day's first → `backup` branch; weekly sealed D1 copy; the loop's market caches (GitHub's actions cache, read-only) sealed into every copy as `cache/market.json` (the artifact and R2 only, never the branch) |
| `backup-trim.yml` | cron `47 3 1 * *`; dispatch (dry run) | Monthly fold of the `backup` branch history (tag first) |
| `restore-drill.yml` | cron `29 5 * * 0` (Sundays); dispatch | Decrypts newest hourly + daily copy, rebuilds the data branch in a temp dir, dry-run pass; checks newest D1 copy (≤ 8 days). Then restores from R2 alone (every object against MANIFEST.json, the bundle cloned and verified, the data, market caches and D1 copies opened) and prints `r2 restore: PASS/FAIL` |
| `restore.yml` | dispatch only (`stamp`, `confirm`, `dry_run`) | Replaces the `data` branch from one backup; real run needs `RESTORE <stamp>` |
| `offsite.yml` | after every successful backup, one run each (`workflow_run` for backups started by hand or by the server; `backup.yml` dispatches it itself for the loop's backups, since GitHub fires no `workflow_run` for a run its job token started); no cron (`watchdog.yml` starts it when it has not run well for 26 h); dispatch (`mode` run/probe, `force`); no run starts 00:30–03:30 UTC (the vault's pull) | `scripts/offsite.mjs`: the day's first run uploads the code bundle (+ a weekly one on Sundays, 4 kept), the newest sealed data copy, a fresh sealed D1 copy (with its keys.json and lock), this file and a manifest to R2; later runs that day replace only `data/latest/` with a newer backup and rewrite the manifest (each checked: read back, sizes, SHA-256); rclone is the pinned official release (v1.68.2), since Ubuntu's 1.60 package cannot upload to R2 (501 NotImplemented) |
| `pages.yml` | push to `site/**` or itself; dispatch | Builds and deploys the dashboard to GitHub Pages |
| `mirror.yml` | after every successful `pages` run (`workflow_run`); dispatch | `scripts/mirror.mjs`: the same site (blank root, `robots.txt`, `<SLUG>/index.html`, `<SLUG>/lock.json`) plus `_headers` (`X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`) by direct upload (wrangler 4.40.0, pinned, through `npx`) to the Cloudflare Pages project `assim-ls`, made if missing; then checks every file's bytes and both headers on `assim-ls.pages.dev`. Log: yes/no, counts, sizes only |
| `site.yml` | dispatch (`page`, `only`, `repeat`, `probe`, `audit`) | Browser tests on made-up fixtures: WebKit iPhone 15 + Chromium Pixel 7, 3D and 2D looks |
| `live-audit.yml` | after deploys, cron `43 6 8,22 * *` (twice a month), dispatch (`links`, `host` github/cloudflare) | Unlocks the live page and clicks every control (pass/fail only); `host=cloudflare` audits the Pages mirror |
| `site-check.yml` | cron `41 6 * * 1`; dispatch | Live site headers and TLS, pass/fail |
| `pools.yml` | dispatch only (since 21 Dec 2026; a code push no longer starts it) | One full scan outside the loop (pool list + scan + publish) |
| `diag.yml` | dispatch | Diagnostics (price sources, creation events, spikes, history audits; `rpckeys`: the keyed RPC providers' measured limits and the exact-day reader before/after; `helius`: does `HELIUS_KEY` answer; `round1`: the fee and APR check over every tracked pool, counts and ratios only; `swaplogs`: the last day's swap logs as the scan asks them, groups read and refused, counts only) |
| `backtest.yml` | cron `41 6 1,15 * *` (twice a month); dispatch | Seals `backtest.json` (simulated LP positions on the top pools) |
| `d1.yml` | dispatch (`mode`: check, setup, import, import-check, revalue-check, revalue, verify, score-check, audit, fix, restore-check, restore, raw-backfill) | D1 archive jobs; `import-check`: what the next sweep would write, read-only; `revalue-check`, `revalue`: the days of pools that left the list, valued at the wrong day's close until 26 Dec 2026, counted or made again (only on the owner's yes); `score-check` (`day`): a past day's shown APRs against what the pools then earned, over all pools; `raw-backfill`: the raw scraped facts from the data branch's `snapshots.json` and the loop's actions cache into D1 (idempotent, within 30,000 rows a day, resumable) |
| `sim-store.yml` | dispatch (`mode`: deploy, off) | Deploys the wallet simulator's data store (section 2.7): bucket, Worker with the public key of `worker/sim-store.pub`, address on; `off` takes the address away, the parts stay. About a minute |
| `worker.yml` | dispatch (`mode`: deploy, test, sync, cleanup) | Deploys/tests the Worker `assim-ls-api`; `deploy` also makes the D1 `lease` row and the R2 bucket `assim-ls-live`, uploads the Worker secrets `LIVE_WRITE_KEY` (derived in the job from `LOCK_PASSPHRASE`) and `GH_DISPATCH_TOKEN` (from `ASSIM_GH_TOKEN`), and sets the watchdog cron after counting the account's cron triggers against the free plan |
| `test.yml` | push to `lib/`, `test/`, `scripts/`, `worker/`, `db/`, `loop/*.mjs`, `tools/server/`, the loop and watchdog workflows; dispatch | Unit tests, once per commit: a pass leaves the marker `tests-ok-<sha>`, so `loop.yml` and `backtest.yml` don't run them again on it |
| `lock.yml` | push to lock code; dispatch | Lock rehearsal with a dummy passphrase; yes/no that the real lock opens |
| `lock-init.yml` | dispatch | Created the lock once; refuses to overwrite |
| `leak.yml` | cron `37 4 * * 1`; dispatch | Scans every branch, file version, commit message and recent logs for private strings |
| `prune.yml` | cron `47 6 * * 1`; dispatch | Deletes finished runs older than 7 days (weekly, after the leak check: a log lives 7-14 days) |
| `secrets.yml` | push to itself; dispatch | yes/no that `LOCK_PASSPHRASE`, `COINGECKO_KEY`, `ETHERSCAN_KEY` exist |
| `probes.yml`, `probes-btceth.yml` | dispatch | One-off reachability and discovery probes (public data) |

### 2.3 The scanner (the loop)

**Pace on GitHub** (since 25 Dec 2026; `loop/pace.mjs`). One switch: the word in **`loop/PACE`**, `economy` or `full` (edit, commit, push:
the next loop run and the Worker's next cron read it; nothing to deploy). The server's loop never reads it: always full.

| | `economy` (now) | `full` (until 25 Dec 2026) |
|---|---|---|
| Scans | from 05:00, 13:00 and 21:00 UTC, one job each (measured 25 Dec 2026: 10 billed min; 25 when it rebuilds the pool list, every 48 h; about 4 more once per new pinned commit) | a pass every 6 min, job after job |
| Started by | the Worker's cron (`by=cf-schedule`), at most one start a slot; `watchdog.yml` when a slot was missed | its own successor; the Worker's cron after an idle hour |
| Actions minutes a month | about 1,730 in all: scans 1,200, sealed copies 90, off-site copies 150, backtest 95, watchdog 90, live audit 55, the weekly checks 30 | about 42,000 for the loop alone |

- **Nothing brings the endless loop back:** `loop.yml`'s first step (`node loop/pace.mjs plan`) ends a run that is not due (this slot has its
  scan, or the last one is under 3.5 h old, or an old successor started it), whoever started it; only a start by hand always scans. At
  `economy` the hand-over step never dispatches.
- **Budget guard:** the same step adds up every workflow's job minutes of the last 7 days (counted from 26 Dec 2026; the days before at the
  plan's pace) and prints `github minutes: N in 7 days, about M a month, budget 2,000`. Projected over 2,000: only the 05:00 slot scans until it
  is back under. Development counts too: a week of heavy testing slows the scans.
- **The pool list between runs** (`loop/lists.mjs`): kept in the actions cache as `loop-lists-<run>`, **sealed** (it carries the owner's watch
  list), rebuilt from 44 h of age or when the watch list changed. Before each scan every pool's state and balances, every price and the
  aggregator's reserves are read again; only which pools and tokens there are can be up to 48 h old (a new pool shows up that late).
  A rebuild leaves out the GeckoTerminal sample (a cross-check, 8 of its 19 minutes).
  When a rebuild can't work (CoinGecko's month out and the saved coin list over 45 days old, or a rebuild that left no list in the last
  20 hours) the kept list goes on, brought up to date, to 10 days old at most (31 Dec 2026: before this every scan failed from 30 Dec
  05:00 UTC). The run's log says how old the coin list is and whether CoinGecko's month is out.
- **At 8-hour gaps:** the scan reads the whole last 24 h of swaps, and its backfill fills every missed hourly and daily row from archive
  nodes. With `SCAN_EVERY_H` set (needs a `loop/PIN` from 25 Dec 2026 on; older code ignores it) a missed read keeps the last scan's entry once
  (10 h instead of 2), more transactions are read for the traders a week, and D1 gets the hours since the last scan.

- **A pass** = `node scripts/pools.mjs` (the pool list, only when `out/pools-ethereum.json` is missing or > 6 h old; about 12 min with a warm cache, much longer cold)
  then `node scripts/scan.mjs` (maps, fees, windows, scores, sealed outputs, D1 writes). The loop publishes after each pass.
- **The loop at full pace** = `scripts/loop.mjs --mode live`: a pass every 360 s until a 320-min deadline; 50-min pass limit, 90 min for a
  pass that rebuilds the pool list. At start it restores state from the `data` branch; a failed pass never ends the loop.
- **PIN:** `loop/PIN` holds one full commit SHA. `loop.yml` and `watchdog.yml` check out that commit into `pinned/`, so pushes
  don't change a running loop. Promoting new code = a commit that edits `loop/PIN` (after every audit passes).
- **Successor (full pace only):** after ≥ 30 min of running, the loop writes `out/loop/successor` = yes and the last step runs
  `gh workflow run loop.yml -f mode=live -f by=self`.
- **Watchdog:** `watchdog.yml`, half an hour after each slot; starts the loop with `by=watchdog` when nothing is running and `live.json` is stale.
- **The scans' clock (Cloudflare):** the Worker's own cron (`*/10 * * * *`) dispatches `loop.yml` when the lease has been free or expired for
  over 60 min, no loop run is queued or running and a scan is due: at `economy` one start a slot and never within 4 h of the last loop run
  (`by=cf-schedule`), at `full` at once (`by=cf-watchdog`); at most one start per 30 min; it reads `loop/PACE` itself (unreadable: `economy`).
  Needs the Worker secret `GH_DISPATCH_TOKEN` (else it records `no token`; `refused` = GitHub turned the token down: not Actions read and write on this
  repository, or expired). Its last outcome is in the lease row: `d1.yml` mode `check` prints it.
- **Primary lease, GitHub side** (`lib/lease.mjs`; docs/DATA.md "Primary lease and live data mirror"; live once a `loop/PIN`
  names this code): before the restore and before each pass the run takes/renews the Worker's lease as `github` (40 min, a
  background renew every 10 min). The server holding it ends the run green ("server is primary: yes"; `out/loop/standby` =
  yes, so no last publish and no successor); a ready server gets it back after the current pass ("handed back"); the Worker
  unreachable or `LIVE_API` unset → "lease: unread" and the loop runs as before (fail open). After each publish the data
  commit's files are PUT to the Worker's `/live` mirror (best-effort); the workflow's last publish step runs
  `node scripts/loop.mjs live-push`.
- **Keys step:** each pass reads `inbox/` at the code branch tip, applies sealed requests once (guests, watch list, passphrase
  changes; `lib/guests.mjs`), then removes the applied files. It also syncs API token hashes to KV (`lib/apiauth.mjs`).
- **Alarm:** if `LOCK_PASSPHRASE` opens no owner slot, `scripts/alarm.mjs` publishes a readable `status.json` flag and opens one
  GitHub issue; the next good pass clears both.
- **Keyed RPC providers** (`lib/keyrpc.mjs`, docs/DATA.md "Keyed RPC providers"; 20 Dec 2026; live once a `loop/PIN` names
  this code): with `ALCHEMY_KEY` or `INFURA_KEY` set, that provider is first among each chain's nodes (Alchemy before Infura),
  the public nodes the fallback, within each free plan's budget guard (a day's cap, paced, lanes, throughput, 429 back-off, the
  plan's quota and log range); without a key the lists are the public nodes alone. Public line per provider, counts only.
- **Raw facts in D1** (`lib/d1raw.mjs`, docs/DATA.md "D1 raw"; 20 Dec 2026; live once a `loop/PIN` names this code): a cache
  entry missing at a pass's start (sx exact days, tv TVL readings, gt candles, day blocks, hourly prices) is filled from D1
  before the network is asked; at its end the pass writes what it added, and once a UTC day from 02:00 sweeps the rest in
  (30,000 rows written and 1,000,000 read a day at most, never past 68,000 on the account's day). Public line `d1 raw: …`,
  counts only; never fails the pass.
- **Daily scores in D1** (`lib/d1score.mjs`, docs/DATA.md "D1 scores"; 25 Dec 2026; live once migration 4 is applied and a
  `loop/PIN` names this code): each scan at the economy pace (at the full pace up to 6 a day) saves what the page shows for each
  pool, one row a pool a UTC day, the day's last scan. Public line `d1 scores: …`; never fails the pass.
- **On a server** (section 4.1, `tools/server/`): the same loop, `scripts/loop.mjs --host server`, run by systemd
  (`assim-loop.service` → `run-loop.sh`). It holds the Worker's lease as `server` and publishes only while it does (fail
  closed); GitHub's loop then stays quiet (standby) and takes over by itself, at
  `loop/PACE`'s pace, when the lease runs out.

### 2.4 The page

- Source: `site/app/index.html` (one file: HTML, CSS, JS, CSP with script hashes). `pages.yml` builds `_site/` with a blank
  root page, `robots.txt`, and the dashboard in an unguessable folder named by `SLUG` in `pages.yml`, plus `lock.json` from
  the `data` branch. Hosted at the account's `github.io` project site under that folder.
- The page reads sealed data from `raw.githubusercontent.com/<owner>/assim-LS/data/` (its `<meta name="lps-data">`) and the
  archive API from the Worker host (both also in its CSP `connect-src`).
- **Two data sources (from v0.8.8):** the page also reads the Worker's live copy of the same sealed files,
  `https://assim-ls-api.<subdomain>.workers.dev/live/<name>` (its `<meta name="lps-live">`; docs/DATA.md "Primary lease and
  live data mirror"), in parallel with GitHub. It shows the newer *whole* pass (a copy caught mid-upload never mixes in; a
  source that fails or hangs is passed over after 3 s; both down = the stale badge). The freshness badge's label and hold
  card say "via GitHub" or "via Cloudflare".
- **Hosts:** GitHub Pages (`<account>.github.io/assim-LS/<SLUG>/`) and, once `mirror.yml` runs, the Cloudflare Pages mirror
  `https://assim-ls.pages.dev/<SLUG>/` (same files plus `_headers`). If GitHub is down, open the mirror: the page loads its
  lock file from its own folder and the data from the Worker. The Worker's CORS must allow the mirror's origin
  `https://assim-ls.pages.dev` as well as the github.io one.
- Release path: edit `tools/candidate/index.html` → test it with `site.yml` (`page=tools/candidate/index.html`) → copy to
  `site/app/index.html` → commit/push (the push triggers `pages.yml`) → `live-audit.yml`.

### 2.5 Cloudflare (only `assim-ls*` resources; nothing else in the account is touched)

| Resource | Kind | Role |
|---|---|---|
| `assim-ls-archive` | D1 database (free plan) | Permanent history: `pools`, `pool_day`, `pool_hour`, `meta`, `schema_migrations`, and the raw scraped facts `raw_exact_day`, `raw_tvl_day`, `raw_gt_day`, `raw_price_day`, `raw_day_block` (migration 3, `lib/d1raw.mjs`), and `pool_score_day`, what the page showed each day (migration 4, `lib/d1score.mjs`) (`db/schema.sql`). Market data only. Also the one-row `lease` table (who runs the scanner; the watchdog's last run): coordination state made by `worker.yml` deploy or the Worker, not a migration, left out of the D1 copy |
| `assim-ls-api` | Worker on the account's `workers.dev` subdomain | Read-only API over D1: `/v1/meta`, `/v1/days`, `/v1/hours`, `/v1/find`; bearer tokens. Also the primary lease (`POST /lease`) and the live mirror (`PUT/DELETE /live/<name>` signed with `LIVE_WRITE_KEY`, `GET /live/<name>` and `/live/index.json` open), and the watchdog cron `*/10 * * * *`. CORS only for `https://kereslek.github.io` and `https://assim-ls.pages.dev` |
| `assim-ls-live` | R2 bucket (made by `worker.yml` deploy) | The live mirror: the `data` branch's sealed files (and `keys.json`, `lock.json`, `status.json`), newest copy wins, at most 25 MB a file |
| `assim-ls-auth` | KV namespace | SHA-256 hashes of API tokens with role and end; its id recorded in D1 `meta` |
| `assim-ls-backups` | R2 bucket (new, 12 Dec 2026) | Off-site copies (section 5) |
| `assim-ls-sim` | R2 bucket (made by `sim-store.yml` deploy) | The wallet simulator's data as SQLite parts (section 2.7), at most 2 GB (the Worker's own limit), under `parts/`; `guard.json` beside them holds only the last minutes' request notes. Not public |
| `assim-ls-sim-store` | Worker on the account's `workers.dev` subdomain (`worker/sim-store.mjs`; bindings `SIM` = that bucket, `PUBLIC_KEY`, `BUILD`; no secret, no cron) | Takes in, lists and hands back those parts, for requests signed with the simulator's upload key only |
| `assim-ls` | Pages project (made by `mirror.yml` on its first run, 13 Dec 2026) | The dashboard's mirror at `assim-ls.pages.dev`: direct upload, production branch `main`, no Git connection, no custom domain |

Worker bindings: `DB` (D1), `AUTH` (KV), `BUILD` (plain text, the commit), `LIVE` (R2 `assim-ls-live`). Worker secrets:
`LIVE_WRITE_KEY` (the live write key, 64 hex: HKDF-SHA256 of the vault's inbox token with info `assim-ls-live-write`; anyone
with `LOCK_PASSPHRASE` re-derives it, and each deploy uploads it again) and `GH_DISPATCH_TOKEN` (copied from the GitHub secret
`ASSIM_GH_TOKEN` by each deploy that has it; uploads keep existing secrets). Cron trigger: `*/10 * * * *` (the free plan allows
5 an account; the deploy counts the others first). Its host is `assim-ls-api.<account subdomain>.workers.dev`.

### 2.6 External hosts the code calls

| Kind | Hosts |
|---|---|
| Ethereum RPC | `1rpc.io`, `rpc.mevblocker.io`, `eth.drpc.org`, `ethereum-rpc.publicnode.com`, `rpc.flashbots.net`, `eth.llamarpc.com` |
| Base RPC | `mainnet.base.org`, `base.drpc.org`, `base-rpc.publicnode.com` |
| Keyed RPC (optional, only with their secret) | `eth-mainnet.g.alchemy.com`, `base-mainnet.g.alchemy.com` (`ALCHEMY_KEY`); `mainnet.infura.io`, `base-mainnet.infura.io` (`INFURA_KEY`): first among each chain's nodes, the public nodes the fallback (`lib/keyrpc.mjs`; the key travels only in the request path) |
| Probes only (BNB, Arbitrum) | `bsc.drpc.org`, `bsc-rpc.publicnode.com`, `bsc-dataseed.bnbchain.org`, `arbitrum.drpc.org`, `arbitrum-one-rpc.publicnode.com`, `arb1.arbitrum.io` |
| Explorers | `eth.blockscout.com`, `base.blockscout.com`, `api.etherscan.io` (key: contract verification, and from 20 Dec 2026 the exact-day reader's fallback for Ethereum pool-days the log nodes never read within a pass, `getLogs`, at most 3 calls a second, 40 a pass, 3,000 a day) |
| Prices / market | `api.coingecko.com` (key), `coins.llama.fi` (daily charts; hourly charts for σ from 15 Dec 2026), `api.geckoterminal.com`, `api.dexscreener.com`, `api.exchange.coinbase.com`, `api.coinbase.com`, `api.kraken.com`, `www.okx.com`, `api.kucoin.com`, `api.gateio.ws`, `pro-api.coinmarketcap.com` (optional key) |
| Probes / backtest | `api.gopluslabs.io`, `yields.llama.fi`, `api.revert.finance` |
| Infrastructure | `api.cloudflare.com` (D1, KV, Worker, R2 bucket, cron), `api.github.com` (dispatch, prune, watchdog; also the Worker's cron, which lists `loop.yml` runs and dispatches it), `raw.githubusercontent.com` (page data), the Worker host (lease and live mirror, from the loop and the server; `developers.cloudflare.com` is read once by each Worker deploy for the cron limit), R2 S3 endpoint (off-site) |

Link-only hosts in the page (not fetched): `coingecko.com`, `coinmarketcap.com`, `etherscan.io`, `basescan.org`, `app.uniswap.org`, `revert.finance`.

### 2.7 The wallet simulator's data (26 Dec 2026)

`tools/sim/` replays made-up wallets over a year of public chain data, collected from public nodes on a temporary machine (the exam
quarter is locked in its code). `tools/simstore/` keeps that data: each finished month of a chain becomes one SQLite file
(gzip), proven to give back the collector's files byte for byte, and goes into the R2 bucket `assim-ls-sim` through the Worker
`assim-ls-sim-store`. Everything about it, with the commands: `tools/simstore/README.md`; the tables: `tools/simstore/schema.sql`
and `results.sql`. It is not part of the scanner: losing it costs collecting it again (about a day of slow reads), nothing else. It is not in
the off-site copies or the vault. About 0.6 to 0.9 GB is expected for the whole year; R2's free 10 GB are shared by all buckets.

## 3. Secrets and configuration (names only)

| Name | Where it is kept | What it is for | Re-issued at |
|---|---|---|---|
| `LOCK_PASSPHRASE` | GitHub Actions secret | Opens an owner key slot; seals/opens every data file, backup and D1 copy | **Cannot be re-issued.** Owner-held. Changing it = an `owner-add` request from the unlocked page, then update the secret. Lost with the recovery key = all sealed data lost. Where the owner keeps it: unknown — ask the owner |
| Recovery key | Owner only | Opens the recovery slot in `keys.json` (alternative to a passphrase) | Page → Settings → Recovery key. Where kept: unknown — ask the owner |
| `COINGECKO_KEY` | GitHub Actions secret | CoinGecko Demo API (10,000 calls/month) | coingecko.com developer dashboard |
| `ETHERSCAN_KEY` | GitHub Actions secret | Etherscan API (`lib/etherscan.mjs`): contract verification and, from 20 Dec 2026, the exact-day reader's `getLogs` fallback (Ethereum; a free key, about 100k calls a day, the loop uses at most 3,000). Without it the exact days read through the RPC only, as before | etherscan.io → API keys |
| `CMC_API_KEY` | GitHub Actions secret (optional) | CoinMarketCap slugs for token links | pro.coinmarketcap.com dashboard |
| `ALCHEMY_KEY` | GitHub Actions secret (optional; not set on 20 Dec 2026) | Alchemy free plan (30M CU a month): first among the Ethereum and Base nodes (`lib/keyrpc.mjs`), within a guard of 450,000 CU a day and 14M a month; the public nodes the fallback. Without it the public nodes alone, as before | alchemy.com dashboard → Apps → the app → API key (re-issue: create a new app or key, update the secret) |
| `INFURA_KEY` | GitHub Actions secret (optional; added by the owner 20 Dec 2026, Ethereum and Base Mainnet enabled) | Infura / MetaMask Developer free plan (3M credits a day): first among the Ethereum and Base nodes after Alchemy (`lib/keyrpc.mjs`), within a guard of 1,200,000 credits a day; the public nodes the fallback. Without it the public nodes alone, as before | developer.metamask.io (Infura) dashboard → API keys (re-issue: a new key, enable Ethereum and Base Mainnet, update the secret) |
| `HELIUS_KEY` | GitHub Actions secret (added 20 Dec 2026) | Helius Solana RPC (free plan) for the planned Solana expansion; not used by any code yet | helius.dev dashboard → API Keys |
| `CF_ACCOUNT_ID` | GitHub Actions secret | Cloudflare account for D1/KV/Worker | Cloudflare dashboard (account home) |
| `CF_API_TOKEN` | GitHub Actions secret | D1 edit, Workers Scripts edit, Workers KV edit, read the workers.dev subdomain; **Cloudflare Pages: Edit** for `mirror.yml`; **Workers R2 Storage: Edit** for `worker.yml` deploy (makes the bucket `assim-ls-live`) (both added 13 Dec 2026) | Cloudflare → My Profile → API Tokens (edit the token, add Account → Cloudflare Pages → Edit and Account → Workers R2 Storage → Edit) |
| `ASSIM_GH_TOKEN` | GitHub Actions secret (created 13 Dec 2026; a fine-grained token, 1 year) | The Cloudflare watchdog's GitHub token: `worker.yml` deploy copies it into the Worker secret `GH_DISPATCH_TOKEN`. A fine-grained token on this repository only, **Actions: Read and write** (list `loop.yml` runs, dispatch it). Without it the cron records `no token` | GitHub → Settings → Developer settings → Fine-grained tokens; then repo Settings → Secrets → Actions; then run `worker.yml` deploy |
| `LIVE_WRITE_KEY`, `GH_DISPATCH_TOKEN` | Worker secrets on `assim-ls-api` (set by `worker.yml` deploy) | The live write key (signs `/lease` and `PUT /live`; derived from `LOCK_PASSPHRASE`, never stored elsewhere) and the watchdog's GitHub token (a copy of `ASSIM_GH_TOKEN`) | Run `worker.yml` deploy again (after a new `ASSIM_GH_TOKEN`; the write key changes only with a new vault) |
| `ASSIM_R2_RW_ACCESS_KEY_ID`, `ASSIM_R2_RW_SECRET_ACCESS_KEY` | GitHub Actions secrets (used by `offsite.yml` since 12 Dec 2026) | Write to bucket `assim-ls-backups` | Cloudflare → R2 → Manage R2 API tokens (Object Read & Write, this bucket only) |
| `ASSIM_R2_ACCESS_KEY_ID`, `ASSIM_R2_SECRET_ACCESS_KEY`, `ASSIM_R2_ENDPOINT` | Owner's vault, `/etc/vault/secrets.env` | **Read-only** access for the vault's nightly pull and for restores | Cloudflare → R2 → Manage R2 API tokens (Object Read only, this bucket) |
| Simulator upload key (Ed25519; `SIM_STORE_KEY` names the file) | Only on the machine that collects the simulator's data, outside the repo, mode 0600; its public half is `worker/sim-store.pub` | Signs every request to the Worker `assim-ls-sim-store` | Lost or leaked: `node tools/simstore/client.mjs keygen`, put the new public line into `worker/sim-store.pub`, commit, push, run `sim-store.yml` deploy; the old key stops working then |
| `GITHUB_TOKEN` | Automatic per job | Dispatch, push to `data`/`backup`/`inbox`, issues | Automatic |
| Server: `LOCK_PASSPHRASE`, `COINGECKO_KEY`, `ETHERSCAN_KEY`, `CMC_API_KEY`, `CF_ACCOUNT_ID`, `CF_API_TOKEN`, `ALCHEMY_KEY`, `INFURA_KEY` (both optional) | The server's `/etc/assim-ls/secrets.env` (root:assim, 0640; `tools/server/secrets.env.example` lists the names) | The same values as the GitHub secrets of the same names, for the loop on the server | As above |
| Server: `ASSIM_GH_TOKEN` | The server's `/etc/assim-ls/secrets.env` | A fine-grained token on this repository only: **Contents read and write** (push `data`, remove applied `inbox/` files), **Actions read and write** (start `backup.yml` every 2 h). Not the GitHub secret of the same name the Worker's watchdog uses (Actions only) | GitHub → Settings → Developer settings → Fine-grained tokens |

- **The lock** (`lock/lock.json`, public): salt, iteration count (600k), a sealed check string. Key = PBKDF2-SHA256(passphrase,
  salt) → AES-256-GCM. A new lock (new salt) would orphan every sealed file: `lock-init` refuses to overwrite.
- **Key slots** (`keys.json` on `data`): owner slots (one per passphrase), recovery slot, master slot (holds the market key,
  the private key and the inbox seed), guest slots (market key only). Details: `docs/DATA.md` "Key slots".
- **Inbox key:** an X25519 key pair derived from the lock. Public half in `lock/inbox.json` and the page's
  `<meta name="lps-inbox-key">`; private seed only inside the master slot. Anyone can seal a request to it; only the loop opens it.
- **Sealed owner settings:** `lock/config.sealed.json`, sealed to the inbox key (`node scripts/seal-input.mjs`).
- No GitHub Actions variables. Owner's private strategy doc (run plan, owner notes): outside the repo; location unknown — ask the owner.

## 4. How to run and deploy each part

GitHub commands below use `gh api` REST; replace `R=kereslek/assim-LS` and `B=claude/ecstatic-dirac-wkrqja` on a new host.

| Task | Command |
|---|---|
| Unit tests (local, made-up data) | `node --test test/*.test.mjs` (test git never reads the machine's git config: a test file that runs git imports `test/gitenv.mjs` first, so a host whose global config signs commits, as a cloud session's does, can't fail a throwaway commit) |
| Browser tests (local) | `npm i playwright@1.63.0` outside the repo, then `node tools/site-test.mjs --browser webkit --device "iPhone 15" --mode 3d [--page tools/candidate/index.html]`; after editing page script: `node tools/site-test.mjs --fix-csp` |
| One scan on GitHub | `gh api -X POST repos/$R/actions/workflows/pools.yml/dispatches -f ref=$B` |
| One scan locally | `export COINGECKO_KEY=… ETHERSCAN_KEY=… LOCK_PASSPHRASE=…; node scripts/publish-data.mjs --restore; node scripts/pools.mjs && node scripts/scan.mjs` (add `node scripts/publish-data.mjs` to publish) |
| Set the pace on GitHub | edit the word in `loop/PACE` (`economy` or `full`), commit, push (section 2.3) |
| Scan now | `gh api -X POST repos/$R/actions/workflows/loop.yml/dispatches -f ref=$B -f 'inputs[mode]=live' -f 'inputs[by]=manual'` |
| Rehearse the loop | the same with `inputs[mode]=rehearsal` |
| Pause the loop | `gh api -X PUT repos/$R/actions/workflows/watchdog.yml/disable`, same for `loop.yml`, then cancel the running run: `gh api -X POST repos/$R/actions/runs/<id>/cancel` (the Worker's cron then finds `loop.yml` disabled: GitHub refuses its dispatch and it records `refused`, harmless; stop the server's service too if it runs) |
| Promote loop code | edit `loop/PIN` to the full SHA of a tested commit, commit, push; the next loop run uses it |
| Page deploy | copy `tools/candidate/index.html` → `site/app/index.html`, commit, push (triggers `pages.yml`), or `gh api -X POST repos/$R/actions/workflows/pages.yml/dispatches -f ref=$B`; then dispatch `live-audit.yml` |
| Worker deploy / test | `worker.yml` with `inputs[mode]=deploy`, then `test`, then `sync`. Locally: `CF_ACCOUNT_ID=… CF_API_TOKEN=… LOCK_PASSPHRASE=… [GH_DISPATCH_TOKEN=…] node scripts/worker.mjs deploy` (deploy fails, saying what is missing, until the lease, the mirror and the cron are all ready) |
| Simulator data store deploy / close | `gh api -X POST repos/$R/actions/workflows/sim-store.yml/dispatches -f ref=$B -f 'inputs[mode]=deploy'` (or `off`). Locally: `CF_ACCOUNT_ID=… CF_API_TOKEN=… node scripts/sim-store.mjs deploy`. Packing, sending and fetching: `tools/simstore/README.md` |
| Pages mirror | runs by itself after each `pages` deploy; by hand `gh api -X POST repos/$R/actions/workflows/mirror.yml/dispatches -f ref=$B`; audit it with `live-audit.yml` `-f 'inputs[host]=cloudflare'`. Locally: `node scripts/mirror.mjs build <dir>`, then `npx wrangler@4.40.0 pages deploy <dir> --project-name assim-ls --branch main` |
| D1 jobs | `d1.yml` with `inputs[mode]=check|setup|import|verify|score-check|audit|fix|restore-check|restore|raw-backfill`. Locally: `node scripts/d1.mjs <mode>` (needs `CF_*`; `LOCK_PASSPHRASE` for import/verify/audit/fix/backup/restore/raw-backfill; `raw-backfill --cache <out/cache>` after `publish-data.mjs --restore`) |
| Market caches onto a new host | `LOCK_PASSPHRASE=… node scripts/cachecopy.mjs open --backup <dated backup folder, e.g. R2's data/latest> --lock lock --to out/cache` (`check` first; docs/RESTORE.md "The market caches"); the exact days, TVL readings, candles and hourly prices come back from D1 by themselves in the first pass |
| Backup now | `gh api -X POST repos/$R/actions/workflows/backup.yml/dispatches -f ref=$B` (also makes a D1 copy) |
| Restore drill | `restore-drill.yml` dispatch |
| Seal a request | `node scripts/seal-input.mjs --inbox --in request.json` → commit the new `inbox/<random>.json` |

**Owner-only actions** (need the owner's explicit yes): a real data or D1 restore, deleting tags/runs/logs, history rewrites,
new features or schedule changes in the live loop, anything that costs money or touches keys.

### 4.1 Running the scanner off GitHub (a rented Linux server, or a home machine)

> **Zero cost (owner, 20 Dec 2026):** the server is an Oracle Cloud **Always Free** account (home region Zurich). Only Always Free
> resources (one A1.Flex at 1 OCPU / 6 GB, default boot volume and network); never upgrade to Pay As You Go; a $1 budget alert
> emails the owner on any spend. If Oracle reclaims or refuses the server, GitHub's loop takes over by itself: don't pay to avoid it.

**Built: `tools/server/`** (13 Dec 2026; the owner's pick: an Oracle Cloud Always Free VM, Ampere A1 Flex, sized for 1 OCPU
/ 6 GB, Ubuntu 24.04; GitHub stays as the standby). The owner's click-by-click steps (account, VM, install, secrets, start,
pause, update, rebuild) are in **`tools/server/README.md`**; this section is the summary.

1. **Install:** on the VM, clone the repo and run `sudo bash tools/server/install.sh` (idempotent; arm64 or amd64). It
   installs Node 22 (nodejs.org tarball, SHA-256 checked), git, unattended security upgrades (no automatic reboot), a 2 GB
   swap file, the user `assim` (no sudo), `/opt/assim-ls/{bin,repo,pinned,state,home}`, `/etc/assim-ls/server.env` and
   `/etc/assim-ls/secrets.env` (names only, root:assim 0640, never overwritten), the units, a journald cap (500 MB / 1 month),
   and a firewall with SSH only (ufw; on Oracle images their own iptables rules, which already allow SSH only, are kept).
   - **`install.sh --shared`** (25 Dec 2026): for a machine that already does other work (the owner's always-on Kali desktop;
     steps in `tools/server/README.md` "On a shared home machine (Kali)"). It upgrades nothing and never turns on automatic
     updates (only missing packages, and it stops if apt's dry run would change another package), puts its own Node 22 in
     `/opt/assim-ls/node` (`run-loop.sh` puts it first on its PATH; `/usr/local/bin` untouched), leaves the firewall, swap and
     journal settings alone, and adds `assim-loop.service.d/shared.conf` (MemoryHigh 3 GB, MemoryMax 4 GB, Node heap 2.5 GB, first
     to go when memory runs out) and `assim.slice` (CPU and disk weight 20 against 100). The mode is noted in
     `/etc/assim-ls/mode`: later runs without a flag keep it, the other mode is refused; without a flag a machine in use
     (Kali, Docker or a desktop running) is refused. That machine's system disk is **not encrypted**: if it is stolen, replace
     the keys as the README's "If the computer is stolen" lists.
   - **`preflight.sh`** (read-only, no sudo; `--backup-unit <service>`): GO or NOT YET before the install. **`uninstall.sh`**:
     lists what the installer made; `--yes` stops the service (the lease goes back) and removes exactly that: the units,
     `/opt/assim-ls`, `/etc/assim-ls` with the secrets, the user `assim`.
2. **What runs:** `assim-loop.service` (user `assim`, `Restart=always`, `RestartSec=60`, memory cap 85%, `Nice=10`, read-only
   system) runs `/opt/assim-ls/bin/run-loop.sh`, one run at a time: fetch the code branch → `loop/PIN` → check that commit out
   into `/opt/assim-ls/pinned` (a git worktree of `/opt/assim-ls/repo`; `out/cache` is a link to `/opt/assim-ls/state/cache`)
   → refuse code without server mode (`SERVER_MODE` and `SERVER_LEASE` in `scripts/loop.mjs`) → the unit tests, in a clean
   environment (once a day per commit) → `node scripts/loop.mjs --mode live --by server` with `loop.yml`'s live pass and
   flags (a test keeps them equal) plus `--deadline-min 1440 --host server --pin <sha> --stop-file … --state-dir …`.
3. **Server mode** (`lib/serverloop.mjs`): the lease as `server` (15 min, renewed before each pass and every 5 min; while
   GitHub holds it: `ready` every 5 min and `take` every minute until GitHub hands back); no pass and no publish without a
   live lease of its own (fail closed; exit 75 → the service retries); after each publish the data commit's files go to the
   Worker's `/live` mirror; the run ends after 24 h, after a pass when `loop/PIN` changes or the stop file exists, or when
   the lease is lost; SIGTERM (`systemctl stop`) stops the pass and releases the lease.
4. **Pushes:** `git push` to `data` and to the code branch (`inbox/` removals) with `ASSIM_GH_TOKEN` through a git credential
   helper that reads it from the environment (never stored).
5. **Sealed copies:** `assim-backup.timer` (every 15 min) runs `dispatch-backup.sh`: `backup.yml` with `by=loop` through the
   GitHub API every 2 h (a failed start is retried 15 min later), only while the server's lease note says it holds the lease.
6. **Owner's view:** `sudo /opt/assim-ls/bin/status.sh` (one line: service, pinned commit, the run's state word, last pass,
   24-hour ok/failed, lease holder, copies, disk free); the journal holds the public lines only.
7. Not portable as-is: `scripts/alarm.mjs` (GitHub issues: on the server a passphrase mismatch is only logged, nothing is
   published, and GitHub's standby raises the alarm if its own passphrase fails too), the watchdog mode of `loop.mjs` and the
   `restore.mjs --apply` loop check (both need `GITHUB_REPOSITORY` and the GitHub API; off GitHub the restore refuses — see
   5a step 4). On a new git host, change `/etc/assim-ls/server.env` (repository URL, `owner/name`, branch; `LIVE_API` if the Worker moves).
8. **Publishing the page elsewhere if Pages is gone:** the Cloudflare Pages mirror (`mirror.yml`, section 2.4) already serves
   it; to run it without GitHub Actions: `node scripts/mirror.mjs build <dir> --lock <lock.json>`, then wrangler as in the
   table above. Otherwise any static host serving the `pages.yml` layout
   (blank `index.html`, `robots.txt`, `<SLUG>/index.html`, `<SLUG>/lock.json`). Then change, in one commit: the page's
   `<meta name="lps-data">` and CSP `connect-src` (where the `data` branch files are served: a raw-file URL of the new git
   host, or upload them to the static host after each pass), `ORIGIN` in `worker/api.mjs` (then redeploy the Worker),
   `scripts/site-headers.mjs`, `tools/live-audit.mjs`, and the tests that pin these (`test/site-page.test.mjs`,
   `test/worker.test.mjs`). Files that hard-code the repo or branch: `loop.yml`, `watchdog.yml`, `pages.yml`, `live-audit.yml`,
   `scripts/loop.mjs`, `scripts/site-headers.mjs`, `site/app/index.html`, `tools/candidate/index.html`, `tools/live-audit.mjs`,
   `tools/site-test.mjs`, `worker/api.mjs`, `test/restore.test.mjs`, `test/site-page.test.mjs`, `test/worker.test.mjs`.

## 5. Restore, in order

You need: the backups, the **lock passphrase** (or recovery key), new copies of the API keys, and a Cloudflare account.
Restore in this order: **verify → code → data → D1 → secrets → Worker → page → market caches → loop.**

### 5a. From the owner's vault (Kali machine)

`/vault/staging/assim-ls/<YYYY-MM-DD>/` holds: `code/latest.bundle`, `data/latest/…` (newest sealed data backup folder,
unchanged), `archive/latest/…` (newest sealed D1 copy), `HANDOVER.md`, `MANIFEST.json` (each file's size, SHA-256, UTC time;
code head and branch, data stamp, archive stamp). The Sunday bundles (`code/weekly-<date>.bundle`; newest 4 kept in the bucket)
are fetched once each into `/vault/staging/assim-ls/weekly/`. From the next copy of the script, `/vault/staging/assim-ls/sim/` holds the wallet simulator's data (bucket `assim-ls-sim`, each SQL file once; `tools/simstore/README.md` unpacks it): that needs the vault's read-only R2 token widened to that bucket, and the updated script on the vault (open on 26 Dec 2026); without either the rest of the night goes on as before. `/vault/staging/assim-ls/HANDOVER.md` is the newest copy.
The nightly pull is `tools/vault/75-assim-ls.sh` in this repo, installed on the vault as `/opt/vault/jobs/75-assim-ls.sh` and
run by the vault's own runner (systemd timer, 03:00 local time, secrets from `/etc/vault/secrets.env`). It verifies every file
against `MANIFEST.json`, runs `git bundle verify`, fails if the backup is over 48 h old, and never deletes anything: each night
adds about the size of the code bundle (~330 MB). Pruning old nights is the owner's manual job.

1. **Verify.** Run `/opt/vault/jobs/75-assim-ls.sh` (it verifies the newest night), or by hand:
   `cd /vault/staging/assim-ls/<date> && find . -type f ! -name MANIFEST.json -exec sha256sum {} + | sort -k2`, and
   compare each hash and size with its entry in `MANIFEST.json` (`jq . MANIFEST.json`). **Check:** every file matches; the code
   head in the manifest equals `git bundle list-heads code/latest.bundle`.
2. **Code.** `git bundle verify code/latest.bundle && git clone code/latest.bundle assim-LS && cd assim-LS`.
   Create an empty repo on the new host (public or private; private is safer), then
   `git remote set-url origin <new url> && git push origin --all && git push origin --tags`. Make the code branch the default
   branch (scheduled workflows run from it). If the branch name changes, update every file listed in 4.1 step 8.
   **Check:** `git cat-file -e $(cat loop/PIN)^{commit}` succeeds; `node --test test/*.test.mjs` passes.
3. **Check the data copy** (needs `LOCK_PASSPHRASE` in the environment):
   `node scripts/restore.mjs drill --backup <vault>/data/latest/<stamp> --stamp <stamp> --lock lock --max-age-h 100000`.
   **Check:** every check passes (files open with the lock, shapes per `docs/DATA.md`, dry-run pass).
4. **Restore the data and backup branches.** `restore.mjs --apply` needs the GitHub API and an existing `backup` branch,
   so on a fresh host build both by hand from the checked folder (`<folder>` = `data/latest/<stamp>`):
   - `data` = one orphan commit of the folder's top-level `*.json` files (not `lock/`, not `d1/`):
     `mkdir /tmp/d && cp <folder>/*.json /tmp/d && cd /tmp/d && git init -q && git checkout -q --orphan data && git add . && git commit -qm "data: restored <stamp>" && git push <new url> data:refs/heads/data`
   - `backup` = an orphan commit holding the whole folder as `<stamp>/` plus a `README.md` (`backup.yml` checks out that
     branch and adds to it): `mkdir /tmp/b && cp -r <folder> /tmp/b/<stamp> && echo "Sealed backups (docs/RESTORE.md)" > /tmp/b/README.md && cd /tmp/b && git init -q && git checkout -q --orphan backup && git add . && git commit -qm "backup: seeded from <stamp>" && git push <new url> backup:refs/heads/backup`
   - If the old GitHub repo still exists with its branches, use `docs/RESTORE.md` steps 1–7 instead (`restore.yml`).
   - **Check:** in the repo, with `LOCK_PASSPHRASE`, `node scripts/publish-data.mjs --restore` says the data branch is present and restores its files.
5. **Restore D1** (owner's yes; `docs/RESTORE.md` "The D1 archive"). New Cloudflare account: create the API token (section 3),
   then `node scripts/d1.mjs setup` (creates `assim-ls-archive`, applies `db/schema.sql`). Point `--backup` at a folder that
   holds `d1/archive.json` **and** the same stamp's `keys.json` and `lock/` (copy them in from the data folder of that stamp
   if `archive/latest/` lacks them). Then:
   - `node scripts/d1.mjs restore-check --offline --backup <folder> --lock lock` (**check:** every table's rows and checksum pass);
   - `node scripts/d1.mjs restore --backup <folder> --db assim-ls-archive` (dry run; prints the exact confirmation text);
   - `node scripts/d1.mjs restore --backup <folder> --db assim-ls-archive --apply --confirm "RESTORE D1 <stamp> INTO assim-ls-archive"`.
   The free plan writes ~100,000 rows/day per account; a restore uses up to 68,000 a day, so ~275,000 rows take **about 5
   days** (the raw tables add about 1,400 rows a day and their backfill on top): rerun after 00:00 UTC each day until it says `complete`. Then `node scripts/d1.mjs import` (newest days from
   `history.json`) and `node scripts/d1.mjs restore-check --backup <folder>` and `verify`.
6. **Secrets.** Re-create every row of section 3 on the new host (new API keys from each provider; `LOCK_PASSPHRASE` from the
   owner). **Check:** `secrets.yml` prints yes for each; `lock.yml` says the real lock and the sealed config open.
7. **Worker.** `worker.yml` mode `deploy` (or `node scripts/worker.mjs deploy`); the account needs a workers.dev subdomain
   (Cloudflare → Workers & Pages). It also makes the `lease` row (never in a D1 copy) and the bucket `assim-ls-live`, uploads
   `LIVE_WRITE_KEY` and `GH_DISPATCH_TOKEN` and sets the watchdog cron. Then `test` and `sync`. If the host changes, update
   `LIVE_API` in `loop.yml` and `watchdog.yml` and the server's `secrets.env`. If the subdomain differs, update the Worker host in the page CSP,
   `lib/apitoken.mjs`, `tools/site-test.mjs` and the tests. **Check:** `test` passes; unauthenticated `/v1/meta` returns 401.
8. **Page.** Enable Pages with source "GitHub Actions" (or a static host, 4.1 step 8); dispatch `pages.yml` (its success starts
   `mirror.yml`, the Cloudflare Pages copy; needs "Cloudflare Pages: Edit" on `CF_API_TOKEN`).
   **Check:** the page unlocks with the passphrase and shows the restored data's times; `live-audit.yml` and `site-check.yml` pass.
9. **Market caches** (optional, saves hours of slow reads): `node scripts/cachecopy.mjs open --backup <folder> --lock lock --to out/cache`
   from the newest backup folder's `cache/market.json` (docs/RESTORE.md "The market caches"); the exact days, TVL readings,
   candles and hourly prices come back from D1 in the first pass by themselves.
10. **Loop.** Enable `loop` and `watchdog`; dispatch `loop` live (section 4), or start the systemd service. **The server:**
   nothing on it needs restoring (the data lives on `data`, `/live`, D1 and the backups); a lost or reclaimed VM is rebuilt
   with `tools/server/README.md` from step 3, with the same secrets.
   **Check:** within ~10 min a new pass appears (`live.json` time moves), `backup.yml` runs, and `restore-drill.yml` passes.

11. **Simulator data** (optional; not needed by the scanner): on the same Cloudflare account it is still in `assim-ls-sim`: make a new upload
   key (section 3), run `sim-store.yml` deploy, then `client.mjs pull` and `pack.mjs unpack` (`tools/simstore/README.md`, "Getting it
   back"). On a new account there is no copy: collect it again (`tools/sim/README.md`). **Check:** `unpack` ends with `0 refused`.

### 5b. From R2 directly

Bucket `assim-ls-backups`, same layout as the vault folder. S3 endpoint = the account's R2 endpoint
(`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, kept as `ASSIM_R2_ENDPOINT` in the vault). With the read-only key:

```sh
rclone config create assim-r2 s3 provider=Cloudflare access_key_id=<ACCESS_KEY_ID> \
  secret_access_key=<SECRET_ACCESS_KEY> endpoint=<R2_ENDPOINT> acl=private
rclone lsf -R assim-r2:assim-ls-backups | head      # see the layout
rclone copy assim-r2:assim-ls-backups/<prefix> ./restore/ --progress
```

Then follow 5a from step 1. No R2 access at all (Cloudflare account lost too): use the vault or GitHub copies.

### 5c. From the GitHub repo, if still reachable

`git clone --mirror https://github.com/kereslek/assim-LS.git` (all branches: code, `data`, `backup`, and tags), push the
mirror to the new host (`git push --mirror <new url>`), then follow `docs/RESTORE.md` (data) and its "D1 archive" part.
Hourly artifacts (2 days) and Actions caches cannot be cloned; download artifacts with `gh run download` while they last.

## 6. Data protection

No contents are ever written here or in any public log. Kinds of personal data and where they live:

| Kind | Stored in | Protection |
|---|---|---|
| Owner settings (ticket size, thresholds, stop-loss, `leakSensitive` strings such as wallet-related identifiers) | `lock/config.sealed.json` | Sealed to the X25519 inbox key; opened only inside Actions/the loop |
| Owner-only fields (ticket, stop-loss, watch flags) | `owner.json` on `data` | AES-256-GCM under the private key (owner slots only) |
| Watch list (tokens/pools the owner always includes) | `guests.json` (`watch`); requests in `inbox/` | Private key; requests sealed to the inbox key, removed after applied; logs show counts only |
| Guest/member access: labels, roles, expiry, loop-made guest passphrases for the owner's page | `guests.json` | Private key (guests cannot open it) |
| Key material | `keys.json` | Wrapped keys only: owner slots (passphrase), recovery slot, master slot, guest slots (PBKDF2 per passphrase); readers without a key see counts only |
| API token hashes | KV `assim-ls-auth` | SHA-256 hashes with role and end; no names, no tokens |
| Logs of passes | `log.json` on `data` | Sealed (`lib/quietlogs.mjs`); public Actions logs show pass/fail, counts, dates, category words |
| Market data (pools, fees, history) | `live.json`, `history.json`, `backtest.json`, `snapshots.json`, D1 | Sealed on `data` (market key; guests can read); D1 holds market data only and never writes `leakSensitive` pools |
| Backups | `backup` branch, artifacts, D1 copies, R2, vault | The same sealed files unchanged; the D1 copy and the market caches' copy sealed under the owner slot |

Guards: `leak.yml` (weekly scan of all branches, history and logs for private strings), the owner-sensitive terms guard
(`lib/sensitive.mjs`, `scripts/sensitive-check.mjs`, `test/sensitive.test.mjs`: no tracked file may name a term on a list kept
only as salted SHA-256 hashes, such as a pool that would single out the owner's interest; it runs in every unit-test run and in
`leak.yml`; add a term with `node scripts/sensitive-check.mjs --hash TERM`, never writing the term into the repo), `prune.yml` (runs older than 7 days
deleted), low-profile site (blank root, unguessable folder, `noindex`, `no-referrer`). Obscurity is only an extra layer; the
encryption protects the data.

## 7. Rules, known problems, open decisions

### Rules (from CLAUDE.md, summarized)

- **Privacy beats everything.** Public repo, so every published file is sealed. Never print, commit, log, name a file after,
  or pass as a workflow input (inputs are echoed in public logs) any address, amount, ID, share, secret, or which pools are
  the owner's; no inference leaks. Seal private inputs to the inbox key first.
- **Never open data files** in a working session: `config.json`, `inbox.json`, `lock*.json`, `guests.json`, `owner.json`,
  `history.json`, `live.json`, `snapshots.json`, anything on `data`/`backup`/off-site copies. Decryption happens only inside jobs.
- **Missing is never zero.** Unread = `null`, shown as "—"; keep the last good value marked stale; never default a failed call to a number.
- **Secrets only in the host's secret store**, never in chat, code, commits or inputs.
- **Commit hygiene:** no private values or model names in commits; work on the code branch; no force pushes except the
  scripted `data` publish and `backup-trim`.
- **Approvals:** irreversible steps (restores that write, deleting runs/logs/tags, history rewrites, schedule or feature
  changes in the live loop, anything that costs money, keys) need the owner's explicit yes. Deploying the page and backups
  are pre-approved. Obvious fixes (a blank score, a refused data source, a flaky test, a number that disagrees with its
  cross-check) are fixed, tested, audited and put live without asking, then reported (owner, 20 Dec 2026).
- **Top and bottom 10% (owner, 25 Dec 2026):** every ranked figure's top 10% and bottom 10% are checked against an independent
  source or our own exact data after each change to a method, before it goes live, and on a schedule; after a major fix again.
  An entry nothing confirms is reported as unconfirmed (CLAUDE.md, standing rules).
- **Test before deploy:** every UI change on a phone width (≤ 430 px, WebKit) and a laptop (1300–1920 px); `live-audit.yml` after deploy. Mockups before code; never show fake data without a "MOCKUP" ribbon.
- **Usage limits** for the AI operator are in CLAUDE.md ("Standing rules").

### Known problems

| Problem | Detail |
|---|---|
| GitHub cron is best-effort | Schedules fire late or not at all; the Worker's own cron starts the scans and `watchdog.yml` covers for it |
| Between scans at economy pace | The page's data is up to 8 h 20 min old and its badge reads STALE from one hour on; sealed requests in `inbox/` (a guest added or removed, a passphrase change, the watch list) wait for the next scan: for one now, start `loop.yml` by hand ("Scan now", section 4) |
| Actions as the 24/7 host | The whole system depends on one GitHub account and on long Actions jobs; a lock or policy change stops scanning, page, backups and the off-site trigger at once (the server kit, section 4.1, moves the loop off it once deployed) |
| Oracle idle reclaim | Oracle may reclaim an Always Free VM idle for 7 days (95th-percentile CPU, network and, on Ampere, memory all under 20%); the lease then runs out and GitHub's standby takes over; rebuild with `tools/server/README.md` |
| Pool-list rebuild time | Was 35–55 min and was killed by the 50-min pass limit (4–7 Dec 2026). Since 12 Dec 2026: 90 min for list passes, and the v3 creation events are cached in `out/cache` (`lib/evcache.mjs`) and read within a 25-min cap (about 12 min warm). Losing the cache (a new host, an expired Actions cache) means one slow read again |
| D1 backup read cap | A copy is refused above 1,500,000 rows read; a copy read 388,923 rows on 20 Dec 2026 (the raw tables' backfill about 95,000 more to come); the archive grows ~7,500 rows/day the raw tables ~1,400 and the daily scores 300, so the cap is reached **around early April 2027**. Owner to pick: (a) monthly carry-forward copies, or (b) D1 paid plan |
| D1 storage | Free plan 500 MB per database: hours fill it in ~2.5 years; with the raw facts (about 70 MB a year) and the daily scores (about 21) in under 2 years |
| D1 restore speed | Free plan writes 100,000 rows/day: a full restore takes ~5 days |
| CoinGecko quota | Demo key 10,000 calls/month; when out, fallbacks serve until the 1st |
| Vault nightly growth | Each night adds a dated folder (about the size of the code bundle, ~330 MB, so ~10 GB a month) to `/vault/staging/assim-ls/`; the job never deletes; pruning old nights is the owner's manual job |
| Backup branch size | ~1.3 GB of folders (Nov 2026), trimmed monthly |
| Leak check coverage | `leak.yml` searches for every secret any workflow uses (all but GitHub's own per-run token); `test/leak-coverage.test.mjs` fails when a new one is missing there |

### Open decisions (all **open** on 12 Dec 2026)

| Decision | Options / note |
|---|---|
| Move the 24/7 scanner to a rented server | **Decided: Oracle Cloud Always Free** (13 Dec 2026), GitHub as the standby; kit built (`tools/server/`, section 4.1); `loop/PIN` with server mode promoted 13 Dec 2026 (e575550; the Worker `assim-ls-api` with the lease, `/live` and the watchdog cron deployed the same day); open: the owner creates the VM |
| Which machine runs the scanner (25 Dec 2026) | **Plan: the owner's own always-on Linux machine first**, once it is on a wired network and has had a week of clean nights; Oracle Always Free is parked as a later add-on (no free capacity; stack saved); a paid EU server (about 6-8 EUR a month) is the fallback and needs the owner's yes. Until then GitHub Actions runs the loop. The kit for it is built (`install.sh --shared`, `preflight.sh`, `uninstall.sh`, section 4.1; 25 Dec 2026): the owner installs it when the preflight says GO |
| Move the watchdog to a Cloudflare scheduled Worker | Would survive GitHub cron gaps; not built |
| Spike alerts | Proposed design "O + (a)" (mockup on 28 Nov 2026); awaiting the owner's pick; not built |
| ntfy | Phone alerts: **parked by the owner on 26 Dec 2026** ("no need for notifications yet"); later system issues first, general ones after; not wired into the code (no ntfy host in it) |
| Infura | **Wired 20 Dec 2026** (`lib/keyrpc.mjs`; the owner added the secret `INFURA_KEY` the same day): first among the Ethereum and Base nodes, the public nodes the fallback, within its free plan's guard; Alchemy (`ALCHEMY_KEY`) the same way, first when both are set. Live in the loop once `loop/PIN` names 8b233a0 or later; open: that promotion |
| Solana expansion | Owner wants it eventually (20 Dec 2026): Raydium CLMM, Orca Whirlpools, Meteora DLMM readers; keyed RPC Helius (free plan) first, public nodes as fallback, reads run in Actions; plan + mockups before building; not built |
| D1 copy past the read cap | (a) or (b) above, before early April 2027 |
