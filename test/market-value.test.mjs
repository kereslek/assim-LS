// Market-valued days (the owner's design "A + C" and "1+2", 11 Dec 2026; lib/sanity.mjs marketValue, lib/feehist.mjs
// figureGate). MOCKUP · MADE-UP NUMBERS: the made-up small token of test/sanity.test.mjs (9 decimals) against WETH in a
// thin 1% pool whose price ran to the lowest tick on some days. A figure refused 'px' (its pool price more than 10% off the
// market that day) whose two token amounts are known (the caches' split) is valued at the MARKET's price instead and
// marked; the pool's own price never values it; without the split or a reference it stays refused; a market-valued figure
// is judged again (cap, nan, rate, tvl) and is never 0 in place of a refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { feeYear, figureGate, exactValue, exactDay } from '../lib/feehist.mjs';
import { volTvlYear, holdings, recordTv, splitWanted, tvlMoments, packTv, unpackTv, emptyTv } from '../lib/tvlhist.mjs';
import { dayFees, packSx, unpackSx, sxEntry } from '../lib/exactfees.mjs';
import { packY, unpackY } from '../lib/snapshots.mjs';
import { SANE, marketValue, marketBook, gatePool, gateStored, emptyTally, addTally, gateLine, ymOf } from '../lib/sanity.mjs';
import { ETHEREUM } from '../lib/pools.mjs';

const DAY = 86400e3;
const NOW = Date.UTC(2026, 6, 20, 12), TODAY = Math.floor(NOW / DAY) * DAY;
const WETH = ETHEREUM.quotes[0].address;
const SMALL = '0x' + '5'.repeat(40);
const ETH_USD = 3000, SMALL_USD = 0.0004, D0 = 9, D1 = 18;
const MKT = SMALL_USD / ETH_USD, PX_OK = MKT * 10 ** (D1 - D0), PX_EDGE = (4295128740 / 2 ** 96) ** 2;
const BAD = new Set([20, 19, 18, 17, 16, 15].map((k) => TODAY - k * DAY));
const DAYS = Array.from({ length: 30 }, (_, i) => TODAY - (30 - i) * DAY);
const RATE = 0.01;
// each day: 100,000 SMALL (1e14 raw) and 0.05 WETH of LP fees; 20,000 SMALL and 5 WETH held at its end
const R0 = 1e14, R1 = 5e16, B0 = 2e13, B1 = 5e18;
const FEE_MKT = (R0 / 1e9) * SMALL_USD + (R1 / 1e18) * ETH_USD; // $190 at the market
const TVL_MKT = (B0 / 1e9) * SMALL_USD + (B1 / 1e18) * ETH_USD; // $15,008 at the market
const near = (a, b, tol = 1e-3) => Math.abs(a / b - 1) <= tol;

// the caches; split: whether the entries carry each token's amount (read from 11 Dec 2026), px: the pool price on a bad day
function caches({ split = true, px: pxBad = PX_EDGE, fees = [R0, R1] } = {}) {
  const px = (t) => (BAD.has(t) ? pxBad : PX_OK);
  const q = (a, b, t) => a * px(t) + b;
  const f = new Map(DAYS.map((t) => [t, split ? [q(fees[0], fees[1], t), px(t), fees[0], fees[1]] : [q(fees[0], fees[1], t), px(t)]]));
  const sx = { d: new Map(DAYS.slice(-3).map((t) => [t, split ? [q(R0, R1, t), px(t), 4.9e18, R0, R1, 0, 4.9e18] : [q(R0, R1, t), px(t), 4.9e18]])), s0: null };
  const tv = { d: new Map(DAYS.map((t) => [t, split ? [q(B0, B1, t), px(t), 'b', B0, B1] : [q(B0, B1, t), px(t), 'b']])) };
  const gt = { b: 0, days: new Map(DAYS.map((t) => [t, [15000, SMALL_USD]])) };
  return { series: { h: [], d: [], y: { f, r: [], nb: null } }, sx, tv, gt };
}
const pool = { d0: D0, d1: D1, rate: RATE, dyn: false, usd0: SMALL_USD, usd1: ETH_USD, pxNow: MKT, createdAt: TODAY - 40 * DAY };
const quotes = { q0: false, q1: true, usd0: SMALL_USD, usd1: ETH_USD };
const REF = { mkt: () => MKT, usd: () => [SMALL_USD, ETH_USD], quotes }; // the market book had a reference every day
const year = ({ gate = REF, c = caches() } = {}) => {
  const fy = feeYear({ series: c.series, gt: c.gt, sx: c.sx, pool, now: NOW, gate });
  const vt = volTvlYear({ y: fy.y, gt: c.gt, sx: c.sx, tv: c.tv, pool: { ...pool, v: 3 }, now: NOW, gate });
  return { fy, vt, g: gatePool({ fy, vt, rate: RATE }) };
};
const at = (fy, t) => fy.y.findIndex((r) => r[0] === t);

