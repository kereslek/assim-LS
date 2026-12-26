// The ends check (owner, 25 Dec 2026: "always double check the top 10% if they make sense ... and the bottom 10%"): for every
// figure the page ranks by, the top and the bottom 10% of the pools that have a value, each with ONE verdict, judged on the
// figures this branch's code makes from the sealed store (scripts/aprround.mjs remake), not on the published ones. Read-only.
//   confirmed    an outside source agrees over the same period, or our own swap days cover the period
//   explained    real, and one named thing drives it (a one-off, a single day, capital that left, a tiny base, a method limit)
//   wrong        contradicted by an outside source, the chain's own counters or the figure's own parts
//   unconfirmed  nothing to check against. Never counted as fine, whatever else explains it
// A figure is as good as its worst input: fees (F), pool value (T), the value in range (V), volatility (S), checks that ran.
// Run: diag.yml parts=round1, pool=ends. Public log: as aprround.mjs (counts, ratios, nameGuard's names). The ticket is never
// printed nor to be worked out: a named pool's fee and net APR show as a band; a pool not named shows its cause only.
import { runChecks, boundCheck, cmp, isNum, quant, nameGuard, remake, spanOf, tvlOf, hours24, CHECKS } from './aprround.mjs';
import { sigmaHours, sigmaOf, counterSpans, countersOver, PARTS, PROOF } from '../lib/windows.mjs';
import { reportOwn, againstSwaps, reportSwaps } from './aprown.mjs';
import { suggestRange, lvrApr, rerangesPerYear, swapCostPerRerange } from '../lib/economics.mjs';
import { valueInRange, ticksForLog } from '../lib/v3math.mjs';

const H = 3600e3, DAY = 86400e3, DAYS = { '24h': 1, '7d': 7, '30d': 30 }, WK = Object.keys(DAYS);
const sum = (a) => a.reduce((x, y) => x + y, 0), med = (a) => quant(a, 0.5);
export const ENDS = Object.freeze({ share: 0.1, min: 10, cover: 0.9, fees24: 0.2, tiny: 25e3, oneOff: 0.25, moved: 2, sigmaNet: 0.25, sigmaAbs: 0.1, method: 2 });
export const FIGS = [
  { id: 'gem', name: 'gem score', wins: WK, of: (v, k) => v.gem[k] },
  { id: 'feeApr', name: 'fee APR', wins: WK, of: (v, k) => v.w[k]?.feeApr },
  { id: 'net', name: 'net APR', wins: WK, of: (v, k) => v.w[k]?.net },
  { id: 'aggApr', name: 'aggregator APR', wins: WK, of: (v, k) => v.w[k]?.aggApr },
  { id: 'fees', name: 'LP fees a day', wins: ['24h', '7d'], of: (v, k) => perDay(v.w[k], 'lpFeesUsd') },
  { id: 'vol', name: 'volume a day', wins: ['24h', '7d'], of: (v, k) => perDay(v.w[k], 'volUsd') },
  { id: 'tvl', name: 'pool value', wins: ['now'], of: (v) => tvlOf(v.p) },
];
const perDay = (w, f) => (w && isNum(w[f]) && w.days > 0 ? w[f] / w.days : null);

// ---- the ends ---------------------------------------------------------------------------------------------------------
// items [{ v, x }] → { n, k, top, bottom, zeros, middle }: k = 10% (at least `min`, at most a third). A tie at the cut is taken
// whole; where the zeros alone fill the bottom they are a group of their own (zeros) and the bottom is the lowest k above them.
export function endsOf(items, { share = ENDS.share, min = ENDS.min } = {}) {
  const l = items.filter((i) => isNum(i.x)).sort((a, b) => b.x - a.x), n = l.length, k = Math.min(Math.floor(n / 3), Math.max(min, Math.ceil(share * n)));
  if (k < 1) return { n, k: 0, top: [], bottom: [], zeros: [], middle: l };
  const top = l.filter((i) => i.x >= l[k - 1].x && i.x !== 0), z = l.filter((i) => i.x === 0), neg = l.filter((i) => i.x < 0).length;
  const own = z.length > 0 && neg < k && neg + z.length > k, zeros = own ? z : [], low = l.filter((i) => !(own && i.x === 0) && !top.includes(i));
  const cut = low.length ? low[Math.max(0, low.length - k)].x : null, bottom = low.filter((i) => i.x <= cut).reverse(), used = new Set([...top, ...zeros, ...bottom]);
  return { n, k, top, bottom, zeros, middle: l.filter((i) => !used.has(i)) };
}

