// The archive's days of pools that left history.json, valued at the wrong day's close (26 Dec 2026; docs/DATA.md "D1 archive",
// "The days at a neighbour's close"). Until 26 Dec 2026 the daily sweep froze yesterday at the close of the day before (the day's
// own candle was not in yet: lib/d1.mjs valuedFrom). A pool still in history.json heals with the next sweep (its settled figure
// replaces the other); one that left the list does not: nothing sends its days again. D1's own raw tables hold what those figures
// were made of (lib/d1raw.mjs: the swaps' day q, vq, px; the TVL reading q, px; the candles' closes), so each is worked out again:
//   USD = q × close ÷ (GeckoTerminal's base is token1: 1 | token0: px) × 10^-decimals
// The decimals are not in the archive, but they are a whole power of ten, the same for all of a pool's figures: a figure that is
// q × some day's close to 4 digits, up to that power, was valued at that close and no other. So nothing is guessed:
//   own        it is the day's own close: right, left alone
//   neighbour  it is a neighbour day's close (3 days either side): made again at the day's own
//   left       no raw reading, no close of its own day held, fees from the counters ('x': their raw day is not in the raw tables), or
//              neither close (valued at the market's price, or at a pass's)
// A day is written only when every figure of it valued at a close is own or neighbour, through the archive's own guarded upsert
// (dayStatements: the same source, valued 2 over 1). Dry unless write. Counts only: never a pool or a figure.
import { DAY, LIMITS, RANK, VALUED, dayOf, dayStatements, sqlNum, sqlStr } from './d1.mjs';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x), pos = (x) => isNum(x) && x > 0;
const sig = (x, n) => Number(x.toPrecision(n));
export const TOL = 5.5e-4; // a figure of 4 significant digits is within 0.05% of what it was rounded from
const OFFSETS = [0, -1, 1, -2, 2, -3, 3]; // the day's own first, then as lib/feehist.mjs closeNear looks

// One figure: usd (D1's), unit (q, or q ÷ px where the base is token0): which closes it can be, [{ k, e }] (e: the power of ten).
export function closesOf(usd, unit, t, closeOf) {
  if (!pos(usd) || !pos(unit)) return [];
  return OFFSETS.flatMap((k) => { const c = closeOf(t + k * DAY); if (!pos(c)) return []; const x = usd / (unit * c), e = Math.round(Math.log10(x)); return Math.abs(x / 10 ** e - 1) <= TOL ? [{ k, e }] : []; });
}

// One pool: days [{ day_utc, fees_usd, fees_src, fees_unconfirmed, volume_usd, volume_src, tvl_usd, tvl_src }] D1 holds at a close
// (valued 1), exact and tvl: Map(day → { q, px, vq } | { q, px, src }), gt: Map(day ms → close), base 0 | 1 | null.
// → { rows: the day rows to write, n: { days, own, fixed, noRaw, noClose, counters, other, fees, volume, tvl } }
export function revaluePool(pool_id, { days = [], exact = new Map(), tvl = new Map(), gt = new Map(), base = null } = {}) {
  const n = { days: 0, own: 0, fixed: 0, noRaw: 0, noClose: 0, counters: 0, other: 0, fees: 0, volume: 0, tvl: 0 }, closeOf = (t) => gt.get(t) ?? null, judged = [], power = new Map();
  for (const d of days) {
    const t = Date.parse(`${d.day_utc}T00:00:00Z`), x = exact.get(d.day_utc), v = tvl.get(d.day_utc), unit = (q, px) => (!pos(q) ? null : base === 1 ? q : base === 0 && pos(px) ? q / px : null);
    const figs = [];
    if (pos(d.fees_usd) && (d.fees_src === 's' || d.fees_src === 'x')) figs.push({ f: 'fees', u: d.fees_src === 's' && x ? unit(x.q, x.px) : null, usd: d.fees_usd });
    if (pos(d.volume_usd) && d.volume_src === 's') figs.push({ f: 'volume', u: x ? unit(x.vq, x.px) : null, usd: d.volume_usd });
    if (pos(d.tvl_usd)) figs.push({ f: 'tvl', u: v && v.src === d.tvl_src ? unit(v.q, v.px) : null, usd: d.tvl_usd });
    if (!figs.length) continue;
    n.days++;
    for (const g of figs) { g.at = closesOf(g.usd, g.u, t, closeOf); for (const { e } of g.at) power.set(e, (power.get(e) || 0) + 1); }
    judged.push({ d, t, figs });
  }
  const e0 = [...power].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null, rows = []; // the pool's power of ten: the one most of its figures share
  for (const { d, t, figs } of judged) {
    if (!pos(closeOf(t))) { n.noClose++; continue; }
    if (d.fees_src === 'x' && pos(d.fees_usd)) { n.counters++; continue; }
    if (figs.some((g) => g.u == null)) { n.noRaw++; continue; }
    for (const g of figs) g.k = g.at.find((a) => a.e === e0)?.k ?? null;
    if (figs.some((g) => g.k == null)) { n.other++; continue; }
    const off = figs.filter((g) => g.k !== 0);
    if (!off.length) { n.own++; continue; }
    const row = { pool_id, day_utc: d.day_utc, price: null, lp_fee_rate: null, valued: VALUED.settled, fees_unconfirmed: null };
    for (const f of ['fees', 'volume', 'tvl']) {
      const g = off.find((y) => y.f === f);
      Object.assign(row, { [`${f}_usd`]: g ? sig(g.u * closeOf(t) * 10 ** e0, 4) : null, [`${f}_src`]: g ? d[`${f}_src`] : null, [`${f}_rank`]: g ? RANK[f][d[`${f}_src`]] : 0 });
      if (g) n[f]++;
    }
    if (row.fees_rank) row.fees_unconfirmed = d.fees_unconfirmed ?? null;
    rows.push(row); n.fixed++;
  }
  return { rows, n };
}

