// Luck. Block bootstrap: whole runs of days are drawn again (5 at a time, so that calm and wild spells stay together), the
// same days for every wallet (they lived through the same market). And the reality check: with many wallets the best one
// looks good by chance alone, so its lead is compared with the best lead that chance gives when no wallet has any edge.
import { rnd } from './policies.mjs';

export const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); if (!s.length) return null; const i = (s.length - 1) * q, lo = Math.floor(i); return s[lo] + (s[Math.min(s.length - 1, lo + 1)] - s[lo]) * (i - lo); };
export const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
// hourly values [[h, value]] → the change of each whole day
export function daily(series) { const out = []; for (let i = 24; i < series.length; i += 24) out.push(series[i][1] - series[i - 24][1]); return out; }
export function draws(n, { block = 5, reps = 2000, seed = 1 } = {}) {
  return Array.from({ length: reps }, (_, r) => { const ix = []; for (let b = 0; ix.length < n; b++) { const s = Math.floor(rnd('bb', seed, r, b) * n); for (let j = 0; j < block && ix.length < n; j++) ix.push((s + j) % n); } return ix; });
}
export function range(days, D, { lo = 0.05, hi = 0.95 } = {}) { const t = D.map((ix) => ix.reduce((s, i) => s + days[i], 0)); return { lo: quantile(t, lo), hi: quantile(t, hi), pUp: t.filter((x) => x > 0).length / t.length }; }
// White's reality check. edges: each wallet's daily lead over the baseline as a share of its start money. → the best mean
// lead, and the share of draws in which pure chance (every wallet's own mean taken out) gives a best at least as good.
export function realityCheck(edges, D) {
  const m = edges.map(mean), best = Math.max(...m), n = edges[0].length; let ge = 0;
  for (const ix of D) { let b = -Infinity; edges.forEach((e, k) => { let s = 0; for (const i of ix) s += e[i]; b = Math.max(b, s / n - m[k]); }); if (b >= best) ge++; }
  return { best, which: m.indexOf(best), p: ge / D.length };
}
// How often each wallet comes first when the days are drawn again.
export function firstPlace(all, D) { const c = all.map(() => 0); for (const ix of D) { let b = -Infinity, w = 0; all.forEach((e, k) => { let s = 0; for (const i of ix) s += e[i]; if (s > b) { b = s; w = k; } }); c[w]++; } return c.map((x) => x / D.length); }
export function maxDrawdown(series) { let p = -Infinity, d = 0; for (const [, v] of series) { p = Math.max(p, v); d = Math.max(d, p > 0 ? 1 - v / p : 0); } return d; }
