#!/usr/bin/env bash
# shellcheck disable=SC1091  # sources files that exist only on the server (/etc/os-release, /etc/assim-ls/server.env)
# install.sh: set up (or update) a Linux machine to run the assim-LS scanner loop 24/7 (tools/server/README.md).
#
#   sudo bash tools/server/install.sh            a fresh server that does nothing else (Ubuntu or Debian)
#   sudo bash tools/server/install.sh --shared   a machine that already does other work (a home desktop, Kali)
#
# Run it from a clone of the repository. Safe to run again: it changes only what is missing or out of date, and never
# touches the secrets file once made. The mode is noted in /etc/assim-ls/mode at the first install; a later run without a
# flag keeps it, and a run that asks for the other mode is refused. Without a flag, a machine that is clearly in use (Kali,
# Docker or a desktop running) is refused too, before anything changes: use --shared there (--dedicated insists).
# uninstall.sh removes what this made; preflight.sh checks a machine first and changes nothing.
#
# --shared leaves the rest of the machine alone. Compared with the list below:
#   2. only the packages that are missing are installed (none missing: apt is not called at all), nothing is upgraded or
#      removed (apt's own dry run is checked first; if it would change another package, this stops), and automatic updates
#      are not installed, turned on or configured
#   3. Node 22 goes to /opt/assim-ls/node, for the scanner only; /usr/local/bin and any other Node stay as they are
#   4. 9. 10. swap, the journal's settings and the firewall are left as they are
#   8. also a drop-in (assim-loop.service.d/shared.conf) and assim.slice: fixed memory limits, the last place in the queue
#      for the processor and the disk
#
# What it does, in order (read it before running it):
#   1. checks: run as root, on Ubuntu/Debian with apt and systemd, on arm64 (Ampere) or amd64
#   2. apt: git, curl, ca-certificates, xz-utils, unattended-upgrades (security updates install themselves; the machine is
#      never rebooted automatically)
#   3. Node 22 (the version the workflows use): the official nodejs.org tarball for this machine (linux-arm64 or linux-x64),
#      its SHA-256 checked against nodejs.org's SHASUMS256.txt, unpacked to /opt/node-v22.x.y and linked as
#      /usr/local/bin/node; skipped when Node 22 is already there. NODE_VERSION=v22.x.y picks an exact version.
#   4. swap: a 2 GB /swapfile when the machine has no swap at all (headroom on a 6 GB VM)
#   5. the user `assim`: a system user with no password, no sudo and no login shell; home /opt/assim-ls/home
#   6. folders: /opt/assim-ls/bin (these scripts, owned by root), /opt/assim-ls/repo (a clone of the public repository,
#      owned by assim: the service only fetches into it), /opt/assim-ls/pinned (the code that runs, a git worktree),
#      /opt/assim-ls/state (caches, the loop's notes and sealed logs; root and assim only)
#   7. settings: /etc/assim-ls/server.env (where the code lives; not secret) and /etc/assim-ls/secrets.env (the secrets'
#      NAMES with empty values, root:assim, mode 0640), each made only if missing, never overwritten or printed
#   8. systemd: assim-loop.service (the loop) and assim-backup.timer (starts backup.yml every 2 hours), enabled for the
#      next boot but NOT started; a running loop is restarted only if its unit or scripts changed
#   9. journald: a size cap for the journal (500 MB, one month), /etc/systemd/journald.conf.d/assim-ls.conf
#  10. firewall: incoming connections refused except SSH (22/tcp); outgoing allowed. With ufw, except on an Oracle Cloud
#      image: those ship their own iptables rules that already allow SSH only, and Oracle warns that ufw on them can keep
#      the instance from booting, so there the image's rules are kept as they are
# Nothing here needs or asks for a secret. Afterwards:  sudoedit /etc/assim-ls/secrets.env, then
#   sudo systemctl start assim-loop assim-backup.timer      (tools/server/README.md)
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
NODE_MAJOR=22

step() { echo; echo "== $*"; }
die() { echo "install.sh: FAILED: $*" >&2; exit 1; }

ASKED=""
for a in "$@"; do
  case "$a" in
    --shared|--dedicated) if [ -n "$ASKED" ] && [ "$ASKED" != "${a#--}" ]; then die "--shared or --dedicated, not both"; fi; ASKED=${a#--} ;;
    *) die "unknown option $a (usage: sudo bash tools/server/install.sh [--shared])" ;;
  esac
done

