// The APR audit's follow-up (15 Dec 2026), on made-up pools (MOCKUP · MADE-UP NUMBERS) from a small simulator: a market price
// walks, the pool's own price follows it inside the arbitrage band (± the fee) and retail trades bounce it around in there;
// passes snapshot the pool's state, and the swap list is the independent answer.
//   A  σ from the MARKET's hourly prices first ('1h'), the pool's own gated hours only where the market has none ('1h-pool'),
//      the daily closes when the hours are too few ('1d'): a thin 1% pool's own hours read the band's bounce as risk
//   B  the last 24 hours' swap replay counts after the window's last exact day: a pool whose price crosses a large range's
//      edge within the hour reads 30% low on the counters (one liquidity figure an interval) even from hourly rows; the
//      window-vs-replay check is explained by the fee identity instead of blocking the gem
//   C  the market's hourly prices: DefiLlama's chart at period=1h (the host the daily history reads), in chunks, kept and
//      read on from the last hour held; the scan feeds them and the replay to the windows
// Every test fails on 23e94eb (the code before; namespace imports, so a function the old code lacks fails its own test only),
// and each runs a planted fault.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as W from '../lib/windows.mjs';
import * as X from '../lib/exactfees.mjs';
import * as H from '../lib/history.mjs';
import * as P from '../lib/pools.mjs';
import * as WATCH from '../lib/watch.mjs';
import { swapFees } from '../lib/swaps.mjs';
import { HOUR, DAY, merge, emptySeries } from '../lib/snapshots.mjs';
import { initLock } from '../lib/lock.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { openStore } from '../lib/store.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NOW = Date.UTC(2026, 11, 14, 18, 40);
const D0 = 18, D1 = 6, USD0 = 2.5, USD1 = 1;           // token0 18 decimals at $2.50, token1 6 decimals at $1
const POOL = { feeTier: 0.01, lpKeeps: 1, d0: D0, d1: D1, usd0: USD0, usd1: USD1, tvlUsd: 5e5, gasUsd: 0.06 };
const CONFIG = { ticket: 1000, holdDays: { ethereum: 14 }, toxicMarkout: 0.6, minPairAgeDays: 180, windows: ['24h', '7d', '30d'] };
const FLOW = { '24h': { swaps: 72, traders: 72, markout: 0.2, traders7d: 150, tradersDays: 7 }, '7d': { gemFlow: { markoutToFee: 0.2, traders7d: 150, tradersDays: 7 } }, '30d': { gemFlow: { markoutToFee: 0.2, traders7d: 150, tradersDays: 7 } } };
const sqrtX96 = (p) => BigInt(Math.round(Math.sqrt(p * 10 ** (D1 - D0)) * 2 ** 96));
const tickOf = (p) => Math.floor(Math.log(p * 10 ** (D1 - D0)) / Math.log(1.0001));
const usdRaw = (a, side) => (Number(a) / 10 ** (side === 0 ? D0 : D1)) * (side === 0 ? USD0 : USD1);
const near = (a, b, rel) => Number.isFinite(a) && Number.isFinite(b) && (a === b || Math.abs(a / b - 1) <= rel);
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const gauss = (rnd) => { const u = Math.max(1e-12, rnd()), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };

// ---- the simulator --------------------------------------------------------------------------------------------------------
// 5-minute steps over `days`: the market's log price walks at sigmaDay; the pool's log price stays within ±band of it (the
// arbitrage band) and a retail trade every 20 minutes pushes it by ±bounce inside the band. A pass every passMin minutes at
// offsetMin past snapshots the pool (price, liquidity at the price, fee counters); the market's hourly points sit 1 minute
// past each hour. Swaps: one every 5 minutes, usd(t) each, alternating sides, a 1% fee the LPs keep whole, booked against
// the liquidity at the price then (L(t)). The exact days and the replay come from the swap list itself.
function sim({ days = 32, sigmaDay = 0.04, band = 0.01, bounce = 0.006, seed = 7, passMin = 30, offsetMin = 5, usd = () => 400, L = () => 10n ** 18n } = {}) {
  const rnd = mulberry32(seed), from = NOW - days * DAY, n = days * 288, step = sigmaDay / Math.sqrt(288);
  let m = 0, p = 0, side = 0;
  const fg = [5n << 128n, 9n << 128n], rows = [], swaps = [], market = [];
  for (let i = 0; i <= n; i++) {
    const t = from + i * 300e3;
    if (i > 0) m += step * gauss(rnd);
    if (i % 4 === 0) p += (rnd() < 0.5 ? -1 : 1) * bounce; // a retail trade
    p = Math.min(m + band, Math.max(m - band, p)); // arbitrage keeps the pool inside the band
    if (t >= NOW) break;
    const px = 2.5 * Math.exp(p);
    // a pass, then the swap of this step
    const mm = Math.round((t % HOUR) / 60e3);
    if ((mm - offsetMin + 60) % passMin === 0) rows.push({ t, block: 20_000_000 + i * 25, sqrtPriceX96: sqrtX96(px), tick: tickOf(px), L: L(t), fg0: fg[0], fg1: fg[1], parked: 0.3 });
    if (mm === 0) market.push({ t: t + 60e3, px: 2.5 * Math.exp(m) });
    side ^= 1;
    const tt = t + 150e3, dd = side === 0 ? D0 : D1, uu = side === 0 ? USD0 : USD1;
    const amountIn = BigInt(Math.round((usd(tt) / uu) * 10 ** Math.min(dd, 15))) * 10n ** BigInt(Math.max(0, dd - 15));
    const lp = (amountIn * 10000n) / 1000000n;
    fg[side] = BigInt.asUintN(256, fg[side] + (lp << 128n) / L(tt));
    swaps.push({ t: tt, side, lp, block: 20_000_000 + i * 25 + 12 });
  }
  rows.push({ t: NOW, block: 20_000_000 + n * 25, sqrtPriceX96: sqrtX96(2.5 * Math.exp(p)), tick: tickOf(2.5 * Math.exp(p)), L: L(NOW), fg0: fg[0], fg1: fg[1], parked: 0.3 });
  const exact = new Map();
  for (const s of swaps) { const d = Math.floor(s.t / DAY) * DAY; if (d + DAY > NOW) continue; const a = exact.get(d) || [0, 0]; a[s.side] += Number(s.lp); exact.set(d, a); }
  const replay = { from: NOW - DAY, to: NOW, swaps: swaps.filter((s) => s.t >= NOW - DAY && s.t <= NOW).map((s) => ({ t: s.t, raw: s.side === 0 ? [Number(s.lp), 0] : [0, Number(s.lp)] })) };
  return { rows, cur: rows.at(-1), swaps, exact, replay, market, series: merge(emptySeries(), rows, { now: NOW }) };
}
const truth = (swaps, from, to) => swaps.filter((s) => s.t > from && s.t <= to).reduce((a, s) => a + usdRaw(s.lp, s.side), 0);
const realized = (market, from, to) => { const m = market.filter((x) => x.t >= from && x.t <= to); let s2 = 0, dt = 0; for (let i = 1; i < m.length; i++) { const r = Math.log(m[i].px / m[i - 1].px); s2 += r * r; dt += (m[i].t - m[i - 1].t) / DAY; } return Math.sqrt(s2 / dt); };
const run = (s, w, { pool = {}, series = s.series, cur = s.cur, parts } = {}) =>
  W.windowMetrics({ window: w, series, cur, pool: { ...POOL, flow: FLOW, ...pool }, config: CONFIG, chain: 'ethereum' }, parts ? { parts: { ...W.PARTS, ...parts } } : undefined);

