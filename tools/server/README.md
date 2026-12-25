# The scanner on a server (a rented one, or a machine at home)

The 24/7 scanner loop runs on a small Linux server as a systemd service. GitHub Actions stays as the **standby**: a lease on
the Cloudflare Worker (`docs/DATA.md` "Primary lease and live data mirror") says who runs. While the server holds it, GitHub's
loop stays quiet. When the server stops, is paused or disappears, GitHub's loop takes over by itself. When the server comes
back, it says "ready" and GitHub hands back after its current pass.

Nothing private lives only on the server. The data stays on GitHub (`data` branch), in the Worker's `/live` copy, in D1 and in
the backups. The server holds the secrets file and the market-data caches. A lost server is rebuilt with the steps below.

Two ways to install, one kit:

- **A fresh server that does nothing else** (Oracle Cloud Always Free): "Your checklist, in order" below.
- **A machine that already does other work** (a home desktop with Kali or another Debian-based Linux): "On a shared home
  machine (Kali)" below. It installs with `--shared`, which leaves the rest of that machine alone.

| File | What it is |
|---|---|
| `install.sh` | Sets up (or updates) the machine; run as root; read it first (the top lists every step). `--shared`: on a machine that does other work |
| `preflight.sh` | Checks a machine before the install, and any time later: OK / WARN / STOP per line, then GO or NOT YET. Changes nothing |
| `uninstall.sh` | Lists what the installer made; with `--yes`, removes exactly that |
| `run-loop.sh` | One run of the loop (the service starts it again after each run): PIN → checkout → unit tests → loop |
| `assim-loop.service` | The systemd unit: user `assim`, restarted 60 s after any end, memory cap, lower priority |
| `assim-loop-shared.conf`, `assim.slice` | Only with `--shared`: fixed memory limits and the last place in the queue for the processor and the disk |
| `assim-backup.service`, `.timer` | Starts `backup.yml` on GitHub every 2 hours while the server runs the loop |
| `dispatch-backup.sh` | What the timer runs |
| `status.sh` | One line for you: service, code, last pass, 24-hour counts, lease, copies, disk free |
| `secrets.env.example` | The secret **names**; the values go only into `/etc/assim-ls/secrets.env` on the server |
| `server.env.example` | Where the code lives (repository, branch, Worker URL); not secret |
| `journald-assim-ls.conf` | A size cap for the journal (not with `--shared`) |

## Your checklist, in order

Times are rough. Steps marked **(you)** only you can do. Never paste a secret into a chat, an issue or a commit: secrets go
only into the server's secrets file (step 8).

1. **(you) Oracle Cloud account** (15 min). Go to `cloud.oracle.com`, choose **Sign up** (Free Tier). It asks for an email,
   a phone number and a card. The card only checks that you are a person: Always Free resources cost nothing.
   - **Home region: choose carefully, it can't be changed later.** Always Free servers exist only in your home region. Pick
     an EU region near Central Europe, for example *Germany Central (Frankfurt)*, *Switzerland North (Zurich)*, *Italy
     Northwest (Milan)* or *Netherlands Northwest (Amsterdam)*. Frankfurt is the busiest, so free Ampere servers there are
     often sold out.
   - Keep the account as **Free Tier**. Upgrading to "Pay As You Go" gets more capacity, but it can cost money if something
     paid is created by mistake. Ask before doing it.
2. **(you) An SSH key** on your computer, if you have none (2 min): `ssh-keygen -t ed25519`. Press Enter at each question
   (a passphrase for the key is a good idea). The public half is `~/.ssh/id_ed25519.pub`. Only that half goes to Oracle.
