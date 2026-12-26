// The fee APR before and after 26 Dec 2026 (part of the ends check, scripts/aprends.mjs; read-only, nothing written): by today's map
// (the pool's fees × ticket ÷ (value in range + ticket)) against the position's own fees (lib/ownfees.mjs), both made again here from the
// same sealed store. Public log: counts, quantiles and ratios; a named pool's APR as a band. The ticket can't be worked out from it:
// a gap's cause is given as shares of the gap (in tenths), never as the capital figures behind it.
import { isNum, quant } from './aprround.mjs';
import { ownSpans, ownOver, readKnown, OWN_PARTS } from '../lib/ownfees.mjs';
import { ticksForLog } from '../lib/v3math.mjs';

const DAY = 86400e3, WK = ['24h', '7d', '30d'], LN = Math.log(1.0001), lower = (a) => String(a || '').toLowerCase();
const r2 = (x) => (!isNum(x) ? '-' : Math.abs(x) >= 100 || (x !== 0 && Math.abs(x) < 0.01) ? x.toExponential(1) : x.toFixed(2));
const x2 = (x) => (isNum(x) ? `${Number(x.toPrecision(2))}` : '-'); // a named pool's ratio
const q5 = (a) => { const b = a.filter(isNum); return b.length >= 5 ? `${[0.05, 0.25, 0.5, 0.75, 0.95].map((q) => r2(quant(b, q))).join(' / ')} (${b.length})` : 'too few'; };
const rows = (r) => [...new Map([...r.series.d, ...r.series.h, r.cur].filter((x) => x.fg0 != null && x.fg1 != null && x.L != null).map((x) => [x.t, x])).values()].sort((a, b) => a.t - b.t);
export const NAMED = [/^USDC\/MAG7\.SSI 0\.3%/i, /^ADI\/USDC 0\.05%/i, /^XDP\/USDC 0\.01%/i, /^WETH\/ENS 0\.3%/i, /^ETH\/XYO/i, /^WBTC\/BADGER/i];

// A token amount's USD at t: the market's path, else today's price
const usdOf = (p, hist, W) => { const at = (i, t) => (hist?.[i]?.length ? W.marketAt(hist[i], t, W.DAYPX) : null) ?? [p.t0, p.t1][i].usd ?? null;
  return (a, b, t) => { const x = a === 0 ? 0 : at(0, t), y = b === 0 ? 0 : at(1, t); return x == null || y == null ? null : (a / 10 ** p.t0.dec) * x + (b / 10 ** p.t1.dec) * y; }; };

// Why the two figures part: the gap (met ÷ value in range) = A × B, A = the capital the window's swaps met ÷ what the liquidity at the
// price is worth over ±r now (capital that left or came, or a price that was in another stretch), B = that ÷ the value inside ±r on
// the map (LPs tighter or thinner at the price than over the range). → { then: A's share of the gap, 0..1, A, B } or null
export function gapOf(v, k, W) {
  const w = v.w[k], c = v.r?.cur; if (!(w?.metUsd > 0) || !(w.inRangeUsd > 0) || c?.L == null || c.sqrtPriceX96 == null || !(w.range > 0)) return null;
  const f = usdOf(v.p, null, W), now = Number(c.L) * (OWN_PARTS.cost(Math.max(1, Math.round(ticksForLog(w.range))) * LN, Number(c.sqrtPriceX96) / 2 ** 96, (a, b) => f(a, b, 0)) ?? NaN);
  if (!(now > 0)) return null;
  const A = w.metUsd / now, B = now / w.inRangeUsd, s = Math.abs(Math.log(A)) + Math.abs(Math.log(B));
  return { A, B, then: s > 0 ? Math.abs(Math.log(A)) / s : 0.5 };
}
const why = (g) => (!g ? 'cause not split' : [[g.then, g.A > 1 ? 'the swaps met more liquidity then than is at the price now' : 'the swaps met less liquidity then than is at the price now'], [1 - g.then, g.B > 1 ? 'LPs tighter around the price than the range' : 'thinner at the price than over the range']]
  .filter(([s]) => s >= 0.15).sort((a, b) => b[0] - a[0]).map(([s, t]) => `${t} ${Math.round(10 * s) * 10}%`).join(', '));

