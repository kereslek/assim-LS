// Is the hourly engine right? Three checks against the chain itself.
//   ticks   the exact fees of real ranges: a pool keeps, at every tick where someone's range starts or ends, the fee
//           growth on its far side; two reads a day apart give to the last digit what liquidity between two such ticks
//           earned. The engine's estimate for the same ranges is compared (no log is needed, so hundreds of pools can be checked).
//   replay  every swap of a day through lib/backtest.mjs (checked on real positions before), with our own liquidity in the
//           pool, against the engine for the same range, size and day: this also checks the dilution
//   quotes  the engine's swap cost against the chain's own quoter contracts at the same block and size
import { selector } from '../../lib/keccak.mjs';
import { decodeWords, encodeCall, signed } from '../../lib/abi.mjs';
import { ticksInWord, sqrtAtTick } from '../../lib/v3math.mjs';
import { decodeSwap, swapFees, SWAP_TOPICS } from '../../lib/swaps.mjs';
import { prepare, simulate as replay, rangeAround } from '../../lib/backtest.mjs';
import { multicall, rpc, logsFrom, LOGNODE, hx, mapLimit } from './net.mjs';
import { CH } from './collect.mjs';
import { accrue } from './fees.mjs';
import { quoteFlat, quotePool } from './engine.mjs';
import { unitUsd } from './features.mjs';

const MASK = (1n << 256n) - 1n, Q128 = 2 ** 128;
const int = (v) => ({ t: 'int', v });
const words = (r) => (r?.ok ? decodeWords(r.data) : null);
export const quant = (a, q) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };

// a tick's two outside fee counters: Slipstream keeps one more figure before them
export const outs = (p, w) => (p.dex === 'aerodrome' ? [w[3], w[4]] : [w[2], w[3]]);
export const wordOf = (tick, S) => Math.floor(Math.floor(tick / S) / 256);
export const bitmapCall = (C, p, w) => (p.v === 3 ? { target: p.id, data: encodeCall('tickBitmap(int16)', [int(w)]) } : { target: C.v4StateView, data: encodeCall('getTickBitmap(bytes32,int16)', [{ t: 'bytes32', v: p.id }, int(w)]) });
export const tickCall = (C, p, t) => (p.v === 3 ? { target: p.id, data: encodeCall('ticks(int24)', [int(t)]) } : { target: C.v4StateView, data: encodeCall('getTickInfo(bytes32,int24)', [{ t: 'bytes32', v: p.id }, int(t)]) });
// fee growth inside [lo, hi) from the global counters and the two ticks' outside counters (v3-core Tick.getFeeGrowthInside)
export function inside(tick, fg, lo, hi, l, u) {
  return [0, 1].map((i) => { const below = tick >= lo ? l[i] : (fg[i] - l[i]) & MASK, above = tick < hi ? u[i] : (fg[i] - u[i]) & MASK; return (fg[i] - below - above) & MASK; });
}

