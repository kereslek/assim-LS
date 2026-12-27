// The simulator: one wallet, hour by hour. At each hour: (1) prices move and fees accrue on what is held, (2) the policy
// looks at everything up to the hour before (view.mjs) and names its actions, (3) the actions are carried out at this
// hour's price and cost. Every dollar is booked under one of five heads and the books are checked each hour against the
// wallet counted afresh:
//   value = start + fees + price + divergence - gas - swaps   (+ rewards + their coin's own price moves - the cost of selling them)
//   fees        what the ranges were paid, at the market price of the hour they were earned
//   price       the market moving on what the wallet held: its cash and coins, and in a range the coins it put in
//   divergence  the range's coins now against the coins that were put in (the cost of being an LP, 0 or below at market)
//   gas, swaps  every transaction at that hour's gas price; each swap's fee, price impact and distance from the market
import { sqrtAtTick } from '../../lib/v3math.mjs';
import { amountsAt, rangeAround } from '../../lib/backtest.mjs';
import { MIN_TICK, MAX_TICK } from '../../lib/v3math.mjs';
import { accrue } from './fees.mjs';
import { View } from './view.mjs';
import { rewardGain } from './farm.mjs';

// Gas used per action, the median of real transactions (Ethereum and Base, Sept 2026: README). ERC-20 approvals 46,000.
export const GAS = Object.freeze({
  mint: { 3: 420_000, 4: 340_000, pcs: 480_000 }, close: { 3: 225_000, 4: 175_000, pcs: 285_000 },
  swap: 150_000, hop: 100_000, approve: 46_000,
  stake: 460_000, unstake: 290_000, harvest: 270_000, // farms: the range's NFT handed in, taken back (that pays out too), paid out alone
});
export const DUST = 1e-9;
export const feeAt = (D, p, h) => (p.dyn && D.dynFee[p.i * D.T + h] > 0 ? D.dynFee[p.i * D.T + h] : p.fee); // Slipstream sets its fee by the hour
const kindOfPool = (p) => (p.dex === 'pancakeswap' ? 'pcs' : p.v);

