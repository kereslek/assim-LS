// What a wallet can work out about a pool from the hours it may see (every read goes through the View's clock).
// The score is the scanner's "Gem now" as far as the past allows: Yield now (45) and Thinness (25), rescaled to 100. Its
// other two parts, flow quality (traders, markout) and staying power (the liquidity map 10-30 days back), and its safety
// checks (contract source, sell test) are not in the hourly reads and are left out, never guessed.
import { suggestRange, netApr, swapCostPerRerange } from '../../lib/economics.mjs';
import { median } from '../../lib/gem.mjs';
import { GAS } from './engine.mjs';
import { HOLD } from './hold.mjs';

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export { HOLD } from './hold.mjs';
export const CLASS = Object.freeze({ estAgeD: 180, estFdv: 50e6, smallAgeD: 14, poolAgeD: 7, minTvl: 100_000, offMarket: 0.02 });

// The pair's class from what was known at hour h: both sides dollars, the same coin in two wrappers, two big coins, one
// coin with half a year and $50m behind it, or anything smaller.
export function classOf(view, p, h) {
  const k0 = view.coins[p.c0].kind, k1 = view.coins[p.c1].kind;
  if (k0 && k1) return k0 !== k1 ? 'major' : k0 === 'usd' ? 'stable' : 'peg';
  const c = k0 ? p.c1 : p.c0, age = view.coinAge(c, h), fdv = view.fdv(c, h);
  if (age == null || !(fdv > 0)) return null;
  if (age >= CLASS.estAgeD && fdv >= CLASS.estFdv) return 'est';
  return age >= CLASS.smallAgeD ? 'small' : null;
}
// Dollars one unit of liquidity takes over ±r (log price) around the price; full range when r is null.
export function unitUsd(p, sp, r, u0, u1) {
  const g = r == null ? 1 : 1 - Math.exp(-r / 2);
  return ((g / sp) / 10 ** p.d0) * u0 + ((g * sp) / 10 ** p.d1) * u1;
}

export class Features {
  constructor({ farm = false } = {}) { this.farm = farm; this.memo = new Map(); this.at = -1; }
  // null: not visible, not read, or not enough history; never a guess
  get(view, i) {
    const q = view.last; if (q !== this.at) { this.memo.clear(); this.at = q; }
    if (this.memo.has(i)) return this.memo.get(i);
    const f = this.make(view, i, q); this.memo.set(i, f); return f;
  }
  make(view, i, q) {
    const p = view.pools[i]; if (p.c0 === p.c1 || !view.pool('seen', i, q) || !view.pool('ok', i, q)) return null;
    const N = (b) => view.pool('cumN', i, q) - (q - b >= 0 ? view.pool('cumN', i, q - b) : 0);
    const back = Math.min(336, q), n = N(back); if (N(48) < 44 || n < 0.9 * back) return null;
    const sigma = Math.sqrt(((view.pool('cumR2', i, q) - view.pool('cumR2', i, q - back)) / n) * 24);
    const sp = view.pool('sp', i, q), L = view.pool('L', i, q), u0 = view.usd(p.c0, q), u1 = view.usd(p.c1, q);
    const s0 = view.usdSrc(p.c0, q), s1 = view.usdSrc(p.c1, q);
    if (!(sp > 0) || !(L > 0) || !(u0 > 0) || !(u1 > 0) || [s0, s1].some((x) => x !== 1 && x !== 2)) return null;
    const Ls = []; for (let b = 0; b < 24; b++) { const x = view.pool('L', i, q - b); if (x > 0) Ls.push(x); }
    // each day's fees per unit of liquidity, newest first, for the four widths; a day with over 4 unread hours is unknown
    const w = [0, 1, 2, 3].map((j) => {
      const days = [];
      for (let d = 0; d < 14 && q - 24 * (d + 1) >= 0; d++) { const n = view.feeHours(i, q - 24 * d) - view.feeHours(i, q - 24 * (d + 1)); days.push(n >= 20 ? ((view.fees(j, i, q - 24 * d) - view.fees(j, i, q - 24 * (d + 1))) * 24) / n : null); }
      const week = days.slice(0, 7).filter((x) => x != null);
      return { days: days.filter((x) => x != null), f24: days[0] ?? null, f7: week.length >= 6 ? week.reduce((a, b) => a + b, 0) / week.length : null };
    });
    if (w[1].f24 == null) return null;
    const dev = Math.log((sp * sp * 10 ** (p.d0 - p.d1) * u1) / u0);
    return { i, p, q, sigma, sp, L, Lmed: median(Ls), u0, u1, dev, tvl: view.pool('tvl', i, q), age: view.poolAge(i, q), cls: classOf(view, p, q), w, farm: this.farm ? view.farm(i, q) : null, fee: view.fee(i, q), r: suggestRange(sigma, HOLD[view.chain]), hold: HOLD[view.chain] };
  }
}
export const gasUsdOf = (view, p, units = null) => { const q = view.last, w = view.gasWei(q), k = p.dex === 'pancakeswap' ? 'pcs' : p.v, u = units ?? GAS.close[k] + GAS.swap + GAS.mint[k]; return ((u * w + (view.chain === 'base' ? 3 * (view.l1Wei(q) || 0) : 0)) / 1e18) * view.usd(view.eth, q); };

