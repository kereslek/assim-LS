#!/usr/bin/env bash
# status.sh: one line about the scanner on this server, for the owner (tools/server/README.md):
#   service state · pinned commit · what the run is doing · last pass · passes in the last 24 h · lease · copies · disk free
# Run it with sudo (the state folder is readable by root and the `assim` group only):  sudo /opt/assim-ls/bin/status.sh
# It only reads small notes the loop writes under /opt/assim-ls/state (key=value lines and "<ms> ok|failed" lines): it
# runs nothing from there, calls nothing on the network and prints no private value. Test hooks: ASSIM_BASE, ASSIM_NOW.
set -euo pipefail

BASE=${ASSIM_BASE:-/opt/assim-ls}
STATE=$BASE/state
NOW=${ASSIM_NOW:-$(date +%s)}

ago() { # seconds → "12 min ago" / "3 h ago" / "2 d ago"
  local s=$1
  if [ "$s" -lt 0 ]; then s=0; fi
  if [ "$s" -lt 5400 ]; then echo "$(( s / 60 )) min ago"
  elif [ "$s" -lt 172800 ]; then echo "$(( s / 3600 )) h ago"
  else echo "$(( s / 86400 )) d ago"; fi
}
# read one key of a key=value note (only [a-z0-9_-] values are kept)
get() {
  local f=$1 key=$2 k v
  [ -r "$f" ] || return 0
  while IFS='=' read -r k v; do
    if [ "$k" = "$key" ] && [[ "$v" =~ ^[A-Za-z0-9_.-]{0,64}$ ]]; then echo "$v"; return 0; fi
  done < "$f"
}

svc=$(systemctl is-active assim-loop 2>/dev/null || true)
svc=${svc:-unknown}

pin=$(get "$STATE/loop/run" pin)
word=$(get "$STATE/loop/run" word)
rt=$(get "$STATE/loop/run" t)
run="${word:-no run yet}${rt:+ ($(ago $(( NOW - rt ))))}"

last="none"; okn=0; badn=0
if [ -r "$STATE/loop/passes.log" ]; then
  while read -r ms res; do
    [[ "$ms" =~ ^[0-9]{12,14}$ ]] || continue
    if [ $(( ms / 1000 )) -le $(( NOW - 86400 )) ]; then continue; fi
    case "$res" in ok) okn=$(( okn + 1 )) ;; failed) badn=$(( badn + 1 )) ;; *) continue ;; esac
    last="$(ago $(( NOW - ms / 1000 ))) ($res)"
  done < "$STATE/loop/passes.log"
fi

lease="unknown"
lt=$(get "$STATE/loop/lease" t)
if [ -n "$lt" ]; then
  holder=$(get "$STATE/loop/lease" holder)
  live=$(get "$STATE/loop/lease" live)
  left=$(get "$STATE/loop/lease" left_min)
  lease="${holder:-free}$( [ "$live" = yes ] && echo ", live${left:+, $left min left}" || echo ", not live"), seen $(ago $(( NOW - lt / 1000 )))"
fi

copies="none started here"
bt=$(get "$STATE/loop/backup" t)
if [ -n "$bt" ]; then copies="last try $(ago $(( NOW - bt ))) ($( [ "$(get "$STATE/loop/backup" ok)" = yes ] && echo started || echo 'not started'))"; fi

disk=$(df -h --output=avail "$BASE" 2>/dev/null | tail -n 1 | tr -d ' ')

echo "assim-loop: ${svc} · code ${pin:0:12} · run: ${run} · last pass ${last} · 24 h: ${okn} ok, ${badn} failed · lease: ${lease} · copies: ${copies} · disk free ${disk:-unknown}"
