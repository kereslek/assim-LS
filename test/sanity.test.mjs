// The history's sanity gates (lib/sanity.mjs; the owner's "audit all these figures", 3 Dec 2026). MOCKUP · MADE-UP NUMBERS:
// a made-up small token of 9 decimals against WETH in a thin 1% pool whose price an emptied range let run to the lowest
// tick on some days. Before the gates those days were valued through that price: about 1e42 USD of fees a day. Each gate
// catches its own case, a pool at the market is left exactly as it was, and the counts line names nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { feeYear, exactValue } from '../lib/feehist.mjs';
import { volTvlYear } from '../lib/tvlhist.mjs';
import { SANE, absurd, marketBook, offMarket, judge, crossGate, yqOf, gateStored, gateChartRows, gatePool, emptyTally, addTally, gateLine } from '../lib/sanity.mjs';
import { ETHEREUM, ZERO } from '../lib/pools.mjs';

const DAY = 86400e3;
const NOW = Date.UTC(2026, 6, 20, 12), TODAY = Math.floor(NOW / DAY) * DAY;
const WETH = ETHEREUM.quotes[0].address, USDC = ETHEREUM.quotes[2].address; // public quote tokens
const SMALL = '0x' + '5'.repeat(40); // a made-up token: 9 decimals, below WETH's address, so token0
const ETH_USD = 3000, SMALL_USD = 0.0004, D0 = 9, D1 = 18;
const MKT = SMALL_USD / ETH_USD; // WETH per SMALL, human units
const PX_OK = MKT * 10 ** (D1 - D0); // token1 raw per token0 raw at the market
const PX_EDGE = (4295128740 / 2 ** 96) ** 2; // the lowest tick's price (v3 MIN_SQRT_RATIO), raw
const BAD = new Set([20, 19, 18, 17, 16, 15].map((k) => TODAY - k * DAY)); // days the price sat at the edge
const DAYS = Array.from({ length: 30 }, (_, i) => TODAY - (30 - i) * DAY); // 30 days, yesterday last
const RATE = 0.01;
const pxOn = (t) => (BAD.has(t) ? PX_EDGE : PX_OK);

// the caches as the scan keeps them: the counters' days in the deep record, the swap days, the TVL readings, the candles
function caches({ bad = BAD } = {}) {
  const px = (t) => (bad.has(t) ? PX_EDGE : PX_OK);
  const f = new Map(DAYS.map((t) => [t, [5e16, px(t)]])); // 0.05 WETH of LP fees a day, in WETH's raw units
  const sx = { d: new Map(DAYS.slice(-3).map((t) => [t, [4.9e16, px(t), 4.9e18]])), s0: null }; // the last 3 days from their swaps
  const tv = { d: new Map(DAYS.map((t) => [t, [2e13 * px(t) + 5e18, px(t), 'b']])) }; // 20,000 SMALL and 5 WETH at the day's end
  const gt = { b: 0, days: new Map(DAYS.map((t) => [t, [15000, SMALL_USD]])) }; // $15,000 a day, closing at the token's price
  return { series: { h: [], d: [], y: { f, r: [], nb: null } }, sx, tv, gt };
}
const pool = { d0: D0, d1: D1, rate: RATE, dyn: false, usd0: SMALL_USD, usd1: ETH_USD, pxNow: MKT, createdAt: TODAY - 40 * DAY };
const quotes = { q0: false, q1: true, usd0: SMALL_USD, usd1: ETH_USD };
const year = ({ gate = null, c = caches() } = {}) => {
  const fy = feeYear({ series: c.series, gt: c.gt, sx: c.sx, pool, now: NOW, gate });
  const vt = volTvlYear({ y: fy.y, gt: c.gt, sx: c.sx, tv: c.tv, pool: { ...pool, v: 3 }, now: NOW, gate });
  return { fy, vt };
};
// the check the page needed: no figure above $50B, none not finite
const sane = (rows, at) => rows.every((r) => r[at] == null || (Number.isFinite(r[at]) && r[at] >= 0 && r[at] <= SANE.maxUsd));

