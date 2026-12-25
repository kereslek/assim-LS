// Sanity gates for the history's day figures (the owner's "audit all these figures", 3 Dec 2026; docs/DATA.md
// history.json `yq`). A figure no market could produce is unreadable: null with a reason, never 0, never a guess.
//
// Why (3 Dec 2026): a newly watched ETH/<small token> pool's thin Uniswap v3 1% tier showed fees of about 1.8e33 USD a
// day and a TVL of about 3e35 USD on a run of mid-2026 days. An exact day (its swaps 's', its fee counters 'x') and a
// TVL reading are kept in token units, [q, px]: q in token1, token0's side converted at px, the pool's own price at the
// day's end (lib/feehist.mjs exactUsd). That price also turns the candle's USD close for token0 into USD per token1.
// A pool left with next to no liquidity is pushed to an extreme tick by any small swap, so its price stops being a
// market price: px of about 1e-39 made one token1 worth about 1e33 USD (u1 = close ÷ px). Rule 12 (docs/handout.md):
// a pool's price counts only on days it was within 10% of market. The valuation never checked it.
//
// The gates, each a reason code (yq):
//   'px'   the pool's own price, used to turn one token into the other, was more than 10% off the market that day. The
//          market: the day's candle closes of the deepest pools that hold each token as GeckoTerminal's base token
//          (marketBook). With no close for one of the tokens that day, a coarser check: a quote token (ETH, BTC, a
//          stablecoin) the valuation puts at more than 10× or under a tenth of its price today.
//   'cap'  a day's fees, volume or TVL above $50B for one pool: a unit fault, never a market.
//   'nan'  not a finite number, or below 0.
//   'rate' the fee counters' day ('x') above its volume × the LP fee rate × 4 (the volume backs under a quarter of it, as
//          lib/spikes.mjs SPIKE.backed; a dynamic-fee pool: above the volume itself) and above 3× the median of the pool's
//          exact days within 15 days either side (when 5 of them are read): the counters, one liquidity figure for the day,
//          overstate a day an LP pulled liquidity during it. Its estimate stands in where the volume is a candle's. A day
//          whose fee is in line with its neighbours keeps it (the candle may miss volume). A swap day ('s') is the day's own
//          trades and an estimate is the volume itself: neither is judged (as the spike rule judges only 'x').
//          (The audit of 3 Dec 2026: of 317 counters' days above 4× outside the absurd pools, 265 had fees far above their
//          neighbours with a normal volume, 23 a normal fee with a low volume; the swap days' own fee ÷ volume ÷ rate was 1.00.)
//   'tvl'  the day's fees above the pool's TVL at the day's end × 10 (a fee APR over 365,000%), the TVL at least $1,000:
//          the two figures can't both be right, so neither is shown. A smaller TVL is dust next to any fee: not judged.
// Market-valued (the owner's design "A + C", 11 Dec 2026): a figure refused 'px' whose two token amounts are known one by
// one (the caches' split, recorded from 11 Dec 2026: lib/exactfees.mjs, lib/tvlhist.mjs, lib/feehist.mjs exactDay) and
// whose pool-day has a market reference (marketBook usdPair: both tokens' USD that day) is valued at the MARKET price
// instead: a0 × the market's USD per token0 + a1 × its USD per token1. The pool's own price values nothing. It is judged
// again ('nan', 'cap'; then the cross gates with every other figure) and kept with its mark (history.json ym: the pool's
// price ÷ the market's that day). Without the split or a reference the 'px' refusal stands. marketValue, figureGate.
// A figure refused falls back to the next source of the same day (the swaps, then the counters, then the estimate for
// fees; the candle for volume), each judged again; only when none is left is the day null. Either way the day and its
// reason are listed (yq), so the archive can drop the refused figure it holds (lib/d1.mjs historyFixes).
// Pure, no imports: the D1 archive's writer reads it too (lib/d1.mjs).
const ZERO = '0x0000000000000000000000000000000000000000'; // native ETH in a v4 pool (lib/pools.mjs ZERO)
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const sig = (x, n) => (isNum(x) ? Number(x.toPrecision(n)) : null);
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

