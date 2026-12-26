// APR check, round 1 (diag.yml part "round1"; GitHub Actions only): the fee and APR figures of EVERY tracked pool against
// outside sources and against each other. Diagnosis only: the sealed store is opened read-only and nothing is written.
//   Outside: the pass's own two aggregator checks; DexScreener's 24 h volume now; GeckoTerminal's day candles (already in the
//     sealed candle cache) over the same settled UTC days; GeckoTerminal's hourly candles over the pass's own 24 hours, for the
//     pools that disagree and a control group; DefiLlama's yields list (one public call).
//   Inside: each published APR rebuilt from its parts with formulas written out here (not the scanner's own functions), the fee
//     split against the fee settings, the windows against each other and against the settled days, capital against the map.
// A figure that can't be compared is "not checked" with its reason: never a pass, never 0.
// Public log: counts, ratios, public market terms. Pool names: at most 25 (section F, round 2's before and after, names more, by
// the same guard; a pool it can't name shows ratios only), public ticker + fee + chain + version, and only
// where nameGuard is certain the pool is not on the owner's lists; every other pool is "a pool" (also any pool whose
// tokens CoinGecko does not list, so the words say nothing about the owner). Errors print as a category.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countHits } from '../lib/sensitive.mjs';

const H = 3600e3, DAY = 86400e3;
export const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const lower = (a) => String(a || '').toLowerCase();
const WINS = [['24h', 1], ['7d', 7], ['30d', 30]];
const sum = (a) => a.reduce((x, y) => x + y, 0);
export const quant = (a, q) => { const s = a.filter(isNum).sort((x, y) => x - y); if (!s.length) return null; const i = (s.length - 1) * q, k = Math.floor(i); return s[k] + (s[Math.min(k + 1, s.length - 1)] - s[k]) * (i - k); };
const median = (a) => quant(a, 0.5);

// ---- one comparison ---------------------------------------------------------------------------------------------------
// ok true / false, or null with a reason when either side is missing. ref 0 and ours 0 agree; one 0 alone is a fail without a ratio.
export const none = (why) => ({ ok: null, ratio: null, why });
export function cmp(ours, ref, tol, why = 'a figure is missing') {
  if (!isNum(ours) || !isNum(ref)) return none(why);
  if (Math.abs(ours) < 1e-12 && Math.abs(ref) < 1e-12) return { ok: true, ratio: 1 };
  if (Math.abs(ref) < 1e-12) return { ok: false, ratio: null };
  const r = ours / ref;
  return { ok: r >= 1 - tol && r <= 1 / (1 - tol), ratio: r };
}
const dist = (x) => (x.ratio > 0 ? Math.abs(Math.log(x.ratio)) : x.ok === false ? Infinity : 0);
// several comparisons of one pool as one verdict: the worst checked one; not checked only when none was
export function worst(list) {
  const c = list.filter((x) => x.ok != null);
  return c.length ? c.reduce((a, b) => (b.ok === a.ok ? (dist(b) > dist(a) ? b : a) : b.ok ? a : b)) : (list[0] ?? none('no window'));
}
const perWin = (p, f) => worst(WINS.map(([k, n]) => { const w = p.w?.[k]; return w ? { ...f(w, k, n), win: k } : none(p._young ? 'no window: under a day of history held' : 'no window'); }));

// ---- a pool's terms ---------------------------------------------------------------------------------------------------
export const kindOf = (p) => (p.dynamicFee ? 'dynamic' : p.hooks ? 'hooked' : 'static');
export const tvlOf = (p) => (isNum(p.tvlUsd) ? p.tvlUsd : isNum(p.mapUsd) ? p.mapUsd : null);
// the lowest band is wide on purpose: a pool under the scanner's own floors must not stand in a band of its own
export const bandOf = (p) => { const t = tvlOf(p); return t == null ? 'TVL unread' : t < 1e6 ? '<$1M' : t < 1e7 ? '$1-10M' : '>$10M'; };
const lpRate = (p) => (isNum(p.lpFeePct) && p.lpFeePct > 0 ? p.lpFeePct / 100 : null);
const check = (p, id) => (p.checks || []).find((c) => c.id === id)?.ok ?? null;

// ---- the settled days (history.json y / yv / yt, GeckoTerminal's candle cache) ------------------------------------------
// [{ t, fee, feeSrc, vol, volSrc, tvl, gt }] for the last n UTC days that ended before now; a day without a row is left as nulls
export function settled(h, gtDays, now, n) {
  const last = Math.floor(now / DAY) * DAY - DAY, at = new Map((h?.y || []).map((r, i) => [r[0], i])), out = [];
  for (let k = n - 1; k >= 0; k--) {
    const t = last - k * DAY, i = at.get(t), y = i == null ? null : h.y[i], v = i == null ? null : h.yv?.[i], T = i == null ? null : h.yt?.[i], g = gtDays?.get(t);
    out.push({ t, row: i != null, fee: y?.[1] ?? null, feeSrc: y?.[2] ?? null, vol: v?.[0] ?? null, volSrc: v?.[1] ?? null, tvl: T?.[0] ?? null, gt: g?.[0] ?? null });
  }
  return out;
}
const WEEK_MIN = 5; // settled days both sides need
export function weekOf(X) {
  const d = X.days7.filter((x) => x.feeSrc === 's' && x.volSrc === 's' && isNum(x.fee) && isNum(x.vol) && isNum(x.gt));
  return d.length >= WEEK_MIN && sum(d.map((x) => x.gt)) > 0 ? { n: d.length, fee: sum(d.map((x) => x.fee)), vol: sum(d.map((x) => x.vol)), gt: sum(d.map((x) => x.gt)), med: median(d.filter((x) => x.gt > 0).map((x) => x.vol / x.gt)) } : null;
}
const weekWhy = (X) => (!X.gtKnown ? 'no candles held' : X.days7.filter((x) => x.volSrc === 's').length < WEEK_MIN ? 'under 5 days read from swaps' : 'under 5 days with a candle');

