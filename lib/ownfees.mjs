// What a position of the ticket would really have earned over a window (the owner's yes to correcting the fee APR, 26 Dec 2026).
//
// Before, the fee APR was the pool's fees × ticket ÷ (value inside ±r on TODAY's map + ticket). A swap does not pay the value
// inside ±r: it pays the liquidity at the price while it trades. The two part ways wherever the liquidity is not spread evenly
// over ±r, or was not then what it is now (test/ownfees.test.mjs, made-up pools against a replay of their own swaps):
//   LPs tighter around the price than ±r (6×), liquidity that left inside the window (9×), a price that spent part of the
//   window in a deeper stretch than today's (20×): too high; an LP who joined just before the scan (0.1×), a pool thin at the
//   price and deep around it (0.06×): too low.
// Now: the pool's own fee-growth counters say what ONE unit of liquidity at the price earned. For each interval between two rows
//     y = Δ feeGrowth, in USD ÷ the USD one unit of liquidity over ±r costs at that moment   (the yield of capital over ±r)
//   and the ticket earns  ticket × y × (the part of it in range) × (recurring part) × (what its own liquidity leaves of it).
//   - No liquidity figure of ours is in y: a day the counters' FEES misread (Δ × one liquidity figure an interval, lib/windows.mjs
//     PROOF) has the right y all the same, and an unread row is bridged, since the counters are cumulative.
//   - In range: the position is re-centred at the first hourly look that finds the price outside ±r of its centre, as the LVR and
//     the re-range costs assume (re-centred on every exit). What the price paid past the edge before that look is not earned.
//   - Own liquidity: with it in the pool each swap's fee is shared by L + ours, so the ticket keeps F ÷ (F + ticket × y) of it, F
//     the pool's LP fees of the same day (the swaps', or the proven volume's): F ÷ y is the capital over ±r those swaps really
//     met. A day whose fees nothing proves takes the rows' own liquidity instead; that figure can be wrong, but it only sizes
//     this one factor, which is 1 where the ticket is small next to the pool.
//   - Recurring: the part of a day's fees no swap paid (a donation, a flash loan) moved the counters too. It was income once, so
//     it is counted apart (once), never as a yearly rate.
// Every USD figure is at its own moment's market price (lib/windows.mjs DAYPX), the fees and the capital alike, so a token's price
// move since then is in neither. Missing is never zero: an interval nothing can price gives no figure at all (null).
import { HOUR, DAY } from './snapshots.mjs';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const Q128 = 2 ** 128, LN_BASE = Math.log(1.0001), BACK = 1n << 255n; // a counter that "grew" by half its range went back: an old answer
//   lookMs: how soon a re-centre follows an exit; cover: the least part of a day the counters must cover for its fees to size the
//   own share; minUsd: fees that must show in the counters; gap: old ÷ new figure (or new ÷ old) from which the window says so
//   agree, outrun: readKnown's count
export const OWN = Object.freeze({ lookMs: HOUR, cover: 0.9, minUsd: 1, gap: 2, agree: 0.8, outrun: 1.5 });

// The pieces a test swaps for a faulty copy (a planted fault); production always uses these.
export const OWN_PARTS = Object.freeze({
  // the USD one unit of liquidity over ±half costs, centred at the price: usd(raw0, raw1)
  cost: (half, sp, usd) => { const e = 1 - Math.exp(-half / 2); return usd(e / sp, e * sp); },
  // the part of an interval's fees paid inside the range: the price went from la to lb (logs), the range is c ± half, dt ms long
  inside: (la, lb, c, half, dt) => {
    const out = Math.abs(lb - c) - half;
    if (!(out > 0)) return 1;
    const past = Math.abs(lb - la) > 0 ? Math.min(1, out / Math.abs(lb - la)) : 1; // the part of the way past the edge
    return 1 - Math.min(past, dt > 0 ? (Math.ceil(out / half) * OWN.lookMs) / dt : 1); // over a longer interval at most a look an exit
  },
  // whether the counters are bridged over an unread stretch (always: they are cumulative)
  bridged: () => true,
  // what the ticket's own liquidity leaves it: S × y next to the pool's fees F, or S next to the capital the rows show
  ownShare: (S, y, F) => (F > 0 ? F / (F + S * y) : null),
  ownShareRows: (S, met) => (met > 0 ? met / (met + S) : null),
  // the part of a stretch's yield that counts (readKnown): k { usd, y, rows }, typical: the capital the pool's median stretch met
  count: (k, typical) => {
    if (!(typical > 0) || !(k.rows * OWN.agree > k.usd)) return 1;
    const at = Math.min(typical, k.rows / k.y); // the capital: the pool's typical stretch's, or the rows' own where they show less
    return Math.min(1, (OWN.outrun * k.usd) / at / k.y);
  },
  // the part of a stretch's fees no swap paid
  once: (z) => z,
});

