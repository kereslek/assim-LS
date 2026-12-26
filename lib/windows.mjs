// Time-window metrics (docs/DATA.md "Window") for one pool, from its snapshot rows (lib/snapshots.mjs)
// plus the current state and the pool's settings. Pure: no I/O, no clock (now = the current state's t).
//
// Fees come from the pools' own fee-growth counters:
//   - pool LP fees = Σ over snapshot intervals of Δfg × L of that interval (L = the harmonic mean of the
//     interval's two ends: exact when the liquidity changes once, mid-interval, at a steady fee rate);
//     volume = LP fees ÷ the LP fee rate (fee tier × the LPs' share after the protocol's cut), per token;
//     protocol fees = volume × fee tier − LP fees.
//   - fee APR at the ticket S (26 Dec 2026, lib/ownfees.mjs) = what a position of S over ±r, re-centred on every exit, earned over
//     the window by the pool's own fee counters (fees per unit of liquidity, no liquidity figure in them), its own liquidity
//     sharing each day's fees, fees no swap paid left out. The figure before it, 365·F / (V + S), stays as feeAprMap: F = the
//     pool's LP fees per day over the window, V = the value already inside ±r on today's map (without one, the active
//     liquidity's value over ±r). It is right only where the liquidity is even over ±r and was all window what it is now;
//     mapGap says where the two are 2× or more apart. (A first version diluted in liquidity units against the active liquidity
//     at the current tick: a stable pool whose LPs sit in the ticks next to the price read 69% instead of 1%. The counters hold
//     no such figure: they grew by what each swap paid per unit of the liquidity it met.)
//   - Δfg wraps at 2^256: the counters are uint256 and overflow by design.
//   - exact in place of the counters wherever the swaps were read: each settled UTC day (pool.exact) and, after the last
//     of them, the last 24 hours' swap replay (pool.replay); the counters fill only what neither covers, and only where
//     something proves them (PROOF below, 25 Dec 2026): a settled day whose counters disagree with the day's proven volume
//     × the LP fee takes that figure; a window resting on days nothing proves gives no fees (null), never a stretched number.
//   - volume = the swaps' own input amounts wherever the swaps were read; fees ÷ the LP fee rate only on the counters' days.
//     The part of the LP fees no swap paid (flash loans, donations) stays in the fees and is tagged (Window oneOff).
//   - every fee amount in USD at the market's price of its own day, not today's (DAYPX below; the owner's "Use day prices",
//     20 Dec 2026): a settled day at its UTC close, a counters interval at its end, a replay swap at its own moment; today's
//     price only where the market has none within 3 days (counted: priceSrc). The denominators stay at today's value.
// σ (daily) from hourly log returns in every window (SIGMA below; the APR audit of 14 Dec 2026: the 30-day window read
// daily closes, the 7-day one hourly returns, so the two were not comparable and the daily closes missed the intraday
// swings whose fees still counted), the MARKET's hours first (15 Dec 2026: a thin pool's own price bounces inside its
// fee band), the pool's own gated hours where the market has none: σ² = Σ r² / Σ Δt in days, so a missed hour only makes
// the next return longer; the daily closes only when a window has too few hourly returns (sigBasis '1h' | '1h-pool' |
// '1d'). Then r = σ√holdDays
// (economics.suggestRange), LVR = 365σ²/8 · 1/(1 − e^(−r/2)), re-ranges N = 365σ²/r², swap cost N × cost per re-range
// (through the pair's cheapest liquid pool, economics.routeTiers), gas N × gas ÷ ticket, net, edge = fee APR ÷ LVR.
//
// Young pools: days = what the rows cover, partial = more than one step short of the window; under a
// day of data the window is null. Missing is never zero: any field whose inputs are missing is null,
// and an unread row is skipped (the counters are cumulative, so the next read row bridges the gap).
import { valueInRange, ticksForLog } from './v3math.mjs';
import { suggestRange, lvrApr, rerangesPerYear, swapCostPerRerange } from './economics.mjs';
import { bandStats, wallSigma } from './shape.mjs';
import { gemNow, median, persistenceScore } from './gem.mjs';
import { OWN, OWN_PARTS, ownSpans, ownOver, readKnown } from './ownfees.mjs';
import { lensStranded, lensFreshPool, lensAfterMove, toxicFilter, lensCexLed, lensRetail, DEFAULTS as LENS } from './lenses.mjs';
import { HOUR, DAY, TIERS, tierFor, rowsIn } from './snapshots.mjs';

const LN_BASE = Math.log(1.0001);
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const pos = (x) => isNum(x) && x > 0;
const sig = (x, n) => (isNum(x) ? Number(x.toPrecision(n)) : null);

export const DEFAULT_WINDOWS = Object.freeze(['24h', '7d', '30d']);
// The shortest span a gem's yield reads: a shorter window (24h) takes the 7-day window's yield.
export const YIELD_MS = 7 * DAY;

// '24h' → ms, '7d' → ms; anything else → null.
export function windowMs(w) {
  const m = /^(\d{1,3})([hd])$/.exec(String(w));
  return m && Number(m[1]) > 0 ? Number(m[1]) * (m[2] === 'h' ? HOUR : DAY) : null;
}

export const deltaFg = (a, b) => BigInt.asUintN(256, b - a);

// What the window maths reads: 7 days of the hourly tier and 30 of the daily one, each plus one step,
// exactly what the store kept when these windows were built, and a window longer than 7 days also the hourly rows
// inside its own span, for σ (SIGMA: today the 14 days the hourly tier keeps). The store keeps 14 and 90 days for
// history.json's charts; the 24h and 7d windows never see the older rows (a configured window longer than 30 days reads
// its own span of daily rows).
export const READS = Object.freeze({ h: 7 * DAY, d: 30 * DAY });

// The building blocks the window maths is made of. Tests swap one for a faulty copy to show the checks
// catch it (a planted fault); production always uses these.
export const PARTS = Object.freeze({
  deltaFg,
  // one interval's liquidity from its two ends
  intervalL: (a, b) => (a > 0n && b > 0n ? (2n * a * b) / (a + b) : a > b ? a : b),
  // pool LP fees of one interval, raw units per token: Δfg × L
  poolRaw: (d0, d1, L) => [(d0 * L) >> 128n, (d1 * L) >> 128n],
  // the position's own fees (lib/ownfees.mjs)
  ...OWN_PARTS,
  // true: the fee APR, the daily record and the thinness by today's map, as before 26 Dec 2026 (the before in a before and after)
  byMap: () => false,
  // the share of the in-range fees a ticket S keeps next to the value V already in range (feeAprMap)
  dilution: (V, S) => S / (V + S),
  // how the gem reads the typical day from the daily nets
  typical: median,
  // the days of the daily record the gem's typical day (and the top-3 share) read: the window's own (1, 7, 30)
  span: (W) => Math.max(1, Math.round(W / DAY)),
  // the hourly rows σ reads: those inside the window
  hourRows: (series, from, to) => rowsIn(series, 'h', from, to),
  // the settled days whose fees the swaps gave (pool.exact: Map(UTC day ms → [a0, a1] raw), lib/exactfees.mjs windowDays)
  exactDays: (pool) => (pool?.exact instanceof Map ? pool.exact : new Map()),
  // the volume and the one-off fees of those days (pool.exactVol, pool.oneOff: Map(UTC day ms → [a0, a1] raw), lib/exactfees.mjs
  // windowExtras); absent, the volume is worked out from the fees and nothing is tagged
  exactVol: (pool) => (pool?.exactVol instanceof Map ? pool.exactVol : new Map()),
  oneOff: (pool) => (pool?.oneOff instanceof Map ? pool.oneOff : new Map()),
  // the settled days' volume by an outside source (pool.volumes: Map(UTC day ms → USD)), once proven on the pool's own
  // swap-read days (provenVolumes, PROOF)
  volumes: (pool) => (pool?.volumes instanceof Map ? pool.volumes : new Map()),
  proven: (volumes, exactUsd, rate) => provenVolumes(volumes, exactUsd, rate),
  // whether a day's counters agree with its proven figure
  agrees: (a, b) => Math.abs(a - b) < PROOF.minUsd || (b > 0 && a > 0 && Math.abs(a / b - 1) <= PROOF.band),
  // whether a day's counters can stand with nothing to prove them: the liquidity held still (countersOver sway) and this
  // pool's counters do not misread its own swap-read days (record: their counters ÷ swaps ratios)
  steady: (c) => c.sway <= PROOF.sway[c.fine ? 'fine' : 'daily'],
  goodRecord: (ratios) => ratios.length < PROOF.minDays || ratios.filter((x) => Math.abs(x - 1) <= PROOF.recordBand).length >= PROOF.share * ratios.length,
  // where a window's fees start: its own start, or its first row where that is later
  feesFrom: (row, start) => Math.max(row, start),
  // whether a window rests on too much nothing proves: its days (of W ms) or its share of the fees
  unproven: (days, usd, total, W) => W >= YIELD_MS && (days > (PROOF.maxDays * W) / DAY || (total > 0 && usd > PROOF.maxFees * total)),
  // the rows the window maths reads (above)
  view: (series, now, W) => ({ h: rowsIn(series, 'h', now - Math.max(READS.h, W) - HOUR), d: rowsIn(series, 'd', now - Math.max(READS.d, W) - DAY) }),
  // whether a row's price may count in σ (SIGMA): within the band of the market's at its moment, or nothing to judge by
  onMarket: (p, k, market, band = SIGMA.band) => {
    if (!k || !Array.isArray(market) || !market.length) return true;
    const lp = logPrice(p), m = marketAt(market, p.t);
    if (!isNum(lp)) return false;
    if (!(m > 0)) return true;
    return Math.abs((Math.exp(lp) * 10 ** (k.d0 - k.d1)) / m - 1) <= band;
  },
  // the market's hourly points σ reads first (pool.marketH: [{ t, px }], token1 per token0, an aggregator's prices)
  marketHours: (pool) => (Array.isArray(pool?.marketH) ? pool.marketH : []),
  // how σ's two lags combine into a day's variance (hourVariance: the two-scale difference, free of the prices' own noise)
  hourVariance: (x) => hourVariance(x),
  // the last 24 hours' swap replay (pool.replay: { from, to, swaps: [{ t, raw: [a0, a1] }] }, lib/exactfees.mjs replayOf)
  replay: (pool) => (pool?.replay && isNum(pool.replay.from) && isNum(pool.replay.to) && Array.isArray(pool.replay.swaps) ? pool.replay : null),
  // day prices (DAYPX): the two tokens' market USD paths (pool.usdHist: [token0, token1], each [{ t (ms), px (USD) }]
  // ascending or null; lib/history.mjs usdPath), or null (today's prices for every fee, as before 20 Dec 2026)
  usdHist: (pool) => (Array.isArray(pool?.usdHist) && pool.usdHist.length === 2 ? pool.usdHist : null),
  // the moment a fee amount is valued at: its period's end (a settled UTC day's close, a counters interval's end row); a
  // replay swap is valued at its own moment
  priceAt: (from, to) => to,
  // each token's market USD at moment t from its path (DAYPX: no point near enough → null); never the pool's own price
  dayUsd: (hist, t) => hist.map((path) => (Array.isArray(path) && path.length ? marketAt(path, t, DAYPX) : null)),
  // the price a fee amount is valued at: the market's that day, else today's (counted: Window priceSrc t); never 0
  orToday: (m, today) => (pos(m) ? m : today),
});

