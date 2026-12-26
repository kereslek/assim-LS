// The archive keeps a day at its own settled close (26 Dec 2026; lib/d1.mjs valuedFrom, lib/feehist.mjs closeSettled, docs/DATA.md
// "D1 archive"). The daily sweep takes yesterday from 01:00 UTC, before most pools' candle of yesterday is in: the figure is valued
// at the close of the day before, and until 26 Dec 2026 the archive froze it so (verify run 51957931201: 103 of 1,000 days). Also
// the days waiting for a sweep (waitingOf), what a sweep would write (import-check) and the days of pools that left the list
// (lib/d1revalue.mjs). Real SQLite, the history's own code, planted faults. MOCKUP · MADE-UP NUMBERS.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import { DAY, HOUR, LIMITS, compareDays, compareLines, dayRows, dayStatements, makeClient, migrate, neighbourOf, sync, valuedFrom, waitingOf } from '../lib/d1.mjs';
import { FEEHIST, closeNear, closeSettled, feeYear, fetchVolumes, packGt, unpackGt } from '../lib/feehist.mjs';
import { volTvlYear } from '../lib/tvlhist.mjs';
import { fillGt } from '../lib/d1raw.mjs';
import { closesOf, revalue, revalueLines, revaluePool } from '../lib/d1revalue.mjs';
import { judgeWrites, pricePath } from '../lib/d1writes.mjs';
import { run as runJob } from '../scripts/d1.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const noSql = { skip: !sqlite && 'node:sqlite is not available' };
const ACCT = '0123456789abcdef0123456789abcdef', TOKEN = 'made-up-token-value-xyz', ENV = { CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN };
const P1 = '0x' + 'a1'.repeat(20), P2 = '0x' + 'b2'.repeat(20), T0 = '0x' + '1'.repeat(40), T1 = '0x' + '2'.repeat(40);
const D = (s) => Date.parse(`2026-12-${s}Z`), day = (n) => Date.UTC(2026, 11, n), noSleep = async () => {};
const live = [P1, P2].map((id) => ({ id, chain: 'base', dex: 'uniswap', v: 3, feeTier: 0.003, lpKeeps: 1, t0: { sym: 'WETH', addr: T0 }, t1: { sym: 'AAA', addr: T1 }, createdAt: day(1) }));

async function d1() {
  const db = new sqlite.DatabaseSync(':memory:'), res = (body, status = 200) => ({ ok: status < 400, status, json: async () => body }), sent = [];
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url);
    if (/\/d1\/database$/.test(u.pathname)) return res({ success: true, result: [{ uuid: 'db-1', name: 'assim-ls-archive' }] });
    const { sql } = JSON.parse(o.body), st = db.prepare(sql);
    if (/^\s*select/i.test(sql)) { const rows = st.all(); return res({ success: true, result: [{ success: true, results: u.pathname.endsWith('raw') ? { columns: Object.keys(rows[0] || {}), rows: rows.map((r) => Object.values(r)) } : rows, meta: {} }] }); }
    sent.push(sql);
    return res({ success: true, result: [{ success: true, results: [], meta: { rows_written: st.run().changes } }] });
  };
  const c = makeClient({ accountId: ACCT, token: TOKEN, fetchImpl, sleep: noSleep });
  await migrate(c, 'db-1', {});
  sent.length = 0;
  return { db, c, fetchImpl, sent, all: (sql) => db.prepare(sql).all().map((r) => ({ ...r })), one: (sql) => ({ ...db.prepare(sql).get() }) };
}

