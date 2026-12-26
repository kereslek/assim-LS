// Round 2 of the APR check (25 Dec 2026): what a window's days rest on, on made-up pools (MOCKUP · MADE-UP NUMBERS).
//   1  the counters' day: a stable pool whose price sits in a deep tick whenever a row is read and trades in a thin one: the day
//      reads 29 times its fees (lib/windows.mjs PROOF). Proven volume takes its place, or the window gives no fees
//   2  a swap-read day held without its two amounts counts against either token's own market price
//   3  volume from the swaps, never from fees no swap paid; those fees stay in the income, tagged
//   4  nothing unproven becomes 0 or a stretched number
// Each planted fault runs the same check on the rule taken out, and it is caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../lib/windows.mjs';
import * as X from '../lib/exactfees.mjs';
import { marketBook } from '../lib/sanity.mjs';
import { HOUR, DAY, merge, emptySeries } from '../lib/snapshots.mjs';

const NOW = Date.UTC(2026, 11, 14, 9), TIER = 0.0001, KEEP = 0.75, RATE = TIER * KEEP; // a 0.01% pool, the LPs keep 3/4
const POOL = { feeTier: TIER, lpKeeps: KEEP, d0: 6, d1: 6, usd0: 1, usd1: 1, tvlUsd: 2e7, gasUsd: 0.06, inRangeUsd: () => 1e7 };
const CONFIG = { ticket: 1000, holdDays: { ethereum: 14 }, windows: ['24h', '7d', '30d'] };
const near = (a, b, rel) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a / b - 1) <= rel;
const Q96 = 2n ** 96n, day0 = (t) => Math.floor(t / DAY) * DAY;
// swaps every hour, `vol` USD a day; each meets liquidity `L(t)`, while the rows (every rowH hours) see `seen(t)`; one: { day: USD }
// a payment no swap made (a donation), at noon of that day
function sim({ days = 33, rowH = 24, vol = () => 24e6, L = () => 10n ** 15n, seen = L, one = {} } = {}) {
  const from = day0(NOW) - days * DAY, fg = [0n, 0n], rows = [], exact = new Map(), exactVol = new Map(), oneOff = new Map(), volumes = new Map();
  let side = 0;
  for (let t = from; t <= NOW; t += HOUR) {
    const d = day0(t);
    if ((t - from) % (rowH * HOUR) === 0 || t === NOW) rows.push({ t: t + (t === NOW ? 0 : 300e3), block: Math.round((t - from) / 12e3) + 1, sqrtPriceX96: Q96, tick: 0, L: seen(t), fg0: fg[0], fg1: fg[1], parked: 0.3 });
    if (t === NOW) break;
    side ^= 1;
    const usd = vol(t) / 24, lp = usd * RATE, put = (x) => { fg[side] += (BigInt(Math.round(x * 1e6)) << 128n) / L(t); const e = exact.get(d) || [0, 0]; e[side] += x * 1e6; exact.set(d, e); };
    put(lp);
    const v = exactVol.get(d) || [0, 0]; v[side] += usd * 1e6; exactVol.set(d, v); volumes.set(d, (volumes.get(d) || 0) + usd);
    const o = one[Math.round((d - day0(NOW)) / DAY)];
    if (o && t - d === 12 * HOUR) { put(o); const x = [0, 0]; x[side] = o * 1e6; oneOff.set(d, x); }
  }
  for (const m of [exact, exactVol, oneOff, volumes]) for (const d of [...m.keys()]) if (d + DAY > NOW) m.delete(d);
  // the last 24 hours' swaps, one an hour, as the scan reads them
  const last = []; for (let t = NOW - DAY; t < NOW; t += HOUR) last.push({ t: t + 60e3, raw: [0, (vol(t) / 24) * RATE * 1e6], vol: [0, (vol(t) / 24) * 1e6] });
  const cur = rows.at(-1);
  return { cur, replay: { from: NOW - DAY, to: NOW, swaps: last }, exact, exactVol, oneOff, volumes, series: merge(emptySeries(), rows, { now: NOW }) };
}
const only = (m, keep) => new Map([...m].filter(([d]) => keep(Math.round((d - day0(NOW)) / DAY)))); // by days back: -1 = yesterday
const run = (s, w, pool = {}, parts = {}) => W.windowMetrics({ window: w, series: s.series, cur: s.cur, pool: { ...POOL, ...pool }, config: CONFIG, chain: 'ethereum' }, { parts: { ...W.PARTS, ...parts } });
const OLD = { agrees: () => true, steady: () => true, goodRecord: () => true, unproven: () => false, proven: () => null }; // the rules before round 2
const truthDay = 24e6 * RATE; // $1,800 a day