test('the planted fault: a thin pool\'s price at the lowest tick made a day worth about 1e42 USD; the check fails on the old valuation and passes with the gates', () => {
  // the old valuation (no gate): exactly what the loop stored before
  const old = year();
  const bigF = old.fy.y.filter((r) => r[1] > 1e30), bigT = old.vt.yt.filter((r) => r[0] > 1e30);
  assert.equal(bigF.length, BAD.size - 0, 'every day at the edge read as more than 1e30 USD of fees');
  assert.equal(bigT.length, BAD.size, 'and of TVL');
  assert.equal(sane(old.fy.y, 1) || sane(old.vt.yt, 0), false, 'the check catches the old valuation');
  const v = exactValue([5e16, PX_EDGE], { close: { c: SMALL_USD, same: true }, side: 0, d0: D0, d1: D1 });
  assert.ok(v.u1 > 1e40 && v.u1 / ETH_USD > 1e36, 'the cause: the close ÷ the pool\'s own price made one WETH worth more than 1e40 USD');
  // the gates, the market from the day's closes (here the deep pool's, at the market every day)
  const gate = { mkt: () => MKT, quotes };
  const g = year({ gate });
  assert.ok(sane(g.fy.y, 1) && sane(g.vt.yt, 0) && sane(g.vt.yv, 0), 'no figure above $50B after the gates');
  for (const t of BAD) {
    const i = g.fy.y.findIndex((r) => r[0] === t);
    assert.deepEqual(g.fy.y[i], [t, 150, 'e'], 'the counters\' day refused: the estimate (volume × rate) stands in');
    assert.deepEqual(g.vt.yt[i], [null, null], 'the TVL reading refused: null, never 0');
    assert.equal(g.vt.why.t.get(t), 'px', 'its reason: the pool price off market');
  }
  assert.equal(g.fy.n.px, BAD.size, 'counted');
  assert.equal(g.fy.n.fell, BAD.size);
  assert.equal(g.vt.n.t.px, BAD.size);
  // every other day exactly as before
  g.fy.y.forEach((r, i) => { if (!BAD.has(r[0])) assert.deepEqual(r, old.fy.y[i]); });
  g.vt.yt.forEach((r, i) => { if (!BAD.has(old.fy.y[i][0])) assert.deepEqual(r, old.vt.yt[i]); });
});

test('px with no market reference that day: a quote token (WETH) valued at over 10× its price today is refused; a pool near it stands', () => {
  const g = year({ gate: { mkt: () => null, quotes } });
  assert.ok(sane(g.fy.y, 1) && sane(g.vt.yt, 0));
  assert.equal(g.vt.n.t.px, BAD.size);
  assert.equal(g.vt.n.t.cap, 0, 'the pool price is the cause, judged before the cap');
  // 3× its price today (ETH moved within the year) is not far: it stands
  assert.equal(offMarket({ pxH: MKT, u1: 3 * ETH_USD }, null, quotes), false);
  assert.equal(offMarket({ pxH: MKT, u1: 11 * ETH_USD }, null, quotes), true);
  assert.equal(offMarket({ pxH: MKT, u1: ETH_USD / 11 }, null, quotes), true);
  // neither token a quote token, no reference: nothing to judge by (null), never refused
  assert.equal(offMarket({ pxH: MKT, u1: 1e30 }, null, { q0: false, q1: false }), null);
  // token0 a quote token: its implied price (u1 × pxH) judged
  assert.equal(offMarket({ pxH: 1e6, u1: 1 }, null, { q0: true, usd0: 1 }), true);
});

