#!/usr/bin/env bash
# preflight.sh: is this machine ready to run the scanner? Reads only: it changes nothing, installs nothing, needs no secret
# and no sudo, and takes about a minute (tools/server/README.md, "On a shared home machine").
#
#   bash tools/server/preflight.sh [--backup-unit NAME.service]
#
# One line per check: OK, WARN (works, but look at it) or STOP (fix it first), then the verdict: GO, or NOT YET when any
# line says STOP. Exit status: 0 = GO, 1 = NOT YET, 2 = a wrong option.
#   system      Linux on amd64 or arm64 with apt and systemd
#   disk        at least 10 GB free where /opt lives
#   memory      at least 3 GB available
#   link        the internet goes through a network cable (WARN: Wi-Fi)
#   connection  20 secure requests over at least 30 seconds to the services the scanner needs; each is a new connection.
#               Any answer counts (even "not found"); no answer is a failure: 0 = OK, 1 = WARN, 2 or more = STOP.
#               After 5 failures it stops asking.
#   clock       set from the internet (a wrong clock makes every secure connection fail)
#   uptime      days since the last restart (WARN: less than one)
#   sleep       the machine can't put itself to sleep (WARN when it can)
#   packages    git, curl, ca-certificates, xz-utils there (WARN: the installer adds what is missing)
#   scanner     whether it is installed here already
#   backup      only with --backup-unit: that service's last run (STOP: it failed or there is no such service)
# It never prints an address, a computer or network name, a serial number, a user name or an interface name (some interface
# names contain the hardware address); of the backup service it prints the result only.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
UNIT=""
usage() { echo "usage: bash tools/server/preflight.sh [--backup-unit NAME.service]" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --backup-unit) if [[ ! "${2:-}" =~ ^[A-Za-z0-9:_.@-]+\.service$ ]]; then usage; fi; UNIT=$2; shift 2 ;;
    *) usage ;;
  esac
done
# the tests read a made-up /proc, /sys and /etc from a throwaway folder (it must hold the file .assim-test-root)
ROOT=""
if [ -n "${ASSIM_TEST_ROOT:-}" ]; then
  [ -f "$ASSIM_TEST_ROOT/.assim-test-root" ] || { echo "ASSIM_TEST_ROOT is for the tests only" >&2; exit 2; }
  ROOT=$ASSIM_TEST_ROOT
fi

warns=0; stops=0
row() { # OK|WARN|STOP, the check, what was found
  case "$1" in WARN) warns=$(( warns + 1 )) ;; STOP) stops=$(( stops + 1 )) ;; esac
  printf '%-5s %-11s %s\n' "$1" "$2" "$3"
}
have() { command -v "$1" >/dev/null 2>&1; }
count() { if [ "$1" -eq 0 ]; then echo "less than one $2"; elif [ "$1" -eq 1 ]; then echo "1 $2"; else echo "$1 ${2}s"; fi; }
gb() { awk -v kb="$1" 'BEGIN { printf "%.1f", kb / 1048576 }'; }

echo "assim-LS preflight: reads only, changes nothing, takes about a minute"
echo

# --- system ---------------------------------------------------------------------------------------------------------
os=$(sed -n 's/^PRETTY_NAME=//p' "$ROOT/etc/os-release" 2>/dev/null | head -n 1 | tr -cd 'A-Za-z0-9 ./()-' || true)
arch=$(uname -m)
case "$arch" in
  x86_64|amd64|aarch64|arm64)
    if have apt-get && have systemctl; then row OK system "$arch, ${os:-Linux}"
    else row STOP system "$arch, ${os:-Linux}: the installer needs apt and systemd"; fi ;;
  *) row STOP system "$arch: only amd64 (x86_64) or arm64 work" ;;
esac

# --- disk and memory ------------------------------------------------------------------------------------------------
at="$ROOT/opt"; [ -d "$at" ] || at="$ROOT/"
free=$(df -Pk "$at" 2>/dev/null | awk 'NR == 2 { print $4 }' || true)
if [[ ! "$free" =~ ^[0-9]+$ ]]; then row STOP disk "free space: could not be read"
elif [ "$free" -ge $(( 10 * 1048576 )) ]; then row OK disk "$(gb "$free") GB free (10 needed)"
else row STOP disk "$(gb "$free") GB free: 10 needed"; fi

