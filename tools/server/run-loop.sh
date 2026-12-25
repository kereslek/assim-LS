#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2317,SC2329  # single quotes on purpose (the live pass, the helper); trap and bg call functions indirectly
# run-loop.sh: one run of the assim-LS scanner loop on this server (tools/server/README.md).
# assim-loop.service runs it as the user `assim` and starts it again 60 s after it ends, so each run decides once and leaves:
#   1. fetch the code branch; loop/PIN names the commit to run (GitHub unreachable: go on with the commit checked out)
#   2. check that commit out into /opt/assim-ls/pinned (a git worktree of /opt/assim-ls/repo); a new commit gets a clean
#      folder; the market-data caches live in /opt/assim-ls/state/cache and are linked in as out/cache
#   3. refuse pinned code without server mode (it would not take the lease and could run next to GitHub's loop): wait 15 min
#   4. its unit tests first, as loop.yml does (once a day per commit): a failure means no pass reads real data; wait 30 min
#   5. the loop, run the way loop.yml runs it, in server mode: the lease as `server` (while GitHub holds it: `ready`, and
#      `take` every minute until GitHub hands back), a pass every 6 minutes, each published to the data branch (and to the
#      Worker's /live mirror) only while the lease is ours; the run ends after 24 h, after a pass when loop/PIN changes or
#      when /opt/assim-ls/state/stop exists, or when the lease is lost
#   6. afterwards: a passphrase that opens nothing waits 30 min (nothing is published; GitHub's standby takes over); the
#      loop's own sealed log is kept in /opt/assim-ls/state/logs (the newest 14)
#   run-loop.sh --dry-run   steps 1-4 and the checks (lock, lease peek, GitHub API), then prints the loop's command
#                           instead of running it: nothing taken, published or started.
# Printed lines (the journal): yes/no, counts, dates, short commit SHAs, category words. Never a secret or a private value.
# Test hooks (test/server-kit.test.mjs): ASSIM_BASE (the folders' root), ASSIM_NO_SLEEP=1 (print the waits, don't wait),
# ASSIM_GH_API (the GitHub API's base URL).
set -euo pipefail

DRY=0
case "${1:-}" in
  --dry-run) DRY=1 ;;
  "") ;;
  *) echo "usage: run-loop.sh [--dry-run]"; exit 2 ;;
esac