// ---- A. σ from the market's hours -------------------------------------------------------------------------------------------
test('A: σ reads the market\'s hourly prices first (sigBasis 1h), free of the prices\' own noise: a 1% pool\'s band bounce and an aggregator\'s jitter read 1.4× in plain hourly returns (planted fault: plain hourly returns)', () => {
  const s = sim({ sigmaDay: 0.04, seed: 11, bounce: 0.01 });
  // the market's hourly points as an aggregator gives them: the true price with ±0.8% jitter of its own every hour
  const rnd = mulberry32(99), noisy = s.market.map((x) => ({ t: x.t, px: x.px * Math.exp(0.008 * gauss(rnd)) }));
  const truth30 = realized(s.market, NOW - 30 * DAY, NOW);
  const ws = W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW, market: s.market, marketH: noisy }, config: CONFIG, chain: 'ethereum' });
  const own = W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW, market: s.market }, config: CONFIG, chain: 'ethereum' });
  const plainOf = (marketH) => W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW, market: s.market, ...(marketH ? { marketH } : {}) }, config: CONFIG, chain: 'ethereum' }, { parts: { ...W.PARTS, hourVariance: ({ y1, d1 }) => y1 / d1 } });
  // the precondition: plain hourly returns read the noise as risk, the pool's own (the code before) and the aggregator's alike
  assert.ok(plainOf(null)['30d'].sigma > 1.25 * truth30, `the pool's own hours, plain: ${plainOf(null)['30d'].sigma} vs ${truth30}`);
  assert.ok(plainOf(noisy)['30d'].sigma > 1.25 * truth30, `the aggregator's hours, plain: ${plainOf(noisy)['30d'].sigma}`);
  for (const k of ['24h', '7d', '30d']) assert.equal(ws[k].sigBasis, '1h', k);
  assert.ok(near(ws['30d'].sigma, truth30, 0.15), `30d σ ${ws['30d'].sigma} vs the market's own ${truth30}`);
  assert.ok(near(ws['7d'].sigma, realized(s.market, NOW - 7 * DAY, NOW), 0.25));
  // no market hours: the pool's own, as '1h-pool', the band's bounce taken out the same way
  assert.ok(own['30d'].sigBasis === '1h-pool' && near(own['30d'].sigma, truth30, 0.2), `${own['30d'].sigBasis} ${own['30d'].sigma}`);
  // LVR ∝ σ²: the cost falls with σ, the fees do not move
  const p0 = plainOf(null)['30d'];
  assert.ok(ws['30d'].lvr < 0.8 * p0.lvr && ws['30d'].net > p0.net && ws['30d'].lpFeesUsd === p0.lpFeesUsd);
  // planted fault: the market's hours ignored and plain hourly returns: the bounce is back
  const faulty = run(s, '30d', { pool: { market: s.market, marketH: noisy }, parts: { marketHours: () => [], hourVariance: ({ y1, d1 }) => y1 / d1 } });
  assert.ok(faulty.sigma > 1.25 * truth30 && faulty.sigBasis === '1h-pool');
  // W.hourVariance: the two-scale difference; a non-positive one falls back to the long lag; too few long pairs, the hours
  assert.ok(near(W.hourVariance({ y1: 3e-4, d1: 1 / 24, yK: 8e-4, dK: 6 / 24, nK: 100 }), (8e-4 - 3e-4) / (5 / 24), 1e-12));
  assert.ok(near(W.hourVariance({ y1: 9e-4, d1: 1 / 24, yK: 8e-4, dK: 6 / 24, nK: 100 }), 8e-4 / (6 / 24), 1e-12));
  assert.ok(near(W.hourVariance({ y1: 3e-4, d1: 1 / 24, yK: null, dK: null, nK: 0 }), 3e-4 * 24, 1e-12));
  assert.ok(near(W.hourVariance({ y1: 3e-4, d1: 1 / 24, yK: 8e-4, dK: 6 / 24, nK: 19 }), 8e-4 / (6 / 24), 1e-12), 'a short window: the long lag alone');
});

test('A: an hour the market lacks is filled from the pool\'s own gated hours, never counted twice; the pool\'s hours carrying most → 1h-pool; too few hours → the daily closes (planted fault: no market return kept)', () => {
  const s = sim({ sigmaDay: 0.03, seed: 23, days: 12 });
  const from = NOW - 10 * DAY, gap = [NOW - 6 * DAY, NOW - 3 * DAY], rows = s.rows.filter((r) => r.t >= from); // the window's rows
  const holed = s.market.filter((x) => !(x.t > gap[0] && x.t < gap[1]));
  const keep = () => true;
  const a = W.sigmaHours({ market: holed, rows, keep, from, to: NOW });
  assert.equal(a.basis, '1h');
  assert.ok(Math.abs(a.marketDays - 7) < 0.1 && Math.abs(a.poolDays - 3) < 0.1, JSON.stringify(a));
  assert.ok(Math.abs(a.days - (a.marketDays + a.poolDays)) < 1e-9 && a.days <= 10 + 1e-9, 'every moment once');
  // a market that covers everything leaves the pool's rows out (no return counted twice), but for the minutes after its last
  // point (18:01 here; the pool's 18:05, 18:35 and now)
  const full = W.sigmaHours({ market: s.market, rows, keep, from, to: NOW });
  assert.ok(full.poolDays < HOUR / DAY && full.basis === '1h' && Math.abs(full.days - 10) < 0.05, JSON.stringify(full));
  // the market for 3 of the 10 days: the pool's hours carry most
  const short = s.market.filter((x) => x.t >= NOW - 3 * DAY);
  assert.equal(W.sigmaHours({ market: short, rows, keep, from, to: NOW }).basis, '1h-pool');
  // an off-market pool row inside the gap is left out and bridged (its neighbours' return spans both hours)
  const off = rows.find((r) => r.t > gap[0] + DAY && r.t < gap[1] - DAY);
  const gated = W.sigmaHours({ market: holed, rows, keep: (r) => r !== off, from, to: NOW });
  assert.ok(Math.abs(gated.poolDays - a.poolDays) < 1e-9 && gated.n === a.n - 1, 'one return fewer, the same days');
  // too few: under 12 returns → null; in a window, the daily closes ('1d')
  assert.equal(W.sigmaHours({ market: s.market.slice(-6), rows: [], keep, from, to: NOW }), null);
  const thin = { h: s.series.h.filter((r) => r.t >= NOW - 3 * HOUR), d: s.series.d };
  const w = run(s, '30d', { series: thin, pool: { market: s.market, marketH: s.market.slice(-3) } });
  assert.ok(w.sigBasis === '1d' && w.sigma > 0, JSON.stringify(w && [w.sigBasis, w.sigma]));
  // planted fault: market returns never kept (a gap limit of 0) → the pool's hours carry it all
  assert.equal(W.sigmaHours({ market: s.market, rows, keep, from, to: NOW, mktGapMs: 0 }).basis, '1h-pool');
});

