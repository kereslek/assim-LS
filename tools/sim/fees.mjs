// What a range earned between two hourly reads. The pool's own fee counters say exactly what one unit of liquidity earned
// if it was at the price the whole time; the only unknown is how much of the hour the price spent inside the range.
//   both ends deep inside: all of it. Near an edge or crossing it: the expected share of a random path that starts and
//   ends where the price did (a Brownian bridge with the pool's own recent hourly volatility), so a price that leaves and
//   comes back within the hour is allowed for in both directions. 'ends' is the plain version (a straight line between the
//   two reads), kept to measure what the bridge adds (validate.mjs).
export const LN_TICK = Math.log(1.0001);
// the price as a tick with its fraction: a range one tick wide holds the price or not by where in the tick it stands
export const fineTick = (D, k) => (D.sp[k] > 0 ? (2 * Math.log(D.sp[k])) / LN_TICK : D.tick[k]);

export function lineShare(a, b, lo, hi) {
  if (a === b) return a >= lo && a < hi ? 1 : 0;
  const x = Math.min(a, b), y = Math.max(a, b), l = Math.max(x, lo), r = Math.min(y, hi);
  return r > l ? (r - l) / (y - x) : 0;
}
// the normal distribution's cumulative function (Abramowitz-Stegun 7.1.26, error under 2e-7)
export function cdf(z) {
  if (z > 8) return 1; if (z < -8) return 0;
  const x = Math.abs(z) / Math.SQRT2, t = 1 / (1 + 0.3275911 * x);
  const e = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + e) / 2 : (1 - e) / 2;
}
const U = [0.0198550718, 0.1016667613, 0.2372337950, 0.4082826788, 0.5917173212, 0.7627662050, 0.8983332387, 0.9801449282]; // 8-point Gauss-Legendre on 0..1
const W = [0.0506142681, 0.1111905172, 0.1568533229, 0.1813418917, 0.1813418917, 0.1568533229, 0.1111905172, 0.0506142681];
export function bridgeShare(a, b, lo, hi, s) {
  if (!(s > 0)) return lineShare(a, b, lo, hi);
  const m = 6 * s;
  if (Math.min(a, b) - lo > m && hi - Math.max(a, b) > m) return 1;
  if (Math.max(a, b) + m < lo || Math.min(a, b) - m > hi) return 0;
  let o = 0;
  for (let i = 0; i < 8; i++) { const c = a + (b - a) * U[i], sd = s * Math.sqrt(U[i] * (1 - U[i])); o += W[i] * (cdf((hi - c) / sd) - cdf((lo - c) / sd)); }
  return Math.min(1, Math.max(0, o));
}

// The pool's hourly volatility in ticks over the day up to hour h (the hour itself included: this is accounting, not a decision).
export function hourTicks(D, p, h, back = 24) {
  const o = p * D.T, a = Math.max(0, h - back), n = D.cumN[o + h] - D.cumN[o + a];
  return n > 0 ? Math.sqrt(Math.max(0, D.cumR2[o + h] - D.cumR2[o + a]) / n) / LN_TICK : 0;
}

// The zones of an hour (ladder.mjs), packed: per pool and hour up to 8 rungs and the growth in the 9 zones around them.
export const RUNGS = 8, ZONES = 9, FAR = 887272; // FAR: the ticks of a full range end at or just inside it
// The hour's growth of one unit of liquidity over [lo, hi). A zone wholly inside counts in full and one wholly outside not
// at all, both exactly; only a zone the range cuts through is shared out, by the expected path there or, when the path was
// a spike nobody could expect, by its length. The two open-ended outermost zones count only when the price could be expected
// there, for a full range too: out where hardly anybody has liquidity the counter runs up on a trickle of fees, and a full range
// standing there would have thinned it to nothing (found by replaying the best ranges of the first training pass: one full
// range was booked eighty times its real fees).
export function inZones(D, k, a, b, lo, hi, s) {
  const n = D.zn[k], o = [0, 0];
  for (let i = 0; i <= n; i++) {
    const x0 = D.zg0[k * ZONES + i], x1 = D.zg1[k * ZONES + i]; if (!(x0 > 0) && !(x1 > 0)) continue;
    const za = i === 0 ? -FAR : D.zt[k * RUNGS + i - 1], zb = i === n ? FAR : D.zt[k * RUNGS + i], l = Math.max(lo, za), r = Math.min(hi, zb);
    if (r <= l) continue;
    const whole = (lo <= za || (i === 0 && lo < -880000)) && (hi >= zb || (i === n && hi > 880000)), outer = i === 0 || i === n; let f = 1;
    if (outer || !whole) {
      const pz = bridgeShare(a, b, za, zb, s);
      f = whole ? (pz > 0.02 ? 1 : 0) : pz > 0.02 ? Math.min(1, bridgeShare(a, b, l, r, s) / pz) : i === 0 || i === n ? 0 : (r - l) / (zb - za);
    }
    o[0] += x0 * f; o[1] += x1 * f;
  }
  return o;
}

// Raw fees [token0, token1] a position of liquidity L over [lo, hi) earned between the last read and hour h; null when
// hour h was not read (the next read then covers both hours: nothing is lost and nothing is made up).
// Its own liquidity dilutes the fees it is paid: the pool's liquidity then was the smaller of the two reads.
// method: 'zones' (the default, wherever the hour's zones were read), 'bridge' (the global counter and the expected path),
// 'ends' (the global counter and a straight line). Without zones the bridge is scaled by what the last day's zones showed.
export function accrue(D, p, h, { lo, hi, L }, { method = 'zones', dilute = true } = {}) {
  const k = p * D.T + h;
  if (!D.ok[k] || D.prev[k] < 0) return null;
  const kq = p * D.T + D.prev[k], a = fineTick(D, kq), b = fineTick(D, k), Lp = Math.min(D.L[kq], D.L[k]), dil = dilute ? Lp / (Lp + L) : 1; // no other liquidity seen: nothing is claimed
  if (method === 'ends') { const f = lineShare(a, b, lo, hi); return [D.g0[k] * L * f * dil, D.g1[k] * L * f * dil]; }
  const s = hourTicks(D, p, h) * Math.sqrt(h - D.prev[k]);
  if (method === 'zones' && D.zones?.[k]) { const g = inZones(D, k, a, b, lo, hi, s); return [g[0] * L * dil, g[1] * L * dil]; }
  const f = bridgeShare(a, b, lo, hi, s) * (method === 'zones' && D.zones ? nearShare(D, p, h) : 1);
  return [D.g0[k] * L * f * dil, D.g1[k] * L * f * dil];
}
// The share of the last two weeks' growth that fell inside twice the scanner's range; with no zone read in that time, nothing
// is claimed: the counter alone is not proof.
export function nearShare(D, p, h) { const o = p * D.T, a = Math.max(0, h - 336), all = D.cumZ[o + h] - D.cumZ[o + a]; return all > 0 ? Math.min(1, (D.cumIn[2][o + h] - D.cumIn[2][o + a]) / all) : 0; }
