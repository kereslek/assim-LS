#!/usr/bin/env bash
# shellcheck disable=SC1091  # sources files that exist only on the server (/etc/os-release, /etc/assim-ls/server.env)
# install.sh: set up (or update) an Ubuntu server to run the assim-LS scanner loop 24/7 (tools/server/README.md).
#
#   sudo bash tools/server/install.sh        run from a clone of the repository; safe to run again (it changes only
#                                             what is missing or out of date, and never touches the secrets file once made)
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
BASE=/opt/assim-ls
ETC=/etc/assim-ls
NODE_MAJOR=22

step() { echo; echo "== $*"; }
die() { echo "install.sh: FAILED: $*" >&2; exit 1; }

# --- 1. checks ---------------------------------------------------------------------------------------------------
step "1. checks"
[ "$(id -u)" -eq 0 ] || die "run it as root: sudo bash tools/server/install.sh"
command -v apt-get >/dev/null 2>&1 || die "this needs apt (Ubuntu or Debian)"
command -v systemctl >/dev/null 2>&1 || die "this needs systemd"
for f in run-loop.sh status.sh dispatch-backup.sh assim-loop.service assim-backup.service assim-backup.timer \
         journald-assim-ls.conf secrets.env.example server.env.example; do
  [ -f "$HERE/$f" ] || die "$f is missing next to install.sh (run it from a clone of the repository)"
done
case "$(uname -m)" in
  aarch64|arm64) NODE_ARCH=arm64 ;;
  x86_64|amd64) NODE_ARCH=x64 ;;
  *) die "unsupported machine $(uname -m): arm64 or amd64 only" ;;
esac
echo "machine: $(uname -m) (Node build linux-$NODE_ARCH); system: $(. /etc/os-release && echo "$PRETTY_NAME")"

# --- 2. packages -------------------------------------------------------------------------------------------------
step "2. packages: git, curl, xz-utils, unattended-upgrades"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q git curl ca-certificates xz-utils unattended-upgrades
# security updates every day, no automatic reboot (a reboot is the owner's choice: sudo reboot)
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
CONF
cat > /etc/apt/apt.conf.d/52assim-ls-no-reboot <<'CONF'
Unattended-Upgrade::Automatic-Reboot "false";
CONF
systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true
echo "unattended-upgrades: on (security updates daily, no automatic reboot)"

# --- 3. Node 22 --------------------------------------------------------------------------------------------------
step "3. Node $NODE_MAJOR"
have_node=$(/usr/local/bin/node --version 2>/dev/null || node --version 2>/dev/null || true)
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
  dir=/opt/${file%.tar.xz}
  if [ ! -x "$dir/bin/node" ]; then
    tar -xJf "$tmp/$file" -C /opt
  fi
  ln -sfn "$dir/bin/node" /usr/local/bin/node
  ln -sfn "$dir/bin/npm" /usr/local/bin/npm
  ln -sfn "$dir/bin/npx" /usr/local/bin/npx
  rm -rf -- "$tmp"; trap - EXIT
  echo "node: $(/usr/local/bin/node --version) at /usr/local/bin/node"
fi

# --- 4. swap -----------------------------------------------------------------------------------------------------
step "4. swap"
if [ -n "$(swapon --show --noheadings 2>/dev/null)" ]; then
  echo "swap: already on ($(swapon --show --noheadings --bytes | awk '{s+=$3} END {printf "%.1f GB", s/1e9}'))"
elif [ -f /swapfile ]; then
  swapon /swapfile && echo "swap: /swapfile turned on"
else
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile
  mkswap -q /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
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
for u in assim-loop.service assim-backup.service assim-backup.timer; do
  if ! cmp -s "$HERE/$u" "/etc/systemd/system/$u"; then
    install -m 0644 -o root -g root "$HERE/$u" "/etc/systemd/system/$u"; changed=1
  fi
done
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
step "9. journal size cap"
install -d -m 0755 /etc/systemd/journald.conf.d
if ! cmp -s "$HERE/journald-assim-ls.conf" /etc/systemd/journald.conf.d/assim-ls.conf; then
  install -m 0644 "$HERE/journald-assim-ls.conf" /etc/systemd/journald.conf.d/assim-ls.conf
  systemctl restart systemd-journald
fi
echo "journald: at most 500 MB, one month"

# --- 10. firewall ------------------------------------------------------------------------------------------------
step "10. firewall: SSH in, nothing else"
if grep -qi 'oraclecloud' /sys/class/dmi/id/chassis_asset_tag 2>/dev/null; then
  # Oracle Cloud images: their iptables rules (/etc/iptables/rules.v4) accept SSH and refuse every other incoming port,
  # and the cloud's security list does the same in front of the VM. Oracle warns against ufw on these images.
  echo "firewall: Oracle Cloud image; its own iptables rules are kept (incoming: SSH only); ufw is not used here"
elif [ -f /etc/iptables/rules.v4 ]; then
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

step "done"
echo "next: sudoedit $ETC/secrets.env   (fill every value; never paste one into a chat)"
echo "then: sudo -u assim -H $BASE/bin/run-loop.sh --dry-run   (checks, nothing published)"
echo "then: sudo systemctl start assim-loop assim-backup.timer && sudo $BASE/bin/status.sh"
