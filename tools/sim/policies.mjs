// The rules a wallet is run by: one set of switches, so that wallets differ in known ways and the full run can say which
// switch mattered (README: the grid). Everything it knows comes from the View (up to the hour before) and from its own
// books as of the hour before.
import { rangeAround } from '../../lib/backtest.mjs';
import { ticksForLog } from '../../lib/v3math.mjs';
import { Features, SCORES, CLASS, perDay, gasUsdOf, wayIn } from './features.mjs';

export const DEFAULT = Object.freeze({
  classes: ['major'], rank: 'net', k: 1, full: false,     // which pools; ranked by; width = k × the scanner's range
  trigger: 'exit',                                         // exit | exit+12h | exit+24h | drift50 | cost | none
  n: 1, home: 'usdc', compound: true, maxShare: 0.2,       // how many pools at once; cash coin; own share of the liquidity at the price
  exitDecay: 0.25, exitDev: 0.05, exitDrain: 0.3,          // leave when fees fall below this share of what they were at entry; price off market; liquidity left
  better: 1.5, minHoldD: 3, reviewH: 24,                   // move when another pool scores this much better, after so many days, and the move pays
  payback: 14,                                             // a pool must be expected to earn back getting in and out within so many days (null: not asked)
  fine: false, farm: 'none', harvestH: 24,                              // farms (CAKE, AERO): none | sell (at every harvest, once a day and at each re-centring) | hold (kept to the end)
  reserve: 0.01, minScore: 0, minTvl: CLASS.minTvl, poolAgeD: CLASS.poolAgeD, pick: null, seed: 1,
});
// a small seeded hash → 0..1, for the random baselines
export function rnd(...xs) { let h = 2166136261; for (const c of xs.join('|')) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } h ^= h >>> 13; h = Math.imul(h, 0x5bd1e995); h ^= h >>> 15; return (h >>> 0) / 4294967296; }

