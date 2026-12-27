// From the raw hourly reads to the arrays the simulator walks, one chain at a time: per pool and hour the price, tick,
// liquidity and the fee growth since the last read; per coin and hour one market price; per hour the gas price. Everything
// at index h was knowable at hours[h]; nothing here looks forward (a missing hour stays missing: NaN, never 0).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isoH, HOUR, DAY, assertOpen } from './period.mjs';
import { KNOWN, USDC, WETH, ZERO, coinKey } from './coins.mjs';
import { SAMPLE } from './discover.mjs';
import { inZones, hourTicks, fineTick, RUNGS, ZONES, FAR, LN_TICK } from './fees.mjs';
import { loadLadder, zones } from './ladder.mjs';
import { addCake, addGauges, loadFarm, FARM } from './farm.mjs';
import { AERO } from './aero.mjs';

const MASK = (1n << 256n) - 1n, Q128 = 2 ** 128;
const jread = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const readGz = (f) => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// Fee growth between two counter reads (hex), per unit of liquidity in raw token units; the counters wrap at 2^256.
export const growth = (a, b) => Number((BigInt('0x' + b) - BigInt('0x' + a)) & MASK) / Q128;

export const PRICE = Object.freeze({ offMarket: 0.10, agree: 0.03, staleLlamaS: 2 * HOUR, carryH: 24 });

// raw: { chain, hours: [t], states: [Map-like { id: row } per hour], follow: [{ id, v, dex, t0, t1, fee, spacing, met }],
//        tokens, gas: { t: [base, tip] }, l1: [wei per hour], daily, llama: { coin: [[t, usd]] } }
export function build(raw) {
  const { chain, hours, follow, tokens } = raw, T = hours.length, N = follow.length;
  hours.forEach((t) => assertOpen(t));
  const coins = [], ci = new Map();
  const coin = (a) => { const k = coinKey(chain, a); if (!ci.has(k)) { ci.set(k, coins.length); coins.push({ addr: k, sym: k === WETH[chain] ? 'ETH' : tokens[k]?.sym ?? '?', kind: KNOWN[chain][k]?.kind ?? null }); } return ci.get(k); };
  const usdc = coin(USDC[chain]), eth = coin(WETH[chain]);
  const pools = follow.map((p, i) => ({ i, id: p.id, v: p.v, dex: p.dex, c0: coin(p.t0), c1: coin(p.t1), d0: tokens[p.t0].d, d1: tokens[p.t1].d, fee: p.fee / 1e6, spacing: p.spacing, dyn: p.dex === 'aerodrome' }));
  for (const p of pools) p.name = `${coins[p.c0].sym}/${coins[p.c1].sym} ${+(p.fee * 100).toFixed(4)}% ${p.dex === 'uniswap' ? 'v' + p.v : p.dex === 'aerodrome' ? 'aero s' + p.spacing : 'pcs'}`;
  const dynFee = pools.some((p) => p.dyn) ? new Float32Array(N * T) : null;
  const F = () => new Float64Array(N * T).fill(NaN);
  const sp = F(), L = F(), g0 = F(), g1 = F(), tick = new Int32Array(N * T), ok = new Uint8Array(N * T), prev = new Int32Array(N * T).fill(-1), seen = new Uint8Array(N * T);
  for (let i = 0; i < N; i++) {
    let last = -1, lr = null;
    for (let h = 0; h < T; h++) {
      const r = raw.states[h]?.[follow[i].id], k = i * T + h;
      if (!Array.isArray(r)) continue; // not read (null) or not there yet (0): nothing is known, which is not a zero
      sp[k] = Number(BigInt('0x' + r[0])) / 2 ** 96; tick[k] = r[1]; L[k] = Number(BigInt('0x' + r[2])); ok[k] = 1; if (pools[i].dyn) dynFee[k] = r[6] / 1e6;
      if (lr) { g0[k] = growth(lr[3], r[3]); g1[k] = growth(lr[4], r[4]); prev[k] = last; }
      last = h; lr = r;
    }
    // visible: the sample rule was met at the last sample before or at this hour (samples.mjs); it holds for one sample gap
    const met = follow[i].met || []; let j = 0;
    for (let h = 0; h < T; h++) { while (j < met.length && met[j] <= hours[h]) j++; if (j > 0 && hours[h] - met[j - 1] < SAMPLE.everyH[chain] * HOUR) seen[i * T + h] = 1; }
  }
  const D = { chain, hours, T, N, pools, coins, usdc, eth, sp, tick, L, g0, g1, ok, prev, seen, dynFee };
  priceCoins(D, raw.llama || {});
  addGas(D, raw.gas || {}, raw.l1 || []);
  addDaily(D, raw.daily || { days: {} }, raw.births || {}, follow);
  prefixes(D);
  if (raw.ladder) addZones(D, raw);
  if (raw.farm) addCake(D, raw.farm);
  if (D.dynFee) addGauges(D, raw, AERO.token);
  return D;
}

