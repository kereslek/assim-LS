// The permanent history archive in Cloudflare D1 (docs/DATA.md "D1 archive", docs/briefs/SQL-plan.md part 1). Market
// data only: the rows history.json already holds (each pool's days: fees, volume and TVL with their sources, the day's
// end price; its settled hours), plain in D1 so SQL can read them. Never an owner field, a wallet or a key.
// - Nothing is ever overwritten. A row is inserted once and changes only when a field moves from a worse source to a
//   better one (fees 'e' < 'x' < 's', volume 'g' < 's'; TVL has one reading a day, so the first stays), when the same source
//   is valued at a better price (valued 0 the writing pass's prices < 1 a candle close that can still change < 2 the day's
//   settled close: valuedFrom), when a null gains a value (price, LP fee rate, an hour's price), or when an hour's span
//   narrows (a gap before it was backfilled: its fees no longer cover that gap, which now has rows of its own). A figure is
//   never replaced by another valued no better (history.json revalues the unsettled ones every pass; the archive keeps the
//   first until the settled one). Null never replaces a value; missing stays null, never 0.
//   The SQL guard (the upsert's WHERE) enforces it in D1; dayUpgrade/hourUpgrade mirror it so a sweep sends only upgrades.
// - D1's REST API (api.cloudflare.com: /query to write, /raw to read), one statement a request, values inlined as SQL
//   literals (whitelisted codes, finite numbers, quoted strings), each statement under 90 KB and 400 rows.
// - The free plan's limits: 100,000 rows written a day (the account's). These writers keep to 80,000 (meta 'w:<day>'
//   counts what D1 says it wrote); the daily sweep and the import stop 12,000 short, which the passes' hourly rows keep
//   (and the daily scores, at most 4,000: lib/d1score.mjs).
// - Each pass (d1Pass): the settled hours of the last 4 hours, plus once a UTC day (from 01:00) a sweep of every pool's
//   days and hours that sends only what D1 lacks or holds from a worse source, in groups of 40 pools, resumed across
//   passes (meta 'sweep'). The import (scripts/d1.mjs import) is the same sweep over the restored history.json.
// - Never fails a pass: d1Pass returns one public line, counts only ('d1: skipped', 'd1: error <category>').
// Errors carry a category word only: never the account, the token, a URL or a message from the API.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { closeNear, closeSettled } from './feehist.mjs';
import { SANE, absurd, gateStored } from './sanity.mjs';
import { TOL as REVALUE_TOL, judgeWrites } from './d1writes.mjs';

export const DB_NAME = 'assim-ls-archive';
export const API = 'https://api.cloudflare.com/client/v4';
export const HOUR = 3600e3;
export const DAY = 86400e3;
export const LIMITS = Object.freeze({
  stmtBytes: 90_000, stmtRows: 400, // D1: a statement is at most 100 KB
  daily: 80_000, reserve: 12_000,   // of the free plan's 100,000 rows written a day
  group: 40, keyGroup: 200,         // pools per sweep group; ids per key lookup
  passMs: 25_000, sweepMs: 150_000, // a pass's time for D1, without and with the sweep
  settleMs: 2 * HOUR, passHours: 4, sweepFromHour: 1,
});
export const RANK = Object.freeze({
  fees: Object.freeze({ e: 1, x: 2, s: 3 }),
  volume: Object.freeze({ g: 1, s: 2 }),
  tvl: Object.freeze({ r: 1, b: 1, m: 1 }),
});
export const SCHEMA_FILE = fileURLToPath(new URL('../db/schema.sql', import.meta.url));

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
export const rankOf = (table, code) => (typeof code === 'string' && Object.hasOwn(table, code) ? table[code] : 0);
const ID_RE = /^0x[0-9a-f]{40}(?:[0-9a-f]{24})?$/, ADDR_RE = /^0x[0-9a-f]{40}$/, WORD_RE = /^[a-z0-9-]{1,24}$/, DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ---- SQL literals ------------------------------------------------------------------------------------------------
export const sqlNum = (x) => (isNum(x) ? String(x) : 'NULL');
const sqlInt = (x) => (Number.isInteger(x) ? String(x) : 'NULL');
// A string literal: control characters and lone surrogates dropped, at most max characters, quotes doubled (SQLite has
// no backslash escapes, so this is the whole of it).
export function sqlStr(s, max = 64) {
  if (s == null) return 'NULL';
  const t = Array.from(String(s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\ud800-\udfff]/gu, '')).slice(0, max).join('');
  return `'${t.replace(/'/g, "''")}'`;
}
const sqlCode = (c, table) => (rankOf(table, c) ? `'${c}'` : 'NULL');

