// What a wallet may know. A policy never touches the data: it gets a View, whose clock stands at hour `now` and which
// throws on any read at or after it. The arrays are private, so there is no way around the check. A decision at hour h
// therefore rests on reads up to h-1, and is carried out at hour h's price: the bot always acts an hour late.
export class LookAhead extends Error { constructor(h, now) { super(`look-ahead: hour ${h} read while the clock stands at ${now}`); this.name = 'LookAhead'; } }

const FIELDS = ['sp', 'tick', 'L', 'ok', 'seen', 'tvl', 'cumFee', 'cumR2', 'cumN'];
export class View {
  #D; #now;
  constructor(D, now = 0) {
    this.#D = D; this.#now = now;
    this.chain = D.chain; this.N = D.N; this.pools = Object.freeze(D.pools.map((p) => Object.freeze({ ...p }))); this.coins = Object.freeze(D.coins.map((c) => Object.freeze({ ...c })));
    this.usdc = D.usdc; this.eth = D.eth;
  }
  get now() { return this.#now; }
  get last() { return this.#now - 1; } // the newest hour that may be read
  setClock(h) { if (h < this.#now) throw new Error('the clock never runs back'); this.#now = h; }
  #check(h) { if (!Number.isInteger(h)) throw new Error('bad hour'); if (h >= this.#now) throw new LookAhead(h, this.#now); return h >= 0; }
  pool(field, p, h) { if (!FIELDS.includes(field)) throw new Error('no such field: ' + field); return this.#check(h) ? this.#D[field][p * this.#D.T + h] : NaN; }
  // fee growth in dollars per unit of liquidity up to hour h, for the scanner's range at half, once, twice its width (w 0, 1, 2)
  // or the full range (w 3), and the hours it rests on. Without zones (tests) the global counter stands in.
  fees(w, p, h) { if (!this.#check(h)) return 0; const D = this.#D, k = p * D.T + h; return D.cumIn ? D.cumIn[w][k] : D.cumFee[k]; }
  feeHours(p, h) { if (!this.#check(h)) return 0; const D = this.#D, k = p * D.T + h; return D.cumZn ? D.cumZn[k] : D.cumN[k]; }
  // a farm as it stood at hour h: coins a second to the whole pool, its staked liquidity at the price, the coin's price; null: none
  farm(p, h) { if (!this.#check(h)) return null; const D = this.#D, k = p * D.T + h; return D.farm && D.farm.coin[p] >= 0 && D.farm.rate[k] > 0 ? { rate: D.farm.rate[k], staked: D.farm.staked[k], usd: D.usd[D.farm.coin[p] * D.T + h] } : null; }
  fee(p, h) { const D = this.#D; return this.#check(h) && D.pools[p].dyn && D.dynFee[p * D.T + h] > 0 ? D.dynFee[p * D.T + h] : D.pools[p].fee; } // the pool's fee then (Slipstream's moves)
  usd(c, h) { return this.#check(h) ? this.#D.usd[c * this.#D.T + h] : NaN; }
  usdSrc(c, h) { return this.#check(h) ? this.#D.src[c * this.#D.T + h] : 0; }
  fdv(c, h) { return this.#check(h) ? this.#D.fdv[c * this.#D.T + h] : NaN; }
  gasWei(h) { return this.#check(h) ? this.#D.gasWei[h] : NaN; }
  l1Wei(h) { return this.#check(h) ? this.#D.l1Wei[h] : NaN; }
  time(h) { return this.#check(h) ? this.#D.hours[h] : NaN; }
  // ages in days as they stood at hour h (null: not old enough to tell)
  poolAge(p, h) { this.#check(h); const D = this.#D, f = D.firstH[p]; if (h < f) return null; return D.poolAge0[p] != null ? D.poolAge0[p] + h / 24 : (h - f) / 24; }
  coinAge(c, h) { this.#check(h); const D = this.#D, f = D.coinFirstH[c]; if (h < f) return null; return D.coinAge0[c] != null ? D.coinAge0[c] + h / 24 : (h - f) / 24; }
}