// ---- B. the 24 h swap replay -----------------------------------------------------------------------------------------------
// over the last two days the price crosses into a large LP's range 20 to 40 minutes past every hour (ten times the liquidity
// there); every pass, at 5 past, sees only the thin side, so the counters book those 20 minutes' fees at a tenth. Before
// that the liquidity is steady (the counters are right there, so a window's head before its first exact day is too).
const crossFrom = (t0) => (t) => { const mm = (t % HOUR) / 60e3; return t >= t0 && mm >= 20 && mm < 40 ? 10n ** 19n : 10n ** 18n; };
test('B: the 24 h window counts the swap replay where the counters read 30% low from the hourly rows; the 7d and 30d windows after their last exact day (planted fault: the replay ignored)', () => {
  const s = sim({ L: crossFrom(NOW - 2 * DAY), passMin: 60, bounce: 0, sigmaDay: 0.01, seed: 3 });
  const plain = run(s, '24h', { pool: { exact: s.exact } }), rep = run(s, '24h', { pool: { exact: s.exact, replay: s.replay } });
  const tr24 = truth(s.swaps, NOW - rep.days * DAY, NOW);
  assert.ok(plain.lpFeesUsd < 0.8 * tr24, `precondition: the counters alone read ${(plain.lpFeesUsd / tr24).toFixed(3)}`);
  assert.ok(near(rep.lpFeesUsd, tr24, 0.01), `${(rep.lpFeesUsd / tr24).toFixed(4)} of the swaps over ${rep.days} d`);
  assert.ok(rep.feeSrc.s >= 0.95 && rep.feeSrc.x <= 0.1, JSON.stringify(rep.feeSrc));
  // the daily record's last entry (the last 24 hours) is the replay's, src 's'
  const last = rep.daily.at(-1), V = rep.inRangeUsd ?? null;
  assert.equal(last.src, 's');
  if (V != null) assert.ok(near((last.feesPer1k * (V + CONFIG.ticket)) / 1000, truth(s.swaps, s.replay.from - 1, NOW), 0.002));
  // the 7d window: its exact days, then the replay from the last one's end (no moment twice); the counters only before
  const w7 = run(s, '7d', { pool: { exact: s.exact, replay: s.replay } }), w7x = run(s, '7d', { pool: { exact: s.exact } });
  const first7 = s.series.h.filter((r) => r.t >= NOW - 7 * DAY - HOUR)[0].t, tr7 = truth(s.swaps, first7, NOW);
  assert.ok(near(w7.lpFeesUsd, tr7, 0.004), `7d ${(w7.lpFeesUsd / tr7).toFixed(4)} of the swaps`);
  assert.ok(w7x.lpFeesUsd < 0.98 * tr7, `precondition: the counters after the last exact day read ${(w7x.lpFeesUsd / tr7).toFixed(4)}`);
  assert.ok(Math.abs(w7.feeSrc.s - (6 + 18 / 24 + 40 / 1440)) < 0.02, JSON.stringify(w7.feeSrc));
  const w30 = run(s, '30d', { pool: { exact: s.exact, replay: s.replay } }), first30 = s.series.d.filter((r) => r.t >= NOW - 31 * DAY)[0].t;
  assert.ok(near(w30.lpFeesUsd, truth(s.swaps, first30, NOW), 0.004));
  // a replay that does not end at this state (3 hours stale) is not counted; none at all: the counters, never 0
  assert.equal(run(s, '24h', { pool: { exact: s.exact, replay: { ...s.replay, to: NOW - 3 * HOUR } } }).lpFeesUsd, plain.lpFeesUsd);
  assert.ok(plain.lpFeesUsd > 0);
  // planted fault: a window maths that ignores the replay reads the counters' shortfall again
  assert.ok(run(s, '24h', { pool: { exact: s.exact, replay: s.replay }, parts: { replay: () => null } }).lpFeesUsd < 0.8 * tr24);
});

test('B: a replay that starts before the last exact day\'s end counts only after it (planted fault: the whole replay on top of the day)', () => {
  // 05:00 UTC: yesterday is an exact day, and the replay reaches back to 05:00 yesterday
  const at = Date.UTC(2026, 11, 14, 5, 0), shift = NOW - at;
  const s0 = sim({ L: crossFrom(at + shift - 2 * DAY), passMin: 60, bounce: 0, sigmaDay: 0.01, seed: 5, days: 33 });
  const mv = (x) => ({ ...x, t: x.t - shift });
  const rows = s0.rows.map(mv).filter((r) => r.t <= at), swaps = s0.swaps.map(mv).filter((x) => x.t <= at);
  const series = merge(emptySeries(), rows, { now: at }), cur = rows.at(-1);
  const exact = new Map();
  for (const x of swaps) { const d = Math.floor(x.t / DAY) * DAY; if (d + DAY > at) continue; const a = exact.get(d) || [0, 0]; a[x.side] += Number(x.lp); exact.set(d, a); }
  const replay = { from: at - DAY, to: at, swaps: swaps.filter((x) => x.t >= at - DAY).map((x) => ({ t: x.t, raw: x.side === 0 ? [Number(x.lp), 0] : [0, Number(x.lp)] })) };
  const w = W.windowMetrics({ window: '7d', series, cur, pool: { ...POOL, flow: FLOW, exact, replay }, config: CONFIG, chain: 'ethereum' });
  const first7 = series.h.filter((r) => r.t >= at - 7 * DAY - HOUR)[0].t, tr7 = truth(swaps, first7, at);
  assert.ok(exact.has(Math.floor(at / DAY) * DAY - DAY), 'yesterday is exact');
  assert.ok(near(w.lpFeesUsd, tr7, 0.004), `7d ${(w.lpFeesUsd / tr7).toFixed(4)} of the swaps`);
  assert.ok(Math.abs(w.feeSrc.s - (6 + 5 / 24)) < 0.02, JSON.stringify(w.feeSrc));
  // planted fault: the whole replay on top of yesterday's exact day counts its last 19 hours twice
  const yd = truth(swaps, at - DAY, Math.floor(at / DAY) * DAY);
  assert.ok(w.lpFeesUsd + yd > 1.08 * tr7);
});