// ---- rows from history.json (docs/DATA.md) -------------------------------------------------------------------------
// The pools to archive: history.json's pools with their market metadata from live.json, minus any pool whose id or
// token is one of the owner's leak-sensitive strings. [{ id, hp, rate, dyn, meta }] (dyn: a v4 dynamic-fee pool)
export function archivePools(historyPools, livePools = [], exclude = [], gt = null, t = null) {
  const ex = new Set((exclude || []).filter((s) => typeof s === 'string').map((s) => s.toLowerCase()));
  const meta = new Map((Array.isArray(livePools) ? livePools : []).filter((p) => p && typeof p.id === 'string').map((p) => [p.id.toLowerCase(), p]));
  const out = [];
  for (const [raw, hp] of Object.entries(historyPools || {})) {
    const id = String(raw).toLowerCase();
    if (!ID_RE.test(id) || !hp || typeof hp !== 'object') continue;
    const m = meta.get(id) || null;
    const t0 = typeof m?.t0?.addr === 'string' ? m.t0.addr.toLowerCase() : null, t1 = typeof m?.t1?.addr === 'string' ? m.t1.addr.toLowerCase() : null;
    if (ex.has(id) || (t0 && ex.has(t0)) || (t1 && ex.has(t1))) continue;
    const rate = m && isNum(m.feeTier) && isNum(m.lpKeeps) && m.feeTier > 0 && m.lpKeeps > 0 ? Number((m.feeTier * m.lpKeeps).toPrecision(6)) : null;
    out.push({ id, hp, rate, dyn: !!m?.dynamicFee, meta: poolRow(id, m), valuedAt: gt instanceof Map ? valuedFrom(gt.get(id) ?? gt.get(raw) ?? null, marketDays(hp), t) : null });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// How history.json valued a pool's day in USD (lib/feehist.mjs exactUsd, lib/tvlhist.mjs): at a candle's close when
// GeckoTerminal's base token is known and one closes within 3 days of it, else at the pass's prices (0). The close is the day's
// settled one (2: a fact) or one that can still change (1), as yesterday's always is when the daily sweep takes yesterday: its
// candle is not in yet and the day before's close stands in, or it was read once only (lib/feehist.mjs closeSettled).
// Until 26 Dec 2026 both were 1 and frozen: about 6 in 10 of the days archived since 23 Nov kept a neighbour day's close.
// gtEntry: the pool's candle cache entry (lib/feehist.mjs unpackGt), or null (every day 0). market: the days a figure stands
// valued at the market's price (history.json ym): that day's closes of other pools, whatever candles this one has, settled once
// those have all come in (MARKET_WAIT after the day, by t, the history's own time).
export const VALUED = Object.freeze({ pass: 0, close: 1, settled: 2 });
export const MARKET_WAIT = 8 * DAY;
export function valuedFrom(gtEntry, market = null, now = null) {
  const ok = !!gtEntry && !isNum(gtEntry.miss) && (gtEntry.b === 0 || gtEntry.b === 1) && gtEntry.days instanceof Map;
  return (t) => (market?.has(t) ? (isNum(now) && now >= t + DAY + MARKET_WAIT ? VALUED.settled : VALUED.close)
    : !ok || !closeNear(gtEntry.days, t) ? VALUED.pass : closeSettled(gtEntry, t) ? VALUED.settled : VALUED.close);
}
const ymSet = (l) => new Set((Array.isArray(l) ? l : []).filter((r) => Array.isArray(r) && isNum(r[0])).map((r) => r[0]));
const marketDays = (hp) => new Set(['f', 'v', 't'].flatMap((k) => [...ymSet(hp?.ym?.[k])]));

export function poolRow(id, m) {
  const word = (x) => (typeof x === 'string' && WORD_RE.test(x) ? x : null), addr = (x) => (typeof x === 'string' && ADDR_RE.test(x.toLowerCase()) ? x.toLowerCase() : null);
  return {
    pool_id: id, chain: word(m?.chain), dex: word(m?.dex), version: m?.v === 3 || m?.v === 4 ? m.v : null,
    fee_tier: isNum(m?.feeTier) && m.feeTier >= 0 && m.feeTier < 1 ? m.feeTier : null,
    token0: addr(m?.t0?.addr), token1: addr(m?.t1?.addr),
    symbol0: typeof m?.t0?.sym === 'string' ? m.t0.sym : null, symbol1: typeof m?.t1?.sym === 'string' ? m.t1.sym : null,
    created_at: isNum(m?.createdAt) && m.createdAt > 0 ? Math.floor(m.createdAt / 1000) : null,
  };
}

// A pool's day rows from y, yv, yt (aligned to y; a misaligned list is left unread), u.y and the daily rows (the day's
// end price: the row in the next UTC day's first hour). A value with no known source is unread (null), never 0.
// The rows pass the history's sanity gates first (lib/sanity.mjs gateStored: above $50B, not finite, the counters' day far
// above its volume × the fee rate, fees above 10× the end TVL): a history.json written before the gates never brings
// such a figure into the archive, nor back after scripts/d1.mjs fix nulled it.
export function dayRows(id, hp, rate = null, valuedAt = null, dyn = false) {
  if (Array.isArray(hp?.y)) hp = gateStored(hp, { rate, dyn }).hp;
  const y = Array.isArray(hp?.y) ? hp.y : [];
  const yv = Array.isArray(hp?.yv) && hp.yv.length === y.length ? hp.yv : null, yt = Array.isArray(hp?.yt) && hp.yt.length === y.length ? hp.yt : null;
  const uy = new Set(Array.isArray(hp?.u?.y) ? hp.u.y : []), ym = { fees: ymSet(hp?.ym?.f), volume: ymSet(hp?.ym?.v), tvl: ymSet(hp?.ym?.t) };
  const ends = new Map();
  for (const r of [...(Array.isArray(hp?.h) ? hp.h : []), ...(Array.isArray(hp?.d) ? hp.d : [])]) { // the daily tier last: it wins
    if (!Array.isArray(r) || !isNum(r[0]) || !isNum(r[1]) || !(r[1] > 0)) continue;
    const start = Math.floor(r[0] / DAY) * DAY;
    if (r[0] - start < HOUR) ends.set(start - DAY, r[1]);
  }
  const out = [];
  y.forEach((r, i) => {
    if (!Array.isArray(r) || !isNum(r[0]) || r[0] % DAY !== 0) return;
    const [t, f, fs] = r, [v, vs] = Array.isArray(yv?.[i]) ? yv[i] : [], [tv, ts] = Array.isArray(yt?.[i]) ? yt[i] : [];
    const fr = isNum(f) ? rankOf(RANK.fees, fs) : 0, vr = isNum(v) ? rankOf(RANK.volume, vs) : 0, tr = isNum(tv) ? rankOf(RANK.tvl, ts) : 0;
    out.push({
      pool_id: id, day_utc: dayOf(t),
      fees_usd: fr ? f : null, fees_src: fr ? fs : null, fees_rank: fr, fees_unconfirmed: fr ? (uy.has(t) ? 1 : 0) : null,
      volume_usd: vr ? v : null, volume_src: vr ? vs : null, volume_rank: vr,
      tvl_usd: tr ? tv : null, tvl_src: tr ? ts : null, tvl_rank: tr,
      price: ends.get(t) ?? null, lp_fee_rate: isNum(rate) ? rate : null, valued: typeof valuedAt === 'function' ? valuedAt(t) : null,
      // the figures valued at the market's price that day (for the cross-check; not a column)
      ...(ym.fees.has(t) || ym.volume.has(t) || ym.tvl.has(t) ? { mkt: Object.keys(ym).filter((k) => ym[k].has(t)) } : {}),
    });
  });
  return out;
}

// A pool's hour rows from h ([t, price, liquidity, lpFeesUsd, parked], fees from the row before), the hours starting in
// [from, to). The first row has no row before it: its fees and span are unread.
export function hourRows(key, hp, { from = -Infinity, to = Infinity } = {}) {
  const h = Array.isArray(hp?.h) ? hp.h : [], out = [];
  let prev = null;
  for (const r of h) {
    if (!Array.isArray(r) || !isNum(r[0]) || (prev != null && r[0] <= prev)) continue;
    const hs = Math.floor(r[0] / HOUR) * HOUR, before = prev;
    prev = r[0];
    if (hs < from || hs >= to) continue;
    const fees = before != null && isNum(r[3]) && !absurd(r[3]) ? r[3] : null; // above $50B or below 0: unread (lib/sanity.mjs)
    out.push({
      pool_key: key, hour: hs / HOUR, sec: Math.floor((r[0] - hs) / 1000), span_s: before != null ? Math.round((r[0] - before) / 1000) : null,
      fees_usd: fees, fees_rank: fees != null ? 1 : 0, price: isNum(r[1]) ? r[1] : null, liquidity: isNum(r[2]) ? r[2] : null, parked: isNum(r[4]) ? r[4] : null,
    });
  }
  return out;
}

// The rule in JS, the same as the SQL guard: would this row change what D1 holds (s: the stored row's ranks and which of
// its nullable fields hold a value; undefined = no row)?
// s for a day: { fr, vr, tr, hp, hr, va (valued), fu, vu, tu (the figures held) }.
export function fieldUp(l, s, k) {
  const lr = l[`${k}_rank`], sr = s[k[0] + 'r'];
  return lr > sr || (lr === sr && lr > 0 && (l.valued ?? 0) > (s.va ?? 0) && l[`${k}_usd`] !== s[k[0] + 'u']);
}
export function dayUpgrade(l, s) {
  return !s || fieldUp(l, s, 'fees') || fieldUp(l, s, 'volume') || fieldUp(l, s, 'tvl') || (!s.hp && l.price != null) || (!s.hr && l.lp_fee_rate != null);
}
export function hourUpgrade(l, s) {
  return !s || l.fees_rank > s.fr || (l.fees_rank === 1 && s.fr === 1 && l.sec === s.sec && l.span_s != null && s.span != null && l.span_s < s.span)
    || (!s.hp && l.price != null) || (!s.hl && l.liquidity != null) || (!s.hk && l.parked != null);
}

// ---- statements ----------------------------------------------------------------------------------------------------
const POOL_COLS = ['chain', 'dex', 'version', 'fee_tier', 'token0', 'token1', 'symbol0', 'symbol1', 'created_at'];
const POOL_HEAD = `INSERT INTO pools (pool_id, ${POOL_COLS.join(', ')}, written_at) VALUES `;
const POOL_TAIL = ` ON CONFLICT (pool_id) DO UPDATE SET ${POOL_COLS.map((c) => `${c} = COALESCE(pools.${c}, excluded.${c})`).join(', ')}`
  + ` WHERE ${POOL_COLS.map((c) => `(pools.${c} IS NULL AND excluded.${c} IS NOT NULL)`).join(' OR ')}`;
export const poolTuple = (r, nowS) => `(${sqlStr(r.pool_id, 66)},${sqlStr(r.chain, 24)},${sqlStr(r.dex, 24)},${sqlInt(r.version)},${sqlNum(r.fee_tier)},`
  + `${sqlStr(r.token0, 42)},${sqlStr(r.token1, 42)},${sqlStr(r.symbol0, 32)},${sqlStr(r.symbol1, 32)},${sqlInt(r.created_at)},${sqlInt(nowS)})`;

const up = (f) => `(excluded.${f}_rank > pool_day.${f}_rank OR (excluded.${f}_rank = pool_day.${f}_rank AND excluded.${f}_rank > 0 `
  + `AND COALESCE(excluded.valued, 0) > COALESCE(pool_day.valued, 0) AND excluded.${f}_usd IS NOT pool_day.${f}_usd))`;
const DAY_HEAD = 'INSERT INTO pool_day (pool_id, day_utc, fees_usd, fees_src, fees_rank, fees_unconfirmed, volume_usd, volume_src, volume_rank, '
  + 'tvl_usd, tvl_src, tvl_rank, price, lp_fee_rate, valued, written_at) VALUES ';
const DAY_TAIL = ' ON CONFLICT (pool_id, day_utc) DO UPDATE SET '
  + ['fees', 'volume', 'tvl'].map((f) => `${f}_usd = CASE WHEN ${up(f)} THEN excluded.${f}_usd ELSE pool_day.${f}_usd END, `
    + `${f}_src = CASE WHEN ${up(f)} THEN excluded.${f}_src ELSE pool_day.${f}_src END, `
    + (f === 'fees' ? `fees_unconfirmed = CASE WHEN ${up('fees')} OR (excluded.fees_rank = pool_day.fees_rank AND excluded.fees_rank > 0 AND ${up('volume')}) `
      + 'THEN excluded.fees_unconfirmed ELSE pool_day.fees_unconfirmed END, ' : '')
    + `${f}_rank = MAX(pool_day.${f}_rank, excluded.${f}_rank)`).join(', ')
  + `, valued = CASE WHEN ${up('fees')} OR ${up('volume')} OR ${up('tvl')} THEN excluded.valued ELSE pool_day.valued END`
  + ', price = COALESCE(pool_day.price, excluded.price), lp_fee_rate = COALESCE(pool_day.lp_fee_rate, excluded.lp_fee_rate)'
  + ', revisions = pool_day.revisions + 1, revised_at = excluded.written_at'
  + ` WHERE ${up('fees')} OR ${up('volume')} OR ${up('tvl')} OR (pool_day.price IS NULL AND excluded.price IS NOT NULL)`
  + ' OR (pool_day.lp_fee_rate IS NULL AND excluded.lp_fee_rate IS NOT NULL)';
export const dayTuple = (r, nowS) => `(${sqlStr(r.pool_id, 66)},${sqlStr(DAY_RE.test(r.day_utc) ? r.day_utc : null)},${sqlNum(r.fees_usd)},`
  + `${sqlCode(r.fees_src, RANK.fees)},${sqlInt(r.fees_rank)},${sqlInt(r.fees_unconfirmed)},${sqlNum(r.volume_usd)},${sqlCode(r.volume_src, RANK.volume)},`
  + `${sqlInt(r.volume_rank)},${sqlNum(r.tvl_usd)},${sqlCode(r.tvl_src, RANK.tvl)},${sqlInt(r.tvl_rank)},${sqlNum(r.price)},${sqlNum(r.lp_fee_rate)},${[0, 1, 2].includes(r.valued) ? r.valued : 'NULL'},${sqlInt(nowS)})`;

const HB = '(excluded.fees_rank > pool_hour.fees_rank OR (excluded.fees_rank = 1 AND pool_hour.fees_rank = 1 AND excluded.sec = pool_hour.sec AND excluded.span_s < pool_hour.span_s))';
const HOUR_HEAD = 'INSERT INTO pool_hour (pool_key, hour, sec, span_s, fees_usd, fees_rank, price, liquidity, parked, written_at) VALUES ';
const HOUR_TAIL = ` ON CONFLICT (pool_key, hour) DO UPDATE SET span_s = CASE WHEN ${HB} THEN excluded.span_s ELSE pool_hour.span_s END, `
  + `fees_usd = CASE WHEN ${HB} THEN excluded.fees_usd ELSE pool_hour.fees_usd END, fees_rank = MAX(pool_hour.fees_rank, excluded.fees_rank), `
  + ['price', 'liquidity', 'parked'].map((c) => `${c} = COALESCE(pool_hour.${c}, excluded.${c})`).join(', ') + ', revisions = pool_hour.revisions + 1'
  + ` WHERE ${HB} OR ` + ['price', 'liquidity', 'parked'].map((c) => `(pool_hour.${c} IS NULL AND excluded.${c} IS NOT NULL)`).join(' OR ');
export const hourTuple = (r, nowS) => `(${sqlInt(r.pool_key)},${sqlInt(r.hour)},${sqlInt(r.sec)},${sqlInt(r.span_s)},${sqlNum(r.fees_usd)},${sqlInt(r.fees_rank)},`
  + `${sqlNum(r.price)},${sqlNum(r.liquidity)},${sqlNum(r.parked)},${sqlInt(nowS)})`;

// Multi-row statements: each under maxBytes and maxRows, every tuple in exactly one, in order.
export function statements(tuples, head, tail, { maxBytes = LIMITS.stmtBytes, maxRows = LIMITS.stmtRows } = {}) {
  const out = [], base = head.length + tail.length;
  let cur = [], bytes = base;
  for (const t of tuples) {
    const b = Buffer.byteLength(t) + 1;
    if (cur.length && (cur.length >= maxRows || bytes + b > maxBytes)) { out.push({ sql: head + cur.join(',') + tail, rows: cur.length }); cur = []; bytes = base; }
    cur.push(t); bytes += b;
  }
  if (cur.length) out.push({ sql: head + cur.join(',') + tail, rows: cur.length });
  return out;
}
export const poolStatements = (rows, nowS, o) => statements(rows.filter((r) => ID_RE.test(r.pool_id)).map((r) => poolTuple(r, nowS)), POOL_HEAD, POOL_TAIL, o);
export const dayStatements = (rows, nowS, o) => statements(rows.filter((r) => ID_RE.test(r.pool_id) && DAY_RE.test(r.day_utc)).map((r) => dayTuple(r, nowS)), DAY_HEAD, DAY_TAIL, o);
export const hourStatements = (rows, nowS, o) => statements(rows.filter((r) => Number.isInteger(r.pool_key) && Number.isInteger(r.hour)).map((r) => hourTuple(r, nowS)), HOUR_HEAD, HOUR_TAIL, o);

// ---- schema migrations (db/schema.sql) ----------------------------------------------------------------------------
export function parseMigrations(text) {
  const out = [];
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = /^-- migration: (\d+)\s*$/.exec(line);
    if (m) { cur = { version: Number(m[1]), sql: '' }; out.push(cur); continue; }
    if (cur) cur.sql += line.replace(/--.*$/, '') + '\n'; // the schema's comments hold no quotes or dashes inside strings
  }
  return out.map((x) => ({ version: x.version, statements: x.sql.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean) }))
    .sort((a, b) => a.version - b.version);
}
export const MIGRATIONS_TABLE = 'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)';
export async function migrate(c, db, { text = fs.readFileSync(SCHEMA_FILE, 'utf8'), nowS = Math.floor(Date.now() / 1000) } = {}) {
  await c.query(db, MIGRATIONS_TABLE);
  const have = new Set((await c.raw(db, 'SELECT version FROM schema_migrations')).rows.map((r) => Number(r[0])));
  const all = parseMigrations(text);
  let applied = 0;
  for (const m of all) {
    if (have.has(m.version)) continue;
    for (const s of m.statements) await c.query(db, s);
    await c.query(db, `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (${sqlInt(m.version)}, ${sqlInt(nowS)})`);
    applied++;
  }
  return { applied, version: all.length ? all.at(-1).version : 0, known: all.length };
}

