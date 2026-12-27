#!/usr/bin/env bash
# The exam for one chain, or its rehearsal on training months: the finalists with the baselines (passes until settled, final run,
# the four stress runs), their blind twins run and checked the same way, and the finalists without the quote rule for information.
#   SIM_PERIOD=dry  SIM_DATA=/data OUT=/results/dry  FREEZE=tools/sim/exam-freeze.json tools/sim/exam.sh ethereum
#   SIM_PERIOD=exam SIM_EXAM=open …                                                        (once, after the freeze record is pushed)
# Started again after a stop it goes on: finished parts are marked and skipped, and what was asked of the chain is kept.
set -euo pipefail
C="${1:?chain}"; O="${OUT:?}"; J="${FREEZE:?}"; [ "${SIM_PERIOD:-}" = exam ] || [ "${SIM_PERIOD:-}" = dry ] || { echo "SIM_PERIOD must be dry or exam"; exit 1; }
part() { local n="$1"; shift; if [ -f "$O/done-$C-$n" ]; then echo "$C $n: done before"; return; fi; mkdir -p "$O"; echo "$(date -u +%H:%M:%S) $C $n starts"; env "$@" ROUNDS=9 tools/sim/train.sh "$C" > "$O/log-$C-$n.txt" 2>&1; date -u > "$O/done-$C-$n"; echo "$(date -u +%H:%M:%S) $C $n done"; }
part main "WHO=exam --judged $J" OUT="$O/main"
part twins "WHO=twins --judged $J" OUT="$O/twins" SEED="$O/main/pass"
part norule "WHO=finalists --judged $J" OUT="$O/norule" SEED="$O/main/pass" RULE=off STRESS=no
echo "$C: exam runs done"