// For each pool on a day (24 hours from hour index h0): exact against estimated fees of a unit of liquidity in real ranges.
export async function ticksCheck(D, raw, clock, h0, { hours = 24, wanted = [0.003, 0.01, 0.02, 0.05, 0.1, 0.3], every = 4, maxPools = 400 } = {}) {
  const C = CH[D.chain], T = D.T, at = (h) => ({ block: clock(D.chain, D.hours[h]), at: D.hours[h] });
  const pools = D.pools.filter((p) => { for (let h = h0; h <= h0 + hours; h++) if (!D.ok[p.i * T + h] || !(D.L[p.i * T + h] > 0)) return false; return D.cumFee[p.i * T + h0 + hours] > D.cumFee[p.i * T + h0] && h0 > 24; }).slice(0, maxPools);
  const span = 2, a0 = at(h0);
  const bm = await multicall(D.chain, pools.flatMap((p) => { const w = wordOf(D.tick[p.i * T + h0], p.spacing); return Array.from({ length: 2 * span + 1 }, (_, i) => bitmapCall(C, p, w - span + i)); }), a0.block, { at: a0.at });
  const plan = [];
  pools.forEach((p, i) => {
    const t0 = D.tick[p.i * T + h0], w = wordOf(t0, p.spacing), ts = [];
    for (let j = 0; j <= 2 * span; j++) { const q = words(bm[i * (2 * span + 1) + j]); if (!q) return; ts.push(...ticksInWord(w - span + j, q[0], p.spacing)); }
    ts.sort((x, y) => x - y); const lows = ts.filter((x) => x <= t0), highs = ts.filter((x) => x > t0); if (!lows.length || !highs.length) return;
    const rung = new Set(raw.ladder?.plans[Math.floor(h0 / 24)]?.[p.id]?.z || []), free = (l) => { const f = l.filter((x) => !rung.has(x)); return f.length ? f : l; }; // not the ladder's own rungs where there is a choice
    const near = (l, x) => free(l).reduce((m, y) => (Math.abs(y - x) < Math.abs(m - x) ? y : m)), seen = new Set();
    for (const r of wanted) { const d = r / Math.log(1.0001), lo = near(lows, t0 - d), hi = near(highs, t0 + d), k = lo + ':' + hi; if (!seen.has(k)) { seen.add(k); plan.push({ p, lo, hi, r }); } }
  });
  const uniq = [...new Map(plan.flatMap((x) => [[x.p.i + ':' + x.lo, [x.p, x.lo]], [x.p.i + ':' + x.hi, [x.p, x.hi]]])).entries()], tk = new Map();
  for (let h = h0; h <= h0 + hours; h += every) {
    const b = at(h), a = await multicall(D.chain, uniq.map(([, [p, t]]) => tickCall(C, p, t)), b.block, { at: b.at });
    uniq.forEach(([k], i) => { const q = words(a[i]); if (!tk.has(k)) tk.set(k, []); tk.get(k).push(q && q[0] > 0n ? outs(uniq[i][1][0], q) : null); }); // null: not read, or the tick was cleared
  }
  const out = [];
  for (const { p, lo, hi } of plan) {
    const l = tk.get(p.i + ':' + lo), u = tk.get(p.i + ':' + hi); if (l.some((x) => !x) || u.some((x) => !x)) continue;
    const row = (h) => raw.states[h][p.id], end = h0 + hours, g = (h) => [BigInt('0x' + row(h)[3]), BigInt('0x' + row(h)[4])];
    const A = inside(D.tick[p.i * T + h0], g(h0), lo, hi, l[0], u[0]), B = inside(D.tick[p.i * T + end], g(end), lo, hi, l.at(-1), u.at(-1));
    const ex = [0, 1].map((i) => Number((B[i] - A[i]) & MASK) / Q128), tot = [0, 1].map((i) => Number((g(end)[i] - g(h0)[i]) & MASK) / Q128);
    if (ex.some((x, i) => x > tot[i] * 1.000001)) continue; // a tick cleared and set again between two looks: not a clean range
    const est = { zones: [0, 0], bridge: [0, 0], ends: [0, 0] };
    for (const m of Object.keys(est)) for (let h = h0 + 1; h <= end; h++) { const x = accrue(D, p.i, h, { lo, hi, L: 1 }, { method: m, dilute: false }); if (x) { est[m][0] += x[0]; est[m][1] += x[1]; } }
    const u0 = D.usd[p.c0 * T + end], u1 = D.usd[p.c1 * T + end], val = (x) => (x[0] / 10 ** p.d0) * u0 + (x[1] / 10 ** p.d1) * u1;
    const s = D.sp[p.i * T + h0], rr = Math.min(Math.log(1.0001) * (hi - D.tick[p.i * T + h0]), Math.log(1.0001) * (D.tick[p.i * T + h0] - lo));
    out.push({ pool: p.i, name: p.name, h0, lo, hi, half: ((hi - lo) / 2) * Math.log(1.0001), nearEdge: rr, zoned: D.zones ? D.zones.subarray(p.i * T + h0 + 1, p.i * T + end + 1).reduce((a, x) => a + x, 0) / hours : 0, seen: D.seen[p.i * T + h0], exact: val(ex), all: val(tot), zones: val(est.zones), bridge: val(est.bridge), ends: val(est.ends), perK: ((own) => (own * D.L[p.i * T + h0]) / (D.L[p.i * T + h0] + own))(1000 / unitUsd(p, s, ((hi - lo) / 2) * Math.log(1.0001), u0, u1)) }); // perK: what $1,000 would have earned, thinned by its own liquidity
  }
  return out;
}