// ---- the cross-check (scripts/d1.mjs verify) -------------------------------------------------------------------
// D1's rows against history.json's, like with like (the archive's rule above), field by field. pick: history's day rows
// (dayRows, with valued); got: Map(`${pool_id}|${day_utc}` → [pool_id, day_utc, fees_usd, fees_src, volume_usd, volume_src,
// tvl_usd, tvl_src, price, valued, written_at, revised_at, revisions]). For a field from the same source:
//   same       the figure D1 holds is history's
//   behind     history has it valued at a better price (valued above D1's): the next sweep replaces it
//   market     both at the market's price of the day (history.json ym), within MARKET_TOL: the market is the deepest pool's
//              close, and which pool is deepest moves; the archive keeps the first settled one
//   frozen     D1 holds it at a close (valued 1 or 2) and history, valued no better, says otherwise: a difference (FAIL)
//   revalued   both at a pass's prices: D1 keeps the first. A revaluation scales every figure one sync wrote for a pool by one
//              token price ratio: each must fit a sync that can have written it (lib/d1writes.mjs judgeWrites); one that fits
//              none is a difference (FAIL)
// `behind` and a missing day are only as good as the next sweep: waitingOf below says when they are faults.
// closeOf(pool_id, day ms) → that day's candle close or null (the job gives the candle cache): why a figure D1 took at a
// close has moved since (st.why): D1 ÷ history is exactly a neighbour day's close ÷ the day's own (`before`: the day before's,
// taken before the day's candle came in; `before23`: 2 or 3 days before; `after`), `digit`: under 0.11% (the last of 4 digits,
// or a candle corrected after its first read), `market`: valued at the market's price, `other`.
// range: Map(pool_id → [first, last day D1 holds]): where a missing day lies (st.gap): before the pool's first day in D1 (its
// history reached further back since), after its last (it left the list and came back), or a hole between.
// whole: Map(pool_id → { rows: its day rows, got: as above }), every day of the pools the sample holds a revalued day of (the job
// reads them); without it the sample's own days are judged. expect(pool_id, seconds) → its token's price then ÷ now, or null.
// Counts and ratios only, never a value or a pool.
export const AGE_BUCKETS = Object.freeze([[4, 7], [8, 30], [31, 90], [91, 400]]);
const FIELDS = Object.freeze([['fees', RANK.fees, 2, 3], ['volume', RANK.volume, 4, 5], ['tvl', RANK.tvl, 6, 7]]);
const sameNum = (a, b) => (a == null && b == null) || (a != null && b != null && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)));
const quant = (xs, q) => { const s = xs.filter(isNum).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null; };
export { REVALUE_TOL };
export const MARKET_TOL = 0.02, DIGIT_TOL = 1.1e-3;
// Which neighbour day's close a figure D1 holds was valued at: q = D1's ÷ history's (at the day's own close); null = none's.
export function neighbourOf(q, t, closeOf) {
  const own = closeOf(t);
  if (!(own > 0) || !(q > 0)) return null;
  for (const k of [-1, 1, -2, 2, -3, 3]) { const c = closeOf(t + k * DAY); if (c > 0 && Math.abs(q / (c / own) - 1) <= DIGIT_TOL) return k; }
  return null;
}
const dep = (k, src) => k === 'tvl' || (k === 'fees' && (src === 'x' || src === 's')) || (k === 'volume' && src === 's'); // valued at a day's or a pass's prices
// A day's figures valued at a pass's prices on both sides, for judgeWrites (one the market's price stands for is not among them).
export function passFigs(r, x) {
  if ((x[9] ?? 0) !== VALUED.pass || (r.valued ?? 0) !== VALUED.pass) return [];
  return FIELDS.flatMap(([k, t, vi, si]) => (x[si] !== r[`${k}_src`] || !dep(k, x[si]) || r.mkt?.includes(k) || !(x[vi] > 0) || !(r[`${k}_usd`] > 0) ? []
    : [{ id: `${r.day_utc}|${k}`, day: r.day_utc, q: x[vi] / r[`${k}_usd`], w: Number(x[10]), r: x[11] == null ? null : Number(x[11]), n: Number(x[12]) || 0 }]));
}
export function compareDays(pick, got, { now = Date.now(), closeOf = null, range = null, whole = null, expect = () => null } = {}) {
  const field = () => ({ same: 0, behind: 0, ahead: 0, srcdiff: 0, market: 0, frozen: 0, revalued: 0, bySrc: {}, byAge: AGE_BUCKETS.map(() => 0), dev: [], tiny: 0 });
  const st = { sampled: pick.length, missing: 0, match: 0, revalued: 0, behind: 0, differ: 0, inconsistent: 0, ageN: AGE_BUCKETS.map(() => 0),
    f: { fees: field(), volume: field(), tvl: field() }, price: { same: 0, value: 0, d1Lacks: 0, histLacks: 0, dev: [] }, writes: { pools: 0, figs: 0, syncs: 0, later: 0, bad: 0, alone: 0, badPools: 0, bySrc: {}, off: [0, 0, 0] },
    why: { n: 0, before: 0, before23: 0, after: 0, digit: 0, market: 0, other: 0 }, gap: { before: 0, after: 0, hole: 0, unread: 0 } };
  const today = Math.floor(now / DAY) * DAY, days = [], byPool = new Map();
  for (const r of pick) {
    const x = got.get(`${r.pool_id}|${r.day_utc}`);
    if (!x) {
      const [a, b] = range?.get(r.pool_id) || [];
      st.missing++; st.gap[a == null ? 'unread' : r.day_utc < a ? 'before' : r.day_utc > b ? 'after' : 'hole']++;
      continue;
    }
    const age = Math.round((today - Date.parse(r.day_utc)) / DAY), ai = AGE_BUCKETS.findIndex(([a, b]) => age >= a && age <= b);
    if (ai >= 0) st.ageN[ai]++;
    const d = { status: 'match', day: r.day_utc, moved: [] };
    const worse = (s) => { const order = { match: 0, revalued: 1, behind: 2, differ: 3 }; if (order[s] > order[d.status]) d.status = s; };
    for (const [k, t, vi, si] of FIELDS) {
      const F = st.f[k], dr = rankOf(t, x[si]), hr = r[`${k}_rank`];
      if (hr > dr) { F.behind++; worse('behind'); continue; }
      if (dr > hr) { F.ahead++; worse('differ'); continue; }
      if (x[si] !== r[`${k}_src`]) { F.srcdiff++; worse('differ'); continue; }
      if (sameNum(x[vi], r[`${k}_usd`])) { F.same++; continue; }
      F.bySrc[x[si]] = (F.bySrc[x[si]] || 0) + 1;
      if (ai >= 0) F.byAge[ai]++;
      const q = isNum(x[vi]) && isNum(r[`${k}_usd`]) && r[`${k}_usd`] !== 0 ? x[vi] / r[`${k}_usd`] : null;
      if (q != null) { F.dev.push(Math.abs(q - 1)); if (Math.abs(q - 1) < 1e-3) F.tiny++; }
      const va = x[9] ?? 0, hv = r.valued ?? 0, mkt = !!r.mkt?.includes(k);
      if (va >= VALUED.close) { // a figure D1 took at a close: what moved it
        const n = closeOf && q != null ? neighbourOf(q, Date.parse(r.day_utc), (d) => closeOf(r.pool_id, d)) : null;
        st.why.n++; st.why[q != null && Math.abs(q - 1) < DIGIT_TOL ? 'digit' : mkt ? 'market' : n == null ? 'other' : n === -1 ? 'before' : n < 0 ? 'before23' : 'after']++;
      }
      if (hv > va) { F.behind++; worse('behind'); }
      else if (va >= VALUED.close && mkt && q != null && Math.abs(q - 1) <= MARKET_TOL) F.market++;
      else if (va >= VALUED.close) { F.frozen++; worse('differ'); }
      else { F.revalued++; worse('revalued'); if (q > 0 && dep(k, x[si]) && !mkt) d.moved.push(`${r.day_utc}|${k}`); else worse('differ'); } // an amount against a 0, or a figure no price moves
    }
    const pd = x[8], ph = r.price;
    if (sameNum(pd, ph)) st.price.same++;
    else if (pd == null) st.price.d1Lacks++;
    else if (ph == null) st.price.histLacks++;
    else { st.price.value++; st.price.dev.push(Math.abs(pd / ph - 1)); }
    if (d.status === 'revalued') { if (!byPool.has(r.pool_id)) byPool.set(r.pool_id, []); byPool.get(r.pool_id).push(d); }
    days.push(d);
  }
  for (const [id, l] of byPool) {
    const W = whole?.get(id) ?? { rows: pick.filter((r) => r.pool_id === id), got }, held = W.rows.map((r) => [r, W.got.get(`${id}|${r.day_utc}`)]).filter(([, x]) => x);
    const figs = held.flatMap(([r, x]) => passFigs(r, x)), J = judgeWrites(figs, { syncs: held.flatMap(([, x]) => [x[10], x[11]].filter((t) => t != null).map(Number)), expect: (t) => expect(id, t) });
    st.writes.pools++; st.writes.figs += figs.length; st.writes.syncs += J.syncs; st.writes.later += J.later; st.writes.bad += J.bad.size; st.writes.alone += J.alone.size;
    if (J.bad.size) { // what kind, for whoever looks into it: the source, and how far off
      const src = new Map(held.map(([r]) => [r.day_utc, r]));
      st.writes.badPools++;
      for (const [i, off] of J.bad) { const [d, k] = i.split('|'), c = `${k} ${src.get(d)[`${k}_src`]}`; st.writes.bySrc[c] = (st.writes.bySrc[c] || 0) + 1; st.writes.off[off < 0.01 ? 0 : off < 0.1 ? 1 : 2]++; }
    }
    // the pool's figures one by one, the sampled days' by their own; a fault anywhere in the pool fails the check (st.writes.bad)
    for (const d of l) if (['fees', 'volume', 'tvl'].some((k) => J.bad.has(`${d.day}|${k}`))) { d.status = 'differ'; st.inconsistent++; }
  }
  for (const d of days) st[d.status]++;
  for (const F of [...Object.values(st.f), st.price]) { F.p50 = quant(F.dev, 0.5); F.p90 = quant(F.dev, 0.9); delete F.dev; }
  return st;
}
const pc = (x) => (x == null ? '—' : `${(100 * x).toFixed(x < 0.001 ? 3 : 1)}%`);
export function compareLines(st) {
  const ages = AGE_BUCKETS.map(([a, b]) => `${a}–${b} d`);
  const f = (k) => { const F = st.f[k]; const src = Object.entries(F.bySrc).sort().map(([c, n]) => `${c} ${n}`).join(', ') || 'none';
    return `${k}: ${F.same} same, ${F.revalued} revalued (a pass's prices, first kept), ${F.behind} behind${F.market ? `, ${F.market} at the market's price, within ${pc(MARKET_TOL)}` : ''}, ${F.frozen} differ at the day's close, ${F.ahead} D1 ahead, ${F.srcdiff} other source at the same rank; `
      + `figures that differ by source ${src}, by age ${F.byAge.map((n, i) => `${ages[i]} ${n}`).join(', ')}, |ratio − 1| median ${pc(F.p50)}, p90 ${pc(F.p90)}, under 0.1% ${F.tiny}`; };
  return [
    `sampled pool-days by age: ${st.ageN.map((n, i) => `${ages[i]} ${n}`).join(', ')}`,
    f('fees'), f('volume'), f('tvl'),
    `price: ${st.price.same} same, ${st.price.value} differ (|ratio − 1| median ${pc(st.price.p50)}, p90 ${pc(st.price.p90)}), D1 lacks ${st.price.d1Lacks}, history lacks ${st.price.histLacks}`,
    `figures at a pass's prices, judged by the sync that wrote each (every day read of the ${st.writes.pools} pools the sample holds a moved one of): ${st.writes.figs} figures, ${st.writes.syncs} syncs, ${st.writes.later} valued after their row was first written; `
      + `${st.writes.bad} fit no sync's ratio within ${pc(REVALUE_TOL)} (${st.inconsistent} sampled days)${st.writes.bad ? ` in ${st.writes.badPools} pools: ${Object.entries(st.writes.bySrc).sort().map(([c, n]) => `${c} ${n}`).join(', ')}; off by under 1% ${st.writes.off[0]}, 1 to 10% ${st.writes.off[1]}, more ${st.writes.off[2]}` : ''}, ${st.writes.alone} unconfirmed (nothing else of their sync, no market price)`,
    ...(st.why.n ? [`figures D1 took at a close that say otherwise now: ${st.why.n}: ${st.why.before} exactly at the close of the day before, ${st.why.before23} of 2 or 3 days before, ${st.why.after} of a day after, `
      + `${st.why.digit} under 0.11% (the last digit, or a candle corrected since), ${st.why.market} at the market's price, ${st.why.other} other`] : []),
    ...(st.missing ? [`days D1 lacks: ${st.missing}: ${st.gap.before} before the pool's first day in D1 (its history reached further back since), ${st.gap.after} after its last (it left the list and came back), `
      + `${st.gap.hole} between days it holds${st.gap.unread ? `, ${st.gap.unread} unread` : ''}`] : []),
  ];
}
// Are the days that wait for a sweep (behind, missing) only waiting? sweptT: the scan whose history the last whole sweep took
// (meta 'swept'), histT: the scan history.json is of. The same scan: nothing may wait: a sweep that leaves a day out is a writer's
// fault. A later one: what came since waits for the next sweep, a small part of the archive (WAIT_MAX of the sample), never a hole
// between days D1 holds (a sweep takes every day of a pool it lacks). More than that: the sweeps are not keeping up. An unknown
// sweep (none recorded yet) counts as an earlier one. → { ok, strict, waiting, line }
export const WAIT_MAX = 0.05;
export function waitingOf(st, { sweptT = null, histT = null } = {}) {
  const waiting = st.behind + st.missing, at = (t) => `${new Date(t).toISOString().slice(0, 16)}Z`, strict = isNum(sweptT) && isNum(histT) && Math.floor(sweptT / 1000) === Math.floor(histT / 1000);
  const ok = strict ? waiting === 0 : waiting <= WAIT_MAX * st.sampled && st.gap.hole === 0;
  const when = !isNum(sweptT) ? 'no whole sweep recorded yet' : strict ? 'the last whole sweep took this very history' : `the last whole sweep took the history of ${at(sweptT)}, this one is ${isNum(histT) ? `of ${at(histT)}` : 'undated'}`;
  return { ok, strict, waiting, line: `waiting for the next sweep: ${waiting} of ${st.sampled} (${when}; at most ${strict ? 'none' : `${pc(WAIT_MAX)}, none of them between days D1 holds`}): ${ok ? 'pass' : 'FAIL'}` };
}

