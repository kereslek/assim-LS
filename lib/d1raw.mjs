// The raw scraped facts in Cloudflare D1 (db/schema.sql migration 3; docs/DATA.md "D1 raw: the scraped facts"; the owner's "save
// it into SQL, so if something breaks we don't have to re-scrape everything", 20 Dec 2026). The archive (lib/d1.mjs) keeps the
// valued day and hour rows history.json shows; this keeps what the scanner's slow reads found underneath them, for good:
//   raw_exact_day   each pool's settled UTC day summed from its own swaps   (snapshots.json sx: q, px, vq, the split; swaps, source)
//   raw_tvl_day     each pool's TVL reading at a day's end                  (snapshots.json tv: q, px, source, the two balances)
//   raw_gt_day      GeckoTerminal's day candle of each pool                 (snapshots.json gt: volume, close, base side)
//   raw_price_day   each token's market USD points over a settled UTC day   (out/cache history-1h.json, history.json), packed
//   raw_day_block   each chain's UTC day start block                        (snapshots.json sx b)
// Those caches keep a window only (sx, tv, gt a year and a pool 30 days after its last scan; the hourly prices 32 days) and live
// where a pass left them (the sealed data branch; out/cache in GitHub's actions cache, evicted after 7 days unused, or a server's
// disk). D1 keeps every row once written.
// - Restore first: a cache entry missing at the start of a pass (an empty actions cache, a new server, snapshots.json lost, a pool
//   back after its 30 days) is filled from D1 before the network is asked (restoreHourly before the hourly price read;
//   restoreSnap before the candles, the TVL readings and the exact days), only with days it does not hold (a held day is never
//   replaced). A pool whose restore a cap cut is pending and finished by the next pass (its missing days merged); a key D1 holds
//   nothing of is not asked again for a week (out/cache/d1raw.json). Within a read budget: RAW.readPass a pass, RAW.readDaily a
//   UTC day (meta 'rr:<day>').
// - Write-once with ranks (the archive's rule, the upsert's own WHERE in D1, rawUpgrade its mirror in JS): a row is inserted once;
//   it changes only to a higher rank (more of the same reading: each column then takes the new value where it has one, and a
//   non-zero figure is never replaced by 0) or, at the same rank, where a null gains a value. Null never replaces a value; rank 0
//   (nothing read: missing is never zero) is never sent. Each change adds 1 to revisions.
// - Writes: each pass sends what it added to the caches (the deltas), and once a UTC day from 02:00 a sweep, a step at a time
//   (one chain's group of 40 pools or 100 tokens of one table), reads what D1 holds and sends only what it lacks or holds at a
//   lower rank, resumed across passes (meta 'rsweep'). The backfill (scripts/d1.mjs raw-backfill) is the same sweep over the
//   restored snapshots.json and the loop's out/cache, every step in one run; idempotent (a second run writes 0).
// - Budgets (the free plan: 100,000 rows written and 5,000,000 read a day, the account's): RAW.daily rows written a UTC day by
//   these tables (30%; meta 'rw:<day>'), never past RAW.account on the account's day total (meta 'w:<day>', which the archive's
//   writers count too, so its passes' hours keep their 12,000 reserve), RAW.pass a pass; reads as above. Statements under 90 KB
//   and 400 rows (lib/d1.mjs statements).
// - Public market data only: never an owner field, a watch flag, a wallet, an amount held or a position; a pool whose id or token,
//   or a token, is one of the owner's leak-sensitive strings is never written (nor asked for). Pools of unknown tokens (not in the
//   pass's list) are left for a pass that knows them.
// - Never fails a pass: every call returns; errors are a category word (lib/d1.mjs categoryOf); one public line, counts only.
import fs from 'node:fs';
import path from 'node:path';
import { DB_NAME, LIMITS, DAY, HOUR, D1Error, dayOf, makeClient, sqlNum, sqlStr, statements } from './d1.mjs';
import { FEEHIST } from './feehist.mjs';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const nonNeg = (x) => isNum(x) && x >= 0;
const pos = (x) => isNum(x) && x > 0;
const fmt = (n) => Number(n).toLocaleString('en-US');
const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);

export const RAW = Object.freeze({
  daily: 30_000,                          // rows these tables write a UTC day: 30% of the free plan's 100,000 (meta 'rw:<day>')
  account: LIMITS.daily - LIMITS.reserve, // 68,000: the account's day total (meta 'w:<day>') a raw write never passes
  pass: 6_000,                            // rows a pass writes (its deltas and its share of the sweep)
  readDaily: 1_000_000,                   // rows read a UTC day: 20% of the free plan's 5,000,000 (meta 'rr:<day>')
  readPass: 300_000,                      // rows a pass reads (its restores and its sweep)
  group: 40, tokens: 100,                 // pools, tokens a query
  passMs: 20_000, sweepMs: 60_000, restoreMs: 45_000,
  sweepFromHour: 2,                       // the daily sweep from 02:00 UTC (the archive's from 01:00)
  askAgainMs: 7 * DAY,                    // a key D1 held nothing of: not asked again for a week
  days: 367,                              // the caches' year (sx, tv, gt: 366 days) and a day of slack
  priceDays: 33,                          // the hourly cache's 32 days
  sig: 10,                                // a price point's significant digits (near lossless; keeps a day's row small)
});

