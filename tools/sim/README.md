# The wallet simulator (design note)

Made-up wallets hold Uniswap v3/v4 and PancakeSwap v3 ranges on Ethereum and Base, run by our rules, over real past hours.
Winning is the most profit in dollars after every cost, shown beside simply holding ETH. The largest fall is reported, never
used to choose. Nothing here is the owner's: no wallet, watch list, size or key; results are not committed.

## Calendar

| Part | From | To |
|---|---|---|
| Training | 26 Dec 2025 | 26 Sep 2026 |
| Pilot (inside training, its last 30 days) | 27 Aug 2026 | 26 Sep 2026 |
| Final exam, **locked** | 26 Sep 2026 | 26 Dec 2026 |

`period.mjs` holds the lock: every network read names the moment it is about, every loader checks its hours, and both throw
for the exam unless the run is started with `SIM_EXAM=open`. That is meant to happen once, for the finalists.

## Data (no key; public nodes; what is read stays on disk, swap logs folded per pool; resumable)

| Step | What | Where from |
|---|---|---|
| `discover` | all Swap events of one 100-block stretch, every 4 h (Ethereum) or 2 h (Base), whatever the pool | drpc |
| `meta`, `pick` | who each traded pool is; which met the sample rule at any time | drpc, mevblocker, mainnet.base.org |
| `state` | every hour: price, tick, liquidity, both fee counters, protocol fee (v4 through StateView), Base's L1 fee | the same |
| `ladder` | every hour: the fee growth beyond up to 8 ticks around the price, chosen each midnight | the same |
| `daily` | v3 holdings, coin supply; how old each pool and coin was at the start | the same |
| `gas` | the hour's median base fee and median tip | the same |
| `llama` | hourly market prices of every followed coin, as a second source | DefiLlama |

```
export NODE_USE_ENV_PROXY=1 SIM_DATA=/some/dir        # never inside the repo
for s in discover meta pick state ladder daily gas llama; do node tools/sim/cli.mjs $s; done   # --chain base for one chain
OUT=/some/results tools/sim/pilot.sh                   # the pilot in passes: run, ask the chain, correct, run again
node tools/sim/check.mjs ticks|replay|quotes --data $SIM_DATA --chain ethereum        # is the engine right?
node tools/sim/check.mjs bounds|trades|ends --data $SIM_DATA --chain base --run $OUT/final.json   # is this run right?
node --test tools/sim/*.test.mjs
```

The nodes set the pace (about 3-4 state reads a second each, a log read every 1.5 s on Base). A refusal slows the collector;
a host that keeps refusing is not asked again that run. Two hosts tried first are not used: base-rpc.publicnode.com now wants
a token for old logs, Blockscout answers 403.

**The universe without hindsight.** No list of today's pools is used anywhere. A pool is known because it was traded in a
sample; it counts as visible from the first moment it was seen in 3 samples of the last 7 days with about $25,000 a day
traded, and only while that holds. The same rule decides what is collected, so nothing a wallet could have seen is missing,
and a pool that died stays in and hurts whoever holds it. Classes (`features.mjs classOf`) use what was known then: a fixed
list of old dollar, ETH and BTC contracts; "established" = at least 180 days old and $50m of supply × price at that hour;
the rest is "small". What is left of the bias, and what is left out:

- pools with a hook, with a dynamic fee or over 1%: excluded (a hook can keep part of a swap or block a withdrawal);
- v4 pools nobody opened through Uniswap's PositionManager (their key is unknown), pools of other factories (Aerodrome is
  the big one on Base) and pairs without a dollar, ETH or BTC side: excluded, counted by `pick`;
- a coin's contract checks (source, sell test) are not replayed: a wallet may buy a coin the live scanner would refuse. Coins
  that collapse are in and hurt; a coin that cannot be sold at all, or taxes its sales, is sold here as if it could (kind);
- a coin's supply on Base is the bridged part only, so some big coins count as small there.

## Fees: what the hourly counters can and cannot tell

A pool's global fee counter gives what one unit of liquidity earned *if it was at the price all the time*. Two things were
learned when the top of the first ranking was checked against real swaps:

1. In thin pools the counter also adds up spikes: a big swap drives the price far away and a bot brings it back within the
   hour. A range near the price earns nothing out there. By the counter alone, thin 0.01% pools looked 3 to 15 times better
   than they were, and the ranking picked exactly those. Hence the `ladder`: every hour's growth is split exactly into zones.
2. The own liquidity must dilute the fees (it does, `fees.mjs accrue`): left out, a $25,000 range looks 2-3 times too good
   across a mixed set of pools.

Inside a zone a range cuts through, the share is the expected one of a random path between the two hourly prices (a
Brownian bridge). After a run, `check.mjs bounds` reads for every range held the two real ticks next to each of its edges:
together they prove the least and the most it can have earned, and the next pass moves any fee outside that room to its
edge. (Those ticks are read every four hours: one that is cleared and set again starts anew and would prove nonsense.)

How close it is (28 July to 26 Sept 2026, both chains, dead and thin pools included):