test('a px refusal with a market reference and the split: valued at the market, kept, marked; the pool\'s own price values nothing', () => {
  const { fy, vt, g } = year();
  for (const t of BAD) {
    const i = at(fy, t);
    assert.equal(fy.y[i][2], 'x', 'the counters\' day stands (not its estimate)');
    assert.ok(near(fy.y[i][1], FEE_MKT), `fees at the market: ${fy.y[i][1]} vs ${FEE_MKT}`);
    assert.ok(near(vt.yt[i][0], TVL_MKT) && vt.yt[i][1] === 'b', 'TVL at the market, its source kept');
    assert.ok(fy.mv.get(t) < 1e-20 && vt.mv.t.get(t) < 1e-20, 'marked with the pool\'s price ÷ the market\'s (the lowest tick: about 1e-27)');
    assert.equal(fy.why.has(t) || vt.why.t.has(t), false, 'not refused, so not in yq');
  }
  assert.equal(fy.n.mv, BAD.size); assert.equal(vt.n.t.mv, BAD.size); assert.equal(fy.n.px + vt.n.t.px, 0);
  // the pool's own price never values it: the same token amounts at another off-market price, the same figures
  const other = year({ c: caches({ px: PX_OK * 3 }) });
  for (const t of BAD) { const i = at(fy, t); assert.equal(other.fy.y[i][1], fy.y[i][1]); assert.equal(other.vt.yt[i][0], vt.yt[i][0]); assert.ok(near(other.fy.mv.get(t), 3)); }
  // the good days are exactly as before (their own close and price), and unmarked
  const old = year({ c: caches({ split: false }) });
  fy.y.forEach((r, i) => { if (!BAD.has(r[0])) { assert.deepEqual(r, old.fy.y[i]); assert.equal(fy.mv.has(r[0]), false); } });
  vt.yt.forEach((r, i) => { if (!BAD.has(fy.y[i][0])) assert.deepEqual(r, old.vt.yt[i]); });
  // history.json's ym: the market-valued days with their ratio, and the counts line
  assert.deepEqual(g.ym.f.map((r) => r[0]), [...BAD].sort((a, b) => a - b));
  assert.deepEqual(g.ym.t.map((r) => r[0]), [...BAD].sort((a, b) => a - b));
  assert.equal(g.ym.v.length, 0);
  assert.ok(g.ym.f.every(([, k]) => k > 0 && k < 1e-20), 'the ratio, 3 significant digits');
  assert.deepEqual(g.n.mv, { f: 6, v: 0, t: 6 });
  assert.equal(g.yq, null, 'nothing refused');
  const T = addTally(emptyTally(), g);
  assert.match(gateLine(T), /; market-valued 12 in 1 pools \(fees 6, volume 0, TVL 6\)$/);
});