# Every path written below starts with $ROOT, which is empty. The tests set ASSIM_TEST_ROOT to a throwaway folder that
# stands in for / ; it counts only when that folder holds the file .assim-test-root, and sudo drops the variable anyway.
ROOT=""
if [ -n "${ASSIM_TEST_ROOT:-}" ]; then
  [ -f "$ASSIM_TEST_ROOT/.assim-test-root" ] || die "ASSIM_TEST_ROOT is for the tests only"
  ROOT=$ASSIM_TEST_ROOT
fi
BASE=$ROOT/opt/assim-ls
ETC=$ROOT/etc/assim-ls
UNITS=$ROOT/etc/systemd/system
MODE_FILE=$ETC/mode
cd /    # the clone may sit in a home folder that the user `assim` can't read: its commands must not start there

# --- 1. checks ---------------------------------------------------------------------------------------------------
step "1. checks"
[ "$(id -u)" -eq 0 ] || die "run it as root: sudo bash tools/server/install.sh"
command -v apt-get >/dev/null 2>&1 || die "this needs apt (Ubuntu or Debian)"
command -v systemctl >/dev/null 2>&1 || die "this needs systemd"
for f in run-loop.sh status.sh dispatch-backup.sh assim-loop.service assim-backup.service assim-backup.timer \
         assim-loop-shared.conf assim.slice journald-assim-ls.conf secrets.env.example server.env.example; do
  [ -f "$HERE/$f" ] || die "$f is missing next to install.sh (run it from a clone of the repository)"
done
case "$(uname -m)" in
  aarch64|arm64) NODE_ARCH=arm64 ;;
  x86_64|amd64) NODE_ARCH=x64 ;;
  *) die "unsupported machine $(uname -m): arm64 or amd64 only" ;;
esac
echo "machine: $(uname -m) (Node build linux-$NODE_ARCH); system: $(. "$ROOT/etc/os-release" && echo "$PRETTY_NAME")"
# the mode: what this machine was installed as; else what was asked for; else a fresh server
had=""
if [ -f "$MODE_FILE" ]; then
  had=$(head -n 1 "$MODE_FILE")
  case "$had" in shared|dedicated) ;; *) die "$MODE_FILE says neither shared nor dedicated; nothing was changed" ;; esac
elif [ -f "$ETC/server.env" ]; then
  had=dedicated    # installed before the mode was noted: only the fresh-server setup existed
fi
if [ -n "$had" ] && [ -n "$ASKED" ] && [ "$had" != "$ASKED" ]; then
  die "this machine was installed in $had mode; to change it, run uninstall.sh first (nothing was changed)"
fi
MODE=${had:-${ASKED:-dedicated}}
if [ -z "$had$ASKED" ]; then
  # the fresh-server setup turns on automatic updates and a firewall: not on a machine that already does other work
  inuse=""
  if (. "$ROOT/etc/os-release" && [ "${ID:-}" = kali ]); then inuse="Kali"; fi
  for u in docker display-manager; do
    if systemctl is-active --quiet "$u.service" 2>/dev/null; then inuse="${inuse:+$inuse, }$u running"; fi
  done
  if [ -n "$inuse" ]; then
    die "this machine is in use ($inuse): run it with --shared, which leaves the rest of the machine alone (nothing was changed)"
  fi
fi
if [ "$MODE" = shared ] && id assim >/dev/null 2>&1 && [ "$(getent passwd assim | cut -d: -f6)" != "$BASE/home" ]; then
  die "an account named assim exists on this machine and is not the scanner's (nothing was changed)"
fi
note_mode() { install -m 0644 -o root -g root /dev/null "$MODE_FILE.new"; echo "$MODE" > "$MODE_FILE.new"; mv -f "$MODE_FILE.new" "$MODE_FILE"; }
echo "mode: $MODE$([ "$MODE" = shared ] && echo " (the rest of the machine is left alone)")"