export const SANE = Object.freeze({
  maxUsd: 5e10,     // one pool's day: fees, volume or TVL above $50B is a unit fault
  offMarket: 0.1,   // rule 12: the pool's own price within 10% of the market that day (lib/config.mjs priceSanity)
  refMinUsd: 1e6,   // a market reference holds at least min(the judged pool's TVL, $1M) now, or is the judged pool itself
  quoteBand: 10,    // no reference that day: a quote token valued at over 10× or under a tenth of its price today
  feeRate: 4,       // the counters' day above its volume × the LP fee rate × 4 (lib/spikes.mjs SPIKE.backed = 1/4)
  feeBase: 3,       // and above 3× the median of the pool's exact days within 15 days either side
  baseDays: 15, baseMin: 5, // the neighbours: days either side, and how many make a median
  feeTvl: 10,       // the day's fees above its end TVL × 10
  minTvlUsd: 1000,  // a TVL under this is dust next to any fee: the fee÷TVL gate leaves it alone
  minFeeUsd: 10,    // a fee day under $10 is never judged by the cross gates (lib/spikes.mjs SPIKE.minUsd)
});
export const CODES = Object.freeze(['px', 'cap', 'nan', 'rate', 'tvl']);

// A USD figure's own gate: 'nan', 'cap', or null (sane, or null: unread is no fault).
export function absurd(x, { maxUsd = SANE.maxUsd } = {}) {
  if (x == null) return null;
  if (!isNum(x) || x < 0) return 'nan';
  return x > maxUsd ? 'cap' : null;
}

const tokOf = (a, weth) => { const x = String(a || '').toLowerCase(); return (x === ZERO || x === NATIVE) && weth ? String(weth).toLowerCase() : x; };