// One market price per coin and hour. On-chain: the median, weighted by depth over fee, of what the coin's pools say
// against a coin already priced (USDC = $1, then ETH, then the other known coins, then the rest). Checked against
// DefiLlama's price of the same hour (never a later one): when they differ by over 10% the on-chain price stands only if
// two pools with real depth agree on it, else the lower of the two is used. src: 1 on-chain confirmed, 2 on-chain with no
// second source, 3 the lower of two that disagree, 4 the market source alone, 5 carried from the last hours, 0 none.
export function wMedian(xs) { // [[value, weight]]
  const s = [...xs].sort((a, b) => a[0] - b[0]), W = s.reduce((a, x) => a + x[1], 0); let c = 0;
  for (const [v, w] of s) { c += w; if (c >= W / 2) return v; }
  return null;
}
function priceCoins(D, llama) {
  const { T, pools, coins, sp, L, ok } = D, C = coins.length;
  const usd = (D.usd = new Float64Array(C * T).fill(NaN)), src = (D.src = new Uint8Array(C * T)), alt = (D.alt = new Float64Array(C * T).fill(NaN));
  const by = coins.map(() => []);
  for (const p of pools) { by[p.c0].push([p, 0]); if (p.c1 !== p.c0) by[p.c1].push([p, 1]); }
  const known = coins.map((c, i) => i).filter((i) => coins[i].kind && i !== D.usdc && i !== D.eth), rest = coins.map((c, i) => i).filter((i) => !coins[i].kind);
  coins.forEach((c, i) => { const pts = llama[c.addr] || []; let j = 0; for (let h = 0; h < T; h++) { while (j < pts.length && pts[j][0] <= D.hours[h]) j++; if (j > 0 && D.hours[h] - pts[j - 1][0] <= PRICE.staleLlamaS) alt[i * T + h] = pts[j - 1][1]; } });
  const one = (c, h, allowed) => {
    const obs = [];
    for (const [p, side] of by[c]) {
      const k = p.i * T + h; if (!ok[k] || !(L[k] > 0)) continue;
      const o = side === 0 ? p.c1 : p.c0; if (allowed && !allowed.has(o)) continue;
      const uo = usd[o * T + h]; if (!(uo > 0)) continue;
      const P = sp[k] * sp[k] * 10 ** (p.d0 - p.d1), px = side === 0 ? P * uo : uo / P;
      const quote = side === 0 ? (L[k] * sp[k]) / 10 ** p.d1 : L[k] / sp[k] / 10 ** p.d0; // the other side's coins behind the price
      const depth = quote * uo * 0.005; // dollars that move the price about 1%
      if (px > 0 && depth > 0) obs.push([px, depth / ((D.dynFee && p.dyn ? D.dynFee[k] : p.fee) + 0.0005), depth]);
    }
    const a = alt[c * T + h], k = c * T + h;
    if (obs.length) {
      const m = wMedian(obs), agree = obs.filter((x) => x[2] >= 250 && Math.abs(Math.log(x[0] / m)) <= PRICE.agree).length;
      if (!(a > 0)) { usd[k] = m; src[k] = agree >= 2 ? 1 : 2; } else if (Math.abs(Math.log(m / a)) <= PRICE.offMarket || agree >= 2) { usd[k] = m; src[k] = 1; } else { usd[k] = Math.min(m, a); src[k] = 3; }
    } else if (a > 0) { usd[k] = a; src[k] = 4; }
    else for (let b = 1; b <= PRICE.carryH && h - b >= 0; b++) if (src[k - b] >= 1 && src[k - b] <= 4) { usd[k] = usd[k - b]; src[k] = 5; break; }
  };
  for (let h = 0; h < T; h++) {
    usd[D.usdc * T + h] = 1; src[D.usdc * T + h] = 1;
    one(D.eth, h, new Set([D.usdc]));
    const base = new Set([D.usdc, D.eth]); for (const c of known) one(c, h, base);
    for (const c of known) base.add(c);
    for (const c of rest) one(c, h, base);
  }
}

function addGas(D, gas, l1) {
  D.gasWei = new Float64Array(D.T).fill(NaN); D.l1Wei = new Float64Array(D.T).fill(NaN);
  for (let h = 0; h < D.T; h++) { const g = gas[D.hours[h]]; if (g && isNum(g[0]) && isNum(g[1])) D.gasWei[h] = g[0] + g[1]; D.l1Wei[h] = D.chain === 'base' ? l1[h] ?? NaN : 0; }
}

