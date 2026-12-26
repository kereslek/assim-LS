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
//   and the ticket earns  ticket × y × (the part borne out by the day's fees) × (the part in range) × (the recurring part) × (its own share).
//   - An unread row is bridged, since the counters are cumulative, and the days the counters' FEES misread by one liquidity figure an
//     interval (lib/windows.mjs PROOF) have the right y, as long as somebody's liquidity was there to be paid.
//   - Borne out: where the pool stood almost empty past its deep ticks, or for a moment while an LP moved its range, trades of cents
//     carried the price a long way (also past ±r and back between two looks), and the counters grew by what those cents paid per
//     unit of next to nothing. Nobody's capital could have earned that. So the pool's real fees of the day F (the swaps', the last
//     day's replay, the proven volume's) bound it, stretch by stretch as the window counts them: y × the capital the rows show (met)
//     must not make more than F. k = F ÷ that: y counts at min(1, k ÷ agree), and the ticket's own share is taken against met (× k from agree to 1, so it never earns more than F;
//     over 1 some deep liquidity came for a moment and took most of the fees, and met is the liquidity the rest were shared with). On real swaps (26 Dec 2026, 14 days of 15
//     public Ethereum pools replayed one by one, 208 pool-days): k from 0.8 up, 173 days, the median right and nine in ten within 10%
//     (over 1.25 more spread); k of 0.3 to 0.8, 14 days, the median 1.1 (y in full 1.3 to 2.9); under 0.3, 21 days, nearly all
//     stable 0.01% pools, the truth lies anywhere between this figure (a tenth of it) and y in full (up to 860 times it). Such a day is a DOUBT: it counts at this figure, a floor,
//     in a window that holds few of them, or where the gap between the two is small change; else the window has no figure (null).
//   - In range: the position is re-centred at the first hourly look that finds the price outside ±r of its centre, as the LVR and
//     the re-range costs assume (re-centred on every exit). What the price paid past the edge before that look is not earned.
//   - Own share: with the ticket in the pool each swap's fee is shared by the pool's liquidity + ours. A day whose fees nothing
//     proves takes the rows' own liquidity alone.
//   - Recurring: the part of a day's fees no swap paid (a donation, a flash loan) moved the counters too. It was income once, so
//     it is counted apart (once), never as a yearly rate.
// Every USD figure is at its own moment's market price (lib/windows.mjs DAYPX), the fees and the capital alike, so a token's price
// move since then is in neither. Missing is never zero: an interval nothing can price gives no figure at all (null).
import { HOUR, DAY } from './snapshots.mjs';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const Q128 = 2 ** 128, LN_BASE = Math.log(1.0001), BACK = 1n << 255n; // a counter that "grew" by half its range went back: an old answer
//   lookMs: how soon a re-centre follows an exit; cover: the least part of a day the counters must cover for its fees to bear on it;
//   agree: the k down to which the two reads count as one (PROOF.band); minUsd: fees that must show in the counters; gap: old ÷ new figure (or new ÷ old) from which the window says so; doubt: a day's k
//   under which it is one, the part of a window's days such days may be, and the gap they may leave whatever their number: apr (of
//   the ticket, a year) or part (of the figure)
export const OWN = Object.freeze({ lookMs: HOUR, cover: 0.9, minUsd: 1, gap: 2, agree: 0.9, doubt: Object.freeze({ k: 0.3, days: 0.15, apr: 0.02, part: 0.25 }) });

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
  // whether the day the last 24 hours begin in is known in two parts, theirs and the rest (lib/windows.mjs)
  cutDay: () => true,
  // the part of a day's yield its fees bear out, by k
  borne: (k) => Math.min(1, k / OWN.agree),
  // what the ticket's own liquidity leaves it, next to the capital met over ±half
  ownShare: (S, met) => (met > 0 ? met / (met + S) : null),
  // whether a window rests on too much its fees do not bear out: days (doubtful) of all, gap (their yearly rate in full less counted), rate
  doubtful: ({ days, of, gap, rate }) => days > OWN.doubt.days * of && gap > Math.max(OWN.doubt.apr, OWN.doubt.part * rate),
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

// Known fees → what they say of their stretch: known [{ a, b, usd (the pool's LP fees over it; null: not known), z (the part no swap
// paid) }], in the order they count where two overlap. → adds k (its fees ÷ what the counters make of the rows' liquidity over it), null
// where the counters do not cover enough of it or made nothing. A stretch whose fees nobody knows counts up to the best day of the
// known ones: past it k is what brings it down to that (with no known day at all the counters stand alone).
export function readKnown(spans, known, parts = OWN_PARTS) {
  const l = known.map((x) => { const { y, rows, ms } = yieldOver(spans, x.a, x.b), ok = ms >= OWN.cover * (x.b - x.a) && rows > 0; return { ...x, rate: ok ? y / (x.b - x.a) : null, k: ok && isNum(x.usd) ? x.usd / rows : null }; });
  const best = Math.max(0, ...l.filter((x) => x.k != null && x.b - x.a >= OWN.cover * DAY).map((x) => x.rate * parts.borne(x.k)));
  return l.map((x) => (isNum(x.usd) || !(best > 0) || !(x.rate > best) ? x : { ...x, k: (OWN.agree * best) / x.rate }));
}

// The ticket S over [from, to] → { usd (recurring fees earned), once (USD earned from fees no swap paid), y (the recurring yield of
// capital at the price, before the own share and the range), all (the same with the rest), inShare (the part paid in range),
// doubt: { ms, gap (USD) } (the time its fees do not bear out, and what counting it in full would add), ms (the time covered) }, or
// null when an interval in it has no price.
export function ownOver(spans, known, S, from, to, parts = OWN_PARTS) {
  let usd = 0, once = 0, y = 0, all = 0, inR = 0, ms = 0;
  const doubt = { ms: 0, gap: 0 };
  for (const s of spans) {
    const lo = Math.max(s.a, from), hi = Math.min(s.b, to);
    if (!(hi > lo)) continue;
    if (s.y == null) return null;
    // cut where the UTC day turns and where a known stretch begins or ends
    const cuts = [lo, hi];
    for (let d = Math.ceil(lo / DAY) * DAY; d < hi; d += DAY) cuts.push(d);
    for (const x of known) for (const t of [x.a, x.b]) if (t > lo && t < hi) cuts.push(t);
    cuts.sort((p, q) => p - q);
    for (let i = 1; i < cuts.length; i++) {
      const u = cuts[i - 1], v = cuts[i], part = v - u;
      if (!(part > 0)) continue;
      const f = known.find((x) => x.a <= u && x.b >= v), k = f?.k ?? 1, z = parts.once(f?.z ?? 0), full = (s.y * part) / (s.b - s.a), g = full * parts.borne(k);
      ms += part;
      if (!(g > 0)) continue; // nothing grew, or no fee was paid that day (k 0): nothing earned, and that is known
      const own = parts.ownShare(S, s.met * Math.min(1, Math.max(OWN.agree, k)));
      if (own == null) { doubt.ms += part; doubt.gap += S * full * s.q; continue; } // paid while no row shows any liquidity: whose, nobody knows
      const e = S * g * s.q * own;
      usd += e * (1 - z); once += e * z; y += g * (1 - z); all += g; inR += g * s.q;
      if (k < OWN.doubt.k) { doubt.ms += part; doubt.gap += (S * (full - g) * s.q * (s.met * k)) / (s.met * k + S); }
    }
  }
  return ms > 0 ? { usd, once, y, all, inShare: all > 0 ? inR / all : null, doubt, ms } : null;
}