// ---- the checks -------------------------------------------------------------------------------------------------------
// X = { now, live: { t, ticket, gasUsd }, days7, days30, gtKnown, ds: { volumeUsd24h, reserveUsd } | null, dsRead, hour: { gt24 } | null, llama: { … } | null, llamaWhy }
const conc = (r) => 1 / (1 - Math.exp(-r / 2));
const DS_MAX_AGE = 2.5 * H;
// a window's LP fees less the part it tags as paid by no swap: what a volume figure can be compared with
const swapPaid = (w) => (isNum(w.lpFeesUsd) ? w.lpFeesUsd - (w.oneOff?.usd ?? 0) : null);
// the fee APR by today's map: its own field from 26 Dec 2026 (lib/ownfees.mjs), the fee APR itself before
export const mapApr = (w) => ('feeAprMap' in w ? w.feeAprMap : w.feeApr);
const winDays = (w) => (isNum(w.days) && w.days > 0 ? w.days : null);
export const CHECKS = [
  { id: 'pass-volume', side: 'out', tol: '±25%', name: "24h volume vs DexScreener, same hours (the pass's own verdict)", f: (p) => { const ok = check(p, 'volume-vs-aggregator'); return ok == null ? none('no outside figure in the pass') : { ok, ratio: null }; } },
  { id: 'pass-fees', side: 'out', tol: '±10%', name: "24h fees vs DexScreener volume x fee tier, same hours (the pass's own verdict)", f: (p) => { const ok = check(p, 'fees-vs-aggregator'); return ok == null ? none(p.dynamicFee ? 'dynamic fee' : 'no outside figure in the pass') : { ok, ratio: null }; } },
  { id: 'ds-now', side: 'out', tol: '±25%', name: '24h LP fees vs DexScreener 24h volume now x LP fee', f: (p, X) => (p.dynamicFee ? none('dynamic fee') : X.now - X.live.t > DS_MAX_AGE ? none('the pass is too old for a live 24h figure') : !X.ds ? none(X.dsRead ? 'not listed by DexScreener' : 'DexScreener did not answer') : !(X.ds.volumeUsd24h > 0) ? none('DexScreener has no 24h volume') : cmp(p.w?.['24h']?.lpFeesUsd, lpRate(p) == null ? null : X.ds.volumeUsd24h * lpRate(p), 0.25)) },
  { id: 'gt-hours', side: 'out', tol: '±10%', name: "24h LP fees vs GeckoTerminal's hourly candles over the pass's own hours x LP fee (disagreeing pools + a control group)", f: (p, X) => (p.dynamicFee ? none('dynamic fee') : !X.hour ? none('not asked (agrees elsewhere) or unanswered') : cmp(p.w?.['24h']?.lpFeesUsd, lpRate(p) == null || !(X.hour.gt24 > 0) ? null : X.hour.gt24 * lpRate(p), 0.1)) },
  { id: 'week-volume', side: 'out', tol: '±10%', name: 'last 7 settled UTC days: our swap volume vs GeckoTerminal day candles, same days', f: (p, X) => { const w = weekOf(X); return w ? cmp(w.vol, w.gt, 0.1) : none(weekWhy(X)); } },
  { id: 'week-fees', side: 'out', tol: '±10%', name: 'last 7 settled UTC days: our swap fees vs GeckoTerminal volume x LP fee, same days', f: (p, X) => { if (p.dynamicFee) return none('dynamic fee'); const w = weekOf(X); return w ? cmp(w.fee, lpRate(p) == null ? null : w.gt * lpRate(p), 0.1) : none(weekWhy(X)); } },
  { id: 'gt-7d', side: 'out', tol: '±10% past the bounds', name: "the 7d window's LP fees (tagged one-offs left out) within what GeckoTerminal's day candles x LP fee allow", f: (p, X) => (p.dynamicFee ? none('dynamic fee') : boundCheck(p, X, '7d', { of: gtFee(p), w: swapPaid, tol: 0.1 })) },
  { id: 'gt-30d', side: 'out', tol: '±10% past the bounds', name: 'the same for the 30d window', f: (p, X) => (p.dynamicFee ? none('dynamic fee') : boundCheck(p, X, '30d', { of: gtFee(p), w: swapPaid, tol: 0.1 })) },
  { id: 'llama-volume', side: 'out', tol: '±25%', name: 'volume a day vs DefiLlama (its 7 days if given, else its last day)', f: (p, X) => { const L = X.llama; if (!L) return none(X.llamaWhy); const k = L.vol7 > 0 ? '7d' : '24h', w = p.w?.[k], v = L.vol7 > 0 ? L.vol7 / 7 : L.vol1; return p.dynamicFee ? none('dynamic fee') : cmp(winDays(w || {}) ? w.volUsd / w.days : null, v > 0 ? v : null, 0.25); } },
  { id: 'llama-apr', side: 'out', tol: '±20%', name: "fees / whole-pool TVL (aggregator APR) vs DefiLlama's: its volume (7 days if given, else its last day) x LP fee / its TVL", f: (p, X) => { const L = X.llama; if (!L) return none(X.llamaWhy); const k = L.vol7 > 0 ? '7d' : '24h', v = L.vol7 > 0 ? L.vol7 / 7 : L.vol1; return cmp(p.w?.[k]?.aggApr, v > 0 && L.tvl > 0 && lpRate(p) != null ? (365 * v * lpRate(p)) / L.tvl : null, 0.2); } },
  { id: 'tvl-ds', side: 'out', tol: '±15%', name: 'pool value vs DexScreener liquidity now', f: (p, X) => (!X.ds ? none(X.dsRead ? 'not listed by DexScreener' : 'DexScreener did not answer') : cmp(tvlOf(p), X.ds.reserveUsd > 0 ? X.ds.reserveUsd : null, 0.15)) },
  { id: 'tvl-llama', side: 'out', tol: '±15%', name: 'pool value vs DefiLlama TVL', f: (p, X) => (!X.llama ? none(X.llamaWhy) : cmp(tvlOf(p), X.llama.tvl > 0 ? X.llama.tvl : null, 0.15)) },

  { id: 'agg-apr', side: 'in', tol: '±2%', name: 'aggregator APR = 365 x fees a day / pool value', f: (p) => perWin(p, (w) => (!isNum(w.aggApr) && !isNum(w.lpFeesUsd) ? none('no fees window') : cmp(w.aggApr, isNum(w.lpFeesUsd) && winDays(w) && tvlOf(p) > 0 ? (365 * w.lpFeesUsd) / w.days / tvlOf(p) : null, 0.02))) },
  { id: 'fee-apr', side: 'in', tol: '±2%', name: "fee APR by today's map (feeAprMap; before 26 Dec 2026 the fee APR itself) = 365 x fees a day / (value in range + ticket)", f: (p, X) => perWin(p, (w) => (!isNum(mapApr(w)) ? none('fee APR blank') : cmp(mapApr(w), isNum(w.lpFeesUsd) && winDays(w) && isNum(w.inRangeUsd) && X.live.ticket > 0 ? (365 * w.lpFeesUsd) / w.days / (w.inRangeUsd + X.live.ticket) : null, 0.02))) },
  { id: 'fee-own', side: 'in', tol: '+10%', name: "the position's own fee APR at most 365 x the fees swaps paid a day / (the capital they met + ticket) x the part paid in range (day by day it can only be less), and never more than the pool's fees", f: (p, X) => perWin(p, (w) => (!('feeAprMap' in w) ? none('a window from before 26 Dec 2026') : !isNum(w.feeApr) || !(w.metUsd > 0) ? none('fee APR blank or no fees') : w.feeApr * X.live.ticket > 365 * (w.lpFeesUsd / w.days) * 1.02 ? { ok: false, ratio: (w.feeApr * X.live.ticket * w.days) / 365 / w.lpFeesUsd } : (() => { const r = w.feeApr / (((365 * swapPaid(w)) / w.days / (w.metUsd + X.live.ticket)) * w.inShare); return !isNum(r) ? none('no fees') : r < 0.5 ? none('most fees paid at far deeper liquidity than the rest') : { ok: r <= 1.1, ratio: r }; })())) },
  { id: 'net-apr', side: 'in', tol: 'exact', name: 'net APR = fee APR - LVR - re-range swaps - gas', f: (p) => perWin(p, (w) => { if (!isNum(w.net)) return none('net APR blank'); if (![w.feeApr, w.lvr, w.swapCost, w.gas].every(isNum)) return { ok: false, ratio: null, note: 'net shown with a part missing' }; const x = w.feeApr - w.lvr - w.swapCost - w.gas; return { ok: Math.abs(w.net - x) <= 1e-6 + 0.005 * Math.abs(w.feeApr), ratio: Math.abs(x) > 1e-9 ? w.net / x : null }; }) },
  { id: 'lvr', side: 'in', tol: '±2%', name: 'LVR = 365 σ²/8 x the range concentration', f: (p) => perWin(p, (w) => cmp(w.lvr, isNum(w.sigma) && w.range > 0 ? ((365 * w.sigma ** 2) / 8) * conc(w.range) : null, 0.02, 'no volatility')) },
  { id: 'swap-cost', side: 'in', tol: '±2%', name: 're-range swaps = re-ranges a year x half x (route fee + 0.05%)', f: (p) => perWin(p, (w) => { const t = isNum(p.routeTier) && p.routeTier < p.feeTier ? p.routeTier : p.feeTier; return cmp(w.swapCost, isNum(w.sigma) && w.range > 0 && isNum(t) ? ((365 * w.sigma ** 2) / w.range ** 2) * 0.5 * (t + 0.0005) : null, 0.02, 'no volatility'); }) },
  { id: 'gas', side: 'in', tol: '±2%', name: 'gas = re-ranges a year x gas / ticket', f: (p, X) => (p.stale ? none('carried from an older pass') : perWin(p, (w) => cmp(w.gas, isNum(w.sigma) && w.range > 0 && isNum(X.live.gasUsd) && X.live.ticket > 0 ? (((365 * w.sigma ** 2) / w.range ** 2) * X.live.gasUsd) / X.live.ticket : null, 0.02, 'no volatility'))) },
  { id: 'fee-settings', side: 'in', tol: '±1%', name: 'LP fee = fee tier x LP share, and LP fee + protocol fee = the tier', f: (p) => worst([cmp(p.lpFeePct, isNum(p.feeTier) && isNum(p.lpKeeps) ? p.feeTier * p.lpKeeps * 100 : null, 0.01, 'fee settings unread'), cmp(isNum(p.lpFeePct) && isNum(p.protoFeePct) ? p.lpFeePct + p.protoFeePct : null, isNum(p.feeTier) ? p.feeTier * 100 : null, 0.01, 'fee settings unread')]) },
  { id: 'fee-split', side: 'in', tol: '±3%', name: 'LP fees / all fees shown = the LP share (fees no swap paid left out)', f: (p) => perWin(p, (w) => { const lp = isNum(w.lpFeesUsd) ? w.lpFeesUsd - (w.oneOff?.usd ?? 0) : null; return cmp(isNum(lp) && isNum(w.protocolFeesUsd) && lp + w.protocolFeesUsd > 0 ? lp / (lp + w.protocolFeesUsd) : null, p.lpKeeps, 0.03, 'no fees, or the split unread'); }) },
  { id: 'swap-rate', side: 'in', tol: '±5%', name: "LP fee the last 7 days' swaps really paid (fees / volume) vs today's setting", f: (p, X) => { if (p.dynamicFee) return none('dynamic fee (next line)'); return rateCheck(p, X, 0.05); } },
  { id: 'swap-rate-dyn', side: 'in', soft: true, tol: '±25%', name: "the same for dynamic-fee pools: today's fee vs what the week's swaps paid", f: (p, X) => (p.dynamicFee ? rateCheck(p, X, 0.25) : none('not a dynamic fee')) },
  { id: 'replay', side: 'in', tol: '±10%', name: "24h LP fees shown vs the day's own swap sum at today's prices", f: (p) => { const r = (p.flowDaily || []).at(-1), t = Math.floor((p.stale || p._t) / DAY) * DAY; return p.stale ? none('carried from an older pass') : !r || r[0] !== t ? none('no swap sum for the pass') : cmp(p.w?.['24h']?.lpFeesUsd, r[2], 0.1, 'swaps unread or unpriced'); } },
  { id: 'counters', side: 'in', tol: '±10%', name: "24h fees from the on-chain counters vs the swaps (the pass's own verdict)", f: (p) => { const ok = check(p, 'window-vs-replay'); return ok == null ? none('not run in the pass') : { ok, ratio: null }; } },
  { id: 'nested', side: 'in', tol: '3%', name: 'fees of 24h <= 7d <= 30d (totals)', f: (p) => { const [a, b, c] = WINS.map(([k]) => p.w?.[k]?.lpFeesUsd), part = (x, y) => (isNum(x) && isNum(y) ? { ok: y >= x * 0.97 - 1e-9, ratio: x > 0 ? y / x : null } : none('a window is missing')); const l = [part(a, b), part(b, c)], bad = l.find((x) => x.ok === false); return bad || (l.some((x) => x.ok) ? { ok: true, ratio: null } : l[0]); } },
  { id: 'days-7d', side: 'in', tol: '±3% past the bounds', name: "7d fees within what the settled days' own fees allow", f: (p, X) => boundCheck(p, X, '7d') },
  { id: 'days-30d', side: 'in', tol: '±3% past the bounds', name: "30d fees within what the settled days' own fees allow", f: (p, X) => boundCheck(p, X, '30d') },
  { id: 'vol-7d', side: 'in', tol: '±5% past the bounds', name: "7d volume shown (fees / LP fee) within the settled days' own swap volume", f: (p, X) => boundCheck(p, X, '7d', { of: volOf, w: (w) => w.volUsd, tol: 0.05 }) },
  { id: 'vol-30d', side: 'in', tol: '±5% past the bounds', name: 'the same for the 30d window', f: (p, X) => boundCheck(p, X, '30d', { of: volOf, w: (w) => w.volUsd, tol: 0.05 }) },
  { id: 'extra-fees', side: 'in', soft: true, tol: '±5%', name: "30 settled days: swap days' LP fees vs their volume x LP fee (above 1: fees no swap paid, flash loans or donations)", f: (p, X) => { const d = X.days30.filter((x) => x.feeSrc === 's' && x.volSrc === 's' && isNum(x.fee) && isNum(x.vol)); return p.dynamicFee ? none('dynamic fee') : d.length < 5 || sum(d.map((x) => x.fee)) < 5 ? none('under 5 swap days or $5 of fees') : cmp(sum(d.map((x) => x.fee)), lpRate(p) == null ? null : sum(d.map((x) => x.vol)) * lpRate(p), 0.05); } },
  { id: 'missing-days', side: 'in', tol: '', name: 'a window covering fewer days than its name says so', f: (p) => { const l = WINS.map(([k, n]) => { const w = p.w?.[k]; if (!w) return none('no window'); if (!isNum(w.days)) return { ok: false, ratio: null, note: 'days missing' }; return { ok: w.days >= n - (n > 7 ? 1.05 : 0.09) || w.partial === true, ratio: w.days / n }; }); return worst(l); } },
  { id: 'day-sources', side: 'in', tol: '0.1 day', name: 'the days by source (swaps/counters/proven volume, market/today price) add up to the days covered', f: (p) => perWin(p, (w) => (!w.feeSrc || !w.priceSrc || !winDays(w) ? none('no source split') : (() => { const a = (w.feeSrc.s ?? NaN) + (w.feeSrc.x ?? NaN) + (w.feeSrc.g ?? 0), b = (w.priceSrc.m ?? NaN) + (w.priceSrc.t ?? NaN); return isNum(a) && isNum(b) ? { ok: Math.abs(a - w.days) <= 0.1 && Math.abs(b - a) <= 0.1, ratio: a / w.days } : none('no source split'); })())) },
  { id: 'sane', side: 'in', tol: '', name: 'no impossible figure: fee APR negative or over 36,500%, fees with no swaps, swaps with no fees, a text for a number', f: (p) => { const l = WINS.map(([k]) => { const w = p.w?.[k]; if (!w) return none('no window'); const v = [w.feeApr, w.aggApr, w.lpFeesUsd, w.volUsd, w.lvr, w.swapCost, w.gas, w.inRangeUsd, w.net]; if (v.every((x) => x == null)) return none('every figure blank'); const bad = v.some((x) => x != null && !isNum(x)) || v.slice(0, 8).some((x) => isNum(x) && x < 0) || w.feeApr > 365 || w.aggApr > 365 || (w.swaps === 0 && w.lpFeesUsd > 1) || (w.swaps > 0 && w.lpFeesUsd === 0 && lpRate(p) != null); return { ok: !bad, ratio: null }; }); return worst(l); } },
  { id: 'blank-apr', side: 'in', soft: true, tol: '', name: 'fee and net APR shown wherever the window has fees', f: (p) => { const l = WINS.map(([k]) => { const w = p.w?.[k]; return !w ? none('no window') : !isNum(w.lpFeesUsd) ? none('fees not known') : { ok: isNum(w.feeApr) && isNum(w.net), ratio: null }; }); return worst(l); } },
  { id: 'tvl-map', side: 'in', tol: '-30% / +2%', name: 'v3: the market map holds between 70% and 102% of the pool balances', f: (p) => (p.v !== 3 ? none('v4: the map is the TVL') : !(p.tvlUsd > 0) || !isNum(p.mapUsd) ? none('TVL or map unread') : { ok: p.mapUsd / p.tvlUsd <= 1.02 && p.mapUsd / p.tvlUsd >= 0.7, ratio: p.mapUsd / p.tvlUsd }) },
  { id: 'range-map', side: 'in', tol: '+2%', name: 'value in range <= the whole map', f: (p) => perWin(p, (w) => (!isNum(w.inRangeUsd) || !(p.mapUsd > 0) ? none('range or map unread') : { ok: w.inRangeUsd <= p.mapUsd * 1.02, ratio: w.inRangeUsd / p.mapUsd })) },
  { id: 'windows-5x', side: 'in', soft: true, tol: '5x', name: "24h and 30d fees a day within 5x of the 7d's (an outlier, not by itself an error)", f: (p) => { const [a, b, c] = WINS.map(([k]) => { const w = p.w?.[k]; return isNum(w?.lpFeesUsd) && winDays(w) ? w.lpFeesUsd / w.days : null; }); return worst([[a, b], [c, b]].map(([x, y]) => cmp(x, y, 0.8, 'a window is missing'))); } },
  { id: 'capital', side: 'in', soft: true, tol: '±25%', name: "30d aggregator APR (today's value) vs the mean of each day's fees / that day's value", f: (p, X) => { const w = p.w?.['30d'], d = X.days30.filter((x) => (x.feeSrc === 's' || x.feeSrc === 'x') && isNum(x.fee) && x.tvl > 0); return !isNum(w?.aggApr) ? none('no 30d window') : d.length < 24 ? none('under 24 days with fees and value') : cmp(w.aggApr, 365 * (sum(d.map((x) => x.fee / x.tvl)) / d.length), 0.25); } },
];
function rateCheck(p, X, tol) {
  const d = X.days7.filter((x) => x.feeSrc === 's' && x.volSrc === 's' && x.fee >= 1 && x.vol > 0);
  return d.length < 3 ? none('under 3 swap days with fees') : cmp(sum(d.map((x) => x.fee)) / sum(d.map((x) => x.vol)), lpRate(p), tol, 'fee settings unread');
}
// A window [T - days, T] holds every whole settled day inside it and at most the first cut day and today (whose fees are at
// most the last 24 hours'): bounds, not an estimate, so the hour of the pass can't make a false alarm.
const dayFee = (x) => (x.feeSrc === 's' || x.feeSrc === 'x' ? x.fee : null), volOf = (x) => (x.volSrc === 's' ? x.vol : null);
// a day without a candle had no trade only when our own swap read says so too
const gtFee = (p) => (x) => { const v = isNum(x.gt) ? x.gt : x.volSrc === 's' && x.vol === 0 ? 0 : null; return v == null || lpRate(p) == null ? null : v * lpRate(p); };
export function spanOf(p, X, k) {
  const w = p.w?.[k], T = p.stale || p._t; if (!w || !winDays(w)) return null;
  const from = T - w.days * DAY, all = X.days30.filter((x) => x.t + DAY <= T && x.t + DAY > from + 0.01 * DAY);
  return { all, whole: all.filter((x) => x.t >= from - 0.02 * DAY), cut: all.filter((x) => x.t < from - 0.02 * DAY) };
}
export function boundCheck(p, X, k, { of = dayFee, w: val = (w) => w.lpFeesUsd, tol = 0.03 } = {}) {
  const w = p.w?.[k], S = spanOf(p, X, k), f24 = p.w?.['24h'] ? val(p.w['24h']) : null;
  if (!S || !isNum(val(w))) return none(!w ? noWin(X) : 'fees not known');
  if (!S.whole.length || !isNum(f24)) return none('no settled days');
  if (S.all.some((x) => !isNum(of(x)))) return none('a settled day only estimated or unread');
  const lo = sum(S.whole.map(of)), hi = lo + sum(S.cut.map(of)) + f24, v = val(w);
  if (hi < 1) return none('no fees to compare');
  const ok = v >= lo * (1 - tol) && v <= hi * (1 + tol);
  return { ok, ratio: ok ? 1 : v < lo ? v / lo : v / hi };
}
const noWin = (X) => (X.histDays < 1 ? 'no window: under a day of history held' : 'no window');