// the price sits in the deep tick at every row and trades in the thin one: 29 times too much, with both ends equal
const deep = { L: () => 10n ** 15n, seen: () => 29n * 10n ** 15n };

test('1: the counters read a day 29 times its fees when the rows meet a deeper tick than the swaps; the proven volume takes its place', () => {
  const s = sim(deep), half = only(s.exact, (k) => k >= -14);
  const old = run(s, '30d', { exact: half }, OLD);
  assert.ok(old.lpFeesUsd / old.days > 10 * truthDay, `the fault as it was: ${(old.lpFeesUsd / old.days / truthDay).toFixed(1)} times the swaps' fees`);
  const now30 = { exact: half, exactVol: only(s.exactVol, (k) => k >= -14), volumes: s.volumes, replay: s.replay }, w = run(s, '30d', now30);
  assert.ok(near(w.lpFeesUsd / w.days, truthDay, 0.01), `now ${(w.lpFeesUsd / w.days / truthDay).toFixed(3)}`);
  assert.ok(near(w.volUsd / w.days, 24e6, 0.01));
  assert.ok(w.feeSrc.g >= 15 && w.feeSrc.s >= 13, JSON.stringify(w.feeSrc));
  assert.ok(Math.abs(w.feeSrc.s + w.feeSrc.x + w.feeSrc.g - w.days) < 0.02, 'the days by source add up');
  // the daily record too: the proven day in the counters' place, marked
  const g = w.daily.filter((d) => d.src === 'g');
  assert.ok(g.length >= 15 && g.every((d) => near(d.feesPer1k, w.daily.find((x) => x.src === 's').feesPer1k, 0.01)), `${g.length} days`);
  assert.ok(run(s, '30d', { exact: half }, { ...OLD, byMap: () => true }).daily.some((d) => d.feesPer1k > 20 * g[0].feesPer1k), 'as it was');
  // the position's own fees (26 Dec 2026, lib/ownfees.mjs): the days' fees do not bear out what the counters grew by at the rows'
  // liquidity (1 in 29): in doubt, so no figure, and the record holds the floor, the day's fees over that liquidity
  assert.ok(w.feeApr === null && w.net === null && w.doubt > 25 && w.feeAprMap > 0, JSON.stringify({ a: w.feeApr, d: w.doubt }));
  // planted faults: the volume never judged, and the counters always believed
  assert.ok(run(s, '30d', now30, { agrees: () => true }).lpFeesUsd > 5 * w.lpFeesUsd);
});

