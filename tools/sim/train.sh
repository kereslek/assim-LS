#!/usr/bin/env bash
# One chain's training runs, in passes: run, ask the chain about every swap and range, run again with the answers; then the full
# run with blind twins and later starts, then the four stress runs. Results are written, not shown (judge.mjs shows them).
#   SIM_DATA=/data OUT=/results tools/sim/train.sh base
set -euo pipefail
C="${1:?chain}"; D="--data ${SIM_DATA:?} --chain $C"; O="${OUT:?}"; mkdir -p "$O/pass" "$O/final"
K="$O/pass/check-$C.json"; quiet() { grep -v -E 'Warning|trace-warnings' || true; }
node tools/sim/trainrun.mjs $D --who all --twins 0 --out "$O/pass" | quiet
for i in 1 2 3; do
  node tools/sim/traincheck.mjs $D --out "$O/pass" 2>&1 | quiet
  node tools/sim/trainrun.mjs $D --who all --twins 0 --check "$K" --out "$O/pass" | quiet
done
node tools/sim/traincheck.mjs $D --out "$O/pass" 2>&1 | quiet
node tools/sim/trainrun.mjs $D --who all --check "$K" --out "$O/final" | quiet
for s in sandwiched refused blackout wash; do node tools/sim/trainrun.mjs $D --who all --twins 0 --check "$K" --normal "$O/final" --stress $s --out "$O/stress-$s" | quiet | tail -1; done
echo "$C: training runs done"
