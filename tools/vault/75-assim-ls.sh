#!/usr/bin/env bash
# 75-assim-ls.sh: pull the assim-LS off-site copy (Cloudflare R2 bucket assim-ls-backups) into
#   /vault/staging/assim-ls/<YYYY-MM-DD>/   one dated folder per night (code/latest.bundle, data/latest/,
#                                           archive/latest/, HANDOVER.md, MANIFEST.json)
#   /vault/staging/assim-ls/weekly/         the Sunday bundles (code/weekly-<date>.bundle), each fetched once
#   /vault/staging/assim-ls/HANDOVER.md     the newest handover file
#   /vault/staging/assim-ls/sim/            the wallet simulator's data as SQL files (bucket assim-ls-sim), each fetched once
# then verifies every file against MANIFEST.json (size + SHA-256), runs `git bundle verify` on the code bundle in a
# temporary `git init` folder, and fails if anything doesn't match or the backup is older than 48 hours.
# Copy-only: never deletes a vault file. A failed night's download is kept as <date>.failed-<HHMMSS> for inspection.
# Needs: rclone, git, python3, sha256sum. Secrets (from /etc/vault/secrets.env):
#   ASSIM_R2_ACCESS_KEY_ID, ASSIM_R2_SECRET_ACCESS_KEY (a read-only R2 token for this bucket, and
#   for assim-ls-sim: without that one the simulator's files are left out and the line says so), ASSIM_R2_ENDPOINT
set -euo pipefail

NAME=assim-ls
BUCKET=assim-ls-backups
BASE=/vault/staging/assim-ls
MAX_AGE_H=48
DAY=$(date +%F)
INC=""
TMPG=""

