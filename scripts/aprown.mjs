// The fee APR before and after 26 Dec 2026 (part of the ends check, scripts/aprends.mjs; read-only, nothing written): by today's map
// (the pool's fees × ticket ÷ (value in range + ticket)) against the position's own fees (lib/ownfees.mjs), both made again here from the
// same sealed store. Public log: counts, quantiles and ratios; a named pool's APR as a band. The ticket can't be worked out from it:
// a gap's cause is given as shares of the gap (in tenths), never as the capital figures behind it.
import { isNum, quant } from './aprround.mjs';
import { ownSpans, ownOver, readKnown, OWN_PARTS } from '../lib/ownfees.mjs';
import { ticksForLog } from '../lib/v3math.mjs';
import { prepare, simulate } from '../lib/backtest.mjs';
import { filterOf, eventsByPool } from '../lib/exactfees.mjs';
import { makeRpc } from '../lib/rpc.mjs';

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

// The position's own fees over [t0, t1] at a range, as the windows make them: the pool's known days (the swap-read ones and the last 24
// hours' swap sum) and its counters. how: OWN_PARTS, or a variant to set beside it → USD a day per USD of the ticket, or null
const half = (r) => Math.max(1, Math.round(ticksForLog(r))) * LN;
export function ownRate(v, W, { range, ticket, t0, t1, how = OWN_PARTS }) {
  const f = usdOf(v.p, v.usdHist, W), T = v.r.now, w1 = v.p.w?.['24h'], last = Math.max(T - DAY, ...[...v.r.newDays.keys()].map((d) => d + DAY));
  const spans = ownSpans(rows(v.r), { half: half(range), usdAt: f, deltaFg: W.deltaFg, intervalL: W.PARTS.intervalL, parts: how });
  const known = [...v.r.newDays].map(([d, a]) => { const usd = f(a[0], a[1], d + DAY), o = v.r.one.get(d); return { a: d, b: d + DAY, usd, z: o && usd > 0 ? Math.min(1, f(o[0], o[1], d + DAY) / usd) : 0 }; }).filter((x) => x.usd != null);
  if (w1?.feeSrc?.s >= 0.5 && isNum(w1.lpFeesUsd) && w1.days > 0 && last < T) known.push({ a: last, b: T, usd: (w1.lpFeesUsd / w1.days) * ((T - last) / DAY), z: 0 });
  const o = ownOver(spans, readKnown(spans, known), ticket, t0, t1, how);
  return o && o.ms >= 0.97 * (t1 - t0) ? { rate: (o.usd * DAY) / o.ms / ticket, inShare: o.inShare, doubt: o.doubt.ms / DAY, gap: (o.doubt.gap * DAY) / o.ms / ticket } : null;
}
// What a replayed position was worth on average ÷ what it started with: its fees are set against its start, while the fee APR keeps
// the position at the ticket's size. Half of it moves with the token's price; the losses and swap costs it booked come off.
export function meanSize({ px, lvr, costs }, ref, ticket) {
  const n = px?.length; if (!(n > 1) || !(ticket > 0)) return null;
  return px.reduce((a, x, i) => a + Math.max(0.05, Math.sqrt(ref === 0 ? px[0] / x : x / px[0]) + ((lvr[i] ?? 0) + (costs?.[i] ?? 0)) / ticket), 0) / n;
}
const STABLE = /^(USDC|USDT|DAI|USDBC|EURC|USDS|FRAX|USDE|WETH|ETH)$/i, refOf = (p) => (STABLE.test(p.t1.sym) && !(/ETH$/i.test(p.t1.sym) && /^(USD|DAI|FRAX)/i.test(p.t0.sym)) ? 1 : STABLE.test(p.t0.sym) ? 0 : 1);