// Once a day: what a v3 pool holds (dollars), each coin's size (supply × price) and age; carried until the next day's read.
function addDaily(D, daily, births, follow) {
  const { T, N, hours, coins, pools, usd } = D;
  D.tvl = new Float64Array(N * T).fill(NaN); D.fdv = new Float64Array(coins.length * T).fill(NaN);
  const born = (id) => (births[id] > 0 ? (hours[0] - births[id]) / DAY : null); // days before the first hour, at least (below 0: born later)
  D.coinAge0 = coins.map((c) => (c.kind ? 3650 : born(c.addr)));
  D.poolAge0 = pools.map((p) => born(p.id));
  D.firstH = pools.map((p) => { for (let h = 0; h < T; h++) if (D.ok[p.i * T + h]) return h; return T; });
  D.coinFirstH = coins.map((c, i) => { let m = T; for (const p of pools) if (p.c0 === i || p.c1 === i) m = Math.min(m, D.firstH[p.i]); return m; });
  let day = null;
  for (let h = 0; h < T; h++) {
    if (daily.days?.[hours[h]]) day = daily.days[hours[h]];
    if (!day) continue;
    for (const p of pools) { const b = day.bal[p.id]; if (!b) continue; const u0 = usd[p.c0 * T + h], u1 = usd[p.c1 * T + h]; if (u0 > 0 && u1 > 0) D.tvl[p.i * T + h] = (b[0] / 10 ** p.d0) * u0 + (b[1] / 10 ** p.d1) * u1; }
  }
  const dec = new Map(); for (const p of pools) { dec.set(p.c0, p.d0); dec.set(p.c1, p.d1); }
  day = null;
  for (let h = 0; h < T; h++) { if (daily.days?.[hours[h]]) day = daily.days[hours[h]]; if (day) coins.forEach((c, i) => { const s = day.sup[c.addr], u = usd[i * T + h]; if (isNum(s) && u > 0) D.fdv[i * T + h] = (s / 10 ** dec.get(i)) * u; }); }
}

// Running sums, so a look back over days is one subtraction: fee growth in dollars per unit of liquidity, squared hourly
// price moves, and how many hours were read.
function prefixes(D) {
  const { T, N, pools, sp, g0, g1, ok, prev, usd } = D;
  D.cumFee = new Float64Array(N * T); D.cumR2 = new Float64Array(N * T); D.cumN = new Float64Array(N * T);
  for (const p of pools) {
    let f = 0, r2 = 0, n = 0;
    for (let h = 0; h < T; h++) {
      const k = p.i * T + h;
      if (ok[k] && prev[k] >= 0) {
        const u0 = usd[p.c0 * T + h], u1 = usd[p.c1 * T + h];
        if (u0 > 0 && u1 > 0) f += (g0[k] / 10 ** p.d0) * u0 + (g1[k] / 10 ** p.d1) * u1;
        const r = 2 * Math.log(sp[k] / sp[p.i * T + prev[k]]); r2 += r * r; n++;
      }
      D.cumFee[k] = f; D.cumR2[k] = r2; D.cumN[k] = n;
    }
  }
}