// The job (scripts/d1.mjs revalue-check, revalue): every pool of D1 not in `held` (history.json's ids), 40 at a time.
export async function revalue(c, db, { held, write = false, now = Date.now(), budget = LIMITS.daily - LIMITS.reserve } = {}) {
  const today = dayOf(now), nowS = Math.floor(now / 1000), by = new Map(), q = async (sql) => (await c.raw(db, sql)).rows;
  for (const [id, chain] of await q('SELECT pool_id, chain FROM pools')) if (!held.has(id) && typeof chain === 'string') by.set(chain, [...(by.get(chain) || []), id]);
  let left = budget - (Number((await q(`SELECT n FROM meta WHERE k = ${sqlStr(`w:${today}`)}`))[0]?.[0]) || 0);
  const r = { pools: [...by.values()].reduce((s, l) => s + l.length, 0), touched: 0, n: {}, written: 0, cut: null };
  for (const [chain, ids] of by) for (let i = 0; i < ids.length && !r.cut; i += LIMITS.group) {
    const part = ids.slice(i, i + LIMITS.group), list = part.map((x) => sqlStr(x, 66)).join(','), raw = `chain = ${sqlStr(chain, 24)} AND pool_id IN (${list})`, P = new Map(part.map((id) => [id, { days: [], exact: new Map(), tvl: new Map(), gt: new Map(), base: null }]));
    for (const [id, day_utc, fees_usd, fees_src, fees_unconfirmed, volume_usd, volume_src, tvl_usd, tvl_src] of await q(`SELECT pool_id, day_utc, fees_usd, fees_src, fees_unconfirmed, volume_usd, volume_src, tvl_usd, tvl_src FROM pool_day WHERE pool_id IN (${list}) AND valued = ${sqlNum(VALUED.close)}`)) P.get(id).days.push({ day_utc, fees_usd, fees_src, fees_unconfirmed, volume_usd, volume_src, tvl_usd, tvl_src });
    if (![...P.values()].some((p) => p.days.length)) continue;
    for (const [id, d, a, px, vq] of await q(`SELECT pool_id, day_utc, q, px, vq FROM raw_exact_day WHERE ${raw}`)) P.get(id).exact.set(d, { q: a, px, vq });
    for (const [id, d, a, px, src] of await q(`SELECT pool_id, day_utc, q, px, src FROM raw_tvl_day WHERE ${raw}`)) P.get(id).tvl.set(d, { q: a, px, src });
    // the closes to 6 digits, as the cache the history is made from keeps them (lib/feehist.mjs packGt)
    for (const [id, d, close, base] of await q(`SELECT pool_id, day_utc, close_usd, base FROM raw_gt_day WHERE ${raw}`)) { const p = P.get(id); if (pos(close)) p.gt.set(Date.parse(`${d}T00:00:00Z`), sig(close, 6)); if (base === 0 || base === 1) p.base = base; }
    const rows = [];
    for (const [id, p] of P) { const x = revaluePool(id, p); if (x.rows.length) r.touched++; rows.push(...x.rows); for (const [k, v] of Object.entries(x.n)) r.n[k] = (r.n[k] || 0) + v; }
    if (write) for (const s of dayStatements(rows, nowS)) {
      if (s.rows > left) { r.cut = 'budget'; break; }
      const m = (await c.query(db, s.sql))?.meta, w = isNum(m?.rows_written) ? m.rows_written : m?.changes ?? 0;
      left -= w; r.written += w;
    }
  }
  if (r.written > 0) await c.query(db, `INSERT INTO meta (k, v, n) VALUES (${sqlStr(`w:${today}`)}, NULL, ${sqlNum(r.written)}) ON CONFLICT (k) DO UPDATE SET n = COALESCE(meta.n, 0) + excluded.n`);
  return r;
}
const fmt = (n) => Number(n || 0).toLocaleString('en-US');
export function revalueLines(r, { write = false } = {}) {
  const n = r.n;
  return [
    `pools no longer in history.json: ${fmt(r.pools)}; their days valued at a close: ${fmt(n.days)}: ${fmt(n.own)} at the day's own (right), ${fmt(n.fixed)} at a neighbour day's in ${fmt(r.touched)} pools (fees ${fmt(n.fees)}, volume ${fmt(n.volume)}, TVL ${fmt(n.tvl)})`,
    `left as they are: ${fmt(n.noClose)} with no candle of their own day held, ${fmt(n.noRaw)} with no raw reading, ${fmt(n.counters)} with fees from the counters (no raw day kept), ${fmt(n.other)} at neither close (the market's price, or a pass's)`,
    write ? `written ${fmt(r.written)} rows${r.cut ? `; stopped by the ${r.cut} cap: run revalue again after 00:00 UTC` : '; done'}` : 'dry run: nothing written',
  ];
}