// ---- the sanity fix (scripts/d1.mjs audit and fix; lib/sanity.mjs, 3 Dec 2026) -------------------------------------------
// Rows written before the history's sanity gates can hold a figure no market could produce (a pool's day valued through
// its own price far off market, about 1e33 USD). The archive never replaces a value with null (the upsert's guard), so
// these are the only statements that null one, each field on its own: its figure, source and rank (rank 0, so a later
// sweep may write a sane reading there) and a revision counted. Two kinds:
//   - FIX_RULES, SQL on the stored rows: the gates' own rules that need nothing but the row ('cap', fees above 10× the end
//     TVL; an hour's fees above the cap);
//   - historyFixes: the pool-days the gated history.json refused a figure on (its yq, written by a pass with the gates:
//     'px' and 'rate' among them; and lib/sanity.mjs gateStored over the restored file) while D1 still holds a figure there
//     from a better source than the history's row now (the refused one: the history shows the next source, or null).
// audit counts both and writes nothing; fix writes, within the day's write budget. Counts only, never a pool or a figure.
const NULLED = Object.freeze({
  fees: 'fees_usd = NULL, fees_src = NULL, fees_rank = 0, fees_unconfirmed = NULL',
  volume: 'volume_usd = NULL, volume_src = NULL, volume_rank = 0',
  tvl: 'tvl_usd = NULL, tvl_src = NULL, tvl_rank = 0',
});
const capOf = (f) => `(${f}_usd > ${SANE.maxUsd} OR ${f}_usd < 0)`;
export const FIX_RULES = Object.freeze([
  { id: 'fees above $50B', table: 'pool_day', where: capOf('fees'), set: NULLED.fees },
  { id: 'volume above $50B', table: 'pool_day', where: capOf('volume'), set: NULLED.volume },
  { id: 'TVL above $50B', table: 'pool_day', where: capOf('tvl'), set: NULLED.tvl },
  { id: 'fees above 10× the TVL', table: 'pool_day', set: `${NULLED.fees}, ${NULLED.tvl}`,
    where: `fees_usd >= ${SANE.minFeeUsd} AND tvl_usd >= ${SANE.minTvlUsd} AND fees_usd > tvl_usd * ${SANE.feeTvl}` },
  { id: 'hour fees above $50B', table: 'pool_hour', where: capOf('fees'), set: 'fees_usd = NULL, fees_rank = 0' },
]);
export const fixCountSql = (r) => `SELECT COUNT(*), ${r.table === 'pool_day' ? 'COUNT(DISTINCT pool_id)' : 'COUNT(DISTINCT pool_key)'} FROM ${r.table} WHERE ${r.where}`;
export const fixSql = (r, nowS) => `UPDATE ${r.table} SET ${r.set}, revisions = revisions + 1${r.table === 'pool_day' ? `, revised_at = ${sqlInt(nowS)}` : ''} WHERE ${r.where}`;

