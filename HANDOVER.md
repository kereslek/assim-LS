# assim-LS handover

This file lets someone else (a person or another AI, with no access to the previous sessions) take the project over and
restore it from backups alone, for example if the GitHub account were locked without warning. It is public (the repo is
public) and is also copied off-site with every backup. It holds **no secrets and no personal data**: secrets are named,
never shown. Where something is not recorded in the repo, it says **unknown — ask the owner**.

Written 12 Dec 2026; the Cloudflare Pages mirror and the page's two data sources added 13 Dec 2026. Update it in the same commit as any change to hosting, deployment, the database, domains, external
services, secret names, how to restore, or the rules (CLAUDE.md, "Handover file").

## 1. What it is, status, date

**assim-LS** is a private, always-on **DeFi liquidity-pool scanner** with a dashboard. It reads public chain and market data
(Uniswap v3/v4 and PancakeSwap v3 on Ethereum and Base), maps each pool's liquidity, measures fees, volume and TVL, scores
pools, keeps their history, and shows it on a single-page dashboard. Everything it publishes is **encrypted** (AES-256-GCM);
the page decrypts in the browser after a passphrase. Read-only: it holds no wallet keys and makes no transactions.

| Part | State on 12 Dec 2026 |
|---|---|
| Scanner loop | Live, 24/7 as chained GitHub Actions jobs (`loop.yml`), code pinned by `loop/PIN` |
| Dashboard | Live on GitHub Pages, page build `v0.8.7` (`site/app/index.html`); candidate `v0.8.8` in `tools/candidate/index.html` (reads GitHub and the Worker's `/live/` copy at once), not deployed |
| Cloudflare Pages mirror | **Built, not yet run** (13 Dec 2026): `mirror.yml` deploys the same site to the Pages project `assim-ls` (`assim-ls.pages.dev`) after every Pages deploy; waits for the owner to add "Cloudflare Pages: Edit" to `CF_API_TOKEN` (section 3) |
| D1 archive + read API | Live: Cloudflare D1 `assim-ls-archive`, Worker `assim-ls-api`, KV `assim-ls-auth` |
| Backups | Live: sealed copies every ~2 h (artifacts, 2 days), daily/weekly folders on the `backup` branch (1 year), weekly sealed D1 copy |
| Off-site copies | Cloudflare R2 bucket `assim-ls-backups` (first verified upload 12 Dec 2026): the full copy daily, and the sealed data refreshed after every later backup, so data in R2 is at most about 2 h old (none 00:30–03:30 UTC); pulled nightly into the owner's vault, so data there is under about 24 h old |
| Unit tests | 570 passing (`node --test test/*.test.mjs`, Node 22, about 2–3 min) |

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
| Actions artifacts `backup-<stamp>` | Every ~2-hourly sealed copy, 2 days | `backup.yml` |
| Actions caches `loop-cache-*`, `history-*` | `out/cache`: public market-data caches (prices, CoinGecko universe, API counts, v3 creation events) | `loop.yml`, `pools.yml` |

There is **no `gh-pages` branch**: Pages is deployed from an Actions artifact. Never open data files (see section 7).

### 2.2 GitHub Actions workflows (`.github/workflows/`)

All jobs use Node 22 and run their unit tests first. Cron times are UTC and best-effort (GitHub often skips them).

| Workflow | Trigger | Purpose |
|---|---|---|
| `loop.yml` | dispatch (`mode` rehearsal/live, `by`); cron `23 */6 * * *` (fallback start) | The always-on scanner: passes every 6 min for ~5 h 20 min, then dispatches its successor |
| `watchdog.yml` | cron `7-59/20 * * * *`; dispatch (dry run by default) | Starts `loop` when no loop run is queued/running and `live.json` on `data` is > 20 min old |
| `backup.yml` | dispatched by the loop at start and every 2 h; cron `17 */2 * * *`; dispatch | Sealed copy → artifact; day's first → `backup` branch; weekly sealed D1 copy |
| `backup-trim.yml` | cron `47 3 1 * *`; dispatch (dry run) | Monthly fold of the `backup` branch history (tag first) |
| `restore-drill.yml` | cron `29 5 * * 0` (Sundays); dispatch | Decrypts newest hourly + daily copy, rebuilds the data branch in a temp dir, dry-run pass; checks newest D1 copy (≤ 8 days). Then restores from R2 alone (every object against MANIFEST.json, the bundle cloned and verified, the data and D1 copies opened) and prints `r2 restore: PASS/FAIL` |
| `restore.yml` | dispatch only (`stamp`, `confirm`, `dry_run`) | Replaces the `data` branch from one backup; real run needs `RESTORE <stamp>` |
| `offsite.yml` | after every successful backup, about every 2 h (`workflow_run` for backups started by hand or cron; `backup.yml` dispatches it itself for the loop's backups, since GitHub fires no `workflow_run` for a run its job token started); cron fallbacks 00:23 and 03:41 UTC; dispatch (`mode` run/probe, `force`); no run starts 00:30–03:30 UTC (the vault's pull) | `scripts/offsite.mjs`: the day's first run uploads the code bundle (+ a weekly one on Sundays, 4 kept), the newest sealed data copy, a fresh sealed D1 copy (with its keys.json and lock), this file and a manifest to R2; later runs that day replace only `data/latest/` with a newer backup and rewrite the manifest (each checked: read back, sizes, SHA-256); rclone is the pinned official release (v1.68.2), since Ubuntu's 1.60 package cannot upload to R2 (501 NotImplemented) |
| `pages.yml` | push to `site/**` or itself; dispatch | Builds and deploys the dashboard to GitHub Pages |
| `mirror.yml` | after every successful `pages` run (`workflow_run`); dispatch | `scripts/mirror.mjs`: the same site (blank root, `robots.txt`, `<SLUG>/index.html`, `<SLUG>/lock.json`) plus `_headers` (`X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer`) by direct upload (wrangler 4.40.0, pinned, through `npx`) to the Cloudflare Pages project `assim-ls`, made if missing; then checks every file's bytes and both headers on `assim-ls.pages.dev`. Log: yes/no, counts, sizes only |
| `site.yml` | dispatch (`page`, `only`, `repeat`, `probe`, `audit`) | Browser tests on made-up fixtures: WebKit iPhone 15 + Chromium Pixel 7, 3D and 2D looks |
| `live-audit.yml` | after deploys, cron `43 4 * * *`, dispatch (`links`, `host` github/cloudflare) | Unlocks the live page and clicks every control (pass/fail only); `host=cloudflare` audits the Pages mirror |
| `site-check.yml` | cron `41 6 * * 1`; dispatch | Live site headers and TLS, pass/fail |
| `pools.yml` | push to `scripts/pools.mjs`, `scripts/scan.mjs`, itself; dispatch | One full scan outside the loop (pool list + scan + publish) |
| `diag.yml` | dispatch | Diagnostics (price sources, creation events, spikes, history audits) |
| `backtest.yml` | cron `41 4 * * *`; dispatch | Seals `backtest.json` (simulated LP positions on the top pools) |
| `d1.yml` | dispatch (`mode`: check, setup, import, verify, audit, fix, restore-check, restore) | D1 archive jobs |
| `worker.yml` | dispatch (`mode`: deploy, test, sync, cleanup) | Deploys/tests the Worker `assim-ls-api` |
| `test.yml` | push to `lib/`, `test/`, `scripts/`, `worker/`, `db/`; dispatch | Unit tests |
| `lock.yml` | push to lock code; dispatch | Lock rehearsal with a dummy passphrase; yes/no that the real lock opens |
| `lock-init.yml` | dispatch | Created the lock once; refuses to overwrite |
| `leak.yml` | cron `37 4 * * 1`; dispatch | Scans every branch, file version, commit message and recent logs for private strings |
| `prune.yml` | cron `47 2 * * *`; dispatch | Deletes finished runs older than 7 days |
| `secrets.yml` | push to itself; dispatch | yes/no that `LOCK_PASSPHRASE`, `COINGECKO_KEY`, `ETHERSCAN_KEY` exist |
| `probes.yml`, `probes-btceth.yml` | push / dispatch | One-off reachability and discovery probes (public data) |

### 2.3 The scanner (always-on loop)

- **A pass** = `node scripts/pools.mjs` (the pool list, only when `out/pools-ethereum.json` is missing or > 6 h old; about 12 min with a warm cache, much longer cold)
  then `node scripts/scan.mjs` (maps, fees, windows, scores, sealed outputs, D1 writes). The loop publishes after each pass.
- **The loop** = `scripts/loop.mjs --mode live`: a pass every 360 s until a 320-min deadline; 50-min pass limit, 90 min for a
  pass that rebuilds the pool list. At start it restores state from the `data` branch; a failed pass never ends the loop.
- **PIN:** `loop/PIN` holds one full commit SHA. `loop.yml` and `watchdog.yml` check out that commit into `pinned/`, so pushes
  don't change a running loop. Promoting new code = a commit that edits `loop/PIN` (after every audit passes).
- **Successor:** after ≥ 30 min of running, the loop writes `out/loop/successor` = yes and the last step runs
  `gh workflow run loop.yml -f mode=live -f by=self`.
- **Watchdog:** every 20 min; starts the loop with `by=watchdog` when nothing is running and `live.json` is stale.
- **Keys step:** each pass reads `inbox/` at the code branch tip, applies sealed requests once (guests, watch list, passphrase
  changes; `lib/guests.mjs`), then removes the applied files. It also syncs API token hashes to KV (`lib/apiauth.mjs`).
- **Alarm:** if `LOCK_PASSPHRASE` opens no owner slot, `scripts/alarm.mjs` publishes a readable `status.json` flag and opens one
  GitHub issue; the next good pass clears both.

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
| `assim-ls-archive` | D1 database (free plan) | Permanent history: `pools`, `pool_day`, `pool_hour`, `meta`, `schema_migrations` (`db/schema.sql`). Market data only |
| `assim-ls-api` | Worker on the account's `workers.dev` subdomain | Read-only API over D1: `/v1/meta`, `/v1/days`, `/v1/hours`, `/v1/find`; bearer tokens; CORS only for the dashboard origin |
| `assim-ls-auth` | KV namespace | SHA-256 hashes of API tokens with role and end; its id recorded in D1 `meta` |
| `assim-ls-backups` | R2 bucket (new, 12 Dec 2026) | Off-site copies (section 5) |
| `assim-ls` | Pages project (made by `mirror.yml` on its first run; not yet run on 13 Dec 2026) | The dashboard's mirror at `assim-ls.pages.dev`: direct upload, production branch `main`, no Git connection, no custom domain |

Worker bindings: `DB` (D1), `AUTH` (KV), `BUILD` (plain text, the commit). The Worker has no secrets. Its host is
`assim-ls-api.<account subdomain>.workers.dev`.

### 2.6 External hosts the code calls

| Kind | Hosts |
|---|---|
| Ethereum RPC | `1rpc.io`, `rpc.mevblocker.io`, `eth.drpc.org`, `ethereum-rpc.publicnode.com`, `rpc.flashbots.net`, `eth.llamarpc.com` |
| Base RPC | `mainnet.base.org`, `base.drpc.org`, `base-rpc.publicnode.com` |
| Probes only (BNB, Arbitrum) | `bsc.drpc.org`, `bsc-rpc.publicnode.com`, `bsc-dataseed.bnbchain.org`, `arbitrum.drpc.org`, `arbitrum-one-rpc.publicnode.com`, `arb1.arbitrum.io` |
| Explorers | `eth.blockscout.com`, `base.blockscout.com`, `api.etherscan.io` (key) |
| Prices / market | `api.coingecko.com` (key), `coins.llama.fi`, `api.geckoterminal.com`, `api.dexscreener.com`, `api.exchange.coinbase.com`, `api.coinbase.com`, `api.kraken.com`, `www.okx.com`, `api.kucoin.com`, `api.gateio.ws`, `pro-api.coinmarketcap.com` (optional key) |
| Probes / backtest | `api.gopluslabs.io`, `yields.llama.fi`, `api.revert.finance` |
| Infrastructure | `api.cloudflare.com` (D1, KV, Worker), `api.github.com` (dispatch, prune, watchdog), `raw.githubusercontent.com` (page data), R2 S3 endpoint (off-site) |

Link-only hosts in the page (not fetched): `coingecko.com`, `coinmarketcap.com`, `etherscan.io`, `basescan.org`, `app.uniswap.org`, `revert.finance`.

## 3. Secrets and configuration (names only)

| Name | Where it is kept | What it is for | Re-issued at |
|---|---|---|---|
| `LOCK_PASSPHRASE` | GitHub Actions secret | Opens an owner key slot; seals/opens every data file, backup and D1 copy | **Cannot be re-issued.** Owner-held. Changing it = an `owner-add` request from the unlocked page, then update the secret. Lost with the recovery key = all sealed data lost. Where the owner keeps it: unknown — ask the owner |
| Recovery key | Owner only | Opens the recovery slot in `keys.json` (alternative to a passphrase) | Page → Settings → Recovery key. Where kept: unknown — ask the owner |
| `COINGECKO_KEY` | GitHub Actions secret | CoinGecko Demo API (10,000 calls/month) | coingecko.com developer dashboard |
| `ETHERSCAN_KEY` | GitHub Actions secret | Etherscan API (`lib/etherscan.mjs`) | etherscan.io → API keys |
| `CMC_API_KEY` | GitHub Actions secret (optional) | CoinMarketCap slugs for token links | pro.coinmarketcap.com dashboard |
| `CF_ACCOUNT_ID` | GitHub Actions secret | Cloudflare account for D1/KV/Worker | Cloudflare dashboard (account home) |
| `CF_API_TOKEN` | GitHub Actions secret | D1 edit, Workers Scripts edit, Workers KV edit, read the workers.dev subdomain; **Cloudflare Pages: Edit** for `mirror.yml` (not yet added on 13 Dec 2026) | Cloudflare → My Profile → API Tokens (edit the token, add Account → Cloudflare Pages → Edit) |
| `ASSIM_R2_RW_ACCESS_KEY_ID`, `ASSIM_R2_RW_SECRET_ACCESS_KEY` | GitHub Actions secrets (used by `offsite.yml` since 12 Dec 2026) | Write to bucket `assim-ls-backups` | Cloudflare → R2 → Manage R2 API tokens (Object Read & Write, this bucket only) |
| `ASSIM_R2_ACCESS_KEY_ID`, `ASSIM_R2_SECRET_ACCESS_KEY`, `ASSIM_R2_ENDPOINT` | Owner's vault, `/etc/vault/secrets.env` | **Read-only** access for the vault's nightly pull and for restores | Cloudflare → R2 → Manage R2 API tokens (Object Read only, this bucket) |
| `GITHUB_TOKEN` | Automatic per job | Dispatch, push to `data`/`backup`/`inbox`, issues | Automatic |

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
| Unit tests (local, made-up data) | `node --test test/*.test.mjs` |
| Browser tests (local) | `npm i playwright@1.63.0` outside the repo, then `node tools/site-test.mjs --browser webkit --device "iPhone 15" --mode 3d [--page tools/candidate/index.html]`; after editing page script: `node tools/site-test.mjs --fix-csp` |
| One scan on GitHub | `gh api -X POST repos/$R/actions/workflows/pools.yml/dispatches -f ref=$B` |
| One scan locally | `export COINGECKO_KEY=… ETHERSCAN_KEY=… LOCK_PASSPHRASE=…; node scripts/publish-data.mjs --restore; node scripts/pools.mjs && node scripts/scan.mjs` (add `node scripts/publish-data.mjs` to publish) |
| Start the loop | `gh api -X POST repos/$R/actions/workflows/loop.yml/dispatches -f ref=$B -f 'inputs[mode]=live' -f 'inputs[by]=manual'` |
| Rehearse the loop | the same with `inputs[mode]=rehearsal` |
| Pause the loop | `gh api -X PUT repos/$R/actions/workflows/watchdog.yml/disable`, same for `loop.yml`, then cancel the running run: `gh api -X POST repos/$R/actions/runs/<id>/cancel` |
| Promote loop code | edit `loop/PIN` to the full SHA of a tested commit, commit, push; the next loop run uses it |
| Page deploy | copy `tools/candidate/index.html` → `site/app/index.html`, commit, push (triggers `pages.yml`), or `gh api -X POST repos/$R/actions/workflows/pages.yml/dispatches -f ref=$B`; then dispatch `live-audit.yml` |
| Worker deploy / test | `worker.yml` with `inputs[mode]=deploy`, then `test`, then `sync`. Locally: `CF_ACCOUNT_ID=… CF_API_TOKEN=… node scripts/worker.mjs deploy` |
| Pages mirror | runs by itself after each `pages` deploy; by hand `gh api -X POST repos/$R/actions/workflows/mirror.yml/dispatches -f ref=$B`; audit it with `live-audit.yml` `-f 'inputs[host]=cloudflare'`. Locally: `node scripts/mirror.mjs build <dir>`, then `npx wrangler@4.40.0 pages deploy <dir> --project-name assim-ls --branch main` |
| D1 jobs | `d1.yml` with `inputs[mode]=check|setup|import|verify|audit|fix|restore-check|restore`. Locally: `node scripts/d1.mjs <mode>` (needs `CF_*`; `LOCK_PASSPHRASE` for import/verify/audit/fix/backup/restore) |
| Backup now | `gh api -X POST repos/$R/actions/workflows/backup.yml/dispatches -f ref=$B` (also makes a D1 copy) |
| Restore drill | `restore-drill.yml` dispatch |
| Seal a request | `node scripts/seal-input.mjs --inbox --in request.json` → commit the new `inbox/<random>.json` |

**Owner-only actions** (need the owner's explicit yes): a real data or D1 restore, deleting tags/runs/logs, history rewrites,
new features or schedule changes in the live loop, anything that costs money or touches keys.

### 4.1 Running the scanner off GitHub (rented Linux server)

**Not designed or tested yet** (open decision, section 7). Minimal path:

1. Server: any Linux with `git`, Node **22** (the workflows' version) and outbound HTTPS to the hosts in 2.6. The loop's memory and CPU needs were never measured off GitHub (unknown; Actions runners have 4 vCPU and 16 GB; `backtest.mjs` runs with `--max-old-space-size=6144`).
2. Code: clone the repo from the new git host to `/opt/assim-ls`; check out the commit in `loop/PIN` into `/opt/assim-ls/pinned` (`git worktree add pinned $(cat loop/PIN)`).
3. Git push rights to the remote `origin` (an SSH deploy key with write access): the loop pushes the `data` branch and removes applied `inbox/` files from the code branch.
4. Environment file `/etc/assim-ls.env` (mode 600, root): `LOCK_PASSPHRASE`, `COINGECKO_KEY`, `ETHERSCAN_KEY`, optional `CMC_API_KEY`, `CF_ACCOUNT_ID`, `CF_API_TOKEN`, and `BRANCH=<code branch>` (for `inbox/`).
5. Data and caches live in the working copy: `pinned/out/cache/` (keep it: creation-event cache, prices, API counts),
   `pinned/out/data/` (sealed outputs), `pinned/out/pools-*.json`, `pinned/out/loop/`. The truth stays on the `data` branch.
6. systemd sketch (replaces `loop.yml` + `watchdog.yml`; `Restart=always` plays the watchdog). A wrapper keeps the quoting simple:

```sh
#!/bin/bash
# /opt/assim-ls/run-loop.sh  (chmod 755)
set -u
cd /opt/assim-ls/pinned
node --test test/*.test.mjs || exit 1          # a broken check never reads real data
LIVE_PASS='if [ ! -f out/pools-ethereum.json ] || [ $(( $(date +%s) - $(stat -c %Y out/pools-ethereum.json) )) -gt 21600 ]; then node scripts/pools.mjs; fi && node scripts/scan.mjs'
node scripts/loop.mjs --mode live --by manual --pass "$LIVE_PASS" --spacing 360 --deadline-min 1440 \
  --pass-timeout-min 50 --list-file out/pools-ethereum.json --list-max-age-min 360 --list-timeout-min 90
node scripts/publish-data.mjs --own-keys      # the loop's own sealed log, as loop.yml's last publish step
```

```ini
# /etc/systemd/system/assim-ls-loop.service
[Unit]
Description=assim-LS scanner loop
After=network-online.target
Wants=network-online.target
[Service]
EnvironmentFile=/etc/assim-ls.env
ExecStart=/opt/assim-ls/run-loop.sh
Restart=always
RestartSec=60
[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/assim-ls-backup.timer  (with a matching assim-ls-backup.service that runs:
#   git fetch origin data backup; node scripts/backup.mjs make --data <data checkout> --lock lock --out stage --stamp <UTC stamp> --no-prune
#   node scripts/backup.mjs daily --repo <backup checkout> --stage stage --stamp <same stamp>)
[Timer]
OnCalendar=*-*-* 00/2:17:00
Persistent=true
[Install]
WantedBy=timers.target
```

7. Not portable as-is: `scripts/alarm.mjs` (GitHub issues), the watchdog mode of `loop.mjs` and the `restore.mjs --apply`
   loop check (both need `GITHUB_REPOSITORY` and the GitHub API; off GitHub the restore refuses — see 5a step 4).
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
Restore in this order: **verify → code → data → D1 → secrets → Worker → page → loop.**

### 5a. From the owner's vault (Kali machine)

`/vault/staging/assim-ls/<YYYY-MM-DD>/` holds: `code/latest.bundle`, `data/latest/…` (newest sealed data backup folder,
unchanged), `archive/latest/…` (newest sealed D1 copy), `HANDOVER.md`, `MANIFEST.json` (each file's size, SHA-256, UTC time;
code head and branch, data stamp, archive stamp). The Sunday bundles (`code/weekly-<date>.bundle`; newest 4 kept in the bucket)
are fetched once each into `/vault/staging/assim-ls/weekly/`. `/vault/staging/assim-ls/HANDOVER.md` is the newest copy.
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
   days**: rerun after 00:00 UTC each day until it says `complete`. Then `node scripts/d1.mjs import` (newest days from
   `history.json`) and `node scripts/d1.mjs restore-check --backup <folder>` and `verify`.
6. **Secrets.** Re-create every row of section 3 on the new host (new API keys from each provider; `LOCK_PASSPHRASE` from the
   owner). **Check:** `secrets.yml` prints yes for each; `lock.yml` says the real lock and the sealed config open.
7. **Worker.** `worker.yml` mode `deploy` (or `node scripts/worker.mjs deploy`); the account needs a workers.dev subdomain
   (Cloudflare → Workers & Pages). Then `test` and `sync`. If the subdomain differs, update the Worker host in the page CSP,
   `lib/apitoken.mjs`, `tools/site-test.mjs` and the tests. **Check:** `test` passes; unauthenticated `/v1/meta` returns 401.
8. **Page.** Enable Pages with source "GitHub Actions" (or a static host, 4.1 step 8); dispatch `pages.yml` (its success starts
   `mirror.yml`, the Cloudflare Pages copy; needs "Cloudflare Pages: Edit" on `CF_API_TOKEN`).
   **Check:** the page unlocks with the passphrase and shows the restored data's times; `live-audit.yml` and `site-check.yml` pass.
9. **Loop.** Enable `loop` and `watchdog`; dispatch `loop` live (section 4), or start the systemd service.
   **Check:** within ~10 min a new pass appears (`live.json` time moves), `backup.yml` runs, and `restore-drill.yml` passes.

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
| Backups | `backup` branch, artifacts, D1 copies, R2, vault | The same sealed files unchanged; the D1 copy sealed under the owner slot |

Guards: `leak.yml` (weekly scan of all branches, history and logs for private strings), `prune.yml` (runs older than 7 days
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
  are pre-approved.
- **Test before deploy:** every UI change on a phone width (≤ 430 px, WebKit) and a laptop (1300–1920 px); `live-audit.yml` after deploy. Mockups before code; never show fake data without a "MOCKUP" ribbon.
- **Usage limits** for the AI operator are in CLAUDE.md ("Standing rules").

### Known problems

| Problem | Detail |
|---|---|
| GitHub cron is best-effort | Schedules fire far less often than set; the loop chains itself and the watchdog covers gaps |
| Actions as the 24/7 host | The whole system depends on one GitHub account and on long Actions jobs; a lock or policy change stops scanning, page, backups and the off-site trigger at once |
| Pool-list rebuild time | Was 35–55 min and was killed by the 50-min pass limit (4–7 Dec 2026). Since 12 Dec 2026: 90 min for list passes, and the v3 creation events are cached in `out/cache` (`lib/evcache.mjs`) and read within a 25-min cap (about 12 min warm). Losing the cache (a new host, an expired Actions cache) means one slow read again |
| D1 backup read cap | A copy is refused above 1,500,000 rows read; the archive grows ~7,500 rows/day, so the cap is reached **around late May 2027**. Owner to pick: (a) monthly carry-forward copies, or (b) D1 paid plan |
| D1 storage | Free plan 500 MB per database: hours fill it in ~2.5 years |
| D1 restore speed | Free plan writes 100,000 rows/day: a full restore takes ~5 days |
| CoinGecko quota | Demo key 10,000 calls/month; when out, fallbacks serve until the 1st |
| Vault nightly growth | Each night adds a dated folder (about the size of the code bundle, ~330 MB, so ~10 GB a month) to `/vault/staging/assim-ls/`; the job never deletes; pruning old nights is the owner's manual job |
| Backup branch size | ~1.3 GB of folders (Nov 2026), trimmed monthly |
| Leak check coverage | `leak.yml` passes only `COINGECKO_KEY` and `ETHERSCAN_KEY` besides the passphrase; `CMC_API_KEY`, `CF_*` and R2 keys are not scanned for |

### Open decisions (all **open** on 12 Dec 2026)

| Decision | Options / note |
|---|---|
| Move the 24/7 scanner to a rented server | "Hetzner / Oracle / wait"; sketch in 4.1 |
| Move the watchdog to a Cloudflare scheduled Worker | Would survive GitHub cron gaps; not built |
| Spike alerts | Proposed design "O + (a)" (mockup on 28 Nov 2026); awaiting the owner's pick; not built |
| ntfy | Phone alerts via ntfy: awaiting the owner's set-up ("ntfy done"); not wired into the code (no ntfy host in it) |
| Infura | A second Ethereum RPC key: awaiting the owner's sign-up ("infura done"); not wired into the code (no Infura host or secret in it) |
| D1 copy past the read cap | (a) or (b) above, before late May 2027 |
