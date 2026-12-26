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
function history(x, now) {
  const pool = { d0: 18, d1: 18, rate: 0.003, dyn: false, usd0: 3000, usd1: 3, pxNow: PX, createdAt: null };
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
  assert.equal(valuedFrom(E({ 10: 6 }, D('12T00:40:00')), new Set([day(10)]))(day(10)), 1, 'valued at the market\'s price: other pools\' candles may still come');
  assert.equal(valuedFrom(E({ 10: 6 }, D('18T00:40:00')), new Set([day(10)]))(day(10)), 2);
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