// a zeroed slot0 from one archive answer is not a creation: a thin 1% v4 pool's cache held its days only from a recent day on, as if
// the pool was born then, though its own snapshot rows went back 90 days
test('B: a "not there" state read against what is known (an earlier held day, the first stored state) leaves the day unread, never a creation; a first day set so before is dropped and the days before it read (planted fault: the read believed)', async () => {
  const TODAY = Math.floor(NOW / DAY) * DAY, Q96 = 2n ** 96n, ID = '0x' + 'cd'.repeat(32);
  const bounds = new Map(Array.from({ length: 13 }, (_, k) => [TODAY - k * DAY, 1e6 - k * 7200]));
  const bad = bounds.get(TODAY - 5 * DAY) - 1; // the block before day D = 5 days ago: a node answers slot0 zeroed
  const io = (zeroAt) => ({ head: 1e6 + 5000, spb: 12, clock: null, blockTs: async () => null, logs: async () => [],
    state: async (ps, b) => new Map(ps.map((x) => [x.id, b === zeroAt ? false : { setting: 0, sqrtPriceX96: Q96 }])) });
  const pass = async (pool, cache, zeroAt = bad, days = 10) => { cache.b.set('ethereum', new Map(bounds)); return X.exactFeesChain({ chain: 'ethereum', pools: [pool], cache, now: NOW, io: io(zeroAt), days, concurrency: 1 }); };
  const pool = { id: ID, v: 4, dex: 'uniswap', fee: 0x800000, createdAt: null, seenAt: TODAY - 60 * DAY };
  const before = (cache) => [...cache.p.get(ID).d.keys()].filter((d) => d < TODAY - 5 * DAY).length;
  // the first stored state 60 days back. A pass whose plan reaches day D (5 days): D's zeroed start is unread ('state'), no
  // first day is set; the next pass (10 days, honest nodes) reads D and the 5 days before it
  let cache = X.emptyCache();
  const st = await pass(pool, cache, bad, 5);
  assert.ok(cache.p.get(ID).s0 === null && st.why.state === 1 && st.unborn === 0 && cache.p.get(ID).d.size === 4, JSON.stringify({ s0: cache.p.get(ID).s0, why: st.why }));
  await pass(pool, cache, -1);
  assert.ok(cache.p.get(ID).d.size === 10 && before(cache) === 5);
  // a cache whose first day a bad read set to D (the code before): dropped at the next pass, and the days before D read
  cache = X.emptyCache();
  cache.p.set(ID, { c: 'ethereum', t: NOW - HOUR, d: new Map([0, 1, 2, 3].map((k) => [TODAY - (k + 1) * DAY, [0, 1]])), s0: TODAY - 5 * DAY });
  const st2 = await pass(pool, cache, -1);
  assert.ok(st2.healed === 1 && cache.p.get(ID).s0 === null && cache.p.get(ID).d.size === 10, JSON.stringify({ healed: st2.healed, n: cache.p.get(ID).d.size }));
  // the same zeroed block ends day D-1: a day-end "not there" after a day-start that read the pool there is unread, never unborn
  cache = X.emptyCache();
  const st3 = await pass(pool, cache);
  assert.ok(st3.unborn === 0 && st3.why.state === 2 && cache.p.get(ID).s0 === null && cache.p.get(ID).d.size === 8, JSON.stringify(st3.why));
  // nothing known before (no first stored state, no creation time, no earlier day held): the read is a creation, as before
  cache = X.emptyCache();
  await pass({ ...pool, seenAt: null }, cache, bad, 5);
  assert.equal(cache.p.get(ID).s0, TODAY - 5 * DAY);
  // planted fault: a pool list without its first stored state (the reader believes the zeroed read): the days before D are
  // never asked again, honest nodes or not
  await pass({ ...pool, seenAt: null }, cache, -1);
  assert.equal(before(cache), 0, 'believed: the days before D are lost');
});

// the exact-day reader's schedule: a day too heavy to read within a pass, first in line every pass, held its slot all pass
// long, and nothing behind it was ever asked (every pool's cache stopped where the reader first met it)
test('B: a job that runs past its own cap is left and goes behind the days never tried; the days behind it are read within a few passes (planted fault: newest first alone, no cap)', async () => {
  const TODAY = Math.floor(NOW / DAY) * DAY, Q96 = 2n ** 96n;
  const H = '0x' + 'aa'.repeat(20), A = '0x' + 'bb'.repeat(20);
  const bounds = new Map(Array.from({ length: 12 }, (_, k) => [TODAY - k * DAY, 1e6 - k * 7200]));
  let T = 0; const clock = () => T;
  // the heavy pool's day: 100 chunks of 10 s each, never done within a 60 s pass; the light pool's: one chunk of 2 s
  const io = { head: 1e6 + 5000, spb: 12, clock: null, blockTs: async () => null,
    state: async (ps) => new Map(ps.map((x) => [x.id, { setting: 0, sqrtPriceX96: Q96 }])),
    logs: async (v, ids, a, z, o = {}) => { const b = o.budget; const n = ids.includes(H) ? 100 : 1; for (let k = 0; k < n; k++) { if (b && !b.take()) return null; T += ids.includes(H) ? 10e3 : 2e3; } return []; } };
  const pools = [{ id: H, v: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 30000 }, { id: A, v: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 100 }];
  const start = () => { const c = X.emptyCache(); c.b.set('ethereum', new Map(bounds)); c.p.set(A, { c: 'ethereum', t: NOW, d: new Map([1, 2].map((k) => [TODAY - k * DAY, [0, 1]])), s0: null }); return c; };
  const pass = (cache, opts = {}) => { const budget = makeBudget({ ms: 60e3, clock }); return X.exactFeesChain({ chain: 'ethereum', pools, cache, now: NOW, io: { ...io, logs: (v, ids, a, z, o) => io.logs(v, ids, a, z, { budget: o?.budget ?? budget }) }, budget, days: 8, concurrency: 1, makeJobBudget: (o) => makeBudget({ ...o, clock }), ...opts }); };
  const light = (c) => c.p.get(A).d.size;
  // the cap: the heavy day is left after 25 s (one pass now tries more than it)
  let cache = start();
  const st = await pass(cache);
  assert.ok(st.long === 1 && cache.u.get(`${H}|${TODAY - DAY}`) === 1, JSON.stringify(st));
  // the schedule: within 8 passes every light day of the window is read
  for (let k = 0; k < 7; k++) await pass(cache);
  assert.equal(light(cache), 8, `the light pool holds ${light(cache)} of its 8 days`);
  // the tries travel in snapshots.json sx, and a read forgets them
  const back = X.unpackSx(JSON.parse(JSON.stringify(X.packSx(cache, { now: NOW }))));
  assert.deepEqual([...back.u].sort(), [...cache.u].sort());
  assert.ok([...cache.u.keys()].every((k) => k.startsWith(H)), 'only the heavy days are remembered');
  // planted fault: newest first alone and no cap (every job its own pass-long read): 8 passes, and the light pool's days
  // behind the heavy ones are never asked
  cache = start();
  const plain = (c) => pass(c, { jobMs: null, recent: 0 });
  for (let k = 0; k < 8; k++) { await plain(cache); cache.u.clear(); }
  assert.equal(light(cache), 2, 'the planted fault: nothing behind the heavy day is read');
});

