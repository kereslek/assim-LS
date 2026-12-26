// The sample rule: from the swap samples alone, which pools were visibly alive at a moment. One rule, used twice: a pool is
// collected if it met the rule at any time, and a wallet may see it only from the first moment it met the rule. So the
// collection can hold nothing back that a wallet could have picked, and pools that died later stay in.
import { DAY } from './period.mjs';
import { SAMPLE } from './discover.mjs';
import { KNOWN, USDC, WETH, ZERO, coinKey } from './coins.mjs';

export const RULE = Object.freeze({ days: 7, minSamples: 3, minVolDay: 25_000 }); // seen in 3 samples of the last 7 days and about $25,000 a day traded
const BLOCK_S = { ethereum: 12, base: 2 };

// ETH's dollar price in each sample from the busiest WETH/USDC pool then, for sizing only.
export function usdHints(chain, samples, M) {
  const w = WETH[chain], u = USDC[chain], out = [];
  for (const s of samples) {
    let best = null;
    for (const [id, r] of Object.entries(s.pools)) {
      const p = M.pools[id]; if (!p?.t0 || !(r.sp > 0)) continue;
      const a = coinKey(chain, p.t0), b = coinKey(chain, p.t1);
      if (!((a === w && b === u) || (a === u && b === w))) continue;
      if (!best || r.n > best.n) { const P = r.sp * r.sp; best = { n: r.n, eth: a === w ? P * 1e12 : 1e12 / P }; }
    }
    out.push(best?.eth ?? out.at(-1) ?? null);
  }
  return out;
}
export const btcHint = (eth) => eth * 30; // only sizes a BTC-quoted pool's volume for the rule (a factor off by 1.5 is fine here)

// The dollars a sample saw traded in a pool: the side a known coin gives a price to.
export function sampleUsd(chain, p, r, eth, tokens) {
  const P = r.sp * r.sp; if (!(P > 0) || !(eth > 0)) return null;
  const usdOf = (t) => { const k = KNOWN[chain][t]; return !k ? null : k.kind === 'usd' ? 1 : k.kind === 'eth' ? eth : btcHint(eth); };
  const u1 = usdOf(p.t1), u0 = usdOf(p.t0);
  if (u1 != null) return ((r.in0 * P + r.in1) / 10 ** tokens[p.t1].d) * u1;
  if (u0 != null) return ((r.in1 / P + r.in0) / 10 ** tokens[p.t0].d) * u0;
  return null;
}

// Each pool's visible life: at every sample, was the rule met over the 7 days up to it? → per pool the list of sample
// times at which it was (in order), plus why pools were left out for good.
export function followed(chain, samples, M, { from, to, keepFrom = -Infinity, rule = RULE } = {}) {
  const left = {}, add = (k) => { left[k] = (left[k] || 0) + 1; };
  const eth = usdHints(chain, samples, M), per = new Map();
  const expect = (rule.days * 24) / SAMPLE.everyH[chain], cover = (SAMPLE.blocks * BLOCK_S[chain]) / (SAMPLE.everyH[chain] * 3600); // the share of time the samples watch
  samples.forEach((s, i) => { for (const [id, r] of Object.entries(s.pools)) { if (!per.has(id)) per.set(id, []); per.get(id).push([i, r]); } });
  const pools = [];
  for (const [id, rows] of per) {
    const p = M.pools[id];
    if (!p) { add('seen in fewer than 3 samples'); continue; }
    if (p.none) { add(p.none); continue; }
    if (p.hooks !== ZERO) { add('v4 pool with a hook'); continue; }
    if (p.fee >= 0x800000 || p.fee > 10000) { add('fee over 1% or dynamic'); continue; }
    if (!M.tokens[p.t0]?.d && M.tokens[p.t0]?.d !== 0) { add('coin unread'); continue; }
    if (!M.tokens[p.t1]?.d && M.tokens[p.t1]?.d !== 0) { add('coin unread'); continue; }
    if (!KNOWN[chain][p.t0] && !KNOWN[chain][p.t1]) { add('no dollar, ETH or BTC side'); continue; }
    const usd = rows.map(([i, r]) => [i, sampleUsd(chain, p, r, eth[i], M.tokens)]);
    const met = []; let lo = 0, sum = 0, j = 0;
    for (let i = 0; i < samples.length; i++) {
      while (j < usd.length && usd[j][0] <= i) { sum += usd[j][1] || 0; j++; }
      while (lo < j && samples[usd[lo][0]].t <= samples[i].t - rule.days * DAY) { sum -= usd[lo][1] || 0; lo++; }
      const span = Math.min(rule.days, (samples[i].t - samples[0].t) / DAY + SAMPLE.everyH[chain] / 24);
      if (j - lo >= rule.minSamples && sum / cover / span >= rule.minVolDay) met.push(samples[i].t);
    }
    if (!met.some((t) => t >= keepFrom)) { add('too small or too quiet at every moment'); continue; }
    pools.push({ id, ...p, met });
  }
  return { pools: pools.sort((a, b) => (a.id < b.id ? -1 : 1)), left, samples: samples.length, expect };
}