// Every range a wallet held, against the chain: the ticks next to its two edges where real ranges end, just inside and just
// outside prove the least and the most a unit of its liquidity can have earned.
// ps: [{ w, id, p, lo, hi, opened, closed, g0, g1 }] → each with least, most and est in dollars per unit of liquidity.
export async function boundsCheck(D, raw, clock, ps, { step = 4 } = {}) {
  const C = CH[D.chain], T = D.T, at = (h) => [clock(D.chain, D.hours[h]), D.hours[h]], out = [], by = (k) => { const m = new Map(); for (const q of ps) { if (!m.has(q[k])) m.set(q[k], []); m.get(q[k]).push(q); } return [...m]; };
  const maps = new Map();
  await mapLimit(by('opened'), 3, async ([h, list]) => {
    const want = list.flatMap((q) => { const p = D.pools[q.p], ws = new Set(); for (const e of [q.lo, q.hi]) for (const j of [-1, 0, 1]) ws.add(wordOf(e, p.spacing) + j); return [...ws].map((w) => [q, p, w]); });
    const a = await multicall(D.chain, want.map(([, p, w]) => bitmapCall(C, p, w)), at(h)[0], { at: at(h)[1] });
    want.forEach(([q, p, w], i) => { const v = words(a[i]); if (!maps.has(q)) maps.set(q, []); if (v) maps.get(q).push(...ticksInWord(w, v[0], p.spacing)); else maps.get(q).bad = true; });
  });
  // read every few hours, not only at both ends: a tick that is cleared and set again in between starts its counter anew,
  // and would "prove" nonsense (found on the pilot's best wallet: the check itself was wrong there, not the engine)
  const reads = [];
  for (const q of ps) {
    const ts = maps.get(q) || [], pick = (f, best) => { const l = ts.filter(f); return l.length ? best(...l) : null; };
    q.t = { li: pick((x) => x >= q.lo && x < q.hi, Math.min), hi: pick((x) => x <= q.hi && x > q.lo, Math.max), lo: pick((x) => x <= q.lo, Math.max), ho: pick((x) => x >= q.hi, Math.min) };
    q.hs = [q.opened]; for (let h = q.opened + 1; h < q.closed; h++) if (h % step === 0 && D.ok[q.p * T + h]) q.hs.push(h); q.hs.push(q.closed);
    for (const h of q.hs) for (const [k, t] of Object.entries(q.t)) if (t != null) reads.push([h, q, k, t]);
  }
  const got = new Map(), rh = new Map(), no = new Map(ps.map((q, i) => [q, i])); for (const r of reads) { if (!rh.has(r[0])) rh.set(r[0], []); rh.get(r[0]).push(r); }
  await mapLimit([...rh], 4, async ([h, list]) => { const a = await multicall(D.chain, list.map(([, q, , t]) => tickCall(C, D.pools[q.p], t)), at(h)[0], { at: at(h)[1] }); list.forEach(([, q, k], i) => { const v = words(a[i]); if (v && v[0] > 0n) got.set(`${no.get(q)}:${k}:${h}`, outs(D.pools[q.p], v)); }); });
  ps.forEach((q, i) => {
    const p = D.pools[q.p], row = (h) => raw.states[h][p.id], g = (h) => [BigInt('0x' + row(h)[3]), BigInt('0x' + row(h)[4])], u0 = D.usd[p.c0 * T + q.closed], u1 = D.usd[p.c1 * T + q.closed];
    const val = (x) => (x[0] / 10 ** p.d0) * u0 + (x[1] / 10 ** p.d1) * u1, all = val([0, 1].map((s) => Number((g(q.closed)[s] - g(q.opened)[s]) & MASK) / Q128));
    const grew = (a, b, h0, h1) => { // growth between two ticks from h0 to h1; null when one was missing, cleared or set anew
      if (q.t[a] == null || q.t[b] == null || q.t[a] >= q.t[b]) return null; const r = [h0, h1].map((h) => { const l = got.get(`${i}:${a}:${h}`), u = got.get(`${i}:${b}:${h}`); return l && u ? inside(row(h)[1], g(h), q.t[a], q.t[b], l, u) : null; });
      if (!r[0] || !r[1]) return null; const d = [0, 1].map((s) => (r[1][s] - r[0][s]) & MASK), G = [0, 1].map((s) => (g(h1)[s] - g(h0)[s]) & MASK); return d.some((x, s) => x > G[s]) ? null : d.map((x) => Number(x) / Q128);
    };
    let least = 0, most = 0, loose = 0;
    for (let j = 1; j < q.hs.length; j++) {
      const [h0, h1] = [q.hs[j - 1], q.hs[j]], G = val([0, 1].map((s) => Number((g(h1)[s] - g(h0)[s]) & MASK) / Q128)), a = grew('li', 'hi', h0, h1), b = grew('lo', 'ho', h0, h1);
      least += a ? val(a) : 0; most += b ? val(b) : G; if (!a || !b) loose += G;
    }
    out.push({ w: q.w, id: q.id, pool: p.name, p: q.p, opened: q.opened, closed: q.closed, est: val([q.g0, q.g1]), least, most, loose: all > 0 ? loose / all : 0, all, fee: q.feeUsd, usd0: q.usd0, fix: q.fix ?? 1 }); // loose: the share of the pool's growth in hours without both ticks
  });
  return out;
}