const logP = (p) => (p.sqrtPriceX96 != null && p.sqrtPriceX96 > 0n ? 2 * Math.log(Number(p.sqrtPriceX96) / 2 ** 96) : p.tick != null ? p.tick * LN_BASE : null);

// Fee rows (ascending, each with fg0, fg1, L) → the intervals between them: [{ a, b (ms), y (yield of capital over ±half, null: not
// priced), met (USD of the pool's liquidity at the price spread over ±half, by the rows), q (the part paid in range) }].
//   half: the range's half-width (log); usdAt(raw0, raw1, t) → USD or null; intervalL, deltaFg: lib/windows.mjs PARTS
export function ownSpans(all, { half, usdAt, deltaFg, intervalL, parts = OWN_PARTS }) {
  const rows = [];
  for (const p of all) { const a = rows.at(-1); if (!a || (deltaFg(a.fg0, p.fg0) < BACK && deltaFg(a.fg1, p.fg1) < BACK)) rows.push(p); } // an older answer: as unread
  const lp = rows.map(logP), out = [];
  for (let i = 0; i < lp.length; i++) if (lp[i] == null) lp[i] = lp[i - 1] ?? lp.slice(i + 1).find((x) => x != null) ?? null;
  if (!(half > 0) || lp[0] == null) return out;
  let c = lp[0];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i], dt = b.t - a.t, g = [Number(deltaFg(a.fg0, b.fg0)) / Q128, Number(deltaFg(a.fg1, b.fg1)) / Q128];
    const usd = (x, y) => usdAt(x, y, b.t), per = parts.cost(half, Math.exp((lp[i - 1] + lp[i]) / 4), usd), u = usd(g[0], g[1]);
    const q = parts.inside(lp[i - 1], lp[i], c, half, dt);
    if (Math.abs(lp[i] - c) > half) c = lp[i];
    out.push({ a: a.t, b: b.t, y: !(per > 0) || u == null ? null : parts.bridged(a, b) ? u / per : 0, met: per > 0 ? Number(intervalL(a.L, b.L)) * per : null, q });
  }
  return out;
}

// The yield over [from, to]: { y, ms (the time covered), rows (USD: the fees the rows' own liquidity would make of it) }; y and rows
// null when an interval in it has none.
export function yieldOver(spans, from, to) {
  let y = 0, ms = 0, rows = 0;
  for (const s of spans) {
    const o = Math.min(s.b, to) - Math.max(s.a, from);
    if (!(o > 0)) continue;
    const g = s.y == null ? null : (s.y * o) / (s.b - s.a);
    y = y == null || g == null ? null : y + g; rows = rows == null || g == null || s.met == null ? null : rows + g * s.met; ms += o;
  }
  return { y, ms, rows };
}

