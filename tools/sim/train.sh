#!/usr/bin/env bash
# One chain's training runs, in passes: run, ask the chain about every swap and range, run again with the answers; then the full
# run with blind twins and later starts, then the four stress runs. Results are written, not shown (judge.mjs shows them).
#   SIM_DATA=/data OUT=/results tools/sim/train.sh base
#   some months only (a rehearsal): MONTHS=2026-07,2026-08
#   the finalists, once judge.mjs has written them: WHO="finalists --judged /results/final/judged.json" OUT=/results/finalists … base
#   and their blind twins, asked about swap by swap as well: WHO="twins --judged …" OUT=/results/twins … base
#   without the quote rule (a change made after the freeze): RULE=off SEED=/results/pass OUT=/results/norule … base   (SEED: answers already asked)
set -euo pipefail; WHO="${WHO:-all}"
C="${1:?chain}"; D="--data ${SIM_DATA:?} --chain $C${MONTHS:+ --months $MONTHS}${RULE:+ --rule $RULE}"; O="${OUT:?}"; W="--who $WHO"; mkdir -p "$O/pass" "$O/final"
K="$O/pass/check-$C.json"; [ -n "${SEED:-}" ] && [ ! -f "$K" ] && cp "$SEED/check-$C.json" "$K"; quiet() { grep --line-buffered -v -E 'Warning|trace-warnings' || true; }
known=""; [ -f "$K" ] && known="--check $K" # answers from an earlier start or from SEED
node tools/sim/trainrun.mjs $D $W --twins 0 $known --out "$O/pass" | quiet
last=none
for i in $(seq 1 ${ROUNDS:-5}); do
  node tools/sim/traincheck.mjs $D --out "$O/pass" 2>&1 | quiet; now=$(md5sum < "$K"); [ "$now" = "$last" ] && break; last="$now" # nothing new was asked or corrected: settled
  [ $i = ${ROUNDS:-5} ] || node tools/sim/trainrun.mjs $D $W --twins 0 --check "$K" --out "$O/pass" | quiet
done
node tools/sim/trainrun.mjs $D $W --check "$K" --out "$O/final" | quiet
[ "${STRESS:-}" = no ] && { echo "$C: runs done"; exit 0; }
[ "${WHO%% *}" = twins ] && { echo "$C: the finalists' blind twins done"; exit 0; }
for s in sandwiched refused blackout wash; do node tools/sim/trainrun.mjs $D $W --twins 0 --check "$K" --normal "$O/final" --stress $s --out "$O/stress-$s" | quiet | tail -1; done
echo "$C: training runs done"