// One UTC day of a pool's swaps (at most `step` blocks a log call, all pools of a chain in one call).
export async function daySwaps(D, clock, pools, hA, hB, { log = () => {} } = {}) {
  const C = CH[D.chain], N = logsFrom(D.chain, D.hours[hA]), from = clock(D.chain, D.hours[hA]) + 1, to = clock(D.chain, D.hours[hB]), at = D.hours[hB], parts = [];
  const v3 = pools.filter((p) => p.v === 3).map((p) => p.id), v4 = pools.filter((p) => p.v === 4).map((p) => p.id);
  const filters = [...(v3.length ? [{ address: v3, topics: [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3]] }] : []), ...(v4.length ? [{ address: C.v4PoolManager, topics: [[SWAP_TOPICS.v4], v4] }] : [])];
  for (let b = from; b <= to; b += N.step) for (const f of filters) parts.push([f, b, Math.min(to, b + N.step - 1)]);
  let n = 0;
  const slow = LOGNODE[D.chain], small = async (f, a, b) => { const o = []; for (let x = a; x <= b; x += 100) { const r = await rpc(slow, 'eth_getLogs', [{ ...f, fromBlock: hx(x), toBlock: hx(Math.min(b, x + 99)) }], { at, timeout: 20000 }); if (!Array.isArray(r)) return null; o.push(...r); } return o; }; // where the big question hangs: the same blocks, 100 at a time, from the other node
  const res = await mapLimit(parts, 3, async ([f, a, b]) => { let r = await rpc(N.url, 'eth_getLogs', [{ ...f, fromBlock: hx(a), toBlock: hx(b) }], { at, timeout: 15000, tries: 2 }); if (!Array.isArray(r)) r = await small(f, a, b); if (++n % 50 === 0) log(`${n} of ${parts.length} log reads`); return Array.isArray(r) ? r : null; });
  if (res.some((x) => x == null)) return null; // a missing stretch: the day is not read, never "no swaps"
  const by = new Map(pools.map((p) => [p.id, []])); for (const l of res.flat()) { const s = decodeSwap(l); if (s) by.get(s.pool)?.push(s); }
  return { by, from, to };
}
// The same range, size and day by both engines.
export function replayPair(D, p, swaps, { from, to }, hA, hB, { r, usd, feeProtocol, range = null }) {
  const T = D.T, k = p.i * T + hA, tA = D.hours[hA] * 1000, tB = D.hours[hB] * 1000, ref = D.coins[p.c1].kind === 'usd' || (D.coins[p.c1].kind && !D.coins[p.c0].kind) ? 1 : D.coins[p.c0].kind ? 0 : 1;
  const S = swaps.map((s) => ({ ...s, t: tA + ((s.block - from + 1) / (to - from + 1)) * (tB - tA) }));
  const meta = p.v === 4 ? { protocolFee: feeProtocol } : { fee: Math.round(p.fee * 1e6), feeProtocol, dex: p.dex };
  // the pool's cut and its fee as they stood in each swap's hour (PancakeSwap's cut and Slipstream's fee move); on Slipstream a range that
  // is not staked keeps the fee less the "unstaked" cut
  const hourOf = (s) => Math.min(hB, Math.max(hA, hA + Math.floor((s.t - tA) / 3_600_000))), rowAt = (s) => { for (let h = hourOf(s); h >= hA; h--) { const r = D.raw?.states?.[h]?.[p.id]; if (Array.isArray(r)) return r; } return null; };
  const feeFn = p.dex === 'aerodrome' ? (s) => { const r = rowAt(s), total = (s.amountIn * BigInt(r?.[6] ?? meta.fee)) / 1_000_000n; return { total, lp: (total * BigInt(1_000_000 - (r?.[5] ?? feeProtocol))) / 1_000_000n }; } : (s) => { const r = rowAt(s); return swapFees(s, p.v === 4 ? { protocolFee: r?.[5] ?? feeProtocol } : { ...meta, feeProtocol: r?.[5] ?? feeProtocol }); };
  const prep = prepare(S, { meta, feeFn, d0: p.d0, d1: p.d1, ref }); if (prep.unpriced) return null;
  const refUsd = D.usd[(ref === 1 ? p.c1 : p.c0) * T + hA];
  const x = replay(prep, { start: { t: tA, sp: D.sp[k], tick: D.tick[k], L: D.L[k] }, end: { t: tB }, d0: p.d0, d1: p.d1, ref, refUsd, ticket: usd, gasUsd: 0, swapRate: 0, spacing: p.spacing, points: 2 }, { id: 'x', sleeves: [{ w: 1, r }], trigger: 'none' });
  if (!x) return null;
  const { ta: lo, tb: hi } = range ? { ta: range[0], tb: range[1] } : rangeAround(D.tick[k], r, p.spacing), sa = sqrtAtTick(lo), sb = sqrtAtTick(hi), s = D.sp[k];
  const per = ((1 / s - 1 / sb) / 10 ** p.d0) * D.usd[p.c0 * T + hA] + ((s - sa) / 10 ** p.d1) * D.usd[p.c1 * T + hA], L = usd / per;
  let est = 0, bare = 0;
  for (let h = hA + 1; h <= hB; h++) for (const dil of [true, false]) { const g = accrue(D, p.i, h, { lo, hi, L }, { dilute: dil }); if (!g) continue; const v = ((g[0] / 10 ** p.d0) * D.usd[p.c0 * T + h]) + (g[1] / 10 ** p.d1) * D.usd[p.c1 * T + h]; if (dil) est += v; else bare += v; }
  return { name: p.name, r, usd, exact: x.feesUsd, est, bare, share: L / (L + D.L[k]), swaps: prep.n };
}