// A swap through one pool at its liquidity of that hour, held constant over the move (README: checked against the chain's
// own quoter). side 0: token0 in. Raw amounts. → raw out, or 0 when there is nothing to trade against.
// D.quoteFix: what the quoter said about swaps of an earlier pass ("pool:hour:side" → [raw amount, chain ÷ engine]); it is
// applied to the same swap in the next pass, in proportion to the size (check.mjs trades).
// A pool once found thin (more than 2% worse than its liquidity at the price promised) is taken to be as thin at the hours
// nobody asked about, until the next answer; those hours are asked too as soon as a wallet wants to trade there.
export function quotePool(D, p, h, side, amt) {
  const f = D.quoteFix?.get(`${p.i}:${h}:${side}`) || thin(D, p, h, side), o = quoteFlat(D, p, h, side, amt);
  return f ? o * answered(f, amt) : o;
}
// f: one answer [raw amount, chain ÷ engine] or several in order of amount. At an amount that was asked: the answer; between two:
// in between; under the smallest: less in proportion; over the largest: more, at most three times.
export function answered(f, amt) {
  if (!Array.isArray(f[0])) return f[1] ** Math.min(3, amt / f[0]);
  const i = f.findIndex((x) => x[0] >= amt); if (i < 0) return f.at(-1)[1] ** Math.min(3, amt / f.at(-1)[0]); const [b, y] = f[i];
  if (i === 0) return y ** (amt / b); const [a, x] = f[i - 1]; return Math.exp(Math.log(x) + ((Math.log(y) - Math.log(x)) * (amt - a)) / (b - a));
}
function thin(D, p, h, side) {
  if (!D.quoteFix || D.askFirst === false) return null; // askFirst: the quote rule, off for the runs without it (it came after the freeze)
  if (D.thinOf !== D.quoteFix) { D.thinOf = D.quoteFix; D.thin = new Map(); for (const [k, v] of D.quoteFix) { const [i, t, s] = k.split(':'), n = i + ':' + s; if (!D.thin.has(n)) D.thin.set(n, []); D.thin.get(n).push([Number(t), v]); } }
  const l = D.thin.get(p.i + ':' + side); if (!l) return null;
  let b = null; for (const x of l) if (!b || Math.abs(x[0] - h) < Math.abs(b[0] - h)) b = x;
  return (Array.isArray(b[1][0]) ? b[1] : [b[1]]).some((x) => x[1] < 0.98) ? b[1] : null;
}
export function quoteFlat(D, p, h, side, amt) {
  const k = p.i * D.T + h, L = D.L[k], s = D.sp[k];
  if (!D.ok[k] || !(L > 0) || !(amt > 0)) return 0;
  const x = amt * (1 - feeAt(D, p, h));
  return side === 1 ? x / (s * (s + x / L)) : (x * s * s) / (1 + (s * x) / L);
}
// The best way from coin a to coin b at hour h: one pool, or two through ETH or USDC. amt and out in whole coins.
// A pool that offers a coin better than the market by more than its fee and 0.3% is no route: arbitrage would have emptied that offer
// long before, so what it shows is not there to be had (found on the pilot's first run, where a deserted Base pool "sold"
// ETH 5-13% under the market to three wallets). When it is the only way out it may be used, but no swap ever comes out
// above the market.
export const ROUTE_OFF = 0.003;
export const ROUTE_SHARE = 0.1; // nor is a swap sent through a pool that holds less than ten times its size: its liquidity can end one tick away
export function offMarket(D, p, h) { const s = D.sp[p.i * D.T + h], u0 = D.usd[p.c0 * D.T + h], u1 = D.usd[p.c1 * D.T + h]; return Math.log((s * s * 10 ** (p.d0 - p.d1) * u1) / u0); }
// The price a range is counted at: the pool's own, but never more than 3% off the market. Now and then a drained pool ends an
// hour at an absurd price (one stood at the end of the price scale: a $1,000 wallet was "worth" 10^23 dollars for an hour). It
// got there because nobody's liquidity was in the way; ours would have been, and arbitrage would have traded with it at the
// market. Off the market a range always looks worth more than it is, so this can only lower a value.
export const MARK_OFF = 0.03;
export const REFUSED_H = 168; // a pool whose quote was refused is left alone for a week
export const MAX_LOSS = 0.03; // the most a move into a range may lose on its swaps, fee and price impact together
export function markSp(D, p, h) { const s = D.sp[p.i * D.T + h], d = offMarket(D, p, h); return Number.isFinite(d) && Math.abs(d) > MARK_OFF ? s * Math.exp((Math.sign(d) * MARK_OFF - d) / 2) : s; }
export function bestRoute(D, h, a, b, amt, { skip = null, via = [], anyPrice = false } = {}) {
  if (a === b) return { out: amt, hops: 0, path: [] };
  let best = { out: 0, hops: 0, path: [] };
  const leg = (x, y, q) => {
    let r = { out: 0, p: null };
    for (const p of D.pairPools.get(x < y ? `${x}-${y}` : `${y}-${x}`) || []) {
      if (skip && skip.has(p.i)) continue;
      const side = p.c0 === x ? 0 : 1; if (!anyPrice && !((side === 0 ? 1 : -1) * offMarket(D, p, h) <= feeAt(D, p, h) + ROUTE_OFF)) continue;
      if (!anyPrice && D.tvl[p.i * D.T + h] > 0 && q * D.usd[x * D.T + h] > ROUTE_SHARE * D.tvl[p.i * D.T + h]) continue;
      const o = quotePool(D, p, h, side, q * 10 ** (side === 0 ? p.d0 : p.d1)) / 10 ** (side === 0 ? p.d1 : p.d0);
      if (o > r.out) r = { out: o, p };
    }
    return r;
  };
  const one = leg(a, b, amt); if (one.p) best = { out: one.out, hops: 1, path: [one.p.i] };
  for (const m of new Set([D.eth, D.usdc, ...via])) {
    if (m === a || m === b) continue;
    const l1 = leg(a, m, amt); if (!(l1.out > 0)) continue;
    const l2 = leg(m, b, l1.out); if (l2.out > best.out) best = { out: l2.out, hops: 2, path: [l1.p.i, l2.p.i] };
  }
  if (!anyPrice && !(best.out > 0)) best = bestRoute(D, h, a, b, amt, { skip, via, anyPrice: true });
  if (!anyPrice) best.out = Math.min(best.out, (amt * D.usd[a * D.T + h]) / D.usd[b * D.T + h]);
  return best;
}
export function indexPairs(D) {
  D.pairPools = new Map();
  for (const p of D.pools) { if (p.c0 === p.c1) continue; const k = p.c0 < p.c1 ? `${p.c0}-${p.c1}` : `${p.c1}-${p.c0}`; if (!D.pairPools.has(k)) D.pairPools.set(k, []); D.pairPools.get(k).push(p); }
  return D;
}