// The pool-days the gated history refused a figure on, per field and the rank of the history's row now (0: null; the
// next source's otherwise): [{ pool_id, field: 'fees'|'volume'|'tvl', rank, days: ['YYYY-MM-DD'] }]. D1 holding that day
// at a higher rank holds the refused figure (or one as good, which the gate refused too). pools: archivePools (the restored
// history.json, its metadata from live.json).
export function historyFixes(pools) {
  const out = [];
  for (const p of pools || []) {
    const hp = gateStored(p.hp, { rate: p.rate, dyn: p.dyn }).hp, g = hp?.yq;
    if (!g) continue;
    const at = new Map((hp.y || []).map((r, i) => [r[0], i]));
    for (const [k, field, table] of [['f', 'fees', RANK.fees], ['v', 'volume', RANK.volume], ['t', 'tvl', RANK.tvl]]) {
      const rows = k === 'f' ? hp.y : k === 'v' ? hp.yv : hp.yt, by = new Map();
      for (const [t] of g[k] || []) {
        if (!isNum(t) || t % DAY !== 0 || !at.has(t)) continue;
        const r = rows?.[at.get(t)], v = k === 'f' ? r?.[1] : r?.[0], src = k === 'f' ? r?.[2] : r?.[1];
        const rank = isNum(v) ? rankOf(table, src) : 0;
        if (!by.has(rank)) by.set(rank, []);
        by.get(rank).push(dayOf(t));
      }
      for (const [rank, ds] of by) {
        const days = [...new Set(ds)].sort();
        for (let i = 0; i < days.length; i += 200) out.push({ pool_id: p.id, field, rank, days: days.slice(i, i + 200) });
      }
    }
  }
  return out;
}
const keyWhere = (x) => `pool_id = ${sqlStr(x.pool_id, 66)} AND day_utc IN (${x.days.map((d) => sqlStr(d)).join(',')}) AND ${x.field}_rank > ${sqlInt(x.rank ?? 0)}`;
export const historyCountSql = (x) => `SELECT COUNT(*) FROM pool_day WHERE ${keyWhere(x)}`;
export const historyFixSql = (x, nowS) => `UPDATE pool_day SET ${NULLED[x.field]}, revisions = revisions + 1, revised_at = ${sqlInt(nowS)} WHERE ${keyWhere(x)}`;