| Check | Ethereum | Base |
|---|---|---|
| Real ranges, one day each, against the ticks' own record | 4,052 ranges in 378 pools: median error 0.0%, nine in ten within 7.6%, all together +1.0% | 2,861 ranges: median 0.0%, nine in ten within 10.3%, all together +6.2% (+0.2% without the one worst pool-day) |
| The same by the global counter alone | up to $11 million a day "earned" by $1,000 in one pool | up to about 45 times too much |
| Swap-by-swap replay with own liquidity, $1,000 to $100,000, about 100 pool-days | median error 0.3-1.6%, nine in ten within 9-23%, all together -2.5% to +4.9% | three of the wallets' best ranges: +0.6% to +2.3% |
| Swap costs against the chain's quoter | median 0.0%, nine in ten within 0.2% up to $5,000; at $50,000 one in ten is over 18% off, hence the passes | the same method |

## The engine (`engine.mjs`)

Hour by hour: prices and fees, then the wallet's decision, then its actions at that hour's price. A decision sees only the
`View` (`view.mjs`): private arrays behind a clock that throws on the current hour or later, so a wallet always acts an hour
late. The books: `value = start + fees + price + divergence - gas - swaps`, counted a second way from the coins every hour;
a millionth of the start money off stops the run.

- Gas: the hour's base fee and tip (Base: also its L1 part) × the median gas of real transactions, Sept 2026: v3 mint
  420,000 (30 seen), v3 remove and collect 197,000 (40) plus the burn, v4 mint 340,000 (81), v4 burn 169,000 (4); swap 150,000, a second hop 100,000, approval
  46,000 (assumed).
- Swaps: the best of the followed pools of the pair, or two through ETH or USDC, at the pool's own fee and liquidity of
  that hour; then every swap made is asked of the chain's quoter at that block and the next pass uses its answer. A pool
  that offers a coin well under the market is no route (a deserted pool still shows such offers), and no swap ever gains.
  An aggregator that splits a trade, or a deeper pool of another exchange (Base), would be cheaper.
- Marks: one market price per coin and hour, the depth-weighted median of its pools, checked against DefiLlama; over 10%
  apart, two deep pools must agree, else the lower counts. A coin with no price for a day is written off.
- Not modelled: more volume drawn by our own liquidity (cautious), MEV on our own transactions (kind), taxes, farm rewards.

## Rules and the 100 wallets (`policies.mjs`, `grid.mjs`)

70 wallets on established coins, 30 with small ones, $1,000 to $100,000. A designed grid, not favourites: each switch takes
each value about equally often and pairs of switches are mixed evenly, so a switch's effect is read off all 100 wallets.
Switches: chain · coins (majors, majors + established, established, like pairs in the cash coin's own kind; small, small +
established) · ranking (net, gem, realised fees, steady, hot) · width (0.5, 1, 2 × the scanner's range, full) · re-centring
(on exit, after 12 h or 24 h outside, at half way, only when it pays) · pools at once (1, 3; small also 5) · cash in USDC or
ETH · moving to a clearly better pool or staying · fees put back in or taken out · size.
Fixed for all of our wallets, not for the blind ones: a pool must be expected to earn back the way in and out within 14 days,
and a move to a better pool must pay for itself in the same time. Leaving for good: three days' fees under a quarter of what
they were, price over 5% off the market, two thirds of the liquidity gone, or, at a re-centring, a pool grown too small.
The gem score here has its yield and thinness parts only (70 of 100 points, rescaled): traders, markout and the liquidity
map of the past are not in the hourly reads.

## Luck, and the final exam

- Ranges: days drawn again in blocks of 5, the same days for every wallet.
- `realityCheck`: the best of many wallets leads by chance; its lead counts only against the best lead chance alone gives.
- The same rules begun 2 to 22 hours later show how much hangs on a few decisions: in the pilot, a lot.
- Every wallet also runs beside "blind twins": the same rules, pools picked at random among those it could have had.
- Choice of finalists, fixed now, before any 12-month result: (1) judge switches, not wallets: a value is kept only if it
  beats the others on average over the grid in at least two of the three 3-month thirds of training; (2) build at most 5
  finalists from the kept values, plus holding ETH and the blind twins; (3) open the exam once, all finalists together;
  (4) a finalist passes if it beats holding ETH *and* its blind twins' median in the exam, with p < 0.05 in the reality check over the
  finalists; (5) nothing is tuned afterwards: a change means a new exam period (the live forward run).
- One exam detail: Base went from 2 s to 0.2 s blocks on 5 Nov 2026, so its samples need ten log reads from then on.

## Always check both ends

The best and the worst tenth of wallets, positions and days are checked against the chain after every run (`bounds`,
`trades`, `replay`), before any number is used.

## Before the full run (12 months, 100 wallets)

Measured on the pilot's 60 days: about 20,000 requests, 360 MB on disk, 2 to 2.5 hours with both chains side by side; 30 days
of one wallet take 0.05 to 0.2 seconds, loading a chain 20 seconds and 1.2 GB of memory. Still to build: stop following a
pool 30 days after it was last visible and nobody holds it (else the list only grows), and load the data month by month.