cleanup() { if [ -n "$TMPG" ] && [ -d "$TMPG" ] && [[ "$TMPG" == /tmp/* ]]; then rm -rf -- "$TMPG"; fi; }
trap cleanup EXIT

fail() {
  local keep=""
  if [ -n "$INC" ] && [ -d "$INC" ]; then
    keep="$BASE/$DAY.failed-$(date +%H%M%S)-$$"
    mv -- "$INC" "$keep" 2>/dev/null || keep="$INC"
    keep=" (download kept in $keep)"
  fi
  echo "$NAME: FAILED: $*$keep"
  exit 1
}

for v in ASSIM_R2_ACCESS_KEY_ID ASSIM_R2_SECRET_ACCESS_KEY ASSIM_R2_ENDPOINT; do
  [ -n "${!v:-}" ] || fail "secret $v is missing: add it to /etc/vault/secrets.env"
done
for c in rclone git python3 sha256sum; do
  command -v "$c" >/dev/null 2>&1 || fail "$c is not installed"
done

S3=(--s3-provider Cloudflare --s3-access-key-id "$ASSIM_R2_ACCESS_KEY_ID" --s3-secret-access-key "$ASSIM_R2_SECRET_ACCESS_KEY"
    --s3-endpoint "$ASSIM_R2_ENDPOINT" --s3-region auto --s3-no-check-bucket)

mkdir -p "$BASE/weekly"
INC="$BASE/.incoming-$DAY-$$"
mkdir -p "$INC"

# 1. copy: everything except the weekly bundles into tonight's folder; weekly bundles once into weekly/
rclone copy "${S3[@]}" --exclude "code/weekly-*.bundle" --quiet ":s3:$BUCKET" "$INC" \
  || fail "could not download from R2 (check the three ASSIM_R2_* values and the token's bucket access)"
rclone copy "${S3[@]}" --include "weekly-*.bundle" --ignore-existing --quiet ":s3:$BUCKET/code" "$BASE/weekly" \
  || fail "could not download the weekly bundles from R2"
[ -s "$INC/MANIFEST.json" ] || fail "MANIFEST.json is missing in the bucket"

# 2. verify every file against MANIFEST.json (size and SHA-256), no unlisted files, and the age
SUMMARY=$(python3 -I - "$INC" "$BASE/weekly" "$MAX_AGE_H" <<'PY'
import datetime, hashlib, json, os, re, sys
inc, weekly, maxh = sys.argv[1], sys.argv[2], float(sys.argv[3])
def die(msg):
    print("ERR " + msg); sys.exit(0)
try:
    m = json.load(open(os.path.join(inc, "MANIFEST.json")))
    files = m["files"]
except Exception as e:
    die("MANIFEST.json is unreadable (%s)" % type(e).__name__)
def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()
listed = set()
for f in files:
    p = f["path"]
    if p.startswith("/") or ".." in p.split("/"):
        die("unsafe path in MANIFEST.json")
    local = os.path.join(weekly, os.path.basename(p)) if re.match(r"^code/weekly-.*\.bundle$", p) else os.path.join(inc, p)
    if not p.startswith("code/weekly-"):
        listed.add(os.path.normpath(local))
    if not os.path.isfile(local):
        die("%s is missing" % p)
    if os.path.getsize(local) != int(f["size"]):
        die("%s has the wrong size" % p)
    if sha(local) != f["sha256"].lower():
        die("%s does not match its SHA-256" % p)
for root, _, names in os.walk(inc):
    for n in names:
        q = os.path.normpath(os.path.join(root, n))
        if os.path.basename(q) != "MANIFEST.json" and q not in listed:
            die("%s is not listed in MANIFEST.json" % os.path.relpath(q, inc))
def when(s):
    d = re.sub(r"\D", "", str(s or ""))
    if len(d) < 12:
        return None
    return datetime.datetime.strptime(d[:12], "%Y%m%d%H%M").replace(tzinfo=datetime.timezone.utc)
now = datetime.datetime.now(datetime.timezone.utc)
for label, s in (("the backup", m.get("created_utc")), ("the data backup", (m.get("data") or {}).get("stamp")),
                 ("the archive copy", (m.get("archive") or {}).get("stamp"))):
    t = when(s)
    if t is None:
        die("%s has no readable time in MANIFEST.json" % label)
    age = (now - t).total_seconds() / 3600
    if age > maxh:
        die("%s is %.0f hours old (limit %d)" % (label, age, maxh))
code = next((f for f in files if f["path"] == (m.get("code") or {}).get("file", "code/latest.bundle")), None)
if code is None:
    die("the code bundle is not in MANIFEST.json")
stale = " (stale)" if (m.get("archive") or {}).get("stale") else ""
print("OK %s %s %s%s %d" % (code["path"], str(m["data"]["stamp"])[:10], str(m["archive"]["stamp"])[:10], stale, int(code["size"])))
PY
) || fail "verification could not run"
case "$SUMMARY" in
  OK\ *) ;;
  ERR\ *) fail "${SUMMARY#ERR }" ;;
  *) fail "verification gave no result" ;;
esac
read -r _ CODE_PATH DATA_DATE ARCHIVE_DATE REST <<<"$SUMMARY"
CODE_BYTES=${SUMMARY##* }
ARCHIVE_NOTE=""; [[ "$REST" == "(stale)"* ]] && ARCHIVE_NOTE=" (stale)"

# 3. the code bundle must verify as a git bundle
TMPG=$(mktemp -d /tmp/assim-ls-verify.XXXXXX)
git -C "$TMPG" init -q
git -C "$TMPG" bundle verify "$INC/$CODE_PATH" >/dev/null 2>&1 || fail "git bundle verify failed for $CODE_PATH"

# 4. keep tonight's folder (a second run the same day gets its own folder) and the newest HANDOVER.md
DEST="$BASE/$DAY"
[ -e "$DEST" ] && DEST="$BASE/$DAY.$(date +%H%M%S)"
mv -- "$INC" "$DEST"
INC=""
[ -f "$DEST/HANDOVER.md" ] && cp -f -- "$DEST/HANDOVER.md" "$BASE/HANDOVER.md"

# 5. the simulator's data: public market data that can be collected again, so a failure here never fails the night. Parts never
#    change once stored: each is fetched once; one that isn't a whole gzip file is set aside and fetched again the next night
SIM="sim data: not copied (the R2 token can't read assim-ls-sim yet)"
if mkdir -p "$BASE/sim" && rclone copy "${S3[@]}" --include "sim-*.sqlite.gz" --include "run-*.sqlite.gz" --ignore-existing --quiet ":s3:assim-ls-sim/parts" "$BASE/sim" 2>/dev/null; then
  BAD=0; N=0
  for f in "$BASE"/sim/*.sqlite.gz; do
    [ -f "$f" ] || continue
    if gzip -t "$f" 2>/dev/null; then N=$((N + 1)); else mv -- "$f" "$f.failed-$(date +%Y%m%d%H%M%S)"; BAD=$((BAD + 1)); fi
  done
  SIM="sim data $N files$([ "$BAD" -gt 0 ] && echo ", $BAD damaged and set aside" || true)"
fi

echo "$NAME: code $(numfmt --to=iec "$CODE_BYTES"), data $DATA_DATE, archive $ARCHIVE_DATE$ARCHIVE_NOTE, verified; $SIM"
