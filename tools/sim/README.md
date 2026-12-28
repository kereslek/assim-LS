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

## Farms on Base (`farm.mjs`, `aero.mjs`)

**PancakeSwap (CAKE).** Read every hour from MasterChefV3 as it stood: each farm's points, the CAKE a second, the period's end,
the staked liquidity at the price and the farm's own counter of CAKE per unit. A staked range earns CAKE by time in range, by its
part of the staked (not the whole) liquidity, on top of its swap fees; a period that ran out pays nothing. Nobody has a boost
(0 of 5,830 ranges). The protocol's cut of the swap fees (a third at the time) is inside the fee counters, hour by hour.

**Aerodrome Slipstream (AERO).** Three factories, a fee that moves, a gauge per pool. Staked liquidity gives up its swap fees and
gets AERO, a weekly amount that runs out on Thursday 00:00 UTC until the next payment. Unstaked liquidity keeps its fees less
10% (5% on some): the pool's counters already have that taken off. The newest gauges void the reward of a stake under 10
seconds old. Gauges the Voter does not know (copies) are left out.

The simulator stakes only where the farm pays at that hour, books rewards, their coin's price moves and the cost of selling them
under three heads of their own, and either sells once a day and at each re-centring, or keeps the coins to the end.

| Check against people who really staked (`farmcheck.mjs`, ratios only) | CAKE | AERO |
|---|---|---|
| Ranges staked through a whole past day | 1,091 paid ones in 22 farms, 3 days: median error 0.3%, all together +1.0%; in range all day: nine in ten within 0.5% | 3,242 in 176 gauges, 2 days: median 1.7%, all together -1.6%; in range all day: median 0.7%, nine in ten within 23% |
| Real payouts, the coins less what was waiting hours before | 75 on 4 days: median 0.8%, all together -0.3% | 42 on 5 days: median 6.2%, all together -0.6% |

Ranges under ±0.5% are right on average only: one by one they can be far off, and a stake that lasts minutes cannot be judged from
hourly reads at all. One trap was found this way: when the price stands for a moment where almost nobody is staked, the farm's
counter runs up without anyone near the price getting it (one pool looked ten thousand times too good); `farm.mjs sharers`.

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
- **The contest's rules are frozen in `protocol.mjs`**, committed before any training result was looked at; a test holds the
  fingerprint of the grid, the scenarios, every default and limit. In short: switches are judged, not wallets; a value is kept
  only if it is the best of its switch in two of the three training thirds and over all of them; at most five finalists, built
  by a fixed recipe; the luck test counts every setting ever tried (100 grid wallets, 16 scenarios, the pilot's 10); the exam is
  opened once. Three facts from the exam months were known beforehand and are named there; nothing uses them.

## Always check both ends

The best and the worst tenth of wallets, positions and days are checked against the chain after every run (`bounds`,
`trades`, `replay`), before any number is used.

## The training year (`train.mjs`): collecting it again

```
export NODE_USE_ENV_PROXY=1 SIM_DATA=/some/dir
node tools/sim/train.mjs discover &                  # swap samples; log reads have their own pace
node tools/sim/train.mjs collect --chain ethereum &
node tools/sim/train.mjs collect --chain base &
node tools/sim/train.mjs status                      # percent and time left
node tools/sim/train.mjs alive                       # at the end: which Aerodrome gauges took stakes, and when
```

The Base samples can also be read in a hand-started job (`.github/workflows/sim-samples.yml`, `keyed-samples.mjs`: a second
machine, with the project's Infura key and the free node); `take` compares its samples with the ones held here before it adds
any (26 Dec 2026: 52 read both ways, all identical; 1,027 added).

Newest month first; stopped at any moment, it goes on where it was. Months run from the 26th; each has its own list of pools
(those that met the sample rule from 30 days before it to its end) and 14 days of history before it. Files, each written whole
(a temporary name, then renamed):

| Where | What |
|---|---|
| `discover/<chain>/<second>.json.gz` | one sample: per pool swaps, amounts in, last price |
| `state/<chain>/<day>/<hour>-<n>.json.gz` | hourly pool states, in parts (each part other pools); Slipstream rows carry the gauge |
| `ladder/<chain>/<day>/plan*.json.gz`, `<hour>*.json.gz` | the day's ticks per pool, and their counters every hour |
| `farm/base/<day>.json.gz`, `daily/…`, `gas/…` | the CAKE farms; holdings and supply; base fee and tip |
| `follow-<chain>-<month>.json` | the month's pools, with every moment each was visible |
| `done/<chain>-<month>.json` | the marker: this month is complete, its day files no longer change |
| `meta-*`, `births-*`, `farm-base.json`, `llama/` | who the pools and coins are, their ages, market prices: these keep growing |

A wallet lives through all months: `months.mjs` carries it from one month's data to the next at the same hour.
Beside the normal run, `stress.mjs` runs a wallet again with every swap 1% worse, a tenth of its transactions refused or an hour
late, a day unable to act at its worst moment, or its best pool's volume turning out to be wash trading.

## From the data to the finalists

```
export SIM_DATA=/some/dir NODE_USE_ENV_PROXY=1
OUT=/res/train tools/sim/train.sh ethereum; OUT=/res/train tools/sim/train.sh base        # passes until settled, final run, stress runs
RULE=off SEED=/res/train/pass OUT=/res/norule tools/sim/train.sh <chain>                 # the same without the quote rule
node tools/sim/judge.mjs --out /res/train/final --without /res/norule/final              # tables, switches, luck, finalists; both ways
WHO="finalists --judged /res/train/final/judged.json" SEED=/res/train/pass OUT=/res/fin tools/sim/train.sh <chain>
node tools/sim/finaltable.mjs --final /res/train/final --finalists /res/fin              # the finalists with their stress table
node tools/sim/trainends.mjs --chain <chain> --out /res/train/final                      # both ends: swaps replayed, a second price source
```

`judge.mjs --patient` is a look aside: forced sales counted at 3% at most. A pass is settled when the chain is asked nothing new
and no range is corrected (after the last fixes the engine was off by $2 of $72 million swapped on Ethereum, $16 of $68 million on
Base). Known limits: a coin is sold in one go through at most two of the pools followed, so leaving a drained pool can cost more
than it would a patient seller; a full range is a little understated in thin 0.01% pools; one real wallet is never several.

## The exam (26 September to 26 December 2026)

Opened once, on 27 December 2026, by the owner's word. `exam-freeze.json` was pushed before any of its data was read: the five
finalists in full, the quote rule on, the pass rule word for word and how each word of it is read, the twins and their seeds, how
every wallet begins (fresh, on 26 September), and what may still change (faults only, reported before and after).

```
export SIM_PERIOD=exam SIM_EXAM=open SIM_DATA=/some/dir NODE_USE_ENV_PROXY=1     # SIM_PERIOD=dry (without SIM_EXAM): the rehearsal
node tools/sim/train.mjs discover &  node tools/sim/train.mjs collect --chain <chain> &      # as the training months
node tools/sim/train.mjs alive
OUT=/res/exam FREEZE=tools/sim/exam-freeze.json tools/sim/exam.sh <chain>                    # goes on where it stopped
node tools/sim/exam.mjs --main /res/exam/main --twins /res/exam/twins --norule /res/exam/norule --freeze tools/sim/exam-freeze.json
```

Found while collecting it, a fault of one node and not of the rules: from November 2026 on, a machine behind mainnet.base.org now and
then answers a question about an old block with a later block's value (1,214 of 800,086 pool states wrong, and up to a tenth of the
tick reads in the worst two days; the check of the books stopped the first run over it). `verify.mjs` puts every hourly read of Base
since 1 November to a second archive node and corrects it, and every later question about that time is asked twice (`agreed`). Before
and after the tick reads were corrected the finalists' results differ by cents. No training hour is affected (a sample of 41,097
pool states is identical at both nodes).