// Day prices (the owner's "Use day prices", 20 Dec 2026). Every fee amount a window turns into USD (the settled UTC days the
// swaps gave, the counters' intervals, the last 24 hours' swap replay, the daily record the gem, SPIKY and the top-3 figures
// read) is valued at the MARKET's USD price of each token at the moment it was earned, not today's: the close of its UTC day
// (the price at d + 1 day), a counters interval's end, a replay swap's own moment (the market's hourly points). Why: a token
// that fell over the window read its earlier days' fees at today's lower price (a thin 1% v4 pool: 30d LP fees $149 a day against
// $183 at each swap's own price, the APR probe of 20 Dec 2026). The market: the tokens' own USD prices from the aggregator
// (lib/history.mjs usdPath: DefiLlama's hourly points, its daily history where they leave a stretch), never the pool's own
// price (rule 12). A moment's price: log-linear between the path's points either side when at most gapMs apart, else the
// nearest within nearMs (lib/windows.mjs marketAt); with none (or no path for the token) today's price stands for that
// amount and its days are counted (Window priceSrc t), never 0 and never null where today's price exists. A token with no
// today's price stays unpriced as before. Denominators stay at today's value: fee APR = the fees at their own days' prices ÷
// today's capital (V + S), as every fee APR is quoted; LVR, the re-range costs and gas are rates of today's capital too.
export const DAYPX = Object.freeze({ gapMs: 2 * DAY, nearMs: 3 * DAY });

// What proves a counters' day (round 2 of the APR check, 25 Dec 2026). The counters give fees per unit of liquidity; the fees
// are Δ × ONE liquidity figure an interval. Where the liquidity at the price moved between the rows (a large LP in and out, or
// the price stepping between ticks that hold very different amounts: a 0.01% stable pool), that figure is not the one the
// swaps met, and the day can read many times its fees even with both ends equal: DAI/USDT 0.01% read 29× over 30 days. Only
// about 70% of 187 such days were within 10% of the day's own volume × the LP fee; of 4,348 swap-read days all were. So:
//   1. a settled day held from the swaps counts as it is (pool.exact); the part-day at the window's start too, when the
//      counters disagree with it: the part of it those hours earned, by the counters' own shape of the day.
//   2. else the day's volume from the outside source × the LP fee (pool.volumes), once PROVEN on this pool: over at least
//      minDays of its own swap-read days the median within `band` of the swaps' fees and at least `share` of them within it;
//      with fewer (a pool just met), minAll or more and every one within it (provenVolumes; a fixed fee only: on 25 Dec 2026
//      it held on 165 of the 166 pools with minDays to compare). Counters within `band` of it stand; counters that are not give way to it ('g').
//      It cannot see fees no swap paid: a donation on such a day counts once the day's swaps are read.
//   3. else the counters stand where the liquidity held still: `sway` = the day's fees with each interval's highest liquidity
//      of the rows around it ÷ with the lowest, at most PROOF.sway: 3 over hourly rows (25 Dec 2026, on 4,484 swap-read
//      days: at 2 to 3, 85% of them within 25% of the swaps; past it 38%), 2 over daily ones (77%; past it 53%); and never in a pool whose counters misread its own
//      swap-read days (of minDays or more, under `share` within recordBand; days of hourly rows and of daily rows apart): rows that always meet the price in the same deep
//      tick look steady and are still many times off.
//   4. else nothing proves the day ('u'). It still counts in a window that rests mostly on proven days; a 7-day or longer
//      window with more than maxDays of its days, or maxFees of its fees, from such days has no fees at all (null: "—").
//   minUsd: two figures within this are the same (cents on a dead pool).
export const PROOF = Object.freeze({ band: 0.1, minDays: 5, minAll: 2, share: 0.8, minUsd: 1, sway: Object.freeze({ fine: 3, daily: 2 }), recordBand: 0.25, maxDays: 0.15, maxFees: 0.25 });

// The outside source's settled days as LP fees, or null when nothing shows they are this pool's: volumes Map(day → USD),
// exactUsd Map(day → USD of LP fees from the swaps), rate = the LP fee (fraction) → Map(day → { usd, vol }).
export function provenVolumes(volumes, exactUsd, rate) {
  if (!(volumes?.size > 0) || !pos(rate)) return null;
  const xs = [];
  for (const [d, u] of exactUsd || []) { const v = volumes.get(d); if (isNum(v) && isNum(u) && Math.max(v * rate, u) >= PROOF.minUsd) xs.push(u > 0 && v > 0 ? (v * rate) / u : 0); }
  const n = xs.length, ok = xs.filter((x) => Math.abs(x - 1) <= PROOF.band).length;
  if (n < PROOF.minAll || (n < PROOF.minDays ? ok < n : Math.abs(median(xs) - 1) > PROOF.band || ok < PROOF.share * n)) return null;
  return new Map([...volumes].filter(([, v]) => isNum(v) && v >= 0).map(([d, v]) => [d, { usd: v * rate, vol: v }]));
}

// Fee rows (ascending) → the counters' intervals: [{ a, b (ms), r: [raw0, raw1] at the interval's own liquidity, lo, hi: the
// lowest and highest liquidity of the rows around it (its two ends and one more each side) ÷ that liquidity }].
export function counterSpans(rows, parts) {
  const out = [], n = (x) => Number(x);
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i], L = parts.intervalL(a.L, b.L), r = parts.poolRaw(parts.deltaFg(a.fg0, b.fg0), parts.deltaFg(a.fg1, b.fg1), L);
    const near = [rows[i - 2], a, b, rows[i + 1]].filter(Boolean).map((x) => n(x.L)), l = n(L);
    out.push({ a: a.t, b: b.t, r: [n(r[0]), n(r[1])], lo: l > 0 ? Math.min(...near) / l : 1, hi: l > 0 ? Math.max(...near) / l : 1 });
  }
  return out;
}
// The counters over [from, to]: { raw: [a0, a1], ms: the time they cover, fine: read from 12 rows or more (the hourly ones),
// sway (PROOF step 3; 1 with nothing earned) }.
export function countersOver(spans, from, to) {
  const raw = [0, 0];
  let ms = 0, lo = 0, hi = 0, n = 0;
  for (const s of spans) {
    const o = Math.min(s.b, to) - Math.max(s.a, from);
    if (!(o > 0)) continue;
    const f = o / (s.b - s.a), w = (s.r[0] + s.r[1]) * f; // the two tokens swing together: their sum weighs the interval
    raw[0] += s.r[0] * f; raw[1] += s.r[1] * f; ms += o; lo += w * s.lo; hi += w * s.hi; n++;
  }
  return { raw, ms, fine: n >= 12, sway: hi === 0 ? 1 : lo > 0 ? hi / lo : Infinity };
}

// The market each day for one pool (book: lib/sanity.mjs marketBook; P: the pool as it takes it; usdHist: the two tokens' own
// USD paths, lib/history.mjs usdPath): each token's price from the book, and where the book has none that day the token's own
// path at the day's end (25 Dec 2026: the book knows a token only as the base token of some pool's candles, which USDT almost
// never is, so no USDT pair had a reference and its older swap-read days were left to the counters). Never the pool's price.
// → { px(t) → token1 per token0 or null, usd(t) → [u0, u1] or null }.
export function dayMarket(book, P, usdHist = null) {
  const usd = (t) => {
    const u = book.usdEach(P, t).map((x, i) => (pos(x) ? x : Array.isArray(usdHist?.[i]) && usdHist[i].length ? marketAt(usdHist[i], t + DAY, DAYPX) : null));
    return u.every(pos) ? u : null;
  };
  return { usd, px: (t) => { const u = usd(t); return u ? u[0] / u[1] : null; } };
}