3. **(you) Create the server** (10 min). In the Oracle console, open **☰ → Compute → Instances → Create instance**.
   - Name: e.g. `assim-ls`.
   - **Placement**: keep the first availability domain.
   - **Image and shape → Edit**:
     - **Change image**: *Canonical Ubuntu*, version **24.04** (the standard image, not "Minimal").
     - **Change shape**: *Ampere* → **VM.Standard.A1.Flex**, **1 OCPU and 6 GB memory**. In 2026 Oracle reportedly cut the
       free Ampere allowance to 2 OCPU / 12 GB in total, so 1 / 6 leaves room.
   - **Networking**: keep "Create new virtual cloud network" and "Create new public subnet". Keep **Assign a public IPv4
     address** on. Add no other rules: the default only lets SSH (port 22) in, which is all this needs.
   - **Add SSH keys**: *Upload public key files (.pub)* and choose `id_ed25519.pub` (or paste its one line).
   - **Boot volume**: keep the default size (Always Free includes 200 GB of block storage in total).
   - **Create**. After a minute or two it shows **Running** and a **Public IP address**: write it down.
   - **"Out of capacity"**: no free Ampere server is left there right now. Try another **availability domain** (in regions
     that have more than one), or try again later. Early morning or late evening often works. 1 OCPU / 6 GB is easier to
     get than larger shapes.
4. **(you) Log in** (1 min): `ssh ubuntu@<public IP>`. Type `yes` the first time.
5. **(you) Get the code, read the installer, run it** (10 min):

   ```sh
   git clone --depth 1 --branch claude/ecstatic-dirac-wkrqja https://github.com/kereslek/assim-LS.git
   cd assim-LS
   less tools/server/install.sh        # the top lists everything it does; q to leave
   sudo bash tools/server/install.sh
   ```

   It installs Node 22 (from nodejs.org, checksum checked), git, automatic security updates, a 2 GB swap file, the user
   `assim`, the folders under `/opt/assim-ls`, the settings files in `/etc/assim-ls`, the service and the timer (installed,
   not started) and a journal size cap. On Oracle's images it keeps their own firewall, which already lets only SSH in;
   elsewhere it turns on ufw with only SSH allowed. Running it again is safe.
6. **(you) A GitHub token for the server** (5 min). GitHub → your picture → **Settings → Developer settings → Personal access
   tokens → Fine-grained tokens → Generate new token**:
   - Token name `assim-ls server`. Expiration: the longest you are comfortable with. When it runs out, the server stops
     publishing and GitHub's standby takes over, so set a reminder to renew it.
   - Repository access: **Only select repositories → assim-LS**.
   - Repository permissions: **Contents: Read and write** (to push the sealed data branch and remove used inbox requests)
     and **Actions: Read and write** (to start `backup.yml`). Metadata: read-only is added by itself.
   - **Generate token** and copy it (GitHub shows it once). It goes straight into step 8, nowhere else. This is a separate
     token from the GitHub secret `ASSIM_GH_TOKEN` that the Worker's watchdog uses (that one needs only Actions).
7. **(you) Fresh API keys for the server** (about 10 min). The server gets its own keys, separate from GitHub's, so either
   place can be switched off alone. Copy each key straight into step 8; never into a chat, an issue or a commit.
   - **CoinGecko** (`COINGECKO_KEY`): coingecko.com → sign in → **Developer Dashboard** → **+ Add New Key** (the free Demo
     plan) → name it `assim-ls server` → copy.
   - **Etherscan** (`ETHERSCAN_KEY`): etherscan.io → sign in → **My Account → API Keys → + Add** → name `assim-ls server` →
     copy.
   - **CoinMarketCap** (`CMC_API_KEY`): optional. If your account lets you make a second key (pro.coinmarketcap.com →
     **API Keys**), add one; otherwise leave the line empty: the scanner then skips CoinMarketCap links and carries on.
   - **Cloudflare** (`CF_API_TOKEN`): dashboard → **My Profile → API Tokens → Create Token → Create Custom Token**. Name
     `assim-ls server`; permissions **Account · D1 · Edit** and **Account · Workers KV Storage · Edit**; Account resources:
     your account; **Continue to summary → Create Token** → copy. `CF_ACCOUNT_ID` is the same account id as GitHub's (on
     the dashboard's right-hand side, Account ID → copy).
   - **Infura / Alchemy** (`INFURA_KEY`, `ALCHEMY_KEY`): optional. With a key the provider is the first Ethereum and Base node
     (`lib/keyrpc.mjs`; each free plan's own budget guard), the public nodes the fallback; without, the public nodes alone.
     Infura: developer.metamask.io → **API keys → Create new key** → enable **Ethereum Mainnet** and **Base Mainnet** → copy.
     Alchemy: dashboard.alchemy.com → **Create new app** (Ethereum and Base) → **API key** → copy. A server key of its own
     keeps the free quota apart from GitHub's (each process counts only its own host's calls).
   - `LOCK_PASSPHRASE`: the same passphrase as always (it opens the sealed data; a different one would refuse to run).
