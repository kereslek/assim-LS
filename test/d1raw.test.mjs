// The raw scraped facts in D1 (lib/d1raw.mjs, db/schema.sql migration 3; docs/DATA.md "D1 raw: the scraped facts"): the tables,
// the write-once rule with ranks on real SQLite (node:sqlite) with planted faults, the rows each cache gives, restore-first (a
// wiped cache filled from D1 with no network call, the readers then asking only what D1 lacked), the write and read budgets, the
// pass's deltas and daily sweep, the backfill job (idempotent, resumable), the archive's sealed copy carrying the raw tables, and
// the scan's wiring. A fake D1 REST API (test/fakes/d1.mjs) and made-up data only (MOCKUP · MADE-UP NUMBERS).
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DAY, HOUR, SCHEMA_FILE, migrate, parseMigrations, statements } from '../lib/d1.mjs';
import { RAW, RAW_TABLES, KINDS, fillExact, lit, makeRawSession, packDays, priceRows, rawStatements, rawUpgrade, selectSql, poolBook, upsertParts } from '../lib/d1raw.mjs';
import { TABLES, checkArchive, compareLive, exportArchive } from '../lib/d1backup.mjs';
import { emptyCache, planDays } from '../lib/exactfees.mjs';
import { gtNeed } from '../lib/feehist.mjs';
import { hourlyHistory, makeHourlyCache } from '../lib/history.mjs';
import { run as runJob } from '../scripts/d1.mjs';
import { ACCT, DBID, ENV, TOKEN, fakeD1 } from './fakes/d1.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const noSql = { skip: !sqlite && 'node:sqlite is not available' };

const NOW = Date.UTC(2026, 11, 20, 3, 10), TODAY = Math.floor(NOW / DAY) * DAY, nowS = Math.floor(NOW / 1000);
const P1 = '0x' + 'a1'.repeat(20), P2 = '0x' + 'b2'.repeat(20), P4 = '0x' + 'c3'.repeat(32), PX = '0x' + 'dd'.repeat(20), PT = '0x' + 'ee'.repeat(20), PU = '0x' + 'f0'.repeat(20);
const T0 = '0x' + '11'.repeat(20), T1 = '0x' + '22'.repeat(20), TX = '0x' + '99'.repeat(20);
const EXCLUDE = [PX, TX.toUpperCase()]; // the owner's leak-sensitive strings (made up): a pool, and a token (any case)
const rng = (seed) => (n) => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lps-d1raw-'));
const d = (k) => TODAY - k * DAY; // k days before today (ms)

// A made-up world of caches (docs/DATA.md shapes): P1 Ethereum v3 with every kind; P2 Base; P4 a v4 id; PX a leak-sensitive pool; PT
// a pool whose token is leak-sensitive; PU a pool not in the pass's list (unknown tokens).
function world({ days = 12 } = {}) {
  const sx = emptyCache(), tv = new Map(), gt = new Map();
  const ex = (k) => (k % 3 === 0 ? [5 + k, 1.5] : k % 3 === 1 ? [6 + k, 1.6, 100 + k] : [7 + k, 1.7, 101 + k, 1 + k, 2 + k, k % 2 ? 3 : null, 4]);
  for (const [id, c] of [[P1, 'ethereum'], [P2, 'base'], [P4, 'ethereum'], [PX, 'ethereum'], [PT, 'ethereum'], [PU, 'ethereum']]) {
    sx.p.set(id, { c, t: NOW, d: new Map(Array.from({ length: days }, (_, i) => [d(i + 1), ex(i)])), s0: null });
    tv.set(id, { c, t: NOW, d: new Map(Array.from({ length: days }, (_, i) => [d(i + 1), i % 2 ? [10 + i, 1.5, 'b', 5 + i, 6 + i] : [10 + i, i === 4 ? null : 1.5, i % 4 ? 'r' : 'm']])) });
    gt.set(id, { t: NOW - HOUR, b: 1, days: new Map([[TODAY, [9, 9]], ...Array.from({ length: days }, (_, i) => [d(i + 1), [i === 2 ? null : 1000 + i, i === 3 ? null : 2 + i / 100]])]) });
  }
  sx.p.get(P1).d.set(d(30), [0, 1.2]); // a quiet day: a read 0 (never confused with missing)
  gt.set('0x' + '0f'.repeat(20), { t: NOW, miss: NOW }); // a pool not on GeckoTerminal: nothing to write
  sx.b.set('ethereum', new Map(Array.from({ length: days }, (_, i) => [d(i + 1), 24_000_000 - i * 7200])));
  sx.b.set('base', new Map(Array.from({ length: 3 }, (_, i) => [d(i + 1), 40_000_000 - i * 43200])));
  const h0 = Math.floor(TODAY / 1000) - 3 * 86400;
  const hourly = {
    [`ethereum:${T0}`]: { t: NOW - HOUR, pts: Array.from({ length: 3 * 24 + 3 }, (_, i) => [h0 + i * 3600, 2 + i / 1000]) }, // 3 settled days, today's 3 hours
    [`ethereum:${TX}`]: { t: NOW, pts: [[h0, 5], [h0 + 86400, 5]] }, // a leak-sensitive token: never written
    [`base:${T1}`]: { t: NOW, pts: [[h0, 1], [h0 + 3600, 1.01]] }, // a day not settled by its own points (no next day's hour): none
  };
  const daily = {
    [`ethereum:${T1}`]: { day: '2026-12-20', t: NOW - 2 * HOUR, src: 'defillama', pts: Array.from({ length: 4 }, (_, i) => [Math.floor(NOW / 1000) - 2 * 3600 - i * 86400, 3 + i]) },
    [`ethereum:${T0}`]: { day: '2026-12-20', t: NOW - 2 * HOUR, src: 'coingecko', pts: Array.from({ length: 30 }, (_, i) => [h0 + 86400 + i * 3600, 2 + i / 100]) },
    [`base:${T0}`]: { day: '2026-12-20', t: NOW, pts: [[h0, 1]] }, // no source named: unknown, never written
  };
  const pools = [P1, P2, P4, PX, PT].map((id) => ({ id, chain: id === P2 ? 'base' : 'ethereum', t0: id === PT ? TX : T0, t1: T1 }));
  return { sx, tv, gt, hourly, daily, pools };
}
async function ready(o = {}) {
  const f = fakeD1(sqlite, o);
  await migrate(f.client(), DBID, { nowS });
  return f;
}
const session = (f, o = {}) => makeRawSession({ env: ENV, fetchImpl: f.fetchImpl, sleep: async () => {}, now: NOW, exclude: EXCLUDE, ...o });
const count = (f, t) => f.one(`SELECT COUNT(*) AS n FROM ${t}`).n;
const write = (f, kind, rows, build = rawStatements) => build(kind, rows, nowS).reduce((n, s) => n + Number(f.db.prepare(s.sql).run().changes), 0);
const PRIVATE = [P1, P2, P4, PX, PT, PU, T0, T1, TX, P1.slice(2, 14), ACCT, TOKEN, DBID, 'SQLITE'];
const clean = (text) => { for (const s of PRIVATE) assert.ok(!String(text).toLowerCase().includes(s.toLowerCase()), `printed: ${s}`); };