// The hour's fees by zone (ladder.mjs), and from them what the scanner's own range (r then, from the days before) at half,
// once and twice its width would have earned, set anew around the price every hour: running sums in dollars per unit of
// liquidity (cumIn; cumIn[3] is the full range). This is what a wallet judges a pool by.
export const WIDTHS = Object.freeze([0.5, 1, 2]);
function addZones(D, raw) {
  const { N, T, pools, usd, tick, prev, ok, g0, g1 } = D, { plans, reads } = raw.ladder;
  D.zones = new Uint8Array(N * T); D.zn = new Uint8Array(N * T); D.zt = new Int32Array(N * T * RUNGS); D.zg0 = new Float64Array(N * T * ZONES); D.zg1 = new Float64Array(N * T * ZONES);
  D.cumIn = [0, 1, 2, 3].map(() => new Float64Array(N * T)); D.cumZ = new Float64Array(N * T); D.cumZn = new Float64Array(N * T); D.dayR = new Float64Array(N * T).fill(NaN);
  for (let h = 1; h < T; h++) {
    const d = Math.floor((h - 1) / 24), j = h - 24 * d, A = reads.get(`${d}:${j - 1}`), B = reads.get(`${d}:${j}`), pl = plans[d] || {};
    for (const p of pools) {
      const k = p.i * T + h, P = pl[p.id]; if (P) D.dayR[k] = P.r;
      if (!P || !A?.[p.id] || !B?.[p.id] || !ok[k] || prev[k] !== h - 1) continue;
      const z = zones(P.z, A[p.id], B[p.id], raw.states[h - 1][p.id], raw.states[h][p.id]);
      D.zones[k] = 1; D.zn[k] = z.z.length; z.z.forEach((t, i) => { D.zt[k * RUNGS + i] = t; }); z.g0.forEach((x, i) => { D.zg0[k * ZONES + i] = x; }); z.g1.forEach((x, i) => { D.zg1[k * ZONES + i] = x; });
    }
  }
  for (const p of pools) {
    const o = p.i * T, sum = [0, 0, 0, 0]; let cz = 0, cn = 0;
    for (let h = 1; h < T; h++) {
      const k = o + h, u0 = usd[p.c0 * T + h], u1 = usd[p.c1 * T + h], val = (g) => (g[0] / 10 ** p.d0) * u0 + (g[1] / 10 ** p.d1) * u1;
      if (D.zones[k] && u0 > 0 && u1 > 0) {
        const a = fineTick(D, o + prev[k]), w = D.dayR[k] / LN_TICK, s = hourTicks(D, p.i, h), all = val([g0[k], g1[k]]);
        WIDTHS.forEach((x, i) => { sum[i] += val(inZones(D, k, a, fineTick(D, k), a - x * w, a + x * w, s)); }); sum[3] += val(inZones(D, k, a, fineTick(D, k), -FAR, FAR, s)); cz += all; cn++;
      }
      for (let i = 0; i < 4; i++) D.cumIn[i][k] = sum[i]; D.cumZ[k] = cz; D.cumZn[k] = cn;
    }
  }
}

// ---- from disk ----------------------------------------------------------------------------------------------------
export function loadRaw(dir, chain, { from, to, tag = null }) {
  const fol = jread(path.join(dir, `follow-${chain}${tag ? '-' + tag : ''}.json`)), need = new Set(fol.pools.map((p) => p.id)), meta = jread(path.join(dir, `meta-${chain}.json`));
  const hours = []; for (let t = from; t <= to; t += HOUR) hours.push(assertOpen(t));
  const l1 = [], states = hours.map((t, i) => {
    const d = path.join(dir, 'state', chain, isoH(t).slice(0, 10)); let l = []; try { l = fs.readdirSync(d); } catch { return {}; }
    const o = {};
    for (const x of l.filter((y) => y.startsWith(isoH(t).slice(11) + '-') && y.endsWith('.gz')).sort()) { const j = readGz(path.join(d, x)); for (const [id, r] of Object.entries(j.rows)) if (r !== null && need.has(id)) o[id] = r; if (isNum(j.l1)) l1[i] = j.l1; }
    return o;
  });
  const llama = {}, ld = path.join(dir, 'llama', chain);
  const coinsHere = new Set([...fol.pools.flatMap((p) => [p.t0, p.t1]), FARM.base.cake, AERO.token]);
  if (fs.existsSync(ld)) for (const x of fs.readdirSync(ld)) if (coinsHere.has(x.slice(0, 42))) llama[x.slice(0, 42)] = readGz(path.join(ld, x)).pts;
  const opt = (f, d) => (fs.existsSync(path.join(dir, f)) ? jread(path.join(dir, f)) : d);
  const gas = {}, daily = { days: {} }, births = opt(`births-${chain}.json`, { at: {} }).at;
  for (const d of new Set(hours.map((t) => isoH(t).slice(0, 10)))) { const g = path.join(dir, 'gas', chain, d + '.json.gz'), y = path.join(dir, 'daily', chain, d + '.json.gz'); if (fs.existsSync(g)) Object.assign(gas, readGz(g)); if (fs.existsSync(y)) daily.days[Date.parse(d) / 1000] = readGz(y); }
  return { chain, hours, states, follow: fol.pools, left: fol.left, tokens: meta.tokens, gas, l1, daily, births, llama, farm: loadFarm(dir, chain, hours), alive: opt(`alive-${chain}.json`, null) };
}
// ladder: false gives the arrays from the hourly states alone (what the ladder's own planning starts from).
export function loadData(dir, chain, span, { ladder = true } = {}) {
  const raw = loadRaw(dir, chain, span); if (ladder) { raw.ladder = loadLadder(dir, { chain, hours: raw.hours, T: raw.hours.length }); if (!raw.ladder.reads.size) raw.ladder = null; }
  const D = build(raw); D.raw = raw; return D;
}