// A pool's history as the scan makes it, from its caches: WETH (token0, GeckoTerminal's base) / AAA, 18 decimals each, 1,000 AAA a
// WETH; each day 2 AAA of fees and 700 of volume from the swaps, 5e5 AAA held at its end. closes: the candle closes held (USD per
// WETH) by day; read: when GeckoTerminal last answered.
const PX = 1000, AAA = 1e18;
const caches = (closes, read, days) => ({
  gt: { t: read, b: 0, days: new Map(Object.entries(closes).map(([d, c]) => [day(+d), [1e6, c]])) },
  sx: { t: read, d: new Map(days.map((d) => [day(d), [2 * AAA, PX, 700 * AAA]])), s0: day(days[0]) },
  tv: { t: read, d: new Map(days.map((d) => [day(d), [5e5 * AAA, PX, 'b']])) },
});
function history(x, now, usd1 = 3) {
  const pool = { d0: 18, d1: 18, rate: 0.003, dyn: false, usd0: 1000 * usd1, usd1, pxNow: PX, createdAt: x.from ?? null };
  const fy = feeYear({ series: { h: [], d: [] }, gt: x.gt, sx: x.sx, pool, now });
  const vt = volTvlYear({ y: fy.y, gt: x.gt, sx: x.sx, tv: x.tv, pool: { ...pool, v: 3 }, now });
  return { h: [], d: [], y: fy.y, yv: vt.yv, yt: vt.yt };
}
const usdOf = (aaa, close) => Number(((aaa / PX) * close).toPrecision(4));

test('yesterday, swept before its candle came in, takes its own close with the next sweep and then never moves (the old rule froze it at the day before\'s)', noSql, async () => {
  const f = await d1();
  // 11 Dec 01:10: the candles of 8 and 9 Dec are in, the 10th's is not: the 10th is valued at the 9th's close
  const x1 = caches({ 8: 2000, 9: 2100 }, D('10T00:40:00'), [8, 9, 10]), now1 = D('11T01:10:00');
  const s1 = await sync(f.c, 'db-1', { history: { [P1]: history(x1, now1) }, live, gt: new Map([[P1, x1.gt]]), now: now1, sweep: 'auto', clock: () => now1 });
  assert.equal(s1.days, 3);
  const row = (d) => f.one(`SELECT fees_usd f, volume_usd v, tvl_usd t, valued, revisions r FROM pool_day WHERE day_utc = '2026-12-${d}'`);
  assert.deepEqual(row('10'), { f: usdOf(2, 2100), v: usdOf(700, 2100), t: usdOf(5e5, 2100), valued: 1, r: 0 });
  assert.equal(row('08').valued, 2, 'read a day after it closed: settled');
  // the 10th closed at 1890, 10% lower: the next day's sweep brings it
  const x2 = caches({ 8: 2000, 9: 2100, 10: 1890, 11: 1900 }, D('12T00:40:00'), [8, 9, 10, 11]), now2 = D('12T01:10:00'), h2 = { [P1]: history(x2, now2) }, gt2 = new Map([[P1, x2.gt]]);
  const s2 = await sync(f.c, 'db-1', { history: h2, live, gt: gt2, now: now2, sweep: 'auto', clock: () => now2 });
  assert.deepEqual(s2.why, { fresh: 1, source: 0, close: 1, filled: 0 });
  assert.deepEqual(row('10'), { f: usdOf(2, 1890), v: usdOf(700, 1890), t: usdOf(5e5, 1890), valued: 2, r: 1 }, 'the day\'s own close');
  // a close that moves after it settled moves nothing in the archive
  const x3 = caches({ 8: 2000, 9: 2100, 10: 1700, 11: 1900 }, D('13T00:40:00'), [8, 9, 10, 11]), now3 = D('13T01:10:00');
  await sync(f.c, 'db-1', { history: { [P1]: history(x3, now3) }, live, gt: new Map([[P1, x3.gt]]), now: now3, sweep: 'auto', clock: () => now3 });
  assert.deepEqual(row('10').f, usdOf(2, 1890));
  // and a pass that has lost the candle never takes the settled figure back
  const x4 = caches({ 8: 2000, 9: 2100 }, D('14T00:40:00'), [8, 9, 10, 11]), now4 = D('14T01:10:00');
  await sync(f.c, 'db-1', { history: { [P1]: history(x4, now4) }, live, gt: new Map([[P1, x4.gt]]), now: now4, sweep: 'auto', clock: () => now4 });
  assert.deepEqual([row('10').f, row('10').valued], [usdOf(2, 1890), 2]);
});

