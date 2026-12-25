#!/usr/bin/env bash
# uninstall.sh: take the scanner off this machine again: exactly what install.sh made for it, nothing else
# (tools/server/README.md).
#
#   sudo bash tools/server/uninstall.sh          only lists what it would remove; changes nothing
#   sudo bash tools/server/uninstall.sh --yes    removes it
#
# With --yes, in this order:
#   1. stops the service the clean way (the running pass is stopped and not published, and the lease goes back, so that
#      GitHub's loop can take over at once); if the service does not stop, nothing is removed
#   2. the units: assim-loop.service, assim-backup.service, assim-backup.timer, and on a shared machine
#      assim-loop.service.d/shared.conf and assim.slice
#   3. /opt/assim-ls (the code, the scanner's own Node on a shared machine, the market-data caches, notes, sealed logs)
#   4. /etc/assim-ls, WITH THE SECRETS FILE secrets.env
#   5. the user `assim`, only when its home folder is the scanner's
# Never touched, in either mode: apt and its settings, packages, /usr/local/bin, swap, the firewall, the journal's settings,
# Docker, /vault and every other folder. It can only remove the paths named above (remove() refuses any other), refuses
# them when one is a link or holds a mounted disk, and can be run again if it was interrupted.
set -euo pipefail

die() { echo "uninstall.sh: STOPPED: $*" >&2; exit 1; }
YES=0
for a in "$@"; do
  case "$a" in --yes) YES=1 ;; *) die "unknown option $a (usage: sudo bash tools/server/uninstall.sh [--yes])" ;; esac
done
# the tests' stand-in for / (as in install.sh): only a folder that holds .assim-test-root; sudo drops the variable anyway
ROOT=""
if [ -n "${ASSIM_TEST_ROOT:-}" ]; then
  [ -f "$ASSIM_TEST_ROOT/.assim-test-root" ] || die "ASSIM_TEST_ROOT is for the tests only"
  ROOT=$ASSIM_TEST_ROOT
fi
BASE=$ROOT/opt/assim-ls
ETC=$ROOT/etc/assim-ls
UNITS=$ROOT/etc/systemd/system
cd /
[ "$(id -u)" -eq 0 ] || die "run it as root: sudo bash tools/server/uninstall.sh"

# --- what is here -------------------------------------------------------------------------------------------------------
mode=dedicated
if [ -f "$ETC/mode" ]; then mode=$(head -n 1 "$ETC/mode"); fi
case "$mode" in shared|dedicated) ;; *) die "$ETC/mode says neither shared nor dedicated; nothing was removed" ;; esac
exists() { [ -e "$1" ] || [ -L "$1" ]; }
units=()
for u in assim-loop.service assim-backup.service assim-backup.timer assim-loop.service.d/shared.conf assim.slice; do
  if exists "$UNITS/$u"; then units+=("$UNITS/$u"); fi
done
folders=()
for d in "$BASE" "$ETC"; do
  exists "$d" || continue
  if [ -L "$d" ] || [ ! -d "$d" ]; then die "$d is not a plain folder: not made by the installer; nothing was removed"; fi
  if awk -v d="$d" '$5 == d || index($5, d "/") == 1 { found = 1 } END { exit !found }' "$ROOT/proc/self/mountinfo"; then
    die "a disk or folder is mounted at or under $d: unmount it first; nothing was removed"
  fi
  folders+=("$d")
done
if [ -d "$BASE" ] && [ ! -f "$BASE/bin/run-loop.sh" ] && [ ! -f "$ETC/mode" ] && [ ! -f "$ETC/server.env" ]; then
  die "$BASE holds no scanner: not made by the installer; nothing was removed"