// the queue as the probe of 15 Dec 2026 found it (diag run 49380223659, F0): days of pools with no swap head it, their empty
// log answers unconfirmed (one node serves logs), each job running to its cap unread; behind them a pool that never reads,
// and a thin-pool-like pool missing 17 of its window's days
test('B: a 0-swap day reads as 0 from the pool\'s own state, with no log read; the 17 missing days of a pool behind a queue of empty and failing days fill within 3 passes (planted fault: the state without its counters, newest first, no cap)', async () => {
  const TODAY = Math.floor(NOW / DAY) * DAY, Q96 = 2n ** 96n, id = (c) => '0x' + c.repeat(32);
  const QS = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(id), S = '0x' + 'cc'.repeat(20), L = id('dd');
  const bounds = new Map(Array.from({ length: 33 }, (_, k) => [TODAY - k * DAY, 2e6 - k * 7200]));
  let T = 0; const clock = () => T;
  const holds = (ks) => new Map(ks.map((k) => [TODAY - k * DAY, [0, 1]]));
  const start = () => {
    const c = X.emptyCache(); c.b.set('ethereum', new Map(bounds));
    for (const q of QS) c.p.set(q, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 24 }, (_, i) => i + 7)), s0: null }); // missing the newest 6
    c.p.set(L, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 13 }, (_, i) => i + 1)), s0: null }); // missing 14..30 days back
    return c;
  };
  // state: the empty pools never move; the others move every block. Logs: the empty pools' and S's never answer within a
  // pass (10 s a chunk, unread); L's answer at once
  const io = (withFg) => ({ head: 2e6 + 5000, spb: 12, clock: null, blockTs: async () => null,
    state: async (ps, b) => new Map(ps.map((x) => [x.id, { setting: 0, sqrtPriceX96: QS.includes(x.id) ? Q96 : Q96 + BigInt(b), ...(withFg ? { fg: QS.includes(x.id) ? [5n, 7n] : [BigInt(b), 7n] } : {}) }])),
    logs: async (v, ids, a, z, o = {}) => { const slow = ids.some((x) => x !== L); for (let k = 0; k < (slow ? 100 : 1); k++) { if (o.budget && !o.budget.take()) return null; T += slow ? 10e3 : 1e3; } return slow ? null : []; } });
  const pools = [...QS.map((q) => ({ id: q, v: 4, dex: 'uniswap', fee: null, createdAt: null, w: 0 })), { id: S, v: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 10 }, { id: L, v: 4, dex: 'uniswap', fee: null, createdAt: null, w: 30 }];
  const pass = (cache, { withFg = true, ...opts } = {}) => {
    const budget = makeBudget({ ms: 60e3, clock }), f = io(withFg);
    return X.exactFeesChain({ chain: 'ethereum', pools, cache, now: NOW, io: { ...f, logs: (v, ids, a, z, o) => f.logs(v, ids, a, z, { budget: o?.budget ?? budget }) }, budget, days: 30, makeJobBudget: (o) => makeBudget({ ...o, clock }), ...opts });
  };
  const held = (c, x) => c.p.get(x).d.size;
  // a quiet day: X.quietDay on the states, and the reader records it as a read 0 with no log asked
  assert.equal(X.quietDay({ setting: 0, sqrtPriceX96: Q96, fg: [5n, 7n] }, { setting: 0, sqrtPriceX96: Q96, fg: [5n, 7n] }), true);
  assert.equal(X.quietDay({ setting: 0, sqrtPriceX96: Q96, fg: [5n, 7n] }, { setting: 0, sqrtPriceX96: Q96, fg: [5n, 8n] }), false, 'a donation or a flash loan moved a counter');
  assert.equal(X.quietDay({ setting: 0, sqrtPriceX96: Q96 }, { setting: 0, sqrtPriceX96: Q96 }), false, 'no counters read: not proven quiet');
  let cache = start();
  const st1 = await pass(cache);
  assert.ok(QS.every((q) => cache.p.get(q).d.get(TODAY - DAY)?.[0] === 0), 'an empty day reads as 0 at once (the first pass\'s budget went to the pool that never reads)');
  for (let k = 0; k < 2; k++) await pass(cache);
  assert.ok(QS.every((q) => held(cache, q) === 30), `every empty day read: ${QS.map((q) => held(cache, q))}`);
  assert.equal(held(cache, L), 30, `the pool behind the queue holds ${held(cache, L)} of its 30 window days after 3 passes`);
  assert.ok(st1.long >= 1 && [...cache.u.keys()].every((k) => k.startsWith(S)), 'only the pool that never reads is remembered');
  // planted fault: states without the counters, newest first alone, no cap: 3 passes, and the pool behind gains nothing
  cache = start();
  for (let k = 0; k < 3; k++) { await pass(cache, { withFg: false, jobMs: null, recent: 0 }); cache.u.clear(); }
  assert.equal(held(cache, L), 13, 'the planted fault: the queue of empty and failing days holds every pass');
});