// σ's sampling. The APR audit of 14 Dec 2026 moved every window to hourly returns; its follow-up (15 Dec 2026) found the
// hourly returns of a thin, high-fee pool's OWN price 1.3-1.7× the daily closes' σ: the price bounces inside the
// arbitrage band (± the fee) every hour and comes back, and that bounce is no price risk. LVR is about the external price
// process, so σ reads the market's hourly prices first:
//   1. '1h'      hourly log returns of the market's price (pool.marketH: the two tokens' USD prices from an aggregator,
//                lib/history.mjs hourlyHistory), each return between two market points at most mktGapMs apart;
//   2.           a stretch the market leaves (a gap over mktGapMs, or its end before the window's) is filled from the pool's
//                own hourly rows inside it, each within `band` of the market's at its moment (pool.market, else marketH;
//                an hour with nothing to judge it by counts, as the daily closes always have; an off-market hour is left out
//                and the next return bridges it). A pool return that overlaps a market return is never counted twice;
//                '1h-pool' when the pool's hours carry more of the days than the market's;
//   3. '1d'      the pool's daily closes, gated the same way, when the hours are too few: under minHourly returns, or
//                spanning under `cover` of the window's covered days or of the hourly tier's span, the shorter.
// The probe of 15 Dec 2026 found the aggregator's own hourly prices of a thin token as jittery as the pool (8.8% a day
// from DefiLlama's hourly points, 4.7% from its daily ones), so the hours are read free of any price's own noise: returns one
// hour and lagH hours apart from the same points, E[r²] = σ²·Δt + 2ω² at both, σ² from their difference (sigmaHours,
// hourVariance; the two-scale estimator). A return dropped whole (both r² and Δt) leaves the estimate unbiased.
//   gapMs: two market points further apart than this are not interpolated (the gate); nearMs: the nearest point counts
//   within this; mktGapMs: the longest market return σ reads; lagH, lagTolMs: the long lag and how near a point must be;
//   minLagPairs, minTwoScale: long-lag pairs needed for the long lag at all, and for the difference (hourVariance).
export const SIGMA = Object.freeze({ band: 0.1, minHourly: 12, minDaily: 5, cover: 0.5, gapMs: 2 * DAY, nearMs: 12 * HOUR, mktGapMs: 3 * HOUR, lagH: 6, lagTolMs: 20 * 60e3, minLagPairs: 6, minTwoScale: 48 });

// σ from hourly prices (SIGMA steps 1 and 2): market points [{ t, px }] in [from, to] first, then the pool's own rows (the
// window's choice, as given; keep() gates each) in the stretches the market leaves. Two sets of returns from the same points:
// one hour apart (consecutive points; the market's at most mktGapMs apart; a pool return that overlaps a market return is
// left out) and lagH hours apart (± tolMs; a pool pair only where the market has no point near either end). With a price
// that is the true one plus noise of its own (the band bounce, an aggregator's jitter), E[r²] = σ²·Δt + 2ω² at every lag,
// so the two lags give σ² = (ȳ_lag − ȳ_1h) ÷ (Δt̄_lag − Δt̄_1h) (combine: parts.hourVariance), free of the noise.
// → { sigma, n (hourly returns), days (their Δt), marketDays, poolDays, basis: '1h'|'1h-pool', lagPairs, plain (σ from the
// hourly returns alone) } or null below minReturns hourly returns or minDays days.
export function sigmaHours({ market = [], rows = [], keep = null, from = -Infinity, to = Infinity, minReturns = SIGMA.minHourly, minDays = 0, mktGapMs = SIGMA.mktGapMs, lagH = SIGMA.lagH, tolMs = SIGMA.lagTolMs, combine = hourVariance } = {}) {
  const m = market.filter((x) => x && isNum(x.t) && isNum(x.px) && x.px > 0 && x.t >= from && x.t <= to).map((x) => ({ t: x.t, lp: Math.log(x.px) })).sort((a, b) => a.t - b.t);
  const pts = rows.filter(priceRead).filter((p) => isNum(p.t)).filter((p) => !keep || keep(p)) // the rows the window chose
    .map((p) => ({ t: p.t, lp: logPrice(p) })).filter((p) => isNum(p.lp)).sort((a, b) => a.t - b.t);
  const one = { y: 0, d: 0, n: 0 }, lag = { y: 0, d: 0, n: 0 };
  let mDays = 0, pDays = 0;
  const add = (o, a, b) => { const r = b.lp - a.lp; o.y += r * r; o.d += (b.t - a.t) / DAY; o.n++; };
  const cov = []; // the market's hourly returns' spans, ascending
  for (let i = 1; i < m.length; i++) {
    const dt = m[i].t - m[i - 1].t;
    if (!(dt > 0) || dt > mktGapMs) continue;
    add(one, m[i - 1], m[i]); mDays += dt / DAY;
    cov.push([m[i - 1].t, m[i].t]);
  }
  let j = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1].t, b = pts[i].t;
    if (!(b > a)) continue;
    while (j < cov.length && cov[j][1] <= a) j++;
    if (j < cov.length && cov[j][0] < b) continue; // a market return covers part of it
    add(one, pts[i - 1], pts[i]); pDays += (b - a) / DAY;
  }
  // the pairs lagH hours apart: the point nearest t + lagH within tolMs
  const L = lagH * HOUR;
  const nearest = (arr, t) => { let lo = 0, hi = arr.length - 1; while (lo < hi) { const k = (lo + hi) >> 1; if (arr[k].t < t) lo = k + 1; else hi = k; } const c = [arr[lo], arr[lo - 1]].filter(Boolean).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t))[0]; return c && Math.abs(c.t - t) <= tolMs ? c : null; };
  if (L > HOUR) {
    for (const a of m) { const b = nearest(m, a.t + L); if (b && b.t > a.t) add(lag, a, b); }
    if (pts.length) for (const a of pts) { const b = nearest(pts, a.t + L); if (b && b.t > a.t && !(m.length && nearest(m, a.t) && nearest(m, b.t))) add(lag, a, b); }
  }
  if (!(one.n >= minReturns && one.d > 0 && one.d >= minDays)) return null;
  const v = combine({ y1: one.y / one.n, d1: one.d / one.n, n1: one.n, yK: lag.n ? lag.y / lag.n : null, dK: lag.n ? lag.d / lag.n : null, nK: lag.n });
  if (!(isNum(v) && v >= 0)) return null;
  return { sigma: Math.sqrt(v), n: one.n, days: one.d, marketDays: mDays, poolDays: pDays, basis: mDays >= pDays ? '1h' : '1h-pool', lagPairs: lag.n, plain: Math.sqrt(one.y / one.d) };
}

// The per-day variance from the two lags (sigmaHours): the two-scale difference over at least SIGMA.minTwoScale pairs at the
// long lag (two days of them); a difference at or below zero takes the long lag's own ȳ ÷ Δt̄. A short window (the 24h one:
// about 19 pairs) takes ȳ ÷ Δt̄ at the long lag outright: the difference of two small samples swings too far (a made-up
// pool read 0.2× to 1.1× its σ), while the long lag alone keeps a sixth of the hourly returns' noise (never below the truth
// on average). Under SIGMA.minLagPairs long-lag pairs: the hourly returns alone.
export function hourVariance({ y1, d1, yK, dK, nK }) {
  if (!(nK >= SIGMA.minLagPairs) || !(dK > d1)) return d1 > 0 ? y1 / d1 : null;
  if (!(nK >= SIGMA.minTwoScale)) return yK / dK;
  const v = (yK - y1) / (dK - d1);
  return v > 0 ? v : yK / dK;
}

// The market's token1 per token0 (human units) at t, from [{ t (ms), px }] ascending: log-linear between the points either
// side of t when they are at most gapMs apart, else the nearest one within nearMs; null when there is none.
export function marketAt(market, t, { gapMs = SIGMA.gapMs, nearMs = SIGMA.nearMs } = {}) {
  if (!Array.isArray(market) || !market.length || !isNum(t)) return null;
  let lo = 0, hi = market.length - 1;
  if (market[0].t > t) hi = -1;
  else while (lo < hi) { const m = (lo + hi + 1) >> 1; if (market[m].t <= t) lo = m; else hi = m - 1; }
  const a = hi >= 0 ? market[hi] : null, b = market[hi + 1] ?? null;
  const ok = (x) => x && isNum(x.t) && isNum(x.px) && x.px > 0;
  if (ok(a) && ok(b) && b.t - a.t <= gapMs && b.t > a.t) return Math.exp(Math.log(a.px) + ((t - a.t) / (b.t - a.t)) * (Math.log(b.px) - Math.log(a.px)));
  if (ok(a) && a.t === t) return a.px;
  const near = [a, b].filter((x) => ok(x) && Math.abs(x.t - t) <= nearMs).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t))[0];
  return near ? near.px : null;
}

const priceRead = (p) => p && (p.sqrtPriceX96 != null || p.tick != null);
const feeRead = (p) => p && p.fg0 != null && p.fg1 != null && p.L != null;
const anyRead = (p) => p && ['block', 'sqrtPriceX96', 'tick', 'L', 'fg0', 'fg1', 'parked'].some((k) => p[k] != null);
// log of the raw price (token1 raw per token0 raw)
const logPrice = (p) => (p.sqrtPriceX96 != null && p.sqrtPriceX96 > 0n ? 2 * Math.log(Number(p.sqrtPriceX96) / 2 ** 96) : p.tick != null ? p.tick * LN_BASE : null);

// Daily σ from points with a price: σ² = Σ r² / Σ Δt (days). Needs at least minReturns returns spanning minDays;
// keep(p) → false leaves a point out (an hour off market, SIGMA).
export function sigmaOf(points, { minReturns = 12, keep = null, minDays = 0 } = {}) {
  const pts = points.filter(priceRead).filter((p) => !keep || keep(p)).map((p) => ({ t: p.t, lp: logPrice(p) })).filter((p) => isNum(p.lp)).sort((a, b) => a.t - b.t);
  let sumSq = 0, days = 0, n = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = (pts[i].t - pts[i - 1].t) / DAY;
    if (!(dt > 0)) continue;
    const r = pts[i].lp - pts[i - 1].lp;
    sumSq += r * r; days += dt; n++;
  }
  return n >= minReturns && days > 0 && days >= minDays ? Math.sqrt(sumSq / days) : null;
}