test('the rows the old rule left (valued 1 at a neighbour\'s close) heal with one sweep; import-check counts them first and writes nothing; verify fails before, passes after', noSql, async () => {
  const f = await d1(), ds = Array.from({ length: 19 }, (_, i) => i + 3), closes = Object.fromEntries([2, ...ds].map((d) => [d, 2000 + 37 * ((d * 7) % 11)])), now = D('22T05:55:00');
  const x = caches(closes, D('22T00:40:00'), ds), h = { [P1]: history(x, now) }, gt = new Map([[P1, x.gt]]), load = async () => ({ history: h, live, exclude: [], gt, t: now, liveT: null });
  // the archive as the old sweeps left it: each day at the close of the day before, marked 1
  const old = dayRows(P1, h[P1], 0.003, () => 1).map((r) => { const t = Date.parse(r.day_utc), c = closes[new Date(t - DAY).getUTCDate()]; return { ...r, fees_usd: usdOf(2, c), volume_usd: usdOf(700, c), tvl_usd: usdOf(5e5, c) }; });
  await f.c.query('db-1', `INSERT INTO pools (pool_id, chain, written_at) VALUES ('${P1}', 'base', 1)`);
  for (const s of dayStatements(old, 1)) await f.c.query('db-1', s.sql);
  const out = [], job = (mode) => runJob(mode, { env: ENV, fetchImpl: f.fetchImpl, say: (s) => out.push(s), load, now, clock: () => now });
  assert.equal(await job('verify'), 1);
  const text = () => out.join('\n');
  assert.match(text(), /figures D1 took at a close that say otherwise now: 45: 45 exactly at the close of the day before, 0 of 2 or 3 days before/, 'the cause, proven figure by figure');
  assert.match(text(), /waiting for the next sweep: 15 of 15 \(no whole sweep recorded yet; at most 5\.0%, none of them between days D1 holds\): FAIL/);
  f.sent.length = 0; out.length = 0;
  assert.equal(await job('import-check'), 0);
  assert.match(text(), /a sweep would send 18 day rows: 0 new, 0 from a better source, 18 valued at a better close/); // yesterday's candle was read once only
  assert.equal(f.sent.length, 0, 'read-only');
  out.length = 0;
  assert.equal(await job('import'), 0);
  assert.equal(await job('verify'), 0);
  assert.match(text(), /the last whole sweep took this very history; at most none\): pass/);
  assert.deepEqual(f.all('SELECT fees_usd FROM pool_day ORDER BY day_utc').map((r) => r.fees_usd), ds.map((d) => usdOf(2, closes[d === 21 ? 20 : d])));
  // a planted fault: the writer loses a day; after a sweep of this very history nothing may be missing
  f.db.prepare("DELETE FROM pool_day WHERE day_utc = '2026-12-09'").run();
  out.length = 0;
  assert.equal(await job('verify'), 1);
  assert.match(text(), /days D1 lacks: 1: 0 before the pool's first day in D1 .*, 0 after its last .*, 1 between days it holds/);
  assert.ok(!/0x[0-9a-f]/i.test(text()));
});

test('closeSettled and valuedFrom: a day\'s own close once read a day later; a neighbour\'s only when nothing nearer can still come; the market\'s days a week later', () => {
  const E = (closes, t, o = {}) => ({ t, b: 0, days: new Map(Object.entries(closes).map(([d, c]) => [day(+d), [1, c]])), ...o }), at = (e, d) => valuedFrom(e)(day(d));
  assert.equal(at(E({ 9: 5, 10: 6 }, D('11T00:40:00')), 10), 1, 'read once, minutes after its close');
  assert.equal(at(E({ 9: 5, 10: 6 }, D('12T00:40:00')), 10), 2);
  assert.equal(at(E({ 9: 5 }, D('10T00:40:00')), 10), 1, 'the 10th is not over: the 9th stands in');
  assert.equal(at(E({ 9: 5 }, D('12T00:40:00')), 10), 2, 'no candle for the 10th a day after it closed: nobody traded, the 9th it is');
  assert.equal(at(E({ 8: 5 }, D('12T00:40:00')), 10), 1, 'the 9th has none, the 11th may still come and is nearer than the 8th');
  assert.equal(at(E({ 8: 5 }, D('13T00:40:00')), 10), 2);
  assert.equal(at(E({ 11: 5 }, D('12T00:40:00')), 10), 1);
  assert.equal(at(E({ 5: 5 }, D('20T00:40:00')), 10), 0, 'none within 3 days: the pass\'s prices');
  assert.equal(at(E({ 9: 5 }, D('20T00:40:00'), { ok: D('10T00:40:00') }), 10), 1, 'asked since, but not answered');
  const mkt = new Set([day(10)]);
  assert.equal(valuedFrom(E({ 10: 6 }, D('12T00:40:00')), mkt, D('12T01:10:00'))(day(10)), 1, 'valued at the market\'s price: other pools\' candles may still come');
  assert.equal(valuedFrom(E({ 10: 6 }, D('12T00:40:00')), mkt, D('19T01:10:00'))(day(10)), 2);
  assert.equal(valuedFrom({ t: 1, b: null, days: new Map(), miss: 1 }, mkt, D('19T01:10:00'))(day(10)), 2, 'its own candles do not come into it: never "a pass\'s prices"');
  assert.deepEqual(closeNear(E({ 8: 5 }, 0).days, day(10)), { c: 5, same: false, day: day(8) });
  assert.equal(closeSettled(null, day(10)), false);
});