// The position's own fees over the daily backtest's windows (backtest.json: the pool's real swaps, one by one, with a position of the
// ticket over the window's own range, re-centred on every exit; that engine agrees with real positions within 2%) → [{ k, r: own ÷ replay }]
export function againstReplay(bt, views, D, W) {
  const out = [], by = new Map(views.map((v) => [lower(v.p.id), v]));
  for (const [id, ws] of Object.entries(bt?.pools || {})) for (const k of WK) {
    const b = ws?.[k], v = by.get(lower(id)), t1 = b?.series?.t?.at(-1); if (!b || !v?.r?.series || !isNum(t1) || !(b.feesUsd > 0) || !(b.range > 0) || !(bt.ticket > 0)) continue;
    const t0 = b.series.t[0], f = usdOf(v.p, v.usdHist, W), R = rows(v.r), spans = ownSpans(R, { half: Math.max(1, Math.round(ticksForLog(b.range))) * LN, usdAt: f, deltaFg: W.deltaFg, intervalL: W.PARTS.intervalL });
    const known = [...v.r.newDays].map(([d, a]) => { const usd = f(a[0], a[1], d + DAY), o = v.r.one.get(d); return { a: d, b: d + DAY, usd, z: o && usd > 0 ? Math.min(1, f(o[0], o[1], d + DAY) / usd) : 0 }; }).filter((x) => x.usd != null);
    const o = ownOver(spans, readKnown(spans, known), bt.ticket, t0, t1); if (!o || o.ms < 0.97 * (t1 - t0)) continue;
    // the replay takes a donation or a flash loan for nothing (it reads swaps only): recurring fees against recurring fees
    const w = v.w[k], a = (365 * b.feesUsd) / b.days / bt.ticket;
    out.push({ k, r: (o.usd / o.ms) * DAY / (b.feesUsd / b.days), map: w?.feeAprMap > 0 && Math.abs(w.range / b.range - 1) < 0.15 ? w.feeAprMap / a : null, share: b.share, tir: b.tir, inShare: o.inShare });
  }
  return out;
}

// The volatility rule proposed on 26 Dec 2026 (not in the scanner): a volatility over `times` that of EVERY other estimate, at least two
// of them (the pool's own hours, its daily closes, the market's daily closes, another pool of the pair: scripts/aprends.mjs
// sigmaRefs), is a thin token's jittery price feed, not the price: the largest of the others stands in. → the volatility to use
export function sigmaRule(sigma, others, { times = 2, least = 2 } = {}) {
  const l = others.filter((x) => isNum(x) && x > 0);
  return isNum(sigma) && l.length >= least && l.every((x) => sigma > times * x) ? Math.max(...l) : sigma;
}