test('1: nothing to prove the days and a pool whose counters misread its own swap days: no fees at all, never a guess', () => {
  const s = sim(deep), half = only(s.exact, (k) => k >= -14), w = run(s, '30d', { exact: half, replay: s.replay });
  for (const k of ['lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'feeApr', 'aggApr', 'net', 'edge', 'top3Share', 'netEx3', 'feeSrc', 'priceSrc', 'oneOff']) assert.equal(w[k], null, k);
  assert.ok(w.unproven >= 15, `${w.unproven} days nothing proves`);
  assert.ok(w.spark.fees.every((x) => x == null)); assert.ok(Number.isFinite(w.days) && w.days > 29);
  assert.ok(w.daily.every((d) => d.src === 's' || d.t === s.cur.t), 'the unproven days are not in the record');
  // planted faults: the pool's own record ignored (its rows look steady), or the days counted as 0
  assert.ok(run(s, '30d', { exact: half, replay: s.replay }, { goodRecord: () => true }).lpFeesUsd > 10 * 30 * truthDay);
  const zero = run(s, '30d', { exact: half, replay: s.replay }, { unproven: () => false, poolRaw: () => [0n, 0n] });
  assert.ok(zero.lpFeesUsd != null && zero.lpFeesUsd / zero.days < 0.6 * truthDay, 'a gap filled as zero reads half the fees: caught by the null above');
});

test('1: liquidity that moves between the rows is not steady; a pool that holds still keeps its counters, and a few unproven days do not blank a window', () => {
  const still = sim(), a = run(still, '30d');
  assert.ok(near(a.lpFeesUsd / a.days, truthDay, 0.02) && a.feeSrc.x > 29 && !('u' in a.feeSrc) && !('unproven' in a), JSON.stringify(a.feeSrc));
  // a large LP in for the first of every two days, seen only as the rows find it
  const jump = sim({ L: (t) => (Math.floor(t / DAY) % 2 ? 10n ** 15n : 10n ** 16n) });
  assert.equal(run(jump, '30d').lpFeesUsd, null); assert.equal(run(jump, '30d').unproven > 20, true);
  // three days of it among proven ones: counted, flagged
  const few = run(jump, '30d', { exact: only(jump.exact, (k) => k > -10 || k < -12) });
  assert.ok(few.feeSrc.u >= 2.9 && few.feeSrc.u <= 4 && few.lpFeesUsd > 0, JSON.stringify(few.feeSrc));
  // ... unless they bring most of the fees
  const loud = sim({ L: jump0, seen: jump0, vol: (t) => (Math.abs(Math.round((day0(t) - day0(NOW)) / DAY) + 11) <= 1 ? 40 * 24e6 : 24e6) });
  assert.equal(run(loud, '30d', { exact: only(loud.exact, (k) => k > -10 || k < -12) }).lpFeesUsd, null);
  // a pool that earned nothing is a read 0, whatever its liquidity did
  const dead = sim({ vol: () => 0, L: jump0 });
  assert.equal(run(dead, '30d').lpFeesUsd, 0);
});
const jump0 = (t) => (Math.floor(t / DAY) % 2 ? 10n ** 15n : 10n ** 16n);

test('1: the outside volume counts only once proven on the pool\'s own swap days: absurd, unproven or a dynamic fee never', () => {
  const s = sim(deep), half = only(s.exact, (k) => k >= -14), times = (m, k) => new Map([...m].map(([d, v]) => [d, v * k]));
  for (const [label, v, ex, pool] of [['1,000 times too high', times(s.volumes, 1000), half, {}], ['20% too low', times(s.volumes, 0.8), half, {}], ['one day to compare', s.volumes, only(s.exact, (k) => k >= -1), {}], ['3 days, one of them 30% off', new Map([...s.volumes].map(([d, v], i, a) => [d, i === a.length - 2 ? v * 1.3 : v])), only(s.exact, (k) => k >= -3), {}], ['no fixed fee', s.volumes, half, { feeTier: null }]])
    assert.ok(!run(s, '30d', { exact: ex, volumes: v, replay: s.replay, ...pool }).feeSrc?.g, label);
  assert.equal(W.provenVolumes(s.volumes, new Map([...half].map(([d, a]) => [d, (a[0] + a[1]) / 1e6])), null), null);
  assert.equal(W.provenVolumes(s.volumes, new Map([...half].map(([d, a]) => [d, (a[0] + a[1]) / 1e6])), RATE).size, s.volumes.size);
  assert.ok(run(s, '30d', { exact: only(s.exact, (k) => k >= -3), volumes: s.volumes, replay: s.replay }).feeSrc.g > 25, 'a pool just met: 3 days, all of them right');
  // a day the source has no figure for is not a 0: it stays unproven
  const holes = only(s.volumes, (k) => k >= -14);
  assert.ok(run(s, '30d', { exact: half, volumes: holes }).unproven >= 15);
});

test('1: the part-day at the window\'s start takes the held day\'s share when the counters disagree with it', () => {
  const s = sim({ ...deep, rowH: 1 }), w = run(s, '7d', { exact: s.exact, exactVol: s.exactVol, replay: s.replay }), old = run(s, '7d', { exact: s.exact, replay: s.replay }, OLD);
  assert.ok(near(w.lpFeesUsd / w.days, truthDay, 0.01) && near(w.feeSrc.s, w.days, 0.01), JSON.stringify([w.feeSrc, w.days]));
  assert.ok(old.lpFeesUsd > 2 * w.lpFeesUsd, `${old.lpFeesUsd} against ${w.lpFeesUsd}`);
  // the hour before the last 24 hours' swaps had none (all trade between 12:00 and 18:00): it adds nothing, however busy
  // its day was (planted fault: the day's figure spread over its hours)
  const noon = sim({ ...deep, rowH: 1, vol: (t) => (t % DAY >= 12 * HOUR && t % DAY < 18 * HOUR ? 96e6 : 0) }), p24 = { exact: noon.exact, exactVol: noon.exactVol, replay: noon.replay };
  const sum = noon.replay.swaps.reduce((a, x) => a + x.raw[1] / 1e6, 0), w24 = run(noon, '24h', p24);
  assert.ok(w24.days > 1.02 && near(w24.lpFeesUsd, sum, 1e-9) && near(w24.volUsd, 24e6, 1e-9), JSON.stringify([w24.days, w24.lpFeesUsd, sum]));
});

test('2: a day held as a token1 total counts against the tokens\' own market prices where no candle has the token as its base; off market it does not', () => {
  const T0 = '0x' + 'a'.repeat(40), USDT = '0x' + 'b'.repeat(40), px = 2 * 10 ** (6 - 18), d = (k) => day0(NOW) - k * DAY;
  const P = { id: 'p', chain: 'ethereum', t0: T0, t1: USDT, tvl: 1e6, weth: null };
  const gt = new Map([['p', { t: NOW, b: 0, days: new Map([3, 4, 5, 6, 7].map((k) => [d(k), [1e5, 2]])) }]]), book = marketBook([P], gt);
  const e = { d: new Map([[d(5), [2000, px]], [d(4), [3000, px * 1.3]], [d(3), [0, px]]]) }, dec = { d0: 18, d1: 6 };
  // the fault as it was: the dollar token is on no candle's base side, so the pair has no price and only the empty day counts
  assert.deepEqual([...X.windowDays(e, { ...dec, mkt: (t) => book.pxOn(P, t) }).keys()], [d(3)]);
  const path = (v) => Array.from({ length: 40 }, (_, k) => ({ t: NOW - k * DAY, px: v })).reverse(), m = W.dayMarket(book, P, [null, path(1)]);
  assert.equal(m.px(d(5)), 2);
  assert.deepEqual([...X.windowDays(e, { ...dec, mkt: m.px }).keys()].sort(), [d(5), d(3)].sort(), 'the day 30% off market stays out');
  // a token with no price anywhere: no reference, never a guess; the book's own close comes first
  assert.equal(W.dayMarket(book, P, null).px(d(5)), null); assert.equal(W.dayMarket(book, P, [path(9), path(1)]).px(d(5)), 2); assert.equal(m.px(d(30)), null);
});

test('3: volume is the swaps\' own; a donation stays in the fees, tagged, and is never volume (planted fault: fees ÷ rate)', () => {
  const gift = 20 * truthDay, s = sim({ rowH: 1, one: { '-3': gift } }), pool = { exact: s.exact, exactVol: s.exactVol, oneOff: s.oneOff };
  const w = run(s, '7d', pool), vol = 24e6 * w.days;
  assert.ok(near(w.volUsd, vol, 0.03), `volume ${w.volUsd} of ${vol}`);
  assert.ok(near(w.lpFeesUsd, truthDay * w.days + gift, 0.01), 'the donation is real income');
  assert.ok(near(w.oneOff.usd, gift, 1e-6) && w.oneOff.days === 1, JSON.stringify(w.oneOff));
  assert.ok(near(w.protocolFeesUsd, 24e6 * TIER * (1 - KEEP) * w.days, 0.01), 'the protocol took nothing of it');
  const day = w.daily.find((x) => x.one); assert.ok(near(day.one, 20 / 21, 0.01) && w.daily.filter((x) => x.one).length === 1);
  // as it was: the day's fees ÷ the rate
  assert.ok(run(s, '7d', { exact: s.exact }).volUsd > 3 * vol);
  // a pool with none carries no tag; the last 24 hours' replay tags its own
  assert.equal(run(sim({ rowH: 1 }), '7d').oneOff, null);
  const swaps = Array.from({ length: 24 }, (_, k) => ({ t: NOW - DAY + (k + 0.5) * HOUR, raw: [0, 75e6], vol: [0, 1e12] }));
  const r = run(s, '24h', { ...pool, replay: { from: NOW - DAY, to: NOW, swaps: [...swaps, { t: NOW - 60e3, raw: [0, 5000e6], vol: [0, 0], one: 1 }] } });
  assert.ok(near(r.volUsd, 24e6 * r.days, 0.01) && near(r.oneOff.usd, 5000, 1e-6), JSON.stringify([r.volUsd, r.oneOff]));
  // a pool with no LP fee still shows the volume its swaps made, not a blank
  const free = run(s, '24h', { ...pool, feeTier: 0, lpKeeps: null, replay: { from: NOW - DAY, to: NOW, swaps: swaps.map((x) => ({ ...x, raw: [0, 0] })) }, exact: new Map() });
  assert.ok(near(free.volUsd, 24e6, 0.06), `${free.volUsd}`);
});

test('3: the reader records what no swap paid; older days show it only where there can be no doubt; the cache keeps it', () => {
  const pool = { v: 3, dex: 'uniswap', fee: 3000 }, st = { setting: 0x44, sqrtPriceX96: Q96 }, sw = { kind: 'swap', v: 3, dex: 'uniswap', in: 0, amountIn: 1_000_000n, block: 5, logIndex: 1 };
  const r = X.dayFees(pool, [sw, { kind: 'flash', v: 3, paid: [400n, 80n], block: 6, logIndex: 1 }], { start: st, end: st });
  assert.deepEqual([r.f0, r.f1, r.x0, r.x1, r.v0, r.v1], [2550, 60, 300, 60, 1_000_000, 0]);
  const plain = X.dayFees(pool, [sw], { start: st, end: st }); assert.ok(!('x0' in plain)); assert.equal(X.sxEntry(plain).length, 7);
  const D = day0(NOW) - 2 * DAY, sx = X.emptyCache(); sx.p.set('0xaa', { c: 'ethereum', t: NOW, d: new Map([[D - DAY, X.sxEntry(plain)], [D, X.sxEntry(r)]]), s0: null });
  const back = X.unpackSx(JSON.parse(JSON.stringify(X.packSx(sx, { now: NOW })))).p.get('0xaa');
  assert.deepEqual([...back.d], [...sx.p.get('0xaa').d], 'kept and read back');
  const flat = X.emptyCache(); flat.p.set('0xaa', { c: 'ethereum', t: NOW, d: new Map([[D, X.sxEntry(plain)]]), s0: null }); assert.ok(!('x0' in X.packSx(flat, { now: NOW }).p['0xaa']));
  const fees = X.windowDays(back, { d0: 6, d1: 6 }), ex = X.windowExtras(back, fees, { feeTier: 0.003, keeps: 0.75 });
  assert.deepEqual([...ex.one], [[D, [300, 60]]]); assert.deepEqual(ex.vol.get(D), [1_000_000, 0]);
  // read before it was recorded: fees above the whole tier's are not the swaps'; a higher LP share back then is
  const old = (f0) => ({ d: new Map([[D, [f0, 1, 1e6, f0, 0, 1e6, 0]]]) }), oneOf = (f0, o = { feeTier: 0.003, keeps: 0.75 }) => [...X.windowExtras(old(f0), X.windowDays(old(f0), {}), o).one.values()];
  assert.deepEqual(oneOf(60_000), [[57_750, 0]]); assert.deepEqual(oneOf(3000), []); assert.deepEqual(oneOf(60_000, {}), [], 'a dynamic fee: not known');
  const q = { d: new Map([[D, [60_000, 1, 1e6]]]) }; assert.deepEqual([...X.windowExtras(q, X.windowDays(q, { d0: 6, d1: 6, mkt: () => 1 }), { feeTier: 0.003, keeps: 0.75 }).one.values()], [[0, 57_750]]);
});