export const runChecks = (p, X) => Object.fromEntries(CHECKS.map((c) => { let r; try { r = c.f(p, X); } catch { r = none('the check broke'); } return [c.id, r]; }));

// ---- why a pool disagrees ---------------------------------------------------------------------------------------------
// One cause per failed check, from the evidence held: [{ id, cause, whose, sure }]; whose: 'outside' | 'ours' | 'open' | 'basis' (two definitions)
export function causesOf(p, X, R) {
  const out = [], bad = (id) => R[id]?.ok === false, chainOk = check(p, 'fee-identity') === true, swaps = p.w?.['24h']?.swaps;
  const add = (id, cause, whose, sure = false) => out.push({ id, cause, whose, sure, ratio: R[id]?.ratio ?? null });
  const near = (a, b, t) => isNum(a) && isNum(b) && b > 0 && a / b >= 1 - t && a / b <= 1 / (1 - t);
  for (const id of ['pass-volume', 'pass-fees', 'ds-now']) {
    if (!bad(id)) continue;
    const g = R['gt-hours'], gtOk = g?.ok === true, passOk = check(p, 'fees-vs-aggregator') === true || check(p, 'volume-vs-aggregator') === true;
    if (id === 'pass-fees' && check(p, 'volume-vs-aggregator') === true && !gtOk && g?.ok !== false) { add(id, 'volume within 25% but fees past 10%: a mild volume gap', 'open'); continue; }
    if (gtOk) add(id, id === 'ds-now' && passOk ? 'clock: volume moved between the pass and now' : 'DexScreener 24h figure off; GeckoTerminal over the same hours agrees with ours', 'outside', true);
    else if (g?.ok === false && near(X.ds?.volumeUsd24h, X.hour?.gt24, 0.15)) add(id, `both outside sources agree against ours${chainOk ? ' (our swaps reproduce the on-chain fee counters)' : ''}`, chainOk ? 'open' : 'ours');
    else if (g?.ok === false) add(id, 'DexScreener and GeckoTerminal disagree with each other too', chainOk ? 'outside' : 'open');
    else if (id === 'ds-now' && passOk) add(id, 'clock: volume moved between the pass and now', 'outside');
    else if (isNum(swaps) && swaps < 30) add(id, 'thin day (under 30 swaps): one trade moves the figure', 'open');
    else add(id, 'no second source to settle it', 'open');
  }
  if (bad('gt-hours') && !bad('pass-volume') && !bad('pass-fees') && !bad('ds-now')) add('gt-hours', R['ds-now']?.ok || R['pass-fees']?.ok ? 'GeckoTerminal hours off; DexScreener agrees with ours' : 'GeckoTerminal hours off; no second source', R['ds-now']?.ok || R['pass-fees']?.ok ? 'outside' : 'open');
  const wk = weekOf(X);
  for (const id of ['week-volume', 'week-fees']) {
    if (!bad(id)) continue;
    if (id === 'week-fees' && R['week-volume']?.ok === true) add(id, bad('swap-rate') ? "the week's swaps paid another fee than today's setting" : 'volume within 10%, fees just past it', bad('swap-rate') ? 'basis' : 'open', bad('swap-rate'));
    else if (p.offMarket) add(id, 'the pool trades off the market price: each side values its trades differently', 'open');
    else if (wk && Math.abs(Math.log(wk.med)) <= 0.105) add(id, 'one or two days out of the week (the median day agrees)', 'open');
    else if (R['ds-now']?.ok === true || R['pass-volume']?.ok === true) add(id, `steady gap to GeckoTerminal's candles while DexScreener agrees with ours (${wk?.vol > wk?.gt ? 'candles lower' : 'candles higher'})`, 'outside');
    else add(id, `steady gap to GeckoTerminal's candles (${wk?.vol > wk?.gt ? 'candles lower' : 'candles higher'})`, 'open');
  }
  for (const [id, d] of [['gt-7d', 'days-7d'], ['gt-30d', 'days-30d']]) {
    if (!bad(id)) continue;
    if (R['extra-fees']?.ok === false && R['extra-fees'].ratio > 1 && R[id].ratio > 1) add(id, 'fees no swap paid (flash loans, donations): ours counts them, a volume figure cannot', 'basis', true);
    else if (R[d]?.ok === false) add(id, "our window disagrees with our own settled days too", 'ours', true);
    else if (R[d]?.ok === true) add(id, 'our window matches our own settled swap days; the candles differ', 'outside');
    else add(id, 'no whole set of our own settled days to settle it', 'open');
  }
  const L = X.llama;
  if (bad('llama-volume')) add('llama-volume', R['week-volume']?.ok === true || R['ds-now']?.ok === true ? "DefiLlama's volume off; another outside source agrees with ours" : "DefiLlama's volume differs, not settled", R['week-volume']?.ok === true || R['ds-now']?.ok === true ? 'outside' : 'open');
  if (bad('llama-apr') && L) {
    const r = R['llama-apr'].ratio, t = tvlOf(p) / L.tvl, v = R['llama-volume']?.ratio;
    if (R['extra-fees']?.ok === false && R['extra-fees'].ratio > 1 && r > 1) add('llama-apr', 'fees no swap paid (flash loans, donations): ours counts them', 'basis', true);
    else if (t > 0 && Math.abs(Math.log(t)) > 0.2 && near(r * t, isNum(v) ? v : 1, 0.25)) add('llama-apr', 'the two pool values differ', 'basis');
    else if (isNum(v) && Math.abs(Math.log(v)) > 0.2) add('llama-apr', 'the two volumes differ (another day, or missed trades)', R['llama-volume']?.ok === false && (R['week-volume']?.ok === true || R['ds-now']?.ok === true) ? 'outside' : 'open');
    else add('llama-apr', 'value and volume gaps together', 'open');
  }
  for (const id of ['tvl-ds', 'tvl-llama']) {
    if (!bad(id)) continue;
    const other = R[id === 'tvl-ds' ? 'tvl-llama' : 'tvl-ds'];
    const who = id === 'tvl-ds' ? 'DexScreener' : 'DefiLlama';
    if (other?.ok === true) add(id, `${who}'s pool value off; the other outside source agrees with ours`, 'outside');
    else if (p.v === 4) add(id, `v4: ${who}'s value vs the positions on our map (no pool balance exists on chain)`, 'open');
    else add(id, `v3: ${who}'s value vs the pool's own token balances read on chain`, chainOk || p.tvlUsd > 0 ? 'outside' : 'open');
  }
  for (const c of CHECKS) {
    if (c.side !== 'in' || !bad(c.id)) continue;
    if (c.id === 'days-7d' || c.id === 'days-30d') {
      const w = p.w[c.id.slice(5)], n = w.days || 1, xs = X.days30.slice(-Math.ceil(n)).filter((x) => x.feeSrc === 'x').length;
      const g = R[c.id === 'days-7d' ? 'gt-7d' : 'gt-30d'], me = R[c.id].ratio;
      if (g?.ok === false && me > 0 && (me > 1) === (g.ratio > 1)) add(c.id, `the window's fees are ${me > 1 ? 'too high' : 'too low'}: the settled days and GeckoTerminal's candles both contradict it (days from counters: ${w.feeSrc?.x > 0.15 * n ? 'many' : 'few'})`, 'ours', true);
      else add(c.id, w.feeSrc?.x > 0.15 * n || xs > 0.15 * n ? 'part of the days still read from the fee counters, not from swaps' : w.priceSrc?.t > 0.15 * n ? "part of the fees priced at today's price, the settled days at their own" : 'the same swap days, summed apart: pricing (day close vs market path) or a day edge', 'open');
    } else if (c.id === 'swap-rate') add(c.id, R['swap-rate'].ratio > 1 ? "today's LP fee is higher than the week's swaps paid" : "today's LP fee is lower than the week's swaps paid", 'open');
    else if (c.id === 'vol-7d' || c.id === 'vol-30d') add(c.id, R['extra-fees']?.ok === false && R['extra-fees'].ratio > 1 ? 'fees no swap paid (flash loans, donations) shown as if they were volume' : R[c.id === 'vol-7d' ? 'days-7d' : 'days-30d']?.ok === false ? "follows the window's fees, which are off too" : 'volume alone off', R['extra-fees']?.ok === false ? 'ours' : 'open', R['extra-fees']?.ok === false && R['extra-fees'].ratio > 1);
    else if (c.id === 'replay') add(c.id, 'day prices in the window, today\'s price in the swap sum: a token that moved over the day, or a fault', 'open');
    else if (c.id === 'counters') add(c.id, `counters and swaps differ${check(p, 'fee-identity') === null ? ', path check not run' : check(p, 'fee-identity') ? '' : ', and the swaps do not reproduce the counters'}`, 'open');
    else if (c.id === 'tvl-map') add(c.id, p.mapUsd < p.tvlUsd ? 'balances well above the positions on the map (uncollected fees, or value out of the map)' : 'the map holds more than the balances', 'open');
    else add(c.id, c.name, c.soft ? 'basis' : 'ours', !c.soft);
  }
  return out;
}