// Known fees → what they say of their stretch: known [{ a, b, usd (the pool's LP fees over it), z (the part no swap paid), part? }],
// in the order they count where two overlap. → adds, where the counters cover enough of it: y (the yield over the stretch), rows (above)
// and count: the part of y that counts, 1 but for a stretch that OUTRAN its fees: a moment when the pool stood almost empty (its LPs
// moving their range) and small trades carried the price a long way. The counters grew by what those cents paid per unit of the
// little that was left; with the ticket in the pool they would have been cents to it. Told by all three: the rows' own liquidity makes
// over 1/OWN.agree times the stretch's real fees of it, and the capital those fees say it met is under 1/OWN.outrun of the rows' and of
// the pool's typical stretch. Then the yield counts up to OWN.outrun times what the stretch's fees pay at that capital, the fastest
// intervals cut first: cap = the yield per ms no interval of the stretch counts above (null: none cut).
export function readKnown(spans, known, parts = OWN_PARTS) {
  const l = known.map((k) => { const x = yieldOver(spans, k.a, k.b); return x.ms >= OWN.cover * (k.b - k.a) ? { ...k, y: x.y, rows: x.rows } : { ...k, y: null, rows: null }; });
  const met = l.filter((k) => k.usd >= OWN.minUsd && k.y > 0).map((k) => k.usd / k.y).sort((a, b) => a - b), n = met.length, typical = n ? (met[(n - 1) >> 1] + met[n >> 1]) / 2 : null;
  return l.map((k) => { const count = k.y > 0 && k.usd > 0 ? parts.count(k, typical) : 1; return { ...k, cap: count < 1 ? capOf(spans, k, count * k.y) : null, y: k.y == null ? null : k.y * count }; });
}

// The yield per ms at which cutting every faster interval of a stretch leaves `left` of its yield.
function capOf(spans, k, left) {
  const l = spans.map((s) => ({ ms: Math.min(s.b, k.b) - Math.max(s.a, k.a), v: s.y / (s.b - s.a) })).filter((x) => x.ms > 0).sort((a, b) => a.v - b.v);
  let sum = 0, ms = l.reduce((a, x) => a + x.ms, 0);
  for (const x of l) { if (sum + x.v * ms >= left) return (left - sum) / ms; sum += x.v * x.ms; ms -= x.ms; }
  return null;
}

// The ticket S over [from, to] → { usd (recurring fees earned), once (USD earned from fees no swap paid), y (the recurring yield of
// capital at the price, before the own share and the range), all (the same with the rest), inShare (the part paid in range),
// ms (the time covered) }, or null when an interval in it has no price or nothing covers it.
export function ownOver(spans, known, S, from, to, parts = OWN_PARTS) {
  let usd = 0, once = 0, y = 0, all = 0, inR = 0, ms = 0;
  for (const s of spans) {
    const lo = Math.max(s.a, from), hi = Math.min(s.b, to);
    if (!(hi > lo)) continue;
    if (s.y == null) return null;
    // cut where the UTC day turns and where a known stretch begins or ends
    const cuts = [lo, hi];
    for (let d = Math.ceil(lo / DAY) * DAY; d < hi; d += DAY) cuts.push(d);
    for (const k of known) for (const x of [k.a, k.b]) if (x > lo && x < hi) cuts.push(x);
    cuts.sort((p, q) => p - q);
    for (let i = 1; i < cuts.length; i++) {
      const u = cuts[i - 1], v = cuts[i], part = v - u;
      if (!(part > 0)) continue;
      const k = known.find((x) => x.a <= u && x.b >= v), v0 = s.y / (s.b - s.a), g = part * (k?.cap != null ? Math.min(v0, k.cap) : v0), z = parts.once(k?.z ?? 0);
      // a stretch whose fees the rows' liquidity makes about right: each interval at its own liquidity, scaled to them; else the stretch as one
      const f = k && k.y > 0 && k.usd > 0 ? k.usd / k.rows : null, near = f != null && f >= OWN.agree;
      const own = (f == null ? null : near ? parts.ownShareRows(S, s.met * f) : parts.ownShare(S, k.y, k.usd)) ?? parts.ownShareRows(S, s.met);
      if (own == null && g > 0) return null; // fees paid, and no liquidity known to share them with
      const e = g > 0 ? S * g * s.q * own : 0;
      usd += e * (1 - z); once += e * z; y += g * (1 - z); all += g; inR += g * s.q; ms += part;
    }
  }
  return ms > 0 ? { usd, once, y, all, inShare: all > 0 ? inR / all : null, ms } : null;
}