// Token decimals and USD prices; a missing USD price is derived from the other side at the pool's price.
function pricing(pool, cur) {
  const { d0, d1 } = pool;
  if (!Number.isInteger(d0) || !Number.isInteger(d1) || !priceRead(cur)) return null;
  const lp = logPrice(cur), raw = Math.exp(lp), px = raw * 10 ** (d0 - d1); // token1 per token0, human units
  let usd0 = pos(pool.usd0) ? pool.usd0 : null, usd1 = pos(pool.usd1) ? pool.usd1 : null;
  if (usd0 == null && usd1 != null && px > 0) usd0 = usd1 * px;
  if (usd1 == null && usd0 != null && px > 0) usd1 = usd0 / px;
  const tick = Number.isInteger(cur.tick) ? cur.tick : Math.floor(lp / LN_BASE);
  return { d0, d1, usd0, usd1, px, sp: Math.exp(lp / 2), tick };
}

// The day pricer (DAYPX): raw amounts (numbers) earned at moment t → { u: [USD of token0's part, of token1's part] (each null
// when that side holds an amount and has no price: today's none either; a side with nothing is 0), today: true when a side
// that holds an amount took today's price (no market price near enough) }. With no paths (pool.usdHist absent) every amount
// is at today's price, exactly as before 20 Dec 2026.
function dayPricer(pool, k, parts) {
  const hist = k ? parts.usdHist(pool) : null, today = [k?.usd0, k?.usd1];
  return (a0, a1, t) => {
    if (!k || !isNum(a0) || !isNum(a1)) return { u: [null, null], today: false };
    const m = hist && isNum(t) ? parts.dayUsd(hist, t) : [null, null], a = [a0, a1], d = [k.d0, k.d1], u = [0, 0];
    let fell = false;
    for (const i of [0, 1]) {
      if (a[i] === 0) continue; // nothing earned on this side: 0 at any price
      if (!pos(today[i])) { u[i] = null; continue; } // a token with no price today stays unpriced, as before
      const px = parts.orToday(m[i], today[i]);
      if (!(pos(m[i]) && px === m[i])) fell = true;
      u[i] = isNum(px) ? (a[i] / 10 ** d[i]) * px : null;
    }
    return { u, today: fell };
  };
}
const sumUsd = (u) => (u[0] == null || u[1] == null ? null : u[0] + u[1]);

const humanPrice = (p, k) => { const lp = logPrice(p); return isNum(lp) && k ? Math.exp(lp) * 10 ** (k.d0 - k.d1) : null; };

// The point nearest to t (within tol) across both tiers and the current state, as a log price.
function logPriceAt(series, cur, t, tol) {
  let best = null;
  for (const p of [...(series?.h || []), ...(series?.d || []), cur]) {
    if (!priceRead(p) || Math.abs(p.t - t) > tol) continue;
    if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
  }
  return best ? logPrice(best) : null;
}

// The 24 h window-vs-replay data check (scripts/scan.mjs; the APR audit's follow-up, 15 Dec 2026). ratio = the 24 h LP fees
// from the counters alone ÷ the swap replay's, at the same prices. Within `band`: true. Outside it, explained only when the
// swaps reproduce the pool's own fee counters along their price path (feeIdentity true: the counters' growth is right, and
// their one liquidity figure an interval is what is off: liquidity moved, or the price crossed a large position's edge,
// within the hour) and the replay is whole (replay true: the windows count it in the counters' place); else false, as
// before. null with nothing to compare.
export function replayCheck(ratio, { feeIdentity = null, replay = false, band = 0.1 } = {}) {
  if (!isNum(ratio)) return null;
  if (Math.abs(ratio - 1) <= band) return true;
  return feeIdentity === true && replay === true;
}

// A v4 pool with a hook, or whose hook address was not read (it can't be shown to have none).
export const isHooked = (p) => p?.v === 4 && (p.hooks == null || !/^0x0{40}$/i.test(String(p.hooks)));

// The gem's warnings (−10 points each) for a pool: { v, hooks, swaps24h, offMarket }.
export function gemWarnings({ v, hooks, swaps24h = null, offMarket = null } = {}) {
  const w = [];
  if (isHooked({ v, hooks })) w.push('hooked pool');
  if (isNum(swaps24h) && swaps24h < 10) w.push('thin: under 10 swaps a day');
  if (offMarket === true) w.push('pool price more than 10% off market');
  return w;
}

const oneSided = (a) => isNum(a) && (a >= 0.85 || a <= 0.15);