fi
user=no
if [ "$(getent passwd assim | cut -d: -f6 || true)" = "$BASE/home" ]; then user=yes; fi
if [ ${#units[@]} -eq 0 ] && [ ${#folders[@]} -eq 0 ] && [ $user = no ]; then
  echo "the scanner is not installed here: nothing to remove"
  exit 0
fi

echo "assim-LS on this machine (installed in $mode mode):"
if [ ${#units[@]} -gt 0 ]; then
  echo "  the service and the timer (stopped first; the lease goes back)"
  printf '  %s\n' "${units[@]}"
fi
if [ ${#folders[@]} -gt 0 ]; then printf '  %s (the whole folder)\n' "${folders[@]}"; fi
if [ $user = yes ]; then echo "  the user assim"; fi
if [ -e "$ETC/secrets.env" ]; then
  echo "WARNING: $ETC/secrets.env is deleted too, with every secret you filled in. Have your own copy of LOCK_PASSPHRASE."
fi
echo "left as they are: apt, packages, /usr/local/bin, swap, firewall, journal settings, Docker, every other folder"
if [ $YES = 0 ]; then
  echo
  echo "nothing was removed. To remove what is listed:  sudo bash tools/server/uninstall.sh --yes"
  exit 0
fi

# --- 1. stop --------------------------------------------------------------------------------------------------------------
echo
have_unit() { local u; for u in ${units[@]+"${units[@]}"}; do if [ "$u" = "$UNITS/$1" ]; then return 0; fi; done; return 1; }
if have_unit assim-backup.timer; then systemctl disable --now assim-backup.timer >/dev/null 2>&1 || die "the backup timer did not stop; nothing was removed"; fi
if have_unit assim-loop.service; then
  was=$(systemctl is-active assim-loop.service 2>/dev/null || true)
  echo "stopping the service (up to 3 minutes)"
  systemctl disable --now assim-loop.service >/dev/null 2>&1 || die "the service did not stop; nothing was removed"
  now=$(systemctl is-active assim-loop.service 2>/dev/null || true)
  case "$now" in active|activating|deactivating|reloading) die "the service is still $now; nothing was removed" ;; esac
  if [ "$was" != active ] && [ "$was" != activating ]; then echo "service: was not running"
  elif grep -qx 'ours=yes' "$BASE/state/loop/lease" 2>/dev/null; then
    echo "service: stopped; the lease was not confirmed as given back: it runs out by itself within 15 minutes"
  else echo "service: stopped; this machine holds no lease any more"; fi
fi
if have_unit assim-backup.service; then systemctl stop assim-backup.service >/dev/null 2>&1 || true; fi

# --- 2.-5. remove -----------------------------------------------------------------------------------------------------------
remove() { # only what the installer made, whatever this is called with
  case "$1" in
    "$UNITS/assim-loop.service"|"$UNITS/assim-backup.service"|"$UNITS/assim-backup.timer"|"$UNITS/assim-loop.service.d/shared.conf"|"$UNITS/assim.slice")
      rm -f -- "$1" ;;
    "$BASE"|"$ETC") rm -rf --one-file-system -- "$1" ;;
    *) die "refusing to remove $1: not made by the installer" ;;
  esac
  echo "removed: $1"
}
if [ ${#units[@]} -gt 0 ]; then
  for u in "${units[@]}"; do remove "$u"; done
  if [ -d "$UNITS/assim-loop.service.d" ]; then
    rmdir -- "$UNITS/assim-loop.service.d" 2>/dev/null || echo "kept: $UNITS/assim-loop.service.d (it holds settings the installer did not make)"
  fi
  systemctl daemon-reload
  systemctl reset-failed assim-loop.service assim-backup.service assim-backup.timer >/dev/null 2>&1 || true
fi
if [ ${#folders[@]} -gt 0 ]; then for d in "${folders[@]}"; do remove "$d"; done; fi
if [ $user = yes ]; then
  userdel assim || die "the user assim could not be removed (is a dry run still going?): run this again; the rest is gone"
  if getent group assim >/dev/null 2>&1; then groupdel assim || true; fi
  echo "removed: the user assim"
fi
echo
echo "done: the scanner is off this machine; GitHub's loop takes over by itself"
if [ "$mode" = dedicated ]; then echo "left as they are: Node in /usr/local/bin, the swap file, automatic updates, the firewall, the journal's size cap"; fi
echo "the API keys and the GitHub token of this machine still work until you delete them at each provider"