test('px against the market that day: more than 10% off is refused, within 10% stands; nothing earned is 0 at any price', () => {
  assert.equal(offMarket({ pxH: MKT * 1.09, u1: ETH_USD }, MKT), false);
  assert.equal(offMarket({ pxH: MKT * 1.11, u1: ETH_USD }, MKT), true);
  assert.equal(offMarket({ pxH: MKT * 0.89, u1: ETH_USD }, MKT), true);
  assert.equal(judge({ usd: 0, pxH: null, u1: null }, MKT, quotes), null, 'a q of 0 is 0');
  assert.equal(judge({ usd: 100, pxH: MKT * 2, u1: ETH_USD }, MKT, quotes), 'px');
  assert.equal(judge({ usd: 6e10, pxH: MKT, u1: ETH_USD }, MKT, quotes), 'cap', 'a sane price, a figure above $50B');
  assert.equal(judge({ usd: NaN, pxH: MKT, u1: ETH_USD }, MKT, quotes), 'nan');
  assert.equal(judge(null, MKT, quotes), null, 'unread stays unread');
  // a swap day refused falls back to the counters' day of the same day, judged on its own
  const c = caches({ bad: new Set() });
  c.sx.d.set(DAYS.at(-1), [4.9e16, PX_EDGE, 4.9e18]); // the swaps' end price at the edge, the counters' fine
  const g = year({ gate: { mkt: () => MKT, quotes }, c });
  assert.deepEqual(g.fy.y.at(-1).slice(2), ['x'], 'the counters stand in for the refused swap day');
  assert.equal(g.fy.n.fell, 1);
  assert.equal(g.vt.yv.at(-1)[1], 'g', 'its volume falls back to the candle');
  assert.equal(g.vt.n.fell, 1);
});

test('absurd: above $50B is cap, not finite or below 0 is nan, null is no fault', () => {
  assert.equal(absurd(null), null);
  assert.equal(absurd(0), null);
  assert.equal(absurd(5e10), null);
  assert.equal(absurd(5.0001e10), 'cap');
  for (const x of [NaN, Infinity, -Infinity, -1, '12']) assert.equal(absurd(x), 'nan', String(x));
});

test('marketBook: the deepest pool\'s same-day close; a thin pool is never a deeper pool\'s market; native ETH is WETH', () => {
  const DEEP = '0x' + 'd'.repeat(64), THIN = '0x' + 'e'.repeat(40), ETHP = '0x' + 'f'.repeat(64), t = DAYS.at(-1), t2 = DAYS.at(-2);
  const pools = [
    { id: DEEP, chain: 'ethereum', t0: SMALL, t1: ZERO, tvl: 2e6, weth: WETH },
    { id: THIN, chain: 'ethereum', t0: SMALL, t1: WETH, tvl: 2e4, weth: WETH },
    { id: ETHP, chain: 'ethereum', t0: ZERO, t1: USDC, tvl: 5e7, weth: WETH },
  ];
  const gt = new Map([
    [DEEP, { b: 0, days: new Map([[t, [1, SMALL_USD]]]) }], // no candle the day before
    [THIN, { b: 0, days: new Map([[t, [1, 0.0009]], [t2, [1, 0.0009]]]) }], // its own trades far off
    [ETHP, { b: 0, days: new Map([[t, [1, ETH_USD]], [t2, [1, ETH_USD]]]) }],
  ]);
  const book = marketBook(pools, gt);
  assert.equal(book.tokens, 2);
  assert.ok(Math.abs(book.pxOn(pools[1], t) / MKT - 1) < 1e-12, 'the thin pool judged by the deep pool\'s close and ETH\'s');
  assert.ok(Math.abs(book.pxOn(pools[0], t) / MKT - 1) < 1e-12, 'the deep pool by its own');
  assert.equal(book.pxOn(pools[0], t2), null, 'the deep pool with no close that day: never the thin pool\'s');
  assert.ok(Math.abs(book.pxOn(pools[1], t2) / (0.0009 / ETH_USD) - 1) < 1e-12, 'the thin pool with no deeper close: its own');
  assert.equal(book.pxOn(pools[1], t - 5 * DAY), null, 'never a close from another day');
  assert.equal(book.usdOn('base', WETH, t, pools[1]), null, 'another chain\'s tokens are their own');
  assert.equal(marketBook(pools, new Map([[THIN, { miss: 1, days: new Map() }]])).tokens, 0, 'a pool GeckoTerminal doesn\'t know is no market');
});