avail=$(awk '$1 == "MemAvailable:" { print $2 }' "$ROOT/proc/meminfo" 2>/dev/null || true)
if [[ ! "$avail" =~ ^[0-9]+$ ]]; then row STOP memory "available memory: could not be read"
elif [ "$avail" -ge $(( 3 * 1048576 )) ]; then row OK memory "$(gb "$avail") GB available (3 needed)"
else row STOP memory "$(gb "$avail") GB available: 3 needed (close some programs, then run this again)"; fi

# --- link: which kind of link the internet goes through (kinds only; never an interface name) ---------------------------
net=$ROOT/sys/class/net
kind() { # wifi | cable | other
  if [ -e "$net/$1/wireless" ] || [ -e "$net/$1/phy80211" ]; then echo wifi
  elif [ -e "$net/$1/device" ] && [ "$(cat "$net/$1/type" 2>/dev/null || true)" = 1 ]; then echo cable
  else echo other; fi
}
route=$(awk '$2 == "00000000" && $8 == "00000000" { if (best == "" || $7 + 0 < best) { best = $7 + 0; dev = $1 } } END { print dev }' "$ROOT/proc/net/route" 2>/dev/null || true)
via=none; if [ -n "$route" ]; then via=$(kind "$route"); fi
plugged=no
for d in "$net"/*; do
  i=${d##*/}
  if [ -e "$d" ] && [ "$(kind "$i")" = cable ] && [ "$(cat "$d/carrier" 2>/dev/null || true)" = 1 ]; then plugged=yes; fi