test('migration 3: the five raw tables, WITHOUT ROWID with no second index; applied once; a database that has them takes it again unharmed', noSql, async () => {
  const ms = parseMigrations(fs.readFileSync(SCHEMA_FILE, 'utf8')), m3 = ms.find((m) => m.version === 3);
  assert.ok(m3 && m3.statements.length === 5 && m3.statements.every((s) => /^CREATE TABLE IF NOT EXISTS raw_/.test(s)), 'only CREATE TABLE IF NOT EXISTS');
  const f = await ready();
  const raw = f.all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'raw_%' ORDER BY name");
  assert.deepEqual(raw.map((r) => r.name), KINDS.map((k) => RAW_TABLES[k].name).sort());
  assert.ok(raw.every((r) => /WITHOUT ROWID/.test(r.sql)));
  assert.equal(f.all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'raw_%'").length, 0);
  for (const s of m3.statements) f.db.exec(s); // again: nothing changes, nothing breaks
  assert.equal((await migrate(f.client(), DBID, { nowS })).applied, 0);
  // the table specs match the schema's columns exactly (every column written, none unknown)
  for (const k of KINDS) {
    const cols = f.all(`PRAGMA table_info(${RAW_TABLES[k].name})`).map((c) => c.name).filter((c) => c !== 'revisions');
    assert.deepEqual([...cols].sort(), [...RAW_TABLES[k].all].sort(), k);
  }
});

const ex = (o) => ({ chain: 'ethereum', pool_id: P1, day_utc: '2026-12-19', q: 5, px: 1.5, vq: null, f0: null, f1: null, v0: null, v1: null, swaps: null, src: null, rank: 1, read_at: null, ...o });
const got = (f, t, k = P1) => ({ ...f.one(`SELECT * FROM ${t} WHERE ${t === 'raw_price_day' ? 'token' : t === 'raw_day_block' ? 'chain' : 'pool_id'} = '${k}'`) });

test('write-once with ranks: a lower or equal rank never replaces; a higher one does where it has a value; null never replaces a value, a non-zero figure never becomes 0; a null gains a value; rank 0 never sent; a day block never replaced', noSql, async () => {
  const f = await ready();
  assert.equal(write(f, 'exact', [ex()]), 1);
  assert.equal(write(f, 'exact', [ex()]), 0);                                 // the same row again: nothing
  assert.equal(write(f, 'exact', [ex({ q: 99 })]), 0);                        // the same rank, another figure: the first stays
  assert.equal(write(f, 'exact', [ex({ q: 99, vq: 120, rank: 2 })]), 1);      // more of the reading: a higher rank
  assert.deepEqual([got(f, 'raw_exact_day').q, got(f, 'raw_exact_day').vq, got(f, 'raw_exact_day').rank, got(f, 'raw_exact_day').revisions], [99, 120, 2, 1]);
  assert.equal(write(f, 'exact', [ex({ q: 1, rank: 1 })]), 0);                // a lower rank: nothing
  assert.equal(write(f, 'exact', [ex({ q: 0, px: null, vq: 0, f0: 1, f1: 2, rank: 4 })]), 1); // the split, with a 0 and a null
  let r = got(f, 'raw_exact_day');
  assert.deepEqual([r.q, r.px, r.vq, r.f0, r.f1, r.rank], [99, 1.5, 120, 1, 2, 4], 'a non-zero figure never becomes 0; null never replaces a value');
  assert.equal(write(f, 'exact', [ex({ q: 99, vq: 120, f0: 1, f1: 2, rank: 4, swaps: 12, src: 'x' })]), 1); // the same rank: the nulls gain values
  assert.equal(write(f, 'exact', [ex({ q: 99, vq: 120, f0: 1, f1: 2, rank: 4, swaps: 13, src: 'r' })]), 0); // a value held stays
  r = got(f, 'raw_exact_day');
  assert.deepEqual([r.swaps, r.src, r.revisions], [12, 'x', 3]);
  assert.equal(rawStatements('exact', [ex({ rank: 0 }), ex({ pool_id: 'not an id' }), ex({ chain: 'Bad Chain' })], nowS).length, 0, 'rank 0 and malformed keys are never sent');
  // a real 0 is a value: written where nothing was
  assert.equal(write(f, 'exact', [ex({ day_utc: '2026-12-18', q: 0 })]), 1);
  assert.equal(f.one("SELECT q FROM raw_exact_day WHERE day_utc = '2026-12-18'").q, 0);
  // TVL: one reading a day, the first stays; the split re-read replaces it (a higher rank)
  const tv = (o) => ({ chain: 'ethereum', pool_id: P1, day_utc: '2026-12-19', q: 10, px: 1.5, src: 'r', b0: null, b1: null, rank: 1, read_at: null, ...o });
  assert.equal(write(f, 'tvl', [tv()]), 1);
  assert.equal(write(f, 'tvl', [tv({ q: 12, src: 'b' })]), 0);
  assert.equal(write(f, 'tvl', [tv({ q: 11, src: 'b', b0: 5, b1: 6, rank: 2 })]), 1);
  assert.deepEqual([got(f, 'raw_tvl_day').q, got(f, 'raw_tvl_day').src, got(f, 'raw_tvl_day').b0], [11, 'b', 5]);
  // candles: the close alone, then both; a volume alone (rank 1) never replaces them
  const g = (o) => ({ chain: 'ethereum', pool_id: P1, day_utc: '2026-12-19', volume_usd: null, close_usd: 2, base: 1, rank: 1, read_at: null, ...o });
  assert.equal(write(f, 'gt', [g()]), 1);
  assert.equal(write(f, 'gt', [g({ volume_usd: 1000, rank: 2 })]), 1);
  assert.equal(write(f, 'gt', [g({ volume_usd: 7, close_usd: null, rank: 1 })]), 0);
  assert.deepEqual([got(f, 'raw_gt_day').volume_usd, got(f, 'raw_gt_day').close_usd], [1000, 2]);
  // prices: a fuller day of the same source replaces a thinner one, never the reverse; another source is its own row
  const p = (n, src = 'l') => ({ chain: 'ethereum', token: T0, res: 'h', src, day_utc: '2026-12-19', n, pts: JSON.stringify(Array.from({ length: n }, (_, i) => [i * 3600, 2])), rank: n, read_at: nowS });
  assert.equal(write(f, 'price', [p(20)]), 1);
  assert.equal(write(f, 'price', [p(24)]), 1);
  assert.equal(write(f, 'price', [p(10)]), 0);
  assert.equal(write(f, 'price', [p(5, 'c')]), 1);
  assert.deepEqual(f.all("SELECT src, n FROM raw_price_day ORDER BY src").map((x) => [x.src, x.n]), [['c', 5], ['l', 24]]);
  // a day block: found once, never replaced
  assert.equal(write(f, 'block', [{ chain: 'ethereum', day_utc: '2026-12-19', block: 100 }]), 1);
  assert.equal(write(f, 'block', [{ chain: 'ethereum', day_utc: '2026-12-19', block: 101 }]), 0);
  assert.equal(f.one('SELECT block FROM raw_day_block').block, 100);
});

// Random sequences of writes on every ranked table. A downgrade: the rank fell, a value became null, a non-zero figure became 0, or a
// value changed with no higher rank (a null gaining one is not a change of a value).
const KEYS = { exact: { chain: 'ethereum', pool_id: P1 }, tvl: { chain: 'ethereum', pool_id: P1 }, gt: { chain: 'base', pool_id: P2 }, price: { chain: 'ethereum', token: T0, res: 'h', src: 'l' } };
function randRow(kind, rnd, day) {
  const v = () => [null, 0, 1 + rnd(5)][rnd(3)];
  if (kind === 'exact') { const q = 1 + rnd(4), vq = v(), sp = rnd(2); return { ...KEYS.exact, day_utc: day, q: rnd(4) ? q : 0, px: rnd(3) ? 1 + rnd(3) : null, vq, f0: sp ? v() ?? 1 : null, f1: sp ? 1 + rnd(3) : null, v0: sp ? v() : null, v1: null, swaps: rnd(2) ? rnd(30) : null, src: [null, 'r', 'x'][rnd(3)], rank: 1 + (vq != null ? 1 : 0) + (sp ? 2 : 0), read_at: rnd(2) ? 1_790_000_000 + rnd(9) : null }; }
  if (kind === 'tvl') { const sp = rnd(2); return { ...KEYS.tvl, day_utc: day, q: rnd(3) ? 1 + rnd(5) : 0, px: rnd(3) ? 1.5 : null, src: ['r', 'b', 'm'][rnd(3)], b0: sp ? rnd(4) : null, b1: sp ? 1 + rnd(4) : null, rank: sp ? 2 : 1, read_at: rnd(2) ? 1_790_000_000 : null }; }
  if (kind === 'gt') { const a = rnd(3) ? 1 + rnd(9) : null, c = a == null || rnd(2) ? 2 + rnd(3) : null; return { ...KEYS.gt, day_utc: day, volume_usd: a, close_usd: c, base: [null, 0, 1][rnd(3)], rank: (a != null) + (c != null), read_at: rnd(2) ? 1_790_000_000 : null }; }
  const n = 1 + rnd(24); return { ...KEYS.price, day_utc: day, n, pts: JSON.stringify(Array.from({ length: n }, (_, i) => [i * 3600, 1 + rnd(3)])), rank: n, read_at: rnd(2) ? 1_790_000_000 : null };
}
function downgrades(f, kind, build = rawStatements) {
  const T = RAW_TABLES[kind], rnd = rng(kind.length * 7);
  let bad = 0;
  for (let k = 0; k < 40; k++) {
    const day = new Date(d(k + 1)).toISOString().slice(0, 10), where = `${T.key.map((c) => `${c} = ${lit(c, { ...KEYS[kind], day_utc: day }[c])}`).join(' AND ')}`;
    for (let i = 0; i < 10; i++) {
      const row = randRow(kind, rnd, day), before = f.one(`SELECT * FROM ${T.name} WHERE ${where}`);
      write(f, kind, [row], build);
      const after = f.one(`SELECT * FROM ${T.name} WHERE ${where}`);
      if (!before) continue;
      if (after.rank < before.rank) bad++;
      for (const c of T.cols) {
        if (before[c] == null || after[c] === before[c]) continue;
        if (after[c] == null || (after[c] === 0 && before[c] !== 0) || !(row.rank > before.rank)) bad++;
      }
    }
  }
  return bad;
}

test('planted faults: a guard that lets a lower rank, a null or a 0 through, or a same-rank row overwrite, is caught on every table', noSql, async () => {
  for (const kind of ['exact', 'tvl', 'gt', 'price']) assert.equal(downgrades(await ready(), kind), 0, kind);
  const t = RAW_TABLES.exact.name;
  const plant = (from, to) => (kind, rows, s) => rawStatements(kind, rows, s).map((x) => { assert.ok(x.sql.includes(from), 'the plant applies'); return { ...x, sql: x.sql.replaceAll(from, to) }; });
  assert.ok(downgrades(await ready(), 'exact', plant(`CASE WHEN excluded.rank > ${t}.rank THEN`, 'CASE WHEN 1 = 1 THEN')) > 0, 'a same-rank row overwrites');
  assert.ok(downgrades(await ready(), 'exact', plant(`COALESCE(${t}.px, excluded.px)`, 'excluded.px')) > 0, 'null over a value');
  assert.ok(downgrades(await ready(), 'exact', plant(`(excluded.q = 0 AND ${t}.q IS NOT NULL AND ${t}.q <> 0)`, '0')) > 0, 'a 0 over a figure');
  assert.ok(downgrades(await ready(), 'exact', plant(`excluded.rank > ${t}.rank`, `excluded.rank <> ${t}.rank`)) > 0, 'a lower rank overwrites');
  const g = RAW_TABLES.gt.name;
  assert.ok(downgrades(await ready(), 'gt', (k, rows, s) => rawStatements(k, rows, s).map((x) => ({ ...x, sql: x.sql.replaceAll(`COALESCE(${g}.close_usd, excluded.close_usd)`, 'excluded.close_usd') }))) > 0);
});

test('rawUpgrade says exactly what the SQL guard writes (random rows on SQLite, every ranked table)', noSql, async () => {
  for (const kind of ['exact', 'tvl', 'gt', 'price']) {
    const f = await ready(), T = RAW_TABLES[kind], rnd = rng(kind.length * 13);
    for (let i = 0; i < 150; i++) {
      const day = new Date(d(i + 1)).toISOString().slice(0, 10), a = randRow(kind, rnd, day), b = randRow(kind, rnd, day);
      write(f, kind, [a]);
      const held = f.db.prepare(selectSql(kind, a.chain, [a[T.idCol]], day, 'held', ` AND day_utc = '${day}'`)); held.setReturnArrays?.(true);
      const row = held.all()[0], h = Array.isArray(row) ? row : Object.values(row);
      assert.equal(write(f, kind, [b]) === 1, rawUpgrade(kind, b, { rank: Number(h[T.key.length]), nulls: Number(h[T.key.length + 1]) }), `${kind} ${i}`);
    }
  }
});

test('rows from the caches: each source\'s fields and rank, settled days only, swaps and source from the pass; the leak-sensitive pools and tokens and the unknown pools left out; null stays null', noSql, () => {
  const w = world(), s = makeRawSession({ env: {}, now: NOW, exclude: EXCLUDE });
  w.sx.n = new Map([[`${P1}|${d(1)}`, { swaps: 42, via: 'x', at: NOW - 60e3 }]]);
  const r = s.rowsOf(w);
  const ids = (k) => new Set(r[k].map((x) => x.pool_id));
  for (const k of ['exact', 'tvl', 'gt']) assert.deepEqual([...ids(k)].sort(), [P1, P2, P4].sort(), `${k}: the leak-sensitive pool, the pool with a leak-sensitive token and the unknown pool are left out`);
  assert.equal(s.stats().unknown, 3, 'the unknown pool, once in each of sx, tv, gt');
  const e1 = r.exact.filter((x) => x.pool_id === P1);
  assert.equal(e1.length, 13);
  const y = e1.find((x) => x.day_utc === new Date(d(1)).toISOString().slice(0, 10));
  assert.deepEqual([y.q, y.px, y.vq, y.rank, y.swaps, y.src, y.read_at], [5, 1.5, null, 1, 42, 'x', Math.floor((NOW - 60e3) / 1000)]);
  const split = e1.find((x) => x.day_utc === new Date(d(3)).toISOString().slice(0, 10));
  assert.deepEqual([split.vq, split.f0, split.f1, split.v0, split.v1, split.rank, split.swaps], [103, 3, 4, null, 4, 4, null], 'a null in the split stays null');
  assert.equal(e1.find((x) => x.day_utc === new Date(d(30)).toISOString().slice(0, 10)).q, 0, 'a read 0 is a value');
  const t = r.tvl.filter((x) => x.pool_id === P1);
  assert.equal(t.length, 12);
  assert.ok(t.every((x) => x.read_at === null && (x.rank === 2) === (x.b0 != null)));
  assert.equal(t.find((x) => x.day_utc === new Date(d(5)).toISOString().slice(0, 10)).px, null);
  const g = r.gt.filter((x) => x.pool_id === P1);
  assert.equal(g.length, 12, "today's partial candle is never written");
  assert.deepEqual([g.find((x) => x.day_utc === new Date(d(3)).toISOString().slice(0, 10))].map((x) => [x.volume_usd, x.close_usd, x.rank]), [[null, 2.02, 1]]);
  assert.equal(r.block.length, 12 + 3);
  // prices: T0's 3 settled hourly days (not today's 3 hours); CoinGecko's hourly points of T0 (the days before the read's UTC day:
  // its first is partial); DefiLlama's daily points of T1; nothing of the leak-sensitive token, nothing unsettled, no unnamed source
  const key = (x) => `${x.chain}:${x.res}:${x.src}`;
  const by = r.price.reduce((m, x) => m.set(key(x), [...(m.get(key(x)) || []), x]), new Map());
  assert.deepEqual([...by.keys()].sort(), ['ethereum:d:l', 'ethereum:h:c', 'ethereum:h:l']);
  assert.deepEqual(by.get('ethereum:h:l').map((x) => x.n), [24, 24, 24]);
  assert.ok(r.price.every((x) => x.token !== TX && x.day_utc < '2026-12-20'));
  assert.deepEqual(by.get('ethereum:d:l').map((x) => x.n), [1, 1, 1]);
  assert.deepEqual(JSON.parse(by.get('ethereum:h:l')[0].pts)[1], [3600, 2.001]);
  // packDays: a day only once a point at or after its next day's start; each second once
  assert.deepEqual(packDays([[86400 - 3600, 1], [86400, 2], [86400, 3]], 86400).map((x) => [x.day, x.n]), [[0, 1]]);
  assert.deepEqual(packDays([[0, 1]], 86399), []);
  assert.ok(poolBook([{ id: P1, chain: 'ethereum', t0: T0, t1: TX }], [TX.toUpperCase()]).ok(P1) === false);
});

test('restore first: wiped caches are filled from D1 before any network call; the readers then ask only what D1 lacked', noSql, async () => {
  const f = await ready(), w = world();
  assert.equal((await session(f).pass({ src: w, sweep: true })).error, null);
  // a new host: nothing in snapshots.json's caches, an empty hourly cache
  const dir = tmp(), hh = makeHourlyCache(path.join(dir, 'history-1h.json'), { now: NOW });
  const sx = emptyCache(), tv = new Map(), gt = new Map(), mem = path.join(dir, 'd1raw.json');
  const s = session(f, { memoryFile: mem });
  const keys = [`ethereum:${T0}`, `ethereum:${T1}`, `base:${T1}`, `ethereum:${TX}`];
  const back = await s.restoreHourly(hh, keys);
  const snap = await s.restoreSnap({ sx, tv, gt, pools: w.pools });
  assert.equal(f.net.length, 0, 'no network call: D1 only');
  assert.deepEqual([...back], [`ethereum:${T0}`]);
  // the restored entries are the caches' own rows (those D1 holds: the pass's pools, the year)
  for (const id of [P1, P2, P4]) {
    assert.deepEqual([...sx.p.get(id).d].sort((a, b) => a[0] - b[0]), [...w.sx.p.get(id).d].sort((a, b) => a[0] - b[0]), `sx ${id}`);
    assert.deepEqual([...tv.get(id).d].sort((a, b) => a[0] - b[0]), [...w.tv.get(id).d].sort((a, b) => a[0] - b[0]), `tv ${id}`);
    assert.deepEqual([...gt.get(id).days].sort((a, b) => a[0] - b[0]), [...w.gt.get(id).days].filter(([t]) => t < TODAY).sort((a, b) => a[0] - b[0]), `gt ${id}`);
    assert.equal(gt.get(id).b, 1);
  }
  assert.ok(!sx.p.has(PX) && !sx.p.has(PT) && !tv.has(PX), 'nothing asked for a leak-sensitive pool');
  assert.deepEqual([...sx.b.get('ethereum')].sort((a, b) => a[0] - b[0]), [...w.sx.b.get('ethereum')].sort((a, b) => a[0] - b[0]));
  assert.equal(snap.rows, s.stats().restored.exact + s.stats().restored.tvl + s.stats().restored.gt + s.stats().restored.block);
  // the readers: GeckoTerminal nothing (yesterday's candle held), the exact reader none of the days D1 held, the hourly read on from
  // the last restored point (a few hours, not the 31-day first read)
  for (const id of [P1, P2, P4]) assert.equal(gtNeed(gt.get(id), { now: NOW }), null, `gt ${id}`);
  assert.deepEqual(gtNeed(undefined, { now: NOW }).kind, 'full');
  const plan = (c) => planDays([{ id: P1, v: 3, createdAt: d(20) }], c, { last: TODAY / DAY - 1, first: TODAY / DAY - 20 }).wanted;
  assert.equal(plan(emptyCache()), 20);
  assert.equal(plan(sx), 20 - 12, 'only the days D1 lacked');
  const k = `ethereum:${T0}`, last = w.hourly[k].pts.filter(([t]) => (Math.floor(t / 86400) + 1) * 86400 <= Math.floor(TODAY / 1000)).at(-1)[0];
  assert.equal(hh.last(k), last);
  assert.equal(hh.due(k), true);
  const asked = [];
  await hourlyHistory(async (url) => { asked.push(new URL(url)); return { coins: {} }; }, [k], { from: new Map([[k, hh.last(k)]]), now: Math.floor(NOW / 1000), spacingMs: 0 });
  assert.equal(asked.length, 1);
  assert.equal(Number(asked[0].searchParams.get('start')), last);
  assert.ok(Number(asked[0].searchParams.get('span')) <= 5, 'a few hours from the last restored point');
  // asked again: nothing (the entries are there); a key D1 holds nothing of is not asked again for a week
  const n = f.calls.length;
  s.memory.save();
  const s2 = session(f, { memoryFile: mem });
  assert.equal((await s2.restoreHourly(hh, keys)).size, 0);
  assert.equal((await s2.restoreSnap({ sx, tv, gt, pools: w.pools })).rows, 0);
  assert.equal(f.calls.length, n, 'nothing asked: the entries are held, and the keys D1 lacked are remembered');
  clean(s.line() + s2.line());
});

test('restore first, cut by its time cap: the pools left are pending and finished by the next pass, their missing days merged (a day the reader took in between never replaced)', noSql, async () => {
  const f = await ready(), w = world();
  await session(f).pass({ src: w, sweep: true });
  const dir = tmp(), mem = path.join(dir, 'd1raw.json'), sx = emptyCache(), tv = new Map(), gt = new Map();
  let ticks = 0;
  const s1 = session(f, { memoryFile: mem, clock: () => (++ticks > 3 ? Infinity : NOW) });
  await s1.restoreSnap({ sx, tv, gt, pools: w.pools });
  assert.equal(s1.stats().cut, 'time');
  s1.memory.save();
  const missing = [P1, P2, P4].filter((id) => !sx.p.has(id) || !tv.has(id) || !gt.has(id));
  assert.ok(missing.length > 0, 'the cap left some pools');
  // the pass's readers ran meanwhile: each such pool got a day of its own from the network
  const own = [9e9, 9e9];
  for (const id of missing) {
    if (!sx.p.has(id)) sx.p.set(id, { c: 'ethereum', t: NOW, d: new Map([[d(1), own]]), s0: null });
    if (!tv.has(id)) tv.set(id, { c: 'ethereum', t: NOW, d: new Map([[d(1), [9e9, 1, 'r']]]) });
    if (!gt.has(id)) gt.set(id, { t: NOW, b: null, days: new Map([[d(1), [9e9, 9]]]) });
  }
  const s2 = session(f, { memoryFile: mem });
  await s2.restoreSnap({ sx, tv, gt, pools: w.pools });
  assert.equal(s2.stats().cut, null);
  for (const id of [P1, P2, P4]) {
    const held = [...w.sx.p.get(id).d.keys()];
    assert.ok(held.every((t) => sx.p.get(id).d.has(t)), `every day back: ${id}`);
    assert.equal(gt.get(id).b, 1);
  }
  for (const id of missing) assert.equal(sx.p.get(id).d.get(d(1)), own, 'the reader\'s day stays');
  // the third pass: nothing pending, nothing asked
  s2.memory.save();
  const n = f.calls.length;
  await session(f, { memoryFile: mem }).restoreSnap({ sx, tv, gt, pools: w.pools });
  assert.equal(f.calls.length, n);
});

// The readers' work after a cold start: GeckoTerminal pools to fetch, exact pool-days to read, hourly points to read.
async function readersNeed(f, w, restore) {
  const dir = tmp(), hh = makeHourlyCache(path.join(dir, 'h.json'), { now: NOW }), sx = emptyCache(), tv = new Map(), gt = new Map();
  await restore(session(f), { hh, sx, tv, gt, pools: w.pools });
  const k = `ethereum:${T0}`, from = hh.last(k) ?? Math.floor(NOW / 1000) - 31 * 86400;
  return [P1, P2, P4].filter((id) => gtNeed(gt.get(id), { now: NOW })).length
    + planDays([{ id: P1, v: 3, createdAt: d(20) }], sx, { last: TODAY / DAY - 1, first: TODAY / DAY - 20 }).wanted
    + Math.floor((Math.floor(NOW / 1000) - from) / 3600);
}
test('planted fault: restore ignored (the readers would fetch what D1 holds) is caught', noSql, async () => {
  const f = await ready(), w = world();
  await session(f).pass({ src: w, sweep: true });
  const real = async (s, c) => { await s.restoreHourly(c.hh, [`ethereum:${T0}`]); await s.restoreSnap(c); };
  const ignored = async () => {};
  const a = await readersNeed(f, w, real), b = await readersNeed(f, w, ignored);
  assert.ok(a <= 3 + 8 + 4, `restored: ${a}`);
  assert.ok(b > 3 * a, `ignored: ${b} vs ${a}`);
});

test('budgets: the day\'s raw write cap, the account\'s total with the archive\'s reserve, the pass cap, and the read caps each stop before a statement or query would pass them; the counters land in meta', noSql, async () => {
  const w = world();
  const total = (() => { const r = makeRawSession({ env: {}, now: NOW, exclude: EXCLUDE }).rowsOf(w); return KINDS.reduce((a, k) => a + r[k].length, 0); })();
  const today = '2026-12-20';
  // the raw day cap: 10 rows left today
  let f = await ready();
  f.db.exec(`INSERT INTO meta (k, v, n) VALUES ('rw:${today}', NULL, ${RAW.daily - 10}), ('w:${today}', NULL, ${RAW.daily - 10})`);
  let r = await session(f).pass({ src: w, sweep: true });
  assert.equal(r.cut, 'budget');
  assert.ok(KINDS.reduce((a, k) => a + r.written[k], 0) <= 10);
  assert.ok(f.one(`SELECT n FROM meta WHERE k = 'rw:${today}'`).n <= RAW.daily);
  // the account's total: the archive's writers left 5 rows under the line raw writes never pass
  f = await ready();
  f.db.exec(`INSERT INTO meta (k, v, n) VALUES ('w:${today}', NULL, ${RAW.account - 5})`);
  r = await session(f).pass({ src: w, sweep: true });
  assert.equal(r.cut, 'budget');
  assert.ok(f.one(`SELECT n FROM meta WHERE k = 'w:${today}'`).n <= RAW.account);
  // the pass cap
  f = await ready();
  r = await session(f, { budget: { pass: 7 } }).pass({ src: w, sweep: true });
  assert.ok(KINDS.reduce((a, k) => a + r.written[k], 0) <= 7);
  assert.equal(r.cut, 'budget');
  // everything within the caps: all written, and the day's counters (w: the account's, rw: the raw tables', rr: rows read)
  f = await ready();
  r = await session(f).pass({ src: w, sweep: true });
  assert.equal(KINDS.reduce((a, k) => a + r.written[k], 0), total);
  assert.equal(f.one(`SELECT n FROM meta WHERE k = 'rw:${today}'`).n, total);
  assert.equal(f.one(`SELECT n FROM meta WHERE k = 'w:${today}'`).n, total);
  assert.equal(f.one(`SELECT n FROM meta WHERE k = 'rr:${today}'`).n, r.read);
  // the read caps: the day's reads spent (no query sent), a pass's after its first query
  f.db.exec(`UPDATE meta SET n = ${RAW.readDaily} WHERE k = 'rr:${today}'`);
  const cold = { sx: emptyCache(), tv: new Map(), gt: new Map(), pools: w.pools };
  let s = session(f);
  const before = f.sqls().length;
  assert.equal((await s.restoreSnap(cold)).rows, 0);
  assert.equal(s.stats().cut, 'read');
  assert.deepEqual(f.sqls().slice(before).filter((q) => /FROM raw_/.test(q)), [], 'no raw query sent');
  f.db.exec(`UPDATE meta SET n = 0 WHERE k = 'rr:${today}'`);
  const metaRows = f.one(`SELECT COUNT(*) AS n FROM meta WHERE k IN ('rsweep', 'w:${today}', 'rw:${today}', 'rr:${today}')`).n;
  s = session(f, { budget: { readPass: metaRows + 1 } }); // the day's meta rows, then one query's rows
  const mark = f.sqls().length;
  await s.restoreSnap(cold);
  assert.equal(s.stats().cut, 'read');
  assert.equal(f.sqls().slice(mark).filter((q) => /FROM raw_/.test(q)).length, 1, 'one query, then the cap');
});

test('planted fault: a budget ignored is caught (the day\'s raw rows past the cap)', noSql, async () => {
  const over = async (budget) => {
    const f = await ready(), today = '2026-12-20';
    f.db.exec(`INSERT INTO meta (k, v, n) VALUES ('rw:${today}', NULL, ${RAW.daily - 10}), ('w:${today}', NULL, ${RAW.daily - 10})`);
    await session(f, { budget }).pass({ src: world(), sweep: true });
    return f.one(`SELECT n FROM meta WHERE k = 'rw:${today}'`).n > RAW.daily;
  };
  assert.equal(await over({}), false);
  assert.equal(await over({ daily: Infinity, account: Infinity }), true);
});

test('the pass: its deltas only (with read times), the daily sweep from 02:00 once a day and resumed after a cut; never fails', noSql, async () => {
  const f = await ready(), w = world(), early = Date.UTC(2026, 11, 20, 1, 30);
  // before 02:00: the deltas alone
  const s0 = makeRawSession({ env: ENV, fetchImpl: f.fetchImpl, now: early, exclude: EXCLUDE });
  const base = s0.base(w);
  w.sx.p.get(P1).d.set(d(20), [3, 1.1, 30]); w.sx.n = new Map([[`${P1}|${d(20)}`, { swaps: 7, via: 'r', at: early - 60e3 }]]);
  w.tv.get(P2).d.set(d(20), [9, 1.2, 'r']);
  w.gt.get(P4).days.set(d(20), [500, 3]); w.gt.get(P4).t = early - 5 * 60e3;
  let r = await s0.pass({ src: w, since: base, at: early });
  assert.deepEqual(r.written, { exact: 1, tvl: 1, price: 0, gt: 1, block: 0 });
  assert.equal(r.sweep, null, 'no sweep before 02:00');
  assert.deepEqual({ ...f.one(`SELECT swaps, src, read_at FROM raw_exact_day WHERE pool_id = '${P1}'`) }, { swaps: 7, src: 'r', read_at: Math.floor((early - 60e3) / 1000) });
  assert.equal(f.one(`SELECT read_at FROM raw_tvl_day WHERE pool_id = '${P2}'`).read_at, Math.floor(early / 1000));
  assert.equal(f.one(`SELECT read_at FROM raw_gt_day WHERE pool_id = '${P4}'`).read_at, Math.floor((early - 5 * 60e3) / 1000));
  assert.match(r.line, /^d1 raw: 3 rows written \(1 exact days, 1 tvl, 0 prices, 1 gt, 0 blocks\) · 0 rows restored · budget today 3 of 30,000 written, \d+ of 1,000,000 read$/);
  // 02:10: the sweep, cut by the time cap after its first steps, then resumed by the next pass where it stopped
  let t = Date.UTC(2026, 11, 20, 2, 10), ticks = 0;
  const cutClock = () => (++ticks > 6 ? Infinity : t);
  r = await makeRawSession({ env: ENV, fetchImpl: f.fetchImpl, now: t, exclude: EXCLUDE, clock: cutClock }).pass({ src: w, since: s0.base(w) });
  assert.equal(r.cut, 'time');
  assert.ok(r.sweep && !r.sweep.done && r.sweep.next > 0);
  assert.equal(f.one("SELECT v FROM meta WHERE k = 'rsweep'").v, '2026-12-20');
  const at = f.one("SELECT n FROM meta WHERE k = 'rsweep'").n;
  r = await makeRawSession({ env: ENV, fetchImpl: f.fetchImpl, now: t + 6 * 60e3, exclude: EXCLUDE }).pass({ src: w, since: s0.base(w) });
  assert.equal(r.sweep.from, at);
  assert.equal(r.sweep.done, true);
  const all = makeRawSession({ env: {}, now: NOW, exclude: EXCLUDE }).rowsOf(w);
  for (const k of KINDS) assert.equal(count(f, RAW_TABLES[k].name), all[k].length, k);
  // the next pass the same day: the sweep is done; nothing read but the day's meta
  const n = f.sqls().length;
  r = await makeRawSession({ env: ENV, fetchImpl: f.fetchImpl, now: t + 12 * 60e3, exclude: EXCLUDE }).pass({ src: w, since: s0.base(w) });
  assert.equal(r.sweep, null);
  assert.equal(f.sqls().slice(n).filter((q) => /FROM raw_/.test(q)).length, 0);
  // never fails: no secrets (nothing asked), no database, the network down, a broken answer
  let called = 0;
  const none = await makeRawSession({ env: {}, fetchImpl: async () => { called++; throw new Error('x'); }, now: NOW }).pass({ src: w });
  assert.equal(none.line, 'd1 raw: skipped');
  assert.equal(called, 0);
  const nodb = fakeD1(sqlite, { dbExists: false });
  assert.match((await session(nodb).pass({ src: w })).line, /^d1 raw: error nodb · /);
  assert.match((await makeRawSession({ env: ENV, fetchImpl: async () => { throw new TypeError('fetch failed'); }, sleep: async () => {}, now: NOW }).pass({ src: w })).line, /^d1 raw: error network · /);
  let armed = false;
  const broken = await ready({ fail: (u, o, k) => (armed && k % 3 === 0 ? { ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } } : null) });
  armed = true;
  const br = await session(broken).pass({ src: w, sweep: true });
  assert.match(br.line, /^d1 raw: error [a-z]+ · /);
  const sessErr = session(broken);
  assert.equal((await sessErr.restoreSnap({ sx: emptyCache(), tv: new Map(), gt: new Map(), pools: w.pools })).rows >= 0, true);
  clean([r.line, br.line].join('\n'));
});