// the probe of 15 Dec 2026 (diag run 49387230587, F2): a thin 1% v4 pool's missing days read slower than the 25 s cap (6 of 7 cut),
// so a fixed cap cut each of them at the same point every pass, and they never filled
test('B: a day slower than the 25 s cap gets 60 s, then 120 s, on its later tries: 17 days that each take 35 s to read fill (planted fault: a fixed 25 s cap)', async () => {
  const TODAY = Math.floor(NOW / DAY) * DAY, Q96 = 2n ** 96n, L = '0x' + 'dd'.repeat(32), F = '0x' + 'ee'.repeat(20), B = '0x' + 'ff'.repeat(20);
  const bounds = new Map(Array.from({ length: 33 }, (_, k) => [TODAY - k * DAY, 2e6 - k * 7200]));
  let T = 0; const clock = () => T;
  // L: a few swaps a day, 7 chunks of 5 s each (35 s a day); F: a fresh light pool missing its newest 5 days, 1 s a day;
  // B: a pool whose reads never come back (10 s a chunk, unread)
  const io = { head: 2e6 + 5000, spb: 12, clock: null, blockTs: async () => null,
    state: async (ps, b) => new Map(ps.map((x) => [x.id, { setting: 0, sqrtPriceX96: Q96 + BigInt(b), fg: [BigInt(b), 7n] }])),
    logs: async (v, ids, a, z, o = {}) => {
      const kind = ids.includes(B) ? 'b' : ids.includes(L) ? 'l' : 'f', n = kind === 'b' ? 100 : kind === 'l' ? 7 : 1;
      for (let k = 0; k < n; k++) { if (o.budget && !o.budget.take()) return null; T += kind === 'f' ? 1e3 : kind === 'l' ? 5e3 : 10e3; }
      return kind === 'b' ? null : [];
    } };
  const pools = [{ id: B, v: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 50 }, { id: F, v: 3, dex: 'uniswap', fee: 3000, createdAt: null, w: 20 }, { id: L, v: 4, dex: 'uniswap', fee: null, createdAt: null, w: 50 }];
  const holds = (ks) => new Map(ks.map((k) => [TODAY - k * DAY, [0, 1]]));
  const start = () => {
    const c = X.emptyCache(); c.b.set('ethereum', new Map(bounds));
    c.p.set(L, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 13 }, (_, i) => i + 1)), s0: null }); // missing 14..30 days back
    c.p.set(F, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 25 }, (_, i) => i + 6)), s0: null });  // missing the newest 5
    c.p.set(B, { c: 'ethereum', t: NOW, d: holds(Array.from({ length: 30 }, (_, i) => i + 1)), s0: null }); // missing none in the window...
    c.p.get(B).d.delete(TODAY - 2 * DAY); // ...but one day it never reads
    return c;
  };
  const pass = (cache, opts = {}) => { const budget = makeBudget({ ms: 60e3, clock }); return X.exactFeesChain({ chain: 'ethereum', pools, cache, now: NOW, io: { ...io, logs: (v, ids, a, z, o) => io.logs(v, ids, a, z, { budget: o?.budget ?? budget }) }, budget, days: 30, concurrency: 1, makeJobBudget: (o) => makeBudget({ ...o, clock }), ...opts }); };
  const held = (c) => c.p.get(L).d.size;
  let cache = start(), passes = 0;
  while (held(cache) < 30 && passes < 30) { await pass(cache); passes++; }
  assert.equal(held(cache), 30, `thin-pool-like: ${held(cache)} of 30 days after ${passes} passes`);
  assert.ok(passes <= 20, `${passes} passes (one 60 s pass, one slot, a 35 s day each)`);
  assert.equal(cache.p.get(F).d.size, 30, 'the fresh light days too');
  assert.ok((cache.u.get(`${B}|${TODAY - 2 * DAY}`) ?? 0) >= X.EXACT.chronic, 'the day that never reads ends behind everything');
  // planted fault: a fixed 25 s cap cuts every 35 s day at the same point, every pass
  cache = start();
  for (let k = 0; k < 30; k++) await pass(cache, { jobCaps: [25e3] });
  assert.equal(held(cache), 13, 'the planted fault: none of the 17 slow days fills');
});

test('B: replayOf books each swap\'s LP fee (the protocol\'s part out), v4 donations and v3 flash loans at their blocks\' moments; anything it can\'t work out → null', () => {
  const t0 = Date.UTC(2026, 11, 14), timeOf = (b) => t0 + (b - 100) * 12e3;
  // v4: fee 10,990 pips with 1,000 to the protocol each way (protocolFee 1000 | 1000 << 12)
  const meta4 = { protocolFee: 1000 | (1000 << 12) };
  const s4 = [{ v: 4, in: 0, amountIn: 10n ** 18n, fee: 10990, block: 101 }, { v: 4, in: 1, amountIn: 5_000_000n, fee: 10990, block: 103 }, { v: 4, in: null, amountIn: 0n, fee: 10990, block: 104 }];
  const d4 = [{ kind: 'donate', v: 4, paid: [7n, 0n], block: 102 }];
  const r = X.replayOf(s4, d4, meta4, { timeOf, from: t0, to: t0 + DAY });
  assert.deepEqual(r.swaps.map((x) => x.t), [timeOf(101), timeOf(102), timeOf(103)]);
  assert.deepEqual(r.swaps.map((x) => x.raw), [[Number(swapFees(s4[0], meta4).lp), 0], [7, 0], [0, Number(swapFees(s4[1], meta4).lp)]]);
  assert.equal(r.swaps[0].raw[0], Number((10n ** 18n * 9990n) / 1000000n));
  // v3: a 1% tier, the protocol 1/4 of token0's side, a flash loan paying 400 and 80
  const meta3 = { fee: 10000, feeProtocol: 4, dex: 'uniswap' };
  const r3 = X.replayOf([{ v: 3, dex: 'uniswap', in: 0, amountIn: 1_000_000n, block: 110 }], [{ kind: 'flash', v: 3, paid: [400n, 80n], block: 111 }], meta3, { timeOf, from: t0, to: t0 + DAY });
  assert.deepEqual(r3.swaps.map((x) => x.raw), [[7500, 0], [300, 80]]);
  // not whole → null (the counters stand): a fee setting unread, a moment unknown, no read at all
  assert.equal(X.replayOf(s4, [], { protocolFee: null }, { timeOf, from: t0, to: t0 + DAY }), null);
  assert.equal(X.replayOf(s4, [], meta4, { timeOf: (b) => (b === 103 ? null : timeOf(b)), from: t0, to: t0 + DAY }), null);
  assert.equal(X.replayOf(null, [], meta4, { timeOf, from: t0, to: t0 + DAY }), null);
  // a read with no swaps is a real zero: an empty replay, not null
  assert.deepEqual(X.replayOf([], [], meta4, { timeOf, from: t0, to: t0 + DAY }).swaps, []);
  // planted fault: the whole fee (the protocol's part kept in) books 10,990 pips, not 9,990
  assert.notEqual(r.swaps[0].raw[0], Number((10n ** 18n * 10990n) / 1000000n));
});