test('the candles: a pass values with the same digits the cache keeps, a refused top-up is no answer, days filled from D1 say when they were read', async () => {
  const now = D('12T03:00:00'), json = (l) => ({ data: { attributes: { ohlcv_list: l } }, meta: { base: { address: T0 } } }), pool = { id: P1, network: 'base', t0: T0, t1: T1, tvl: 1 };
  const cache = new Map();
  await fetchVolumes(async () => json([[day(10) / 1000, 1, 1, 1, 1234.56789, 98765.4321], [day(11) / 1000, 1, 1, 1, 0.000123456789, 5]]), [pool], { cache, now, spacingMs: 0, pause: noSleep });
  const again = unpackGt(JSON.parse(JSON.stringify(packGt(cache, { now }))));
  assert.deepEqual([...cache.get(P1).days], [...again.get(P1).days], 'this pass and the next: the same closes to the last digit');
  assert.deepEqual(cache.get(P1).days.get(day(10)), [98765, 1234.57]);
  const later = now + 3 * DAY;
  await fetchVolumes(async () => { throw new Error('HTTP 404'); }, [pool], { cache, now: later, spacingMs: 0, pause: noSleep });
  assert.deepEqual([cache.get(P1).t, cache.get(P1).ok], [later, now]);
  assert.equal(unpackGt(packGt(cache, { now: later })).get(P1).ok, now);
  const gt = new Map();
  fillGt(gt, [['base', P1, '2026-10-01', 5, 2, 0, null, 2]], { now });
  assert.ok(gt.get(P1).ok < gt.get(P1).t && !closeSettled(gt.get(P1), Date.UTC(2026, 9, 1)), 'restored days are not taken for a newer answer');
  assert.equal(FEEHIST.closeWithin, 3);
});