// audit (write = false) or fix (write = true). Returns counts only: { rules: [{ id, rows, pools, written }], history: { rows,
// pools, written, byField }, written, cut: null|'budget' }.
export async function sanityFix(c, db, { pools = null, write = false, now = Date.now(), budget = LIMITS.daily } = {}) {
  const nowS = Math.floor(now / 1000), today = dayOf(now);
  const meta = await readMeta(c, db, today);
  let left = budget - meta.written, written = 0, cut = null;
  const rules = [];
  for (const r of FIX_RULES) {
    const [rows, ps] = (await c.raw(db, fixCountSql(r))).rows[0] || [0, 0];
    const x = { id: r.id, rows: Number(rows) || 0, pools: Number(ps) || 0, written: 0 };
    if (write && x.rows && !cut) {
      if (x.rows > left) cut = 'budget';
      else { x.written = written1(await c.query(db, fixSql(r, nowS))); left -= x.written; written += x.written; }
    }
    rules.push(x);
  }
  const history = { rows: 0, pools: 0, written: 0, byField: { fees: 0, volume: 0, tvl: 0 }, asked: 0 };
  if (pools) {
    const hit = new Set();
    for (const x of historyFixes(pools)) {
      history.asked += x.days.length;
      const n = Number((await c.raw(db, historyCountSql(x))).rows[0]?.[0]) || 0;
      if (!n) continue;
      history.rows += n; history.byField[x.field] += n; hit.add(x.pool_id);
      if (write && !cut) {
        if (n > left) cut = 'budget';
        else { const w = written1(await c.query(db, historyFixSql(x, nowS))); history.written += w; left -= w; written += w; }
      }
    }
    history.pools = hit.size;
  }
  if (write && written > 0) {
    await c.query(db, `INSERT INTO meta (k, v, n) VALUES (${sqlStr('w:' + today)}, NULL, ${sqlInt(written)}) ON CONFLICT (k) DO UPDATE SET n = COALESCE(meta.n, 0) + excluded.n`);
  }
  return { rules, history, written, cut };
}
function written1(r) { return isNum(r?.meta?.rows_written) ? r.meta.rows_written : isNum(r?.meta?.changes) ? r.meta.changes : 0; }
export function sanityLines(r, { write = false } = {}) {
  const lines = r.rules.map((x) => `${x.id}: ${fmtN(x.rows)} rows in ${fmtN(x.pools)} pools${write ? `, ${fmtN(x.written)} nulled` : ''}`);
  if (r.history.asked) {
    const b = r.history.byField;
    lines.push(`refused by the gated history.json: ${fmtN(r.history.asked)} pool-day fields asked, D1 holds a figure in ${fmtN(r.history.rows)} (fees ${fmtN(b.fees)}, volume ${fmtN(b.volume)}, TVL ${fmtN(b.tvl)}) in ${fmtN(r.history.pools)} pools${write ? `, ${fmtN(r.history.written)} nulled` : ''}`);
  } else lines.push('refused by the gated history.json: none asked (no history, or nothing refused)');
  lines.push(write ? `written ${fmtN(r.written)} rows${r.cut ? `; stopped by the ${r.cut} cap: run fix again after 00:00 UTC` : '; done'}` : 'audit only: nothing written');
  return lines;
}
const fmtN = (n) => Number(n).toLocaleString('en-US');