test('B: window-vs-replay passes within 10%, or where the swaps reproduce the counters along their path and the replay is whole; else it fails as before (planted fault: any gap explained)', () => {
  assert.equal(W.replayCheck(1.05), true);
  assert.equal(W.replayCheck(0.65), false, 'unexplained: a fail, the gem blocked as before');
  assert.equal(W.replayCheck(0.65, { feeIdentity: true, replay: true }), true, 'the thin v4 pool\'s case');
  assert.equal(W.replayCheck(0.65, { feeIdentity: true, replay: false }), false, 'no whole replay: the windows still count the counters');
  assert.equal(W.replayCheck(0.65, { feeIdentity: null, replay: true }), false);
  assert.equal(W.replayCheck(0.65, { feeIdentity: false, replay: true }), false);
  assert.equal(W.replayCheck(null, { feeIdentity: true, replay: true }), null);
  // planted fault: a rule that lets any gap through with a replay passes the unexplained one
  const loose = (r, o) => (Number.isFinite(r) ? Math.abs(r - 1) <= 0.1 || !!o.replay : null);
  assert.notEqual(loose(0.65, { feeIdentity: null, replay: true }), W.replayCheck(0.65, { feeIdentity: null, replay: true }));
});

// ---- C. the market's hourly prices ------------------------------------------------------------------------------------------
test('C: hourlyHistory reads DefiLlama at period=1h in chunks, batches coins, splits a refused batch, stops at the budget; the cache reads on from the last hour; hourlyPath is token1 per token0 (planted fault: daily points)', async () => {
  const now = Math.floor(Date.UTC(2026, 11, 14, 18) / 1000), urls = [];
  const px = (k, t) => (k.endsWith('a') ? 3000 : 0.03) * (1 + 0.01 * Math.sin(t / 7200));
  const getJson = async (u) => {
    urls.push(u);
    const q = new URL(u), keys = decodeURIComponent(q.pathname.split('/chart/')[1]).split(','), start = Number(q.searchParams.get('start')), span = Number(q.searchParams.get('span'));
    if (keys.includes('ethereum:0xbad')) throw new Error('HTTP 400');
    return { coins: Object.fromEntries(keys.map((k) => [k, { prices: Array.from({ length: span }, (_, i) => ({ timestamp: start + i * 3600 + 30, price: px(k, start + i * 3600) })).filter((p) => p.timestamp <= now) }])) };
  };
  const keys = ['ethereum:0xa', 'ethereum:0xb'];
  const r = await H.hourlyHistory(getJson, keys, { now, spacingMs: 0 });
  assert.ok(urls.every((u) => /period=1h/.test(u) && /coins\.llama\.fi\/chart\//.test(u)), 'the daily history\'s host, hourly');
  // DefiLlama's limit (20 Dec 2026): coins × points at most 500 a call, so both coins' 745 hours read in 3 calls of 250 points
  assert.equal(urls.length, Math.ceil((31 * 24 + 1) / (H.HOURLY.maxPoints / 2)), 'one call a chunk, both coins in it');
  assert.ok(urls.every((u) => 2 * Number(new URL(u).searchParams.get('span')) <= H.HOURLY.maxPoints));
  const a = r.series.get('ethereum:0xa');
  assert.ok(a.length >= 31 * 24 - 2 && a.every((p, i) => i === 0 || p.t - a[i - 1].t === 3600), `${a.length} hourly points, ascending, no duplicates at the chunks' seams`);
  // a refused batch is split in halves: the good coin is read, the bad one unread
  urls.length = 0;
  const r2 = await H.hourlyHistory(getJson, ['ethereum:0xa', 'ethereum:0xbad'], { now, spacingMs: 0, hours: 48 });
  assert.ok(r2.series.has('ethereum:0xa') && !r2.series.has('ethereum:0xbad') && r2.unread.includes('ethereum:0xbad'));
  // the budget: once spent, the keys left are skipped (asked on a later pass), never an empty series
  let calls = 0;
  const budget = { take: () => ++calls <= 1, over: () => calls >= 1, left: () => 0 };
  const r3 = await H.hourlyHistory(getJson, ['ethereum:0xa', ...Array.from({ length: 9 }, (_, i) => `ethereum:0xc${i}`)], { now, spacingMs: 0, hours: 24, batch: 8, budget });
  assert.ok(r3.skipped.length === 2 && r3.series.size === 8, JSON.stringify([r3.skipped, r3.series.size]));
  // the cache: due when never asked or 2 hours on; reads on from the last hour held; trims to its 32 days
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-hourly-')), file = path.join(dir, 'h.json');
  const c = H.makeHourlyCache(file, { now: now * 1000 });
  assert.equal(c.due('ethereum:0xa'), true);
  c.put('ethereum:0xa', a); c.save();
  const c2 = H.makeHourlyCache(file, { now: now * 1000 + HOUR });
  assert.ok(!c2.due('ethereum:0xa') && c2.last('ethereum:0xa') === a.at(-1).t && c2.get('ethereum:0xa').length === a.length);
  assert.ok(H.makeHourlyCache(file, { now: now * 1000 + 2 * HOUR }).due('ethereum:0xa'));
  urls.length = 0;
  await H.hourlyHistory(getJson, ['ethereum:0xa'], { now: now + 3 * 3600, spacingMs: 0, from: new Map([['ethereum:0xa', c2.last('ethereum:0xa')]]) });
  assert.ok(urls.length === 1 && Number(new URL(urls[0]).searchParams.get('start')) >= now - 3600, 'the incremental read starts at the last hour held');
  // the path: token1 per token0 at token0's points
  const path0 = H.hourlyPath(a, r.series.get('ethereum:0xb'));
  assert.ok(path0.length === a.length && near(path0[5].px, a[5].price / r.series.get('ethereum:0xb')[5].price, 1e-12) && path0[5].t === a[5].t * 1000);
  assert.equal(H.hourlyPath(a, null), null);
  // planted fault: the daily chart (the history's own period) gives the windows no hourly return
  const daily = a.filter((p) => p.t % 86400 < 3600).map((p) => ({ t: p.t * 1000, px: p.price }));
  assert.equal(W.sigmaHours({ market: daily, rows: [], from: -Infinity, to: Infinity }), null);
});

test('C: the scan reads the market\'s hourly prices and the 24 h replay into every window, and prints its σ sources as counts (fake world)', () => {
  const DUMMY = 'apr fixes 2 test dummy passphrase, not a secret';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-scan-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fakes', 'fake-scan.mjs')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY } });
  assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout + r.stderr);
  const line = r.stdout.split('\n').find((l) => l.startsWith('σ basis: '));
  assert.ok(line && /30d 1h [1-9]/.test(line) && !/\$\d|0x[0-9a-f]{6,}/i.test(line), line);
  // the hourly prices' own line (20 Dec 2026), counts only: the fake DefiLlama refuses a call over 500 points, as the real one
  const hl = r.stdout.split('\n').find((l) => l.startsWith('hourly prices: '));
  assert.ok(hl && /^hourly prices: ethereum (\d+) tokens asked, \1 answered, 0 refused, 0 unknown to DefiLlama, 0 unanswered, 0 left for later, \d+ cached; \d+ calls, 0 splits/.test(hl) && !/\$\d|0x[0-9a-f]{6,}/i.test(hl), hl);
  const live = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } }).get('live.json');
  const w30 = live.pools.map((p) => p.w['30d']).filter(Boolean);
  assert.ok(w30.length && w30.every((w) => ['1h', '1h-pool', '1d', null].includes(w.sigBasis)) && w30.some((w) => w.sigBasis === '1h'), JSON.stringify(w30.map((w) => w.sigBasis)));
  // the 24 h windows count the day's swaps (feeSrc s) wherever the swaps were read
  const w24 = live.pools.map((p) => p.w['24h']).filter((w) => w && w.feeSrc);
  assert.ok(w24.length && w24.every((w) => w.feeSrc.s >= 0.9), JSON.stringify(w24.map((w) => w.feeSrc)));
  assert.ok(fs.existsSync(path.join(dir, 'out', 'cache', 'history-1h.json')), 'the hourly prices are kept for the next pass');
});