done
case "$via/$plugged" in
  cable/yes) row OK link "network cable" ;;
  wifi/yes) row WARN link "a network cable is plugged in, but the internet goes through Wi-Fi" ;;
  wifi/no) row WARN link "Wi-Fi only: plug in a network cable before relying on this machine" ;;
  other/*) row WARN link "the internet goes through a VPN or another virtual link" ;;
  *) row WARN link "can't tell which link the internet goes through (see the connection line)" ;;
esac

# --- connection: 4 rounds over 5 services, 2 seconds apart (at least 38 s) ----------------------------------------------
worker=$(sed -n 's/^LIVE_API=//p' "$HERE/server.env.example" | head -n 1)
[[ "$worker" =~ ^https://[a-z0-9.-]+$ ]] || worker=""
if ! have curl; then
  row STOP connection "not tested: curl is missing (ask before installing it: it may want to upgrade other packages)"
elif [ -z "$worker" ]; then
  row STOP connection "not tested: no Worker address in tools/server/server.env.example"
else
  names=("GitHub's API" "GitHub" "DefiLlama" "Etherscan" "the project's Worker")
  urls=("https://api.github.com/" "https://github.com/robots.txt" "https://coins.llama.fi/" "https://api.etherscan.io/" "$worker/")
  bad=(0 0 0 0 0)
  asked=0; failed=0; dns=0; tls=0; slow=0; other=0
  for _ in 1 2 3 4; do
    for n in 0 1 2 3 4; do
      if [ $failed -ge 5 ]; then break 2; fi
      if [ $asked -gt 0 ]; then sleep 2; fi
      asked=$(( asked + 1 ))
      rc=0; curl -q -s -o /dev/null --connect-timeout 6 --max-time 10 "${urls[$n]}" || rc=$?
      if [ $rc -ne 0 ]; then
        failed=$(( failed + 1 )); bad[n]=$(( bad[n] + 1 ))
        case $rc in 6) dns=$(( dns + 1 )) ;; 28) slow=$(( slow + 1 )) ;; 35|60) tls=$(( tls + 1 )) ;; *) other=$(( other + 1 )) ;; esac
      fi
    done
  done
  where=""
  for n in 0 1 2 3 4; do if [ "${bad[n]}" -gt 0 ]; then where="$where, ${names[n]} ${bad[n]}"; fi; done
  why=""
  if [ $dns -gt 0 ]; then why="$why, name not found $dns"; fi
  if [ $slow -gt 0 ]; then why="$why, no answer in time $slow"; fi
  if [ $tls -gt 0 ]; then why="$why, not secure $tls (is the clock right?)"; fi
  if [ $other -gt 0 ]; then why="$why, cut off $other"; fi
  if [ $failed -eq 0 ]; then row OK connection "all $asked requests answered"
  else
    text="$failed of $asked requests failed (${where#, }; ${why#, })"
    if [ $failed -eq 1 ]; then row WARN connection "$text"; else row STOP connection "$text"; fi
  fi
fi

# --- clock, uptime, sleep -------------------------------------------------------------------------------------------
sync=$(timedatectl show -p NTPSynchronized --value 2>/dev/null || true)
case "$sync" in
  yes) row OK clock "set from the internet" ;;
  no) row STOP clock "not set from the internet: run  sudo timedatectl set-ntp true  , wait a minute, then run this again" ;;
  *) row WARN clock "can't tell whether it is set from the internet" ;;
esac

up=$(awk '{ print int($1) }' "$ROOT/proc/uptime" 2>/dev/null || true)
if [[ ! "$up" =~ ^[0-9]+$ ]]; then row WARN uptime "could not be read"
elif [ "$up" -ge 86400 ]; then row OK uptime "$(count $(( up / 86400 )) day) since the last restart"
else row WARN uptime "restarted $(count $(( up / 3600 )) hour) ago (fine if that was you)"; fi

awake=yes
for t in sleep.target suspend.target hibernate.target hybrid-sleep.target; do
  if [ "$(systemctl is-enabled "$t" 2>/dev/null || true)" != masked ]; then awake=no; fi
done
if [ $awake = yes ]; then row OK sleep "switched off"
else row WARN sleep "the machine can still go to sleep: sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target"; fi

# --- packages and an earlier install ----------------------------------------------------------------------------------
missing=""
for p in git curl ca-certificates xz-utils; do
  [ "$(dpkg-query -W -f='${db:Status-Status}' "$p" 2>/dev/null || true)" = installed ] || missing="$missing $p"
done
if [ -z "$missing" ]; then row OK packages "all there"
else row WARN packages "missing:$missing (the installer adds them, only if nothing else would be upgraded)"; fi

if [ ! -e "$ROOT/opt/assim-ls" ]; then row OK scanner "not installed yet"
elif [ -e "$ROOT/opt/assim-ls/bin/run-loop.sh" ]; then row OK scanner "installed already (running the installer again updates it)"
else row WARN scanner "/opt/assim-ls exists but holds no scanner: look at it before installing"; fi

# --- the backup's last run --------------------------------------------------------------------------------------------
if [ -n "$UNIT" ]; then
  load=""; active=""; result=""; status=""; ended=""
  while IFS='=' read -r k v; do
    case "$k" in LoadState) load=$v ;; ActiveState) active=$v ;; Result) result=$v ;; ExecMainStatus) status=$v ;; ExecMainExitTimestampMonotonic) ended=$v ;; esac
  done < <(systemctl show "$UNIT" -p LoadState -p ActiveState -p Result -p ExecMainStatus -p ExecMainExitTimestampMonotonic 2>/dev/null || true)
  ago=""
  if [[ "$ended" =~ ^[0-9]+$ ]] && [ "$ended" -gt 0 ] && [[ "$up" =~ ^[0-9]+$ ]]; then ago=$(( (up - ended / 1000000) / 3600 )); fi
  if [ "$load" != loaded ]; then row STOP backup "no such service here: check the name given to --backup-unit"
  elif [ "$active" = failed ] || [ "$result" != success ] || [ "${status:-0}" != 0 ]; then row STOP backup "the last run FAILED${ago:+ ($(count "$ago" hour) ago)}: look at its log before installing anything"
  elif [ "$active" != inactive ]; then row WARN backup "running right now: wait until it is done, then run this again"
  elif [ -z "$ago" ]; then row WARN backup "no run on record since the last restart: look at its log"
  elif [ "$ago" -ge 48 ]; then row WARN backup "the last run went well, but that was $(count $(( ago / 24 )) day) ago"
  else row OK backup "the last run went well ($(count "$ago" hour) ago)"; fi
fi

echo
if [ $stops -gt 0 ]; then
  echo "verdict: NOT YET ($stops to fix first$( [ $warns -gt 0 ] && echo ", $warns to look at"))"
  exit 1
fi
echo "verdict: GO$( [ $warns -gt 0 ] && echo " ($warns to look at)")"
exit 0