// ---- the REST client ---------------------------------------------------------------------------------------------
export class D1Error extends Error {
  constructor(category, status = null) { super(`d1 ${category}`); this.category = category; this.status = status; }
}
// A category word from the status and the API's own error text (matched, never passed on).
export function categoryOf(status, json) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'notfound';
  if (status === 429) return 'rate';
  if (status >= 500) return 'server';
  const text = JSON.stringify(json?.errors || '').slice(0, 2000);
  if (/limit|exceeded|quota/i.test(text)) return 'limit';
  if (/too (big|large|long)|toobig/i.test(text)) return 'size';
  if (/sqlite|syntax|no such|constraint|parse/i.test(text)) return 'sql';
  return 'request';
}
export function makeClient({ accountId, token, fetchImpl = globalThis.fetch, sleep = pause, tries = 3, timeoutMs = 25_000, api = API } = {}) {
  if (!accountId || !token) throw new D1Error('skipped');
  if (!/^[0-9a-f]{32}$/i.test(String(accountId))) throw new D1Error('account');
  const acct = `/accounts/${accountId}`;
  const stats = { calls: 0, retries: 0 };
  async function call(method, path, body) {
    let last = null;
    for (let i = 0; i < tries; i++) {
      if (i) { stats.retries++; await sleep(1000 * 3 ** (i - 1)); }
      let res, json = null;
      stats.calls++;
      try {
        res = await fetchImpl(api + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
        try { json = await res.json(); } catch { json = null; }
      } catch (e) { last = new D1Error(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network'); continue; }
      if (res.ok && json && json.success !== false) return json.result;
      last = new D1Error(res.ok ? 'answer' : categoryOf(res.status, json), res.status);
      if (!(res.status === 429 || res.status >= 500)) throw last; // a bad request is not retried as is
    }
    throw last;
  }
  const one = (result) => {
    const r = Array.isArray(result) ? result[0] : null;
    if (!r || r.success === false) throw new D1Error('answer');
    return r;
  };
  return {
    stats,
    // does the token work? A user token answers /user/tokens/verify, an account token its account's
    async verify() {
      for (const p of ['/user/tokens/verify', `${acct}/tokens/verify`]) {
        try { const r = await call('GET', p); if (r?.status === 'active') return true; } catch (e) { if (!['auth', 'notfound', 'request'].includes(e.category)) throw e; }
      }
      return false;
    },
    // the database's id by its exact name, or null (only names asked for are listed: never another resource)
    async findDb(name = DB_NAME) {
      const r = await call('GET', `${acct}/d1/database?name=${encodeURIComponent(name)}&per_page=100`);
      const hit = (Array.isArray(r) ? r : []).find((d) => d && d.name === name);
      return hit?.uuid ?? null;
    },
    async createDb(name = DB_NAME) {
      if (!/^assim-ls/.test(name)) throw new D1Error('name'); // only ever an assim-ls resource
      const r = await call('POST', `${acct}/d1/database`, { name });
      if (!r?.uuid) throw new D1Error('answer');
      return r.uuid;
    },
    async query(db, sql) { return one(await call('POST', `${acct}/d1/database/${db}/query`, { sql })); },
    async raw(db, sql) {
      const r = one(await call('POST', `${acct}/d1/database/${db}/raw`, { sql }));
      return { columns: r.results?.columns || [], rows: Array.isArray(r.results?.rows) ? r.results.rows : [], meta: r.meta || {} };
    },
  };
}
const written = (r) => (isNum(r?.meta?.rows_written) ? r.meta.rows_written : isNum(r?.meta?.changes) ? r.meta.changes : 0);
const inList = (xs, f = sqlStr) => xs.map((x) => f(x)).join(',');

// ---- the sync --------------------------------------------------------------------------------------------------
export async function poolKeys(c, db, ids) {
  const keys = new Map();
  for (let i = 0; i < ids.length; i += LIMITS.keyGroup) {
    const part = ids.slice(i, i + LIMITS.keyGroup);
    for (const [k, id] of (await c.raw(db, `SELECT pool_key, pool_id FROM pools WHERE pool_id IN (${inList(part, (x) => sqlStr(x, 66))})`)).rows) keys.set(id, Number(k));
  }
  return keys;
}
async function readMeta(c, db, today) {
  const m = new Map((await c.raw(db, `SELECT k, v, n FROM meta WHERE k IN ('sweep', ${sqlStr('w:' + today)})`)).rows.map((r) => [r[0], { v: r[1], n: r[2] }]));
  const sw = m.get('sweep');
  return { written: Number(m.get('w:' + today)?.n) || 0, sweepDay: sw?.v ?? null, sweepNext: Number(sw?.n) || 0 };
}

// One sync: the pass's settled hours, and the sweep's groups. sweep: true (the import: every group from fromGroup), false,
// or 'auto' (the pass: due once a UTC day from 01:00, resumed where the last pass left it). t: the history's own time (its scan's;
// now where not given). dry: nothing is written, only the rows a sweep would send are counted (scripts/d1.mjs import-check).
// Returns counts only: { pools, poolRows, days, hours (rows D1 wrote), daysSent, hoursSent, why: { fresh, source, close, filled }
// (the day rows sent: new; a better source; the same source at a better close; a null filled), sweep, groups, groupsDone, sweepDone,
// cut: null|'time'|'budget', left }
export async function sync(c, db, { history, live = [], exclude = [], gt = null, now, t: histT = now, dry = false, sweep = false, fromGroup = 0, hours = true, passHours = LIMITS.passHours, clock = Date.now,
  deadline = null, passMs = LIMITS.passMs, sweepMs = LIMITS.sweepMs, budget = LIMITS.daily, sweepBudget = LIMITS.daily - LIMITS.reserve } = {}) {
  const t0 = clock(), nowS = Math.floor(t0 / 1000), today = dayOf(now);
  const pools = archivePools(history, live, exclude, gt, histT);
  const r = { pools: pools.length, poolRows: 0, days: 0, hours: 0, daysSent: 0, hoursSent: 0, sweep: false, groups: Math.ceil(pools.length / LIMITS.group), groupsDone: 0, sweepDone: false, cut: null, left: 0, why: { fresh: 0, source: 0, close: 0, filled: 0 } };
  const meta = await readMeta(c, db, today);
  if (sweep === 'auto') {
    const resume = meta.sweepDay === today;
    sweep = new Date(now).getUTCHours() >= LIMITS.sweepFromHour && !(resume && meta.sweepNext >= r.groups);
    fromGroup = resume ? meta.sweepNext : 0;
  }
  r.sweep = !!sweep;
  if (deadline == null) deadline = t0 + (sweep ? sweepMs : passMs);
  let left = budget - meta.written, sweepLeft = sweepBudget - meta.written;
  const run = async (stmts, kind, sweeping) => {
    for (const s of stmts) {
      if (clock() > deadline) { r.cut = 'time'; return false; }
      if (dry) continue;
      if (s.rows > (sweeping ? sweepLeft : left)) { r.cut = 'budget'; return false; }
      const w = written(await c.query(db, s.sql));
      left -= w; sweepLeft -= w; r[kind] += w;
    }
    return true;
  };
  // the pools: new ones first, so every hour row has its key
  let keys = await poolKeys(c, db, pools.map((p) => p.id));
  const fresh = pools.filter((p) => !keys.has(p.id));
  if (fresh.length) {
    const before = left;
    await run(poolStatements(fresh.map((p) => p.meta), nowS), 'poolRows', false);
    if (left !== before) keys = await poolKeys(c, db, pools.map((p) => p.id));
  }
  // the pass: the settled hours of the last few hours (the guard skips what D1 holds)
  const to = Math.floor((now - LIMITS.settleMs) / HOUR) * HOUR + HOUR;
  if (hours && !r.cut) {
    const rows = pools.flatMap((p) => (keys.has(p.id) ? hourRows(keys.get(p.id), p.hp, { from: to - passHours * HOUR, to }) : []));
    r.hoursSent += rows.length;
    await run(hourStatements(rows, nowS), 'hours', false);
  }
  // the sweep, a group of pools at a time: what D1 lacks or holds from a worse source
  const first = sweep ? Math.max(0, fromGroup) : r.groups;
  let g = first;
  for (; g < r.groups && !r.cut; g++) {
    if (clock() > deadline) { r.cut = 'time'; break; }
    if (sweepLeft <= 0 && !dry) { r.cut = 'budget'; break; }
    const part = pools.slice(g * LIMITS.group, (g + 1) * LIMITS.group);
    if (!(await run(poolStatements(part.map((p) => p.meta), nowS), 'poolRows', true))) break;
    const ids = part.map((p) => p.id), ks = part.filter((p) => keys.has(p.id)).map((p) => keys.get(p.id));
    const sd = new Map((await c.raw(db, `SELECT pool_id, day_utc, fees_rank, volume_rank, tvl_rank, price IS NOT NULL, lp_fee_rate IS NOT NULL, valued, fees_usd, volume_usd, tvl_usd FROM pool_day WHERE pool_id IN (${inList(ids, (x) => sqlStr(x, 66))})`)).rows
      .map((x) => [`${x[0]}|${x[1]}`, { fr: x[2], vr: x[3], tr: x[4], hp: !!x[5], hr: !!x[6], va: x[7], fu: x[8], vu: x[9], tu: x[10] }]));
    const days = part.flatMap((p) => dayRows(p.id, p.hp, p.rate, p.valuedAt, p.dyn)).filter((x) => {
      const s = sd.get(`${x.pool_id}|${x.day_utc}`);
      if (!dayUpgrade(x, s)) return false;
      const ups = s ? ['fees', 'volume', 'tvl'].filter((k) => fieldUp(x, s, k)) : [];
      r.why[!s ? 'fresh' : ups.some((k) => x[`${k}_rank`] > s[k[0] + 'r']) ? 'source' : ups.length ? 'close' : 'filled']++;
      return true;
    });
    r.daysSent += days.length;
    if (!(await run(dayStatements(days, nowS), 'days', true))) break;
    if (hours && ks.length) {
      const sh = new Map((await c.raw(db, `SELECT pool_key, hour, fees_rank, sec, span_s, price IS NOT NULL, liquidity IS NOT NULL, parked IS NOT NULL FROM pool_hour WHERE pool_key IN (${inList(ks, sqlInt)}) AND hour >= ${sqlInt(Math.floor((now - 15 * DAY) / HOUR))}`)).rows
        .map((x) => [`${x[0]}|${x[1]}`, { fr: x[2], sec: x[3], span: x[4], hp: !!x[5], hl: !!x[6], hk: !!x[7] }]));
      const hrs = part.flatMap((p) => (keys.has(p.id) ? hourRows(keys.get(p.id), p.hp, { to }) : [])).filter((x) => hourUpgrade(x, sh.get(`${x.pool_key}|${x.hour}`)));
      r.hoursSent += hrs.length;
      if (!(await run(hourStatements(hrs, nowS), 'hours', true))) break;
    }
    r.groupsDone++;
  }
  if (sweep) r.sweepDone = g >= r.groups;
  // what was written today, and where the sweep is (a budget cut ends today's sweep: tomorrow's starts again)
  const total = r.poolRows + r.days + r.hours;
  const marks = [];
  if (total > 0) marks.push(`(${sqlStr('w:' + today)}, NULL, ${sqlInt(total)})`);
  if (sweep) marks.push(`('sweep', ${sqlStr(today)}, ${sqlInt(r.cut === 'budget' ? r.groups : g)})`);
  // a sweep of one history from its first group to its last: that scan's time (seconds), for the cross-check (waitingOf)
  if (sweep && r.sweepDone && first === 0 && r.groups > 0 && isNum(histT)) marks.push(`('swept', ${sqlStr(today)}, ${sqlInt(Math.floor(histT / 1000))})`);
  if (marks.length && !dry) {
    await c.query(db, `INSERT INTO meta (k, v, n) VALUES ${marks.join(', ')} ON CONFLICT (k) DO UPDATE SET `
      + "v = CASE WHEN meta.k IN ('sweep', 'swept') THEN excluded.v ELSE meta.v END, n = CASE WHEN meta.k IN ('sweep', 'swept') THEN excluded.n ELSE COALESCE(meta.n, 0) + excluded.n END");
  }
  if (sweep && r.groups === 0) r.sweepDone = true;
  r.left = Math.max(0, left);
  return r;
}

const fmt = (n) => Number(n).toLocaleString('en-US');
export function passLine(r) {
  const sw = r.sweep ? ` · daily sweep ${r.sweepDone ? 'done' : `${r.groupsDone} more of ${r.groups} pool groups`}` : '';
  return `d1: ${fmt(r.pools)} pools, ${fmt(r.days)} day rows, ${fmt(r.hours)} hour rows written${r.poolRows ? ` (+${fmt(r.poolRows)} pool rows)` : ''}${sw}${r.cut ? ` · stopped by the ${r.cut} cap` : ''}`;
}

// The scanner's call, once a pass after history.json is built. Never throws, never fails the pass: one public line.
// everyH: hours between scans (0: the full pace): the settled hours since the last scan go in, not only the last 4.
export async function d1Pass({ env = process.env, history, live = [], exclude = [], gt = null, now = Date.now(), clock = Date.now, fetchImpl, sleep, everyH = 0 } = {}) {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return { line: 'd1: skipped', skipped: true };
  try {
    const c = makeClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), timeoutMs: 15_000, tries: 2 });
    const db = await c.findDb(DB_NAME);
    if (!db) return { line: 'd1: error nodb', error: 'nodb' };
    const r = await sync(c, db, { history, live, exclude, gt, now, clock, sweep: 'auto', passHours: LIMITS.passHours + Math.max(0, Math.min(24, Math.ceil(everyH) || 0)) });
    return { ...r, line: passLine(r) };
  } catch (e) {
    const cat = e instanceof D1Error ? e.category : 'internal';
    return { line: cat === 'skipped' ? 'd1: skipped' : `d1: error ${cat}`, error: cat };
  }
}