export class Wallet {
  constructor(D, { id = 'w', start, home, h0, faults = {}, fix = null }) {
    Object.assign(this, { D, id, start, fix, // fix: per position, the factor that puts its fees inside what the chain's ticks prove (validate.mjs boundsCheck)
      home: home === 'eth' ? D.eth : D.usdc, faults });
    this.bal = new Map(); this.pos = []; this.nextId = 1; this.approved = new Set(); this.refused = new Map();
    this.led = { fees: 0, price: 0, div: 0, gas: 0, swap: 0, reward: 0, rewardPrice: 0, rewardSale: 0 };
    this.rew = new Map(); // farm coins paid out and kept, by coin; what is still waiting in a range is the range's own
    this.sold = new Map();
    this.series = []; this.trades = []; this.closed = []; this.notes = [];
    this.add(this.home, start / this.usd(this.home, h0));
    this.h = h0;
  }
  fixOf(q) { return this.fix?.get(this.id + '|' + q.key) ?? this.fix?.get(q.key) ?? this.fix?.get(q.id) ?? 1; } // by pool, edges and opening hour (the training runs), this wallet's own first: another may have left the same range at another hour, or by the range's number (the pilot)
  usd(c, h) { const u = this.D.usd[c * this.D.T + h]; return u > 0 ? u : 0; } // no price anywhere for a day: written off (noted)
  add(c, x) { const v = (this.bal.get(c) || 0) + x; if (v < -1e-7 * Math.abs(x) - 1e-9) throw new Error(`${this.id}: balance below zero`); this.bal.set(c, Math.max(0, v)); }
  amounts(q, h) { const p = this.D.pools[q.p], s = markSp(this.D, p, q.h); const [a, b] = amountsAt(q.L, q.sa, q.sb, s); return [a / 10 ** p.d0, b / 10 ** p.d1]; }
  posValue(q, h) { const p = this.D.pools[q.p], [a, b] = this.amounts(q, h); return a * this.usd(p.c0, h) + b * this.usd(p.c1, h); }
  // the wallet counted from scratch: coins, ranges and fees waiting, at the hour's market prices
  count(h) {
    let v = 0; for (const [c, x] of this.bal) v += x * this.usd(c, h);
    for (const [c, x] of this.rew) v += x * this.usd(c, h);
    for (const q of this.pos) { const p = this.D.pools[q.p]; v += this.posValue(q, h) + q.f0 * this.usd(p.c0, h) + q.f1 * this.usd(p.c1, h) + (q.due > 0 ? q.due * this.usd(q.rc, h) : 0); }
    return v;
  }
  booked() { const l = this.led; return this.start + l.fees + l.price + l.div - l.gas - l.swap + l.reward + l.rewardPrice - l.rewardSale; }
  check(h) {
    const a = this.count(h), b = this.booked();
    if (!(Math.abs(a - b) <= 1e-6 * Math.max(1, this.start))) throw new Error(`${this.id}: books off by ${(a - b).toFixed(6)} at hour ${h}`);
    return a;
  }