test('without the split (a reading from before 11 Dec 2026) or without a reference that day: still refused, as before', () => {
  for (const [what, gate, c] of [['no split', REF, caches({ split: false })], ['no reference (the coarse quote-token check)', { mkt: () => null, usd: () => null, quotes }, caches()],
    ['a reference for the ratio but no USD pair', { ...REF, usd: () => null }, caches()]]) {
    const { fy, vt, g } = year({ gate, c });
    for (const t of BAD) {
      const i = at(fy, t);
      assert.deepEqual(fy.y[i], [t, 150, 'e'], `${what}: the estimate stands in for the counters' day`);
      assert.deepEqual(vt.yt[i], [null, null], `${what}: the TVL reading null, never 0`);
      assert.equal(vt.why.t.get(t), 'px', `${what}: its reason`);
    }
    assert.equal(g.ym, null, `${what}: nothing marked`);
  }
});

test('a market-valued figure is judged again: absurd at the market → refused with its own code (never 0); the cross gates still apply', () => {
  // the market's USD for the small token absurd (a unit fault in a reference): above $50B → 'cap', null
  const { fy, vt } = year({ gate: { ...REF, usd: () => [1e30, ETH_USD] } });
  for (const t of BAD) {
    const i = at(fy, t);
    assert.deepEqual(vt.yt[i], [null, null]);
    assert.equal(vt.why.t.get(t), 'cap');
    assert.deepEqual(fy.y[i], [t, 150, 'e'], 'the fee day falls back to its estimate');
    assert.notEqual(vt.yt[i][0], 0);
  }
  // 'rate': a market-valued counters' day far above its volume × the rate and its neighbours → its estimate, unmarked
  const c = caches();
  const big = [...BAD][0];
  c.series.y.f.set(big, [5e18 * PX_EDGE + 5e18, PX_EDGE, 0, 5e18]); // 5 WETH of fees on a $15,000 volume day
  const r = year({ c });
  const i = at(r.fy, big);
  assert.equal(r.fy.y[i][2], 'x', 'the per-figure gates keep it market-valued');
  assert.deepEqual(r.g.y[i], [big, 150, 'e'], 'the cross gate sends it back to its estimate');
  assert.equal(r.g.ym.f.some(([t]) => t === big), false, 'no longer marked');
  assert.ok(r.g.yq.f.some(([t, code]) => t === big && code === 'rate'));
  assert.equal(r.g.n.mv.f, BAD.size - 1);
  // 'tvl': market-valued fees above 10× the market-valued end TVL → both null
  const c2 = caches();
  c2.series.y.f.set(big, [5e18 * PX_EDGE + 5e18, PX_EDGE, 0, 5e18]); // $15,000 of fees on a $10M volume day (in line with the rate)
  c2.tv.d.set(big, [4e17, PX_EDGE, 'b', 0, 4e17]); // $1,200 held at the end
  c2.gt.days.set(big, [1e7, SMALL_USD]);
  const r2 = year({ c: c2 });
  assert.deepEqual([r2.g.y[at(r2.fy, big)][1], r2.g.yt[at(r2.fy, big)][0]], [null, null]);
  assert.equal(r2.g.ym.t.some(([t]) => t === big) || r2.g.ym.f.some(([t]) => t === big), false);
});