// ---- outside helpers --------------------------------------------------------------------------------------------------
// GeckoTerminal's hourly candles over [T - 24 h, T]: the hours at the ends by their share inside. A missing hour inside the
// span the answer covers had no trade; an answer that does not reach back to the start is null (not checked).
export function hours24(list, T) {
  const m = new Map(); for (const r of Array.isArray(list) ? list : []) if (Array.isArray(r) && isNum(Number(r[0])) && isNum(Number(r[5]))) m.set(Number(r[0]) * 1000, Number(r[5]));
  if (!m.size || !isNum(T)) return null;
  const a = T - DAY; if (Math.min(...m.keys()) > a) return null;
  let v = 0; for (const [t, x] of m) v += x * Math.max(0, Math.min(T, t + H) - Math.max(a, t)) / H;
  return { gt24: v };
}
const LLAMA = { 'uniswap-v3': ['uniswap', 3], 'uniswap-v4': ['uniswap', 4], 'pancakeswap-amm-v3': ['pancakeswap', 3] };
const llamaKey = (dex, v, chain, toks, fee, weth) => `${dex}|${v}|${lower(chain)}|${toks.map((a) => (/^0x0{40}$/.test(lower(a)) ? weth : lower(a))).sort().join('-')}|${Number(fee).toFixed(4)}`;
// Map(pool id → { tvl, apy1, apy7, vol1, vol7 }) and why for the rest; a key two pools share on either side is not matched
export function llamaMatch(pools, rows, wethOf) {
  const by = new Map(), mine = new Map(), got = new Map(), why = new Map();
  for (const r of rows || []) {
    const d = LLAMA[r?.project]; if (!d || !Array.isArray(r.underlyingTokens) || r.underlyingTokens.length !== 2) continue;
    const m = /([\d.]+)\s*%/.exec(String(r.poolMeta || '')); if (!m) continue;
    const k = llamaKey(d[0], d[1], r.chain, r.underlyingTokens, m[1], wethOf(lower(r.chain))); by.set(k, [...(by.get(k) || []), r]);
  }
  const keyOf = (p) => llamaKey(p.dex, p.v, p.chain, [p.t0?.addr, p.t1?.addr], p.v === 4 ? p.lpFeePct : p.feeTier * 100, wethOf(p.chain));
  for (const p of pools) { const k = keyOf(p); mine.set(k, (mine.get(k) || 0) + 1); }
  for (const p of pools) {
    const k = keyOf(p), l = by.get(k) || [], n = (x, s = 1) => (isNum(x) ? x * s : null);
    if (p.dynamicFee) why.set(p.id, 'dynamic fee: no tier to match'); else if (!l.length) why.set(p.id, 'not in DefiLlama yields'); else if (l.length > 1 || mine.get(k) > 1) why.set(p.id, 'several pools share the pair and fee');
    else got.set(p.id, { tvl: n(l[0].tvlUsd), apy1: n(l[0].apyBase, 0.01), apy7: n(l[0].apyBase7d, 0.01), vol1: n(l[0].volumeUsd1d), vol7: n(l[0].volumeUsd7d) });
  }
  return { got, why };
}

// ---- who may be named -------------------------------------------------------------------------------------------------
// (p) → its public label, or 'a pool'. Certain only when the watch list and the sealed config were both read; then not a pool
// on the watch list, nor one sharing a token with a watched entry or pool, nor one any leak-sensitive string or lib/sensitive.mjs
// term touches; and both tokens listed by CoinGecko with plain tickers.
export function nameGuard({ pools, watchRead, watch = [], configSealed, sensitive = [], hits = countHits }) {
  const ready = watchRead === true && configSealed === true, quotes = new Set(['weth', 'eth', 'usdc', 'usdt', 'dai', 'wbtc', 'cbbtc', 'usdbc']);
  const addrs = new Set(watch.map((e) => lower(e.a))), syms = new Set();
  const isQ = (t) => quotes.has(lower(t?.sym));
  for (const p of pools) {
    const on = p.watch === 1 || addrs.has(lower(p.id)) || [p.t0, p.t1].some((t) => addrs.has(lower(t?.addr)));
    if (on) { addrs.add(lower(p.id)); for (const t of [p.t0, p.t1]) if (!isQ(t)) { addrs.add(lower(t?.addr)); syms.add(lower(t?.sym)); } }
  }
  const sens = sensitive.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().toLowerCase());
  return (p) => {
    if (!ready) return 'a pool';
    const t = [p.t0, p.t1], text = [p.id, p.pair, ...t.flatMap((x) => [x?.addr, x?.sym, x?.links?.cg, x?.links?.cmc])].filter(Boolean).map(lower);
    if (p.watch || addrs.has(lower(p.id)) || t.some((x) => !x || addrs.has(lower(x.addr)) || syms.has(lower(x.sym)))) return 'a pool';
    if (sens.some((s) => text.some((x) => x.includes(s) || (x.length >= 3 && s.includes(x) && !quotes.has(x))))) return 'a pool';
    if (text.some((x) => hits(x) > 0)) return 'a pool';
    if (t.some((x) => !x.links?.cg || !/^[A-Za-z0-9.$₮_-]{1,14}$/.test(String(x.sym)) || /^0x/i.test(String(x.sym)))) return 'a pool';
    return `${t[0].sym}/${t[1].sym} ${p.dynamicFee ? 'dynamic' : `${+(p.feeTier * 100).toFixed(4)}%`} ${p.chain} ${p.dex === 'pancakeswap' ? 'PancakeSwap ' : ''}v${p.v}`;
  };
}

