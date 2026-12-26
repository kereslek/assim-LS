// The rules of the contest, written down before any training result was looked at. Changing a line here after that commit means a
// new contest. (What was already known then: the pilot month of ten other wallets, README.)
import { createHash } from 'node:crypto';
import { makeGrid, SCENARIOS, PILOT10, FACTORS } from './grid.mjs';
import { DEFAULT } from './policies.mjs';
import { CLASS } from './features.mjs';
import { RULE } from './samples.mjs';
import { MONTHS } from './period.mjs';

export const PROTOCOL = Object.freeze({
  winning: 'most profit in dollars after all costs; wallets of different size are compared by profit per $1,000 started with; the largest fall is shown, never used',
  thirds: Object.freeze([['2025-12', '2026-01', '2026-02'], ['2026-03', '2026-04', '2026-05'], ['2026-06', '2026-07', '2026-08']]),
  // Judge switches, not wallets. Within each group (70 established, 30 small) and each third, every wallet's profit per $1,000 is
  // capped at the group's 10th and 90th percentile (one lucky coin must not decide a switch), then one least-squares fit gives
  // each value of each switch its own effect with all other switches held equal.
  clip: Object.freeze([0.1, 0.9]),
  keep: 'a value is kept when it is the best of its switch in at least two of the three thirds and over all three together; otherwise the switch stays at its default',
  default: Object.freeze({ chain: 'base', classes: ['major', 'est'], rank: 'net', width: 1, trigger: 'exit', n: 3, home: 'usdc', better: 1.5, compound: true, farm: 'sell', fine: false, usd: 25_000 }),
  defaultSmall: Object.freeze({ classes: ['small', 'est'], usd: 5000 }),
  finalists: Object.freeze([ // at most five, built like this and no other way
    'E: the established group\'s kept values, the rest at default, $25,000',
    'S: the small group\'s kept values, the rest at default, $5,000',
    'F: the farmed scenario with the most profit per $1,000 over training, if it beats its own unstaked or Uniswap twin in two of three thirds',
    'X: finalist E on the other chain (does the rule travel?)',
    'L: the single best grid wallet by the lower end of its 90% range: named the likely lucky one',
  ]),
  // The luck test counts every setting ever tried, the pilot's too: the best one's lead is compared with the best lead that many
  // settings without any edge would show (stats.mjs realityCheck, days redrawn in blocks of 5). Switch values: the same, over all of them.
  tested: 100 + SCENARIOS.length + PILOT10.length,
  twins: 20, // blind twins per wallet: the same rules, pools at random
  later: Object.freeze([2, 8, 16]), // the same wallet begun so many hours later
  exam: 'opened once, all finalists together, with their blind twins and the baselines; a finalist passes if it beats holding ETH and its blind twins\' median, with p < 0.05 in the reality check over the finalists; nothing is changed afterwards',
  known: 'known beforehand from the exam months and used for nothing here: PancakeSwap\'s farms on Base stopped paying CAKE about mid-November 2026, its cut of the fees fell to about 12% at that time, and Base moved to 0.2-second blocks on 5 November 2026',
});
// The frozen grid: a fingerprint of every wallet, scenario, default and limit that the results depend on (sim.test.mjs holds it).
export const fingerprint = () => createHash('sha256').update(JSON.stringify([makeGrid(), SCENARIOS, FACTORS, DEFAULT, CLASS, RULE, MONTHS, PROTOCOL])).digest('hex').slice(0, 16);