test('rate: the counters\' day far above its volume × the fee rate falls back to the estimate; swap days and estimates are never judged', () => {
  const t = DAYS.at(-1);
  let g = crossGate({ y: [[t, 1000, 'x']], yv: [[10000, 'g']], yt: [[null, null]], rate: RATE });
  assert.deepEqual(g.y[0], [t, 100, 'e'], '1000 > 10,000 × 1% × 4: the estimate stands in');
  assert.equal(g.n.f.rate, 1); assert.equal(g.n.fell, 1);
  g = crossGate({ y: [[t, 399, 'x']], yv: [[10000, 'g']], rate: RATE });
  assert.deepEqual(g.y[0], [t, 399, 'x'], 'within 4× stands');
  g = crossGate({ y: [[t, 1000, 'x']], yv: [[10000, 's']], rate: RATE });
  assert.deepEqual(g.y[0], [t, null, null], 'no candle to estimate from: null');
  assert.equal(g.why.f.get(t), 'rate');
  for (const src of ['s', 'e']) assert.deepEqual(crossGate({ y: [[t, 1000, src]], yv: [[10000, 'g']], rate: RATE }).y[0], [t, 1000, src], `${src} never judged by rate`);
  assert.deepEqual(crossGate({ y: [[t, 9, 'x']], yv: [[0, 'g']], rate: RATE }).y[0], [t, 9, 'x'], 'a day under $10 is never judged');
  // the neighbours: a counters' day in line with the pool's exact days around it keeps its figure (the candle may miss
  // volume); one far above them (an LP pulled liquidity during the day) gives way to the estimate
  const days = DAYS.slice(-11), around = (f) => days.map((d, i) => [d, i === 10 ? f : 1000, 'x']), vols = days.map(() => [10000, 'g']);
  g = crossGate({ y: around(1100), yv: vols, rate: RATE });
  assert.deepEqual(g.y.at(-1), [t, 1100, 'x'], 'above 4× its volume × the rate but in line with its neighbours: stands');
  assert.equal(g.why.f.size, 0, 'none refused');
  g = crossGate({ y: around(5000), yv: vols, rate: RATE });
  assert.deepEqual(g.y.at(-1), [t, 100, 'e'], '5× its neighbours and 12× its volume × the rate: the estimate');
  assert.equal(g.why.f.get(t), 'rate', 'listed with its reason though a source stands in');
  // a dynamic fee: only fees above the volume itself
  assert.deepEqual(crossGate({ y: [[t, 900, 'x']], yv: [[1000, 'g']], rate: RATE, dyn: true }).y[0], [t, 900, 'x']);
  assert.deepEqual(crossGate({ y: [[t, 1500, 'x']], yv: [[1000, 'g']], rate: RATE, dyn: true }).y[0], [t, 10, 'e'], 'its estimate at today\'s rate');
});

test('tvl: fees above 10× the end TVL refuse both figures; a dust TVL or a high but possible APR stands', () => {
  const t = DAYS.at(-1);
  let g = crossGate({ y: [[t, 20000, 's']], yv: [[null, null]], yt: [[1500, 'b']], rate: RATE });
  assert.deepEqual([g.y[0], g.yt[0]], [[t, null, null], [null, null]]);
  assert.equal(g.why.f.get(t), 'tvl'); assert.equal(g.why.t.get(t), 'tvl');
  g = crossGate({ y: [[t, 20000, 's']], yt: [[500, 'b']] });
  assert.deepEqual([g.y[0], g.yt[0]], [[t, 20000, 's'], [500, 'b']], 'a TVL under $1,000 is dust: left alone');
  g = crossGate({ y: [[t, 5000, 's']], yt: [[1500, 'b']] });
  assert.deepEqual([g.y[0], g.yt[0]], [[t, 5000, 's'], [1500, 'b']], 'about 120,000% APR: possible, stands');
  // the caps again on whatever reaches here
  g = crossGate({ y: [[t, 6e10, 'x']], yv: [[1e11, 'g']], yt: [[3e35, 'b']] });
  assert.deepEqual(g.n.f.cap + g.n.v.cap + g.n.t.cap, 3);
});

test('a pool at the market is left exactly as it was: every row, every count, no yq', () => {
  const c = caches({ bad: new Set() });
  const old = year({ c }), g = year({ gate: { mkt: () => MKT, quotes }, c });
  assert.deepEqual(g.fy.y, old.fy.y); assert.deepEqual(g.fy.yp, old.fy.yp);
  assert.deepEqual(g.vt.yv, old.vt.yv); assert.deepEqual(g.vt.yt, old.vt.yt); assert.deepEqual(g.vt.ytp, old.vt.ytp);
  const gp = gatePool({ fy: g.fy, vt: g.vt, hr: { d: [[DAYS[0], 1, 150, 15000, 0.1]], h: [] }, rate: RATE });
  assert.equal(gp.yq, null); assert.equal(gp.touched, false);
  assert.deepEqual(gp.y, old.fy.y); assert.deepEqual(gp.yt, old.vt.yt); assert.deepEqual(gp.yp, old.fy.yp);
  assert.ok(g.fy.n.refDays > 0 && g.fy.n.refDays === g.fy.n.judged, 'judged against the market every day');
});