test('figureGate and marketValue: the market path only for px, only with both parts; a 0 stays 0 at any price', () => {
  assert.equal(marketValue([1e9, 1e18], { d0: 9, d1: 18 }, [2, 3000]), 3002);
  assert.equal(marketValue([1e9, null], { d0: 9, d1: 18 }, [2, 3000]), null);
  assert.equal(marketValue([1e9, 1e18], { d0: 9 }, [2, 3000]), null);
  assert.equal(marketValue([1e9, 1e18], { d0: 9, d1: 18 }, [0, 3000]), null);
  const G = figureGate(REF, { d0: D0, d1: D1 });
  const val = { close: { c: SMALL_USD, same: true }, side: 0, d0: D0, d1: D1 };
  const offV = exactValue([R0 * PX_EDGE + R1, PX_EDGE], val), okV = exactValue([R0 * PX_OK + R1, PX_OK], val);
  assert.equal(G.pass(okV, TODAY - DAY, false, [R0, R1]), okV, 'at the market: the day\'s own valuation, untouched');
  const mv = G.pass(offV, TODAY - 2 * DAY, false, [R0, R1]);
  assert.ok(near(mv.usd, FEE_MKT) && 'mkt' in mv);
  assert.equal(G.pass(offV, TODAY - 3 * DAY, false, null), null, 'no split: refused');
  assert.equal(G.first.get(TODAY - 3 * DAY), 'px');
  assert.equal(G.pass({ usd: NaN, pxH: 1, u1: 1 }, TODAY - 4 * DAY, false, [R0, R1]), null, 'nan is never market-valued');
  assert.equal(G.first.get(TODAY - 4 * DAY), 'nan');
  assert.deepEqual(G.pass({ usd: 0, pxH: null, u1: null }, TODAY - 5 * DAY, false, [0, 0]), { usd: 0, pxH: null, u1: null });
  assert.equal(G.n.mv, 1);
  const quiet = figureGate(REF, { d0: D0, d1: D1 });
  assert.ok(quiet.pass(offV, TODAY, true, [R0, R1]).usd > 0); assert.equal(quiet.n.mv, 0, 'quiet: not counted');
});

test('gateStored keeps a stored ym day while its row stands, drops it when the read-side gates refuse the row', () => {
  const { g } = year();
  const hp = { y: g.y, yv: g.yv, yt: g.yt, ym: g.ym };
  const same = gateStored(hp, { rate: RATE }).hp;
  assert.deepEqual(same.ym, g.ym);
  const big = [...BAD][0], i = g.y.findIndex((r) => r[0] === big);
  const y2 = g.y.map((r) => [...r]); y2[i] = [big, 6e10, 'x']; // above $50B: refused on the read side
  const out = gateStored({ ...hp, y: y2 }, { rate: RATE }).hp;
  assert.equal(out.ym.f.some(([t]) => t === big), false);
  assert.equal(out.ym.f.length, BAD.size - 1);
  assert.equal(ymOf({ f: new Map([[123, 2]]) }, { y: [] }), null, 'a day the rows don\'t hold: dropped');
});

test('the market book: usdPair gives both tokens\' USD from the same references as pxOn', () => {
  const ids = ['0x' + 'a'.repeat(40), '0x' + 'b'.repeat(40), '0x' + 'c'.repeat(40)];
  const t = TODAY - DAY, days = (c) => new Map([[t, [1, c]]]);
  const pools = [{ id: ids[0], chain: 'ethereum', t0: SMALL, t1: WETH, tvl: 2e4 }, { id: ids[1], chain: 'ethereum', t0: WETH, t1: SMALL, tvl: 5e6 }, { id: ids[2], chain: 'ethereum', t0: SMALL, t1: WETH, tvl: 3e6 }];
  const gt = new Map([[ids[0], { b: 0, days: days(SMALL_USD * 5) }], [ids[1], { b: 0, days: days(ETH_USD) }], [ids[2], { b: 0, days: days(SMALL_USD) }]]);
  const book = marketBook(pools, gt);
  assert.deepEqual(book.usdPair(pools[0], t), [SMALL_USD, ETH_USD], 'the deepest references, not the thin pool\'s own close');
  assert.ok(near(book.pxOn(pools[0], t), MKT));
  assert.equal(book.usdPair(pools[0], t - DAY), null, 'never a close from another day');
});