BASE=${ASSIM_BASE:-/opt/assim-ls}
REPO=$BASE/repo          # the clone: fetched, never committed to
PINNED=$BASE/pinned      # the worktree at loop/PIN
STATE=$BASE/state        # caches, logs, the stop file: kept across commits
GH_API=${ASSIM_GH_API:-https://api.github.com}
cd /    # a dry run may be started from a home folder this user can't read: find refuses to work from there
# On a shared machine the scanner has a Node of its own (install.sh --shared), put first here so that everything started
# below uses it (the tests, the loop, its passes); on a dedicated server there is none and the machine's Node is used.
if [ -x "$BASE/node/bin/node" ]; then export PATH="$BASE/node/bin:$PATH"; fi

# The live pass and the loop's flags: the same as loop.yml (a test compares them), with the server's own flags added.
LIVE_PASS='if [ ! -f out/pools-ethereum.json ] || [ $(( $(date +%s) - $(stat -c %Y out/pools-ethereum.json) )) -gt 21600 ]; then node scripts/pools.mjs; fi && node scripts/scan.mjs'
LOOP_FLAGS=(--spacing 360 --pass-timeout-min 50 --list-file out/pools-ethereum.json --list-max-age-min 360 --list-timeout-min 90)
SERVER_FLAGS=(--deadline-min 1440)

say() { echo "$*"; }

# A stop (systemctl stop: SIGTERM to this script only) is passed to the step running now (the loop stops its pass,
# releases the lease and leaves; the tests or a wait just end), and the script leaves after that step.
CHILD=""
STOPPING=0
on_stop() {
  STOPPING=1
  say "stop asked: passed to the step running now"
  if [ -n "$CHILD" ]; then kill -TERM "$CHILD" 2>/dev/null || true; fi
}
trap on_stop TERM INT
# Run a command in the background and wait for it (a trapped signal ends `wait` early: wait again). Its status: $?.
bg() {
  "$@" &
  CHILD=$!
  local rc=0
  while :; do
    if wait "$CHILD"; then rc=0; else rc=$?; fi
    kill -0 "$CHILD" 2>/dev/null || break
  done
  CHILD=""
  return $rc
}
stop_here() { if [ $STOPPING = 1 ]; then say "stopped"; exit 0; fi; }

# A wait that a stop interrupts at once.
nap() {
  say "waiting $(( $1 / 60 )) min ($2)"
  if [ "${ASSIM_NO_SLEEP:-}" = 1 ]; then return 0; fi
  bg sleep "$1" || true
  stop_here
}

# Outside systemd (a dry run by hand), read the two environment files the unit reads. Values are taken as written:
# nothing is expanded or run, one pair of surrounding quotes is dropped. Names only are ever printed.
load_env_file() {
  local f=$1 line k v
  [ -r "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k=${line%%=*}; v=${line#*=}
    [[ "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    if [ -n "${!k:-}" ]; then continue; fi
    if [[ "$v" =~ ^\"(.*)\"$ || "$v" =~ ^\'(.*)\'$ ]]; then v=${BASH_REMATCH[1]}; fi
    export "$k=$v"
  done < "$f"
}
if [ -z "${INVOCATION_ID:-}" ]; then
  load_env_file "${ASSIM_SERVER_ENV:-/etc/assim-ls/server.env}"
  load_env_file "${ASSIM_SECRETS_ENV:-/etc/assim-ls/secrets.env}"
fi
BRANCH=${ASSIM_BRANCH:-claude/ecstatic-dirac-wkrqja}
GH_REPO=${ASSIM_GH_REPO:-kereslek/assim-LS}

mkdir -p "$STATE/cache" "$STATE/loop" "$STATE/logs"

# What this run is doing, for status.sh: one word and the commit (state/loop/run; key=value lines, nothing private).
pin=""
note() {
  [ $DRY = 0 ] || return 0
  printf 't=%s\nword=%s\npin=%s\n' "$(date +%s)" "$1" "$pin" > "$STATE/loop/run.tmp" && mv -f "$STATE/loop/run.tmp" "$STATE/loop/run"
}

# paused by hand (tools/server/README.md "Pause"): the stop file ends a running loop after its pass and keeps it from starting
if [ -e "$STATE/stop" ] && [ $DRY = 0 ]; then
  say "paused: $STATE/stop exists (remove it to resume)"
  note paused
  nap 300 "paused"
  exit 0
fi

# --- secrets: names only ------------------------------------------------------------------------------------------
missing=()
for v in LOCK_PASSPHRASE COINGECKO_KEY ETHERSCAN_KEY ASSIM_GH_TOKEN LIVE_API; do
  [ -n "${!v:-}" ] || missing+=("$v")
done
if [ ${#missing[@]} -gt 0 ]; then
  say "settings missing: ${missing[*]} (in /etc/assim-ls/secrets.env or server.env; tools/server/README.md)"
  note settings-missing
  if [ $DRY = 0 ]; then nap 900 "nothing runs without them"; exit 0; fi
fi

# GitHub pushes (the data branch, applied inbox/ requests) use the token through git's credential helper: it is read from
# the environment when git asks, never written to a file or a command line.
git -C "$REPO" config credential.helper \
  '!f() { if [ "$1" = get ] && [ -n "${ASSIM_GH_TOKEN:-}" ]; then echo username=x-access-token; echo "password=$ASSIM_GH_TOKEN"; fi; }; f'

# --- 1. which commit runs ------------------------------------------------------------------------------------------
have=""
if [ -e "$PINNED/.git" ]; then have=$(git -C "$PINNED" rev-parse --verify -q HEAD 2>/dev/null || true); fi
if git -C "$REPO" fetch --quiet --no-tags --depth=1 origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" 2>/dev/null; then
  pin=$(git -C "$REPO" show "refs/remotes/origin/$BRANCH:loop/PIN" 2>/dev/null | tr -d '[:space:]' || true)
  if ! [[ "$pin" =~ ^[0-9a-f]{40}$ ]]; then
    say "loop/PIN holds a commit SHA: no"
    pin=""; note bad-pin
    if [ $DRY = 0 ]; then nap 900 "a bad loop/PIN"; exit 0; fi
    exit 1
  fi
else
  if [ -n "$have" ]; then
    say "code branch fetched: no (GitHub unreachable?); going on with the code checked out, ${have:0:12}"
    pin=$have
  else
    say "code branch fetched: no (GitHub unreachable?), and no code checked out yet"
    note github-unreachable
    if [ $DRY = 0 ]; then nap 300 "no code to run"; exit 0; fi
    exit 1
  fi
fi

# --- 2. check it out ---------------------------------------------------------------------------------------------
if [ "$have" != "$pin" ]; then
  if ! git -C "$REPO" cat-file -e "$pin^{commit}" 2>/dev/null; then
    git -C "$REPO" fetch --quiet --no-tags --depth=1 origin "$pin" 2>/dev/null || true
  fi
  if ! git -C "$REPO" cat-file -e "$pin^{commit}" 2>/dev/null; then
    say "pinned commit ${pin:0:12} fetched: no"
    note commit-missing
    if [ $DRY = 0 ]; then nap 900 "the pinned commit is not there"; exit 0; fi
    exit 1
  fi
  if [ -e "$PINNED/.git" ] && git -C "$PINNED" checkout --quiet --force --detach "$pin" 2>/dev/null; then
    :
  else
    # no worktree yet, or a broken one: start it again in the (emptied) folder
    git -C "$REPO" worktree prune
    find "$PINNED" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
    git -C "$REPO" worktree add --quiet --detach "$PINNED" "$pin"
  fi
  git -C "$PINNED" clean -ffdxq   # the old commit's leftovers, out/ included (the caches stay in state/cache)
  say "pinned code: ${pin:0:12} (checked out; was ${have:+${have:0:12}}${have:-none})"
else
  say "pinned code: ${pin:0:12} (already checked out)"
fi
# a fresh run, as on a new Actions runner: no sealed outputs or loop state from the last run, the caches linked in
rm -rf -- "$PINNED/out/data" "$PINNED/out/loop"
mkdir -p "$PINNED/out"
if [ -e "$PINNED/out/cache" ] && [ ! -L "$PINNED/out/cache" ]; then rm -rf -- "$PINNED/out/cache"; fi
ln -sfn "$STATE/cache" "$PINNED/out/cache"

# --- 3. server mode in the pinned code ------------------------------------------------------------------------------
if ! grep -q '^export const SERVER_MODE = 1;' "$PINNED/scripts/loop.mjs" 2>/dev/null \
   || ! grep -q '^export const SERVER_LEASE = 1;' "$PINNED/scripts/loop.mjs" 2>/dev/null; then
  say "pinned code ${pin:0:12} has server mode with the lease: no (it would run next to GitHub's loop); waiting for a loop/PIN that has it"
  note no-server-mode
  if [ $DRY = 0 ]; then nap 900 "no server mode in the pinned code"; exit 0; fi
  exit 1
fi

# --- 4. unit tests first (made-up data only; once a day per commit) -----------------------------------------------
ok_file="$STATE/loop/tests-ok"
fresh_ok=no
if [ -f "$ok_file" ] && [ "$(cat "$ok_file" 2>/dev/null)" = "$pin" ] \
   && [ $(( $(date +%s) - $(stat -c %Y "$ok_file") )) -lt 86400 ]; then fresh_ok=yes; fi
if [ $fresh_ok = yes ]; then
  say "unit tests: passed for ${pin:0:12} within the last 24 h"
else
  tlog="$STATE/logs/tests.log"
  note testing
  t0=$(date +%s)
  # as in loop.yml's step, the tests see no secret: a clean environment (UTC, like the Actions runners)
  if bg env -i PATH="$PATH" HOME="${HOME:-$BASE/home}" LANG=C.UTF-8 TZ=UTC \
       bash -c 'cd "$1" && exec node --test --test-reporter=tap test/*.test.mjs > "$2" 2>&1' _ "$PINNED" "$tlog"; then rc=0; else rc=$?; fi
  stop_here
  counts=$(grep -E '^# (tests|pass|fail) [0-9]+$' "$tlog" | sed 's/^# //' | tr '\n' ' ' | sed 's/ $//')
  if [ $rc -eq 0 ]; then
    echo "$pin" > "$ok_file"
    say "unit tests: passed (${counts:-no counts}; $(( $(date +%s) - t0 )) s)"
  else
    rm -f "$ok_file"
    say "unit tests: FAILED (${counts:-no counts}; exit $rc); no pass runs on this code (full output in state/logs/tests.log)"
    note tests-failed
    if [ $DRY = 0 ]; then nap 1800 "failed unit tests"; exit 0; fi
    exit 1
  fi
fi

# --- 5. the loop ---------------------------------------------------------------------------------------------------
LOOP_CMD=(node scripts/loop.mjs --mode live --by server --pass "$LIVE_PASS" "${LOOP_FLAGS[@]}" "${SERVER_FLAGS[@]}"
          --host server --pin "$pin" --stop-file "$STATE/stop" --state-dir "$STATE/loop")

if [ $DRY = 1 ]; then
  # read-only checks: the lock and the lease (a peek), and the GitHub API with the token (a read)
  (cd "$PINNED" && BRANCH="$BRANCH" node scripts/loop.mjs server-check) || say "server check: FAILED"
  code=$(printf 'header = "Authorization: Bearer %s"\n' "${ASSIM_GH_TOKEN:-}" \
    | curl -s -o /dev/null -w '%{http_code}' --max-time 20 --config - -H 'Accept: application/vnd.github+json' \
      "$GH_API/repos/$GH_REPO/actions/workflows/backup.yml" 2>/dev/null || true)
  case "$code" in
    200) say "GitHub API with the token: yes (backup.yml readable)" ;;
    000|"") say "GitHub API with the token: no (unreachable)" ;;
    *) say "GitHub API with the token: no (HTTP $code: check ASSIM_GH_TOKEN's repository and permissions)" ;;
  esac
  printf -v cmd '%q ' "${LOOP_CMD[@]}"
  say "dry run: would run in $PINNED with BRANCH=$BRANCH: ${cmd% }"
  say "dry run: nothing taken, published or started"
  exit 0
fi

say "loop: starting (code ${pin:0:12}, branch $BRANCH)"
note running
run_loop() { cd "$PINNED" && BRANCH="$BRANCH" exec "${LOOP_CMD[@]}"; }
if bg run_loop; then rc=0; else rc=$?; fi

# --- 6. afterwards -----------------------------------------------------------------------------------------------
if [ -s "$PINNED/out/data/log.json" ]; then
  cp -f -- "$PINNED/out/data/log.json" "$STATE/logs/loop-$(date -u +%Y%m%dT%H%MZ).sealed.json"
  # the newest 14 (names sort by time)
  find "$STATE/logs" -maxdepth 1 -name 'loop-*.sealed.json' | sort -r | tail -n +15 | xargs -r rm -f --
fi
alarm=$(cat "$PINNED/out/loop/alarm" 2>/dev/null || true)
case "$rc" in
  0) say "loop: ended (exit 0); the service starts the next run in a minute"; note ended ;;
  75) say "loop: the lease is not ours (GitHub holds it, or the Worker is unreachable); trying again in a minute"; note lease-not-ours ;;
  143) say "loop: stopped (the lease released)"; note stopped ;;
  *) say "loop: ended (exit $rc)"; note "ended-$rc" ;;
esac
if [ "$alarm" = mismatch ]; then
  say "passphrase: opens no key slot (LOCK_PASSPHRASE in /etc/assim-ls/secrets.env); nothing ran or was published; GitHub's standby takes over"
  note passphrase-mismatch
  nap 1800 "passphrase mismatch"
fi
exit 0