Not in the exam's world: on 21 October 2026 Aerodrome moved to new contracts (a new pool factory, voter and gauges), and from then on
about half of Base's sampled volume went through pools the simulator does not know. The frozen exam was left as it was.

## Changes after the freeze (all before any profit figure of the grid was looked at)

Faults found in one-month tests, put right:

26 Dec 2026: a range in a pool at an absurd price is counted at the market; swaps avoid pools holding less than ten times their
size; farm counters that ran up away from the price are guarded; one-tick ranges use the exact price; a range opened while the
week's farm payment was missing is staked when it comes; the scenarios on Aerodrome enter on the first day like the others.

Found when the best tenth of the first Ethereum training pass was replayed (before any profit of a switch or a group was looked
at): a full range was paid for spikes far outside the price, where its own liquidity would have thinned the fees to nothing (one
was booked eighty times its real fees). Such far fees now count only when the price could be expected there, in the books and in
the ranking. That understates a full range a little in thin 0.01% pools. Also: every amount asked of the quoter keeps its own
answer; a refusal inside a big batch is asked again alone; a correction follows the range, not its number.

Found when the best tenth of the first judged table was checked (so after that table was seen; nothing else was changed): the
Voter can kill an Aerodrome gauge. Who is staked there goes on being paid, but its contract refuses new stakes ("GK"). One killed
gauge had made four wallets rich, up to 29 times their money. `train.mjs alive` now reads, for every gauge and hour, whether it
takes stakes (33 were killed in the training months); nobody new is staked in a killed or an unread one. And an hour's coins are
never more than the week's rate gives.

**One rule was added, after the freeze and after a look at how wallets behaved in two training months (a rehearsal on Base, July
and August 2026; not at what they earned).** A wallet asks for a quote before it moves, as any bot does: a move whose swaps would lose over 3%
is not made, that pool is left alone for a week and the next one is asked an hour later; leaving for good still sells at whatever is paid (the rehearsal on two
Base months had wallets swapping into pools where the quoter gave half). A pool once found thin counts as thin at the hours nobody
asked about, until the chain is asked there too; refused swaps are asked as well. Blind twins and later starts use those answers
but are not asked about one by one; if anything they look a little too good.
Because it came late, every training table is also made without it (`--rule off`, `RULE=off` in `train.sh`), and a finalist that
needs the rule is named. No further rule changes before the results.

None of the frozen rules, limits or wallets changed (the fingerprint test).