export class Policy {
  constructor(o, feat = null) { this.o = { ...DEFAULT, ...o }; feat ||= new Features({ farm: this.o.farm !== 'none' }); this.w = this.o.full ? 3 : this.o.k < 0.75 ? 0 : this.o.k < 1.5 ? 1 : 2; this.feat = feat; this.st = new Map(); this.why = {}; this.start = null; this.log = []; }
  // fine: for pairs of like coins the range follows their own small moves, down to ±0.05%, instead of the scanner's ±1% floor
  range(f) { const o = this.o; if (o.full) return null; const like = o.fine && (f.cls === 'stable' || f.cls === 'peg'); return Math.max(0.0005, (like ? f.sigma * Math.sqrt(f.hold) : f.r) * o.k); }
  eligible(view, f, usd) {
    const o = this.o; if (!f) return false;
    if (!o.classes.includes(f.cls)) return false;
    if (!(f.age >= o.poolAgeD) || Math.abs(f.dev) > CLASS.offMarket) return false;
    if (f.p.v === 3 && !(f.tvl >= o.minTvl)) return false;
    const r = this.range(f), d = perDay(view, f, r, usd, f.w[this.w].f24);
    if (f.p.v === 4 && !(perDay(view, f, null, usd, f.w[3].f24).band >= o.minTvl)) return false; // v4 pools share one vault: the depth at the price stands in for holdings
    return d.own <= o.maxShare;
  }
  score(view, f, usd) { const o = this.o; return o.rank === 'random' ? rnd(o.seed, f.i, view.last) : SCORES[o.rank](view, f, f.w[this.w], this.range(f), usd); }
  net(view, f, usd) { const W = f.w[this.w], d = W.f7 ?? W.f24; return d == null ? 0 : perDay(view, f, this.range(f), usd, d).net ?? 0; } // dollars a day expected after costs
  ranked(view, usd, skip) {
    const out = [];
    for (let i = 0; i < view.N; i++) {
      if (skip.has(i)) continue;
      const f = this.feat.get(view, i); if (!this.eligible(view, f, usd)) continue;
      if (this.o.pick && !this.o.pick(view, f)) continue;
      const s = this.score(view, f, usd); if (s == null || !Number.isFinite(s) || s <= this.o.minScore) continue;
      if (this.o.payback != null && !(this.net(view, f, usd) * this.o.payback > 2 * wayIn(f, usd) + 2 * gasUsdOf(view, f.p))) continue;
      out.push({ i, f, s });
    }
    return out.sort((a, b) => b.s - a.s || a.i - b.i);
  }
  decide(view, me, h) {
    const o = this.o, q = view.last, acts = []; if (this.start == null) this.start = h;
    const no = me.refused || [], review = (h - this.start) % o.reviewH === 0 || no.some(([, t]) => t === h - 1), /* a pool refused the hour before: the next one is asked at once */ held = new Set(me.pos.map((x) => x.p)), leaving = new Set();
    for (const x of me.pos) {
      const f = this.feat.get(view, x.p), p = view.pools[x.p]; let s = this.st.get(x.id);
      if (!s) { s = { fee0: null, L0: null, out: 0 }; this.st.set(x.id, s); }
      const L = view.pool('L', x.p, q), tick = view.pool('ok', x.p, q) ? view.pool('tick', x.p, q) : null;
      const rate = (h2, h1) => { const n = view.feeHours(x.p, h2) - view.feeHours(x.p, h1); return n >= 0.8 * (h2 - h1) ? ((view.fees(this.w, x.p, h2) - view.fees(this.w, x.p, h1)) * 24) / n : null; }; // a day's fees; null when too little was read
      const fm = o.farm !== 'none' && x.staked ? view.farm(x.p, q) : null, ck = fm?.staked > 0 && fm.usd > 0 ? (fm.rate * 86400 * fm.usd) / fm.staked : 0, mute = x.staked && p.dex === 'aerodrome'; // the farm's day per unit of liquidity counts as income
      const inc = (d) => (mute ? ck : d == null ? null : d + ck), day = q >= 72 ? inc(rate(q, q - 72)) : null;
      if (s.L0 == null) { s.fee0 = q >= 168 ? inc(rate(q, q - 168)) : day; s.L0 = L; }
      const inside = tick == null || (tick >= x.lo && tick < x.hi);
      s.out = inside ? 0 : s.out + 1;
      // leaving for good
      if (o.exitDecay != null && x.opened <= q - 72 && day != null && s.fee0 != null && day < o.exitDecay * s.fee0) { acts.push({ do: 'close', id: x.id, why: 'fees dried up' }); leaving.add(x.id); continue; }
      if (o.exitDev != null && f && Math.abs(f.dev) > o.exitDev) { acts.push({ do: 'close', id: x.id, why: 'price off market' }); leaving.add(x.id); continue; }
      if (o.exitDrain != null && tick != null && inside && L < o.exitDrain * s.L0 && x.opened <= q - 6) { const m = f?.Lmed; if (m != null && m < o.exitDrain * s.L0) { acts.push({ do: 'close', id: x.id, why: 'liquidity left' }); leaving.add(x.id); continue; } }
      if (o.farm !== 'none' && !x.staked && view.farm(x.p, q)) acts.push({ do: 'stake', id: x.id }); // the farm pays (again): a week's payment comes some hours after the last one ran out
      if (o.farm === 'sell' && x.staked && (h - x.opened) % o.harvestH === 0) acts.push({ do: 'harvest', id: x.id, sell: true });
      if (x.full || o.trigger === 'none') continue;
      // re-centring
      const width = x.hi - x.lo, mid = (x.lo + x.hi) / 2, far = tick == null ? 0 : Math.abs(tick - mid) / (width / 2);
      const wait = { exit: 1, 'exit+12h': 12, 'exit+24h': 24, cost: 1 }[o.trigger];
      let go = o.trigger === 'drift50' ? far >= 0.5 : s.out >= wait;
      if (!go) continue;
      const r = f ? this.range(f) : x.r;
      if (o.trigger === 'cost') {
        // only when a week in the new range (or its expected life, if shorter) should earn more than getting there costs
        if (!f) { if (s.out >= 72) { acts.push({ do: 'close', id: x.id, why: 'cannot judge' }); leaving.add(x.id); } continue; }
        const e = perDay(view, f, r, x.usd, f.w[this.w].f7 ?? f.w[this.w].f24), life = Math.min(7, (r * r) / (f.sigma * f.sigma || 1e-9));
        const gain = (e.fees - ((365 * f.sigma ** 2) / 8 / (1 - Math.exp(-r / 2)) / 365) * x.usd) * life, cost = gasUsdOf(view, p) + 0.5 * x.usd * (f.fee + 0.0005);
        if (!(gain > cost)) { if (s.out >= 72) { acts.push({ do: 'close', id: x.id, why: 'not worth re-centring' }); leaving.add(x.id); } continue; }
      }
      if (tick != null && inside) { const nr = rangeAround(tick, r, p.spacing); if (nr.ta === x.lo && nr.tb === x.hi) continue; } // the same range again: nothing to do
      // the size limit holds for a new range too: after a jump the pool can be nearly empty at the new price
      if (f && perDay(view, f, r, x.usd, 0).own > 1.5 * o.maxShare) { acts.push({ do: 'close', id: x.id, why: 'too big for the pool now' }); leaving.add(x.id); continue; }
      acts.push({ do: 'rerange', id: x.id, r, compound: o.compound, why: 'rerange' });
      this.st.delete(x.id); // the new range starts its own memory
    }
    const farm = (i) => o.farm !== 'none' && !!view.farm(i, q); // staked only where the farm pays now
    for (const a of acts) { if (a.do !== 'harvest' && a.do !== 'stake') a.sell = o.farm === 'sell'; if (a.do === 'rerange') a.stake = farm(me.pos.find((x) => x.id === a.id).p); }
    if (!review) return acts;
    const staying = me.pos.filter((x) => !leaving.has(x.id)), total = me.value, slot = (total * (1 - o.reserve)) / o.n;
    const ranked = this.ranked(view, slot, no.length ? new Set([...held, ...no.map(([p]) => p)]) : held);
    this.log.push({ h, n: ranked.length, top: ranked.slice(0, 3).map((x) => [x.i, +x.s.toFixed(3)]) });
    // a clearly better pool: leave the weakest for it
    if (o.better != null && ranked.length) for (const x of staying) {
      if (q - x.opened < o.minHoldD * 24 || acts.some((a) => a.id === x.id)) continue;
      const f = this.feat.get(view, x.p), cur = f ? this.score(view, f, slot) : null, top = ranked[0];
      const pays = !top || o.payback == null || !f || (this.net(view, top.f, slot) - this.net(view, f, slot)) * o.payback > wayIn(f, slot) + wayIn(top.f, slot) + 2 * gasUsdOf(view, f.p);
      if (o.rank !== 'random' && top && pays && (cur == null || top.s > o.better * Math.max(cur, 0) + 1e-12)) { acts.push({ do: 'close', id: x.id, why: 'a better pool', sell: o.farm === 'sell' }); leaving.add(x.id); break; }
    }
    const open = o.n - me.pos.filter((x) => !leaving.has(x.id)).length;
    const pair = (i) => { const p = view.pools[i]; return Math.min(p.c0, p.c1) + '-' + Math.max(p.c0, p.c1); }, used = new Set(staying.filter((x) => !leaving.has(x.id)).map((x) => pair(x.p)));
    let left = Math.max(0, open);
    for (const c of ranked) {
      if (!left) break; if (used.has(pair(c.i))) continue; used.add(pair(c.i)); left--; // never two pools of the same pair
      acts.push({ do: 'open', pool: c.i, usd: slot, r: this.range(c.f), full: o.full, tag: c.s, stake: farm(c.i) });
    }
    return acts;
  }
}
export { ticksForLog };