// The market's price of each pool's pair on a UTC day, from the day's candle closes (GeckoTerminal, USD per a pool's base
// token: lib/feehist.mjs, the gt cache). For each token, the pools whose base token it is, deepest first (TVL now). A
// token's USD on day t, judging pool P: the day-t close of the deepest of them that is P itself or holds at least
// min(P's TVL, refMinUsd). Never a close from another day, never a pool shallower than P (a thin pool is never another
// pool's market). pools: [{ id, chain, t0, t1, tvl, weth }]; gt: Map(id → { b, days: Map(UTC day ms → [vol, close]) }).
export function marketBook(pools, gt, { refMinUsd = SANE.refMinUsd } = {}) {
  const lists = new Map();
  for (const p of pools || []) {
    const e = p && gt?.get?.(p.id);
    if (!e || isNum(e.miss) || !(e.b === 0 || e.b === 1) || !(e.days instanceof Map)) continue;
    const k = `${p.chain}|${tokOf(e.b ? p.t1 : p.t0, p.weth)}`;
    if (!lists.has(k)) lists.set(k, []);
    lists.get(k).push({ id: p.id, tvl: isNum(p.tvl) && p.tvl > 0 ? p.tvl : 0, days: e.days });
  }
  for (const l of lists.values()) l.sort((a, b) => b.tvl - a.tvl || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const usdOn = (chain, token, t, judged = null) => {
    const l = lists.get(`${chain}|${token}`);
    if (!l) return null;
    const min = Math.min(isNum(judged?.tvl) && judged.tvl > 0 ? judged.tvl : 0, refMinUsd);
    for (const x of l) {
      if (x.id !== judged?.id && x.tvl < min) break; // deepest first: nothing after it qualifies (the judged pool came before)
      const c = x.days.get(t)?.[1];
      if (isNum(c) && c > 0) return c;
    }
    return null;
  };
  return {
    tokens: lists.size,
    usdOn,
    // the market's token1 per token0 (human units) on UTC day t for pool p ({ id, chain, t0, t1, tvl, weth }), or null
    pxOn(p, t) {
      const u0 = usdOn(p.chain, tokOf(p.t0, p.weth), t, p), u1 = usdOn(p.chain, tokOf(p.t1, p.weth), t, p);
      return u0 != null && u1 != null ? u0 / u1 : null;
    },
    // each token's USD on UTC day t for pool p on its own: [u0 | null, u1 | null] (lib/windows.mjs dayMarket fills a null)
    usdEach: (p, t) => [usdOn(p.chain, tokOf(p.t0, p.weth), t, p), usdOn(p.chain, tokOf(p.t1, p.weth), t, p)],
    // both tokens' USD (human units) on UTC day t for pool p, from the same references as pxOn: [u0, u1], or null
    usdPair(p, t) {
      const u0 = usdOn(p.chain, tokOf(p.t0, p.weth), t, p), u1 = usdOn(p.chain, tokOf(p.t1, p.weth), t, p);
      return u0 != null && u1 != null ? [u0, u1] : null;
    },
  };
}

// A figure's two token amounts (raw units: [a0, a1], the caches' split) at the market's USD per token that day ([u0, u1],
// marketBook usdPair): its USD, or null (a part unknown). No pool price in it.
export function marketValue(split, { d0, d1 } = {}, usd) {
  if (!Array.isArray(split) || !Array.isArray(usd) || !Number.isInteger(d0) || !Number.isInteger(d1)) return null;
  const [a0, a1] = split, [u0, u1] = usd;
  if (!isNum(a0) || !isNum(a1) || a0 < 0 || a1 < 0 || !isNum(u0) || !isNum(u1) || u0 <= 0 || u1 <= 0) return null;
  return (a0 / 10 ** d0) * u0 + (a1 / 10 ** d1) * u1;
}
// A cache entry's split at positions i and i + 1, or null (an entry read before the split was recorded).
export function splitAt(e, i) { return Array.isArray(e) && isNum(e[i]) && isNum(e[i + 1]) && e[i] >= 0 && e[i + 1] >= 0 ? [e[i], e[i + 1]] : null; }

// Whether a figure valued through the pool's own price is off market: true, false, or null (nothing to judge it by).
//   v     the valuation's parts (lib/feehist.mjs exactValue): { pxH: token1 per token0 at the reading, human units, or
//         null; u1: the USD per token1 it used }
//   mkt   the market's token1 per token0 that day (marketBook pxOn), or null
//   q     { q0, q1: whether each token is a quote token, usd0, usd1: their USD today }, for the coarse check
export function offMarket(v, mkt, { q0 = false, q1 = false, usd0 = null, usd1 = null } = {}, { band = SANE.offMarket, quoteBand = SANE.quoteBand } = {}) {
  if (!v) return null;
  const { pxH, u1 } = v;
  if (isNum(mkt) && mkt > 0 && isNum(pxH) && pxH > 0) return Math.abs(pxH / mkt - 1) > band;
  const far = (u, now) => (isNum(u) && u > 0 && isNum(now) && now > 0 ? u / now > quoteBand || u / now < 1 / quoteBand : null);
  const a = q1 ? far(u1, usd1) : null, b = q0 && isNum(pxH) && pxH > 0 ? far(isNum(u1) ? u1 * pxH : null, usd0) : null;
  return a === true || b === true ? true : a === false || b === false ? false : null;
}

// One exact figure (a day's swaps or counters, a TVL reading, a swap day's volume) through the gates: null (it stands) or
// its reason. v = exactValue's parts ({ usd, pxH, u1 }) or null (nothing to judge: unread stays unread).
// The pool's price is judged first: it is the cause, a figure above the cap only its symptom.
export function judge(v, mkt, quotes, opts = {}) {
  if (!v) return null;
  if (v.usd === 0) return null; // nothing held, nothing earned: 0 at any price
  if (!isNum(v.usd) || v.usd < 0) return 'nan';
  if (offMarket(v, mkt, quotes, opts) === true) return 'px';
  return absurd(v.usd, opts);
}

// The cross gates on a pool's year of rows (y [[t, fees, src]], yv and yt [[usd, src]] aligned to y), after each figure's
// own gates: 'rate' (the counters' day against its volume and its neighbours) and 'tvl' (fees against the end TVL), and
// 'nan'/'cap' again on whatever reached here (a history built before the gates, or by another writer). Never changes a row
// it doesn't refuse. rate = the LP fee rate (fee tier × the LPs' share), dyn = a v4 dynamic-fee pool (its rate is today's).
// → { y, yv, yt (new arrays), why: { f, v, t: Map(t → code) } (the days refused, null or another source in place), n }.
export function crossGate({ y = [], yv = null, yt = null, rate = null, dyn = false } = {}, o = {}) {
  const S = { ...SANE, ...o };
  const why = { f: new Map(), v: new Map(), t: new Map() };
  const n = { f: zero(), v: zero(), t: zero(), fell: 0 };
  const Y = y.map((r) => [...r]), V = Array.isArray(yv) && yv.length === y.length ? yv.map((r) => [...r]) : null, T = Array.isArray(yt) && yt.length === y.length ? yt.map((r) => [...r]) : null;
  const drop = (rows, i, k, code, t) => { rows[i] = k === 'f' ? [t, null, null] : [null, null]; if (!why[k].has(t)) why[k].set(t, code); n[k][code]++; };
  // each day's neighbours: the pool's exact fee days (as read, before any refusal), within baseDays either side
  const ex = y.map((r) => ((r[2] === 's' || r[2] === 'x') && isNum(r[1]) && !absurd(r[1], S) ? r[1] : null));
  const base = (i) => {
    const t = y[i][0], xs = [];
    for (let j = 0; j < y.length; j++) if (j !== i && ex[j] != null && Math.abs(y[j][0] - t) <= S.baseDays * 86400e3) xs.push(ex[j]);
    if (xs.length < S.baseMin) return null;
    xs.sort((a, b) => a - b);
    return xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2;
  };
  for (let i = 0; i < Y.length; i++) {
    const t = Y[i][0];
    for (const [rows, k, at] of [[Y, 'f', 1], [V, 'v', 0], [T, 't', 0]]) {
      if (!rows) continue;
      const a = absurd(rows[i][at], S);
      if (a) drop(rows, i, k, a, t);
    }
    const f = Y[i][1], fs = Y[i][2], v = V ? V[i][0] : null, vs = V ? V[i][1] : null;
    // 'rate': the counters' day against the day's volume
    if (fs === 'x' && isNum(f) && f >= S.minFeeUsd && isNum(v) && v >= 0) {
      const limit = dyn ? 1 : isNum(rate) && rate > 0 ? rate * S.feeRate : null, b = limit != null && f > v * limit ? base(i) : null;
      if (limit != null && f > v * limit && (b == null || f > b * S.feeBase)) {
        if (vs === 'g' && isNum(rate) && rate > 0) { Y[i] = [t, sig(v * rate, 4), 'e']; n.f.rate++; n.fell++; if (!why.f.has(t)) why.f.set(t, 'rate'); } else drop(Y, i, 'f', 'rate', t);
      }
    }
    // 'tvl': the day's fees against its end TVL (both read, the TVL beyond dust)
    const f2 = Y[i][1], tv = T ? T[i][0] : null;
    if (isNum(f2) && f2 >= S.minFeeUsd && isNum(tv) && tv >= S.minTvlUsd && f2 > tv * S.feeTvl) { drop(Y, i, 'f', 'tvl', t); drop(T, i, 't', 'tvl', t); }
  }
  return { y: Y, yv: V ?? yv, yt: T ?? yt, why, n };
}
function zero() { return Object.fromEntries(CODES.map((c) => [c, 0])); }

// history.json's yq for one pool: { f: [[t, code]], v: [[t, code]], t: [[t, code]] } of the days a figure was read but
// refused (fees, volume, TVL), ascending: the row shows the next source that stood, or null. null when there are none.
// whys: Map(t → code) per series, the first one given winning (the best source's refusal). days: the y rows' days (a reason
// for a day the rows don't hold is dropped).
export function yqOf({ f = [], v = [], t = [] } = {}, y = null) {
  const days = Array.isArray(y) ? new Set(y.map((r) => r[0])) : null;
  const merge = (ms) => { const m = new Map(); for (const x of ms) for (const [k, c] of x || []) if (!m.has(k) && CODES.includes(c) && (!days || days.has(k))) m.set(k, c); return m; };
  const keep = (m) => [...m].sort((a, b) => a[0] - b[0]);
  const out = { f: keep(merge(f)), v: keep(merge(v)), t: keep(merge(t)) };
  return out.f.length || out.v.length || out.t.length ? out : null;
}

// history.json's ym for one pool: { f: [[t, k]], v: [[t, k]], t: [[t, k]] } of the days whose figure stands market-valued
// (k = the pool's own price ÷ the market's that day, 3 significant digits), ascending; null when there are none. mv: Maps
// (t → k) per series from the per-figure gates (or a stored ym's lists); a day stays only while its row still stands on an
// exact source after the cross gates (fees 's' or 'x', volume 's', any TVL reading): a counters' day the 'rate' gate sent
// back to its estimate is not market-valued.
export function ymOf({ f = null, v = null, t = null } = {}, { y = [], yv = null, yt = null } = {}) {
  const at = new Map((y || []).map((r, i) => [r[0], i]));
  const pick = (m, ok) => {
    const out = [];
    for (const [d, k] of m instanceof Map ? m : new Map(Array.isArray(m) ? m.filter((r) => Array.isArray(r) && isNum(r[0])) : [])) {
      const i = at.get(d);
      if (i != null && isNum(k) && k > 0 && ok(i)) out.push([d, sig(k, 3)]);
    }
    return out.sort((a, b) => a[0] - b[0]);
  };
  const out = {
    f: pick(f, (i) => isNum(y[i]?.[1]) && (y[i][2] === 's' || y[i][2] === 'x')),
    v: pick(v, (i) => isNum(yv?.[i]?.[0]) && yv[i][1] === 's'),
    t: pick(t, (i) => isNum(yt?.[i]?.[0])),
  };
  return out.f.length || out.v.length || out.t.length ? out : null;
}

// The read side: a stored history pool's y, yv and yt through the gates that need no cache (crossGate: 'nan', 'cap',
// 'rate', 'tvl'), for a writer or reader of history.json written before the gates (the D1 archive, the audit). The rows
// a pass already refused stay null. → { hp (a copy with the cleaned rows and yq), n }.
export function gateStored(hp, { rate = null, dyn = false } = {}, o = {}) {
  if (!hp || !Array.isArray(hp.y)) return { hp, n: null };
  const g = crossGate({ y: hp.y, yv: hp.yv, yt: hp.yt, rate, dyn }, o);
  const prev = hp.yq || {}, back = (xs) => new Map((Array.isArray(xs) ? xs : []).filter((r) => Array.isArray(r) && isNum(r[0]) && CODES.includes(r[1])));
  const yq = yqOf({ f: [back(prev.f), g.why.f], v: [back(prev.v), g.why.v], t: [back(prev.t), g.why.t] }, g.y);
  const ym = hp.ym ? ymOf(hp.ym, { y: g.y, yv: g.yv, yt: g.yt }) : null;
  const { yq: _old, ym: _oldM, ...rest } = hp;
  return { hp: { ...rest, y: g.y, ...(hp.yv ? { yv: g.yv } : {}), ...(hp.yt ? { yt: g.yt } : {}), ...(yq ? { yq } : {}), ...(ym ? { ym } : {}) }, n: g.n };
}

// The daily and hourly chart rows (lib/charts.mjs historyRows: d [t, price, fees, vol, parked], h [t, price, liquidity,
// fees, parked]): a USD figure that fails its own gate is null. → { rows (new array), n }.
export function gateChartRows(rows, cols, o = {}) {
  let n = 0;
  const out = (rows || []).map((r) => {
    if (!cols.some((c) => absurd(r[c], o))) return r;
    const x = [...r];
    for (const c of cols) if (absurd(x[c], o)) { x[c] = null; n++; }
    return x;
  });
  return { rows: out, n };
}

// One pool's year after every gate, as the scan writes it to history.json: fy = lib/feehist.mjs feeYear's result and vt =
// lib/tvlhist.mjs volTvlYear's (both given a gate: their figures judged one by one), hr = lib/charts.mjs historyRows (d, h).
// The cross gates follow, then the counts are taken again from the rows that stand.
// → { y, yp, yv, yvp, yt, ytp, yq (or null), ym (or null: the market-valued days that stand), su (the swap days that stand,
// in USD), d, h, last (yesterday's TVL in USD, when it stands), n (counts: f, v, t by code, mv { f, v, t } market-valued,
// fell, chart, refDays, judged), touched (anything refused) }.
export function gatePool({ fy, vt, hr = null, rate = null, dyn = false }, o = {}) {
  const cg = crossGate({ y: fy.y, yv: vt.yv, yt: vt.yt, rate, dyn }, o);
  const yq = yqOf({ f: [fy.why, cg.why.f], v: [vt.why?.v, cg.why.v], t: [vt.why?.t, cg.why.t] }, cg.y);
  const ym = ymOf({ f: fy.mv, v: vt.mv?.v, t: vt.mv?.t }, { y: cg.y, yv: cg.yv, yt: cg.yt });
  const gd = gateChartRows(hr?.d, [2, 3], o), gh = gateChartRows(hr?.h, [3], o);
  const cnt = (rows, at, src) => (rows || []).filter((r) => r[at] != null && r[at + 1] === src).length;
  const yp = { ...fy.yp, exact: cnt(cg.y, 1, 's') + cnt(cg.y, 1, 'x'), sw: cnt(cg.y, 1, 's'), est: cnt(cg.y, 1, 'e') };
  const yvp = { s: cnt(cg.yv, 0, 's'), g: cnt(cg.yv, 0, 'g') };
  const ytp = { ...vt.ytp, b: cnt(cg.yt, 0, 'b'), r: cnt(cg.yt, 0, 'r'), m: cnt(cg.yt, 0, 'm') };
  const sDays = new Set(cg.y.filter((r) => r[2] === 's' && r[1] != null).map((r) => r[0]));
  const su = new Map([...(fy.su || [])].filter(([t]) => sDays.has(t)));
  const lastRow = (cg.yt || []).at(-1), last = vt.last != null && lastRow && lastRow[0] != null ? vt.last : null;
  const n = {
    f: addCodes(fy.n, cg.n.f), v: addCodes(vt.n?.v, cg.n.v), t: addCodes(vt.n?.t, cg.n.t), fell: (fy.n?.fell || 0) + (vt.n?.fell || 0) + cg.n.fell, chart: gd.n + gh.n,
    mv: { f: ym?.f.length || 0, v: ym?.v.length || 0, t: ym?.t.length || 0 },
    refDays: (fy.n?.refDays || 0) + (vt.n?.v?.refDays || 0) + (vt.n?.t?.refDays || 0), judged: (fy.n?.judged || 0) + (vt.n?.v?.judged || 0) + (vt.n?.t?.judged || 0),
  };
  const touched = ['f', 'v', 't'].some((k) => CODES.some((c) => n[k][c])) || n.chart > 0;
  return { y: cg.y, yp, yv: cg.yv, yvp, yt: cg.yt, ytp, yq, ym, su, d: gd.rows, h: gh.rows, last, n, touched };
}
const addCodes = (a, b) => Object.fromEntries(CODES.map((c) => [c, (a?.[c] || 0) + (b?.[c] || 0)]));

// A tally across pools for the public log (counts only).
export function emptyTally() { return { pools: 0, touched: 0, f: zero(), v: zero(), t: zero(), fell: 0, chart: 0, refDays: 0, judged: 0, mv: { f: 0, v: 0, t: 0 }, mvPools: 0 }; }
// g: a pool's gatePool result (one pool more, its counts added).
export function addTally(T, g) {
  T.pools++;
  const n = g?.n;
  if (!n) return T;
  for (const k of ['f', 'v', 't']) for (const c of CODES) T[k][c] += n[k]?.[c] || 0;
  T.fell += n.fell || 0; T.chart += n.chart || 0; T.refDays += n.refDays || 0; T.judged += n.judged || 0;
  for (const k of ['f', 'v', 't']) T.mv[k] += n.mv?.[k] || 0;
  if (n.mv && n.mv.f + n.mv.v + n.mv.t > 0) T.mvPools++;
  if (g.touched) T.touched++;
  return T;
}
const sum = (o) => CODES.reduce((a, c) => a + (o[c] || 0), 0);
const part = (o) => CODES.filter((c) => o[c]).map((c) => `${c} ${o[c]}`).join(', ') || 'none';
// One public line: counts only, never a pool, an amount or a token.
export function gateLine(T) {
  return `${sum(T.f) + sum(T.v) + sum(T.t)} figures refused in ${T.touched} of ${T.pools} pools: fees ${sum(T.f)} (${part(T.f)}; ${T.fell} fell back to the next source), `
    + `volume ${sum(T.v)} (${part(T.v)}), TVL ${sum(T.t)} (${part(T.t)}); daily and hourly chart figures ${T.chart}; `
    + `exact figures judged against a market reference that day ${T.refDays} of ${T.judged}; `
    + `market-valued ${T.mv.f + T.mv.v + T.mv.t} in ${T.mvPools} pools (fees ${T.mv.f}, volume ${T.mv.v}, TVL ${T.mv.t})`;
}
