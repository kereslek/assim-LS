#!/usr/bin/env bash
# dispatch-backup.sh: start backup.yml on GitHub (the sealed, dated copies of the data branch), as the Actions loop does
# when it starts and every 2 hours while it runs (tools/server/README.md). Run by assim-backup.timer every 15 minutes as
# the user `assim`; it acts only when a copy is due:
#   - only while this server runs the loop: the lease note the loop keeps (state/loop/lease) says ours=yes and is under
#     20 minutes old; while GitHub's loop holds the lease, GitHub starts the copies itself
#   - due: no copy started from here in the last 115 minutes (state/loop/backup); not due: nothing printed
#   - POST /repos/<repo>/actions/workflows/backup.yml/dispatches with by=loop (ASSIM_GH_TOKEN: Actions read and write);
#     GitHub unreachable or a refusal: one line, exit 0, and the next timer (15 minutes later) tries again
# The token goes to curl on its standard input, never on a command line. Printed: yes/no, an HTTP status, minutes.
# Test hooks: ASSIM_BASE, ASSIM_GH_API.
set -euo pipefail

BASE=${ASSIM_BASE:-/opt/assim-ls}
STATE=$BASE/state
GH_API=${ASSIM_GH_API:-https://api.github.com}
BRANCH=${ASSIM_BRANCH:-claude/ecstatic-dirac-wkrqja}
GH_REPO=${ASSIM_GH_REPO:-kereslek/assim-LS}
LEASE=$STATE/loop/lease
LAST=$STATE/loop/backup
EVERY_MIN=115
now=$(date +%s)

# key=value notes: only plain values are taken
get() {
  local f=$1 key=$2 k v
  [ -r "$f" ] || return 0
  while IFS='=' read -r k v; do
    if [ "$k" = "$key" ] && [[ "$v" =~ ^[a-z0-9]{1,20}$ ]]; then echo "$v"; return 0; fi
  done < "$f"
}

ours=$(get "$LEASE" ours); lt=$(get "$LEASE" t)
age_min=$(( ( now - ${lt:-0} / 1000 ) / 60 ))
if [ "$ours" != yes ] || [ "$age_min" -gt 20 ]; then
  echo "sealed copies: not started here (this server holds the lease: no${lt:+, noted $age_min min ago}); the loop that holds it starts them"
  exit 0
fi
bt=$(get "$LAST" t)
if [ "$(get "$LAST" ok)" = yes ] && [ -n "$bt" ] && [ $(( (now - bt) / 60 )) -lt $EVERY_MIN ]; then exit 0; fi
if [ -z "${ASSIM_GH_TOKEN:-}" ]; then
  echo "sealed copies: not started (ASSIM_GH_TOKEN is missing in /etc/assim-ls/secrets.env)"
  exit 0
fi

code=$(printf 'header = "Authorization: Bearer %s"\n' "$ASSIM_GH_TOKEN" \
  | curl -s -o /dev/null -w '%{http_code}' --max-time 30 --config - -X POST \
      -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' \
      --data "{\"ref\":\"$BRANCH\",\"inputs\":{\"by\":\"loop\"}}" \
      "$GH_API/repos/$GH_REPO/actions/workflows/backup.yml/dispatches" 2>/dev/null || true)
if [ "$code" = 204 ]; then
  echo "sealed copies: backup.yml started: yes"
  printf 't=%s\nok=yes\n' "$now" > "$LAST.tmp" && mv -f "$LAST.tmp" "$LAST"
  exit 0
fi
case "$code" in
  000|"") why="GitHub unreachable" ;;
  401|403|404) why="HTTP $code: check ASSIM_GH_TOKEN (this repository, Actions read and write)" ;;
  *) why="HTTP $code" ;;
esac
echo "sealed copies: backup.yml started: no ($why); the next timer tries again in 15 min"
printf 't=%s\nok=no\n' "$now" > "$LAST.tmp" && mv -f "$LAST.tmp" "$LAST"
exit 0