test('compareDays: why a figure at a close moved, the market\'s days within 2%, where a missing day lies; waitingOf: strict on the swept history, small and no hole after it', () => {
  const t = day(10), closes = new Map([[day(8), 110], [day(9), 105], [day(10), 100], [day(11), 97]]), closeOf = (id, d) => closes.get(d) ?? null;
  assert.deepEqual([1.05, 1.1, 0.97, 1.0004, 1.3].map((q) => neighbourOf(q, t, (d) => closeOf(P1, d))), [-1, -2, 1, null, null]);
  const r = (o = {}) => ({ pool_id: P1, day_utc: '2026-12-10', fees_usd: 100, fees_src: 's', fees_rank: 3, volume_usd: null, volume_src: null, volume_rank: 0, tvl_usd: null, tvl_src: null, tvl_rank: 0, price: null, valued: 2, ...o });
  const g = (usd, valued) => new Map([[`${P1}|2026-12-10`, [P1, '2026-12-10', usd, 's', null, null, null, null, null, valued, 1000]]]), cmp = (h, d) => compareDays([h], d, { now: day(20), closeOf });
  assert.deepEqual([cmp(r(), g(105, 1)).behind, cmp(r(), g(105, 1)).why.before], [1, 1]);
  assert.equal(cmp(r(), g(105, 2)).differ, 1, 'a settled figure that says otherwise is a fault');
  assert.equal(cmp(r({ valued: 1 }), g(105, 1)).differ, 1);
  assert.equal(cmp(r({ mkt: ['fees'] }), g(101, 2)).match, 1, 'the market\'s price: which deep pool gave it moves');
  assert.equal(cmp(r({ mkt: ['fees'] }), g(103, 2)).differ, 1);
  assert.equal(cmp(r(), g(100.05, 1)).why.digit, 1);
  const miss = (d) => compareDays([r({ day_utc: d })], new Map(), { now: day(20), range: new Map([[P1, ['2026-12-05', '2026-12-12']]]) }).gap;
  assert.deepEqual([miss('2026-12-03').before, miss('2026-12-08').hole, miss('2026-12-14').after], [1, 1, 1]);
  const st = (behind, missing, hole = 0) => ({ sampled: 1000, behind, missing, gap: { hole } }), T = D('26T05:55:30'), W = (s, sweptT, histT) => waitingOf(s, { sweptT, histT }).ok;
  assert.deepEqual([W(st(0, 0), T, T), W(st(1, 0), T, T), W(st(0, 1), T, T)], [true, false, false], 'a sweep of this very history leaves nothing waiting');
  assert.deepEqual([W(st(10, 5), T, T + 8 * HOUR), W(st(60, 5), T, T + 8 * HOUR), W(st(0, 1, 1), T, T + 8 * HOUR), W(st(10, 5), null, T)], [true, false, false, true]);
  assert.ok(compareLines(cmp(r(), g(105, 1))).some((l) => /1 exactly at the close of the day before/.test(l)));
});