// ---- one pool as the new code shows it ----------------------------------------------------------------------------------
// r: remake's record; kind: which of its figures ('now': this branch's; 'map': the same with the fee APR by today's map); the score
// moves by what the new rules change in the remade one (the remake lacks two small inputs): against the rules the pass had
const baseOf = (w) => (!w ? 'old' : 'feeAprMap' in w ? 'now' : 'oneOff' in w ? 'map' : 'old');
export function viewOf(p, r, X, config = {}, kind = 'now') {
  const w = {}, gem = {};
  for (const k of WK) {
    const o = p.w?.[k] ?? null, n = r?.w?.[k]?.[kind] ?? null, old = r?.w?.[k]?.[baseOf(o)] ?? null;
    w[k] = !o ? null : !n ? o : { ...o, ...Object.fromEntries(['days', 'partial', 'lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'feeSrc', 'priceSrc', 'aggApr', 'feeApr', 'net', 'edge', 'oneOff', 'unproven', 'inRangeUsd'].map((f) => [f, n[f] ?? null])), ...(kind === 'now' ? Object.fromEntries(['feeAprMap', 'mapGap', 'metUsd', 'inShare', 'feeOnce', 'doubt'].map((f) => [f, n[f] ?? null])) : {}) };
    const a = o?.gem?.total, b = old?.gem?.total, c = n?.gem?.total;
    gem[k] = p.verified === false || !isNum(a) ? null : !r ? a : !isNum(c) ? null : isNum(b) ? Math.min(100, Math.max(0, a + c - b)) : c;
  }
  const q = { ...p, w };
  return { p: q, w, gem, X, r, remade: !!r, kind, config, R: runChecks(q, X) };
}

// ---- the inputs, each ok | bad | none with its reason ---------------------------------------------------------------------
const ok = (src) => ({ s: 'ok', src }), bad = (why) => ({ s: 'bad', why }), nil = (why) => ({ s: 'none', why });
const lpRate = (p) => (isNum(p.lpFeePct) && p.lpFeePct > 0 ? p.lpFeePct / 100 : null);
const rowsOf = (v, k) => { const s = v.r?.series; if (!s) return []; const now = v.r.now, a = now - DAYS[k] * DAY - (k === '30d' ? DAY : H); return [...new Map([...(s.d || []), ...(s.h || []), v.r.cur].filter((x) => x && x.t >= a && x.t <= now).map((x) => [x.t, x])).values()].sort((x, y) => x.t - y.t); };
const memo = (v, key, f) => { v.memo = v.memo || {}; return key in v.memo ? v.memo[key] : (v.memo[key] = f()); };
// The pool's own fee counters over the window, no liquidity figure in them: { moved, apr } (apr: what a position over the page's
// range, always in range, earned; the ticket's own dilution against the window's median liquidity counted), or null (no rows)
export const counters = (v, k) => memo(v, `c${k}`, () => {
  const rows = rowsOf(v, k).filter((x) => x.fg0 != null && x.fg1 != null), a = rows[0], b = rows.at(-1); if (!a || !b || b.t - a.t < 0.5 * DAYS[k] * DAY) return null;
  const d = [BigInt.asUintN(256, b.fg0 - a.fg0), BigInt.asUintN(256, b.fg1 - a.fg1)], moved = d[0] > 0n || d[1] > 0n, p = v.p, w = v.w[k], cur = v.r.cur;
  const L = med(rows.filter((x) => x.L != null).map((x) => Number(x.L))), now = cur.L != null ? Number(cur.L) : null;
  const out = { moved, apr: null, drained: L > 0 && now != null ? now / L : null, usd: null };
  if (!(p.t0?.usd > 0) || !(p.t1?.usd > 0) || !Number.isInteger(p.t0?.dec) || !Number.isInteger(p.t1?.dec)) return out;
  const per = [Number(d[0]) / 2 ** 128 / 10 ** p.t0.dec * p.t0.usd, Number(d[1]) / 2 ** 128 / 10 ** p.t1.dec * p.t1.usd], fee = per[0] + per[1];
  out.usd = L != null ? fee * L : null;
  if (!(w?.range > 0) || cur.sqrtPriceX96 == null || !Number.isInteger(cur.tick)) return out;
  const t = Math.max(1, Math.round(ticksForLog(w.range))), perL = Number(valueInRange(1n, cur.tick - t, cur.tick + t, Number(cur.sqrtPriceX96) / 2 ** 96, p.t1.dec)) * p.t1.usd;
  if (perL > 0) out.full = (365 * fee * DAY) / (b.t - a.t) / perL; // before the ticket's own share: no position over the range earned more
  if (perL > 0 && L > 0) out.apr = out.full * (L / (L + v.X.live.ticket / perL));
  return out;
});
// the last settled days of the window: [{ t, fee, feeSrc, gt, volSrc }]
const daysOf = (v, k) => (k === '24h' ? [] : v.X.days30.slice(-DAYS[k]));
const ownOff = (v, k) => { const S = spanOf(v.p, v.X, k); return !!S && S.all.length > 0 && S.all.every((x) => x.feeSrc === 's') && v.R[`days-${k}`]?.ok === false; };
const covered = (w) => (w?.feeSrc && w.days > 0 ? (w.feeSrc.s ?? 0) / w.days : 0);
// yes / no from outside for the window's fees or volume
function outside(v, k, what) {
  const { p, X, R } = v, w = v.w[k], yes = [], no = [], put = (r, name) => { if (r?.ok === true) yes.push(name); else if (r?.ok === false) no.push([name, r.ratio]); };
  if (k === '24h') {
    // the pass's own verdict read the same day's swaps at the same moment
    const c = (id) => { const x = (p.checks || []).find((y) => y.id === id)?.ok; return x == null ? null : { ok: x, ratio: null }; };
    if (what === 'fees' && !p.dynamicFee) put(c('fees-vs-aggregator'), 'DexScreener'); else put(c('volume-vs-aggregator'), 'DexScreener');
    const g = X.hour?.gt24;
    if (isNum(g)) put(what === 'vol' ? cmp(w.volUsd, g, ENDS.fees24) : p.dynamicFee ? null : cmp(isNum(w.lpFeesUsd) ? w.lpFeesUsd - (w.oneOff?.usd ?? 0) : null, lpRate(p) == null ? null : g * lpRate(p), ENDS.fees24), 'GeckoTerminal');
    if (!yes.length && !no.length) put(R['ds-now'], 'DexScreener now');
  } else {
    if (what === 'fees') put(R[`gt-${k}`], 'GeckoTerminal');
    else put(boundCheck(p, X, k, { of: (x) => (isNum(x.gt) ? x.gt : x.volSrc === 's' && x.vol === 0 ? 0 : null), w: (z) => z.volUsd, tol: 0.1 }), 'GeckoTerminal');
    if (k === '7d' && X.llama?.vol7 > 0 && R['llama-volume']?.ok === true) yes.push('DefiLlama'); // another clock: it can agree, not contradict
  }
  return { yes, no };
}
const cents = (v, usd) => { const r = lpRate(v.p), l = [v.X.ds?.volumeUsd24h, v.X.hour?.gt24].filter(isNum).map((x) => x * r); return r != null && l.length > 0 && [usd, ...l].every((x) => x < PROOF.minUsd); };
const x1 = (r) => (isNum(r) ? ` x${r >= 100 || r < 0.01 ? r.toExponential(0) : r.toFixed(r < 10 ? 1 : 0)}` : '');
export const feesOk = (v, k, what = 'fees') => memo(v, `f${k}${what}`, () => {
  const w = v.w[k], x = w?.[what === 'vol' ? 'volUsd' : 'lpFeesUsd'], cov = covered(w);
  if (!isNum(x)) return nil('no fees window');
  if (v.p.stale) return nil('carried from an older pass');
  if (!v.remade) return nil('not made again here (its last rows were not read)');
  if (v.R['swap-rate']?.ok === false) return bad(`the LP fee setting is not what the week's swaps paid${x1(v.R['swap-rate'].ratio)}`);
  const c = counters(v, k), o = outside(v, k, what);
  if (x === 0) {
    if (c?.moved && c.usd >= 1 && !(what === 'vol')) return bad('a 0 while the pool\'s own fee counters moved');
    if (o.no.length && !o.yes.length) return bad(`a 0 where ${o.no[0][0]} has trades`);
    if (c && !c.moved) return ok('counters'); // the chain's counters stood still
    if (o.yes.length) return ok('outside');
    return cov >= ENDS.cover && w.swaps !== null ? ok('swaps') : c && lpRate(v.p) == null ? ok('counters') : nil('a 0 with nothing read behind it');
  }
  if (what === 'fees' && ownOff(v, k)) return bad(`our own settled swap days say otherwise${x1(v.R[`days-${k}`].ratio)}`);
  const no = o.no.map(([n, r]) => `${n}${x1(r)}`).join(' and '), gift = isNum(w.oneOff?.usd) && w.lpFeesUsd > 0 && w.oneOff.usd / w.lpFeesUsd >= 0.1;
  if (o.yes.length && (!o.no.length || cov >= ENDS.cover)) return ok('outside');
  // cents on a dead pool: ours and every outside figure under a dollar of LP fees that day (lib/windows.mjs PROOF minUsd) say the same,
  // whatever their ratio (26 Dec 2026: two swaps of 9 cents, whose fees are 1 or 2 whole units of an 8-decimal token, read x0.8)
  if (k === '24h' && o.no.length && cents(v, what === 'vol' ? x * (lpRate(v.p) ?? NaN) : x)) return ok('outside');
  if (o.yes.length) return nil('the outside sources disagree with each other');
  if (o.no.length > 1) return bad(`contradicted by ${no}`);
  if (o.no.length) return gift && cov >= ENDS.cover ? ok('swaps') : cov >= ENDS.cover ? nil(`one outside source differs from swaps read whole`) : bad(`contradicted by ${no}, the days partly from the counters`);
  if (cov < ENDS.cover) return nil('part of the days from the fee counters, no outside source');
  const m = v.p.marketRatio;
  return !isNum(m) ? nil('swaps read, but the token price has no second source') : ok('swaps');
});
export const valueOk = (v) => memo(v, 't', () => {
  const { p, R } = v, t = tvlOf(p), l = [R['tvl-ds'], R['tvl-llama'], cmp(t, p.aggUsd > 0 ? p.aggUsd : null, 0.15)].filter((x) => x?.ok != null), yes = l.filter((x) => x.ok).length;
  if (!isNum(t)) return nil('pool value unread');
  if (p.stale) return nil('carried from an older pass');
  if (yes && yes * 2 >= l.length) return ok('outside'); // one that agrees against two that do not is no confirmation
  // nothing on the map: an empty pool when the active liquidity is 0 too and nobody counts more; else a hook holds the capital
  if (t < 1 && l.length) return bad(`nothing on the map while an outside source counts a value${p.hooks ? ' (a hook keeps the capital elsewhere)' : ''}`);
  // the liquidity at the price, a read of its own, spread over 10% either side: dust too, so the pool is empty
  if (t < 1 && v.r?.cur?.L != null) {
    const { cur } = v.r, d = Number(cur.L) === 0 ? 0 : cur.sqrtPriceX96 != null && Number.isInteger(cur.tick) && Number.isInteger(p.t1?.dec) && p.t1.usd > 0 ? Number(valueInRange(cur.L, cur.tick - 1000, cur.tick + 1000, Number(cur.sqrtPriceX96) / 2 ** 96, p.t1.dec)) * p.t1.usd : null;
    return p.hooks ? nil('nothing on the map; a hook may keep the capital elsewhere') : d != null && d < 10 ? ok('chain') : nil('next to nothing on the map, yet liquidity at the price');
  }
  const twice = p.v === 3 && R['tvl-map']?.ok === true && isNum(p.marketRatio) && Math.abs(p.marketRatio - 1) <= 0.1;
  if (l.length > 1 && !yes && !twice) return bad(`the outside sources give another pool value${x1(l[0].ratio)}`);
  if (twice && !yes) return ok('chain'); // the balances and the positions' map, two reads of the chain, at a price the pool itself trades at
  return l.length ? nil(yes ? 'the outside sources disagree on the pool value' : 'the one outside source gives another pool value') : nil('pool value: no second source');
});
export const rangeOk = (v, k) => memo(v, `v${k}`, () => {
  const w = v.w[k], V = w?.inRangeUsd, T = valueOk(v), c = counters(v, k);
  if (!isNum(V)) return nil('value in range unread');
  if (v.R['range-map']?.ok === false) return bad('more value in range than the whole map holds');
  // the value in range comes from the map: the map against the outside sources, whatever the balances say
  const { X, p } = v, mapOut = p.mapUsd > 0 && [X.ds?.reserveUsd, X.llama?.tvl, p.aggUsd].some((x) => cmp(p.mapUsd, x > 0 ? x : null, 0.15).ok === true);
  const map = v.p.v === 4 || v.R['tvl-map']?.ok === true, near = c?.apr > 0 && w.feeApr > 0 && w.feeApr / c.apr >= 0.5 && w.feeApr / c.apr <= 2;
  if (mapOut) return ok('outside');
  if (T.s === 'ok' && map) return ok(T.src);
  if (near) return ok('counters');
  return T.s === 'ok' ? nil('the map holds far less than the balances') : T;
});
// The position's own fee APR (lib/ownfees.mjs) reads the fee counters, not the map. A second read of the same days: the pass's own
// check that the swaps, one by one, reproduce the counters' growth along their price path ('fee-identity', the last day's), or the
// swaps' fees against the counters' over the window's settled swap days with hourly rows (24h: over the replay), the median day.
export const yieldOk = (v, k) => memo(v, `y${k}`, () => {
  const w = v.w[k], id = (v.p.checks || []).find((c) => c.id === 'fee-identity')?.ok ?? null;
  if (!isNum(w?.feeApr)) return nil('fee APR blank');
  if (v.R['fee-own']?.ok === false && v.R['fee-own'].win === k) return bad('the position\'s fees are not their own parts put together');
  const c0 = counters(v, k); // worked out a second way (first and last row, today's prices, always in range, no share of its own)
  if (c0?.full > 0 && w.feeApr > 1.5 * c0.full) return bad(`more than the pool's own counters paid any position over this range${x1(w.feeApr / c0.full)}`);
  const { r, p } = v, all = [...new Map([...(r?.series?.d || []), ...(r?.series?.h || []), r?.cur].filter((x) => x && x.fg0 != null && x.fg1 != null && x.L != null).map((x) => [x.t, x])).values()].sort((a, b) => a.t - b.t);
  const sp = counterSpans(all, PARTS), usd = (a) => (a[0] / 10 ** p.t0.dec) * p.t0.usd + (a[1] / 10 ** p.t1.dec) * p.t1.usd, l = [], T = r?.now;
  if (p.t0?.usd > 0 && p.t1?.usd > 0 && Number.isInteger(p.t0?.dec) && Number.isInteger(p.t1?.dec)) {
    if (k === '24h') { const c = countersOver(sp, T - DAY, T), f = perDay(w, 'lpFeesUsd'); if (c.ms > 0.9 * DAY && f >= 1) l.push(usd(c.raw) / f); }
    else for (const [d, a] of r?.newDays || []) { const c = countersOver(sp, d, d + DAY); if (d >= T - DAYS[k] * DAY && c.fine && c.ms > 0.9 * DAY && usd(a) >= 1) l.push(usd(c.raw) / usd(a)); }
  }
  const m = med(l);
  if (w.doubt > 0 && c0?.apr > 0 && w.feeApr < 0.8 * c0.apr) return nil('a floor: on some days the fees do not bear out the counters');
  if (c0?.apr > 0 && w.feeApr < 0.5 * c0.apr * (w.inShare ?? 1) * (1 - Math.min(1, w.oneOff && w.lpFeesUsd > 0 ? w.oneOff.usd / w.lpFeesUsd : 0))) return nil('the counters, read a second way, give twice the figure');
  if (id === true) return ok('the swaps reproduce the counters');
  if (m > 0 && Math.abs(m - 1) <= 0.25) return ok('swaps and counters agree');
  if (id === false && l.length && !(m >= 0.5 && m <= 2)) return bad(`the fee counters and the swaps contradict each other${x1(m)}`);
  return nil('the fee counters have no second read');
});
// σ against estimates that do not use its own source: the pool's own hours and daily closes on chain, the market's daily closes.
// Judged by what it does to the net: a
// difference that moves the net by less than a quarter (or 10 points) is none
const costs = (v, s, chain = v.p.chain) => { const p = v.p, r = suggestRange(s, v.config.holdDays?.[chain]), n = r == null ? null : rerangesPerYear(s, r), q = swapCostPerRerange(p.feeTier, p.routeTier ?? null), T = v.X.live; return n == null || q == null || !isNum(T.gasUsd) || !(T.ticket > 0) ? null : lvrApr(s, r) + n * q + (n * T.gasUsd) / T.ticket; };
export const sigmaRefs = (v, k) => memo(v, `s${k}`, () => {
  if (!v.r?.series) return [];
  const w = v.w[k], now = v.r.now, a = now - DAYS[k] * DAY, out = [], rows = rowsOf(v, k), h = (v.r.series.h || []).filter((x) => x.t >= a - H && x.t < now), put = (id, s) => { if (isNum(s)) out.push({ id, s }); };
  // a pool that hardly trades shows its last trade, not the price: its own estimates then say nothing
  const alive = v.p.w?.['24h']?.swaps >= 10 && !v.p.offMarket;
  if (alive && w?.sigBasis !== '1h-pool') put('the pool\'s own hours', sigmaHours({ rows: [...h, v.r.cur], from: a - H, to: now, minDays: 0.4 * Math.min(14, DAYS[k]) })?.sigma);
  if (alive && k !== '24h' && w?.sigBasis !== '1d') put('the pool\'s daily closes', sigmaOf(rows.filter((x, i, l) => i === l.length - 1 || !l[i + 1] || Math.floor(l[i + 1].t / DAY) !== Math.floor(x.t / DAY)), { minReturns: 5 }));
  const u = v.usdHist, W = v.marketAt;
  if (k !== '24h' && u?.[0] && u?.[1] && W) { const l = []; for (let d = Math.ceil(a / DAY) * DAY; d <= now; d += DAY) { const x = W(u[0], d), y = W(u[1], d); if (x > 0 && y > 0) l.push(Math.log(x / y)); } if (l.length >= 6) put('the market\'s daily closes', Math.sqrt(sum(l.slice(1).map((x, i) => (x - l[i]) ** 2)) / (l.length - 1))); }
  // another pool of the same pair that trades: its own hours
  for (const o of v.pair || []) if (o !== v && o.r?.series && o.p.w?.['24h']?.swaps >= 30 && !o.p.offMarket) { const x = sigmaHours({ rows: [...(o.r.series.h || []).filter((y) => y.t >= a - H && y.t < now), o.r.cur], from: a - H, to: now, minDays: 0.4 * Math.min(14, DAYS[k]) })?.sigma; if (isNum(x)) { put('another pool of the pair', x); break; } }
  return out;
});
// how far two honest estimates of one window's volatility stray: up to near they agree, past far (two or more of them) they contradict
const SPREAD = { '24h': [1.6, 2.5], '7d': [1.4, 2], '30d': [1.25, 1.6] };
export const sigmaOk = (v, k) => memo(v, `S${k}`, () => {
  const w = v.w[k], refs = sigmaRefs(v, k), c = isNum(w?.sigma) ? costs(v, w.sigma) : null;
  if (!isNum(w?.net) || c == null) return nil('no volatility');
  if (['lvr', 'swap-cost', 'gas', 'net-apr'].some((id) => v.R[id]?.ok === false && v.R[id].win === k)) return bad('a cost part does not add up');
  const d = refs.map((x) => ({ ...x, d: Math.abs((costs(v, x.s) ?? c) - c), far: x.s > 0 && w.sigma > 0 ? Math.exp(Math.abs(Math.log(w.sigma / x.s))) : Infinity })).sort((x, y) => x.d - y.d)[0];
  if (!d) return nil('volatility: no second estimate');
  if (d.far <= SPREAD[k][0] || d.d <= Math.max(ENDS.sigmaAbs, ENDS.sigmaNet * Math.abs(w.net))) return ok('second estimate');
  return refs.length > 1 && d.far >= SPREAD[k][1] ? bad(`volatility input ${w.sigma > d.s ? 'above' : 'below'} every other estimate${x1(d.s > 0 ? w.sigma / d.s : null)}`) : nil('volatility: the estimates differ enough to move the net');
});

// ---- what drives a real extreme ------------------------------------------------------------------------------------------
// The loss the model books against the swaps there were: LVR in USD a day on the value in range ÷ the day's volume, in days of σ.
// Above 1 every traded dollar would have had to lose a whole day's move: the pool did not trade enough to lose it.
export const lossRate = (v, k) => { const w = v.w[k], vol = perDay(w, 'volUsd'), V = w?.metUsd > 0 ? w.metUsd : w?.inRangeUsd; return isNum(w?.lvr) && isNum(V) && w.sigma > 0 && isNum(vol) ? (vol > 0 ? (w.lvr * V) / 365 / vol / w.sigma : w.lvr * V > 0 ? Infinity : 0) : null; };
const own = (v) => v.kind === 'now';
export function driversOf(v, fig, k, side) {
  const out = [], w = v.w[k], p = v.p, add = (c, s) => { if (c) out.push(s); }, top = side === 'top', rate = ['feeApr', 'net', 'gem'].includes(fig);
  if (fig === 'tvl') { add(!top && tvlOf(p) < 1, 'an empty pool'); add(p.offMarket, 'the pool trades off the market price'); return out; }
  const f = perDay(w, 'lpFeesUsd'), f7 = perDay(v.w['7d'], 'lpFeesUsd'), d = daysOf(v, k).map((x) => x.fee).filter(isNum), day = d.length >= 4 && sum(d) > 0 ? Math.max(...d) / sum(d) : 0;
  add(!lpRate(p) && !p.dynamicFee && f === 0, 'the LP fee is 0% (a hook takes the fee, or none is charged)');
  add(w?.oneOff && w.lpFeesUsd > 0 && w.oneOff.usd / w.lpFeesUsd >= ENDS.oneOff, 'fees no swap paid (a flash loan or a donation)');
  add(k === '24h' && w?.burst?.oneTrader > 0.5, 'one trader paid over half of the day');
  add(top && (k === '24h' ? f > 0 && f7 > 0 && f / f7 >= 3 : day >= (k === '7d' ? 0.5 : 0.3)), k === '24h' ? 'a burst: the day is 3x or more the week\'s average' : 'one day earned most of it');
  add(!top && k === '24h' && f7 > 0 && f / f7 <= 1 / 3, 'a quiet day: a third or less of the week\'s average');
  if (rate) {
    const c = counters(v, k), m = c?.apr > 0 && w?.feeApr > 0 ? w.feeApr / c.apr : null;
    const V = own(v) ? w?.metUsd : w?.inRangeUsd;
    add(!own(v) && c?.drained != null && c.drained <= 1 / ENDS.moved && top, 'capital left: the window\'s fees over today\'s smaller capital');
    add(!own(v) && c?.drained >= ENDS.moved && !top, 'capital came: the window\'s fees over today\'s larger capital');
    add(top && isNum(V) && V < ENDS.tiny, own(v) ? 'tiny capital met by the swaps' : 'tiny capital in range');
    add(top && m >= ENDS.method, 'method: by the pool\'s own counters a position over this range earned half of it or less');
    add(!top && m != null && m <= 1 / ENDS.method, 'method: by the pool\'s own counters a position over this range earned twice it or more');
  }
  if (fig === 'aggApr') { const t = daysOf(v, k).map((x) => x.tvl).filter((x) => x > 0), r = t.length >= 4 ? tvlOf(p) / (sum(t) / t.length) : null; add(top && r != null && r <= 1 / ENDS.moved, 'capital left: the window\'s fees over today\'s smaller capital'); add(!top && r >= ENDS.moved, 'capital came: the window\'s fees over today\'s larger capital'); }
  if (!top && (fig === 'net' || fig === 'gem') && isNum(w?.net) && w.net < 0) {
    add(lossRate(v, k) > 1, 'method: the LVR charged is more than the pool\'s few trades could have cost');
    add(isNum(w.gas) && w.gas + w.swapCost > w.lvr, 're-range costs (swaps and gas) outweigh the LVR');
    add(k === '24h' && v.w['30d']?.sigma > 0 && w.sigma / v.w['30d'].sigma >= 2, 'a volatile day: twice the month\'s volatility or more');
  }
  if (fig === 'gem' && !top) add((w?.gem?.why?.dn?.length ?? 0) > 0, 'points lost to data checks that did not run');
  add(w && w.days < 0.9 * DAYS[k], 'a young pool: the window is not full');
  add(p.offMarket, 'the pool trades off the market price');
  return out;
}
// the input that puts it there, against the median pool
export function inputOf(v, fig, k, side, mid) {
  const w = v.w[k], s = side === 'top' ? 1 : -1, z = (x, m) => (x > 0 && m > 0 ? s * Math.log(x / m) : x === 0 ? -s * 9 : 0), F = z(perDay(w, 'lpFeesUsd'), mid.F);
  if (fig === 'feeApr') { const V = -z(own(v) ? w.metUsd : w.inRangeUsd, mid.V); return F >= V ? (s > 0 ? 'high fees' : 'low fees') : s > 0 ? 'little value in range' : 'much value in range'; }
  if (fig === 'aggApr') { const V = -z(tvlOf(v.p), mid.T); return F >= V ? (s > 0 ? 'high fees' : 'low fees') : s > 0 ? 'a small pool value' : 'a large pool value'; }
  if (fig === 'net') return s > 0 ? (w.feeApr > 0.1 ? 'fees above the costs' : 'hardly any cost (low volatility)') : w.lvr >= w.swapCost + w.gas ? 'LVR (volatility)' : 're-range costs';
  if (fig === 'gem') { const y = w.gem?.why ?? {}; return s > 0 ? 'score' : y.yz ? 'net at or below zero' : 'low parts'; }
  return null;
}

// ---- the verdict ---------------------------------------------------------------------------------------------------------
export function judge(v, fig, k, side, { cut = null } = {}) {
  const w = v.w[k], zero = w?.lpFeesUsd === 0, l = [];
  if (fig === 'tvl') l.push(valueOk(v));
  else {
    l.push(feesOk(v, k, fig === 'vol' ? 'vol' : 'fees'));
    if (fig === 'aggApr' && !zero) l.push(valueOk(v));
    if (['feeApr', 'net', 'gem'].includes(fig) && !zero) l.push(own(v) ? yieldOk(v, k) : rangeOk(v, k));
    if (fig === 'gem' && k === '24h' && own(v) && v.w['7d']?.lpFeesUsd > 0) l.push(yieldOk(v, '7d')); // its yield reads the 7-day window
    if (fig === 'net' || fig === 'gem') l.push(sigmaOk(v, k));
    if (['agg-apr', 'fee-apr'].some((id) => v.R[id]?.ok === false && v.R[id].win === k) && fig !== 'fees' && fig !== 'vol') l.push(bad('the figure is not its own parts put together'));
    if (fig === 'gem') {
      if (k === '24h') l.push(feesOk(v, '7d')); // its yield reads the 7-day window
      const dn = w.gem?.why?.dn?.length ?? 0;
      const y = w.gem?.why ?? {}, raw = [w.gem?.yield, w.gem?.thinness, w.gem?.flow, w.gem?.staying].every(isNum) ? w.gem.yield + w.gem.thinness + w.gem.flow + w.gem.staying - 10 * (y.wn?.length ?? 0) : v.gem[k] + 5 * dn;
      if (side === 'bottom' && cut != null && dn > 0 && raw >= cut) l.push(nil('low only by the points lost to data checks that did not run'));
    }
  }
  const D = driversOf(v, fig, k, side), b = l.find((x) => x.s === 'bad'), n = l.find((x) => x.s === 'none');
  if (b) return { verdict: 'wrong', why: b.why, drivers: D };
  if (n) return { verdict: 'unconfirmed', why: n.why, drivers: D };
  return D.length ? { verdict: 'explained', why: D[0], drivers: D } : { verdict: 'confirmed', why: l.map((x) => x.src).includes('swaps') ? 'our own swap days' : 'outside', drivers: D };
}
export const FINE = new Set(['confirmed', 'explained']);
const V4 = ['confirmed', 'explained', 'wrong', 'unconfirmed'];

// every ranked list judged: [{ fig, k, n, cutN, top, bottom, zeros, middle }] (each entry { v, x, verdict, why, drivers })
export function judgeAll(views, o = {}) {
  const out = [];
  for (const f of FIGS) for (const k of f.wins) {
    const all = views.map((v) => ({ v, x: f.of(v, k) ?? null })), E = endsOf(all, o), cut = med(all.map((i) => i.x)); // cut: the median pool's figure
    const j = (l, side) => l.map((i) => ({ ...i, ...judge(i.v, f.id, k, side, { cut }) }));
    out.push({ fig: f.id, name: f.name, k, n: E.n, cutN: E.k, top: j(E.top, 'top'), bottom: j(E.bottom, 'bottom'), zeros: j(E.zeros, 'bottom'), middle: j(E.middle, 'middle') });
  }
  return out;
}
export const tally = (l) => Object.fromEntries(V4.map((x) => [x, l.filter((i) => i.verdict === x).length]));

// ---- the report ------------------------------------------------------------------------------------------------------------
const r2 = (x) => (!isNum(x) ? '-' : Math.abs(x) >= 100 || (x !== 0 && Math.abs(x) < 0.01) ? x.toExponential(1) : x.toFixed(2)), q5 = (a) => { const b = a.filter(isNum); return b.length >= 5 ? `${[0.05, 0.25, 0.5, 0.75, 0.95].map((q) => r2(quant(b, q))).join(' / ')} (${b.length})` : 'too few'; };
const usd = (x) => (x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${x.toFixed(x < 10 ? 2 : 0)}`), pc = (x) => `${(100 * x).toFixed(Math.abs(x) < 0.1 ? 2 : 0)}%`;
const BANDS = [-10, -3, -1, -0.3, -0.1, 0, 0.1, 0.3, 1, 3, 10], bp = (x) => `${(100 * x).toLocaleString('en-US')}%`;
export const band = (x) => { const i = BANDS.findIndex((b) => x < b); return i === 0 ? `below ${bp(BANDS[0])}` : i < 0 ? `over ${bp(BANDS.at(-1))}` : `${bp(BANDS[i - 1])} to ${bp(BANDS[i])}`; };
const show = (fig, x) => (fig === 'gem' ? String(Math.round(x)) : fig === 'feeApr' || fig === 'net' ? band(x) : fig === 'aggApr' ? pc(x) : usd(x));
// ratios only: the shown fee APR against the pool's own counters, today's liquidity against the window's, the biggest day, the day's
// measured markout against the fees, the volatility against the nearest other estimate
const detail = (v, k) => {
  const w = v.w[k], c = counters(v, k), d = daysOf(v, k).map((x) => x.fee).filter(isNum), mk = v.p.w?.['24h']?.markout, s = w?.sigma > 0 ? sigmaRefs(v, k).filter((x) => x.s > 0).map((x) => w.sigma / x.s).sort((a, b) => Math.abs(Math.log(a)) - Math.abs(Math.log(b)))[0] : null;
  return [c?.apr > 0 && w?.feeApr > 0 && `shown/counters ${r2(w.feeApr / c.apr)}`, w?.feeAprMap > 0 && w.feeApr > 0 && `by the map ${Number((w.feeAprMap / w.feeApr).toPrecision(2))}x`, isNum(c?.drained) && Math.abs(Math.log(c.drained || 1e-9)) > 0.3 && `liquidity now/window ${r2(c.drained)}`, d.length >= 4 && sum(d) > 0 && `biggest day ${pc(Math.max(...d) / sum(d))}`, isNum(mk) && `markout/fee ${r2(mk)}`, isNum(s) && `volatility ${r2(s)}`].filter(Boolean).join(', ');
};
export function reportEnds(views, { say, name, each = 5 } = {}) {
  const J = judgeAll(views), t4 = (l) => { const t = tally(l); return V4.map((x) => t[x]).join(' / '); }, un = (l) => (l.length ? `${Math.round((100 * l.filter((i) => !FINE.has(i.verdict)).length) / l.length)}%` : '-');
  say(`\nG. THE TOP AND THE BOTTOM 10% of every ranked figure, on the new code's figures: ${views.length} pools, ${views.filter((v) => v.remade).length} made again; confirmed / explained / wrong / unconfirmed; "zeros" = the pools at exactly 0 where they fill the bottom (then the bottom is the lowest above 0)`);
  for (const L of J) say(`${L.fig} ${L.k}: ${L.n} pools ranked; top ${L.top.length}: ${t4(L.top)}; bottom ${L.bottom.length}: ${t4(L.bottom)}${L.zeros.length ? `; zeros ${L.zeros.length}: ${t4(L.zeros)}` : ''}; middle ${L.middle.length}: ${t4(L.middle)}; not fine: top ${un(L.top)}, bottom ${un([...L.bottom, ...L.zeros])}, middle ${un(L.middle)}`);
  const group = (l, f) => { const m = new Map(); for (const i of l) for (const x of [f(i)].flat()) if (x != null) { const y = String(x).replace(/ x\d[\d.e+-]*/g, ''); m.set(y, (m.get(y) || 0) + 1); } return [...m].sort((a, b) => b[1] - a[1]); };
  say('\nG2. BY CAUSE (every verdict\'s first reason; then what else drives the end, a pool can count under several)');
  for (const L of J) for (const side of ['top', 'bottom', 'zeros']) {
    const l = L[side]; if (!l.length) continue;
    const mid = { F: med(views.map((v) => perDay(v.w[L.k], 'lpFeesUsd')).filter((x) => x > 0)), V: med(views.map((v) => (own(v) ? v.w[L.k]?.metUsd : v.w[L.k]?.inRangeUsd))), T: med(views.map((v) => tvlOf(v.p))) };
    const by = V4.map((x) => [x, group(l.filter((i) => i.verdict === x), (i) => i.why)]).filter(([, g]) => g.length).map(([x, g]) => `${x}: ${g.map(([w, n]) => `${w} ${n}`).join('; ')}`).join(' | '), inp = side === 'zeros' ? [] : group(l, (i) => inputOf(i.v, L.fig, L.k, side, mid)), dr = group(l, (i) => i.drivers);
    say(`${L.fig} ${L.k} ${side}: ${by}${inp.length ? ` || input: ${inp.map(([w, n]) => `${w} ${n}`).join(', ')}` : ''}${dr.length ? ` || drivers: ${dr.map(([w, n]) => `${w} ${n}`).join('; ')}` : ''}`);
  }
  say(`\nG3. THE EXTREMES (the first ${each} that may be named at each end; fee and net APR as bands; pools not named are only in the counts)`);
  for (const L of J) for (const side of ['top', 'bottom']) { const l = L[side].filter((i) => name(i.v.p) !== 'a pool').slice(0, each); if (l.length) say(`${L.fig} ${L.k} ${side}: ${l.map((i) => `${name(i.v.p)} ${show(L.fig, i.x)} [${i.verdict}: ${i.why}${['gem', 'feeApr', 'net'].includes(L.fig) ? `; ${detail(i.v, L.k)}` : ''}]`).join('; ')}`); }
  say('\nG4. EVERY WRONG ONE (a pool once a figure, its windows and ends together; not named: cause only)');
  const wr = new Map(); for (const L of J) for (const side of ['top', 'bottom', 'zeros', 'middle']) for (const i of L[side]) if (i.verdict === 'wrong') { const k = `${i.v.p.id}|${i.why}`; wr.set(k, { i, at: [...(wr.get(k)?.at || []), `${L.fig} ${L.k} ${side}`] }); }
  for (const { i, at } of [...wr.values()].slice(0, 40)) say(`${name(i.v.p)}: ${i.why}${name(i.v.p) === 'a pool' ? '' : ` (${at.join(', ')})`}`);
  // the inputs round 1 took as given
  for (const v of views.filter((x) => valueOk(x).s === 'bad' && name(x.p) !== 'a pool').slice(0, 12)) { const { p, X } = v, q = (x) => r2(cmp(tvlOf(p), x > 0 ? x : null, 0.15).ratio); say(`pool value of ${name(p)}: ours / DexScreener ${q(X.ds?.reserveUsd)}, / DefiLlama ${q(X.llama?.tvl)}, / the pass's aggregator ${q(p.aggUsd)}; the map / the balances ${r2(p.v === 3 && p.tvlUsd > 0 ? p.mapUsd / p.tvlUsd : null)}; the pool's price / the market's ${r2(p.marketRatio)}`); }
  say('\nG5. THE INPUTS AT THE ENDS (p5 / p25 / median / p75 / p95 (pools))');
  const of = (id, k) => J.find((x) => x.fig === id && x.k === k), three = (id, k, f) => { const L = of(id, k), g = (l) => q5(l.map((i) => f(i.v))); return `top ${g(L.top)}; middle ${g(L.middle)}; bottom ${g(L.bottom)}`; };
  for (const k of WK) {
    const method = (v) => { const c = counters(v, k), a = v.w[k]?.feeApr; return c?.apr > 0 && a > 0 ? a / c.apr : null; };
    say(`${k}: fee APR shown / what the pool's own counters give a position over the same range: ${three('feeApr', k, method)}`);
    say(`${k}: liquidity at the price now / the window's median, by fee APR: ${three('feeApr', k, (v) => counters(v, k)?.drained)}`);
    for (const id of ['the pool\'s own hours', 'the pool\'s daily closes', 'the market\'s daily closes']) say(`${k}: volatility used / ${id}, by net APR: ${three('net', k, (v) => { const x = sigmaRefs(v, k).find((y) => y.id === id); return x?.s > 0 ? v.w[k].sigma / x.s : null; })}`);
    say(`${k}: LVR charged / the volume traded, in days of volatility (over 1: more than the trades could lose), by net APR: ${three('net', k, (v) => { const x = lossRate(v, k); return x === Infinity ? 1e6 : x; })}`);
    // the day's measured loss to informed trades (markout ÷ fee) against the model's (LVR ÷ fee APR)
    say(`${k}: LVR / fee APR, by net APR: ${three('net', k, (v) => (v.w[k]?.feeApr > 0 ? v.w[k].lvr / v.w[k].feeApr : null))}; the day's measured markout / fee: ${three('net', k, (v) => v.p.w?.['24h']?.markout)}`);
    { const L = of('net', k), g = (l) => { const m = l.map((i) => i.v.p.w?.['24h']?.markout).filter(isNum); return `${m.filter((x) => x >= 1).length} of ${m.length}`; }; say(`${k}: by net APR, pools whose measured day lost all its fees or more to informed trades (markout / fee at least 1): top ${g(L.top)}; middle ${g(L.middle)}; bottom ${g(L.bottom)}`); }
  }
  // the ranking with the inputs swapped for measured ones: the counters' fee APR; the day's measured loss in the LVR's place
  for (const k of ['7d', '30d']) {
    const L = of('net', k), all = [...L.top, ...L.middle, ...L.bottom], N = L.top.length, alt = (f) => { const l = all.map((i) => ({ i, y: f(i.v, i.v.w[k]) })).filter((q) => isNum(q.y)).sort((a, b) => b.y - a.y), T = l.filter((q) => L.top.includes(q.i)); return `${T.filter((q) => l.indexOf(q) < N).length} of the top ${T.length} with one stay in the top ${N}, ${T.filter((q) => q.y <= 0).length} turn negative`; };
    say(`net ${k} made with the counters' fee APR: ${alt((v, w) => { const c = counters(v, k)?.apr; return isNum(c) && isNum(w.net) ? w.net - w.feeApr + c : null; })}; with the day's measured markout in the LVR's place: ${alt((v, w) => { const m = v.p.w?.['24h']?.markout; return isNum(m) && isNum(w.net) ? w.net + w.lvr - m * w.feeApr : null; })}`);
  }
  const ids = (id, k, side) => new Set(of(id, k)[side].map((i) => i.v.p.id)), both = (a, b) => [...a].filter((x) => b.has(x)).length;
  for (const id of ['gem', 'feeApr', 'net', 'aggApr']) say(`${id}: of the 24h top ${ids(id, '24h', 'top').size}, also in the 7d top ${both(ids(id, '24h', 'top'), ids(id, '7d', 'top'))} and the 30d top ${both(ids(id, '24h', 'top'), ids(id, '30d', 'top'))}; of the 7d top, in the 30d top ${both(ids(id, '7d', 'top'), ids(id, '30d', 'top'))}`);
  return J;
}

// The pools whose last 24 hours of swaps the pass could not read (its own check swaps-read, not run): their 24h figures rest on the
// fee counters alone. How many, where, and what the outside volumes say of them: counts only.
export function sayUnread(views, say) {
  const l = views.filter((v) => !v.p.stale && (v.p.checks || []).some((c) => c.id === 'swaps-read' && c.ok == null)), by = new Map();
  for (const v of l) { const k = `${v.p.chain} v${v.p.v}`; by.set(k, (by.get(k) || 0) + 1); }
  const o = l.map((v) => outside(v, '24h', 'fees')), no = o.filter((x) => x.no.length).length, yes = o.filter((x) => !x.no.length && x.yes.length).length;
  say(`the last 24 hours' swaps unread in the pass: ${l.length} of ${views.length} pools${l.length ? ` (${[...by].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}); their 24h fees against the outside volumes: ${yes} agree, ${no} contradicted, ${l.length - yes - no} without one` : ''}`);
}

// ---- the run -----------------------------------------------------------------------------------------------------------------
// D, L: as aprround's section F; ctx: (p) → its X. The 24 h figures at the ends that no outside source has judged over the pass's
// own hours are asked of GeckoTerminal, those at most ends first, within hourMs. On 25 Dec 2026 it refused two in three calls from
// GitHub's runners (3 answers in 285 s): two refusals end it. Run soon after a scan (under 2.5 hours), DexScreener's own 24 hours
// settle them instead, at no cost.
export async function runEnds(D, L, { say, pools, ctx, getJson, pause, gecko, gtMs = 6500, gtMax = 60, hourMs = 90e3, clock = Date.now, swaps = null }) {
  const { out } = remake(D, L), lo = (a) => String(a || '').toLowerCase();
  const weth = (c) => lo(L.chains[c]?.c?.quotes?.find((q) => q.symbol === 'WETH')?.address), key = (p) => `${p.chain}|${[p.t0, p.t1].map((t) => (/^0x0{40}$/.test(lo(t?.addr)) ? weth(p.chain) : lo(t?.addr))).sort().join('-')}`;
  const build = (kind = 'now') => {
    const l = pools.map((p) => Object.assign(viewOf(p, out.get(p.id), ctx(p), D.config, kind), { usdHist: D.usdHist?.(p) ?? null, marketAt: L.windows.marketAt })), by = new Map();
    for (const v of [...l].sort((a, b) => (b.p.w?.['24h']?.swaps ?? 0) - (a.p.w?.['24h']?.swaps ?? 0))) by.set(key(v.p), [...(by.get(key(v.p)) || []), v]);
    for (const v of l) v.pair = by.get(key(v.p));
    return l;
  };
  const n = new Map(); for (const J of judgeAll(build())) if (J.k === '24h') for (const i of [...J.top, ...J.bottom, ...J.zeros]) if (!outside(i.v, '24h', 'fees').yes.length && lpRate(i.v.p) != null && gecko(i.v.p)) n.set(i.v.p.id, { p: i.v.p, c: (n.get(i.v.p.id)?.c ?? 0) + (i.x === 0 ? 0.1 : 1) });
  const ask = [...n.values()].sort((a, b) => b.c - a.c || (b.p.w?.['24h']?.volUsd ?? 0) - (a.p.w?.['24h']?.volUsd ?? 0)).slice(0, gtMax), t0 = clock(); let asked = 0, got = 0, refused = 0;
  for (const { p } of ask) {
    if (clock() - t0 > hourMs || refused >= 2) break;
    asked++; let j = null;
    try { j = await getJson(`https://api.geckoterminal.com/api/v2/networks/${gecko(p)}/pools/${String(p.id).toLowerCase()}/ohlcv/hour?aggregate=1&limit=72&currency=usd`, { headers: { accept: 'application/json' } }, 15000); } catch (e) { if (/429/.test(String(e?.message))) { refused++; await pause(gtMs * 4); } }
    const h = hours24(j?.data?.attributes?.ohlcv_list, out.get(p.id)?.now ?? D.live.t); if (h) { got++; ctx(p).hour = h; }
    await pause(gtMs);
  }
  say(`GeckoTerminal, the pass's own 24 hours, for pools at an end no outside source had judged: ${ask.length} wanted, ${asked} asked, ${got} answered whole, ${refused} refused`);
  const views = build(), before = build('map'), name = nameGuard({ pools, watchRead: D.watchRead, watch: D.watch, configSealed: D.configSealed, sensitive: D.sensitive });
  // the figures the page shows now, judged alike: what the new rules change at the ends
  const pub = views.map((v) => { const q = Object.assign(viewOf(pools.find((p) => p.id === v.p.id), { ...v.r, w: {} }, v.X, D.config, baseOf(pools.find((p) => p.id === v.p.id).w?.['7d']) === 'now' ? 'now' : 'map'), { usdHist: v.usdHist, marketAt: v.marketAt, pair: v.pair, remade: v.remade }); for (const k of WK) q.gem[k] = q.p.verified === false ? null : q.p.w?.[k]?.gem?.total ?? null; return q; }), P = judgeAll(pub), N = judgeAll(views);
  say('\nBEFORE AND AFTER (the published figures judged alike -> the new code\'s): wrong / unconfirmed at the top and at the bottom, pools ranked, how many of the new top were in the published one');
  for (const [i, a] of P.entries()) { const b = N[i], t = (l) => { const x = tally(l); return `${x.wrong} / ${x.unconfirmed}`; }, was = new Set(a.top.map((x) => x.v.p.id)); say(`${a.fig} ${a.k}: top ${t(a.top)} -> ${t(b.top)}; bottom ${t([...a.bottom, ...a.zeros])} -> ${t([...b.bottom, ...b.zeros])}; middle ${t(a.middle)} -> ${t(b.middle)}; ranked ${a.n} -> ${b.n}; ${b.top.filter((x) => was.has(x.v.p.id)).length} of ${b.top.length}`); }
  for (const k of WK) say(`${k}: new / published LP fees a day: ${q5(views.map((v, i) => { const x = perDay(v.w[k], 'lpFeesUsd'), y = perDay(pub[i].w[k], 'lpFeesUsd'); return x > 0 && y > 0 ? x / y : null; }))}`);
  sayUnread(views, say);
  const J = judgeAll(views);
  reportOwn({ views, before, JB: judgeAll(before), JA: J, pools, D, L: { ...L, ends: { band, sigmaRefs, costs } }, say, name });
  if (swaps) { let l = null; try { l = await againstSwaps(views, D, L, { name, say, ...swaps }); } catch (e) { say(`the pools' own swaps: ${String(e?.message || e).replace(/0x\w+|https?:\S+/g, '').match(/[A-Za-z ]+/)?.[0].trim().slice(0, 40) ?? 'error'}`); } if (l) reportSwaps(l, { say, name, band }); }
  return { views, before, J: reportEnds(views, { say, name }) };
}
export { CHECKS };