// The logs of [from, to] in chunks of 9,000 blocks, two at a time, each asked of the nodes in turn and halved when all refuse; null when a
// chunk stays unread or the time is up. An empty answer is taken as it is: the caller checks the swaps against the days already held.
async function readLogs(rpcs, filter, from, to, { ms, wait = 700, step = 9000 }) {
  const t0 = Date.now(), out = [], q = []; let bad = false;
  for (let x = from; x <= to; x += step) q.push([x, Math.min(to, x + step - 1)]);
  const one = async ([a, b]) => {
    for (let k = 0; k < 5 * rpcs.length && !bad; k++) {
      if (Date.now() - t0 > ms) { bad = true; return; }
      const r = await rpcs[k % rpcs.length].call('eth_getLogs', [{ ...filter, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` }]).catch(() => null);
      if (Array.isArray(r)) { out.push(...r); return; }
      if (k >= 3 * rpcs.length - 1 && b - a > 600) { const m = (a + b) >> 1; await one([a, m]); await one([m + 1, b]); return; } // refused three times by each: a shorter stretch
      await new Promise((z) => setTimeout(z, wait * (1 + (k >> 1)))); // a busy node, mostly
    }
    bad = true;
  };
  await Promise.all([0, 1].map(async () => { while (q.length && !bad) await one(q.shift()); }));
  return bad ? null : out;
}
// the nodes that give a week of logs in chunks of 9,000 blocks without a key (tried 26 Dec 2026)
const LOG_NODES = Object.freeze({ ethereum: ['rpc.mevblocker.io', 'ethereum-rpc.publicnode.com'], base: ['base-rpc.publicnode.com', 'mainnet.base.org'] });

// The pool's real swaps of the last `days` days, read here from the chain (public nodes), replayed one by one with a position of the
// ticket over the 7-day window's range: only pools that may be named, those whose two figures part the most and a control group.
export async function againstSwaps(views, D, L, { name, say, days = 7, most = 18, control = 8, unsure = 5, maxDay = 6000, ms = 80e3, make = makeRpc }) {
  let off = 0; const W = L.windows, T = D.live.t, out = [], gap = (v, k) => { const w = v.w[k]; return w?.feeAprMap > 0 && w.feeApr > 0 ? Math.abs(Math.log(w.feeAprMap / w.feeApr)) : null; }; // (a pool in doubt has no gap)
  const ok = views.filter((v) => name(v.p) !== 'a pool' && !v.p.stale && v.r?.series && v.w['7d']?.range > 0 && v.w['7d'].feeAprMap > 0 && v.p.w?.['24h']?.swaps > 0 && v.p.w['24h'].swaps <= maxDay && L.chains[v.p.chain]);
  const far = [...ok].sort((a, b) => Math.max(gap(b, '7d') ?? 0, gap(b, '30d') ?? 0) - Math.max(gap(a, '7d') ?? 0, gap(a, '30d') ?? 0)), pick = [...far.slice(0, most), ...far.slice(most).filter((v) => gap(v, '7d') < 0.2).sort((a, b) => (lower(a.p.id) < lower(b.p.id) ? -1 : 1)).slice(0, control)], blank = ok.filter((v) => v.w['7d'].feeApr == null && v.w['7d'].doubt > 0).slice(0, unsure).filter((v) => !pick.includes(v)); pick.push(...blank);
  for (const chain of [...new Set(pick.map((v) => v.p.chain))]) {
    const CH = L.chains[chain], l = pick.filter((v) => v.p.chain === chain), pts = [...new Map(views.filter((v) => v.p.chain === chain && v.r).flatMap((v) => rows(v.r)).filter((x) => x.block != null).map((x) => [x.block, x.t])).entries()].sort((a, b) => a[0] - b[0]);
    const at = (b) => { let lo = 0, hi = pts.length - 1; if (b <= pts[0][0]) return pts[0][1]; if (b >= pts[hi][0]) return pts[hi][1] + (b - pts[hi][0]) * CH.secPerBlock * 1000; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (pts[m][0] <= b) lo = m; else hi = m; } return pts[lo][1] + ((b - pts[lo][0]) * (pts[hi][1] - pts[lo][1])) / (pts[hi][0] - pts[lo][0]); };
    const to = Math.max(...l.map((v) => v.r.cur.block ?? 0)), from = pts.filter((x) => x[1] <= T - days * DAY).at(-1)?.[0]; if (!(to > 0) || !from) continue;
    const nodes = (LOG_NODES[chain] ?? []).map((h) => CH.rpcs.find((u) => u.includes(h))).filter(Boolean).map((u) => make([u], { timeout: 30000, maxRefusals: 1000 }));
    for (const vv of [3, 4]) {
      const g = l.filter((v) => v.p.v === vv); if (!g.length) continue;
      let logs = null; try { logs = nodes.length ? await readLogs(nodes, filterOf(vv, g.map((v) => lower(v.p.id)), CH.c.v4PoolManager), from, to, { ms }) : null; } catch { logs = null; }
      if (!logs) { say(`  ${chain} v${vv}: the swaps of ${g.length} pools were not read whole`); continue; }
      const by = eventsByPool(logs);
      for (const v of g) {
        const p = v.p, s = (by.get(lower(p.id)) || []).filter((e) => e.kind === 'swap').map((e) => ({ ...e, t: at(e.block) })), ref = refOf(p), usd = [p.t0, p.t1][ref].usd, w = v.w['7d'], t0 = T - days * DAY, r0 = rows(v.r).filter((x) => x.t <= t0).at(-1); if (!s.length || !r0?.sqrtPriceX96 || !(usd > 0)) continue;
        const keep = p.lpKeeps ?? 1, feeFn = (e) => { const tot = vv === 4 && e.fee != null ? Number(e.fee) / 1e6 : p.feeTier, lp = vv === 4 && p.dynamicFee ? tot * keep : (p.lpFeePct > 0 ? p.lpFeePct / 100 : tot * keep), a = Number(e.amountIn); return { total: BigInt(Math.round(a * tot)), lp: BigInt(Math.round(a * lp)) }; };
        // whole only when the days already held from the swaps come out the same
        let mine = 0, held = 0; const f = usdOf(p, v.usdHist, W); for (const [d, a] of v.r.newDays) { if (d < t0 || d + DAY > T) continue; held += f(a[0], a[1], d + DAY) ?? 0; for (const e of s) if (e.t >= d && e.t < d + DAY) { const x = Number(feeFn(e).lp); mine += (e.in ? f(0, x, d + DAY) : f(x, 0, d + DAY)) ?? 0; } }
        if (held >= 1 && Math.abs(mine / held - 1) > 0.05) { off++; continue; }
        const prep = prepare(s, { feeFn, d0: p.t0.dec, d1: p.t1.dec, ref }), before = s.filter((e) => e.t <= t0).at(-1), sp = Number((before ?? r0).sqrtPriceX96) / 2 ** 96;
        const sim = simulate(prep, { start: { t: t0, sp, tick: Math.floor((2 * Math.log(sp)) / LN), L: Number((before?.liquidity ?? r0.L)) }, end: { t: T }, d0: p.t0.dec, d1: p.t1.dec, ref, refUsd: usd, ticket: D.live.ticket, gasUsd: 0, swapRate: 0, spacing: 1 }, { id: 'x', sleeves: [{ w: 1, r: w.range }], trigger: 'exit' });
        if (!sim) continue;
        const day = sim.feesUsd / days / D.live.ticket, size = meanSize(sim.series, ref, D.live.ticket), one = (how) => { const o = ownRate(v, W, { range: w.range, ticket: D.live.ticket, t0, t1: T, how }); return o && day > 0 ? o.rate / day * size : null; };
        out.push({ v, n: prep.n, kind: blank.includes(v) ? 'no figure (days in doubt): the floor' : far.indexOf(v) < most ? 'the pools whose two figures part the most' : 'the control group', apr: 365 * day, tir: sim.tir, own: one(OWN_PARTS), full: one({ ...OWN_PARTS, borne: () => 1 }), doubt: v.w['7d'].doubt ?? 0, map: day > 0 && w.feeAprMap > 0 ? (w.feeAprMap / 365 / day) * size : null, win: w.feeApr });
      }
    }
  }
  if (off) say(`  ${off} pools' swaps read here do not add up to the days held (over 5% apart, or fees no swap paid): left out`);
  return out;
}

// The position's own fees over the daily backtest's windows (backtest.json: the pool's real swaps, one by one, with a position of the
// ticket over the window's own range, re-centred on every exit; that engine agrees with real positions within 2%) → [{ k, r: own ÷ replay }]
export function againstReplay(bt, views, D, W) {
  const out = [], by = new Map(views.map((v) => [lower(v.p.id), v]));
  for (const [id, ws] of Object.entries(bt?.pools || {})) for (const k of WK) {
    const b = ws?.[k], v = by.get(lower(id)), t1 = b?.series?.t?.at(-1); if (!b || !v?.r?.series || !isNum(t1) || !(b.feesUsd > 0) || !(b.range > 0) || !(bt.ticket > 0)) continue;
    const o = ownRate(v, W, { range: b.range, ticket: bt.ticket, t0: b.series.t[0], t1 }), a = b.feesUsd / b.days / bt.ticket, size = b.series.px ? meanSize(b.series, refOf(v.p), bt.ticket) : 1; if (!o) continue;
    out.push({ k, start: o.rate / a, r: (o.rate / a) * size });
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
    say(`${k}: the remake by the map / published ${q5(w.map((x) => { const p = pub.get(x.v.p.id).w?.[k], y = p && ('feeAprMap' in p ? p.feeAprMap : p.feeApr); return y > 0 && x.a.feeApr > 0 ? x.a.feeApr / y : null; }))}; map / own ${q5(rs)}; 2x or more too high ${n((x) => x >= 2)}, 1.25-2x ${n((x) => x >= 1.25 && x < 2)}, within 1.25x ${n((x) => x < 1.25 && x > 0.8)}, 1.25-2x too low ${n((x) => x <= 0.8 && x > 0.5)}, 2x or more too low ${n((x) => x <= 0.5)}; blank now, a figure by the map ${w.filter((x) => isNum(x.a.feeApr) && !isNum(x.b.feeApr)).length} (days in doubt ${w.filter((x) => isNum(x.a.feeApr) && !isNum(x.b.feeApr) && x.b.doubt > 0).length}); a figure with a day in doubt ${w.filter((x) => isNum(x.b.feeApr) && x.b.doubt > 0).length}; net above zero ${w.filter((x) => x.a.net > 0).length} -> ${w.filter((x) => x.b.net > 0).length} (turned negative ${w.filter((x) => x.a.net > 0 && x.b.net <= 0).length}, turned positive ${w.filter((x) => x.a.net <= 0 && x.b.net > 0).length})`);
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
  // the volatility rule, on paper only: as proposed (over twice every other estimate, at least two of them), and a looser one that a
  // pool with one other estimate can meet (over three times it)
  for (const [lab, o] of [['over 2x each of two or more others', { times: 2, least: 2 }], ['over 3x every other, one is enough', { times: 3, least: 1 }]]) for (const k of WK) {
    const l = views.map((v) => { const w = v.w[k], refs = isNum(w?.sigma) ? L.ends.sigmaRefs(v, k).map((x) => x.s) : []; return { v, w, refs, to: isNum(w?.sigma) ? sigmaRule(w.sigma, refs, o) : null }; }).filter((x) => x.refs.length >= o.least), hit = l.filter((x) => x.to < x.w.sigma), c = (x, s) => L.ends.costs(x.v, s);
    say(`volatility rule (${lab}; not built) ${k}: ${l.length} pools with that many estimates, it would change ${hit.length}, of them ${hit.filter((x) => x.w.net <= 0 && x.w.net + c(x, x.w.sigma) - c(x, x.to) > 0).length} from a net at or below zero to one above by the costs alone${hit.some((x) => name(x.v.p) !== 'a pool') ? `; ${hit.filter((x) => name(x.v.p) !== 'a pool').slice(0, 10).map((x) => `${name(x.v.p)} x${x2(x.w.sigma / x.to)} (${x.w.sigBasis}, ${x.refs.length} other${x.refs.length > 1 ? 's' : ''})`).join(', ')}` : ''}`);
  }
  // blank now: which, and what the map said
  for (const k of WK) { const l = views.map((v) => ({ v, a: B.get(v.p.id).w[k]?.feeApr, d: v.w[k]?.doubt })).filter((x) => isNum(x.a) && !isNum(x.v.w[k]?.feeApr)); if (l.length) say(`${k}, no figure any more: ${l.filter((x) => name(x.v.p) !== 'a pool').slice(0, 30).map((x) => `${name(x.v.p)} (by the map ${bd(x.a)}, ${r2(x.d ?? 0)} days in doubt)`).join('; ')}`); }
  // real swaps
  const bt = D.backtest, R = bt ? againstReplay(bt, views, D, W) : [];
  say(`against the daily backtest's real swaps (its windows and ranges, a position of the ticket re-centred on every exit): ${bt ? `${((D.live.t - bt.t) / 3600e3).toFixed(0)} h before the pass` : 'not held'}`);
  for (const k of WK) { const l = R.filter((x) => x.k === k); say(`  ${k}: own / replay ${q5(l.map((x) => x.r))} at the replay's own size (${q5(l.map((x) => x.start))} against its start), within 5% ${l.filter((x) => Math.abs(x.r - 1) <= 0.05).length}, within 10% ${l.filter((x) => Math.abs(x.r - 1) <= 0.1).length} of ${l.length}`); }
}
export function reportSwaps(l, { say, name, band }) {
  say(`against the pools' own swaps of the last 7 days, read from the chain here and replayed one by one with a position of the ticket (7d range, re-centred on every exit; at the replay's own size): ${l.length} pools`);
  for (const kind of [...new Set(l.map((x) => x.kind))]) { const g = l.filter((x) => x.kind === kind); if (g.length) say(`  ${kind}: own / replay ${q5(g.map((x) => x.own))}; by the map / replay ${q5(g.map((x) => x.map))}`); }
  for (const x of [...l].sort((a, b) => Math.abs(Math.log(b.own || 1)) - Math.abs(Math.log(a.own || 1)))) say(`  ${name(x.v.p)}: ${x.kind.startsWith('no') ? 'no figure; the floor stands here; ' : ''}replay ${band(x.apr)}, ${x.n > 1000 ? 'over 1,000' : x.n > 200 ? '200 to 1,000' : 'under 200'} swaps, in range ${r2(x.tir)}; own / replay ${r2(x.own)} (the counters in full ${r2(x.full)}; days in doubt ${r2(x.doubt)}), by the map / replay ${x2(x.map)}`);
}