// The dollars a day `usd` would have made at ±r on a day the pool paid `day` dollars per unit of liquidity: the own
// liquidity dilutes it; the costs are the scanner's (LVR, re-centres and their swaps and gas).
// With a farm (a wallet that stakes) the farm coins of a day, at the rate and staked liquidity of now, are income too; staked
// on Aerodrome they are all the income there is.
export const rewardDay = (f, own) => (f.farm?.usd > 0 ? (f.farm.rate * 86400 * f.farm.usd * own) / (own + f.farm.staked) : 0);
export const noFees = (f) => !!f.farm && f.p.dex === 'aerodrome';
export function perDay(view, f, r, usd, day) {
  const v = unitUsd(f.p, f.sp, r, f.u0, f.u1), own = usd / v, L = Math.min(f.L, f.Lmed);
  const fees = (noFees(f) ? 0 : day * own * (L / (L + own))) + rewardDay(f, own);
  if (r == null) return { fees, net: fees - ((365 * f.sigma ** 2) / 8 / 365) * usd, own: own / (own + L), band: L * v };
  const n = netApr({ feeApr: (365 * fees) / usd, sigma: f.sigma, r, swapCost: swapCostPerRerange(f.fee), gasUsd: gasUsdOf(view, f.p), ticket: usd });
  return { fees, net: n ? (n.net * usd) / 365 : null, own: own / (own + L), band: L * v };
}

// What it costs to get `usd` into a pool's range or out of it again, as a wallet can guess it: half of it swapped through
// the pool at its fee and at the liquidity it shows.
export const wayIn = (f, usd) => { const x = usd / 2, i = ((x / f.u1) * 10 ** f.p.d1) / (f.sp * Math.min(f.L, f.Lmed)); return x * (f.fee + i); };

// f: the pool's features, W: its fees at the wallet's width (f.w[…]), r: the range, usd: the size
export const SCORES = Object.freeze({
  // the scanner's Gem now, its two parts that the past can give
  gem(view, f, W, r, usd) {
    const d = W.days.slice(0, 7).map((x) => (perDay(view, f, r, usd, x).net * 1000) / usd); if (d.length < 3) return null;
    const w = perDay(view, f, r, usd, W.f7 ?? W.f24), y = w.net <= 0 ? 0 : 45 * clamp(median(d) / ((0.5 * 1000) / 365));
    const thin = ((noFees(f) ? 0 : W.f24) + (f.farm?.staked > 0 ? rewardDay(f, 1) : 0)) / unitUsd(f.p, f.sp, r, f.u0, f.u1);
    return ((y + 25 * clamp(thin / 0.005)) / 70) * 100;
  },
  fees: (view, f, W, r, usd) => (W.f7 == null ? null : (perDay(view, f, r, usd, W.f7).fees * 1000) / usd), // realised fees per $1,000 a day, 7 days
  net: (view, f, W, r, usd) => (W.f7 == null ? null : (perDay(view, f, r, usd, W.f7).net * 1000) / usd), // the same less the expected costs
  steady(view, f, W, r, usd) { if (W.days.length < 10) return null; const d = W.days.map((x) => (perDay(view, f, r, usd, x).net * 1000) / usd).sort((a, b) => a - b); return d[Math.floor(d.length / 4)]; }, // the bad day that comes one day in four
  hot: (view, f, W, r, usd) => (perDay(view, f, r, usd, W.f24).net * 1000) / usd, // yesterday alone
});
