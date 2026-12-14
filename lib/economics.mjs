// LP economics at a given ticket: LVR, re-range costs, dilution-aware fee APR, net APR.
// sigma = daily log volatility of the pair's own price; r = range half-width in log terms.
// Every function returns null when an input is missing: missing is never zero.

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// Concentration of a ±r range versus full range.
export const concentration = (r) => 1 / (1 - Math.exp(-r / 2));

// LVR per year while in range (textbook form; cautious for high fee tiers and fast chains).
export const lvrApr = (sigma, r) => (isNum(sigma) && isNum(r) && r > 0 ? ((365 * sigma * sigma) / 8) * concentration(r) : null);

// Expected re-ranges per year when the position is re-centred on every exit (driftless price).
export const rerangesPerYear = (sigma, r) => (isNum(sigma) && isNum(r) && r > 0 ? (365 * sigma * sigma) / (r * r) : null);

// Range half-width so that a re-range is expected about every minDays, rounded to whole percent.
// A pair that did not move at all (sigma 0, a perfect peg) still gets the 1% minimum, not a blank.
export const suggestRange = (sigma, minDays) =>
  isNum(sigma) && sigma >= 0 ? Math.max(0.01, Math.round(sigma * Math.sqrt(minDays) * 100) / 100) : null;

// Swap cost of one re-centre, as a share of the position: half the position swapped through the route, paying its
// pool's fee plus about 0.05% price impact. The route (routeTiers): the cheapest pool of the same pair on the same chain
// that has real liquidity, else the pool's own tier. (Before the APR audit of 14 Dec 2026 the route was min(tier, 0.3%),
// a cheaper pool assumed to exist: ETH/LCX and WETH/SURPLUS trade only in 1%+ pools, so their re-centres cost about 3×
// what was counted.) routeTier: that route's tier (null: none known, the pool's own); a route dearer than the pool's own
// is never taken.
export const swapCostPerRerange = (feeTier, routeTier = null) => {
  if (!isNum(feeTier) || feeTier < 0) return null;
  const t = isNum(routeTier) && routeTier >= 0 && routeTier < feeTier ? routeTier : feeTier;
  return 0.5 * (t + 0.0005);
};

// What counts as real liquidity for a re-centre's route: at least ROUTE.in9PerTicket tickets' worth of value within ±9%
// of the price (a re-centre swaps about half a ticket: at 50 tickets that is 1% of the band, the 0.05% impact above).
export const ROUTE = Object.freeze({ in9PerTicket: 50 });

// The route each pool's re-centre swaps through: Map(id → fee tier) = the lowest tier among the pools that share its key
// (the pair on its chain) and are liquid, or its own tier when none is lower. pools: [{ id, key, tier, liquid }]; a pool
// without a tier maps to null (its swap cost is unknown, never assumed).
export function routeTiers(pools) {
  const best = new Map(), out = new Map();
  for (const p of pools || []) {
    if (!p || p.liquid !== true || !isNum(p.tier) || p.tier < 0 || p.key == null) continue;
    if (!best.has(p.key) || p.tier < best.get(p.key)) best.set(p.key, p.tier);
  }
  for (const p of pools || []) {
    if (!p) continue;
    const b = best.get(p.key);
    out.set(p.id, !isNum(p.tier) ? null : b != null && b < p.tier ? b : p.tier);
  }
  return out;
}

// Fee APR at your ticket. feesPerDay = LP fees the pool pays per day to liquidity in your range;
// bandValue = value already in that range. You earn feesPerDay * ticket / (bandValue + ticket).
export function feeAprAtTicket({ feesPerDay, bandValue, ticket }) {
  if (![feesPerDay, bandValue, ticket].every(isNum) || ticket <= 0) return null;
  return (365 * feesPerDay) / (bandValue + ticket);
}

// An empty gap: almost nothing at the price and almost no fees. Its value is the flow you would
// attract, which needs a capture estimate (pair volume elsewhere) and a small live test.
export const isEmptyGap = ({ bandValue, feesPerDay, ticket }) =>
  isNum(bandValue) && isNum(feesPerDay) && isNum(ticket) && bandValue < ticket / 10 && feesPerDay * 365 < 0.05 * ticket;

export function netApr({ feeApr, sigma, r, swapCost, gasUsd, ticket }) {
  if (![feeApr, sigma, r, swapCost, gasUsd, ticket].every(isNum) || ticket <= 0) return null;
  const lvr = lvrApr(sigma, r), n = rerangesPerYear(sigma, r);
  if (lvr == null || n == null) return null;
  const swaps = n * swapCost, gas = (n * gasUsd) / ticket;
  return { feeApr, lvr, swaps, gas, net: feeApr - lvr - swaps - gas, edge: feeApr / lvr, rerangeDays: 365 / n };
}