test('revalue: a pool that left the list: its days at a neighbour\'s close made again from the raw tables, right and unprovable ones left; the dry run writes nothing', noSql, async () => {
  const f = await d1(), now = D('26T15:00:00'), closes = { 9: 2000, 10: 2100, 11: 1900, 12: 1950, 14: 1800 }, C = (d) => closes[d];
  const q = (sql) => f.c.query('db-1', sql), dd = (n) => `2026-12-${String(n).padStart(2, '0')}`;
  await q(`INSERT INTO pools (pool_id, chain, written_at) VALUES ('${P1}', 'base', 1), ('${P2}', 'base', 1)`);
  for (const id of [P1, P2]) {
    for (const [d, c] of Object.entries(closes)) await q(`INSERT INTO raw_gt_day (chain, pool_id, day_utc, close_usd, base, rank, written_at) VALUES ('base', '${id}', '${dd(d)}', ${c}, 0, 1, 1)`);
    for (const d of [10, 11, 12, 13, 14]) {
      await q(`INSERT INTO raw_exact_day (chain, pool_id, day_utc, q, px, vq, rank, written_at) VALUES ('base', '${id}', '${dd(d)}', ${2 * AAA}, ${PX}, ${700 * AAA}, 2, 1)`);
      if (d !== 14) await q(`INSERT INTO raw_tvl_day (chain, pool_id, day_utc, q, px, src, rank, written_at) VALUES ('base', '${id}', '${dd(d)}', ${5e5 * AAA}, ${PX}, 'b', 1, 1)`);
    }
  }
  const row = (id, d, c, o = {}) => ({ pool_id: id, day_utc: dd(d), fees_usd: usdOf(2, c), fees_src: 's', fees_rank: 3, fees_unconfirmed: 1, volume_usd: usdOf(700, c), volume_src: 's', volume_rank: 2, tvl_usd: usdOf(5e5, c), tvl_src: 'b', tvl_rank: 1, price: 7, lp_fee_rate: 0.003, valued: 1, ...o });
  // 10 at its own close; 11 at the day before's, its volume already at its own; 12 counters' fees; 13 has no candle; 14 no raw TVL
  const rows = (id) => [row(id, 10, C(10)), row(id, 11, C(10), { volume_usd: usdOf(700, C(11)) }), row(id, 12, C(11), { fees_src: 'x', fees_rank: 2 }), row(id, 13, C(12)), row(id, 14, C(12))];
  for (const s of dayStatements([...rows(P1), ...rows(P2)], 1)) await q(s.sql);
  const before = f.all('SELECT * FROM pool_day ORDER BY pool_id, day_utc');
  f.sent.length = 0;
  const dry = await revalue(f.c, 'db-1', { held: new Set([P2]), now });
  assert.equal(f.sent.length, 0);
  assert.deepEqual(dry.n, { days: 5, own: 1, fixed: 1, noRaw: 1, noClose: 1, counters: 1, other: 0, fees: 1, volume: 0, tvl: 1 });
  assert.match(revalueLines(dry).join('\n'), /1 at a neighbour day's in 1 pools \(fees 1, volume 0, TVL 1\)[\s\S]*dry run: nothing written/);
  const out = [];
  assert.equal(await runJob('revalue', { env: ENV, fetchImpl: f.fetchImpl, say: (s) => out.push(s), now, load: async () => ({ history: { [P2]: {} }, live: [], exclude: [] }) }), 0);
  const after = f.all('SELECT * FROM pool_day ORDER BY pool_id, day_utc'), changed = after.filter((r, i) => JSON.stringify(r) !== JSON.stringify(before[i]));
  assert.deepEqual(changed.map((r) => [r.pool_id === P1, r.day_utc, r.fees_usd, r.volume_usd, r.tvl_usd, r.valued, r.fees_unconfirmed, r.price]), [[true, dd(11), usdOf(2, C(11)), usdOf(700, C(11)), usdOf(5e5, C(11)), 2, 1, 7]]);
  assert.equal((await revalue(f.c, 'db-1', { held: new Set([P2]), now })).n.fixed, 0, 'run again: nothing left');
  assert.ok(!/0x[0-9a-f]/i.test(out.join('\n')));
  // a figure that is no close's is never touched, whatever its size; one price alone fixes the power of ten
  assert.deepEqual(closesOf(1234, 1, day(10), () => null), []);
  assert.equal(revaluePool(P1, { days: [{ day_utc: dd(10), tvl_usd: 1.234e9, tvl_src: 'b' }], tvl: new Map([[dd(10), { q: 5e5 * AAA, px: PX, src: 'b' }]]), gt: new Map([[day(10), 2100]]), base: 0 }).n.other, 1);
  assert.ok(LIMITS.daily - LIMITS.reserve === 68_000);
});

// ---- the days no candle reaches: each figure at the price of the sync that wrote it (lib/d1writes.mjs, 26 Dec 2026) -----------------
// A pool with no candles at all: a row is made with whatever is read by then; its fees and its TVL come later, from the archive node,
// by different passes, each valued at its own sync's price. prices: AAA's USD at the syncs; the last is history.json's own.
const AT = [['12T01:10:00', 3], ['14T01:10:00', 2.7], ['16T01:10:00', 2.9], ['18T01:10:00', 2.4], ['20T01:10:00', 2.5]], span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i), old = (n) => Date.UTC(2026, 10, n);
const filled = (fees, tvl) => ({ from: old(1), gt: { t: 1, b: null, days: new Map() }, sx: { t: 1, d: new Map(fees.map((d) => [old(d), [(2 + d / 7) * AAA, PX, (700 + 13 * d) * AAA]])), s0: old(1) }, tv: { t: 1, d: new Map(tvl.map((d) => [old(d), [(5e5 + 777 * d) * AAA, PX, 'b']])) } });
const STEPS = [[span(21, 30), span(26, 30)], [span(11, 30), span(26, 30)], [span(11, 30), span(6, 30)], [span(2, 30), span(6, 30)], [span(1, 30), span(5, 30)]];
async function filledArchive() {
  const f = await d1();
  let h, now;
  for (const [i, [when, usd1]] of AT.entries()) {
    now = D(when); const x = filled(...STEPS[i]);
    h = { [P1]: history(x, now, usd1) };
    // the last history is swept too, but for the figures it is the first to bring (they would sit at its own prices)
    await sync(f.c, 'db-1', { history: h, live, gt: new Map([[P1, x.gt]]), now, sweep: true, clock: () => now });
  }
  // the token's market price as D1 keeps it (an hourly point at each sync)
  for (const [when, usd1] of AT) await f.c.query('db-1', `INSERT INTO raw_price_day (chain, token, res, src, day_utc, n, pts, rank, written_at) VALUES ('base', '${T1}', 'h', 'l', '2026-12-${when.slice(0, 2)}', 1, '[[3600,${usd1}]]', 1, 1)`);
  const out = [], lv = live.map((p) => ({ ...p, t1: { ...p.t1, usd: 2.5 } }));
  const verify = async () => { out.length = 0; const code = await runJob('verify', { env: ENV, fetchImpl: f.fetchImpl, say: (s) => out.push(s), sample: 12, now, clock: () => now, load: async () => ({ history: h, live: lv, exclude: [], gt: new Map([[P1, { t: 1, b: null, days: new Map() }]]), t: now, liveT: null }) }); return { code, text: out.join('\n') }; };
  return { ...f, verify };
}