test('the caches carry the split; entries read before it behave exactly as before (backward compatible)', () => {
  // exactDay: q = r0 × px + r1, the parts scaled to 24 h like q
  const L = 10n ** 20n, Q128 = 1n << 128n, sp = 79228162514264337593543950336n; // price 1
  const a = { t: TODAY - 2 * DAY, fg0: 0n, fg1: 0n, L, sqrtPriceX96: sp }, b = { t: TODAY - DAY, fg0: (3n * Q128) / L * 10n ** 6n, fg1: (2n * Q128) / L * 10n ** 6n, L, sqrtPriceX96: sp };
  const x = exactDay(a, b);
  assert.equal(x.length, 4);
  assert.ok(near(x[0], x[2] * x[1] + x[3], 1e-5));
  // the deep record round-trips with r0, r1; a record without them packs and unpacks exactly as before
  const f = new Map([[TODAY - 2 * DAY, [5, 1e-9, 1e9, 4]], [TODAY - DAY, [7, 1e-9]]]);
  const py = JSON.parse(JSON.stringify(packY({ f, r: [], nb: null })));
  assert.deepEqual([...unpackY(py).f], [...f]);
  const plain = new Map([[TODAY - DAY, [7, 1e-9]]]), pp = JSON.parse(JSON.stringify(packY({ f: plain, r: [], nb: null })));
  assert.equal('r0' in pp, false, 'no split held: no column');
  assert.deepEqual([...unpackY(pp).f], [...plain]);
  assert.deepEqual([...unpackY({ ...py, r0: [1] }).f.values()].map((v) => v.length), [2, 2], 'a malformed split is left out, the fees kept');
  // the swap days: dayFees returns each token's amount; sxEntry keeps them; pack/unpack round-trip; old days unchanged
  const day = dayFees({ v: 4 }, [], { start: { setting: 0, sqrtPriceX96: sp }, end: { setting: 0, sqrtPriceX96: sp } });
  assert.deepEqual([day.f0, day.f1, day.v0, day.v1], [0, 0, 0, 0]);
  assert.deepEqual(sxEntry({ q: 1, px: 1, vq: null }), [1, 1]);
  assert.deepEqual(sxEntry({ q: 1, px: 1, vq: 2 }), [1, 1, 2]);
  assert.deepEqual(sxEntry({ q: 3, px: 1, vq: 2, f0: 1, f1: 2, v0: 1, v1: 1 }), [3, 1, 2, 1, 2, 1, 1]);
  const cache = { p: new Map([['p1', { c: 'ethereum', t: NOW, d: new Map([[TODAY - 3 * DAY, [1, 1]], [TODAY - 2 * DAY, [1, 1, 2]], [TODAY - DAY, [3, 1, 2, 1, 2, 1, 1]]]), s0: null }]]), b: new Map() };
  const ps = JSON.parse(JSON.stringify(packSx(cache, { now: NOW })));
  assert.deepEqual(ps.p.p1.f0, [null, null, 1]);
  assert.deepEqual([...unpackSx(ps).p.get('p1').d], [...cache.p.get('p1').d]);
  const old = { p: new Map([['p1', { c: 'ethereum', t: NOW, d: new Map([[TODAY - 2 * DAY, [1, 1, 2]], [TODAY - DAY, [1, 1]]]), s0: null }]]), b: new Map() };
  const po = JSON.parse(JSON.stringify(packSx(old, { now: NOW })));
  assert.deepEqual(Object.keys(po.p.p1).sort(), ['c', 'd0', 'px', 'q', 't', 'v'], 'no split held: the same columns as before');
  assert.deepEqual([...unpackSx(po).p.get('p1').d], [...old.p.get('p1').d]);
  // the TVL readings: holdings returns both balances; recordTv keeps them; pack/unpack round-trip
  const h = holdings([2n * 10n ** 13n, 5n * 10n ** 18n], sp);
  assert.deepEqual(h.slice(2), [2e13, 5e18]);
  const tv = emptyTv();
  recordTv(tv, 'p1', { day: TODAY - 2 * DAY, reading: h.slice(0, 2), src: 'b', now: NOW });
  recordTv(tv, 'p1', { day: TODAY - DAY, reading: h, src: 'r', now: NOW });
  const pt = JSON.parse(JSON.stringify(packTv(tv, { now: NOW })));
  assert.deepEqual([...unpackTv(pt).get('p1').d], [...tv.get('p1').d]);
  assert.deepEqual(tv.get('p1').d.get(TODAY - 2 * DAY), [h[0], h[1], 'b'], 'a reading without the split: as before');
});