8. **(you) Fill the secrets** (5 min): `sudoedit /etc/assim-ls/secrets.env`. Fill each line as `NAME=value`, with no quotes
   and no spaces: the values from step 7, plus `ASSIM_GH_TOKEN` = the token from step 6. Save and quit. The file is readable
   only by root and the service.
9. **Check without running anything** (5–15 min, the unit tests run once):
   `sudo -u assim -H /opt/assim-ls/bin/run-loop.sh --dry-run`. It prints the pinned commit, `unit tests: passed`, the server
   check (the passphrase opens the lock; who holds the lease), `GitHub API with the token: yes` and the command it would
   run. Nothing is taken, published or started.
   - If it says `has server mode with the lease: no`, the commit in `loop/PIN` is older than this kit. The server waits
     until `loop/PIN` is moved to a commit that has it (the normal promote step, after the audits).
10. **Start it**: `sudo systemctl start assim-loop assim-backup.timer`. Both also start by themselves after a reboot.
11. **Watch it**: `sudo /opt/assim-ls/bin/status.sh` (one line) or `journalctl -u assim-loop -f` (live; Ctrl-C to leave).
    - The first start runs the unit tests once a day per commit (a few minutes on 1 OCPU).
    - While GitHub's loop holds the lease, the server says `lease: held by the GitHub loop; ready sent`. GitHub hands back
      after its current pass, usually within 10 minutes (up to about 1.5 hours if it is rebuilding the pool list).
    - The first pass on a new server rebuilds the pool list with empty caches: allow up to 1.5 hours. Later passes come
      every 6 minutes.
    - Healthy looks like this: `assim-loop: active · code … · run: running · last pass 3 min ago (ok) · 24 h: 230 ok, 2 failed · lease: server, live, 13 min left …`

## On a shared home machine (Kali)

For a computer that is always on and already does other work: a nightly backup, containers, file sync, a desktop. The
scanner moves in as a guest. Its installer, run with `--shared`:

| It makes | It leaves alone |
|---|---|
| `/opt/assim-ls` (the code, its own Node 22, the caches, notes) | Updates: nothing is upgraded, automatic updates are not turned on, apt's settings are not touched |
| `/etc/assim-ls` (the settings and the secrets file) | Every other program's Node (`/usr/local/bin` is not touched) |
| The user `assim`: no password, no sudo, no login | The firewall, swap, and how long the system keeps its logs |
| Its services: `assim-loop`, `assim-backup`, `assim.slice` | Docker, the backup, file sync, and every folder that is not its own |

As a guest it may use at most 4 GB of memory. When the computer is busy, it waits for the others. If memory ever runs out,
the scanner is the first to go, and it starts again a minute later.

Every line in the boxes below is one command. They work the same in bash and in PowerShell. Paste one line at a time. Never
paste a secret into a chat, an issue or a commit.

**1. Get the code** (1 min). Skip the second line if the folder is already there.

```sh
cd ~
git clone --depth 1 --branch claude/ecstatic-dirac-wkrqja https://github.com/kereslek/assim-LS.git
cd assim-LS
```

**2. Check the machine** (about a minute; it changes nothing and needs no password). `vault-backup.service` is the name of
the nightly backup's service: put yours if it is called something else (this lists the timers with their services:
`systemctl list-timers`).

```sh
bash tools/server/preflight.sh --backup-unit vault-backup.service
```

Go on when the last line says **GO**. With **NOT YET**, fix the lines that say STOP first; each says how, or what to look at.
A WARN is something to look at, not a stop. Two of them are likely at home:

- *Wi-Fi only*: fine for the installation and the dry run. Plug in a network cable before you start the scanner for good.
- *The machine can still go to sleep*: this switches sleeping off:

```sh
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target
```

**3. Read the installer** (the top lists everything it does; `q` leaves), **then run it** (2 min).

```sh
less tools/server/install.sh
sudo bash tools/server/install.sh --shared
```

If a package it needs is missing and adding it would upgrade or remove others, it stops, says so and changes nothing. Then ask
before doing anything else. It starts nothing: the scanner is only set to start with the computer. If the computer restarts
before you have filled in the secrets, it says `settings-missing`, waits, and touches nothing.

**4. Fill in the secrets** (15 min). This opens the file in an editor (in nano: Ctrl+O and Enter save, Ctrl+X leaves):

```sh
sudoedit /etc/assim-ls/secrets.env
```

Write each value right after the `=`, with no quotes and no spaces. Where each one comes from: steps 6 and 7 of the checklist
above. Give this machine keys of its own, so that they can be switched off alone.

| Name | What it is |
|---|---|
| `LOCK_PASSPHRASE` | Your passphrase, the same as always |
| `COINGECKO_KEY`, `ETHERSCAN_KEY` | Needed |
| `INFURA_KEY` | Recommended: faster and steadier reads of Ethereum and Base |
| `ALCHEMY_KEY`, `CMC_API_KEY` | Optional; leave the line as it is if you have none |
| `CF_ACCOUNT_ID`, `CF_API_TOKEN` | The Cloudflare account and a token with D1 and Workers KV edit rights: the long-term archive |
| `ASSIM_GH_TOKEN` | A GitHub token for this repository only (Contents and Actions, read and write) |

**5. Try it without starting it** (about 5 min, mostly the unit tests). Nothing is taken, published or started.

```sh
sudo -u assim -H /opt/assim-ls/bin/run-loop.sh --dry-run
```

Good looks like this: `unit tests: passed`, the server check opens the lock, `GitHub API with the token: yes`, and as the last
line `dry run: nothing taken, published or started`.

**6. Start it.** (`restart` also starts it when it is not running.)

```sh
sudo systemctl restart assim-loop.service assim-backup.timer
```

GitHub scans three times a day (`loop/PACE`), so it is usually idle and this server starts at once; right after one of its scans it
takes up to 40 minutes. The first pass here takes up to 1.5 hours,
because the caches start empty; after that there is one every 6 minutes.

**7. See how it is doing**, any time. The first line is the summary (the words are explained under "Day to day"). The second
shows today's log. The third shows the most memory it has used, in bytes; well under 3 billion is fine.

```sh
sudo /opt/assim-ls/bin/status.sh
sudo journalctl -u assim-loop --since today
systemctl show assim-loop -p MemoryPeak
```