const QUOTER = { ethereum: { uniswap: '0x61ffe014ba17989e743c5f6cb21bf9697530b21e', pancakeswap: '0xb048bbc1ee6b733fffcfb9e9cef7375518e25997', v4: '0x52f0e24d1c21c8a0cb1e5a5dd6198556bd9e1203' }, base: { uniswap: '0x3d4e44eb1374240ce5f1b871ab261cd16335b76a', pancakeswap: '0xb048bbc1ee6b733fffcfb9e9cef7375518e25997', v4: '0x0d5e0f971ed27fbff6c2837bf31316121532048d' } };
const W = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0'), A = (a) => String(a).replace(/^0x/, '').padStart(64, '0');
export function quoteCall(chain, p, meta, side, raw) {
  const Q = QUOTER[chain], amt = BigInt(Math.floor(raw));
  if (p.v === 4) return { target: Q.v4, data: selector('quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))') + W(32) + A(meta.t0) + A(meta.t1) + W(meta.fee) + W(meta.spacing) + W(0) + W(side === 0 ? 1 : 0) + W(amt) + W(256) + W(0) };
  const [i, o] = side === 0 ? [meta.t0, meta.t1] : [meta.t1, meta.t0];
  return { target: Q[p.dex], data: selector('quoteExactInputSingle((address,address,uint256,uint24,uint160))') + A(i) + A(o) + W(amt) + W(meta.fee) + W(0) };
}
// swaps: [{ p (pool), h, side, raw }] → the chain's own answer beside the engine's
export async function quotesCheck(D, raw, clock, swaps) {
  const out = [], byH = new Map(); for (const s of swaps) { if (!byH.has(s.h)) byH.set(s.h, []); byH.get(s.h).push(s); }
  await mapLimit([...byH], 2, async ([h, list]) => {
    const a = await multicall(D.chain, list.map((s) => quoteCall(D.chain, s.p, raw.follow[s.p.i], s.side, s.raw)), clock(D.chain, D.hours[h]), { at: D.hours[h], chunk: 60 });
    list.forEach((s, i) => { const q = words(a[i]); out.push({ ...s, chain: q ? Number(q[0]) : null, engine: quoteFlat(D, s.p, h, s.side, s.raw), booked: quotePool(D, s.p, h, s.side, s.raw) }); });
  });
  return out;
}
export { signed };
