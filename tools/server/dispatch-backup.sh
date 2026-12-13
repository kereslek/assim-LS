#!/usr/bin/env bash
# dispatch-backup.sh: start backup.yml on GitHub (the sealed, dated copies of the data branch), as the Actions loop does
# every 2 hours while it runs (tools/server/README.md). Run by assim-backup.timer as the user `assim`.
#   - only while this server runs the loop: the lease note the loop keeps (state/loop/lease) says ours=yes and is under
#     20 minutes old; while GitHub's loop holds the lease, GitHub starts the copies itself
#   - POST /repos/<repo>/actions/workflows/backup.yml/dispatches with by=loop (ASSIM_GH_TOKEN: Actions read and write);
#     up to 3 tries a minute apart; GitHub unreachable or a refusal: one line, exit 0 (the next timer tries again)
# The token goes to curl on its standard input, never on a command line. Printed: yes/no, an HTTP status, minutes.
# Test hooks: ASSIM_BASE, ASSIM_GH_API, ASSIM_NO_SLEEP=1.
set -euo pipefail

BASE=${ASSIM_BASE:-/opt/assim-ls}
STATE=$BASE/state
GH_API=${ASSIM_GH_API:-https://api.github.com}
BRANCH=${ASSIM_BRANCH:-claude/ecstatic-dirac-wkrqja}
GH_REPO=${ASSIM_GH_REPO:-kereslek/assim-LS}
LEASE=$STATE/loop/lease

ours=no; t=0
if [ -r "$LEASE" ]; then
  while IFS='=' read -r k v; do
    case "$k" in ours) ours=$v ;; t) [[ "$v" =~ ^[0-9]+$ ]] && t=$v ;; esac
  done < "$LEASE"
fi
age_min=$(( ( $(date +%s) - t / 1000 ) / 60 ))
if [ "$ours" != yes ] || [ "$age_min" -gt 20 ]; then
  if [ "$t" -gt 0 ]; then seen=", noted $age_min min ago"; else seen=""; fi
  echo "sealed copies: not started here (this server holds the lease: no$seen); the loop that holds it starts them"
  exit 0
fi
if [ -z "${ASSIM_GH_TOKEN:-}" ]; then
  echo "sealed copies: not started (ASSIM_GH_TOKEN is missing in /etc/assim-ls/secrets.env)"
  exit 0
fi

code=""
for try in 1 2 3; do
  code=$(printf 'header = "Authorization: Bearer %s"\n' "$ASSIM_GH_TOKEN" \
    | curl -s -o /dev/null -w '%{http_code}' --max-time 30 --config - -X POST \
        -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
        --data "{\"ref\":\"$BRANCH\",\"inputs\":{\"by\":\"loop\"}}" \
        "$GH_API/repos/$GH_REPO/actions/workflows/backup.yml/dispatches" 2>/dev/null || true)
  if [ "$code" = 204 ]; then
    echo "sealed copies: backup.yml started: yes (try $try)"
    printf 't=%s\nok=yes\n' "$(date +%s)" > "$STATE/loop/backup"
    exit 0
  fi
  if [ "$try" -lt 3 ] && [ "${ASSIM_NO_SLEEP:-}" != 1 ]; then sleep 60; fi
done
case "$code" in
  000|"") why="GitHub unreachable" ;;
  401|403|404) why="HTTP $code: check ASSIM_GH_TOKEN (this repository, Actions read and write)" ;;
  *) why="HTTP $code" ;;
esac
echo "sealed copies: backup.yml started: no ($why); the next timer tries again"
printf 't=%s\nok=no\n' "$(date +%s)" > "$STATE/loop/backup"
exit 0