// ---- the report -------------------------------------------------------------------------------------------------------
const r2 = (x) => (!isNum(x) ? '-' : Math.abs(x) >= 100 || (x !== 0 && Math.abs(x) < 0.01) ? x.toExponential(1) : x.toFixed(2));
const q5 = (a) => (a.length ? [0.05, 0.25, 0.5, 0.75, 0.95].map((q) => r2(quant(a, q))).join(' / ') : '-');
const tallyOf = (l) => `${l.filter((x) => x.ok === true).length}/${l.filter((x) => x.ok === false).length}/${l.filter((x) => x.ok == null).length}`;
export const WORST_MAX = 25;
export function report(rows, name, { say }) {
  // rows: [{ p, R, C }]
  say(`checks over ${rows.length} pools: pass / fail / not checked; ratios are ours / reference at p5 / p25 / median / p75 / p95 of the pools compared`);
  for (const side of ['out', 'in']) {
    say(side === 'out' ? '\nA. AGAINST OUTSIDE SOURCES' : '\nB. OUR OWN FIGURES AGAINST EACH OTHER');
    for (const c of CHECKS.filter((x) => x.side === side)) {
      const l = rows.map((x) => x.R[c.id]), ra = l.filter((x) => x.ok != null).map((x) => x.ratio).filter(isNum), why = new Map();
      for (const x of l) if (x.ok == null) why.set(x.why, (why.get(x.why) || 0) + 1);
      say(`${c.soft ? '(info) ' : ''}${c.id}: ${tallyOf(l).split('/').join(' / ')} | ${c.name}${c.tol ? ` (${c.tol})` : ''}${ra.length ? ` | ratios ${q5(ra)}` : ''}${why.size ? ` | not checked: ${[...why].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}`);
      if (!l.some((x) => x.ok === false)) continue;
      const split = (f) => [...new Set(rows.map((x) => f(x.p)))].sort().map((g) => `${g} ${tallyOf(rows.filter((x) => f(x.p) === g).map((x) => x.R[c.id]))}`).join(', ');
      say(`    ${split((p) => p.chain)} | ${split((p) => `${p.dex === 'pancakeswap' ? 'pcs ' : ''}v${p.v}`)} | ${split(kindOf)} | ${split(bandOf)}`);
    }
  }
  say('\nC. DISAGREEMENTS BY LIKELY CAUSE (a pool counts once per check; "basis" = two definitions, "open" = not settled; proven = the evidence held settles it)');
  const by = new Map();
  for (const x of rows) for (const c of x.C) { const k = `${c.id}\u0000${c.cause}\u0000${c.whose}\u0000${c.sure}`; by.set(k, [...(by.get(k) || []), c]); }
  const order = new Map(CHECKS.map((c, i) => [c.id, i]));
  for (const [k, l] of [...by].sort((a, b) => order.get(a[0].split('\0')[0]) - order.get(b[0].split('\0')[0]) || b[1].length - a[1].length)) {
    const [id, cause, whose, sure] = k.split('\u0000'), ra = l.map((c) => c.ratio).filter(isNum);
    say(`${id}: ${l.length} pools | ${cause} | looks wrong: ${whose === 'basis' ? 'neither, a difference of definition' : whose} (${sure === 'true' ? 'proven' : 'guess'})${ra.length ? ` | ours/ref median ${r2(median(ra))}, middle half ${r2(quant(ra, 0.25))}-${r2(quant(ra, 0.75))}, ours higher in ${ra.filter((x) => x > 1).length}` : ''}`);
  }
  const hard = CHECKS.filter((c) => !c.soft).map((c) => c.id), any = (side) => rows.filter((x) => CHECKS.some((c) => c.side === side && !c.soft && x.R[c.id].ok === false)).length;
  say(`pools with at least one outside disagreement: ${any('out')}; with at least one inside failure (info lines left out): ${any('in')}`);
  say(`\nD. THE LARGEST DISAGREEMENTS (our own proven faults first, * = one; one line a pool, at most ${WORST_MAX}; "a pool" = not certainly a public benchmark, or a token CoinGecko does not list)`);
  const ours = (x) => (x.C.some((c) => c.whose === 'ours' && c.sure) ? 1 : 0); // our own proven faults first
  const w = rows.map((x) => { const f = hard.map((id) => ({ id, ...x.R[id] })).filter((r) => r.ok === false && r.ratio > 0).sort((a, b) => dist(b) - dist(a)); return { x, f }; }).filter((y) => y.f.length).sort((a, b) => ours(b.x) - ours(a.x) || dist(b.f[0]) - dist(a.f[0])).slice(0, WORST_MAX);
  for (const { x, f } of w) say(`${ours(x) ? '* ' : ''}${name(x.p)}: ${f.slice(0, 5).map((r) => `${r.id} x${r2(r.ratio)}${r.win ? ` (${r.win})` : ''}`).join(', ')}`);
}

// ---- round 2: the windows before and after (25 Dec 2026) ----------------------------------------------------------------
// The published windows (BEFORE) against the same windows made again, here, by this branch's code from the sealed store: nothing
// is written. Three figures a window: published; "old rules" = the rules before round 2 on every day the store holds now (what
// the next pass of the old code would show: what heals by itself); new = this branch's. A fourth, "map" = this branch's with the fee
// APR by today's map, as before 26 Dec 2026 (scripts/aprown.mjs sets it beside the position's own). Kept as published, since they do not
// depend on the fees: the volatility, range, costs, the value in range and the last 24 hours' swap sums.
const feeRows = (sr, cur) => [...new Map([...sr.d, ...sr.h, cur].filter((x) => x.fg0 != null && x.fg1 != null && x.L != null).map((x) => [x.t, x])).values()].sort((a, b) => a.t - b.t);
const STATIC = (p) => (p.dynamicFee ? {} : { feeTier: p.feeTier, keeps: p.lpKeeps });
const OLD_PARTS = { byMap: () => true, agrees: () => true, steady: () => true, goodRecord: () => true, unproven: () => false, proven: () => null, volumes: () => new Map(), exactVol: () => new Map(), oneOff: () => new Map() };
export function remake(D, L) {
  const { windowDays, windowExtras } = L.exactfees, W = L.windows, live = D.live, out = new Map();
  const wethOf = (c) => lower(L.chains[c]?.c?.quotes?.find((q) => q.symbol === 'WETH')?.address);
  const P = (p) => ({ id: p.id, chain: p.chain, t0: p.t0?.addr, t1: p.t1?.addr, tvl: tvlOf(p) ?? 0, weth: wethOf(p.chain) }), book = L.sanity.marketBook(live.pools.map(P), D.gt);
  // A chain's own row of the pass is the one read at its own block: Base is read minutes after Ethereum, whose moment live.t is. By live.t
  // alone (until 26 Dec 2026) every Base window ended at the row of the hour before, up to 1.7 h short of the figure it was held against.
  const inPass = (c, r) => { const b = (live.chains || []).find((x) => x.id === c)?.block; return isNum(b) && r.block != null ? r.block <= b : r.t <= live.t + 1; };
  for (const p of live.pools) {
    const s = D.snaps?.get(p.id) || D.snaps?.get(lower(p.id)), series = s ? { h: s.h || [], d: s.d || [] } : null, last = series ? [...series.d, ...series.h].filter((r) => inPass(p.chain, r)).sort((a, b) => a.t - b.t).at(-1) : null;
    if (!last || p.stale || !isNum(p.t0?.dec) || !isNum(p.t1?.dec)) continue;
    const cur = { ...last }, now = cur.t, me = P(p), usdHist = D.usdHist ? D.usdHist(p) : null, sx = D.sx?.p?.get(p.id), gt = D.gt.get(p.id), dec = { d0: p.t0.dec, d1: p.t1.dec };
    const mkt = W.dayMarket(book, me, usdHist), from = live.t - 32 * DAY;
    const oldDays = windowDays(sx, { ...dec, mkt: (t) => book.pxOn(me, t), from }), newDays = windowDays(sx, { ...dec, mkt: mkt.px, from }), ex = windowExtras(sx, newDays, STATIC(p));
    const w24 = p.w?.['24h'], px1 = (t) => (usdHist?.[1] ? W.marketAt(usdHist[1], t, W.DAYPX) : null) ?? p.t1.usd;
    // the day's fees hour by hour as the counters grew (evenly where they did not): the store keeps the replay's sum only
    const all = feeRows(series, cur), sp = W.counterSpans(all, W.PARTS), usdOver = (x, y) => { const [a, b] = W.countersOver(sp, x, y).raw; return (a / 10 ** dec.d0) * (p.t0.usd ?? 0) + (b / 10 ** dec.d1) * (p.t1.usd ?? 0); };
    // The published figure is a day's fees over its own length. Until 26 Dec 2026 a window started at the hourly row up to an
    // hour before the last 24 hours (days over 1), which the counters filled: that part is taken out here, so the replay holds the
    // last 24 hours alone, as the window made here does (lib/windows.mjs feesFrom).
    const st = all.find((x) => x.t >= now - DAY - H)?.t ?? now - DAY, early = w24?.lpFeesUsd > 0 && w24.days > 1.005 && st < now - DAY ? Math.max(0, 1 - usdOver(st, now - DAY) / w24.lpFeesUsd) : 1;
    const hr = Array.from({ length: 24 }, (_, k) => usdOver(Math.max(st, now - DAY + k * H), Math.max(st, now - DAY + (k + 1) * H))), tot = sum(hr);
    const replay = w24?.feeSrc?.s >= 0.5 && isNum(w24.lpFeesUsd) && p.t1.usd > 0 ? { from: now - DAY, to: now, swaps: Array.from({ length: 24 }, (_, k) => { const t = now - DAY + (k + 0.5) * H, q = (10 ** dec.d1 / px1(t)) * (tot > 0 ? hr[k] / tot : 1 / 24); return { t, raw: [0, w24.lpFeesUsd * early * q], ...(isNum(w24.volUsd) ? { vol: [0, w24.volUsd * early * q] } : {}) }; }) } : null;
    const volumes = p.dynamicFee || !gt || isNum(gt.miss) ? null : new Map([...(gt.days || [])].filter(([d, v]) => isNum(v[0]) && d >= from).map(([d, v]) => [d, v[0]]));
    // the part of the day's fees no swap paid (the published window's own), as the scan's replay marks it
    const gift = replay && w24.oneOff?.usd > 0 && w24.lpFeesUsd > 0 ? Math.min(1, w24.oneOff.usd / w24.lpFeesUsd) : 0;
    if (gift > 0) replay.swaps = replay.swaps.flatMap((s) => [{ ...s, raw: s.raw.map((x) => x * (1 - gift)) }, { t: s.t, raw: s.raw.map((x) => x * gift), vol: [0, 0], one: 1 }]);
    const base = { feeTier: p.feeTier, routeTier: p.routeTier ?? null, lpKeeps: p.lpKeeps, ...dec, usd0: p.t0.usd ?? null, usd1: p.t1.usd ?? null, tvlUsd: tvlOf(p), gasUsd: (live.chains || []).find((c) => c.id === p.chain)?.gasUsd ?? null, walls: p.shape?.walls ?? null, checkList: p.checks || [], replay, usdHist };
    const flat = Array.from({ length: 33 * 24 }, (_, k) => ({ t: now - k * H, px: 1 })).reverse(); // the published volatility stands in (hourVariance below)
    const run = (k, pool, parts) => {
      const w = p.w?.[k]; if (!w) return null;
      const why = p.w[k]?.gem?.why || {}, gf = { markoutToFee: why.mk ?? null, traders7d: why.tr ?? null };
      return W.windowMetrics({ window: k, series, cur, chain: p.chain, config: { ...D.config, ticket: live.ticket }, pool: { ...base, ...pool, inRangeUsd: () => w.inRangeUsd ?? null, warnings: (why.wn || []), flow: { [k]: { gemFlow: gf } } } },
        { parts: { ...W.PARTS, marketHours: () => flat, hourVariance: () => (isNum(w.sigma) ? w.sigma ** 2 : null), onMarket: () => true, ...parts } });
    };
    const r = { oldDays, newDays, one: ex.one, vol: ex.vol, now, book: me, mkt, volumes, series, cur, w: {} };
    const now2 = { exact: newDays, exactVol: ex.vol, oneOff: ex.one, volumes };
    for (const [k] of WINS) r.w[k] = { old: run(k, { exact: oldDays }, { ...OLD_PARTS, ...(k === '30d' ? { view: (sr, t, ms) => ({ ...W.PARTS.view(sr, t, ms), h: [] }) } : {}) }), map: run(k, now2, { byMap: () => true }), now: run(k, now2, {}) };
    out.set(p.id, r);
  }
  return { out, book };
}
// the published pool with a remade window's figures in it (the checks read them as they read the published ones)
const withWin = (p, r, kind) => ({ ...p, w: Object.fromEntries(WINS.map(([k]) => {
  const w = p.w?.[k], n = r?.w?.[k]?.[kind]; if (!w || !n) return [k, w ?? null];
  return [k, { ...w, days: n.days, partial: n.partial, lpFeesUsd: n.lpFeesUsd, volUsd: n.volUsd, protocolFeesUsd: n.protocolFeesUsd, feeSrc: n.feeSrc, priceSrc: n.priceSrc, aggApr: n.aggApr, oneOff: n.oneOff, unproven: n.unproven }];
})) });
const perDay = (w) => (w && isNum(w.lpFeesUsd) && w.days > 0 ? w.lpFeesUsd / w.days : null);
const usdS = (x) => (!isNum(x) ? '-' : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${x.toFixed(x < 10 ? 2 : 0)}`), pcS = (x) => (!isNum(x) ? '-' : `${(100 * x).toFixed(Math.abs(x) < 0.1 ? 2 : 1)}%`);
const dd = (t) => new Date(t).toISOString().slice(5, 10);
export function reportAfter(D, L, { say, name, ctx }) {
  const { out } = remake(D, L), W = L.windows, pools = D.live.pools.map((p) => ({ ...p, _t: D.live.t })).filter((p) => out.has(p.id)), t = D.live.t;
  say(`\nF. ROUND 2, BEFORE AND AFTER: ${pools.length} pools' windows made again from the sealed store (published / old rules on every day held now / new rules); token prices by day: ${D.usdHist ? 'the loop\'s own price cache' : 'today\'s only'}; nothing written`);
  // how far the remake can be trusted: the old rules against the published figure, where the published window used every day the old rules can
  const tod = (t % DAY) / DAY, usedOf = (w) => { const s = w?.feeSrc?.s; if (!isNum(s)) return null; const f = s - Math.floor(s); return Math.max(0, Math.abs(f - tod) < 0.03 ? Math.floor(s) : Math.floor(s + 0.02) - 1); };
  const inWin = (days, r, w) => [...days.keys()].filter((d) => d >= r.now - w.days * DAY - 60e3 && d + DAY <= r.now).length;
  const rows = pools.map((p) => { const r = out.get(p.id), w = p.w?.['30d']; return { p, r, w, used: usedOf(w), old: w && isNum(w.days) ? inWin(r.oldDays, r, w) : null, held: w && isNum(w.days) ? inWin(r.newDays, r, w) : null }; });
  const same = rows.filter((x) => x.used != null && x.used === x.old).map((x) => { const a = perDay(x.r.w['30d'].old), b = perDay(x.w); return a > 0 && b > 0 ? a / b : null; }).filter(isNum);
  say(`the remake itself: old rules / published 30d fees a day on the ${same.length} windows that used the same days: ${q5(same)}, within 5% ${same.length ? Math.round((100 * same.filter((x) => Math.abs(x - 1) <= 0.05).length) / same.length) : '-'}%`);
  // why held days were not used
  const h = rows.filter((x) => x.used != null && x.held != null), late = (x) => Math.max(0, x.old - x.used), ref = (x) => Math.max(0, x.held - x.old);
  say(`swap-read days held but not used by the published 30d windows: ${sum(h.map(late))} pool-days in ${h.filter((x) => late(x)).length} pools (2+ days: ${h.filter((x) => late(x) >= 2).length}) read by the same pass after its windows; ${sum(h.map(ref))} pool-days in ${h.filter((x) => ref(x)).length} pools (2+ days: ${h.filter((x) => ref(x) >= 2).length}) refused for want of a market price that day (no candle has the token as its base)`);
  // counters against the swaps, by how much the liquidity moved
  const cal = [];
  for (const { p, r } of rows) {
    const all = feeRows(r.series, r.cur), sp = W.counterSpans(all, W.PARTS);
    const ends = W.counterSpans(all, W.PARTS).map((s, i) => { const a = Number(all[i].L), b = Number(all[i + 1].L), l = Number(W.PARTS.intervalL(all[i].L, all[i + 1].L)); return { ...s, lo: l > 0 ? Math.min(a, b) / l : 1, hi: l > 0 ? Math.max(a, b) / l : 1 }; });
    for (const [d, a] of r.newDays) {
      const c = W.countersOver(sp, d, d + DAY); if (c.ms < 0.9 * DAY || !(p.t1.usd > 0) || !(p.t0.usd > 0)) continue;
      const u = (x) => (x[0] / 10 ** p.t0.dec) * p.t0.usd + (x[1] / 10 ** p.t1.dec) * p.t1.usd, one = r.one.get(d);
      const e = u(a); if (!(e >= 5)) continue;
      cal.push({ r: u(c.raw) / c.ms * DAY / e, sway: c.sway, ends: W.countersOver(ends, d, d + DAY).sway, fine: all.filter((x) => x.t >= d && x.t < d + DAY).length >= 12, one: !!one });
    }
  }
  const okIn = (l, b) => (l.length ? `${Math.round((100 * l.filter((x) => Math.abs(x.r - 1) <= b).length) / l.length)}%` : '-');
  for (const [k, lab] of [['sway', 'liquidity sway over the rows around'], ['ends', 'sway between an interval\'s own ends']]) for (const fine of [true, false]) {
    say(`counters / swaps on the same day, ${fine ? 'hourly' : 'daily'} rows, by ${lab}:`);
    let lo = 0; for (const hi of [1.05, 1.25, 1.5, 2, 3, 10, Infinity]) { const l = cal.filter((x) => x.fine === fine && x[k] > lo && x[k] <= hi); if (l.length) say(`    ${lo ? `${lo}-` : 'up to '}${hi === Infinity ? 'more' : hi}: ${l.length} pool-days, ${q5(l.map((x) => x.r))}, within 10% ${okIn(l, 0.1)}, 25% ${okIn(l, 0.25)}`); lo = hi; }
  }
  // the outside volume, proven or not
  const pv = rows.map((x) => { const rate = !x.p.dynamicFee && x.p.lpKeeps > 0 && x.p.feeTier > 0 ? x.p.feeTier * x.p.lpKeeps : null, usd = new Map([...x.r.newDays].map(([d, a]) => { const u = (i, T) => (a[i] / 10 ** T.dec) * ((D.usdHist?.(x.p)?.[i] ? W.marketAt(D.usdHist(x.p)[i], d + DAY, W.DAYPX) : null) ?? T.usd ?? NaN); return [d, u(0, x.p.t0) + u(1, x.p.t1)]; })); return { x, rate, ok: !!W.provenVolumes(x.r.volumes, usd, rate), n: [...usd].filter(([d, u]) => u >= 1 && x.r.volumes?.has(d)).length }; });
  say(`the candles' volume x the LP fee: proven on ${pv.filter((x) => x.ok).length} pools' own swap days; not on ${pv.filter((x) => !x.ok && x.rate && x.n >= 5).length} with 5+ days to compare; ${pv.filter((x) => !x.ok && x.rate && x.n < 5).length} with fewer; ${pv.filter((x) => !x.rate).length} without a fixed fee`);
  // the checks before and after
  const ids = ['days-7d', 'days-30d', 'gt-7d', 'gt-30d', 'vol-7d', 'vol-30d', 'nested', 'missing-days', 'day-sources'];
  const R = new Map(['pub', 'old', 'now'].map((k) => [k, new Map(pools.map((p) => { const q = k === 'pub' ? p : withWin(p, out.get(p.id), k); return [p.id, runChecks(q, ctx(p))]; }))]));
  for (const id of ids) say(`${id}: ${['pub', 'old', 'now'].map((k) => tallyOf(pools.map((p) => R.get(k).get(p.id)[id])).split('/').join(' / ')).join('  ->  ')} (pass / fail / not checked: published -> old rules, days held now -> new)`);
  const share = (k, wk) => { const w = pools.map((p) => (k === 'pub' ? p.w?.[wk] : out.get(p.id).w[wk][k])).filter(Boolean), n = wk === '7d' ? 7 : wk === '30d' ? 30 : 1; return `${w.filter((x) => x.feeSrc?.x > 0.15 * n).length}`; };
  for (const [wk] of WINS) {
    const c = pools.filter((p) => p.w?.[wk]).map((p) => { const a = perDay(p.w[wk]), b = perDay(out.get(p.id).w[wk].now), o = perDay(out.get(p.id).w[wk].old); return { a, b, o, r: a > 0 && b > 0 ? b / a : null, blank: a != null && b == null, filled: a == null && b != null, n: out.get(p.id).w[wk].now }; }), rr = c.map((x) => x.r).filter(isNum), ro = c.map((x) => (x.b > 0 && x.o > 0 ? x.b / x.o : null)).filter(isNum), over = (z) => rr.filter((x) => Math.abs(x - 1) > z).length;
    say(`${wk}: ${c.length} windows; fee APR changed over 1% ${over(0.01)}, over 5% ${over(0.05)}, over 25% ${over(0.25)} (down ${rr.filter((x) => x < 0.95).length}, up ${rr.filter((x) => x > 1.05).length} past 5%); blank now, a figure before ${c.filter((x) => x.blank).length}; a figure now, blank before ${c.filter((x) => x.filled).length}; new/published ${q5(rr)}; new/old rules, same inputs ${q5(ro)}, over 5% ${ro.filter((x) => Math.abs(x - 1) > 0.05).length}; over 15% of the days from counters ${share('pub', wk)} -> ${share('old', wk)} -> ${share('now', wk)}; with a day at the proven volume ${c.filter((x) => x.n?.feeSrc?.g > 0).length}; with an unproven day ${c.filter((x) => x.n?.feeSrc?.u > 0).length}; with fees no swap paid ${c.filter((x) => x.n?.oneOff).length}`);
  }
  // the pools the first round found wrong, and the ones that change most
  const wrong = pools.filter((p) => ['days-30d', 'gt-30d'].some((id) => R.get('pub').get(p.id)[id].ok === false) || ['vol-7d', 'vol-30d'].some((id) => R.get('pub').get(p.id)[id].ok === false)), chg = (p) => { const a = perDay(p.w?.['30d']), b = perDay(out.get(p.id).w['30d']?.now); return a > 0 && b > 0 ? Math.abs(Math.log(b / a)) : a > 0 && b == null ? 9 : 0; };
  const line = (p) => { const r = out.get(p.id), w = p.w['30d'], o = r.w['30d']?.old, n = r.w['30d']?.now, tv = tvlOf(p), apr = (x) => (perDay(x) != null && tv > 0 ? (365 * perDay(x)) / tv : null), v = (k) => ['days-30d', 'gt-30d'].map((id) => { const q = R.get(k).get(p.id)[id]; return q.ok == null ? '?' : q.ok ? 'ok' : `x${r2(q.ratio)}`; }).join(' '); const x = rows.find((y) => y.p.id === p.id);
    const pub = name(p) !== 'a pool', rel = (y) => (perDay(y) != null && perDay(w) > 0 ? `x${r2(perDay(y) / perDay(w))}` : '-'), vol7 = r.w['7d']?.now?.volUsd, was7 = p.w['7d']?.volUsd; // a pool not named: ratios only, no amount
    return `${name(p)}: 30d fees a day ${pub ? `${usdS(perDay(w))} -> ${usdS(perDay(o))} -> ${usdS(perDay(n))}; fees/TVL APR ${pcS(apr(w))} -> ${pcS(apr(o))} -> ${pcS(apr(n))}` : `x1 -> ${rel(o)} -> ${rel(n)}`}; settled days, candles: ${v('pub')} -> ${v('old')} -> ${v('now')}; swap days used ${x.used ?? '-'}, held ${x.held ?? '-'} (refused ${ref(x)}, read late ${late(x)}); new sources ${n?.feeSrc ? Object.entries(n.feeSrc).map(([k, z]) => `${k} ${z}`).join(' ') : n?.unproven ? `unproven ${n.unproven} d` : '-'}; 7d volume x${r2(was7 > 0 && isNum(vol7) ? vol7 / was7 : null)}; 30d fees no swap paid ${pcS(n?.oneOff && n.lpFeesUsd > 0 ? n.oneOff.usd / n.lpFeesUsd : 0)}`; };
  say(`the ${wrong.length} pools whose 30d fees or shown volume failed before (published -> old rules on the days held now -> new):`);
  for (const p of wrong.sort((a, b) => chg(b) - chg(a)).slice(0, 40)) say(`  ${line(p)}`);
  const gifts = pools.filter((p) => ['7d', '30d'].some((k) => out.get(p.id).w[k]?.now?.oneOff));
  for (const p of gifts.slice(0, 10)) { const n = out.get(p.id).w['7d']?.now, o = p.w['7d']; say(`  fees no swap paid: ${name(p)}: 7d volume shown / the settled swaps' ${r2(R.get('pub').get(p.id)['vol-7d'].ratio)} -> ${r2(R.get('now').get(p.id)['vol-7d'].ratio)} (new / published ${r2(o?.volUsd > 0 && isNum(n?.volUsd) ? n.volUsd / o.volUsd : null)}); of the 7d LP fees ${pcS(n?.oneOff && n.lpFeesUsd > 0 ? n.oneOff.usd / n.lpFeesUsd : 0)}, of the 30d ${pcS(out.get(p.id).w['30d']?.now?.oneOff ? out.get(p.id).w['30d'].now.oneOff.usd / out.get(p.id).w['30d'].now.lpFeesUsd : 0)}`); }
  const d24 = pools.map((p) => ({ p, a: perDay(out.get(p.id).w['24h']?.old), b: perDay(out.get(p.id).w['24h']?.now) })).filter((x) => x.a > 0 && x.b > 0 && Math.abs(x.b / x.a - 1) > 0.05);
  say(`24h windows the new rules move over 5%: ${d24.length}, of them ${d24.filter((x) => !(x.p.w['24h'].feeSrc?.s >= 0.5)).length} whose day's swaps were not read (yesterday's hours from the held day in the counters' place), new/old ${q5(d24.map((x) => x.b / x.a))}`);
  const blank = pools.filter((p) => ['7d', '30d'].some((k) => perDay(p.w?.[k]) != null && perDay(out.get(p.id).w[k]?.now) == null));
  say(`fees held back now (a figure before): ${blank.length}`);
  for (const p of blank.slice(0, 20)) { const r = out.get(p.id), x = rows.find((y) => y.p.id === p.id), n7 = r.w['7d']?.now, n30 = r.w['30d']?.now; say(`  ${name(p)}: 7d ${n7?.unproven != null ? `${n7.unproven} days unproven` : 'kept'}, 30d ${n30?.unproven != null ? `${n30.unproven} days unproven` : 'kept'}; swap days held ${x.held ?? '-'}, candles ${r.volumes ? `${r.volumes.size} days` : 'none'}, ${kindOf(p)} v${p.v}, ${bandOf(p)}`); }
  const still = pools.filter((p) => ['days-7d', 'days-30d', 'gt-7d', 'gt-30d', 'vol-7d', 'vol-30d'].some((id) => R.get('now').get(p.id)[id].ok === false));
  say(`still failing with the new rules: ${still.length}`); for (const p of still.slice(0, 15)) say(`  ${name(p)}: ${ids.map((id) => [id, R.get('now').get(p.id)[id]]).filter(([, q]) => q.ok === false).map(([id, q]) => `${id} x${r2(q.ratio)}`).join(', ')}; ${ids.map((id) => [id, R.get('now').get(p.id)[id]]).filter(([id, q]) => id === 'days-30d' || id === 'gt-30d').map(([id, q]) => `${id} ${q.ok == null ? q.why : q.ok}`).join(', ')}`);
  // the default window's gem, same inputs, old rules against new
  for (const dw of ['24h', '7d', '30d']) {
    const g = pools.map((p) => { const w = out.get(p.id).w[dw]; return { p, a: w?.old?.gem, b: w?.now?.gem, c: p.w?.[dw]?.gem }; }).filter((x) => x.a && x.b), gd = g.filter((x) => (x.a.total ?? -1) !== (x.b.total ?? -1)), by = (l) => { const m = new Map(); for (const x of l) for (const k of ['yield', 'thinness', 'flow', 'staying']) if (x.a[k] !== x.b[k]) m.set(k, (m.get(k) || 0) + 1); return [...m].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'; };
    say(`gem ${dw}${dw === (D.live.defaultWindow || '24h') ? ' (the one shown)' : ''}: remade with the old rules within 3 points of the published on ${g.filter((x) => isNum(x.a.total) && isNum(x.c?.total) && Math.abs(x.a.total - x.c.total) <= 3).length} of ${g.filter((x) => isNum(x.a.total) && isNum(x.c?.total)).length} scored; new against old rules: ${gd.length} differ (parts: ${by(gd)}), ${gd.filter((x) => isNum(x.a.total) && isNum(x.b.total) && Math.abs(x.a.total - x.b.total) >= 5).length} by 5 points or more, ${gd.filter((x) => isNum(x.a.total) && !isNum(x.b.total)).length} lose their score, ${gd.filter((x) => !isNum(x.a.total) && isNum(x.b.total)).length} gain one`);
    for (const x of gd.filter((y) => isNum(y.a.total) || isNum(y.b.total)).sort((q, w) => Math.abs((w.a.total ?? 0) - (w.b.total ?? 0)) - Math.abs((q.a.total ?? 0) - (q.b.total ?? 0))).slice(0, 10)) say(`  ${name(x.p)}: ${x.a.total ?? '-'} -> ${x.b.total ?? '-'} (yield ${x.a.yield ?? '-'} -> ${x.b.yield ?? '-'}, thinness ${x.a.thinness ?? '-'} -> ${x.b.thinness ?? '-'}; typical day over ${x.a.why?.yd ?? '-'} -> ${x.b.why?.yd ?? '-'} days)`);
  }
  // the oddities, day by day: each settled day's figure in the history against its candle, the pool's price against the market's
  const odd = [/^REZ\/USDC 1\.099%.*v4/, /^CRV\/USDT 0\.3%/, /^SAN\/WETH 0\.3%/, /^COMP\/WETH 0\.3%/, /^YUSD\/USDT 0\.0125%/];
  for (const p of pools.filter((q) => odd.some((re) => re.test(name(q))))) {
    const r = out.get(p.id), X = ctx(p), f = gtFee(p), e = D.sx.p.get(p.id), dec = p.t0.dec - p.t1.dec;
    say(`${name(p)}: swap days held ${r.newDays.size} of 31, one-off days ${r.one.size}, first seen ${p.firstSeen ? dd(p.firstSeen) : '-'}, off market ${p.offMarket}; days whose fees or volume are over 1.25x or under 0.8x the candle's (day: fee source, fees / candle, volume / candle, pool price / market, no swap paid share, two amounts known):`);
    const bad = X.days30.map((x) => { const c = f(x), v = e?.d?.get(x.t), m = r.mkt.px(x.t), o = r.one.get(x.t), a = r.newDays.get(x.t); return { x, fr: c > 0 && isNum(x.fee) ? x.fee / c : null, vr: x.gt > 0 && isNum(x.vol) ? x.vol / x.gt : null, px: v && isNum(v[1]) && m > 0 ? (v[1] * 10 ** dec) / m : null, one: o && a ? (o[0] + o[1]) / Math.max(1e-30, a[0] + a[1]) : 0, split: !!v && v.length >= 7 }; }).filter((z) => [z.fr, z.vr].some((q) => isNum(q) && (q > 1.25 || q < 0.8)));
    for (const z of bad.slice(-10)) say(`    ${dd(z.x.t)}: ${z.x.feeSrc ?? '-'} ${r2(z.fr)}, ${z.x.volSrc ?? '-'} ${r2(z.vr)}, price ${r2(z.px)}, one-off ${r2(z.one)}, ${z.split ? 'yes' : 'no'}`);
  }
  // the pools whose own 24 h verdict against DexScreener failed: what is known of yesterday
  const R0 = R.get('pub'), offNow = (q) => ['ds-now', 'gt-hours'].every((id) => R0.get(q.id)[id].ok === false);
  for (const p of pools.filter((q) => check(q, 'fees-vs-aggregator') === false || check(q, 'volume-vs-aggregator') === false || offNow(q))) {
    const r = out.get(p.id), X = ctx(p), y = X.days30.at(-1), f = gtFee(p), w = p.w?.['24h'], c = f(y), wk = X.days7.filter((x) => x.volSrc === 's' && x.gt > 0);
    say(`24h off (${[R0.get(p.id)['pass-volume'].ok === false && 'pass volume', R0.get(p.id)['pass-fees'].ok === false && 'pass fees', offNow(p) && 'both outside sources now'].filter(Boolean).join(', ')}): ${name(p)}: ours / DexScreener now ${r2(R0.get(p.id)['ds-now'].ratio)}, ours / candles same hours ${r2(R0.get(p.id)['gt-hours'].ratio)}; the last ${wk.length} settled days' volume / candles ${r2(wk.length ? sum(wk.map((x) => x.vol)) / sum(wk.map((x) => x.gt)) : null)}; ${kindOf(p)} v${p.v}, ${bandOf(p)}, swaps ${w?.swaps > 100 ? 'over 100' : w?.swaps > 30 ? '31-100' : 'up to 30'}; yesterday: fees / candle ${r2(c > 0 && isNum(y.fee) ? y.fee / c : null)} (${y.feeSrc ?? '-'}), volume / candle ${r2(y.gt > 0 && isNum(y.vol) ? y.vol / y.gt : null)}; one-off days ${r.one.size}; off market ${p.offMarket}`);
  }
  return { out, R };
}

// The tokens' market USD paths as the scan gives them to the windows (lib/history.mjs usdPath), from the loop's price caches
// restored read-only by diag.yml: (p) → [path0 | null, path1 | null]; null without the caches (today's prices then stand).
async function pricePaths(live, dir) {
  if (!fs.existsSync(path.join(dir, 'history-1h.json'))) return null;
  const { makeHourlyCache, makeHistoryCache, usdPath } = await import('../lib/history.mjs'), { CHAINS } = await import('../lib/chains.mjs');
  const hh = makeHourlyCache(path.join(dir, 'history-1h.json'), { now: live.t }), day = makeHistoryCache(path.join(dir, 'history.json')).entries(), memo = new Map();
  const one = (chain, T) => {
    const c = CHAINS[chain], weth = c?.c?.quotes?.find((q) => q.symbol === 'WETH')?.address, a = /^0x0{40}$/i.test(String(T?.addr)) ? weth : T?.addr, k = `${c?.coingecko}:${a}`;
    if (!memo.has(k)) { const get = (kk) => [hh.get(kk), (day[kk]?.pts || []).map(([t, price]) => ({ t, price }))]; let [h, d] = get(k); if (!h && !d.length) [h, d] = get(k.toLowerCase()); memo.set(k, h || d.length ? usdPath(h, d, { usdNow: T?.usd ?? null, nowS: live.t / 1000 }) : null); }
    return memo.get(k);
  };
  return (p) => [one(p.chain, p.t0), one(p.chain, p.t1)];
}

// ---- the run (Actions) ------------------------------------------------------------------------------------------------
// APR_PART=after: section F alone (no outside call), a minute instead of six. APR_PART=ends: the top and the bottom 10% of every
// ranked figure, on the new code's figures (scripts/aprends.mjs), two to three minutes.
export async function main({ env = process.env, now = Date.now(), getJson = null, pause = (ms) => new Promise((r) => setTimeout(r, ms)), out = null, data = null, gtMs = 4000, gtMax = 70, budgetMs = 6 * 60e3 } = {}) {
  const lines = [], KEYS = Object.entries(env).filter(([k, v]) => /KEY|TOKEN|PASS|SECRET/.test(k) && v && v.length >= 6).map(([, v]) => v), t0 = Date.now();
  let sens = [];
  const say = (m) => { for (const l0 of String(m).split('\n')) { let l = l0; for (const k of KEYS) l = l.split(k).join('[key]'); if (/0x[0-9a-f]{8,}/i.test(l) || countHits(l) > 0 || sens.some((s) => s.length >= 4 && l.toLowerCase().includes(s))) l = 'a line held back'; lines.push(l); (out || console._pub)(l); } };
  const cat = (e) => (String(e?.message || e).replace(/0x\w+|https?:\S+/g, '').match(/[A-Za-z ]+/) || ['error'])[0].trim().split(/\s+/).slice(0, 4).join(' ').slice(0, 40);
  getJson = getJson || (await import('../lib/rpc.mjs')).getJson;
  let D = data;
  if (!D) {
    const { openStore } = await import('../lib/store.mjs'), { readWatchList } = await import('../lib/watch.mjs'), { loadConfig } = await import('../lib/config.mjs');
    const { unpackGt } = await import('../lib/feehist.mjs');
    const store = openStore(), W = readWatchList({ store, env });
    let C = { config: {}, sealed: false }; try { C = loadConfig({ env }); } catch { C = { config: {}, sealed: false }; }
    const { parseStore } = await import('../lib/snapshots.mjs'), { unpackSx } = await import('../lib/exactfees.mjs'), snap = store.get('snapshots.json');
    D = { live: store.get('live.json'), hist: store.get('history.json'), gt: unpackGt(snap?.gt), sx: unpackSx(snap?.sx), snaps: parseStore(snap), backtest: env.APR_PART === 'ends' ? (() => { try { return store.get('backtest.json'); } catch { return null; } })() : null, config: C.config, watchRead: W.read, watch: W.entries, configSealed: C.sealed, sensitive: C.config.leakSensitive || [] };
  }
  if (!D.usdHist && !data) D.usdHist = await pricePaths(D.live, env.APR_CACHE || 'pinned/out/cache');
  const { live, hist, gt } = D, ends = env.APR_PART === 'ends' && !!D.sx, only = env.APR_PART === 'after' && !!D.sx;
  if (only) { getJson = async () => { throw new Error('not asked'); }; gtMax = 0; }
  if (ends) gtMax = 0; // its own questions, for the pools at an end only (scripts/aprends.mjs)
  sens = (D.sensitive || []).filter((s) => typeof s === 'string').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!live?.pools?.length || !hist?.pools) { say('data: live or history missing, nothing to check'); return { code: 1, lines }; }
  const firstRow = (id) => { const h = hist.pools[id] || hist.pools[lower(id)], t = [h?.h?.[0]?.[0], h?.d?.[0]?.[0]].filter(isNum); return t.length ? Math.min(...t) : null; };
  const pools = live.pools.map((p) => { const a = firstRow(p.id); return { ...p, _t: live.t, _young: a == null || live.t - a < DAY - H }; }), age = now - live.t;
  say(`APR check, round 1: ${pools.length} pools, the pass ${(age / H).toFixed(1)} h old, history ${hist.t === live.t ? 'from the same pass' : `${(Math.abs(hist.t - live.t) / H).toFixed(1)} h apart`}; read-only, no figure changed`);
  const byId = new Map(pools.map((p) => [lower(p.id), p]));
  // outside, one call per 30 pools
  const { dexScreenerPairsNow } = await import('../lib/aggregators.mjs'), { CHAINS } = await import('../lib/chains.mjs');
  const ds = new Map(), dsUnread = new Set(); let calls = 0;
  for (const chain of [...new Set(pools.map((p) => p.chain))]) {
    try { const r = await dexScreenerPairsNow(getJson, CHAINS[chain]?.dexscreener ?? chain, pools.filter((p) => p.chain === chain).map((p) => p.id)); calls += r.calls; for (const [k, v] of r.got) ds.set(k, v); for (const k of r.unread) dsUnread.add(k); } catch (e) { say(`DexScreener (${chain}): ${cat(e)}`); pools.filter((p) => p.chain === chain).forEach((p) => dsUnread.add(lower(p.id))); }
  }
  const wethOf = (c) => lower(CHAINS[c]?.c?.quotes?.find((q) => q.symbol === 'WETH')?.address);
  let L = { got: new Map(), why: new Map() }, llRows = null;
  try { const j = await getJson('https://yields.llama.fi/pools', { headers: { accept: 'application/json' } }, 60000); llRows = Array.isArray(j?.data) ? j.data : null; if (llRows) L = llamaMatch(pools, llRows, wethOf); } catch (e) { say(`DefiLlama yields: ${cat(e)}`); }
  say(`outside: DexScreener ${ds.size} answered, ${dsUnread.size} unread, ${calls} calls; DefiLlama ${llRows ? `${llRows.length} rows, ${L.got.size} pools matched one to one` : 'not read'}; GeckoTerminal day candles held for ${pools.filter((p) => gt.get(p.id)?.days?.size || gt.get(lower(p.id))?.days?.size).length}`);
  const ctx = new Map(pools.map((p) => {
    const id = lower(p.id), g = gt.get(p.id) || gt.get(id), h = hist.pools[p.id] || hist.pools[id];
    return [p.id, { now, live: { t: p.stale || live.t, ticket: live.ticket, gasUsd: (live.chains || []).find((c) => c.id === p.chain)?.gasUsd ?? null }, histDays: p._young ? 0 : 9, days7: settled(h, g?.days, live.t, 7), days30: settled(h, g?.days, live.t, 31), gtKnown: !!g?.days?.size, ds: ds.get(id) || null, dsRead: !dsUnread.has(id), hour: null, llama: L.got.get(p.id) || null, llamaWhy: llRows ? L.why.get(p.id) : 'DefiLlama not read' }];
  }));
  // the same hours at GeckoTerminal: the pools whose 24 h disagree (largest first), then a control group that agrees
  const first = pools.map((p) => ({ p, R: runChecks(p, ctx.get(p.id)) })), size = (x) => tvlOf(x.p) ?? 0;
  const off = first.filter((x) => ['pass-volume', 'pass-fees', 'ds-now'].some((k) => x.R[k].ok === false) && !x.p.dynamicFee).sort((a, b) => size(b) - size(a));
  const good = first.filter((x) => x.R['ds-now'].ok === true && x.R['pass-fees'].ok !== false).sort((a, b) => (lower(a.p.id) < lower(b.p.id) ? -1 : 1)).slice(0, 12);
  const ask = [...off, ...good].slice(0, gtMax); let asked = 0, ans = 0, refused = 0;
  for (const { p } of ask) {
    if (Date.now() - t0 > budgetMs || refused >= 6) break;
    asked++;
    const url = `https://api.geckoterminal.com/api/v2/networks/${CHAINS[p.chain]?.gecko}/pools/${lower(p.id)}/ohlcv/hour?aggregate=1&limit=72&currency=usd`;
    let j = null; try { j = await getJson(url, { headers: { accept: 'application/json' } }, 20000); } catch (e) { if (/429/.test(String(e?.message))) { refused++; await pause(gtMs * 9); try { j = await getJson(url, { headers: { accept: 'application/json' } }, 20000); } catch { j = null; } } }
    const h = hours24(j?.data?.attributes?.ohlcv_list, p.stale || live.t);
    if (h) { ans++; ctx.get(p.id).hour = h; }
    await pause(gtMs);
  }
  if (!ends) say(`GeckoTerminal hourly candles: ${ask.length} pools wanted (${good.length} a control group that agrees), ${asked} asked, ${ans} answered whole`);
  if (ends) {
    const { runEnds } = await import('./aprends.mjs'), M = { exactfees: await import('../lib/exactfees.mjs'), windows: await import('../lib/windows.mjs'), sanity: await import('../lib/sanity.mjs'), chains: CHAINS };
    let r = null; try { r = await runEnds(D, M, { say, pools, ctx: (p) => ctx.get(p.id), getJson, pause, gecko: (p) => CHAINS[p.chain]?.gecko, swaps: data ? null : {}, gtMs: gtMs && Math.max(gtMs, 6500) }); } catch (e) { say(`ends: ${cat(e)}`); if (data) throw e; }
    say(`${Math.round((Date.now() - t0) / 1000)} s`); return { code: r ? 0 : 1, lines, ...r };
  }
  const rows = pools.map((p) => { const X = ctx.get(p.id), R = runChecks(p, X); return { p, R, C: causesOf(p, X, R) }; });
  if (!only) report(rows, nameGuard({ pools, watchRead: D.watchRead, watch: D.watch, configSealed: D.configSealed, sensitive: D.sensitive }), { say });
  if (D.sx) {
    const L = { exactfees: await import('../lib/exactfees.mjs'), windows: await import('../lib/windows.mjs'), sanity: await import('../lib/sanity.mjs'), chains: CHAINS };
    try { reportAfter(D, L, { say, name: nameGuard({ pools, watchRead: D.watchRead, watch: D.watch, configSealed: D.configSealed, sensitive: D.sensitive }), ctx: (p) => ctx.get(p.id) }); } catch (e) { say(`round 2: ${cat(e)}`); if (data) throw e; }
  }
  if (only) { say(`${Math.round((Date.now() - t0) / 1000)} s`); return { code: 0, lines, rows }; }
  // what fee DefiLlama itself counts: its last day's APY x its TVL / its volume, against the LP fee and against the whole tier
  const ll = pools.filter((p) => p.lpKeeps < 0.97 && lpRate(p) != null).map((p) => { const l = L.got.get(p.id); return l && l.apy1 > 0 && l.tvl > 0 && l.vol1 > 0 ? (l.apy1 * l.tvl) / 365 / l.vol1 / lpRate(p) : null; }).filter(isNum);
  say(`\nDefiLlama's own fee rate / our LP fee, pools with a protocol cut: ${ll.length} pools, ${q5(ll)} (1 = it takes the cut off; 1.2-1.5 = it counts the whole fee)`);
  const l7 = pools.map((p) => { const l = L.got.get(p.id); return l && l.apy7 > 0 && l.tvl > 0 && l.vol7 > 0 && lpRate(p) != null ? (l.apy7 * l.tvl * 7) / 365 / l.vol7 / lpRate(p) : null; }).filter(isNum);
  say(`DefiLlama's own 7-day APY / the APR its own 7-day volume, LP fee and TVL give: ${l7.length} pools, ${q5(l7)}, within 10% in ${l7.filter((x) => Math.abs(x - 1) <= 0.1).length} (1 = consistent with itself)`);
  // one settled day at a time against the candles, by how our day was read; then the part of the 30d window that came from counters
  const dayR = { s: [], x: [] }, part = [];
  for (const { p, R } of rows) {
    if (p.dynamicFee || lpRate(p) == null) continue; const X = ctx.get(p.id), of = gtFee(p);
    for (const d of X.days30) if (dayR[d.feeSrc] && of(d) >= 5 && isNum(d.fee)) dayR[d.feeSrc].push(d.fee / of(d));
    const w = p.w?.['30d'], S = spanOf(p, X, '30d'); if (!S || !(w.feeSrc?.x > 0.15 * w.days)) continue;
    const sDays = S.all.filter((x) => x.feeSrc === 's').length; part.push({ more: sDays - (w.feeSrc.s ?? 0), ok: R['days-30d'].ok, r: R['days-30d'].ratio });
  }
  for (const [k, l] of Object.entries(dayR)) say(`one settled day's LP fees / GeckoTerminal's candle x LP fee, days read from ${k === 's' ? 'swaps' : 'the fee counters'}: ${l.length} pool-days, ${q5(l)}, within 10% ${l.length ? Math.round((100 * l.filter((x) => Math.abs(x - 1) <= 0.1).length) / l.length) : '-'}%`);
  say(`30d windows resting on counters for over 15% of their days: ${part.length} pools; of those our history now holds at least 2 more swap-read days than the window used in ${part.filter((x) => x.more >= 2).length}; against the settled days ${part.filter((x) => x.ok === true).length} pass, ${part.filter((x) => x.ok === false).length} fail, ${part.filter((x) => x.ok == null).length} not checked`);
  { const w = pools.filter((p) => p.offMarket); say(`pools trading over 10% off the market price: ${w.length}; with a 24h window ${w.filter((p) => p.w?.['24h']).length}, with an LP fee over 0 ${w.filter((p) => lpRate(p) != null).length}, with a 24h fee APR over 1% ${w.filter((p) => p.w?.['24h']?.feeApr > 0.01).length}`); }
  { const z = pools.filter((p) => lpRate(p) == null); say(`pools whose LP fee is 0 or unread: ${z.length} (hooked ${z.filter((p) => p.hooks).length}), with a 24h window ${z.filter((p) => p.w?.['24h']).length}; pools with under a day of history: ${pools.filter((p) => p._young).length}`); }
  // what the fee settings are, and how much each window rests on estimates
  const keep = new Map(); for (const p of pools) { const k = `${p.chain} ${p.dex === 'pancakeswap' ? 'pcs ' : ''}v${p.v} ${p.dynamicFee ? 'dynamic' : `${+((p.v === 4 ? p.lpFeePct : p.feeTier * 100) ?? -1).toFixed(3)}%`}`.replace('-1%', 'fee unread'); keep.set(k, [...(keep.get(k) || []), p.lpKeeps]); }
  say('\nE. LP share after the protocol cut, by venue and tier (pools: median, min-max)');
  for (const [k, l] of [...keep].sort()) { const n = l.filter(isNum); if (l.length >= 3) say(`${k}: ${l.length} pools: ${r2(median(n))}, ${r2(quant(n, 0))}-${r2(quant(n, 1))}${n.length < l.length ? `, unread ${l.length - n.length}` : ''}`); }
  for (const [k, n] of WINS) { const w = pools.map((p) => p.w?.[k]).filter(Boolean); say(`${k}: ${w.length} pools with a window, ${w.filter((x) => x.partial).length} marked partial, ${w.filter((x) => x.feeSrc && x.feeSrc.x > n * 0.2).length} with over a fifth of the days from counters, ${w.filter((x) => x.priceSrc && x.priceSrc.t > n * 0.2).length} with over a fifth priced at today's price, ${w.filter((x) => !isNum(x.feeApr)).length} fee APR blank, ${w.filter((x) => !isNum(x.net)).length} net blank, ${w.filter((x) => x.net < 0).length} net negative (allowed), ${w.filter((x) => x.feeApr > 10).length} fee APR over 1,000%`); }
  say(`carried from an older pass (stale): ${pools.filter((p) => p.stale).length}; off market: ${pools.filter((p) => p.offMarket).length}; ${byId.size === pools.length ? 'no pool twice' : 'A POOL APPEARS TWICE'}; ${Math.round((Date.now() - t0) / 1000)} s`);
  return { code: 0, lines, rows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pub = console.log.bind(console);
  for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'table']) console[m] = () => {};
  const bye = (code, lines) => { if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### APR check, round 1\n\n```\n' + lines.join('\n') + '\n```\n'); process.exit(code); };
  const stop = (e) => { const c = (String(e?.name || 'Error').match(/^[A-Za-z]+/) || ['Error'])[0]; pub(`error: ${c}`); bye(1, [`error: ${c}`]); };
  process.on('unhandledRejection', stop); process.on('uncaughtException', stop);
  setTimeout(() => { pub('watchdog: stopped at 10 min'); bye(1, ['watchdog: stopped at 10 min']); }, 10 * 60e3).unref();
  main({ out: pub }).then((r) => bye(r.code, r.lines), stop);
}