# --- 2. packages -------------------------------------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
if [ "$MODE" = shared ]; then
  step "2. packages: only what is missing of git, curl, ca-certificates, xz-utils"
  missing=()
  for p in git curl ca-certificates xz-utils; do
    [ "$(dpkg-query -W -f='${db:Status-Status}' "$p" 2>/dev/null || true)" = installed ] || missing+=("$p")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    echo "missing: ${missing[*]}"
    apt-get update -q || die "apt could not refresh its package lists (nothing was changed)"
    # apt's dry run first: "Inst name (new)" is a new package, "Inst name [old] (new)" an upgrade, "Remv name" a removal
    plan=$(LC_ALL=C apt-get -s install --no-upgrade --no-install-recommends "${missing[@]}" 2>&1) \
      || die "apt can't install ${missing[*]} here (its dry run failed; nothing was changed)"
    others=$(grep -E '^(Remv |Inst [^ ]+ \[)' <<<"$plan" | awk '{print $2}' || true)
    if [ -n "$others" ]; then
      die "installing ${missing[*]} would also upgrade or remove $(wc -l <<<"$others") other packages ($(head -n 5 <<<"$others" | paste -sd' ')…); stopped, nothing was changed"
    fi
    grep -q '^Inst ' <<<"$plan" || die "apt's dry run did not say what it would install (nothing was changed)"
  fi
  # from here on something is made: note the mode first, so a run that breaks off is never taken for a fresh server
  [ -d "$ETC" ] || install -d -m 0750 -o root -g root "$ETC"
  note_mode
  if [ ${#missing[@]} -gt 0 ]; then
    # --no-remove: apt itself refuses if it came to a removal; NEEDRESTART_SUSPEND: no other service is restarted afterwards
    NEEDRESTART_SUSPEND=1 apt-get install -y -q --no-upgrade --no-install-recommends --no-remove "${missing[@]}"
    echo "packages: ${missing[*]} added; nothing upgraded or removed"
  else
    echo "packages: all there already (apt not called)"
  fi
  echo "automatic updates: left as they are"
else
  step "2. packages: git, curl, xz-utils, unattended-upgrades"
  apt-get update -q
  apt-get install -y -q git curl ca-certificates xz-utils unattended-upgrades
  # security updates every day, no automatic reboot (a reboot is the owner's choice: sudo reboot)
  cat > "$ROOT/etc/apt/apt.conf.d/20auto-upgrades" <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
  cat > "$ROOT/etc/apt/apt.conf.d/52assim-ls-no-reboot" <<'CONF'
Unattended-Upgrade::Automatic-Reboot "false";
CONF
  systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true
  echo "unattended-upgrades: on (security updates daily, no automatic reboot)"
fi

# --- 3. Node 22 --------------------------------------------------------------------------------------------------
step "3. Node $NODE_MAJOR"
if [ "$MODE" = shared ]; then
  # the scanner's own Node (run-loop.sh looks here first); the machine's own, if any, may be another version: not used
  have_node=$("$BASE/node/bin/node" --version 2>/dev/null || true)
else
  have_node=$("$ROOT/usr/local/bin/node" --version 2>/dev/null || node --version 2>/dev/null || true)
fi
if [[ "$have_node" == v$NODE_MAJOR.* ]] && [ -z "${NODE_VERSION:-}" ]; then
  echo "node: $have_node already installed"
else
  dist=https://nodejs.org/dist
  if [ -n "${NODE_VERSION:-}" ]; then rel="$dist/$NODE_VERSION"; else rel="$dist/latest-v$NODE_MAJOR.x"; fi
  tmp=$(mktemp -d /tmp/assim-node.XXXXXX)
  trap 'rm -rf -- "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "$rel/SHASUMS256.txt" || die "could not download $rel/SHASUMS256.txt"
  file=$(grep -oE "node-v$NODE_MAJOR\.[0-9]+\.[0-9]+-linux-$NODE_ARCH\.tar\.xz" "$tmp/SHASUMS256.txt" | head -n 1)
  [ -n "$file" ] || die "no linux-$NODE_ARCH tarball listed in $rel/SHASUMS256.txt"
  curl -fsSL --retry 3 -o "$tmp/$file" "$rel/$file" || die "could not download $file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --status) || die "$file does not match its SHA-256 in SHASUMS256.txt"
  echo "node: $file downloaded, SHA-256 checked"
  if [ "$MODE" = shared ]; then
    # unpacked next to the old one, checked, then swapped in. --no-same-owner: the tarball's files belong to user 1000,
    # which on a home machine is a person's own account; here they must belong to root
    install -d -m 0755 -o root -g root "$BASE"
    rm -rf -- "$BASE/.node.new" "$BASE/.node.old"
    install -d -m 0755 -o root -g root "$BASE/.node.new"
    tar -xJf "$tmp/$file" -C "$BASE/.node.new" --strip-components=1 --no-same-owner
    got=$("$BASE/.node.new/bin/node" --version 2>/dev/null || true)
    [[ "$got" == v$NODE_MAJOR.* ]] || die "the downloaded Node does not start on this machine"
    if [ -e "$BASE/node" ]; then mv "$BASE/node" "$BASE/.node.old"; fi
    mv "$BASE/.node.new" "$BASE/node"
    rm -rf -- "$BASE/.node.old"
    echo "node: $got at $BASE/node, for the scanner only (/usr/local/bin and any other Node left as they are)"
  else
    dir=$ROOT/opt/${file%.tar.xz}
    if [ ! -x "$dir/bin/node" ]; then
      tar -xJf "$tmp/$file" -C "$ROOT/opt"
    fi
    ln -sfn "$dir/bin/node" "$ROOT/usr/local/bin/node"
    ln -sfn "$dir/bin/npm" "$ROOT/usr/local/bin/npm"
    ln -sfn "$dir/bin/npx" "$ROOT/usr/local/bin/npx"
    echo "node: $("$ROOT/usr/local/bin/node" --version) at /usr/local/bin/node"
  fi
  rm -rf -- "$tmp"; trap - EXIT
fi

# --- 4. swap -----------------------------------------------------------------------------------------------------
step "4. swap"
if [ "$MODE" = shared ]; then
  echo "swap: left as it is"
elif [ -n "$(swapon --show --noheadings 2>/dev/null)" ]; then
  echo "swap: already on ($(swapon --show --noheadings --bytes | awk '{s+=$3} END {printf "%.1f GB", s/1e9}'))"
elif [ -f "$ROOT/swapfile" ]; then
  swapon "$ROOT/swapfile" && echo "swap: /swapfile turned on"
else
  fallocate -l 2G "$ROOT/swapfile" || dd if=/dev/zero of="$ROOT/swapfile" bs=1M count=2048 status=none
  chmod 600 "$ROOT/swapfile"
  mkswap -q "$ROOT/swapfile"
  swapon "$ROOT/swapfile"
  grep -q '^/swapfile ' "$ROOT/etc/fstab" || echo '/swapfile none swap sw 0 0' >> "$ROOT/etc/fstab"
  echo "swap: 2 GB /swapfile made and turned on (also after a reboot)"
fi

# --- 5. the user `assim` -----------------------------------------------------------------------------------------
step "5. user assim"
if id assim >/dev/null 2>&1; then
  echo "user assim: already there"
else
  useradd --system --user-group --home-dir "$BASE/home" --no-create-home --shell /usr/sbin/nologin assim
  echo "user assim: made (no password, no sudo, no login shell)"
fi

# --- 6. folders and the clone ----------------------------------------------------------------------------------
step "6. folders and the code"
install -d -m 0755 -o root -g root "$BASE" "$BASE/bin"
install -d -m 0750 -o assim -g assim "$BASE/home" "$BASE/state" "$BASE/pinned"
install -d -m 0755 -o assim -g assim "$BASE/repo"
set -a; . "$HERE/server.env.example"; set +a      # the defaults (a public URL, a repo name, a branch: nothing secret)
[ -f "$ETC/server.env" ] && { set -a; . "$ETC/server.env"; set +a; }
if [ -e "$BASE/repo/.git" ]; then
  echo "repo: already cloned ($(runuser -u assim -- git -C "$BASE/repo" remote get-url origin))"
else
  runuser -u assim -- git clone --quiet --depth 1 --single-branch --branch "$ASSIM_BRANCH" "$ASSIM_REPO_URL" "$BASE/repo"
  echo "repo: cloned (branch $ASSIM_BRANCH, the newest commit only)"
fi
for f in run-loop.sh status.sh dispatch-backup.sh; do
  # a new file moved into place: a run-loop.sh that is running keeps reading its old copy
  install -m 0755 -o root -g root "$HERE/$f" "$BASE/bin/.$f.new"
  mv -f "$BASE/bin/.$f.new" "$BASE/bin/$f"
done
echo "scripts: run-loop.sh, status.sh, dispatch-backup.sh in $BASE/bin (owned by root)"

# --- 7. settings -------------------------------------------------------------------------------------------------
step "7. settings in $ETC"
install -d -m 0750 -o root -g assim "$ETC"
note_mode
if [ -f "$ETC/server.env" ]; then
  echo "server.env: kept as it is"
else
  install -m 0644 -o root -g root "$HERE/server.env.example" "$ETC/server.env"
  echo "server.env: made (where the code lives; not secret)"
fi
if [ -f "$ETC/secrets.env" ]; then
  chown root:assim "$ETC/secrets.env"; chmod 0640 "$ETC/secrets.env"
  echo "secrets.env: kept as it is (never overwritten; values never printed)"
else
  install -m 0640 -o root -g assim "$HERE/secrets.env.example" "$ETC/secrets.env"
  echo "secrets.env: made with empty values; fill it with: sudoedit $ETC/secrets.env"
fi
empty=$(grep -cE '^[A-Z_][A-Z0-9_]*=$' "$ETC/secrets.env" || true)
echo "secrets.env: ${empty:-0} names still empty"

# --- 8. systemd --------------------------------------------------------------------------------------------------
step "8. systemd: assim-loop.service, assim-backup.timer"
changed=0
put() { # a file of this folder → its place under $UNITS, only when it differs
  if ! cmp -s "$HERE/$1" "$UNITS/$2"; then install -m 0644 -o root -g root "$HERE/$1" "$UNITS/$2"; changed=1; fi
}
for u in assim-loop.service assim-backup.service assim-backup.timer; do put "$u" "$u"; done
if [ "$MODE" = shared ]; then
  install -d -m 0755 -o root -g root "$UNITS/assim-loop.service.d"
  put assim-loop-shared.conf assim-loop.service.d/shared.conf
  put assim.slice assim.slice
  echo "as a guest: at most $(sed -n 's/^MemoryMax=//p' "$HERE/assim-loop-shared.conf") of memory, last in the queue for the processor and the disk (assim.slice, shared.conf)"
fi
systemctl daemon-reload
systemctl enable assim-loop.service assim-backup.timer >/dev/null 2>&1
echo "units: installed and enabled for the next boot (changed now: $([ $changed = 1 ] && echo yes || echo no))"
if systemctl is-active --quiet assim-loop.service && [ $changed = 1 ]; then
  systemctl restart assim-loop.service
  echo "assim-loop: was running; restarted on the new unit"
elif systemctl is-active --quiet assim-loop.service; then
  echo "assim-loop: running (scripts updated in place; they take effect at its next run)"
else
  echo "assim-loop: not started (start it once secrets.env is filled)"
fi

# --- 9. journald -------------------------------------------------------------------------------------------------
if [ "$MODE" = shared ]; then
  # the cap counts for the whole machine: it would delete other programs' logs
  step "9. journal: its settings left as they are"
else
  step "9. journal size cap"
  install -d -m 0755 "$ROOT/etc/systemd/journald.conf.d"
  if ! cmp -s "$HERE/journald-assim-ls.conf" "$ROOT/etc/systemd/journald.conf.d/assim-ls.conf"; then
    install -m 0644 "$HERE/journald-assim-ls.conf" "$ROOT/etc/systemd/journald.conf.d/assim-ls.conf"
    systemctl restart systemd-journald
  fi
  echo "journald: at most 500 MB, one month"
fi

# --- 10. firewall ------------------------------------------------------------------------------------------------
if [ "$MODE" = shared ]; then
  step "10. firewall: left as it is (no rule added or changed; the scanner only makes outgoing connections)"
else
  step "10. firewall: SSH in, nothing else"
  if grep -qi 'oraclecloud' "$ROOT/sys/class/dmi/id/chassis_asset_tag" 2>/dev/null; then
    # Oracle Cloud images: their iptables rules (/etc/iptables/rules.v4) accept SSH and refuse every other incoming port,
    # and the cloud's security list does the same in front of the VM. Oracle warns against ufw on these images.
    echo "firewall: Oracle Cloud image; its own iptables rules are kept (incoming: SSH only); ufw is not used here"
  elif [ -f "$ROOT/etc/iptables/rules.v4" ]; then
    # another machine already managing its firewall with iptables-persistent: two firewalls would fight
    echo "firewall: /etc/iptables/rules.v4 is in use, kept as it is (ufw not turned on): check that it lets in SSH only"
  else
    apt-get install -y -q ufw
    ufw default deny incoming >/dev/null
    ufw default allow outgoing >/dev/null
    ufw allow 22/tcp >/dev/null
    ufw --force enable >/dev/null
    echo "ufw: on; incoming: 22/tcp (SSH) only"
  fi
fi

step "done"
if [ "$MODE" = shared ]; then
  # one plain command a line: they work in bash and in PowerShell
  echo "next, one line at a time (tools/server/README.md, On a shared home machine):"
  echo "  sudoedit $ETC/secrets.env"
  echo "  sudo -u assim -H $BASE/bin/run-loop.sh --dry-run"
  echo "  sudo systemctl restart assim-loop.service assim-backup.timer"
  echo "  sudo $BASE/bin/status.sh"
else
  echo "next: sudoedit $ETC/secrets.env   (fill every value; never paste one into a chat)"
  echo "then: sudo -u assim -H $BASE/bin/run-loop.sh --dry-run   (checks, nothing published)"
  echo "then: sudo systemctl start assim-loop assim-backup.timer && sudo $BASE/bin/status.sh"
fi