test('the backfill job (d1.mjs raw-backfill): refuses before migration 3; writes the caches\' rows once (a second run writes 0); a budget cut resumes the next day; counts only', noSql, async () => {
  const w = world(), lines = [], say = (s) => lines.push(String(s));
  const job = (f, now = NOW) => runJob('raw-backfill', { env: ENV, fetchImpl: f.fetchImpl, say, now, clock: () => now, args: { loadRaw: async () => ({ ...w, exclude: EXCLUDE, cache: { daily: true, hourly: true } }) } });
  // a database before migration 3
  const old = fakeD1(sqlite), text = fs.readFileSync(SCHEMA_FILE, 'utf8').split('-- migration: 3')[0];
  await migrate(old.client(), DBID, { text, nowS });
  assert.equal(await job(old), 1);
  assert.ok(lines.at(-1).includes('schema version 2: the raw tables come with migration 3; run d1 setup first; nothing written'));
  const f = await ready();
  lines.length = 0;
  assert.equal(await job(f), 0, lines.join('\n'));
  const all = makeRawSession({ env: {}, now: NOW, exclude: EXCLUDE }).rowsOf(w);
  assert.ok(lines.some((l) => l.includes(`written ${all.exact.length} exact, ${all.tvl.length} tvl, ${all.price.length} price, ${all.gt.length} gt, ${all.block.length} block`)), lines.join('\n'));
  assert.ok(lines.some((l) => l.endsWith('complete: every step of the sweep done')));
  assert.ok(lines.some((l) => l.startsWith('D1 holds: raw_exact_day ')), lines.join('\n'));
  assert.ok(lines.some((l) => /pools known 5 from live\.json and 0 more from the archive's pools table; 3 pool entries left out/.test(l)), lines.join('\n'));
  // a cached pool live.json no longer lists: known from the archive's own pools table (chain and tokens), so its rows go too
  const h = await ready();
  h.db.prepare('INSERT INTO pools (pool_id, chain, token0, token1, written_at) VALUES (?, ?, ?, ?, ?)').run(PU, 'ethereum', T0, T1, nowS);
  lines.length = 0;
  assert.equal(await job(h), 0);
  assert.ok(lines.some((l) => /pools known 5 from live\.json and 1 more from the archive's pools table; 0 pool entries left out/.test(l)), lines.join('\n'));
  assert.equal(h.one(`SELECT COUNT(*) AS n FROM raw_exact_day WHERE pool_id = '${PU}'`).n, w.sx.p.get(PU).d.size);
  clean(lines.join('\n'));
  lines.length = 0;
  assert.equal(await job(f, NOW + 60e3), 0);
  assert.ok(lines.some((l) => l.includes('written 0 exact, 0 tvl, 0 price, 0 gt, 0 block')), 'idempotent: the second run writes 0');
  for (const k of KINDS) assert.equal(count(f, RAW_TABLES[k].name), all[k].length);
  // a budget cut: the day's raw rows nearly spent; the next UTC day it resumes and completes
  const g = await ready();
  g.db.exec(`INSERT INTO meta (k, v, n) VALUES ('rw:2026-12-20', NULL, ${RAW.daily - 20})`);
  lines.length = 0;
  assert.equal(await job(g), 0);
  assert.ok(lines.some((l) => /stopped by the budget cap after \d+ of \d+ steps: run raw-backfill again after 00:00 UTC/.test(l)), lines.join('\n'));
  lines.length = 0;
  assert.equal(await job(g, NOW + DAY), 0);
  assert.ok(lines.some((l) => l.endsWith('complete: every step of the sweep done')));
  const next = makeRawSession({ env: {}, now: NOW + DAY, exclude: EXCLUDE }).rowsOf(w); // a day on, yesterday's candle has settled too
  assert.equal(KINDS.reduce((a, k) => a + count(g, RAW_TABLES[k].name), 0), KINDS.reduce((a, k) => a + next[k].length, 0));
  assert.equal(next.gt.length, all.gt.length + 3);
});

test('the archive\'s sealed copy carries the raw tables; a copy from before migration 3 checks and compares cleanly with a database that has them; the raw counters are bookkeeping', noSql, async () => {
  const f = await ready(), w = world();
  for (const p of w.pools) f.db.prepare('INSERT INTO pools (pool_id, chain, written_at) VALUES (?, ?, ?)').run(p.id, p.chain, nowS); // the archive's pools (the estimate seeks by them)
  await session(f).pass({ src: w, sweep: true });
  const { archive, stats } = await exportArchive(f.client(), DBID, { clock: () => NOW });
  for (const k of KINDS) assert.equal(archive.tables.find((t) => t.name === RAW_TABLES[k].name).n, count(f, RAW_TABLES[k].name), k);
  assert.ok(checkArchive(archive).ok);
  assert.ok(stats.estimate >= archive.tables.reduce((a, t) => a + t.n, 0), 'the estimate is an upper bound, the raw rows seen');
  // later passes: new rows, an upgrade (revised), the day's counters moved: the copy still matches the database
  await session(f, { now: NOW + 60e3 }).pass({ src: { ...w, sx: (() => { const c = emptyCache(); c.p.set(P1, { c: 'ethereum', t: NOW, d: new Map([[d(40), [1, 1]]]) }); return c; })() }, sweep: true });
  f.db.exec(`UPDATE raw_exact_day SET vq = 1, rank = 2, revisions = revisions + 1 WHERE pool_id = '${P2}' AND rank = 1 AND day_utc = (SELECT MIN(day_utc) FROM raw_exact_day WHERE pool_id = '${P2}' AND rank = 1)`);
  const cmp = await compareLive(f.client(), DBID, archive);
  assert.ok(cmp.ok, JSON.stringify(cmp.tables.filter((t) => !t.ok)));
  assert.equal(cmp.tables.find((t) => t.name === 'raw_exact_day').revisedSince, 1);
  assert.ok(cmp.tables.find((t) => t.name === 'meta').bookkeeping >= 2);
  // a database before migration 3: its copy lacks the raw tables, and is whole
  const old = fakeD1(sqlite), text = fs.readFileSync(SCHEMA_FILE, 'utf8').split('-- migration: 3')[0];
  await migrate(old.client(), DBID, { text, nowS });
  const before = (await exportArchive(old.client(), DBID, { clock: () => NOW })).archive;
  assert.ok(!before.tables.some((t) => t.name.startsWith('raw_')) && checkArchive(before).ok);
  await migrate(old.client(), DBID, { nowS });
  await session(old).pass({ src: w, sweep: true });
  const c2 = await compareLive(old.client(), DBID, before);
  assert.ok(c2.ok && c2.tables.filter((t) => t.notInCopy && t.name.startsWith('raw_')).length === 5);
  // a lost raw table (in the copy's schema, not among its tables) is caught
  const lost = JSON.parse(JSON.stringify(archive)); lost.tables = lost.tables.filter((t) => t.name !== 'raw_tvl_day');
  assert.deepEqual(checkArchive(lost).problems, ['raw_tvl_day: missing']);
  assert.equal(TABLES.filter((t) => t.since === 3).length, 5);
});

test('the scan: the restores run before the readers they spare, the writes after the sealed files; the public line counts only', () => {
  const src = fs.readFileSync(new URL('../scripts/scan.mjs', import.meta.url), 'utf8');
  const order = (s) => {
    const at = (x) => { const i = s.indexOf(x); assert.ok(i >= 0, x); return i; };
    return at('raw.restoreHourly(hhcache, histKeys)') < at('hourlyHistory(getJson, hDue')
      && at('raw.restoreSnap({ sx: sxCache, tv: tvCache, gt: gtCache, pools: rawPools })') < at('fetchVolumes(getJson, gtPools')
      && at('raw.restoreSnap(') < at('touchTv(tvCache, mapped, passT)') && at('raw.restoreSnap(') < at('exactFeesChain({ chain: X.CH.id')
      && at("store.put('snapshots.json'") < at('raw.pass({ src:');
  };
  assert.ok(order(src));
  // planted: the restore moved after the reader is caught
  const moved = src.replace('raw.restoreSnap({ sx: sxCache, tv: tvCache, gt: gtCache, pools: rawPools })', 'null').replace("store.put('snapshots.json'", "raw.restoreSnap({ sx: sxCache, tv: tvCache, gt: gtCache, pools: rawPools }); store.put('snapshots.json'");
  assert.equal(order(moved), false);
  assert.match(src, /rawRestored > 0 \|\| sig\(snapsKeep\)/, 'a restore rewrites the sealed snapshots and history');
  const loop = fs.readFileSync(new URL('../.github/workflows/loop.yml', import.meta.url), 'utf8');
  assert.match(loop, /CF_ACCOUNT_ID: \$\{\{ secrets\.CF_ACCOUNT_ID \}\}/);
  // the statements stay within D1's limits
  const many = Array.from({ length: 2000 }, (_, i) => ({ chain: 'ethereum', token: T0, res: 'h', src: 'l', day_utc: new Date(d(i)).toISOString().slice(0, 10), n: 24, pts: JSON.stringify(Array.from({ length: 24 }, (_, j) => [j * 3600, 1234.567891 + j])), rank: 24, read_at: nowS }));
  for (const s of rawStatements('price', many, nowS)) assert.ok(Buffer.byteLength(s.sql) < 100_000 && s.rows <= 400);
  assert.ok(upsertParts(RAW_TABLES.exact).tail.length < 4000);
  assert.ok(statements);
});