test('the split re-read: which TVL days are asked again, first among the pool\'s moments, and the one replacement recordTv allows', () => {
  const c = caches({ split: false }), e = { d: new Map(c.tv.d) };
  const pxOn = () => MKT;
  const want = splitWanted(e, { v: 3, d0: D0, d1: D1, pxOn });
  assert.deepEqual([...want].sort((a, b) => a - b), [...BAD].sort((a, b) => a - b), 'the readings off market with a reference, no split');
  assert.equal(splitWanted(e, { v: 3, d0: D0, d1: D1, pxOn: () => null }).size, 0, 'no reference that day: none');
  assert.equal(splitWanted(e, { v: 4, d0: D0, d1: D1, pxOn }).size, 0, 'a v4 pool\'s maps: none');
  assert.equal(splitWanted(e, { v: 3, d0: D0, d1: D1, pxOn, from: TODAY - 17 * DAY }).size, 3, 'nothing past the archive\'s reach');
  assert.equal(splitWanted({ d: caches().tv.d }, { v: 3, d0: D0, d1: D1, pxOn }).size, 0, 'readings with the split: none');
  // first among the pool's moments, within perPool, at the 00:05 after the day (a moment the daily backfill asks itself
  // is left to it: its read carries the balances while the day is not held)
  const old5 = new Set([100, 101, 102, 103, 104, 105].map((k) => TODAY - k * DAY));
  const m = tvlMoments({ h: [], d: [] }, { now: NOW, have: new Set(Array.from({ length: 365 }, (_, k) => TODAY - (k + 1) * DAY)), redo: old5, perPool: 4 });
  assert.deepEqual([...m.keys()], [...old5].sort((a, b) => b - a).slice(0, 4).map((d) => d + DAY + 5 * 60e3));
  const inReg = tvlMoments({ h: [], d: [] }, { now: NOW, have: new Set(Array.from({ length: 365 }, (_, k) => TODAY - (k + 1) * DAY)), redo: want, perPool: 4 });
  assert.equal(inReg.size, 0, 'the 90-day backfill reads those days itself');
  // recordTv: a held reading without the split is replaced by a 'b' reading with it (resplit), never otherwise
  const tv = emptyTv(), day = [...BAD][0], old = e.d.get(day), fresh = [B0 * PX_EDGE + B1, PX_EDGE, B0, B1];
  recordTv(tv, 'p', { day, reading: old.slice(0, 2), src: 'b', now: NOW });
  assert.equal(recordTv(tv, 'p', { day, reading: fresh, src: 'b', now: NOW }), false, 'held: never replaced without resplit');
  assert.equal(recordTv(tv, 'p', { day, reading: fresh.slice(0, 2), src: 'b', now: NOW, resplit: true }), false, 'a re-read without the split replaces nothing');
  assert.equal(recordTv(tv, 'p', { day, reading: fresh, src: 'r', now: NOW, resplit: true }), false, 'only an archive read (b)');
  assert.equal(recordTv(tv, 'p', { day, reading: fresh, src: 'b', now: NOW, resplit: true }), true);
  assert.deepEqual(tv.get('p').d.get(day), [fresh[0], PX_EDGE, 'b', B0, B1]);
  assert.equal(recordTv(tv, 'p', { day, reading: [1, 1, 1, 1], src: 'b', now: NOW, resplit: true }), false, 'a reading with the split is never replaced');
});

test('SANE.offMarket is still 10%: rule 12 unchanged', () => {
  assert.equal(SANE.offMarket, 0.1);
});