test('figures at a pass\'s prices: each at the price of the sync that wrote it, a row\'s fees and TVL by different syncs: no fault, whichever days are drawn (the old rule took the row\'s first writing for all of it)', noSql, async () => {
  const f = await filledArchive(), row = (d) => f.one(`SELECT fees_usd f, tvl_usd t, valued v, revisions r FROM pool_day WHERE day_utc = '2026-11-${String(d).padStart(2, '0')}'`), at = (n, u) => Number((n * u).toPrecision(4));
  assert.deepEqual(row(28), { f: at(2 + 28 / 7, 3), t: at(5e5 + 777 * 28, 3), v: 0, r: 0 });
  assert.deepEqual(row(14), { f: at(2 + 14 / 7, 2.7), t: at(5e5 + 777 * 14, 2.9), v: 0, r: 2 }, 'its fees by the second sync, its TVL by the third');
  for (let i = 0; i < 6; i++) { const r = await f.verify(); assert.equal(r.code, 0, r.text); assert.match(r.text, /figures at a pass's prices, judged by the sync that wrote each \(every day read of the 1 pools .*\): 86 figures, 5 syncs, \d+ valued after their row was first written; 0 fit no sync's ratio within 0\.3% \(0 sampled days\), 0 unconfirmed/); }
});