// ---- D. a tracked pool never vanishes for a figure or a read missing -------------------------------------------------------
test('D: a chosen pool whose state or map is unread keeps its last entry, marked stale, under 2 hours old (planted fault: dropped)', () => {
  const t0 = Date.UTC(2026, 11, 14, 18, 9), prev = { t: t0, pools: [{ id: 'a', pair: 'A/B', w: { '30d': { net: -0.3 } } }, { id: 'b', pair: 'B/C' }, { id: 'c', pair: 'C/D', stale: t0 - 60 * 60e3 }, { id: 'd', pair: 'D/E', stale: t0 - 100 * 60e3 }] };
  const out = [{ id: 'b', pair: 'B/C' }];
  const got = P.carryStale(out, { chosen: ['a', 'b', 'c', 'd', 'e'], prev, now: t0 + 30 * 60e3 });
  assert.deepEqual(got.map((x) => [x.id, x.stale]), [['a', t0], ['c', t0 - 60 * 60e3]], 'a: carried (its read 30 min old; a losing pool too); b: read this pass; c: carried again (90 min); d: 130 min, left out; e: never seen');
  assert.equal(got[0].w['30d'].net, -0.3, 'its figures as they were');
  assert.deepEqual(P.carryStale(out, { chosen: ['a'], prev, now: t0 + 3 * 3600e3 }), [], 'older than 2 hours: left out as before');
  assert.deepEqual(P.carryStale(out, { chosen: [], prev, now: t0 + 60e3 }), [], 'not chosen this pass (left the list): not carried');
  // planted fault: no carry (an age limit of 0, the code before) drops the pool the pass chose and could not read
  assert.deepEqual(P.carryStale(out, { chosen: ['a'], prev, now: t0 + 30 * 60e3, maxAgeMs: 0 }), []);
});

test('D: the scan keeps a pool whose map read failed this pass, marked stale, and says how many in the public log (fake world; the code before drops it: the test fails on 23e94eb)', () => {
  const DUMMY = 'apr fixes 2 stale test dummy passphrase, not a secret';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-scan-'));
  initLock({ dir: path.join(dir, 'lock'), passphrase: DUMMY, iterations: 1000 });
  const pass = (extra = {}) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'fakes', 'fake-scan.mjs')], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, LOCK_PASSPHRASE: DUMMY, ...extra } });
  const store = openStore({ lockDir: path.join(dir, 'lock'), outDir: path.join(dir, 'out', 'data'), env: { LOCK_PASSPHRASE: DUMMY } });
  const ID = '0x' + 'a'.repeat(40);
  assert.ok(pass().stdout.includes('PASS sealed outputs'));
  const first = store.get('live.json');
  assert.ok(first.pools.some((x) => x.id === ID && x.stale == null));
  const r = pass({ FAKE_MAP_UNREAD: ID });
  assert.ok(r.stdout.includes('PASS sealed outputs'), r.stdout + r.stderr);
  const live = store.get('live.json'), x = live.pools.find((q) => q.id === ID);
  assert.ok(x && x.stale === first.t && x.pair === first.pools.find((q) => q.id === ID).pair, 'still there, marked stale with its last read');
  assert.ok(live.pools.filter((q) => q.id !== ID).every((q) => q.stale == null), 'the others read fresh');
  assert.ok(r.stdout.split('\n').some((l) => /^stale: 1 pools carried/.test(l)), 'the public line counts it');
});

test('D: choosePools never takes a pool of unknown size as 0: it keeps its last known size, or with none is kept ahead of the cap (planted fault: unknown as 0)', () => {
  const W8 = '0x' + '42'.repeat(20), TOKW = '0x' + '77'.repeat(20);
  const ws = { pools: new Set(), tokens: new Set([TOKW]), gone: new Set() };
  // 24 watched pools below the floors, of known size $20k..$43k, and one whose size this pass did not read
  const known = Array.from({ length: 24 }, (_, i) => ({ v: 3, id: '0x' + (i + 1).toString(16).padStart(40, '0'), t0: TOKW, t1: W8, tvl: 20000 + 1000 * i }));
  const unknown = { v: 4, id: '0x' + 'cd'.repeat(32), t0: '0x' + '0'.repeat(40), t1: TOKW, aggReserveUsd: null };
  const floors = (p) => (p.v === 3 ? p.tvl >= 300000 : p.aggReserveUsd >= 100000);
  const pick = (o = {}) => WATCH.choosePools([...known, unknown], { base: floors, watched: (p) => WATCH.isWatched(p, ws), ...o }).pick.map((p) => p.id);
  assert.ok(pick().includes(unknown.id), 'no size known at all: kept (ahead of the cap), never the first cut');
  assert.ok(pick({ lastValue: (p) => (p.id === unknown.id ? 49500 : null) }).includes(unknown.id), 'its size the last pass knew ($49.5K) keeps it');
  assert.ok(!pick({ lastValue: (p) => (p.id === unknown.id ? 5000 : null) }).includes(unknown.id), 'a last size below all the others: cut by the cap as before');
  // planted fault: unknown taken as 0 (the code before) cuts it first
  assert.ok(!pick({ value: (p) => p.tvl ?? p.aggReserveUsd ?? 0 }).includes(unknown.id));
});