// One window. input: { window: '24h'|'7d'|'30d'|…, series, cur, pool, config, chain }
//   series  { h: rows, d: rows } from lib/snapshots.mjs (BigInt fields)
//   cur     the current state, a row plus optional { segments (today's liquidity map), aboveShare }
//   pool    { feeTier (fraction), routeTier (the re-centre's route, lib/economics.mjs routeTiers; null: its own),
//             lpKeeps (fraction, or [token0 side, token1 side]), d0, d1, usd0, usd1,
//             tvlUsd, gasUsd (one re-range in USD), walls: { below, above } (log distances),
//             inactiveShare, warnings, fails, poolAgeDays, pairAgeDays, volumeShare, liquidityShare,
//             flow: { '<window>': { swaps, traders (distinct txs), markout, traders7d, tradersDays, tradersFrom,
//                     gemFlow: { markoutToFee, traders7d, tradersDays, tradersFrom } } } (traders7d: traders a week,
//                     lib/flowq.mjs tradersWeek; tradersDays: the days of the 7 it covers; tradersFrom: how it was made),
//             checkList: [{ id, label, ok }] (the pool's checks; lib/gem.mjs gemNow reads safety and data checks),
//             flow['24h'].topTxShare (the day's largest trader or tx's share of its LP fees),
//             inRangeUsd: (r) => USD (if no segments),
//             flowq: { '<window>': { retailShare, driftCorr, routing, senders } } (lib/flowq.mjs; Window.flow),
//             cex: { cexRatio, tierVsSigma } (lib/cex.mjs; the "cexled" lens),
//             market: [{ t (ms), px (token1 per token0, human units) }] the market's price path (σ counts an hour of the
//             pool's own price only within 10% of it: SIGMA), or null,
//             exact: Map(UTC day ms → [a0, a1]) the settled days the swaps gave, raw units per token (lib/exactfees.mjs
//             windowDays); a day not in it is the counters', where something proves them (PROOF),
//             exactVol, oneOff: Map(UTC day ms → [a0, a1]) those days' volume and the part of their fees no swap paid (raw),
//             volumes: Map(UTC day ms → USD) the settled days' volume by an outside source, or null (a dynamic fee: never),
//             usdHist: [token0, token1] the market's USD path of each token ([{ t (ms), px (USD) }] ascending, or null: lib/history.mjs
//             usdPath): every fee amount at its own moment's price (DAYPX); absent, today's prices (usd0, usd1) for all }
//   config  lib/config.mjs: ticket, holdDays (per chain), toxicMarkout, minPairAgeDays
export function windowMetrics({ window, series: stored, cur, pool = {}, config = {}, chain } = {}, { parts = PARTS } = {}) {
  const W = windowMs(window);
  if (!W || !cur || !isNum(cur.t)) return null;
  const now = cur.t, wStart = now - W, tier = tierFor(W), { step } = TIERS[tier];
  const series = parts.view(stored, now, W);
  const pts = [...rowsIn(series, tier, wStart - step, now - 1), cur];
  const first = pts.find(anyRead);
  if (!first) return null;
  const span = now - first.t;
  if (span < DAY - HOUR) return null; // under a day of data
  const days = span / DAY, partial = span < W - step;
  const win = pts.filter((p) => p.t >= first.t);
  const k = pricing(pool, cur);
  const ticket = config.ticket, holdDays = config.holdDays?.[chain] ?? pool.holdDays;

  // fees from fee growth, with each settled UTC day the swaps were read for in place of the counters over it (pool.exact,
  // lib/exactfees.mjs windowDays: raw amounts per token, each valued at its own day's market price like the counters', DAYPX). The APR
  // audit of 14 Dec 2026: Δ feeGrowth × the liquidity at an interval's ends misreads a day the active liquidity jumped
  // (a thin 1% v4 pool read 13-20% low). A counters interval that overlaps exact days keeps only the share of it they don't cover.
  // The APR audit's follow-up (15 Dec 2026): the last 24 hours' swap replay (pool.replay, the scan's own read of the day's
  // swaps, every swap's LP fee in raw units at its moment) stands in for the counters after the window's last exact day, up
  // to now. A thin 1% v4 pool's price sits at the edge of one LP's large range and crosses it within the hour; the counters, one
  // liquidity figure an interval, read its 24 hours 35% low even from the hourly rows (the window-vs-replay check failed and
  // blocked its gem). The replay counts only when it ends at this state (within an hour); a replay the scan could not read
  // whole is absent (null), and the counters stand.
  // The finest rows held (25 Dec 2026): a window longer than 7 days reads the hourly rows between its daily ones too, so the
  // liquidity is seen as often as it was read. `all`: every fee row the view holds, for judging whole days (PROOF).
  const byT = (rows) => [...new Map(rows.filter(feeRead).map((p) => [p.t, p])).values()].sort((a, b) => a.t - b.t);
  const all = byT([...series.d, ...series.h, cur].filter((p) => p.t <= now)), fp0 = win.find(feeRead);
  const fp = fp0 ? all.filter((p) => p.t >= fp0.t) : [], exact = parts.exactDays(pool), rp = parts.replay(pool), exactVol = parts.exactVol(pool), oneOffs = parts.oneOff(pool);
  const rpOk = rp && Math.abs(rp.to - now) <= HOUR && rp.to > rp.from;
  // every fee amount at its own moment's market price (DAYPX), today's where the market has none (counted in priceSrc)
  const valueAt = dayPricer(pool, k, parts);
  const keeps = Array.isArray(pool.lpKeeps) ? pool.lpKeeps : [pool.lpKeeps, pool.lpKeeps];
  const rates = keeps.map((x) => (pos(pool.feeTier) && isNum(x) && x > 0 && x <= 1 ? pool.feeTier * x : null));
  const ratesOk = rates.every((x) => x != null), rate = ratesOk ? (rates[0] + rates[1]) / 2 : null;
  // each settled day's proof (PROOF): its counters over the whole day against the swaps' own figure (a day at the window's edge)
  // or the proven volume × the LP fee → { by: 's'|'g', ok: the counters agree, raw | null, usd, vol } or null (nothing proves it)
  const exactUsd = new Map([...exact].map(([d, a]) => [d, sumUsd(valueAt(a[0], a[1], parts.priceAt(d, d + DAY)).u)]));
  const volumes = parts.proven(parts.volumes(pool), exactUsd, rate), spans = counterSpans(all, parts);
  const proofOf = (d) => {
    if (d + DAY > now) return null;
    const x = exact.get(d), v = volumes?.get(d), by = x && exactUsd.get(d) != null ? 's' : v ? 'g' : null;
    if (!by) return null;
    const usd = by === 's' ? exactUsd.get(d) : v.usd, c = countersOver(spans, d, d + DAY), cu = sumUsd(valueAt(c.raw[0], c.raw[1], parts.priceAt(d, d + DAY)).u);
    return { by, usd, raw: by === 's' ? x : null, vol: by === 'g' ? v.vol : null, ok: c.ms >= 0.5 * DAY && cu != null && parts.agrees(cu, (usd * c.ms) / DAY), cu: c.ms > 0 && cu != null ? (cu * DAY) / c.ms : null,
      // the part of the day's figure earned in [a, b]: the counters' own share of their day (hours in which they stood still
      // earned nothing, whatever the liquidity), by the hours alone where they moved nowhere or cover the day too thinly
      share: (a, b) => { const h = cu > 0 && c.ms >= 0.9 * DAY ? sumUsd(valueAt(...countersOver(spans, a, b).raw, parts.priceAt(d, d + DAY)).u) : null; return h == null ? (b - a) / DAY : Math.min(1, h / cu); } };
  };
  const record = { fine: [], daily: [] }; // the hourly rows' days and the daily rows' apart: the second miss far more
  for (const [d, u] of exactUsd) {
    if (!(u >= PROOF.minUsd) || d + DAY > now) continue;
    const c = countersOver(spans, d, d + DAY), cu = c.ms >= 0.9 * DAY ? sumUsd(valueAt(c.raw[0], c.raw[1], parts.priceAt(d, d + DAY)).u) : null;
    if (cu != null) record[c.fine ? 'fine' : 'daily'].push((cu * DAY) / c.ms / u);
  }
  const good = { fine: parts.goodRecord(record.fine), daily: parts.goodRecord(record.daily) }, stands = (c) => c.raw[0] + c.raw[1] === 0 || (good[c.fine ? 'fine' : 'daily'] && parts.steady(c));
  let fees = null, unproven = null;
  // The window's fees run from its own start, not from the row before it (26 Dec 2026). The first row sits up to one step before
  // the start (an hour for 24h and 7d, a day for 30d), and its whole first interval used to count: a 24h figure of up to 25 hours.
  // Where the fees come in bursts that hour can be a third of the day: WETH/DOGINME, CLANKER/WETH, USDC/MAG7.SSI and DEFI.SSI/USDC
  // read 1.6 to 2.4 times their swaps' last 24 hours on a pass that had not read them. Now the first interval counts for the part
  // of it inside the window; a window whose rows start later starts there, as before.
  const t0 = fp0 ? parts.feesFrom(fp0.t, wStart) : null;
  // the fee counters must cover at least half the window (and a day): a window read over a few hours is
  // not labelled 7 or 30 days
  if (feeRead(cur) && fp.length >= 2 && now - fp[0].t >= DAY - HOUR && now - fp[0].t >= 0.5 * W) {
    const intervals = [], ex = [...exact].filter(([d]) => d >= t0 && d + DAY <= now).sort((a, b) => a[0] - b[0]), whole = new Set(ex.map(([d]) => d));
    // the replay's stretch: from the last exact day's end (no moment counted twice) or the replay's start, to now
    const seg = rpOk ? [Math.max(rp.from, t0, ex.length ? ex.at(-1)[0] + DAY : -Infinity), Math.min(rp.to, now)] : null;
    const segOk = seg && seg[1] > seg[0];
    // the days left to the counters, judged one by one: where they give way, the proven figure's part for those hours ("stand":
    // f = the time as a part of the day, q = the fees and volume as a part of the day's)
    const stand = [];
    let uDays = 0, uUsd = 0;
    for (let d = Math.floor(t0 / DAY) * DAY; d < now; d += DAY) {
      const lo = Math.max(d, t0), hi = Math.min(d + DAY, segOk ? seg[0] : now, now);
      if (whole.has(d) || !(hi - lo >= 60e3)) continue;
      const pf = proofOf(d), f = (hi - lo) / DAY;
      if (pf) { if (!pf.ok) stand.push({ a: lo, b: hi, d, f, q: hi - lo >= DAY ? 1 : pf.share(lo, hi), pf }); continue; }
      const c = countersOver(spans, lo, hi);
      if (stands(c)) continue;
      uDays += f; uUsd += sumUsd(valueAt(c.raw[0], c.raw[1], Math.min(d + DAY, now)).u) ?? 0;
    }
    const over = (a, b, x, y) => Math.max(0, Math.min(b, y) - Math.max(a, x));
    const covered = (a, b) => ex.reduce((sum, [d]) => sum + over(a, b, d, d + DAY), 0) + stand.reduce((sum, x) => sum + over(a, b, x.a, x.b), 0) + (segOk ? over(a, b, seg[0], seg[1]) : 0);
    let raw0 = 0, raw1 = 0, usd0 = 0, usd1 = 0, mDays = 0, tDays = 0, gUsd = 0, gDays = 0, sDays = 0;
    // volume: the swaps' own amounts and the proven days' (volUsd); the counters' days fees ÷ the rate, a day with no rate to
    // divide by counted in volGap. one: the fees no swap paid, per token; oneDays: the days that had any
    let volUsd = 0, volGap = 0;
    const one = [0, 0], oneDays = new Set();
    // one fee amount: its raw units, its USD at its moment's price per token (null stays null: a side unpriced today too),
    // and its days counted at the market's price or today's; vol: the volume behind it in raw units, null when only the fees
    // are known; x: the part of it no swap paid
    const add = (a0, a1, t, days, vol = null, x = null) => {
      const v = valueAt(a0, a1, t);
      raw0 += a0; raw1 += a1;
      usd0 = usd0 == null || v.u[0] == null ? null : usd0 + v.u[0]; usd1 = usd1 == null || v.u[1] == null ? null : usd1 + v.u[1];
      if (v.today) tDays += days; else mDays += days;
      const o = x ? valueAt(x[0], x[1], t).u.map((u, i) => Math.min(u ?? 0, v.u[i] ?? 0)) : [0, 0];
      if (o[0] + o[1] > 0) { one[0] += o[0]; one[1] += o[1]; oneDays.add(Math.floor((t - 1) / DAY)); }
      const w = vol ? sumUsd(valueAt(vol[0], vol[1], t).u) : v.u[0] == null || v.u[1] == null ? null : ratesOk ? (v.u[0] - o[0]) / rates[0] + (v.u[1] - o[1]) / rates[1] : undefined;
      if (w === undefined) volGap += days; else volUsd = volUsd == null || w == null ? null : volUsd + w;
      return sumUsd(v.u);
    };
    const fd = (now - t0) / DAY;
    for (let i = 1; i < fp.length; i++) {
      const a = fp[i - 1], b = fp[i], from = Math.max(a.t, t0);
      if (b.t <= t0) continue;
      const d0 = parts.deltaFg(a.fg0, b.fg0), d1 = parts.deltaFg(a.fg1, b.fg1), L = parts.intervalL(a.L, b.L);
      const [r0, r1] = parts.poolRaw(d0, d1, L), f = b.t > a.t ? Math.max(0, b.t - from - covered(from, b.t)) / (b.t - a.t) : 1;
      const x = [Number(r0) * f, Number(r1) * f];
      const usd = add(x[0], x[1], parts.priceAt(a.t, b.t), (f * Math.max(0, b.t - a.t)) / DAY);
      intervals.push({ t1: b.t, d0, d1, L, raw: x, usd });
    }
    for (const [d, a] of ex) { sDays++; const usd = add(a[0], a[1], parts.priceAt(d, d + DAY), 1, exactVol.get(d), oneOffs.get(d)); intervals.push({ t1: d + DAY, raw: a, usd, src: 's' }); }
    for (const { b, d, f, q, pf } of stand) {
      let usd = pf.usd * q;
      const part = (x) => (x ? x.map((y) => y * q) : null);
      if (pf.by === 's') { sDays += f; usd = add(pf.raw[0] * q, pf.raw[1] * q, parts.priceAt(d, d + DAY), f, part(exactVol.get(d)), part(oneOffs.get(d))); }
      else { gDays += f; mDays += f; gUsd += usd; volUsd = volUsd == null ? null : volUsd + pf.vol * q; }
      intervals.push({ t1: b, raw: null, usd, src: pf.by });
    }
    let segDays = 0;
    if (segOk) {
      const byHour = new Map(), inSeg = rp.swaps.filter((s) => s.t >= seg[0] && s.t <= seg[1] && Array.isArray(s.raw)); // a block at 00:00 opens the new day
      segDays = (seg[1] - seg[0]) / DAY;
      for (const s of inSeg) {
        const usd = add(s.raw[0], s.raw[1], s.t, segDays / inSeg.length, Array.isArray(s.vol) ? s.vol : null, s.one ? s.raw : null); // each swap at its own moment's price
        const h = Math.min(seg[1], Math.ceil(s.t / HOUR) * HOUR), x = byHour.get(h) || { raw: [0, 0], usd: 0 };
        x.raw[0] += s.raw[0]; x.raw[1] += s.raw[1]; x.usd = x.usd == null || usd == null ? null : x.usd + usd; byHour.set(h, x);
      }
      if (!inSeg.length) mDays += segDays; // no fee in the stretch: nothing to price
      for (const [t1, x] of byHour) intervals.push({ t1, raw: x.raw, usd: x.usd, src: 's' });
    }
    const sd = sDays + segDays, r2d = (x) => Math.round(x * 100) / 100, total = usd0 != null && usd1 != null ? usd0 + usd1 + gUsd : null;
    if (parts.unproven(uDays, uUsd, total, W)) unproven = r2d(uDays);
    else {
      fees = { days: fd, intervals, raw: [raw0, raw1], usd: [usd0, usd1], g: gUsd, one, oneDays: oneDays.size, volUsd: volGap > 0.05 * fd ? null : volUsd,
        // g, u only where there are any: the days at the proven volume × the LP fee; of x, the days nothing proves
        src: { s: r2d(sd), x: r2d(Math.max(0, fd - sd - gDays)), ...(gDays > 0 ? { g: r2d(gDays) } : {}), ...(uDays > 0 ? { u: r2d(uDays) } : {}) }, priceSrc: { m: r2d(mDays), t: r2d(tDays) } };
    }
  }
  const lp0 = fees && k ? fees.usd[0] : null, lp1 = fees && k ? fees.usd[1] : null;
  const lpFeesUsd = lp0 != null && lp1 != null ? lp0 + lp1 + fees.g : null;
  const volUsd = lpFeesUsd != null ? fees.volUsd : null;
  // the protocol's part of the swaps' fees: a flash loan's or a donation's is not worked out from the LPs' share
  const protocolFeesUsd = lpFeesUsd != null && ratesOk ? ((lp0 - fees.one[0]) * (1 - keeps[0])) / keeps[0] + ((lp1 - fees.one[1]) * (1 - keeps[1])) / keeps[1] + (fees.g * (pool.feeTier - rate)) / rate : null;
  const oneOff = lpFeesUsd != null && fees.oneDays > 0 ? { usd: fees.one[0] + fees.one[1], days: fees.oneDays } : null;

  // volatility (SIGMA: the market's hourly returns first, the pool's own gated hours where the market has none; else the
  // daily closes) and the range
  const gate = Array.isArray(pool.market) && pool.market.length ? pool.market : parts.marketHours(pool);
  const keep = (p) => parts.onMarket(p, k, gate);
  const hRows = [...parts.hourRows(series, wStart - HOUR, now - 1), cur].filter((p) => p.t >= first.t - HOUR);
  const sh = sigmaHours({ market: parts.marketHours(pool), rows: hRows, keep, from: Math.max(wStart, first.t) - HOUR, to: now, minDays: (SIGMA.cover * Math.min(span, TIERS.h.span)) / DAY, combine: parts.hourVariance });
  let sigma = sh ? sh.sigma : null, sigBasis = sh ? sh.basis : null;
  if (sigma == null) {
    sigma = sigmaOf([...rowsIn(series, 'd', wStart - DAY, now - 1), cur].filter((p) => p.t >= first.t - DAY), { minReturns: SIGMA.minDaily, keep });
    if (sigma != null) sigBasis = '1d';
  }
  const r = sigma != null && pos(holdDays) ? suggestRange(sigma, holdDays) : null;

  // V: the value already inside ±r at today's price (the map's; without one, the active liquidity's)
  let tRange = null, inRangeUsd = null;
  if (r != null && k && pos(k.usd1)) {
    tRange = Math.max(1, Math.round(ticksForLog(r)));
    if (Array.isArray(cur.segments)) inRangeUsd = bandStats(cur.segments, k.sp, k.d1, k.tick - tRange, k.tick + tRange, k.tick).inside * k.usd1;
    else if (typeof pool.inRangeUsd === 'function') { const v = pool.inRangeUsd(r); inRangeUsd = isNum(v) ? v : null; }
  }
  let V = inRangeUsd;
  if (V == null && tRange != null && cur.L != null) {
    const perL = valueInRange(1n, k.tick - tRange, k.tick + tRange, k.sp, k.d1) * k.usd1; // USD per unit of liquidity over ±r
    if (perL > 0) V = Number(cur.L) * perL;
  }
  // by today's map: 365·F/(V + S)
  const feeAprMap = fees && lpFeesUsd != null && isNum(V) && pos(ticket) ? ((365 * (lpFeesUsd / fees.days)) * parts.dilution(V, ticket)) / ticket : null;
  // the position's own (lib/ownfees.mjs): the counters' yield over ±r as far as the days' known fees bear it out: a settled day's
  // from the swaps, the last 24 hours' replay after it, a day's proven volume × the LP fee (counters far above that over
  // liquidity that held still: a payment no swap made)
  const byMap = parts.byMap() === true, own1 = !byMap && k && r != null && pos(ticket);
  const grown = own1 ? ownSpans(all, { half: Math.max(1, Math.round(ticksForLog(r))) * LN_BASE, usdAt: (a0, a1, t) => sumUsd(valueAt(a0, a1, t).u), deltaFg: parts.deltaFg, intervalL: parts.intervalL, parts }) : [];
  const known = [];
  if (own1) {
    const past = [...exact.keys()].filter((d) => d + DAY <= now).sort((a, b) => a - b), part = (usd, o) => (usd > 0 && o > 0 ? Math.min(1, o / usd) : 0);
    // the replay's own fees over [a, b): { usd (null: not priced), o (no swap paid) }
    const replayed = (a, b) => { let usd = 0, o = 0; for (const s of rp.swaps) if (Array.isArray(s.raw) && s.t >= a && (s.t < b || (s.t === b && b >= Math.min(rp.to, now)))) { const u = sumUsd(valueAt(s.raw[0], s.raw[1], s.t).u); usd = usd == null || u == null ? null : usd + u; if (s.one) o += u ?? 0; } return { usd, o }; };
    for (const d of past) {
      const usd = exactUsd.get(d), x = oneOffs.get(d), o = x ? sumUsd(valueAt(x[0], x[1], parts.priceAt(d, d + DAY)).u) : null;
      if (usd == null) continue;
      // The day the replay begins in is known in two parts, the replay's own and the rest of the day, each before the day whole: the
      // window's fees hold the first part alone, and a day's fees do not come evenly (26 Dec 2026: by the whole day's ratio a thin
      // pool's 24h figure read up to 1.27× a swap by swap replay, by the part's own up to 1.04×; test/ownfees.test.mjs).
      if (rpOk && rp.from > d && rp.from < d + DAY && rp.to >= d + DAY && parts.cutDay()) {
        const r = replayed(rp.from, d + DAY);
        if (r.usd != null) known.push({ a: rp.from, b: d + DAY, usd: r.usd, z: part(r.usd, r.o) }, { a: d, b: rp.from, usd: Math.max(0, usd - r.usd), z: part(usd - r.usd, (o ?? 0) - r.o) });
      }
      known.push({ a: d, b: d + DAY, usd, z: part(usd, o) });
    }
    if (rpOk) {
      const a = Math.max(rp.from, past.length ? past.at(-1) + DAY : -Infinity), b = Math.min(rp.to, now), r = replayed(a, b);
      if (b > a && r.usd != null) known.push({ a, b, usd: r.usd, z: part(r.usd, r.o) });
    }
    for (const d of volumes?.keys() || []) {
      const pf = exact.has(d) || d < now - 32 * DAY ? null : proofOf(d);
      if (!pf) continue;
      const gift = !pf.ok && pf.cu > pf.usd && stands(countersOver(spans, d, d + DAY));
      known.push({ a: d, b: d + DAY, usd: gift ? pf.cu : pf.usd, z: gift ? 1 - pf.usd / pf.cu : 0 });
    }
  }
  // the days nobody's fees are known for, last: they count only where nothing above covers them
  if (own1) for (let d = Math.floor(Math.max(all[0]?.t ?? now, now - 32 * DAY) / DAY) * DAY; d < now; d += DAY) if (!known.some((x) => x.a <= d && x.b >= Math.min(d + DAY, now))) known.push({ a: d, b: Math.min(d + DAY, now), usd: null, z: 0 });
  const borne = readKnown(grown, known, parts), ownIn = (a, b) => ownOver(grown, borne, ticket, a, b, parts);
  let own = own1 && fees && lpFeesUsd != null ? ownIn(t0, now) : null;
  // days whose fees do not bear out what the counters grew by: a floor in a window that holds few, else no figure
  const doubt = own && own.doubt.ms > 0 ? own.doubt.ms / DAY : null;
  if (doubt && parts.doubtful({ days: doubt, of: own.ms / DAY, gap: (365 * own.doubt.gap) / fees.days / ticket, rate: (365 * own.usd) / fees.days / ticket })) own = null;
  if (own && own.all === 0 && lpFeesUsd - (oneOff?.usd ?? 0) >= OWN.minUsd) own = null; // the swaps paid fees the counters never saw: one of the two is misread
  const feeApr = byMap ? feeAprMap : own ? (365 * (own.usd / fees.days)) / ticket : null;
  const gap = !byMap && feeAprMap > 0 && feeApr > 0 ? feeAprMap / feeApr : null, mapGap = gap != null && (gap >= OWN.gap || gap <= 1 / OWN.gap) ? gap : null;
  const lvr = r != null ? lvrApr(sigma, r) : null;
  const N = r != null ? rerangesPerYear(sigma, r) : null;
  const perRerange = swapCostPerRerange(pool.feeTier, pool.routeTier ?? null); // the re-centre's route (lib/economics.mjs routeTiers)
  const swapCost = N != null && perRerange != null ? N * perRerange : null;
  const gas = N != null && isNum(pool.gasUsd) && pos(ticket) ? (N * pool.gasUsd) / ticket : null;
  const net = [feeApr, lvr, swapCost, gas].every(isNum) ? feeApr - lvr - swapCost - gas : null;
  const edge = isNum(feeApr) && pos(lvr) ? feeApr / lvr : null;
  const rerangeDays = pos(N) ? 365 / N : null;

  const aggApr = fees && lpFeesUsd != null && pos(pool.tvlUsd) ? ((365 / fees.days) * lpFeesUsd) / pool.tvlUsd : null;

  // shape over the window's snapshots: at least half of them read, or at least 3 read ones spread over at
  // least half of the window (a backfill measures the shape on a few past days only)
  const hollows = win.map((p) => (isNum(p.parked) ? p.parked : null));
  const readP = win.filter((p) => isNum(p.parked)), readH = readP.map((p) => p.parked);
  const enough = readH.length >= Math.ceil(hollows.length / 2) || (readH.length >= 3 && readP.at(-1).t - readP[0].t >= span / 2);
  const parkedAvg = readH.length && enough ? readH.reduce((a, x) => a + x, 0) / readH.length : null;
  const strandedShare = enough && readH.length ? readH.filter((h) => h >= 0.8).length / readH.length : null;

  // flow (from the scan's swap replay, where it covers this window)
  const fl = pool.flow?.[window] || {};
  const swaps = isNum(fl.swaps) ? fl.swaps : null, traders = isNum(fl.traders) ? fl.traders : null, markout = isNum(fl.markout) ? fl.markout : null;

  // gem
  let wallMin = null;
  if (pool.walls && isNum(sigma)) {
    const ws = [pool.walls.below, pool.walls.above].filter((x) => x != null).map((d) => wallSigma(d, sigma, 7)).filter((x) => x != null);
    if (ws.length) wallMin = Math.min(...ws) === Infinity ? 99 : Math.min(...ws);
  }
  const persistence = persistenceScore({ strandedDays30: strandedShare == null ? null : 30 * strandedShare, wallSigma: wallMin, inactiveShare: pool.inactiveShare });
  // a window without its own swap replay may score flow from the latest one (gemFlow), shown nowhere else
  const gf = fl.gemFlow || {};
  const mk = markout ?? (isNum(gf.markoutToFee) ? gf.markoutToFee : null);
  // traders a week: the distinct senders of the last 7 days (lib/flowq.mjs sendersWeek), never the day's transactions × 7
  // (the APR audit of 14 Dec 2026: a bot's 900 transactions a day read as 6,300 traders a week)
  const traders7d = isNum(fl.traders7d) ? fl.traders7d : isNum(gf.traders7d) ? gf.traders7d : null;
  const tradersDays = isNum(fl.traders7d) ? fl.tradersDays : isNum(gf.traders7d) ? gf.tradersDays : null;
  const tradersFrom = isNum(fl.traders7d) ? fl.tradersFrom : isNum(gf.traders7d) ? gf.tradersFrom : null;

  // the daily record (up to 30 days): each day's fees per $1,000 of the position (its own, as the window's: ownOver; fees no swap
  // paid left out), and its net after LVR and re-range costs (this window's: the same σ, range and
  // costs the window's own net reads); the latest entry is the last 24 hours from the swap replay (pool.replay, when it
  // covers 20 of them), else from the hourly rows. A settled UTC day the
  // swaps were read for is that day's exact fees (src 's'); elsewhere the counters over consecutive daily rows (src 'x'),
  // an interval that overlaps an exact day by more than an hour left out (the day stands for it). Each entry keeps its
  // USD and length (dayFees) for the top-3 share below.
  const costPer1kDay = [lvr, swapCost, gas].every(isNum) ? ((lvr + swapCost + gas) * 1000) / 365 : null;
  const daily = [], dayFees = [];
  if (byMap ? k && isNum(V) && pos(ticket) : own1) {
    // each entry's fees at their own moment's market price (DAYPX), as the window's own
    const counters = (a, b) => {
      const [r0, r1] = countersOver(spans, a.t, b.t).raw; // over the finest rows held, as the window's own
      return sumUsd(valueAt(r0, r1, parts.priceAt(a.t, b.t)).u);
    };
    // a settled day the proven volume covers is a day of its own: the counters' figure where they agree with it, else the
    // volume × the LP fee (src 'g'); a counters' interval nothing proves, over liquidity that moved, is left out (PROOF)
    const ent = [], ex = [...exact].filter(([d]) => d >= now - 31 * DAY && d + DAY <= now - 20 * HOUR), pv = [];
    for (const d of volumes?.keys() || []) {
      if (exact.has(d) || d < now - 31 * DAY || d + DAY > now - 20 * HOUR || !all.length || d + DAY / 2 < all[0].t) continue;
      const pf = proofOf(d);
      if (pf) pv.push({ d, usd: pf.ok ? pf.cu : pf.usd, src: pf.ok ? 'x' : 'g' });
    }
    const days1 = [...ex.map(([d]) => d), ...pv.map((x) => x.d)], onExact = (a, b) => days1.some((d) => Math.min(b, d + DAY) - Math.max(a, d) > HOUR);
    const dr = [...rowsIn(series, 'd', now - 31 * DAY, now - 1), cur].filter(feeRead);
    for (let i = 1; i < dr.length; i++) {
      const a = dr[i - 1], b = dr[i];
      if (b.t <= now - 20 * HOUR && b.t - a.t >= 0.5 * DAY && !onExact(a.t, b.t) && stands(countersOver(spans, a.t, b.t))) ent.push({ t: b.t, usd: counters(a, b), dt: (b.t - a.t) / DAY, src: 'x' });
    }
    for (const [d, a] of ex) {
      const usd = exactUsd.get(d), x = oneOffs.get(d), o = x ? sumUsd(valueAt(x[0], x[1], parts.priceAt(d, d + DAY)).u) : null;
      ent.push({ t: d + DAY, usd, dt: 1, src: 's', ...(usd > 0 && o > 0 ? { one: Math.min(1, o / usd) } : {}) });
    }
    for (const x of pv) ent.push({ t: x.d + DAY, usd: x.usd, dt: 1, src: x.src });
    ent.sort((x, y) => x.t - y.t);
    const hr = [...rowsIn(series, 'h', now - 25 * HOUR, now - 1), cur].filter(feeRead);
    if (rpOk && now - rp.from >= 20 * HOUR) {
      // the last 24 hours from the swap replay (15 Dec 2026), when it covers at least 20 of them: each swap at its own
      // moment's price
      let usd = 0;
      for (const s of rp.swaps) if (Array.isArray(s.raw) && s.t >= rp.from && s.t <= rp.to) { const u = sumUsd(valueAt(s.raw[0], s.raw[1], s.t).u); usd = usd == null || u == null ? null : usd + u; }
      ent.push({ t: now, usd, dt: (rp.to - rp.from) / DAY, src: 's' });
    } else if (hr.length >= 2 && now - hr[0].t >= 20 * HOUR && feeRead(cur)) {
      let usd = 0;
      const from = parts.feesFrom(hr[0].t, now - DAY); // the last 24 hours, not the hour before them
      for (let i = 1; i < hr.length && usd != null; i++) { if (hr[i].t <= from) continue; const u = counters({ t: Math.max(hr[i - 1].t, from) }, hr[i]); usd = u == null ? null : usd + u; }
      ent.push({ t: now, usd, dt: (now - from) / DAY, src: 'x' });
    }
    for (const e of ent.slice(-30)) {
      // a day the counters cover too thinly has no figure of its own: null, never a stretched one
      const o = byMap || !(e.dt > 0) ? null : ownIn(e.t - e.dt * DAY, e.t), at = o && o.ms >= OWN.cover * e.dt * DAY ? (o.usd * DAY) / o.ms : null; // a doubtful day at its floor
      const fpk = e.usd == null || !(e.dt > 0) ? null : byMap ? ((e.usd / e.dt) * 1000) / (V + ticket) : at == null ? null : (at * 1000) / ticket;
      e.own = fpk;
      daily.push({ t: e.t, feesPer1k: sig(fpk, 4), net: fpk == null || costPer1kDay == null ? null : sig(fpk - costPer1kDay, 4), src: e.src, ...(e.one > 0 ? { one: sig(e.one, 2) } : {}) });
      dayFees.push(e);
    }
  }
  // the day's LP fees ÷ the value at the price: what a dollar over ±r there earned a day (the counters' yield, before the ticket's
  // own share); by the map as before with byMap
  const thinness = byMap ? (fees && lpFeesUsd != null && pos(V) ? lpFeesUsd / fees.days / V : null) : own ? own.y / fees.days : null;
  // A window shorter than YIELD_MS (the 24-hour one) takes its yield from the 7-day window (the coordinator's call, 14 Dec
  // 2026: one day alone is too jumpy for the default ranking): the median of the 7-day window's daily nets, each net of
  // the 7-day window's own σ, LVR and re-range costs, and 0 when the 7-day net is ≤ 0; its own net stays its own. A pool
  // too young for a 7-day net (under 3.5 days of fees) keeps its own record and net. Its daily record (pool.daily) is the
  // one its yield read; its thinness and flow stay its own.
  const y7 = W < YIELD_MS ? windowMetrics({ window: '7d', series: stored, cur, pool, config, chain }, { parts }) : null;
  const yw = y7 && isNum(y7.net) ? y7 : null;
  const gDaily = yw ? yw.daily : daily, gNet = yw ? yw.net : net;
  const g = gemNow({
    daily: gDaily, netPer1kDay: isNum(gNet) ? (gNet * 1000) / 365 : null, thinness, markoutToFee: mk, traders7d, persistence,
    checks: [...(pool.checkList || []), ...(pool.fails || []).map((l) => ({ id: l, label: l, ok: false }))], warnings: pool.warnings || [],
    // today against the week, both at the record's own dilution
    last24: window === '24h' ? (yw ? yw.daily.at(-1)?.feesPer1k ?? null : isNum(feeApr) ? (feeApr * 1000) / 365 : null) : null,
    topTxShare: isNum(fl.topTxShare) ? fl.topTxShare : null,
    span: parts.span(Math.max(W, YIELD_MS)),
  }, { typical: parts.typical });

  // the top 3 days (the APR audit of 14 Dec 2026): the share of the window's fees its 3 biggest days earned (top3Share), and
  // its net APR without them (netEx3: the fee APR scaled by the other days' mean ÷ every day's, less the same costs), over
  // the days the yield reads; null for the 24-hour window and for a window with under 4 days of data
  let top3Share = null, netEx3 = null;
  const nDays = parts.span(W);
  if (nDays > 1 && unproven == null) {
    const ds = dayFees.slice(-nDays).filter((e) => isNum(e.usd) && e.usd >= 0 && e.dt > 0);
    if (ds.length >= 4) {
      const sum = (a, f) => a.reduce((x, e) => x + f(e), 0), all = sum(ds, (e) => e.usd), allDt = sum(ds, (e) => e.dt);
      const top = [...ds].sort((a, b) => b.usd / b.dt - a.usd / a.dt).slice(0, 3), topUsd = sum(top, (e) => e.usd), topDt = sum(top, (e) => e.dt);
      top3Share = all > 0 ? Math.min(1, topUsd / all) : null;
      const costs = [lvr, swapCost, gas].every(isNum) ? lvr + swapCost + gas : null;
      // the same days out of the position's own record (by the pool's fees where a day has none of its own)
      const mine = ds.every((e) => isNum(e.own)), f = (e) => (mine ? e.own * e.dt : e.usd), allF = sum(ds, f), topF = sum(top, f);
      if (allF > 0 && isNum(feeApr) && costs != null) netEx3 = feeApr * (((allF - topF) / (allDt - topDt)) / (allF / allDt)) - costs;
      else if (all === 0 && isNum(net)) netEx3 = net; // no fees on any day: leaving days out changes nothing
    }
  }
  // why (lib/gem.mjs): plus the persistence inputs behind staying power: days stranded of the last 30, the nearest wall
  // in σ-weeks (99: none in view), the share held by inactive wallets
  // td: the days of the 7 the traders count covers (7 = the week's own senders; 1-6.99 = scaled to 7 days while the record
  // builds up; 0 = some senders unread, the read ones a lower bound); tx 1 = no sender read, the day's transactions × 7
  // stood in (an upper bound: the old count, never more flow than it gave) (lib/flowq.mjs tradersWeek)
  const why = { ...g.why, sd: isNum(strandedShare) ? sig(30 * strandedShare, 3) : null, ws: sig(wallMin, 2), ia: isNum(pool.inactiveShare) ? sig(pool.inactiveShare, 3) : null,
    td: isNum(tradersDays) ? sig(tradersDays, 3) : null, tx: tradersFrom === 'txs' ? 1 : 0 };
  const gem = { total: g.total, yield: g.parts?.yield ?? null, thinness: g.parts?.thinness ?? null, flow: g.parts?.flow ?? null, staying: g.parts?.staying ?? null,
    warnings: g.warnings, missing: g.missing, tags: g.tags, why };

  // lenses
  const lenses = [];
  if (lensStranded({ stranded30: parkedAvg })?.on) lenses.push(oneSided(cur.aboveShare ?? pool.aboveShare) ? 'one-sided' : 'stranded');
  const fresh = lensFreshPool({ poolAgeDays: pool.poolAgeDays, pairAgeDays: pool.pairAgeDays, volumeShare: pool.volumeShare, liquidityShare: pool.liquidityShare },
    { ...LENS, freshMinPairDays: isNum(config.minPairAgeDays) ? config.minPairAgeDays : LENS.freshMinPairDays });
  if (fresh?.on) lenses.push('fresh');
  const lpNow = logPrice(cur), lp7 = logPriceAt(series, cur, now - 7 * DAY, 12 * HOUR), lpDay = logPriceAt(series, cur, now - DAY, 2 * HOUR);
  const move = lensAfterMove({ move7dLog: isNum(lpNow) && isNum(lp7) ? lpNow - lp7 : null, lastDayLog: isNum(lpNow) && isNum(lpDay) ? lpNow - lpDay : null, sigma });
  if (move?.on) lenses.push('bigmove');
  if (isNum(sigma) && sigma < LENS.calmMaxSigma) lenses.push('calm');
  const toxic = toxicFilter({ markoutToFee: mk }, { ...LENS, maxMarkoutToFee: isNum(config.toxicMarkout) ? config.toxicMarkout : LENS.maxMarkoutToFee });
  if (toxic && !toxic.pass) lenses.push('toxic');
  // flow quality (lib/flowq.mjs, read by the scan per window) and the exchange-led screen (lib/cex.mjs)
  const fq = pool.flowq?.[window] || {}, num = (x) => (isNum(x) ? x : null);
  const flow = { retailShare: num(fq.retailShare), driftCorr: num(fq.driftCorr), routing: num(fq.routing), senders: num(fq.senders) };
  if (lensCexLed({ cexRatio: pool.cex?.cexRatio, tierVsSigma: pool.cex?.tierVsSigma })?.on) lenses.push('cexled');
  const ws = Array.isArray(config.windows) ? config.windows : DEFAULT_WINDOWS, longerW = ws.filter((x) => (windowMs(x) ?? 0) > W).sort((a, b) => windowMs(a) - windowMs(b))[0];
  if (lensRetail({ share: flow.retailShare, longer: longerW ? num(pool.flowq?.[longerW]?.retailShare) : null })?.on) lenses.push('retail');

  // sparklines: about 24 buckets ending now (24 of an hour, 24 of 7 hours, 30 of a day)
  const steps = Math.max(1, Math.round(W / step)), nb = Math.max(1, Math.round(steps / Math.max(1, Math.round(steps / 24)))), bw = W / nb;
  const bucket = (t) => (t > wStart ? Math.min(nb - 1, Math.floor((t - wStart) / bw)) : -1);
  const px = new Array(nb).fill(null), fz = new Array(nb).fill(null), broken = new Set();
  for (const p of win) { const b = bucket(p.t), h = humanPrice(p, k); if (b >= 0 && isNum(h)) px[b] = sig(h, 6); }
  for (const iv of fees?.intervals || []) {
    const b = bucket(iv.t1);
    if (b < 0) continue;
    const u = iv.usd; // at its own moment's price, as the window's LP fees
    if (u == null) broken.add(b); else fz[b] = (fz[b] ?? 0) + u;
  }
  for (let b = 0; b < nb; b++) fz[b] = broken.has(b) ? null : sig(fz[b], 4);

  return {
    days: Math.round((fees ? Math.min(days, fees.days) : days) * 100) / 100, partial: partial || (fees != null && fees.days * DAY < W - step),
    volUsd, lpFeesUsd, protocolFeesUsd, feeSrc: fees ? fees.src : null, priceSrc: fees && lpFeesUsd != null ? fees.priceSrc : null, swaps, traders,
    // the fees no swap paid; the days nothing proves, when the window's fees are held back for them (only then)
    oneOff, ...(unproven != null ? { unproven } : {}),
    sigma, sigBasis, range: r, rerangeDays,
    // feeAprMap: the fee APR by today's map (the figure before 26 Dec 2026); mapGap: it ÷ feeApr, only when 2× or more apart;
    // metUsd: the capital over ±r the window's swaps really shared their fees with; inShare: the part of its fees paid while the
    // position was in range; feeOnce: earned once from fees no swap paid, a fraction of the ticket (not a yearly rate)
    // doubt: the window's days whose fees do not bear out the counters (with feeApr null: too many, so no figure)
    feeAprMap, ...(mapGap != null ? { mapGap: sig(mapGap, 3) } : {}), ...(doubt ? { doubt: Math.round(doubt * 100) / 100 } : {}), metUsd: own && own.y > 0 ? sig((lpFeesUsd - (oneOff?.usd ?? 0)) / own.y, 6) : null,
    inShare: own ? sig(own.inShare, 4) : null, ...(own && own.once > 0 ? { feeOnce: sig(own.once / ticket, 4) } : {}),
    inRangeUsd, feeApr, lvr, swapCost, gas, net, edge, aggApr, top3Share, netEx3,
    parkedAvg, strandedShare, markout, flow,
    gem, pattern: g.pattern, burst: g.burst, daily: gDaily, lenses, spark: { px, fees: fz },
  };
}

// Every window in the config: { '24h': Window|null, '7d': …, '30d': … }.
export function allWindows(input, opts) {
  const ws = Array.isArray(input?.config?.windows) && input.config.windows.length ? input.config.windows : DEFAULT_WINDOWS;
  return Object.fromEntries(ws.map((w) => [w, windowMetrics({ ...input, window: w }, opts)]));
}