const CHAIN_RE = /^[a-z0-9-]{1,24}$/, DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const POOL_RE = /^(?:0x[0-9a-f]{40}(?:[0-9a-f]{24})?|[1-9A-HJ-NP-Za-km-z]{32,44})$/; // EVM hex (a v4 id: 32 bytes); Solana base58
export const TOKEN_RE = /^(?:0x[0-9a-f]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;
const TEXT = { chain: [CHAIN_RE, 24], pool_id: [POOL_RE, 66], token: [TOKEN_RE, 66], day_utc: [DAY_RE, 10], res: [/^[hd]$/, 1], src: [/^[a-z]$/, 1], pts: [/^\[[0-9eE.,\-+[\]]*\]$/, 4000] };
const INT = new Set(['swaps', 'base', 'read_at', 'n', 'block', 'rank']);
// A column's SQL literal: a key or code that fails its pattern, a non-finite number or a non-integer count is NULL (never a guess).
export function lit(col, v) {
  if (v == null) return 'NULL';
  if (TEXT[col]) { const [re, max] = TEXT[col]; return typeof v === 'string' && re.test(v) && v.length <= max ? sqlStr(v, max) : 'NULL'; }
  if (INT.has(col)) return Number.isSafeInteger(v) ? String(v) : 'NULL';
  return sqlNum(v);
}

const spec = (name, key, cols, ranked = true) => {
  const all = [...key, ...cols, ...(ranked ? ['rank'] : []), 'written_at'];
  return Object.freeze({ name, key: Object.freeze(key), cols: Object.freeze(cols), ranked, all: Object.freeze(all), idCol: key[1] === 'day_utc' ? null : key[1] });
};
export const RAW_TABLES = Object.freeze({
  block: spec('raw_day_block', ['chain', 'day_utc'], ['block'], false),
  exact: spec('raw_exact_day', ['chain', 'pool_id', 'day_utc'], ['q', 'px', 'vq', 'f0', 'f1', 'v0', 'v1', 'swaps', 'src', 'read_at']),
  tvl: spec('raw_tvl_day', ['chain', 'pool_id', 'day_utc'], ['q', 'px', 'src', 'b0', 'b1', 'read_at']),
  gt: spec('raw_gt_day', ['chain', 'pool_id', 'day_utc'], ['volume_usd', 'close_usd', 'base', 'read_at']),
  price: spec('raw_price_day', ['chain', 'token', 'res', 'src', 'day_utc'], ['n', 'pts', 'read_at']),
});
export const KINDS = Object.freeze(['exact', 'tvl', 'price', 'gt', 'block']);

// ---- the rule: the upsert's guard in SQL, and its mirror ----------------------------------------------------------------
export function upsertParts(T) {
  const head = `INSERT INTO ${T.name} (${T.all.join(', ')}) VALUES `, on = ` ON CONFLICT (${T.key.join(', ')})`;
  if (!T.ranked) return { head, tail: `${on} DO NOTHING` }; // a day's first block: found once, never replaced
  const t = T.name, up = `excluded.rank > ${t}.rank`;
  const set = T.cols.map((c) => `${c} = CASE WHEN ${up} THEN (CASE WHEN excluded.${c} IS NULL OR (excluded.${c} = 0 AND ${t}.${c} IS NOT NULL AND ${t}.${c} <> 0) `
    + `THEN ${t}.${c} ELSE excluded.${c} END) ELSE COALESCE(${t}.${c}, excluded.${c}) END`);
  const gain = T.cols.map((c) => `(${t}.${c} IS NULL AND excluded.${c} IS NOT NULL)`).join(' OR ');
  return { head, tail: `${on} DO UPDATE SET ${set.join(', ')}, rank = MAX(${t}.rank, excluded.rank), revisions = ${t}.revisions + 1 WHERE ${up} OR (excluded.rank = ${t}.rank AND (${gain}))` };
}
const PARTS = Object.fromEntries(KINDS.map((k) => [k, upsertParts(RAW_TABLES[k])]));
export const tuple = (T, r, nowS) => `(${T.all.map((c) => (c === 'written_at' ? String(nowS) : lit(c, r[c]))).join(',')})`;
export const keyOk = (T, r) => T.key.every((k) => lit(k, r[k]) !== 'NULL') && (!T.ranked || (Number.isSafeInteger(r.rank) && r.rank >= 1));
export const rowKey = (T, r) => T.key.map((k) => r[k]).join('|');
// The statements for rows of one table: rank 0 and malformed keys left out; each statement under the byte and row caps.
export function rawStatements(kind, rows, nowS, o) {
  const T = RAW_TABLES[kind], P = PARTS[kind];
  return statements(rows.filter((r) => keyOk(T, r)).map((r) => tuple(T, r, nowS)), P.head, P.tail, o);
}
// What D1 holds of a row: { rank, nulls: bit i set = column i null } (heldSql), or undefined. Would the row change it?
export function rawUpgrade(kind, l, s) {
  const T = RAW_TABLES[kind];
  if (!s) return true;
  if (!T.ranked) return false;
  if (l.rank > s.rank) return true;
  return l.rank === s.rank && T.cols.some((c, i) => (s.nulls & (1 << i)) !== 0 && lit(c, l[c]) !== 'NULL');
}
const nullMask = (T) => (T.ranked ? T.cols.map((c, i) => `(CASE WHEN ${c} IS NULL THEN ${1 << i} ELSE 0 END)`).join(' + ') : '0');
const inList = (col, ids) => ids.map((x) => lit(col, x)).join(',');
// The rows of one chain's ids (or the whole chain: block) from the day `from` on. what: 'held' (key, rank, nulls) or 'all'.
export function selectSql(kind, chain, ids, from, what = 'all', extra = '') {
  const T = RAW_TABLES[kind];
  const cols = what === 'held' ? `${T.key.join(', ')}, ${T.ranked ? 'rank' : '0'}, ${nullMask(T)}` : [...T.key, ...T.cols, ...(T.ranked ? ['rank'] : [])].join(', ');
  const idw = T.idCol ? ` AND ${T.idCol} IN (${inList(T.idCol, ids)})` : '';
  return `SELECT ${cols} FROM ${T.name} WHERE chain = ${lit('chain', chain)}${idw}${extra} AND day_utc >= ${sqlStr(from)} ORDER BY ${T.key.join(', ')}`;
}

// ---- rows from the caches -------------------------------------------------------------------------------------------
// pools: [{ id, chain, t0, t1 }] (token addresses): which chain a pool is on and whether it may be written (none of its id and
// tokens is a leak-sensitive string). A pool not in the list is unknown: left out (counted).
export function poolBook(pools = [], exclude = []) {
  const ex = new Set((exclude || []).filter((s) => typeof s === 'string').map((s) => s.toLowerCase()));
  const m = new Map();
  for (const p of pools || []) {
    const id = typeof p?.id === 'string' ? p.id : null;
    if (!id) continue;
    const low = id.toLowerCase(), t0 = String(p.t0?.addr ?? p.t0 ?? '').toLowerCase(), t1 = String(p.t1?.addr ?? p.t1 ?? '').toLowerCase();
    m.set(id, { chain: typeof p.chain === 'string' ? p.chain : null, ok: !(ex.has(low) || (t0 && ex.has(t0)) || (t1 && ex.has(t1))) });
  }
  return { chainOf: (id) => m.get(id)?.chain ?? null, ok: (id) => !!m.get(id)?.ok && CHAIN_RE.test(m.get(id).chain || ''), known: (id) => m.has(id), tokenOk: (a) => !ex.has(String(a).toLowerCase()) };
}
const from0 = (now, days) => (Math.floor(now / DAY) - days) * DAY;

// The exact days (sx): [{ chain, pool_id, day_utc, q, px, vq, f0, f1, v0, v1, swaps, src, rank, read_at }]. rank: 1 = q, +1 the
// day's volume, +2 the split. info: Map("<id>|<day ms>" → { swaps, via, at }) the pass's own reads (exactFeesChain's cache.n).
// want(id, day ms, rank): which rows to build (every row builder takes it; null: all), so a pass's deltas build only themselves.
export function exactRows(sx, book, { now, days = RAW.days, info = sx?.n, want = null } = {}) {
  const out = [], from = from0(now, days);
  let unknown = 0;
  for (const [id, e] of sx?.p || []) {
    if (!book.ok(id) || !(e?.d instanceof Map)) { if (!book.known(id)) unknown++; continue; }
    const chain = e.c ?? book.chainOf(id);
    for (const [d, v] of e.d) {
      if (!(isNum(d) && d % DAY === 0 && d >= from) || !Array.isArray(v) || !nonNeg(v[0]) || !(v[1] == null || pos(v[1]))) continue;
      const vq = nonNeg(v[2]) ? v[2] : null, split = nonNeg(v[3]) && nonNeg(v[4]), rank = 1 + (vq != null ? 1 : 0) + (split ? 2 : 0);
      if (want && !want(id, d, rank)) continue;
      const x = info instanceof Map ? info.get(`${id}|${d}`) : null;
      out.push({ chain, pool_id: id, day_utc: dayOf(d), q: v[0], px: v[1] ?? null, vq, f0: split ? v[3] : null, f1: split ? v[4] : null,
        v0: split && nonNeg(v[5]) ? v[5] : null, v1: split && nonNeg(v[6]) ? v[6] : null, swaps: Number.isSafeInteger(x?.swaps) && x.swaps >= 0 ? x.swaps : null,
        src: x?.via === 'x' || x?.via === 'r' ? x.via : null, rank, read_at: isNum(x?.at) ? Math.floor(x.at / 1000) : null });
    }
  }
  out.unknown = unknown;
  return out;
}
// The TVL readings (tv): rank 1 = the reading, 2 = with its two balances. read_at null: the cache keeps no reading's time (the
// pass's writer stamps the readings it took itself, pass()).
export function tvlRows(tv, book, { now, days = RAW.days, want = null } = {}) {
  const out = [], from = from0(now, days);
  let unknown = 0;
  for (const [id, e] of tv || []) {
    if (!book.ok(id) || !(e?.d instanceof Map)) { if (!book.known(id)) unknown++; continue; }
    const chain = e.c ?? book.chainOf(id);
    for (const [d, v] of e.d) {
      if (!(isNum(d) && d % DAY === 0 && d >= from) || !Array.isArray(v) || !nonNeg(v[0]) || !(v[1] == null || pos(v[1])) || !['r', 'b', 'm'].includes(v[2])) continue;
      const split = nonNeg(v[3]) && nonNeg(v[4]);
      if (want && !want(id, d, split ? 2 : 1)) continue;
      out.push({ chain, pool_id: id, day_utc: dayOf(d), q: v[0], px: v[1] ?? null, src: v[2], b0: split ? v[3] : null, b1: split ? v[4] : null, rank: split ? 2 : 1, read_at: null });
    }
  }
  out.unknown = unknown;
  return out;
}
// GeckoTerminal's day candles (gt), settled days only (before today): rank = how many of volume and close the day has. read_at
// null (the entry's t is its newest fetch, not each day's); _t carries it for the pass's own fetches (pass()).
export function gtRows(gt, book, { now, days = RAW.days, want = null } = {}) {
  const out = [], from = from0(now, days), today = Math.floor(now / DAY) * DAY;
  let unknown = 0;
  for (const [id, e] of gt || []) {
    if (!e || isNum(e.miss) || !(e.days instanceof Map)) continue;
    if (!book.ok(id)) { if (!book.known(id)) unknown++; continue; }
    const chain = book.chainOf(id);
    for (const [d, v] of e.days) {
      if (!(isNum(d) && d % DAY === 0 && d >= from && d < today) || !Array.isArray(v)) continue;
      const vol = nonNeg(v[0]) ? v[0] : null, close = pos(v[1]) ? v[1] : null, rank = (vol != null ? 1 : 0) + (close != null ? 1 : 0);
      if (!rank || (want && !want(id, d, rank))) continue;
      out.push({ chain, pool_id: id, day_utc: dayOf(d), volume_usd: vol, close_usd: close, base: e.b === 0 || e.b === 1 ? e.b : null, rank, read_at: null, _t: isNum(e.t) ? e.t : null });
    }
  }
  out.unknown = unknown;
  return out;
}
// The day starts (sx b): every chain's day → its first block.
export function blockRows(sx, { now, days = RAW.days, want = null } = {}) {
  const out = [], from = from0(now, days);
  for (const [chain, m] of sx?.b || []) for (const [d, b] of m || []) if (isNum(d) && d % DAY === 0 && d >= from && Number.isSafeInteger(b) && b > 0 && (!want || want(chain, d, 1))) out.push({ chain, day_utc: dayOf(d), block: b });
  return out;
}
const SRC = Object.freeze({ defillama: 'l', geckoterminal: 'g', coingecko: 'c' });
const sigP = (x) => Number(x.toPrecision(RAW.sig));
// One token's points [[t (s), price]] → its settled UTC days [{ day, n, pts: '[[s into the day, USD],…]' }]: only days that ended
// by `settled` (s), each point once (the first at a second), ascending.
export function packDays(pts, settled) {
  const by = new Map();
  for (const p of pts || []) {
    if (!Array.isArray(p) || !Number.isSafeInteger(p[0]) || !pos(p[1])) continue;
    const d = Math.floor(p[0] / 86400);
    if ((d + 1) * 86400 > settled) continue;
    if (!by.has(d)) by.set(d, new Map());
    const m = by.get(d), off = p[0] - d * 86400;
    if (!m.has(off)) m.set(off, sigP(p[1]));
  }
  return [...by].sort((a, b) => a[0] - b[0]).map(([d, m]) => {
    const list = [...m].sort((a, b) => a[0] - b[0]);
    return { day: d * DAY, n: list.length, pts: JSON.stringify(list) };
  }).filter((x) => x.pts.length <= TEXT.pts[1]);
}
// The token prices: the hourly cache (DefiLlama's hourly points: res 'h', src 'l'; a day once its next day's first hour is held)
// and the daily history's (DefiLlama's daily points, res 'd'; GeckoTerminal's or CoinGecko's hourly ones, res 'h'; every day
// before the UTC day it was read). hourly, daily: the caches' entries (makeHourlyCache / makeHistoryCache entries()).
export function priceRows({ hourly = {}, daily = {} } = {}, book, { now, days = RAW.priceDays, want = null } = {}) {
  const out = [], from = from0(now, days);
  const add = (key, e, res, src, settled) => {
    const [chain, token] = String(key).split(':');
    if (!CHAIN_RE.test(chain || '') || !TOKEN_RE.test(token || '') || !book.tokenOk(token)) return;
    for (const x of packDays(e.pts, settled)) if (x.day >= from && (!want || want(`${chain}:${token}|${res}|${src}`, x.day, x.n))) out.push({ chain, token, res, src, day_utc: dayOf(x.day), n: x.n, pts: x.pts, rank: x.n, read_at: isNum(e.t) ? Math.floor(e.t / 1000) : null });
  };
  for (const [k, e] of Object.entries(hourly || {})) {
    if (!e || !Array.isArray(e.pts) || !e.pts.length) continue;
    const last = e.pts.reduce((m, p) => (Array.isArray(p) && Number.isSafeInteger(p[0]) && p[0] > m ? p[0] : m), -Infinity);
    add(k, e, 'h', 'l', Math.floor(last / 86400) * 86400); // a day is complete once a point at or after its next day's start is held
  }
  for (const [k, e] of Object.entries(daily || {})) {
    const src = SRC[e?.src];
    if (!src || !Array.isArray(e.pts) || !e.pts.length || typeof e.day !== 'string' || !DAY_RE.test(e.day)) continue;
    add(k, e, src === 'l' ? 'd' : 'h', src, dayMs(e.day) / 1000); // read on that UTC day: every day before it is over
  }
  return out;
}

// ---- restore: D1's rows back into the caches (only days the cache does not hold: a held day is never replaced) -------------
// A pool with no entry gets one; merge (a pool whose restore a cap cut the pass before, so its reader may have started an entry
// since) adds only the days its entry lacks.
const num = (x) => (x == null ? null : Number(x));
const addDays = (into, d) => { let n = 0; for (const [t, v] of d) if (!into.has(t)) { into.set(t, v); n++; } return n; };
export function fillExact(sx, chain, rows, { now, merge = false } = {}) {
  const by = new Map();
  for (const r of rows) {
    const [, id, day, q, px, vq, f0, f1, v0, v1] = r.map((x, i) => (i < 3 ? x : num(x)));
    if (!nonNeg(q) || !(px == null || pos(px)) || !DAY_RE.test(day)) continue;
    const split = nonNeg(f0) && nonNeg(f1), v = split ? [q, px, nonNeg(vq) ? vq : null, f0, f1, nonNeg(v0) ? v0 : null, nonNeg(v1) ? v1 : null] : nonNeg(vq) ? [q, px, vq] : [q, px];
    if (!by.has(id)) by.set(id, new Map());
    by.get(id).set(dayMs(day), v);
  }
  let n = 0;
  for (const [id, d] of by) {
    const e = sx.p.get(id);
    if (!e) { sx.p.set(id, { c: chain, t: now, d, s0: null }); n += d.size; } else if (merge && e.d instanceof Map) n += addDays(e.d, d);
  }
  return { pools: by.size, rows: n };
}
export function fillTv(tv, chain, rows, { now, merge = false } = {}) {
  const by = new Map();
  for (const r of rows) {
    const [, id, day, q, px, src, b0, b1] = r.map((x, i) => (i < 3 || i === 5 ? x : num(x)));
    if (!nonNeg(q) || !(px == null || pos(px)) || !['r', 'b', 'm'].includes(src) || !DAY_RE.test(day)) continue;
    if (!by.has(id)) by.set(id, new Map());
    by.get(id).set(dayMs(day), nonNeg(b0) && nonNeg(b1) ? [q, px, src, b0, b1] : [q, px, src]);
  }
  let n = 0;
  for (const [id, d] of by) {
    const e = tv.get(id);
    if (!e) { tv.set(id, { c: chain, t: now, d }); n += d.size; } else if (merge && e.d instanceof Map) n += addDays(e.d, d);
  }
  return { pools: by.size, rows: n };
}
// A candle cache entry's t (when it was fetched): the newest read time held, else the earliest its newest day could have been
// read; never more than keepMs ago less a day, so the pack keeps it while this pass asks GeckoTerminal for the days after it.
export function fillGt(gt, rows, { now, merge = false } = {}) {
  const by = new Map();
  for (const r of rows) {
    const [, id, day, vol, close, base, at] = r.map((x, i) => (i < 3 ? x : num(x))); // selectSql's columns: key, volume, close, base, read_at, rank
    if (!DAY_RE.test(day)) continue;
    const v = nonNeg(vol) ? vol : null, c = pos(close) ? close : null;
    if (v == null && c == null) continue;
    if (!by.has(id)) by.set(id, { days: new Map(), b: null, at: null });
    const e = by.get(id), d = dayMs(day);
    e.days.set(d, [v, c]);
    if (base === 0 || base === 1) e.b = base;
    if (isNum(at)) e.at = Math.max(e.at ?? 0, at * 1000);
  }
  let n = 0;
  for (const [id, e] of by) {
    const h = gt.get(id);
    if (h) { if (merge && h.days instanceof Map && !isNum(h.miss)) { n += addDays(h.days, e.days); if (h.b == null) h.b = e.b; } continue; }
    const newest = Math.max(...e.days.keys());
    const read = e.at ?? newest + DAY + FEEHIST.gt.settleMs, t = Math.max(read, now - FEEHIST.gt.keepMs + DAY);
    gt.set(id, { t: Math.min(t, now), b: e.b, days: e.days, ...(read < t ? { ok: read } : {}) }); // ok: when it was really answered
    n += e.days.size;
  }
  return { pools: by.size, rows: n };
}
export function fillBlocks(sx, chain, rows) {
  if (!sx.b.has(chain)) sx.b.set(chain, new Map());
  const m = sx.b.get(chain);
  let n = 0;
  for (const [, day, block] of rows) { const d = dayMs(day), b = num(block); if (DAY_RE.test(day) && Number.isSafeInteger(b) && b > 0 && !m.has(d)) { m.set(d, b); n++; } }
  return { rows: n };
}
// The hourly prices of one token from its day rows: [{ t (s), price }] and the newest read time (ms) or null.
export function unpackPrices(rows) {
  const pts = [];
  let at = null;
  for (const [day, , text, readAt] of rows) {
    let list = null;
    try { list = JSON.parse(text); } catch { list = null; }
    if (!Array.isArray(list) || !DAY_RE.test(day)) continue;
    const d0 = dayMs(day) / 1000;
    for (const p of list) if (Array.isArray(p) && Number.isSafeInteger(p[0]) && p[0] >= 0 && p[0] < 86400 && pos(p[1])) pts.push({ t: d0 + p[0], price: p[1] });
    if (isNum(num(readAt))) at = Math.max(at ?? 0, num(readAt) * 1000);
  }
  return { pts: pts.sort((a, b) => a.t - b.t), at };
}

// ---- the session: one a pass (scripts/scan.mjs), or one a job (scripts/d1.mjs raw-backfill) --------------------------------
const cat = (e) => (e instanceof D1Error ? e.category : 'internal');
const readOf = (r) => (isNum(r?.meta?.rows_read) ? r.meta.rows_read : Array.isArray(r?.rows) ? r.rows.length : 0);
const wroteOf = (r) => (isNum(r?.meta?.rows_written) ? r.meta.rows_written : isNum(r?.meta?.changes) ? r.meta.changes : 0);
const empty = () => Object.fromEntries(KINDS.map((k) => [k, 0]));

// The memory of keys D1 held nothing of: { v: 1, asked: { "<kind>|<chain>|<id>": ms } }; a broken file is an empty memory.
export function makeMemory(file, { now = Date.now(), keepMs = RAW.askAgainMs } = {}) {
  let asked = {};
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j?.v === 1 && j.asked && typeof j.asked === 'object') asked = j.asked; } catch { /* empty memory */ }
  for (const [k, t] of Object.entries(asked)) if (!(isNum(t) && now - t < keepMs)) delete asked[k];
  return {
    recent: (k) => isNum(asked[k]) && now - asked[k] < keepMs,
    mark: (k) => { asked[k] = now; },
    forget: (k) => { delete asked[k]; },
    size: () => Object.keys(asked).length,
    save() { if (!file) return; try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ v: 1, asked })); } catch { /* asked again */ } },
  };
}

