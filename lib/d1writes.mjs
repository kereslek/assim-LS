// The archive's figures at a pass's prices, checked against history.json's (26 Dec 2026; scripts/d1.mjs verify, lib/d1.mjs
// compareDays; docs/DATA.md "D1 archive"). A day with no candle close within 3 days (GeckoTerminal's candles end about half a year
// back) is valued at the prices of the pass that wrote it, and history.json values it again at every pass: D1 ÷ history is then one
// number for everything ONE sync wrote of a pool: the token's price at that sync ÷ its price now.
// The check before took a row's first writing (written_at) for the moment all of it was valued. It is not: a field that a better
// source fills or replaces later (a counters' day or a balance read from the archive node weeks after the row was made, its fees and
// its TVL by different passes) is valued at that later sync and the rest of the row stays as it was. D1 keeps the last such moment
// (revised_at) and how many there were (revisions), so each figure's sync is one of a few:
//   revisions 0: written_at; 1: written_at or revised_at; more: those two, or any sync of the pool between them
// and every figure must fit ONE of its possible syncs, all the figures of a sync one ratio within TOL (4-digit rounding of both sides
// included). A figure that fits none of them is a fault. All of a pool's days are judged together (the job reads them all), so a
// sync's ratio rests on every figure it can have written, not on the few days the sample drew.
// A sync whose ratio only one day shows has nothing to agree with: the token's own market price then and now decides (expect, within
// PRICE_TOL), and without one it is counted as unconfirmed, never as fine.
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
export const TOL = 3e-3, CORE = 2e-3, PRICE_TOL = 0.1;

// The span [lowest, highest] of the most of these ratios that lie within CORE of each other: two figures of one sync, 4 digits a
// side, are never further apart, so a sync's own figures are all in it.
function shared(qs) {
  const s = [...qs].sort((a, b) => a - b);
  let best = [0, 0];
  for (let i = 0, j = 0; j < s.length; j++) { while (s[j] / s[i] - 1 > CORE) i++; if (j - i > best[1] - best[0]) best = [i, j]; }
  return [s[best[0]], s[best[1]]];
}
// Whether a ratio belongs to a sync's span: with it, still all within TOL of each other. The span stays as it was found: a figure of
// another sync at nearly the same price must not stretch it past its own.
const fits = ([lo, hi], q) => Math.max(hi, q) / Math.min(lo, q) - 1 <= TOL;

// One pool: figs [{ id, day, q (D1 ÷ history), w (written_at), r (revised_at), n (revisions) }], syncs: every written_at and revised_at of
// its rows; expect(sync) → the token's price then ÷ now, or null.
// A sync's ratio is certain when figures only it can have written show it. Where none does (every figure it may have written could be
// another open sync's too), the ratio most of them share stands for it, but it proves nothing against a figure that differs: the
// market's price decides there too.
// → { bad: Map(id → how far from the nearest ratio it could have, |÷ − 1|), alone: Set(id) (unconfirmed), later: figures valued at a
// sync after their row's first writing, syncs: how many }
export function judgeWrites(figs, { syncs = [], expect = () => null } = {}) {
  const T = [...new Set([...syncs, ...figs.flatMap((f) => [f.w, f.r])].filter(isNum))].sort((a, b) => a - b);
  const possible = (f) => (!(f.n > 0) || !isNum(f.r) ? [f.w] : f.n === 1 ? [...new Set([f.w, f.r])] : T.filter((t) => t >= f.w && t <= f.r));
  const rho = new Map(), guess = new Set(), at = new Map(), bad = new Map(), alone = new Set(), days = new Map(), off = (q, x) => Math.abs(q / x - 1);
  // the market's word on a figure one of these syncs wrote: it is one of theirs, none of theirs, or not known for all of them
  const market = (f, ts) => { const e = ts.map((t) => expect(t)); if (e.some((x) => x > 0 && off(f.q, x) <= PRICE_TOL)) return; if (e.every((x) => x > 0)) bad.set(f.id, Math.min(...e.map((x) => off(f.q, x)))); else alone.add(f.id); };
  let left = figs.map((f) => ({ ...f, c: possible(f) }));
  for (const f of left) if (!(f.q > 0) || !f.c.length) bad.set(f.id, Infinity);
  left = left.filter((f) => !bad.has(f.id));
  while (left.length) {
    // the sync that alone can have written the most figures still open; with none, the one that may have written the most
    const by = (only) => { const m = new Map(); for (const f of left) { const o = f.c.filter((t) => !rho.has(t)); if (!only || o.length === 1) for (const t of o) m.set(t, [...(m.get(t) || []), f.q]); } return m; };
    const only = by(true), [t, qs] = [...(only.size ? only : by(false))].sort((a, b) => b[1].length - a[1].length || b[0] - a[0])[0];
    rho.set(t, shared(qs));
    // certain only while every other sync these figures could be of is certain too
    if (!only.size || left.some((f) => f.c.includes(t) && f.c.every((x) => rho.has(x)) && f.c.some((x) => guess.has(x)))) guess.add(t);
    left = left.filter((f) => {
      const far = (x) => Math.abs(Math.log(f.q / rho.get(x)[0])), hit = f.c.filter((x) => rho.has(x) && fits(rho.get(x), f.q)).sort((a, b) => far(a) - far(b))[0];
      if (hit != null) { at.set(f.id, hit); days.set(hit, new Set([...(days.get(hit) || []), f.day])); return false; }
      if (!f.c.every((x) => rho.has(x))) return true;
      if (f.c.some((x) => guess.has(x))) market(f, f.c); else bad.set(f.id, Math.min(...f.c.map((x) => off(f.q, rho.get(x)[0]))));
      return false;
    });
  }
  let later = 0;
  for (const f of figs) {
    const t = at.get(f.id);
    if (t == null) continue;
    if (t !== f.w) later++;
    if (days.get(t).size === 1) market(f, possible(f)); // any sync that may have written it, not only the one it was put to
  }
  return { bad, alone, later, syncs: rho.size };
}

// A token's market USD at a moment (seconds) from D1's raw_price_day rows [{ day_utc, res, pts: '[[seconds into the day, USD], …]' }]:
// the hourly points before the daily ones, the nearest within 3 hours (36 for a daily point); null without one.
export function pricePath(rows) {
  const by = { h: [], d: [] };
  for (const { day_utc, res, pts } of rows || []) {
    let l = null; try { l = JSON.parse(pts); } catch { l = null; }
    const d = Date.parse(`${day_utc}T00:00:00Z`) / 1000;
    if (by[res] && Array.isArray(l) && isNum(d)) for (const p of l) if (Array.isArray(p) && isNum(p[0]) && p[1] > 0) by[res].push([d + p[0], p[1]]);
  }
  return (t) => {
    for (const [k, within] of [['h', 3 * 3600], ['d', 36 * 3600]]) {
      const p = by[k].reduce((b, x) => (!b || Math.abs(x[0] - t) < Math.abs(b[0] - t) ? x : b), null);
      if (p && Math.abs(p[0] - t) <= within) return p[1];
    }
    return null;
  };
}
