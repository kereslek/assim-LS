#!/usr/bin/env bash
# The pilot in passes: run the wallets, ask the chain about every swap and every range they made, run again with the answers,
# until nothing is off. Usage: SIM_DATA=/data/dir OUT=/results/dir tools/sim/pilot.sh   (needs NODE_USE_ENV_PROXY=1 behind a proxy)
set -euo pipefail
D="--data ${SIM_DATA:?}"; OUT="${OUT:?}"; mkdir -p "$OUT"; Q="$OUT/quotes.json"; [ -f "$Q" ] || echo '{}' > "$Q"; FIX=""
for i in 1 2 3 4 5; do
  node tools/sim/pilot.mjs $D --seeds 1 --quotes "$Q" $FIX --out "$OUT/pass-$i.json" | tail -1
  for c in ethereum base; do
    node tools/sim/check.mjs trades $D --chain $c --run "$OUT/pass-$i.json" --quotes "$Q" | grep legs
    if [ "$i" -ge 3 ]; then node tools/sim/check.mjs bounds $D --chain $c --run "$OUT/pass-$i.json" --out "$OUT/bounds-$c.json" | grep -E 'ranges,|room'; fi
  done
  if [ "$i" -ge 3 ]; then FIX="--fix $OUT/bounds-ethereum.json,$OUT/bounds-base.json"; fi
done
node tools/sim/pilot.mjs $D --seeds 60 --quotes "$Q" $FIX --out "$OUT/final.json"