  // (1) the hour from h-1 to h
  step(h) {
    const D = this.D, l = this.led, F = this.faults;
    for (const [c, x] of this.bal) l.price += x * (this.usd(c, h) - this.usd(c, h - 1));
    for (const [c, x] of this.rew) l.rewardPrice += x * (this.usd(c, h) - this.usd(c, h - 1));
    for (const q of this.pos) {
      if (q.staked) { // the farm pays by time, at this hour's price of its coin
        const uk = this.usd(q.rc, h), c = rewardGain(D, q.p, h, q, F); l.rewardPrice += q.due * (uk - this.usd(q.rc, h - 1));
        if (c == null) q.rewGaps++; else { q.due += c; q.rewAll += c; q.rewUsd += c * uk; l.reward += c * uk; }
      }
      const p = D.pools[q.p], u0 = this.usd(p.c0, h), u1 = this.usd(p.c1, h), d0 = u0 - this.usd(p.c0, h - 1), d1 = u1 - this.usd(p.c1, h - 1);
      l.price += (q.f0 + q.e0) * d0 + (q.f1 + q.e1) * d1;
      const mute = q.staked && p.dex === 'aerodrome' && !F.bothPaid; // staked on Aerodrome: the swap fees go to the voters
      const g = mute ? (D.ok[q.p * D.T + h] ? [0, 0] : null) : accrue(D, q.p, h, q, { dilute: !F.noDilution, ...(F.feesOutOfRange ? { method: 'all' } : {}) });
      const got = F.feesOutOfRange && g && !mute ? [D.g0[q.p * D.T + h] * q.L, D.g1[q.p * D.T + h] * q.L] : g;
      if (got) {
        const fix = this.fixOf(q) * (this.stress?.wash?.(D.pools[q.p].id) ?? 1), a = (got[0] / 10 ** p.d0) * fix, b = (got[1] / 10 ** p.d1) * fix, v = a * u0 + b * u1;
        const bare = mute ? null : accrue(D, q.p, h, { lo: q.lo, hi: q.hi, L: 1 }, { dilute: false }); if (bare) { q.g0 += bare[0]; q.g1 += bare[1]; } // as estimated, before any correction
        q.f0 += a; q.f1 += b; q.feeUsd += v; l.fees += v; q.h = h;
      } else { q.gaps++; if (F.missingAsZero) q.h = h; }
      const div = this.posValue(q, h) - q.e0 * u0 - q.e1 * u1;
      l.div += div - q.div; q.div = div;
      const k = q.p * D.T + q.h; if (D.tick[k] >= q.lo && D.tick[k] < q.hi) q.inH++;
      q.hours++;
    }
    this.h = h;
  }