test('gatePool: yq lists the refused days and their reasons; the counts are the rows that stand; the swap evidence drops refused days', () => {
  const g = year({ gate: { mkt: () => MKT, quotes } });
  const gp = gatePool({ fy: g.fy, vt: g.vt, hr: { d: [[DAYS[0], 1, 7e10, 7e12, 0.1]], h: [[DAYS[0], 1, 1, -5, 0]] }, rate: RATE });
  assert.equal(gp.yq.t.length, BAD.size);
  assert.ok(gp.yq.t.every(([t, c]) => BAD.has(t) && c === 'px'));
  assert.ok(gp.yq.f.length === BAD.size && gp.yq.f.every(([t, c]) => BAD.has(t) && c === 'px'), 'fee days fell back to the estimate, listed with the reason the counters\' day was refused');
  for (const [t] of gp.yq.f) assert.equal(gp.y.find((r) => r[0] === t)[2], 'e');
  assert.equal(gp.ytp.b, gp.yt.filter((r) => r[1] === 'b').length);
  assert.equal(gp.yp.est, gp.y.filter((r) => r[2] === 'e').length);
  assert.deepEqual(gp.d[0].slice(2, 4), [null, null], 'the daily chart\'s figures above $50B: null');
  assert.equal(gp.h[0][3], null, 'an hourly figure below 0: null');
  assert.equal(gp.n.chart, 3);
  assert.equal(gp.touched, true);
  const T = addTally(addTally(emptyTally(), gp), gatePool({ fy: year({ gate: { mkt: () => MKT, quotes }, c: caches({ bad: new Set() }) }).fy, vt: year({ gate: { mkt: () => MKT, quotes }, c: caches({ bad: new Set() }) }).vt, rate: RATE }));
  const line = gateLine(T);
  assert.match(line, /^\d+ figures refused in 1 of 2 pools: fees \d+ \(px 6; 6 fell back to the next source\), volume 0 \(none\), TVL 6 \(px 6\); daily and hourly chart figures 3; exact figures judged against a market reference that day \d+ of \d+; market-valued \d+ in \d+ pools \(fees \d+, volume \d+, TVL \d+\)$/);
  assert.ok(!/0x|\$\d|SMALL|WETH/i.test(line), 'counts only');
});

test('gateStored (the read side, no caches): a stored history from before the gates is cleaned; rows already refused keep their reason', () => {
  const t = DAYS.at(-1), t2 = DAYS.at(-2);
  const hp = { y: [[t2, 6.8e42, 'x'], [t, 150, 'x']], yv: [[15000, 'g'], [15000, 'g']], yt: [[2e46, 'b'], [15000, 'b']], yq: { f: [], v: [], t: [] }, u: { d: [], y: [t2] } };
  const { hp: c, n } = gateStored(hp, { rate: RATE });
  assert.deepEqual(c.y[0], [t2, null, null]); assert.deepEqual(c.yt[0], [null, null]);
  assert.deepEqual(c.y[1], hp.y[1]); assert.deepEqual(c.yt[1], hp.yt[1]);
  assert.deepEqual(c.yq, { f: [[t2, 'cap']], v: [], t: [[t2, 'cap']] });
  assert.equal(n.f.cap + n.t.cap, 2);
  assert.deepEqual(c.u, hp.u, 'other fields kept');
  assert.notEqual(c.y, hp.y, 'a copy: the stored object is never changed');
  // a day the pass refused ('px') is null already: it keeps its reason
  const again = gateStored({ ...c, yq: { f: [], v: [], t: [[t2, 'px']] } }, { rate: RATE }).hp;
  assert.deepEqual(again.yq.t, [[t2, 'px']]);
  assert.deepEqual(yqOf({}), null);
  assert.deepEqual(gateChartRows([[1, 2, 3]], [2]).n, 0);
});