**Pause it** after the current pass (GitHub's standby takes over within about an hour), and go on again:

```sh
sudo -u assim touch /opt/assim-ls/state/stop
sudo rm /opt/assim-ls/state/stop
```

**Stop it now**, and keep it off after a restart too; and back on:

```sh
sudo systemctl disable --now assim-loop.service assim-backup.timer
sudo systemctl enable --now assim-loop.service assim-backup.timer
```

**Update this kit** (the scanner's own code updates by itself). Without the flag it stays in shared mode:

```sh
cd ~/assim-LS
git pull
sudo bash tools/server/install.sh
```

**Remove it.** The first line only lists what would go. The second stops the scanner, hands the lease back and removes it all,
**the secrets file too**. The rest of the computer stays as it is.

```sh
sudo bash tools/server/uninstall.sh
sudo bash tools/server/uninstall.sh --yes
```

### After a power cut

- **Nothing to do, if the computer starts by itself.** That is a setting of the computer, not of the scanner: in its BIOS or
  UEFI setup, "Restore on AC power loss" (or "After power failure") must be *Power on*. If another
  system is installed next to Linux, the boot menu must pick Linux by itself.
- The scanner starts with the computer, before anyone logs in, with no screen or keyboard. While there is no network, or the
  clock is still wrong (an old computer may forget the time without power), it can't reach anything safely: it waits and tries
  again every few minutes until both are right. Nothing needs repairing.
- **Meanwhile GitHub covers.** This machine's lease runs out after 15 minutes and GitHub's loop takes over, usually within about
  an hour. When this machine is back, it says so, and GitHub hands back after its pass.
- **Test it once before you rely on it:** with no screen and keyboard connected, restart it (`sudo reboot`), wait five minutes,
  log in over SSH and run the status command. Then try it once more by pulling the plug, at a time when the backup is not
  running. If the network only comes up after someone logs in, the network connection is saved for one user: in its settings,
  allow all users to use it.

### If the computer is stolen

The system disk of this machine is **not encrypted**. File permissions keep the secrets file from other users and programs, not
from someone who takes the disk out. Whoever has the computer can read everything in `/etc/assim-ls/secrets.env`. (Deleting the
file, or uninstalling, does not wipe the disk either.) If it is ever gone, do this the same day, in this order:

1. `ASSIM_GH_TOKEN`: delete it on GitHub (Settings → Developer settings → Fine-grained tokens). It can change the repository.
2. `CF_API_TOKEN`: delete it on Cloudflare (My Profile → API Tokens). It can change the archive.
3. `COINGECKO_KEY`, `ETHERSCAN_KEY`, `INFURA_KEY`, `ALCHEMY_KEY`, `CMC_API_KEY`: delete each at its provider and make a new one.
   They cost nothing, but someone else could use up your free allowance. (`CF_ACCOUNT_ID` is not a secret: nothing to change.)
4. `LOCK_PASSPHRASE`: change it in the dashboard (Settings), then in GitHub's secret. **This one can't be fully undone:** the
   published files are sealed, but public, and a thief with the old passphrase and an old copy of them can still open that
   copy, and also later ones, because a new passphrase locks the same master key. Ask for a new lock (a new master key,
   everything sealed again) if that matters to you.

If the machine had its own keys (step 4), GitHub's loop keeps running while you do this. Encrypting the system disk would close
this gap, but the computer would then ask for a password at every start, also after a power cut.

## Day to day

| You want to | Do this |
|---|---|
| See how it is doing | `sudo /opt/assim-ls/bin/status.sh` |
| Read the public log lines | `journalctl -u assim-loop --since today` (the copies: `journalctl -u assim-backup --since today`) |
| **Pause** after the current pass | `sudo -u assim touch /opt/assim-ls/state/stop`. The pass finishes and is published, the lease is released, and GitHub's standby takes over within about an hour. Resume: `sudo rm /opt/assim-ls/state/stop` |
| **Stop now** | `sudo systemctl stop assim-loop`. The running pass is stopped and not published, and the lease is released. Start again: `sudo systemctl start assim-loop` |
| Keep it off, even after a reboot | `sudo systemctl disable --now assim-loop assim-backup.timer` (back on: `enable --now`) |
| Pause the whole scanner (server and GitHub) | Stop the server as above, then disable `loop.yml` and `watchdog.yml` on GitHub (HANDOVER.md section 4, "Pause the loop") |
| Run new loop code | Nothing on the server: promote it as always by editing `loop/PIN`. The server picks up the new commit after its current pass and runs that commit's unit tests before any pass |
| Update this kit (the scripts and units) | `cd ~/assim-LS && git pull && sudo bash tools/server/install.sh`. Your secrets, `server.env` and the mode (shared or not) are kept; a running loop restarts only if a unit changed |
| Take it off the machine | `sudo bash tools/server/uninstall.sh` lists what would go; with `--yes` it goes, the secrets file too |
| Change a secret | `sudoedit /etc/assim-ls/secrets.env`, then `sudo systemctl restart assim-loop` |
| Reboot (after big updates) | `sudo reboot`. On a dedicated server security updates install by themselves (a shared machine's updates are its owner's business); the machine never reboots by itself. The service starts at boot |

What the `run:` word in `status.sh` means:

| Word | Meaning | What to do |
|---|---|---|
| `running` | The loop runs | Nothing |
| `testing` | The unit tests of the pinned commit run | Wait a few minutes |
| `ended`, `stopped` | A run ended (every 24 h, a new PIN, a stop); the next starts within a minute | Nothing |
| `lease-not-ours` | GitHub's loop holds the lease, or the Worker can't be reached; the server tries every minute | Nothing; GitHub hands back after its pass |
| `paused` | `/opt/assim-ls/state/stop` exists | Remove it to resume |
| `no-server-mode` | `loop/PIN` names code older than this kit | Promote a newer commit to `loop/PIN` |
| `tests-failed` | The pinned commit's unit tests failed; no pass runs on it (it retries every 30 min) | Fix and pin a good commit; details in `/opt/assim-ls/state/logs/tests.log` |
| `settings-missing` | A value in `/etc/assim-ls/secrets.env` (or `server.env`) is empty | Fill it (step 8) |
| `passphrase-mismatch` | `LOCK_PASSPHRASE` opens no key slot; nothing ran or was published | Put the right passphrase in the secrets file |
| `bad-pin`, `commit-missing`, `github-unreachable` | `loop/PIN` is not a commit SHA, or GitHub can't be reached | Check `loop/PIN`; GitHub outages pass by themselves |

## Oracle may reclaim an idle free server

Oracle can reclaim an Always Free server that looks idle over 7 days: CPU use at the 95th percentile under 20%, network
under 20%, and for Ampere servers memory under 20%. The scanner's passes may or may not keep it above that. Nothing breaks
if Oracle does reclaim it:

- **Cover:** the lease runs out about 15 minutes after the server goes. Once it has been free for an hour, the Cloudflare Worker
  starts GitHub's scans again at GitHub's own pace: three a day (05:00, 13:00, 21:00 UTC; `loop/PACE`, HANDOVER.md 2.3), to stay
  inside GitHub's monthly minutes. So the data is at most about 8 hours old while the server is away.
- **Rebuild:** create a new server and follow the checklist again from step 3 (about 30 minutes; your token and secrets are
  the same). Nothing needs restoring on the server. The first pass is slower because the caches start empty.
- Upgrading the account to Pay As You Go stops the reclaiming, but it is a billing account. Ask before doing it.

## What runs where, and how it is kept safe

- **Code:** `/opt/assim-ls/repo` is a clone of the public repository; the service only fetches into it.
  `/opt/assim-ls/pinned` is a git worktree at the commit in `loop/PIN`. Before each run it is checked out fresh and its unit
  tests run, as `loop.yml` does on GitHub.
- **State:** `/opt/assim-ls/state` (root and `assim` only) holds `cache/` (public market-data caches, linked in as `out/cache`),
  `loop/` (small notes: the run, passes of the last 24 h, the lease, the copies), `logs/` (the unit tests' output and the
  loop's own **sealed** logs, newest 14) and the pause file `stop`.
- **Secrets:** only in `/etc/assim-ls/secrets.env` (root:assim, 0640). The GitHub token reaches git through a credential
  helper that reads it from the environment when git asks, and reaches curl on its standard input. It is never written to
  a file or a command line. The unit tests run with a clean environment (no secret), as on GitHub.
- **Logs:** the journal gets the same public lines as GitHub's job log: pass/fail, counts, dates, timings and category
  words. Everything else is sealed (`lib/quietlogs.mjs`). The journal is capped at 500 MB / one month (on a shared machine
  its settings stay as they were; the scanner adds about 15 MB a month).
- **The service** runs as `assim` (no password, no sudo, no login shell), with a read-only system, no access to home
  folders, a private `/tmp`, a memory ceiling (85% of RAM; 4 GB on a shared machine), lower CPU and disk priority, and a
  firewall that lets in only SSH (a shared machine's firewall is its owner's).
- **Lease rules on the server** (`lib/serverloop.mjs`): it fails *closed*. No pass and no publish happen without a live lease
  of its own. GitHub's loop fails *open*, because it is the standby that must work when Cloudflare is down.