  // ---- costs ----
  payGas(units, txs, h) {
    if (this.faults.freeGas) return 0;
    const w = this.D.gasWei[h]; if (!(w > 0)) throw new Error('no gas price for this hour'); // never free because unread
    const l1 = this.D.chain === 'base' ? this.D.l1Wei[h] : 0;
    const usd = ((units * w + txs * (l1 > 0 ? l1 : 0)) / 1e18) * this.usd(this.D.eth, h);
    this.led.gas += usd;
    // paid from cash; a wallet with too little cash pays with the coin it holds most of
    let left = usd;
    const order = [this.home, ...[...this.bal.keys()].filter((c) => c !== this.home).sort((a, b) => this.bal.get(b) * this.usd(b, h) - this.bal.get(a) * this.usd(a, h))];
    for (const c of order) { const u = this.usd(c, h), have = (this.bal.get(c) || 0) * u; if (!(have > 0)) continue; const t = Math.min(left, have); this.add(c, -t / u); left -= t; if (left <= 1e-12) break; }
    if (left > 1e-9) { this.led.gas -= left; this.notes.push({ h, note: 'could not pay gas', usd: left }); }
    return usd;
  }
  swap(a, b, amt, h, why, { skip, via } = {}) {
    if (a === b || !(amt * this.usd(a, h) > 0.01)) return 0;
    const r = bestRoute(this.D, h, a, b, amt, { skip, via, anyPrice: !!this.faults.anyPrice }), quoted = r.out;
    if (this.stress?.slip) r.out *= 1 - this.stress.slip;
    if (!(r.out > 0)) { this.notes.push({ h, note: 'no way to sell', coin: this.D.coins[a].sym }); return 0; }
    const inV = amt * this.usd(a, h), outV = r.out * this.usd(b, h);
    this.add(a, -amt); this.add(b, r.out); this.led.swap += inV - outV;
    this.trades.push({ h, why, a, b, amt, out: r.out, inV, cost: inV - outV, lost: inV - quoted * this.usd(b, h), path: r.path });
    this.payGas(GAS.swap + (r.hops - 1) * GAS.hop + this.approvals([a], 'router'), 1, h);
    return r.out;
  }
  // Farm coins: paid out of a range, then kept or sold for cash. The sale's cost is booked apart from the other swaps.
  harvest(q, h, { sell = false, alone = true } = {}) {
    if (!q.staked) return;
    if (alone) this.payGas(GAS.harvest, 1, h);
    this.rew.set(q.rc, (this.rew.get(q.rc) || 0) + q.due); q.due = 0; if (sell) this.sellRewards(h);
  }
  sellRewards(h) {
    for (const [c, x] of this.rew) {
      if (!(x * this.usd(c, h) > 1) || c === this.home) continue; // under a dollar it waits
      const before = this.led.swap; this.add(c, x); this.rew.set(c, 0);
      if (!(this.swap(c, this.home, x, h, 'sell reward') > 0)) { this.add(c, -x); this.rew.set(c, x); continue; }
      const cost = this.led.swap - before; this.led.swap = before; this.led.rewardSale += cost; this.sold.set(c, (this.sold.get(c) || 0) + x);
    }
  }
  approvals(coins, who) { let g = 0; for (const c of coins) { const k = c + who; if (!this.approved.has(k)) { this.approved.add(k); g += GAS.approve; } } return g; }