export function reportOwn({ views, before, JB, JA, pools, D, L, say, name }) {
  const W = L.windows, B = new Map(before.map((v) => [v.p.id, v])), pub = new Map(pools.map((p) => [p.id, p])), pair = (k, f) => views.map((v) => f(v, B.get(v.p.id), k)).filter((x) => x != null);
  const ratio = (v, k) => { const w = v.w[k]; return w?.feeAprMap > 0 && w.feeApr > 0 ? w.feeAprMap / w.feeApr : null; };
  say(`\nH. THE FEE APR BY TODAY'S MAP AND THE POSITION'S OWN (lib/ownfees.mjs), both made here from the same store; ratios are map / own: over 1 = the page showed too much`);
  for (const k of WK) {
    const rs = pair(k, (v) => ratio(v, k)), n = (f) => rs.filter(f).length, w = views.map((v) => ({ v, a: B.get(v.p.id).w[k], b: v.w[k] })).filter((x) => x.a && x.b);
    say(`${k}: the remake by the map / published ${q5(w.map((x) => { const p = pub.get(x.v.p.id).w?.[k], y = p && ('feeAprMap' in p ? p.feeAprMap : p.feeApr); return y > 0 && x.a.feeApr > 0 ? x.a.feeApr / y : null; }))}; map / own ${q5(rs)}; 2x or more too high ${n((x) => x >= 2)}, 1.25-2x ${n((x) => x >= 1.25 && x < 2)}, within 1.25x ${n((x) => x < 1.25 && x > 0.8)}, 1.25-2x too low ${n((x) => x <= 0.8 && x > 0.5)}, 2x or more too low ${n((x) => x <= 0.5)}; blank now, a figure by the map ${w.filter((x) => isNum(x.a.feeApr) && !isNum(x.b.feeApr)).length}; net above zero ${w.filter((x) => x.a.net > 0).length} -> ${w.filter((x) => x.b.net > 0).length} (turned negative ${w.filter((x) => x.a.net > 0 && x.b.net <= 0).length}, turned positive ${w.filter((x) => x.a.net <= 0 && x.b.net > 0).length})`);
    say(`${k}: the part of the fees paid in range ${q5(w.map((x) => x.b.inShare))}; earned once from fees no swap paid: ${w.filter((x) => x.b.feeOnce > 0).length} pools; the thinness by the map / own ${q5(w.map((x) => { const a = x.a.gem?.why?.th, b = x.b.gem?.why?.th; return a > 0 && b > 0 ? a / b : null; }))}`);
    const g = views.map((v) => ({ g: gapOf(v, k, W), x: ratio(v, k) })).filter((q) => q.g && q.x != null), big = (f) => { const l = g.filter(f); return `${l.length}: mostly liquidity then against now ${l.filter((q) => q.g.then >= 0.5).length}, mostly the spread around the price ${l.filter((q) => q.g.then < 0.5).length}`; };
    say(`${k}: why, 2x or more too high ${big((q) => q.x >= 2)}; 2x or more too low ${big((q) => q.x <= 0.5)}`);
  }
  // the ends: what the map had at the top
  for (const f of ['feeApr', 'net', 'gem']) for (const k of WK) {
    const a = JB.find((x) => x.fig === f && x.k === k), b = JA.find((x) => x.fig === f && x.k === k), ids = new Set(b.top.map((i) => i.v.p.id)), mine = new Map(views.map((v) => [v.p.id, v])), t = (l) => ['confirmed', 'explained', 'wrong', 'unconfirmed'].map((x) => l.filter((i) => i.verdict === x).length).join(' / ');
    const over = a.top.filter((i) => ratio(mine.get(i.v.p.id), k) >= 2).length, low = a.bottom.filter((i) => ratio(mine.get(i.v.p.id), k) <= 0.5).length, neg = a.top.filter((i) => mine.get(i.v.p.id).w[k]?.net <= 0).length;
    say(`${f} ${k}: ranked ${a.n} -> ${b.n}; top ${a.top.length} by the map: ${over} are 2x or more too high, ${a.top.filter((i) => ids.has(i.v.p.id)).length} stay in the new top${f === 'net' ? `, ${neg} turn negative` : ''}; bottom ${a.bottom.length} by the map: ${low} are 2x or more too low; verdicts (confirmed / explained / wrong / unconfirmed) top ${t(a.top)} -> ${t(b.top)}, bottom ${t([...a.bottom, ...a.zeros])} -> ${t([...b.bottom, ...b.zeros])}, middle ${t(a.middle)} -> ${t(b.middle)}`);
  }
  // the named pools the first check found
  const { band } = L.ends, bd = (x) => (isNum(x) ? band(x) : '—');
  for (const v of views.filter((x) => NAMED.some((re) => re.test(name(x.p))))) for (const k of WK) {
    const w = v.w[k], b = B.get(v.p.id).w[k]; if (!w) continue;
    say(`${name(v.p)} ${k}: map / own x${x2(ratio(v, k))} (${why(gapOf(v, k, W))}); fee APR ${bd(b?.feeApr)} -> ${bd(w.feeApr)}, net ${bd(b?.net)} -> ${bd(w.net)}; gem ${isNum(B.get(v.p.id).gem[k]) ? B.get(v.p.id).gem[k] : '—'} -> ${isNum(v.gem[k]) ? v.gem[k] : '—'}`);
  }
  // every nameable pool of the new tops, with its verdict and what the map said
  for (const f of ['feeApr', 'net']) for (const k of WK) {
    const b = JA.find((x) => x.fig === f && x.k === k), a = new Set(JB.find((x) => x.fig === f && x.k === k).top.map((i) => i.v.p.id));
    say(`${f} ${k}, the new top 10% that may be named: ${b.top.filter((i) => name(i.v.p) !== 'a pool').map((i) => `${name(i.v.p)} ${bd(i.x)} (map / own x${x2(ratio(i.v, k))}${a.has(i.v.p.id) ? '' : ', new here'}; ${i.verdict}${i.verdict === 'confirmed' ? '' : `: ${i.why}`})`).join('; ')}`);
  }
  // the gem
  for (const k of WK) {
    const l = views.map((v) => ({ v, a: B.get(v.p.id).gem[k], b: v.gem[k] })), s = l.filter((x) => isNum(x.a) && isNum(x.b)), d = s.map((x) => x.b - x.a), top = (f) => new Set([...s].sort((x, y) => f(y) - f(x)).slice(0, Math.ceil(0.1 * s.length)).map((x) => x.v.p.id)), ta = top((x) => x.a), tb = top((x) => x.b);
    say(`gem ${k}: ${s.length} scored both ways; change ${q5(d)}; down 5 or more ${d.filter((x) => x <= -5).length}, 15 or more ${d.filter((x) => x <= -15).length}; up 5 or more ${d.filter((x) => x >= 5).length}, 15 or more ${d.filter((x) => x >= 15).length}; lose the score ${l.filter((x) => isNum(x.a) && !isNum(x.b)).length}, gain one ${l.filter((x) => !isNum(x.a) && isNum(x.b)).length}; of the top 10% by score ${[...ta].filter((x) => tb.has(x)).length} of ${ta.size} stay; 60 or more: ${s.filter((x) => x.a >= 60).length} -> ${s.filter((x) => x.b >= 60).length}`);
    for (const [lab, m] of [['down', 1], ['up', -1]]) { const q = s.filter((x) => m * (x.a - x.b) >= 5 && name(x.v.p) !== 'a pool').sort((x, y) => m * (y.a - y.b - x.a + x.b)).slice(0, 8); if (q.length) say(`  most ${lab}: ${q.map((x) => `${name(x.v.p)} ${Math.round(x.a)} -> ${Math.round(x.b)} (map / own x${x2(ratio(x.v, k))})`).join('; ')}`); }
  }
  // the volatility rule, on paper only
  for (const k of WK) {
    const l = views.map((v) => { const w = v.w[k], refs = isNum(w?.sigma) ? L.ends.sigmaRefs(v, k).map((x) => x.s) : []; return { v, w, refs, to: isNum(w?.sigma) ? sigmaRule(w.sigma, refs) : null }; }).filter((x) => x.refs.length), hit = l.filter((x) => x.to < x.w.sigma), c = (x, s) => L.ends.costs(x.v, s), up = hit.filter((x) => x.w.net <= 0 && x.w.net + c(x, x.w.sigma) - c(x, x.to) > 0).length;
    say(`volatility rule (proposed, not built) ${k}: ${l.length} pools with another estimate, ${l.filter((x) => x.refs.length >= 2).length} with two or more; it would change ${hit.length}: used / the largest other ${q5(hit.map((x) => x.w.sigma / x.to))}; net at or below zero that would turn positive by the costs alone ${up}${hit.some((x) => name(x.v.p) !== 'a pool') ? `; ${hit.filter((x) => name(x.v.p) !== 'a pool').slice(0, 10).map((x) => `${name(x.v.p)} x${x2(x.w.sigma / x.to)} (${x.w.sigBasis}, ${x.refs.length} others)`).join(', ')}` : ''}`);
  }
  // real swaps
  const bt = D.backtest, R = bt ? againstReplay(bt, views, D, W) : [];
  say(`against the daily backtest's real swaps (its windows and ranges, a position of the ticket re-centred on every exit): ${bt ? `${((D.live.t - bt.t) / 3600e3).toFixed(0)} h before the pass` : 'not held'}`);
  for (const k of WK) { const l = R.filter((x) => x.k === k); say(`  ${k}: own / replay ${q5(l.map((x) => x.r))}, within 5% ${l.filter((x) => Math.abs(x.r - 1) <= 0.05).length}, within 10% ${l.filter((x) => Math.abs(x.r - 1) <= 0.1).length} of ${l.length}; the map's figure now / the same replay ${q5(l.map((x) => x.map))}`); }
}