test('planted faults in those figures are each caught, on any day of the pool: one doubled, one 2% off in a row revised since, one at another sync\'s price, a lone one the market\'s price contradicts', noSql, async () => {
  const set = (d, col, k) => `UPDATE pool_day SET ${col} = ${col} * ${k} WHERE day_utc = '2026-11-${String(d).padStart(2, '0')}'`;
  for (const [what, sql] of [
    ['fees doubled in a row written once', set(28, 'fees_usd', 2)],
    ['TVL 2% off in a row revised twice', set(14, 'tvl_usd', 1.02)],
    ['a row written once, its TVL at the next sync\'s price', set(27, 'tvl_usd', 2.7 / 3)],
    ['a row revised once, its fees at the price of a sync after that', set(22, 'fees_usd', 2.4 / 3)],
    ['the only figures of the last sync but one doubled', `UPDATE pool_day SET fees_usd = fees_usd * 2 WHERE revisions > 0 AND revised_at = ${D('18T01:10:00') / 1000} AND day_utc < '2026-11-03'`],
  ]) {
    const f = await filledArchive();
    assert.equal(f.db.prepare(sql).run().changes, 1, what);
    const r = await f.verify();
    assert.equal(r.code, 1, `${what}\n${r.text}`);
    assert.match(r.text, /; [12] fit no sync's ratio within 0\.3% \(\d+ sampled days\) in 1 pools: (fees s|tvl b) 1; off by under 1% 0, 1 to 10% \d, more \d, /, what);
  }
});

test('judgeWrites: a figure nothing else of its sync stands beside: the market\'s price decides, without one it is unconfirmed, never fine; pricePath: the hour\'s point, then the day\'s', () => {
  const g = (id, q, w, r = null, n = 0) => ({ id, day: id, q, w, r, n }), base = [g('a', 1.2, 1), g('b', 1.2005, 1), g('c', 1.2, 1)];
  const lone = [...base, g('d', 2.2, 1, 5, 1)];
  let J = judgeWrites(lone); assert.deepEqual([[...J.bad.keys()], [...J.alone], J.later], [[], ['d'], 1]);
  J = judgeWrites(lone, { expect: () => 1.1 }); assert.deepEqual([[...J.bad.keys()], [...J.alone]], [['d'], []]);
  J = judgeWrites(lone, { expect: () => 2.15 }); assert.deepEqual([J.bad.size, J.alone.size], [0, 0]);
  assert.deepEqual([...judgeWrites([...base, g('d', 1.21, 1)]).bad.keys()], ['d'], 'one writing, 0.8% apart');
  assert.deepEqual([...judgeWrites([...base, g('d', 1.1, 1, 5, 1), g('e', 1.1, 1, 5, 1), g('f', 1.15, 1, 5, 1)]).bad.keys()], ['f'], 'neither the first writing\'s ratio nor the last\'s');
  assert.deepEqual([...judgeWrites([...base, g('d', 1.1, 2), g('e', 1.1, 2), g('f', 1.1, 1, 9, 3)]).bad.keys()], [], 'revised three times: any sync between');
  J = judgeWrites([...base, g('x', 1.3, 9), g('y', 1.3, 9), g('d', 1.1, 2), g('e', 1.1, 2), g('f', 1.1, 3, 9, 2)], { expect: (x) => (x === 3 ? 1.25 : x === 9 ? 1.3 : null) });
  assert.deepEqual([...J.bad.keys()], ['f'], 'but never one before its row: left to its own first writing, which the market contradicts');
  const p = pricePath([{ day_utc: '2026-12-10', res: 'h', pts: '[[3600,2],[7200,3]]' }, { day_utc: '2026-12-12', res: 'd', pts: '[[0,9]]' }, { day_utc: '2026-12-10', res: 'h', pts: 'broken' }]), t = (x) => D(x) / 1000;
  assert.deepEqual([p(t('10T01:10:00')), p(t('10T04:00:00')), p(t('11T20:00:00')), p(t('20T00:00:00'))], [2, 3, 9, null]);
});

test('judgeWrites on made-up archives (30 pools, 34 syncs, rows revised up to 3 times, 4-digit rounding): never a fault in sound figures, with or without market prices; a doubled one always caught or left unconfirmed, 2% off always in a row written once', () => {
  let seed = 5; const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const S = Array.from({ length: 34 }, (_, i) => 1000 + i), noise = () => (1 + (rnd() - 0.5) * 1e-3) * (1 + (rnd() - 0.5) * 1e-3), pick = (l) => l[Math.floor(rnd() * l.length)];
  for (let p = 0; p < 30; p++) {
    const R = S.map(() => 1 + rnd() * 0.3), figs = [], days = 20 + Math.floor(rnd() * 230);
    for (let d = 0; d < days; d++) {
      const w = rnd() < 0.7 ? 0 : Math.floor(rnd() * 30), n = Math.floor(rnd() * 4), r = n ? Math.min(33, w + Math.max(n, 1 + Math.floor(rnd() * (33 - w)))) : w;
      for (const k of 'ab') figs.push({ id: d + k, day: d, w: S[w], r: n ? S[r] : null, n, q: R[n === 0 ? w : n === 1 ? pick([w, r]) : w + Math.floor(rnd() * (r - w + 1))] * noise() });
    }
    for (const expect of [(t) => R[t - 1000] * (1 + (rnd() - 0.5) * 0.06), () => null]) {
      assert.equal(judgeWrites(figs, { syncs: S, expect }).bad.size, 0, `pool ${p}`);
      for (const [k, l] of [[2, figs], [1.02, figs.filter((f) => f.n === 0 && figs.filter((g) => g.n === 0 && g.w === f.w && g.day !== f.day).length > 1)]]) {
        const x = pick(l), J = judgeWrites(figs.map((f) => (f === x ? { ...f, q: f.q * k } : f)), { syncs: S, expect });
        assert.ok(J.bad.has(x.id) || J.alone.has(x.id), `pool ${p}: x${k}, revised ${x.n} times`);
      }
    }
  }
});