  // ---- ranges ----
  // Puts up to `usd` worth of the purse coins (home cash, or the pair's own coins after a close) into a range of half-width r.
  open(pi, { r = null, full = false, usd, h, why = 'open', keep = 0, stake = false }) {
    const D = this.D, p = D.pools[pi], k = pi * D.T + h;
    if (!D.ok[k] || !(D.sp[k] > 0) || !(D.gasWei[h] > 0)) { this.notes.push({ h, note: 'not opened: pool or gas not read this hour' }); return null; }
    if (Math.abs(offMarket(D, p, h)) > MARK_OFF) { this.notes.push({ h, note: 'not opened: the pool is off the market now' }); return null; }
    const S = p.spacing, { ta, tb } = full ? { ta: Math.ceil(MIN_TICK / S) * S, tb: Math.floor(MAX_TICK / S) * S } : rangeAround(D.tick[k], r, S);
    const sa = sqrtAtTick(ta), sb = sqrtAtTick(tb), s = D.sp[k], u0 = this.usd(p.c0, h), u1 = this.usd(p.c1, h);
    if (!(u0 > 0) || !(u1 > 0)) { this.notes.push({ h, note: 'not opened: a coin has no price' }); return null; }
    const [r0, r1] = amountsAt(1, sa, sb, s), n0 = r0 / 10 ** p.d0, n1 = r1 / 10 ** p.d1; // coins per unit of liquidity
    const share0 = (n0 * u0) / (n0 * u0 + n1 * u1), spent = this.led.swap + this.led.gas, first = this.pos.length;
    // 1. cash to the pair's coins, in the proportion the range needs
    const purse = new Map([[p.c0, 0], [p.c1, 0]]);
    let budget = Math.max(0, Math.min(usd, this.count(h)) - keep);
    for (const c of [p.c0, p.c1]) if (c !== this.home || why !== 'open') { const v = Math.min((this.bal.get(c) || 0) * (this.usd(c, h)), budget); purse.set(c, v / this.usd(c, h)); budget -= v; }
    if (budget > 0.01) {
      const cash = Math.min(budget, Math.max(0, (this.bal.get(this.home) || 0) - (purse.get(this.home) || 0)) * this.usd(this.home, h));
      const have0 = purse.get(p.c0) * u0, tot = cash + have0 + purse.get(p.c1) * u1, to0 = Math.min(cash, Math.max(0, share0 * tot - have0)), uh = this.usd(this.home, h);
      for (const [c, v] of [[p.c0, to0], [p.c1, cash - to0]]) { if (!(v > 0.01)) continue; if (c === this.home) { purse.set(c, purse.get(c) + v / uh); continue; } purse.set(c, purse.get(c) + this.swap(this.home, c, Math.min(v / uh, (this.bal.get(this.home) || 0) - (purse.get(this.home) || 0)), h, why, { via: [p.c0, p.c1] })); } // the first swap's gas may have come out of the same cash
    }
    // 2. what is left over on one side, swapped so that both coins run out together (bisection over the amount)
    for (const c of [p.c0, p.c1]) purse.set(c, Math.min(purse.get(c), this.bal.get(c) || 0));
    const need = (a0, a1) => (n0 > 0 && n1 > 0 ? a0 / n0 - a1 / n1 : n0 > 0 ? -a1 : a0); // > 0: too much token0
    const a0 = purse.get(p.c0), a1 = purse.get(p.c1), from = need(a0, a1) > 0 ? 0 : 1, [cf, ct] = from === 0 ? [p.c0, p.c1] : [p.c1, p.c0], have = from === 0 ? a0 : a1;
    let lo = 0, hi = have;
    for (let i = 0; i < 40; i++) { const x = (lo + hi) / 2, o = bestRoute(D, h, cf, ct, x).out, d = from === 0 ? need(a0 - x, a1 + o) : -need(a0 + o, a1 - x); if (d > 0) lo = x; else hi = x; }
    if (lo * this.usd(cf, h) > 0.005 * (a0 * u0 + a1 * u1)) { const o = this.swap(cf, ct, lo, h, why); if (o > 0) { purse.set(cf, have - lo); purse.set(ct, purse.get(ct) + o); } }
    this.payGas(GAS.mint[kindOfPool(p)] + this.approvals([p.c0, p.c1], 'pm' + kindOfPool(p)), 1, h);
    for (const c of [p.c0, p.c1]) purse.set(c, Math.min(purse.get(c), this.bal.get(c) || 0));
    const L = Math.min(n0 > 0 ? purse.get(p.c0) / n0 : Infinity, n1 > 0 ? purse.get(p.c1) / n1 : Infinity) * (1 - 1e-12);
    if (!(L > 0) || !Number.isFinite(L)) { this.notes.push({ h, note: 'not opened: a coin could not be bought' }); return null; }
    const e0 = L * n0, e1 = L * n1; this.add(p.c0, -e0); this.add(p.c1, -e1);
    const q = { id: this.nextId++, key: `${p.id}:${ta}:${tb}:${h + Math.round(D.hours[0] / 3600)}`, p: pi, lo: ta, hi: tb, sa, sb, L, r, full, e0, e1, f0: 0, f1: 0, div: 0, h, opened: h, hours: 0, inH: 0, gaps: 0, feeUsd: 0, g0: 0, g1: 0, staked: false, rc: -1, due: 0, rewAll: 0, rewUsd: 0, rewGaps: 0, usd0: e0 * u0 + e1 * u1, entryCost: this.led.swap + this.led.gas - spent };
    q.div = this.posValue(q, h) - e0 * u0 - e1 * u1; this.led.div += q.div; // 0 up to rounding
    this.pos.push(q); if (stake) this.stake(q, h);
    return q;
  }
  stake(q, h) { const c = this.D.farm?.coin[q.p] ?? -1; if (q.staked || c < 0 || !(this.D.farm.rate[q.p * this.D.T + h] > 0)) return; /* over, or the gauge was killed */ q.staked = true; q.rc = c; q.stakedAt = h; q.feeAtStake = q.feeUsd; this.payGas(GAS.stake + this.approvals(['nft'], 'farm'), 1, h); }
  close(q, h, why = 'close', { sell = false } = {}) {
    const D = this.D, p = D.pools[q.p], k = q.p * D.T + h;
    if (!D.ok[k] || !(D.gasWei[h] > 0)) { this.notes.push({ h, note: 'not closed: pool or gas not read this hour' }); return false; }
    if (q.staked) { this.payGas(GAS.unstake, 1, h); this.harvest(q, h, { sell: false, alone: false }); }
    const [a, b] = this.amounts(q, h), F = this.faults;
    const out = [p.c0, a + q.f0 * (F.feesTwice ? 2 : 1), p.c1, b + q.f1 * (F.feesTwice ? 2 : 1)];
    this.pos.splice(this.pos.indexOf(q), 1);
    this.add(out[0], out[1]); this.add(out[2], out[3]); // the divergence so far stays in the books: it is real now
    this.closed.push({ id: q.id, p: q.p, opened: q.opened, closed: h, why, lo: q.lo, hi: q.hi, usd0: q.usd0, feeUsd: q.feeUsd, div: q.div, inH: q.inH, hours: q.hours, gaps: q.gaps, L: q.L, g0: q.g0, g1: q.g1, key: q.key, fix: this.fixOf(q), staked: q.staked, stakedAt: q.stakedAt, feeAtStake: q.feeAtStake, rc: q.rc, rewAll: q.rewAll, rewUsd: q.rewUsd, rewGaps: q.rewGaps, ...(q.seg ? { seg: q.seg } : {}), end: this.D.sp[k] });
    this.payGas(GAS.close[kindOfPool(p)], 1, h);
    if (sell) this.sellRewards(h);
    return true;
  }
  // Any bot asks for a quote before it sends: a move into a range whose swaps would lose more than MAX_LOSS of what is swapped is
  // not made (leaving for good still sells, at whatever is paid). The swaps not made are kept, so that the chain is asked about them.
  careful(h, move, pool = null) {
    if (this.D.askFirst === false) return move();
    const c = { bal: new Map(this.bal), rew: new Map(this.rew), sold: new Map(this.sold), approved: new Set(this.approved), led: { ...this.led }, pos: this.pos.map((q) => [q, { ...q }]), n: [this.nextId, this.trades.length, this.closed.length, this.notes.length] };
    const done = move(), t = this.trades.slice(c.n[1]), v = t.reduce((s, x) => s + x.inV, 0), lost = t.reduce((s, x) => s + x.lost, 0);
    if (!(lost > MAX_LOSS * v) || !(v > 0.02 * this.count(h)) || this.faults.anyPrice) return done;
    this.bal = c.bal; this.rew = c.rew; this.sold = c.sold; this.approved = c.approved; this.led = c.led; this.pos = c.pos.map(([q, was]) => Object.assign(q, was)); this.nextId = c.n[0]; this.trades.length = c.n[1]; this.closed.length = c.n[2]; this.notes.length = c.n[3];
    this.notes.push({ h, note: 'not moved: the swaps would have lost ' + ((100 * lost) / v).toFixed(1) + '%', swaps: t }); if (pool != null) this.refused.set(pool, h); return null;
  }
  // everything in the wallet that is not cash (or in `keepCoins`) is sold for cash
  // (its balance as it is by then: an earlier sale's gas may have been paid in this coin)
  toCash(h, why, via = []) { for (const c of [...this.bal.keys()]) { const x = this.bal.get(c); if (c !== this.home && x * this.usd(c, h) > 5) this.swap(c, this.home, x, h, why, { via }); } }
  record(h) { const v = this.check(h); this.series.push([h, v, this.led.fees, this.led.price, this.led.div, this.led.gas, this.led.swap, this.led.reward, this.led.rewardPrice, this.led.rewardSale]); return v; }