// env: CF_ACCOUNT_ID, CF_API_TOKEN (without them every call is 'skipped': nothing asked). exclude: the leak-sensitive strings.
// budget: { pass, daily, account, readPass, readDaily } (RAW's by default; the backfill passes pass/readPass Infinity).
export function makeRawSession({ env = process.env, fetchImpl, sleep, clock = Date.now, exclude = [], memoryFile = null, now = Date.now(), budget = {}, timeoutMs = 15_000, tries = 2 } = {}) {
  const B = { ...RAW, ...budget };
  const st = { written: empty(), sent: empty(), restored: empty(), restoredPools: empty(), read: 0, calls: 0, cut: null, error: null, sweep: null, unknown: 0 };
  const mem = makeMemory(memoryFile, { now });
  const skipped = !env.CF_ACCOUNT_ID || !env.CF_API_TOKEN;
  const exSet = new Set((exclude || []).filter((x) => typeof x === 'string').map((x) => x.toLowerCase()));
  let conn = null, meta = null;
  const fail = (e) => { if (!st.error) st.error = cat(e); return null; };
  async function connect() {
    if (skipped || st.error) return null;
    if (!conn) conn = (async () => {
      const c = makeClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), timeoutMs, tries });
      const db = await c.findDb(DB_NAME);
      if (!db) throw new D1Error('nodb');
      const today = dayOf(now);
      const r = await c.raw(db, `SELECT k, v, n FROM meta WHERE k IN ('rsweep', ${sqlStr('w:' + today)}, ${sqlStr('rw:' + today)}, ${sqlStr('rr:' + today)})`);
      st.read += readOf(r);
      const m = new Map(r.rows.map((x) => [x[0], { v: x[1], n: Number(x[2]) || 0 }]));
      meta = { today, w: m.get('w:' + today)?.n ?? 0, rw: m.get('rw:' + today)?.n ?? 0, rr: m.get('rr:' + today)?.n ?? 0, sweepDay: m.get('rsweep')?.v ?? null, sweepNext: m.get('rsweep')?.n ?? 0 };
      return { c, db };
    })().catch(fail);
    return conn;
  }
  const wroteNow = () => KINDS.reduce((a, k) => a + st.written[k], 0);
  const readLeft = () => Math.min(B.readPass - st.read, B.readDaily - (meta?.rr ?? 0) - st.read);
  const writeLeft = () => { const w = wroteNow(); return Math.min(B.pass - w, B.daily - (meta?.rw ?? 0) - w, B.account - (meta?.w ?? 0) - w); };
  async function query(x, sql) { // a read: within the read budget (checked before it; a query reads at most a group's rows)
    if (readLeft() <= 0) { st.cut = st.cut || 'read'; return null; }
    const r = await x.c.raw(x.db, sql);
    st.read += readOf(r); st.calls++;
    return r;
  }
  async function send(x, kind, rows, deadline, nowS) { // writes: each statement within the budget and the time
    for (const s of rawStatements(kind, rows, nowS)) {
      if (clock() > deadline) { st.cut = st.cut || 'time'; return false; }
      if (s.rows > writeLeft()) { st.cut = st.cut || 'budget'; return false; }
      const r = await x.c.query(x.db, s.sql);
      st.calls++; st.sent[kind] += s.rows; st.written[kind] += wroteOf(r); st.read += readOf(r);
    }
    return true;
  }

  // The hourly prices (makeHourlyCache): each key with no entry, filled from D1's 'h' DefiLlama days. → the keys restored.
  async function restoreHourly(cache, keys, { deadline = clock() + B.restoreMs } = {}) {
    const out = new Set();
    try {
      const want = (keys || []).filter((k) => !cache.has(k) && !mem.recent(`p|${k}`)).map((k) => [k, ...String(k).split(':')]).filter(([, c, a]) => CHAIN_RE.test(c || '') && TOKEN_RE.test(a || '') && !exSet.has(a));
      if (!want.length) return out;
      const x = await connect();
      if (!x) return out;
      const from = dayOf(now - RAW.priceDays * DAY);
      for (const chain of [...new Set(want.map((w) => w[1]))]) {
        const toks = want.filter((w) => w[1] === chain);
        for (let i = 0; i < toks.length; i += B.tokens) {
          if (clock() > deadline) { st.cut = st.cut || 'time'; return out; }
          const part = toks.slice(i, i + B.tokens);
          const r = await query(x, `SELECT token, day_utc, n, pts, read_at FROM raw_price_day WHERE chain = ${lit('chain', chain)} AND token IN (${inList('token', part.map((w) => w[2]))}) AND res = 'h' AND src = 'l' AND day_utc >= ${sqlStr(from)} ORDER BY token, day_utc`);
          if (!r) return out;
          const by = new Map();
          for (const row of r.rows) { if (!by.has(row[0])) by.set(row[0], []); by.get(row[0]).push(row.slice(1)); }
          for (const [k, , a] of part) {
            const u = by.has(a) ? unpackPrices(by.get(a)) : { pts: [] };
            if (!u.pts.length) { mem.mark(`p|${k}`); continue; }
            cache.seed(k, u.pts, u.at ?? 0);
            out.add(k); st.restored.price += by.get(a).length; st.restoredPools.price++;
          }
        }
      }
    } catch (e) { fail(e); }
    return out;
  }

  // The snapshots' caches (sx, tv, gt and sx's day blocks): each pool of the pass with no entry, filled from D1. pools: [{ id,
  // chain, t0, t1 }]. → { rows } restored now.
  async function restoreSnap({ sx, tv, gt, pools = [], deadline = clock() + B.restoreMs } = {}) {
    const before = KINDS.reduce((a, k) => a + st.restored[k], 0);
    try {
      const book = poolBook(pools, exclude);
      const ids = (pools || []).map((p) => p.id).filter((id) => book.ok(id) && POOL_RE.test(id));
      const jobs = [
        ['exact', (id) => sx && !sx.p.has(id), (chain, rows) => fillExact(sx, chain, rows, { now, merge: true })],
        ['tvl', (id) => tv && !tv.has(id), (chain, rows) => fillTv(tv, chain, rows, { now, merge: true })],
        ['gt', (id) => gt && !gt.has(id), (chain, rows) => fillGt(gt, rows, { now, merge: true })],
      ];
      // a pool whose restore a cap cut the pass before (pending): asked again, its missing days merged
      const pend = (kind, id) => mem.recent(`pending|${kind}|${book.chainOf(id)}|${id}`);
      const plan = jobs.map(([kind, missing, fill]) => [kind, fill, ids.filter((id) => (missing(id) || pend(kind, id)) && !mem.recent(`${kind}|${book.chainOf(id)}|${id}`))]);
      const chains = sx ? [...new Set(ids.map(book.chainOf))].filter((c) => !(sx.b.get(c)?.size) && !mem.recent(`block|${c}`)) : [];
      if (!plan.some(([, , w]) => w.length) && !chains.length) return { rows: 0 };
      const x = await connect();
      if (!x) return { rows: 0 };
      const from = dayOf(now - RAW.days * DAY);
      for (const chain of chains) {
        if (clock() > deadline) { st.cut = st.cut || 'time'; break; }
        const r = await query(x, selectSql('block', chain, [], from));
        if (!r) break;
        const f = fillBlocks(sx, chain, r.rows);
        if (!f.rows) mem.mark(`block|${chain}`);
        st.restored.block += f.rows;
      }
      const left = []; // what a cap leaves: pending, finished by the next pass
      for (const [kind, fill, want] of plan) {
        for (const chain of [...new Set(want.map(book.chainOf))]) {
          const list = want.filter((id) => book.chainOf(id) === chain);
          for (let i = 0; i < list.length; i += B.group) {
            const part = list.slice(i, i + B.group);
            if (clock() > deadline) { st.cut = st.cut || 'time'; left.push(...part.map((id) => `${kind}|${chain}|${id}`)); continue; }
            const r = st.cut ? null : await query(x, selectSql(kind, chain, part, from));
            if (!r) { left.push(...part.map((id) => `${kind}|${chain}|${id}`)); continue; }
            const f = fill(chain, r.rows);
            st.restored[kind] += f.rows; st.restoredPools[kind] += f.pools;
            const got = new Set(r.rows.map((row) => row[1]));
            for (const id of part) { mem.forget(`pending|${kind}|${chain}|${id}`); if (!got.has(id)) mem.mark(`${kind}|${chain}|${id}`); }
          }
        }
      }
      for (const k of left) mem.mark(`pending|${k}`);
    } catch (e) { fail(e); }
    return { rows: KINDS.reduce((a, k) => a + st.restored[k], 0) - before };
  }

  // Every row the caches hold now, by kind (the delta's and the sweep's input).
  // want(kind) → the row filter of that kind (exactRows), or null for every row.
  function rowsOf({ sx, tv, gt, hourly, daily, pools = [] }, want = () => null) {
    const book = poolBook(pools, exclude);
    const ex = sx ? exactRows(sx, book, { now, want: want('exact') }) : [], tvr = tv ? tvlRows(tv, book, { now, want: want('tvl') }) : [], g = gt ? gtRows(gt, book, { now, want: want('gt') }) : [];
    st.unknown = (ex.unknown || 0) + (tvr.unknown || 0) + (g.unknown || 0);
    return { exact: ex, tvl: tvr, gt: g, block: sx ? blockRows(sx, { now, want: want('block') }) : [], price: priceRows({ hourly: hourly || {}, daily: daily || {} }, book, { now, want: want('price') }) };
  }
  // What the caches held at a moment (the pass's start, after the restores), added to `into`: Map(kind → Map(id → Map(day ms →
  // rank))), built without a row object (the filter records and keeps none).
  function base(src, into = new Map()) {
    rowsOf(src, (kind) => {
      if (!into.has(kind)) into.set(kind, new Map());
      const m = into.get(kind);
      return (id, d, rank) => { if (!m.has(id)) m.set(id, new Map()); m.get(id).set(d, rank); return false; };
    });
    return into;
  }
  // the rows the caches gained since a base: new, or at a higher rank
  const gained = (since) => (kind) => { const m = since.get(kind); return (id, d, rank) => { const b = m?.get(id)?.get(d); return b == null || rank > b; }; };

  // The sweep's steps: one chain's group of one table, in a fixed order.
  function steps(rows) {
    const out = [];
    for (const kind of ['block', 'exact', 'tvl', 'gt', 'price']) {
      const T = RAW_TABLES[kind], list = rows[kind] || [];
      for (const chain of [...new Set(list.map((r) => r.chain))].sort()) {
        const mine = list.filter((r) => r.chain === chain);
        if (!T.idCol) { out.push({ kind, chain, ids: [], rows: mine }); continue; }
        const ids = [...new Set(mine.map((r) => r[T.idCol]))].sort(), n = kind === 'price' ? B.tokens : B.group;
        for (let i = 0; i < ids.length; i += n) { const part = new Set(ids.slice(i, i + n)); out.push({ kind, chain, ids: [...part], rows: mine.filter((r) => part.has(r[T.idCol])) }); }
      }
    }
    return out;
  }
  async function runSteps(x, list, from, deadline, nowS) {
    let i = from;
    for (; i < list.length; i++) {
      if (clock() > deadline) { st.cut = st.cut || 'time'; break; }
      if (writeLeft() <= 0) { st.cut = st.cut || 'budget'; break; }
      const s = list[i], T = RAW_TABLES[s.kind];
      const first = s.rows.reduce((m, r) => (r.day_utc < m ? r.day_utc : m), '9999-12-31');
      const r = await query(x, selectSql(s.kind, s.chain, s.ids, first, 'held'));
      if (!r) break;
      const held = new Map(r.rows.map((row) => [row.slice(0, T.key.length).join('|'), { rank: Number(row[T.key.length]), nulls: Number(row[T.key.length + 1]) }]));
      const up = s.rows.filter((row) => rawUpgrade(s.kind, row, held.get(rowKey(T, row))));
      if (up.length && !(await send(x, s.kind, up, deadline, nowS))) break;
    }
    return i;
  }

  // The pass's writes: the deltas (what the caches gained since `since`, the base: read by this pass, so a TVL reading carries the
  // pass's time `at` and a candle its fetch's), then the daily sweep when due (sweep: 'auto'; true: every step from 0, the
  // backfill; false: none). Then the day's counts in meta, and the memory saved.
  async function pass({ src, since = null, at = null, sweep = 'auto', deadline = null } = {}) {
    const t0 = clock(), nowS = Math.floor(now / 1000);
    let sweepMark = null;
    try {
      const x = await connect();
      if (x) {
        if (since) {
          const dl = Math.min(deadline ?? Infinity, t0 + B.passMs), rows = rowsOf(src, gained(since));
          for (const kind of KINDS) {
            const d = rows[kind].map((r) => (kind === 'tvl' && isNum(at) ? { ...r, read_at: Math.floor(at / 1000) } : kind === 'gt' && isNum(r._t) ? { ...r, read_at: Math.floor(r._t / 1000) } : r));
            if (d.length && !(await send(x, kind, d, dl, nowS))) break;
          }
        }
        // the sweep: every row the caches hold, built only when it runs
        // (meta 'rsweep': the day and the next step; -1 = the day's sweep is over, done or ended by the budget)
        const today = meta.today, hour = new Date(now).getUTCHours(), resume = meta.sweepDay === today;
        const due = sweep === true || (sweep === 'auto' && hour >= B.sweepFromHour && !st.cut && !(resume && meta.sweepNext < 0));
        const list = due ? steps(rowsOf(src)) : [];
        const start = sweep === true ? 0 : due ? (resume ? Math.min(meta.sweepNext, list.length) : 0) : null;
        if (start != null) {
          const next = await runSteps(x, list, start, Math.min(deadline ?? Infinity, clock() + (sweep === true ? Infinity : B.sweepMs)), nowS);
          st.sweep = { steps: list.length, done: next >= list.length, from: start, next, budgetEnd: st.cut === 'budget' };
        }
        sweepMark = sweep === 'auto' && st.sweep ? (st.sweep.done || st.cut === 'budget' ? -1 : st.sweep.next) : null;
      }
    } catch (e) { fail(e); }
    // the day's counts, also after an error (what was written and read counts against the day's budget all the same)
    if (conn && meta) { try { const x = await conn; if (x) await mark(x, sweepMark); } catch (e) { fail(e); } }
    mem.save();
    return { ...stats(), line: line() };
  }
  // the day's counts (written into 'w:' too, the account's total the archive's writers read) and the sweep's place
  async function mark(x, sweepNext) {
    const w = wroteNow(), today = meta.today, marks = [];
    if (w > 0) marks.push(`(${sqlStr('w:' + today)}, NULL, ${w})`, `(${sqlStr('rw:' + today)}, NULL, ${w})`);
    if (st.read > 0) marks.push(`(${sqlStr('rr:' + today)}, NULL, ${st.read})`);
    if (sweepNext != null) marks.push(`('rsweep', ${sqlStr(today)}, ${sweepNext})`);
    if (!marks.length) return;
    await x.c.query(x.db, `INSERT INTO meta (k, v, n) VALUES ${marks.join(', ')} ON CONFLICT (k) DO UPDATE SET `
      + "v = CASE WHEN meta.k = 'rsweep' THEN excluded.v ELSE meta.v END, n = CASE WHEN meta.k = 'rsweep' THEN excluded.n ELSE COALESCE(meta.n, 0) + excluded.n END");
  }
  const stats = () => ({ skipped, error: st.error, written: { ...st.written }, sent: { ...st.sent }, restored: { ...st.restored }, restoredPools: { ...st.restoredPools }, read: st.read, calls: st.calls,
    cut: st.cut, sweep: st.sweep, unknown: st.unknown, today: meta ? { written: (meta.rw ?? 0) + wroteNow(), read: (meta.rr ?? 0) + st.read } : null });
  function line() {
    if (skipped) return 'd1 raw: skipped';
    const w = st.written, r = st.restored, nw = wroteNow(), nr = KINDS.reduce((a, k) => a + r[k], 0);
    const parts = [`${fmt(nw)} rows written (${fmt(w.exact)} exact days, ${fmt(w.tvl)} tvl, ${fmt(w.price)} prices, ${fmt(w.gt)} gt, ${fmt(w.block)} blocks)`,
      `${fmt(nr)} rows restored${nr ? ` (${fmt(r.exact)} exact days, ${fmt(r.tvl)} tvl, ${fmt(r.price)} prices, ${fmt(r.gt)} gt, ${fmt(r.block)} blocks)` : ''}`];
    if (meta) parts.push(`budget today ${fmt((meta.rw ?? 0) + nw)} of ${fmt(B.daily)} written, ${fmt((meta.rr ?? 0) + st.read)} of ${fmt(B.readDaily)} read`);
    if (st.sweep) parts.push(`daily sweep ${st.sweep.done ? 'done' : `${fmt(st.sweep.steps - st.sweep.next)} more of ${fmt(st.sweep.steps)} steps`}`);
    if (st.cut) parts.push(`stopped by the ${st.cut} cap`);
    return `d1 raw: ${st.error ? `error ${st.error} · ` : ''}${parts.join(' · ')}`;
  }
  return { restoreHourly, restoreSnap, base, rowsOf, pass, stats, line, memory: mem, get skipped() { return skipped; } };
}