  // what a policy is told about its own wallet: as it stood at the end of the hour before
  snapshot(h) {
    const cash = (this.bal.get(this.home) || 0) * this.usd(this.home, h);
    for (const [p, t] of this.refused) if (h - t >= REFUSED_H) this.refused.delete(p);
    return Object.freeze({ h, value: this.count(h), cash, refused: Object.freeze([...this.refused]), home: this.home, other: [...this.bal].filter(([c]) => c !== this.home).reduce((s, [c, x]) => s + x * this.usd(c, h), 0),
      pos: this.pos.map((q) => Object.freeze({ id: q.id, p: q.p, lo: q.lo, hi: q.hi, r: q.r, full: q.full, opened: q.opened, usd: this.posValue(q, h), feeUsd: q.feeUsd, L: q.L, tag: q.tag, staked: q.staked, due: q.due > 0 ? q.due * this.usd(q.rc, h) : 0 })) });
  }
}

// One hour of one wallet: what it holds moves, then its policy decides on the hour before, then the actions are carried out.
// stress (stress.mjs) can refuse, delay or worsen what the wallet does; none by default.
export function hour(w, policy, v, me, h) {
  const D = w.D; w.step(h); v.setClock(h);
  let acts = policy.decide(v, me, h) || []; if (w.stress) acts = w.stress.filter(w, acts, h);
  for (const a of acts) {
    const q = a.id != null ? w.pos.find((x) => x.id === a.id) : null;
    if (a.do === 'close' && q) { const p = D.pools[q.p]; if (w.close(q, h, a.why, { sell: a.sell })) w.toCash(h, a.why || 'close', [p.c0, p.c1]); }
    else if (a.do === 'rerange' && q) {
      w.careful(h, () => {
      const p = D.pools[q.p], worth = w.posValue(q, h) + (a.compound === false ? 0 : q.f0 * w.usd(p.c0, h) + q.f1 * w.usd(p.c1, h)), fees = [q.f0, q.f1], tag = q.tag;
      if (!w.close(q, h, a.why || 'rerange', { sell: a.sell })) return;
      if (a.compound === false) { for (const [c, x] of [[p.c0, fees[0]], [p.c1, fees[1]]]) w.swap(c, w.home, Math.min(x, w.bal.get(c) || 0), h, 'fees to cash'); }
      const n = w.open(q.p, { r: a.r, usd: worth, h, why: 'rerange', stake: a.stake }); if (n) n.tag = tag;
      else w.toCash(h, 'rerange failed');
      });
    } else if (a.do === 'stake' && q) w.stake(q, h);
    else if (a.do === 'harvest' && q) w.harvest(q, h, { sell: a.sell });
    else if (a.do === 'open') w.careful(h, () => { const n = w.open(a.pool, { r: a.r, full: a.full, usd: a.usd, h, stake: a.stake }); if (n) n.tag = a.tag; }, a.pool);
  }
  w.record(h);
  return w.snapshot(h);
}
// One wallet over [h0, h1]. policy.decide(view, me, h) → [{ do: 'open', pool, usd, r | full } | { do: 'close', id } | { do: 'rerange', id, r }].
export function simulate(D, { id, start, home = 'usdc', policy, h0, h1, faults = {}, view = null, fix = null, stress = null }) {
  if (!D.pairPools) indexPairs(D);
  const w = new Wallet(D, { id, start, home, h0, faults, fix }), v = view || new View(D, h0); w.stress = stress;
  w.record(h0);
  let me = w.snapshot(h0);
  for (let h = h0 + 1; h <= h1; h++) me = hour(w, policy, v, me, h);
  return w;
}
