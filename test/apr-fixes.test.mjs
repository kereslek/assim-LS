// The APR audit's fixes (14 Dec 2026, the owner's "yes fix all"), each on made-up pools (MOCKUP · MADE-UP NUMBERS) built by
// a small simulator: swaps move the fee counters exactly as a pool does (LP fee × 2^128 ÷ active liquidity), passes
// snapshot the state, and the swap list is the independent answer (and the exact days the swaps give).
//   1  the gem's yield reads its own window's days, each day's costs the window's own; a window whose net is ≤ 0 has no yield;
//      the 24h window takes the 7d window's yield (the coordinator's call: one day alone is too jumpy)
//   2  a window counts the exact swap days in place of the counters' (Δ fee growth × the liquidity at an interval's ends)
//   3  σ from hourly returns in every window, each hour within 10% of the market's; the daily closes only as a fallback
//   4  a re-centre swaps through the pair's cheapest liquid pool, else the pool's own tier (no assumed 0.3% route)
//   5  traders a week = distinct senders over the last 7 days, never the day's transactions × 7, and never blank while the
//      record is new or partial (scaled to 7 days, a lower bound, or the old count as an upper bound)
//   and the new fields: top3Share, netEx3, sigBasis per window; lpFeePct, protoFeePct per pool.
// Every test fails on the code before the fixes (shown in the run log of 14 Dec 2026), and each runs a planted fault.
// Namespace imports, so a function the old code lacks fails its own test only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../lib/windows.mjs';
import * as G from '../lib/gem.mjs';
import * as E from '../lib/economics.mjs';
import * as X from '../lib/exactfees.mjs';
import * as F from '../lib/flowq.mjs';
import * as P from '../lib/pools.mjs';
import { HOUR, DAY, merge, emptySeries, rowsIn } from '../lib/snapshots.mjs';

// ---- a made-up 1% pool ------------------------------------------------------------------------------------------------
const NOW = Date.UTC(2026, 11, 14, 2, 40);
const D0 = 18, D1 = 6, USD0 = 2.5, USD1 = 1;           // token0 18 decimals at $2.50, token1 6 decimals at $1
const POOL = { feeTier: 0.01, lpKeeps: 1, d0: D0, d1: D1, usd0: USD0, usd1: USD1, tvlUsd: 5e5, gasUsd: 0.06 };
const CONFIG = { ticket: 1000, holdDays: { ethereum: 14 }, toxicMarkout: 0.6, minPairAgeDays: 180, windows: ['24h', '7d', '30d'] };
const FLOW = { '24h': { swaps: 72, traders: 72, markout: 0.2, traders7d: 150, tradersDays: 7 }, '7d': { gemFlow: { markoutToFee: 0.2, traders7d: 150, tradersDays: 7 } }, '30d': { gemFlow: { markoutToFee: 0.2, traders7d: 150, tradersDays: 7 } } };
const sqrtX96 = (p) => BigInt(Math.round(Math.sqrt(p * 10 ** (D1 - D0)) * 2 ** 96));
const tickOf = (p) => Math.floor(Math.log(p * 10 ** (D1 - D0)) / Math.log(1.0001));
const usdRaw = (a, side) => (Number(a) / 10 ** (side === 0 ? D0 : D1)) * (side === 0 ? USD0 : USD1);
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y), m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const near = (a, b, rel) => Number.isFinite(a) && Number.isFinite(b) && (a === b || Math.abs(a / b - 1) <= rel);
function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// a random walk of the pool's price on a 5-minute grid, σ a day (deterministic)
function walk(sigmaDay, seed = 5, days = 32) {
  const rnd = mulberry32(seed), n = days * 288, lp = new Float64Array(n + 1), step = sigmaDay / Math.sqrt(288);
  for (let i = 1; i <= n; i++) { const u = Math.max(1e-12, rnd()), v = rnd(); lp[i] = lp[i - 1] + step * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  const t0 = NOW - days * DAY;
  return (t) => 2.5 * Math.exp(lp[Math.max(0, Math.min(n, Math.round((t - t0) / 300e3)))]);
}
// swaps every swapMin minutes (sides alternating, usd(t) each, a 1% fee the LPs keep whole), a pass every passMin minutes
// at offsetMin past; the exact days are the swap list's own per UTC day.
function sim({ days = 31, passMin = 30, offsetMin = 5, swapMin = 20, usd = () => 500, L = () => 10n ** 18n, price = () => 2.5 } = {}) {
  const from = NOW - days * DAY, ev = [];
  for (let t = Math.ceil(from / (swapMin * 60e3)) * swapMin * 60e3 + 7 * 60e3; t < NOW; t += swapMin * 60e3) ev.push({ t });
  for (let t = Math.floor(from / (passMin * 60e3)) * passMin * 60e3 + offsetMin * 60e3; t < NOW; t += passMin * 60e3) if (t >= from) ev.push({ t, pass: true });
  ev.push({ t: NOW, pass: true });
  ev.sort((a, b) => a.t - b.t || (a.pass ? -1 : 1));
  const fg = [5n << 128n, 9n << 128n], rows = [], swaps = [];
  let side = 0;
  for (const e of ev) {
    if (e.pass) {
      const p = price(e.t);
      rows.push({ t: e.t, block: 20_000_000 + Math.floor((e.t - from) / 12e3), sqrtPriceX96: sqrtX96(p), tick: tickOf(p), L: L(e.t), fg0: fg[0], fg1: fg[1], parked: 0.3 });
      continue;
    }
    side ^= 1;
    const d = side === 0 ? D0 : D1, u = side === 0 ? USD0 : USD1;
    const amountIn = BigInt(Math.round((usd(e.t) / u) * 10 ** Math.min(d, 15))) * 10n ** BigInt(Math.max(0, d - 15));
    const lp = (amountIn * 10000n) / 1000000n;
    fg[side] = BigInt.asUintN(256, fg[side] + (lp << 128n) / L(e.t));
    swaps.push({ t: e.t, side, lp });
  }
  const exact = new Map();
  for (const s of swaps) { const d = Math.floor(s.t / DAY) * DAY; if (d + DAY > NOW) continue; const a = exact.get(d) || [0, 0]; a[s.side] += Number(s.lp); exact.set(d, a); }
  return { rows, cur: rows.at(-1), swaps, exact, series: merge(emptySeries(), rows, { now: NOW }) };
}
const truth = (swaps, from, to) => swaps.filter((s) => s.t > from && s.t <= to).reduce((a, s) => a + usdRaw(s.lp, s.side), 0);
const run = (s, w, { pool = {}, series = s.series, cur = s.cur, parts } = {}) =>
  W.windowMetrics({ window: w, series, cur, pool: { ...POOL, flow: FLOW, ...pool }, config: CONFIG, chain: 'ethereum' }, parts ? { parts: { ...W.PARTS, ...parts } } : undefined);
const firstFeeRow = (series, w) => { const ms = W.windowMs(w), tier = ms <= 7 * DAY ? 'h' : 'd', step = tier === 'h' ? HOUR : DAY; return rowsIn(series, tier, NOW - ms - step, NOW - 1).find((r) => r.fg0 != null && r.L != null); };
// where a window's fees start: its own start, or its first fee row where that is later (lib/windows.mjs feesFrom)
const startOf = (series, w) => Math.max(firstFeeRow(series, w).t, NOW - W.windowMs(w));
const marketOf = (price, from = NOW - 32 * DAY) => { const m = []; for (let t = Math.floor(from / HOUR) * HOUR; t <= NOW; t += HOUR) m.push({ t, px: price(t) }); return m; };
const T0 = Date.UTC(2026, 9, 20);
const days = (nets, cost = 0.2) => nets.map((n, i) => ({ t: T0 + (i + 1) * DAY, feesPer1k: n + cost, net: n }));
const gemIn = { thinness: 0.004, markoutToFee: 0.2, traders7d: 200, persistence: 0.5, checks: [] };

// ---- 1. the gem's yield reads its own window's span; a window whose net is ≤ 0 has no yield ----------------------------
test('fix 1: a window whose own net is ≤ 0 has no yield, whatever its typical day read (planted fault: the rule dropped)', () => {
  const g = G.gemNow({ ...gemIn, daily: days([1, 1.1, 0.9, 1, 1.05, 0.95, 1]), netPer1kDay: -0.3 });
  assert.ok(g.why.y > 0, 'precondition: the typical day itself is positive');
  assert.equal(g.parts.yield, 0, `yield ${g.parts.yield} on a net below zero`);
  assert.equal(g.why.yz, 1);
  assert.equal(G.whyTotal({ total: g.total, ...g.parts, why: g.why }), g.total, 'the why still adds up');
  // a net above zero keeps the yield the typical day gives
  const pos = G.gemNow({ ...gemIn, daily: days([1, 1.1, 0.9, 1, 1.05, 0.95, 1]), netPer1kDay: 0.3 });
  assert.equal(pos.parts.yield, Math.round(45 * Math.min(1, 1 / (500 / 365))));
  assert.equal(pos.why.yz, 0);
  // planted fault: a gem without the rule (the window's own net not given) scores the full typical day
  assert.ok(G.gemNow({ ...gemIn, daily: days([1, 1.1, 0.9, 1, 1.05, 0.95, 1]) }).parts.yield > 0);
});

test('fix 1: the typical day reads the window\'s own days (span), not always the last 7 (planted fault: span ignored)', () => {
  const nets = [...Array(23).fill(-1), ...Array(7).fill(2)];
  const g30 = G.gemNow({ ...gemIn, daily: days(nets), netPer1kDay: 0.2, span: 30 });
  assert.deepEqual([g30.why.yd, g30.why.y, g30.parts.yield], [30, -1, 0], JSON.stringify(g30.why));
  const g7 = G.gemNow({ ...gemIn, daily: days(nets), netPer1kDay: 0.2, span: 7 });
  assert.deepEqual([g7.why.yd, g7.why.y], [7, 2]);
  // planted fault: the last 7 days read for the 30-day window give it the full yield the bug gave
  assert.ok(G.gemNow({ ...gemIn, daily: days(nets), netPer1kDay: 0.2, span: 7 }).parts.yield > g30.parts.yield);
});

test('fix 1: every window\'s yield is the median of its own days, each day net of that window\'s own costs; the ETH/WOO case scores 0', () => {
  // σ 5% a day; small swaps for 23 days, then a busy week: the 30-day net is below zero, the last week's days above it
  const price = walk(0.05, 11), s = sim({ price, usd: (t) => (t > NOW - 7 * DAY ? 3000 : 100) });
  const ws = W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW, exact: s.exact, market: marketOf(price) }, config: CONFIG, chain: 'ethereum' });
  for (const k of ['7d', '30d']) {
    const w = ws[k], span = Math.round(W.windowMs(k) / DAY), cost = ((w.lvr + w.swapCost + w.gas) * 1000) / 365;
    for (const d of w.daily) if (d.feesPer1k != null) assert.ok(Math.abs(d.feesPer1k - cost - d.net) <= 0.002 * Math.max(1, Math.abs(d.net)), `${k}: a day's net is its fees less this window's costs`);
    const own = w.daily.slice(-span).map((d) => d.net).filter(Number.isFinite);
    assert.ok(own.length >= 3 && Math.abs(w.gem.why.y - median(own)) <= 1e-3 * Math.max(1, Math.abs(median(own))) && w.gem.why.yd === own.length, `${k}: the median of its own ${own.length} days (yd ${w.gem.why.yd})`);
  }
  // the 24h window: the 7d window's yield (its record, its costs, its zero rule); its own net stays its own
  const w24 = ws['24h'], w7 = ws['7d'];
  assert.deepEqual([w24.gem.yield, w24.gem.why.y, w24.gem.why.yd, w24.gem.why.yz], [w7.gem.yield, w7.gem.why.y, w7.gem.why.yd, w7.gem.why.yz]);
  assert.deepEqual(w24.daily, w7.daily, 'the record its yield read is the one it publishes');
  assert.ok(w24.sigma !== w7.sigma && w24.net !== w7.net, 'its own σ and net');
  const w30 = ws['30d'];
  assert.ok(w30.gem.why.yd >= 28, `the 30-day window reads its 30 days: yd ${w30.gem.why.yd}`);
  assert.ok(w30.net <= 0, `precondition: the 30-day net ${w30.net} is below zero`);
  const cost30 = ((w30.lvr + w30.swapCost + w30.gas) * 1000) / 365;
  assert.ok(median(w30.daily.slice(-7).map((d) => d.feesPer1k - cost30)) > 0, 'precondition: the last week alone, at the 30-day costs, is above zero (what the old yield read)');
  assert.equal(w30.gem.yield, 0, `ETH/WOO's case: a 30-day yield of ${w30.gem.yield} on a negative net`);
  // planted fault: the 30-day typical day read from the last 7 days, without the zero rule, scores a yield
  const g = G.gemNow({ daily: w30.daily, thinness: 0.004, markoutToFee: 0.2, traders7d: 150, checks: [], span: 7 });
  assert.ok(g.parts.yield > 0);
});

test('fix 1: the 24h window takes the 7d window\'s yield: a quiet day after a good week keeps it, a busy day after a bad week does not (planted fault: its own day)', () => {
  const price = walk(0.04, 17), market = marketOf(price);
  const ws = (usd) => { const s = sim({ price, usd }); return W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW, exact: s.exact, market }, config: CONFIG, chain: 'ethereum' }); };
  // a good week, then a quiet last day: the 24h net is below zero, the 7d net above it
  const a = ws((t) => (t > NOW - DAY ? 20 : t > NOW - 8 * DAY ? 2500 : 500));
  assert.ok(a['24h'].net < 0 && a['7d'].net > 0, `precondition: 24h ${a['24h'].net}, 7d ${a['7d'].net}`);
  assert.ok(a['24h'].gem.yield > 0 && a['24h'].gem.yield === a['7d'].gem.yield && a['24h'].gem.why.yz === 0, JSON.stringify(a['24h'].gem.why));
  assert.equal(a['24h'].gem.why.y, a['7d'].gem.why.y);
  // a bad week, then one busy day: the 24h net is above zero, the 7d net below it → no yield
  const b = ws((t) => (t > NOW - DAY ? 8000 : 50));
  assert.ok(b['24h'].net > 0 && b['7d'].net <= 0, `precondition: 24h ${b['24h'].net}, 7d ${b['7d'].net}`);
  assert.deepEqual([b['24h'].gem.yield, b['24h'].gem.why.yz, b['24h'].gem.why.y], [0, 1, b['7d'].gem.why.y]);
  // a pool too young for a 7-day net keeps its own record and net (never a blank yield)
  const y = sim({ days: 2, price });
  const wy = W.allWindows({ series: y.series, cur: y.cur, pool: { ...POOL, flow: FLOW }, config: CONFIG, chain: 'ethereum' });
  assert.ok(wy['7d'].net === null && Number.isFinite(wy['24h'].net) && wy['24h'].gem.yield !== null, JSON.stringify([wy['7d'].net, wy['24h'].gem.yield]));
  // planted fault: the 24h window scoring its own day gives the busy day after a bad week a yield
  const own = G.gemNow({ daily: b['24h'].daily.slice(-1), netPer1kDay: (b['24h'].net * 1000) / 365, thinness: 0.004, markoutToFee: 0.2, traders7d: 150, checks: [], span: 1 });
  assert.ok(own.parts.yield > 0);
});

// ---- 2. exact swap days in place of the counters ----------------------------------------------------------------------
// a large LP adds ten times the pool's liquidity from 08:00 to 16:00 UTC every day and takes it out again: the counters
// over the daily rows (00:05 to 00:05, both at the low liquidity) see only a tenth of those hours' fees
const jumpL = (t) => { const h = (t % DAY) / HOUR; return h >= 8 && h < 16 ? 10n ** 19n : 10n ** 18n; };
test('fix 2: the 30-day window counts the exact swap days: within 2% of the swaps where the counters read 30% low (planted fault: exact days ignored)', () => {
  const s = sim({ L: jumpL, price: (t) => 2.5 * Math.exp(0.002 * Math.sin(t / 3.1e6)) });
  const from = startOf(s.series, '30d'), tr = truth(s.swaps, from, NOW);
  // the counters alone, over the daily rows and unquestioned, as they were read until 25 Dec 2026 (test/feedays.test.mjs)
  const daily = { view: (sr, t, ms) => ({ ...W.PARTS.view(sr, t, ms), h: [] }), unproven: () => false };
  const plain = run(s, '30d', { parts: daily }), ex = run(s, '30d', { pool: { exact: s.exact } });
  assert.ok(plain.lpFeesUsd < 0.8 * tr, `precondition: the counters alone read ${(plain.lpFeesUsd / tr).toFixed(3)} of the swaps`);
  assert.ok(near(ex.lpFeesUsd, tr, 0.02), `with the exact days: ${(ex.lpFeesUsd / tr).toFixed(4)} of the swaps`);
  assert.ok(near(ex.volUsd, tr / 0.01, 0.02), 'volume follows');
  assert.ok(ex.feeSrc.s >= 29 && ex.feeSrc.x <= 2, JSON.stringify(ex.feeSrc));
  // the daily record: each settled day its exact fees (src 's'), the last 24 hours the counters' (src 'x')
  // (by today's map, where a day's figure is its fees over one capital; the position's own also follows the liquidity: test/ownfees.test.mjs)
  ex.daily = run(s, '30d', { pool: { exact: s.exact }, parts: { byMap: () => true } }).daily;
  const V = ex.inRangeUsd ?? null, k = (CONFIG.ticket + (V ?? 0)) / 1000;
  assert.equal(ex.daily.at(-1).src, 'x');
  const sDays = ex.daily.filter((d) => d.src === 's');
  assert.ok(sDays.length >= 29, `${sDays.length} exact days in the record`);
  assert.ok(ex.daily.every((d) => d.src === 's' || d.src === 'x'));
  // each exact entry is that UTC day's swaps (made-up record ends at 00:00 of the next day)
  const perDay = (d) => truth(s.swaps, d - 1, d + DAY - 1);
  if (V == null) for (const d of sDays) { const day = d.t - DAY, f = ex.daily.find((x) => x.t === d.t); assert.ok(f.feesPer1k > 0 && near(f.feesPer1k / sDays[0].feesPer1k, perDay(day) / perDay(sDays[0].t - DAY), 0.01)); }
  else for (const d of sDays) assert.ok(near(d.feesPer1k * k, perDay(d.t - DAY), 0.002), `day ${new Date(d.t - DAY).toISOString().slice(0, 10)}`);
  // the 7-day window too (hourly rows: the counters' error sits in the hours the liquidity jumps)
  const tr7 = truth(s.swaps, startOf(s.series, '7d'), NOW);
  assert.ok(near(run(s, '7d', { pool: { exact: s.exact } }).lpFeesUsd, tr7, 0.01));
  // planted fault: a window maths that ignores the exact days reads the counters' 30% shortfall again
  assert.ok(run(s, '30d', { pool: { exact: s.exact }, parts: { ...daily, exactDays: () => new Map() } }).lpFeesUsd < 0.8 * tr);
});

test('fix 2: a day the swaps were not read is the counters\' (never 0); a q-only day counts only with its pool price within 10% of the market', () => {
  const s = sim({ L: jumpL, price: (t) => 2.5 * Math.exp(0.002 * Math.sin(t / 3.1e6)) });
  const gone = [...s.exact.keys()].sort((a, b) => a - b).at(-3), holes = new Map([...s.exact].filter(([d]) => d !== gone));
  const w = run(s, '30d', { pool: { exact: holes } });
  const e = w.daily.find((d) => d.t > gone + DAY - HOUR && d.t < gone + DAY + HOUR);
  assert.ok(e && e.src === 'x' && e.feesPer1k > 0, `the unread day comes from the counters: ${JSON.stringify(e)}`);
  assert.ok(w.feeSrc.s === holes.size - [...holes.keys()].filter((d) => d < firstFeeRow(s.series, '30d').t).length || w.feeSrc.s >= 28);
  // lib/exactfees.mjs windowDays: the cache entries as the windows take them
  const px = 2.5 * 10 ** (D1 - D0); // token1 raw per token0 raw at $2.50 vs $1
  const d = (k) => Date.UTC(2026, 11, k);
  const entry = { d: new Map([
    [d(1), [1000, px, 50, 100, 750]],          // the split: f0 = 100 token0 raw, f1 = 750 token1 raw
    [d(2), [2000, px]],                          // q only, the pool's price on market
    [d(3), [2000, px * 1.2]],                    // q only, 20% off market
    [d(4), [0, px]],                             // read, nothing earned
    [d(5), [3000, px]],                          // q only, no market reference that day
    [d(6), ['x', px]],                           // malformed
  ]) };
  const mkt = (t) => (t === d(5) ? null : 2.5);
  const got = X.windowDays(entry, { d0: D0, d1: D1, mkt });
  assert.deepEqual([...got].sort((a, b) => a[0] - b[0]), [[d(1), [100, 750]], [d(2), [0, 2000]], [d(4), [0, 0]]]);
  assert.ok(!got.has(d(3)) && !got.has(d(5)) && !got.has(d(6)), 'off market, no reference, malformed: left to the counters');
  // planted fault: a gate 25% wide lets the off-market day through
  assert.ok(X.windowDays(entry, { d0: D0, d1: D1, mkt, band: 0.25 }).has(d(3)));
});

// ---- 3. σ from hourly returns in every window, gated by the market -----------------------------------------------------
// the price swings 3% within each day and is back where it was at the same hour the next day: daily closes see nothing
const swing = (t) => 2.5 * Math.exp(0.03 * Math.sin((2 * Math.PI * (t % DAY)) / DAY) + 0.001 * Math.sin(t / 5.3e6));
test('fix 3: every window reads hourly returns (sigBasis 1h): the 30-day σ agrees with the 7-day one where the daily closes saw almost none', () => {
  const s = sim({ price: swing });
  const ws = W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW }, config: CONFIG, chain: 'ethereum' });
  const closes = W.sigmaOf(s.series.d, { minReturns: 5 });
  assert.ok(closes < 0.005, `precondition: the daily closes' σ ${closes}`);
  // the pool's own hours (no market hours given: '1h-pool' since 15 Dec 2026, test/apr-fixes2.test.mjs)
  for (const k of ['24h', '7d', '30d']) assert.equal(ws[k].sigBasis, '1h-pool', k);
  assert.ok(near(ws['30d'].sigma, ws['7d'].sigma, 0.15), `30d ${ws['30d'].sigma} vs 7d ${ws['7d'].sigma}`);
  assert.ok(ws['30d'].sigma > 5 * closes && ws['30d'].lvr > 5 * E.lvrApr(closes, ws['30d'].range), 'the intraday swings are a cost now');
  // too few hourly rows for its days (the last 2 days kept): the 30d window falls back to the daily closes, and the basis
  // says so; the 7d window's own data is those 2 days of hours (it is partial), so its hours still cover it
  const two = { h: s.series.h.filter((r) => r.t >= NOW - 2 * DAY), d: s.series.d };
  const wd = W.allWindows({ series: two, cur: s.cur, pool: { ...POOL, flow: FLOW }, config: CONFIG, chain: 'ethereum' });
  assert.deepEqual([wd['30d'].sigBasis, wd['7d'].sigBasis, wd['24h'].sigBasis], ['1d', '1h-pool', '1h-pool']);
  assert.ok(wd['30d'].sigma < ws['30d'].sigma / 4, `daily closes ${wd['30d'].sigma} vs hours ${ws['30d'].sigma}`);
  assert.ok(near(wd['24h'].sigma, ws['24h'].sigma, 1e-9), 'the 24h window reads the same hours');
  // hourly rows only every 18 hours across the week: under 12 hourly returns, so the 7d window reads its daily closes
  const sparse = { h: s.series.h.filter((r, i, a) => i === a.length - 1 || Math.round((NOW - r.t) / HOUR) % 18 === 0), d: s.series.d };
  const w7s = run(s, '7d', { series: sparse });
  assert.ok(w7s.sigBasis === '1d' && w7s.lpFeesUsd > 0, JSON.stringify([w7s.sigBasis, w7s.days]));
  // an hourly row every 6 hours of the day (4 returns) and two daily closes in it: no σ, and no basis (null, never a guess)
  const few = { h: s.series.h.filter((r) => r.t >= NOW - 25 * HOUR && Math.round((NOW - r.t) / HOUR) % 6 === 0), d: s.series.d };
  const w3 = run(s, '24h', { series: few });
  assert.ok(w3 && w3.sigma === null && w3.sigBasis === null && w3.lvr === null && w3.net === null, JSON.stringify(w3 && [w3.sigma, w3.sigBasis]));
  // planted fault: the 30-day window back on its daily rows reads the calm closes
  const faulty = run(s, '30d', { parts: { hourRows: () => [] } });
  assert.ok(faulty.sigma < ws['30d'].sigma / 5 && faulty.sigBasis === '1d');
});

test('fix 3: an hour whose pool price is more than 10% off the market\'s is left out of σ (planted fault: the gate off)', () => {
  const price = walk(0.04, 3), s = sim({ price });
  // five hourly rows of the last week pushed to 3× the price (a thin moment at an extreme tick)
  const bad = new Set(s.series.h.filter((r, i, a) => i > a.length - 150 && i % 29 === 0).slice(0, 5).map((r) => r.t));
  const spoil = (r) => (bad.has(r.t) ? { ...r, sqrtPriceX96: sqrtX96(price(r.t) * 3), tick: tickOf(price(r.t) * 3) } : r);
  const series = { h: s.series.h.map(spoil), d: s.series.d.map(spoil) };
  assert.equal(bad.size, 5);
  const market = marketOf(price);
  const clean = run(s, '7d', { pool: { market } }), gated = run(s, '7d', { series, pool: { market } }), blind = run(s, '7d', { series });
  assert.ok(near(gated.sigma, clean.sigma, 0.05), `gated ${gated.sigma} vs clean ${clean.sigma}`);
  assert.ok(blind.sigma > 2 * clean.sigma, `no market to judge by: ${blind.sigma}`);
  // the market as daily points only (a daily source): interpolated between them, the same hours are caught
  const dailyMkt = market.filter((m) => m.t % DAY === 0);
  assert.ok(near(run(s, '7d', { series, pool: { market: dailyMkt } }).sigma, clean.sigma, 0.1));
  // W.marketAt: log-linear between points, nearest within 12 h, null beyond
  const m = [{ t: 0, px: 1 }, { t: DAY, px: 4 }];
  assert.ok(Math.abs(W.marketAt(m, DAY / 2) - 2) < 1e-12 && W.marketAt(m, DAY + 11 * HOUR) === 4 && W.marketAt(m, DAY + 13 * HOUR) === null);
  // planted fault: every hour let through
  assert.ok(run(s, '7d', { series, pool: { market }, parts: { onMarket: () => true } }).sigma > 2 * clean.sigma);
});

// ---- 4. the re-centre's route ------------------------------------------------------------------------------------------
test('fix 4: a re-centre pays the pair\'s cheapest liquid pool, else its own tier: a 1% pool with no cheaper route costs 3× the old assumption', () => {
  assert.ok(Math.abs(E.swapCostPerRerange(0.01) - 0.5 * (0.01 + 0.0005)) < 1e-12, `own 1%: ${E.swapCostPerRerange(0.01)}`);
  assert.ok(Math.abs(E.swapCostPerRerange(0.01, 0.003) - 0.00175) < 1e-12);
  assert.ok(Math.abs(E.swapCostPerRerange(0.003, 0.01) - 0.00175) < 1e-12, 'a dearer route is never taken');
  assert.equal(E.swapCostPerRerange(null, 0.003), null);
  const r = E.routeTiers([
    { id: 'a', key: 'X-Y', tier: 0.01, liquid: false },
    { id: 'b', key: 'X-Y', tier: 0.003, liquid: true },
    { id: 'c', key: 'X-Y', tier: 0.0005, liquid: false },   // cheaper, but no real liquidity
    { id: 'd', key: 'X-Z', tier: 0.012, liquid: true },     // another pair (or chain)
    { id: 'e', key: 'X-Z', tier: null, liquid: true },
  ]);
  assert.deepEqual([...r], [['a', 0.003], ['b', 0.003], ['c', 0.0005], ['d', 0.012], ['e', null]]);
  // the windows: a 1% pool's swap cost with and without a 0.3% route beside it
  const s = sim({ price: walk(0.03, 7) });
  const own = run(s, '7d'), routed = run(s, '7d', { pool: { routeTier: 0.003 } });
  const N = 365 / own.rerangeDays;
  assert.ok(near(own.swapCost, N * 0.5 * (0.01 + 0.0005), 1e-9) && near(routed.swapCost, N * 0.00175, 1e-9));
  assert.ok(near(own.swapCost / routed.swapCost, 3, 1e-9), 'about 3× (some thin pairs trade only in 1%+ pools)');
  assert.ok(own.net < routed.net);
  // planted fault: the old min(tier, 0.3%) route reads the 1% pool's cost as the routed one
  const capped = (t) => (Number.isFinite(t) ? 0.5 * (Math.min(t, 0.003) + 0.0005) : null);
  assert.ok(Math.abs(capped(0.01) - E.swapCostPerRerange(0.01)) > 0.003);
});

// ---- 5. traders a week = distinct senders over 7 days --------------------------------------------------------------------
test('fix 5: the gem\'s traders a week is the week\'s distinct senders, never the day\'s transactions × 7 (planted fault: txs × 7)', () => {
  const s = sim({ price: walk(0.02, 9) });
  const flow = { '24h': { swaps: 900, traders: 900, markout: 0.2, traders7d: 20, tradersDays: 7 }, '7d': { gemFlow: { markoutToFee: 0.2, traders7d: 20, tradersDays: 7 } } };
  const w24 = run(s, '24h', { pool: { flow } }), w7 = run(s, '7d', { pool: { flow } });
  assert.deepEqual([w24.gem.why.tr, w24.gem.why.td, w7.gem.why.tr], [20, 7, 20], 'a bot\'s 900 transactions a day are not 6,300 traders');
  assert.equal(w24.traders, 900, 'the window\'s own count of transactions stays as it was');
  // no sender read: traders null and the gem says flow is missing (never 0, never the transactions)
  const none = run(s, '24h', { pool: { flow: { '24h': { swaps: 900, traders: 900, markout: 0.2 } } } });
  assert.ok(none.gem.why.tr === null && none.gem.missing.includes('flow'));
  // planted fault: the old 7 × the day's transactions scores more breadth than the 20 senders have
  assert.ok(G.flowScore({ markoutToFee: 0.2, traders7d: 900 * 7 }) > G.flowScore({ markoutToFee: 0.2, traders7d: 20 }));
});

test('fix 5: the sender record: a sender counted once over 7 days, older ones dropped, an unread week null, no address kept', () => {
  const t0 = Date.UTC(2026, 11, 1, 12), hx = (n) => '0x' + n.toString(16).padStart(64, '0'), A = '0x' + 'a1'.repeat(20), B = '0x' + 'b2'.repeat(20), C = '0x' + 'c3'.repeat(20);
  const swapsOf = (list) => list.map(([tx, block]) => ({ tx: hx(tx), block }));
  const timeOf = (now) => (b) => now - (1000 - b) * 12e3; // block 1000 = now
  // day 1: three transactions, two from A
  let txs = new Map([[hx(1), { from: A }], [hx(2), { from: A }], [hx(3), { from: B }]]);
  let rec = F.nextSenders(null, { swaps: swapsOf([[1, 900], [2, 950], [3, 990]]), txs, now: t0, timeOf: timeOf(t0) });
  assert.deepEqual(F.sendersWeek(rec, { now: t0 }), { n: 2, days: 1 });
  // day 2: A again and C
  const t1 = t0 + DAY;
  txs = new Map([[hx(4), { from: A.toUpperCase().replace('0X', '0x') }], [hx(5), { from: C }]]);
  rec = F.nextSenders(rec, { swaps: swapsOf([[4, 980], [5, 990]]), txs, now: t1, timeOf: timeOf(t1) });
  assert.deepEqual(F.sendersWeek(rec, { now: t1 }), { n: 3, days: 2 }, 'A counted once');
  // seven and a half days on with no swaps since: B (day 1) has left the week; A and C (day 2) leave on day 9
  const t8 = t0 + 7.5 * DAY;
  rec = F.nextSenders(rec, { swaps: [], txs: new Map(), now: t8, timeOf: timeOf(t8) });
  const wk8 = F.sendersWeek(rec, { now: t8 });
  assert.equal(wk8.n, 2, JSON.stringify(wk8));
  const t9 = t0 + 9 * DAY + HOUR;
  rec = F.nextSenders(rec, { swaps: [], txs: new Map(), now: t9, timeOf: timeOf(t9) });
  assert.deepEqual(F.sendersWeek(rec, { now: t9 }), { n: 0, days: 1 }, 'read, and nobody swapped: a real 0');
  // a pass that read under 95% of its transactions: not complete; what it read still counts (a lower bound, days 0)
  const t10 = t9 + 3 * HOUR, many = Array.from({ length: 20 }, (_, i) => [100 + i, 990]);
  const part = new Map(many.slice(0, 10).map(([n], i) => [hx(n), { from: '0x' + String(i).padStart(40, '7') }]));
  const r10 = F.nextSenders(rec, { swaps: swapsOf(many), txs: part, now: t10, timeOf: timeOf(t10) });
  assert.deepEqual(F.sendersWeek(r10, { now: t10 }), { n: 10, days: 0 });
  // nothing read at all, ever: null (unread, never 0)
  assert.equal(F.sendersWeek(F.nextSenders(null, { swaps: swapsOf(many), txs: new Map(), now: t10 }), { now: t10 }), null);
  // the record on disk: fingerprints only, no address; round trip
  const packed = F.packSenders(new Map([['pool', rec], ['other', r10]]), { now: t10 });
  const json = JSON.stringify(packed);
  for (const a of [A, B, C]) assert.ok(!json.toLowerCase().includes(a.slice(2, 12)), 'no address in the record');
  assert.deepEqual(F.sendersWeek(F.unpackSenders(JSON.parse(json)).get('other'), { now: t10 }), F.sendersWeek(r10, { now: t10 }));
  // planted fault: counting transactions instead of senders reads 3 on day 1, not 2
  assert.notEqual(new Set([hx(1), hx(2), hx(3)]).size, F.sendersWeek(F.nextSenders(null, { swaps: swapsOf([[1, 900], [2, 950], [3, 990]]), txs: new Map([[hx(1), { from: A }], [hx(2), { from: A }], [hx(3), { from: B }]]), now: t0, timeOf: timeOf(t0) }), { now: t0 }).n);
});

test('fix 5: the first pass after deploy (empty record, partial reads) gives every pool a gem and a flow part; scaled, lower bound and the old count flagged', () => {
  const s = sim({ price: walk(0.02, 21) }), now = NOW, hx = (n) => '0x' + n.toString(16).padStart(64, '0'), from = (i) => '0x' + String(i % 9).padStart(40, '5');
  const swaps = Array.from({ length: 40 }, (_, i) => ({ tx: hx(i + 1), block: 1000 - i }));
  const timeOf = (b) => now - (1000 - b) * 12e3;
  const all = new Map(swaps.map((x, i) => [x.tx, { from: from(i) }]));
  const half = new Map([...all].slice(0, 20));
  // each pool as the cap left it on the first pass: every sender read, half read, none read (over the cap), no swaps
  const cases = { all: { swaps, txs: all }, half: { swaps, txs: half }, none: { swaps, txs: new Map() }, quiet: { swaps: [], txs: new Map() } };
  const got = {};
  for (const [k, c] of Object.entries(cases)) {
    const wk = F.sendersWeek(F.nextSenders(null, { swaps: c.swaps, txs: c.txs, now, timeOf }), { now });
    const tw = F.tradersWeek(wk, { txs: c.swaps.length });
    const flow = { '24h': { swaps: c.swaps.length, traders: c.swaps.length, markout: 0.2, traders7d: tw?.n ?? null, tradersDays: tw?.days ?? null, tradersFrom: tw?.from ?? null } };
    const w = run(s, '24h', { pool: { flow } });
    assert.ok(w.gem.total !== null && w.gem.flow !== null && !w.gem.missing.includes('flow'), `${k}: ${JSON.stringify(w.gem.missing)}`);
    got[k] = { tr: w.gem.why.tr, td: w.gem.why.td, tx: w.gem.why.tx, flow: w.gem.flow };
  }
  assert.deepEqual(got.all, { ...got.all, tr: 9 * 7, td: 1, tx: 0 }, 'a day covered: its 9 senders scaled to 7 days');
  assert.deepEqual([got.half.tr, got.half.td, got.half.tx], [9, 0, 0], 'half read: the 9 senders read, a lower bound');
  assert.deepEqual([got.none.tr, got.none.td, got.none.tx], [40 * 7, null, 1], 'none read: the day\'s transactions × 7, flagged');
  assert.deepEqual([got.quiet.tr, got.quiet.td], [0, 1], 'no swaps: a real 0');
  // the old count is an upper bound: never more flow than the old code gave (7 × the day's transactions)
  assert.ok(G.flowScore({ markoutToFee: 0.2, traders7d: got.none.tr }) <= G.flowScore({ markoutToFee: 0.2, traders7d: 7 * 40 }));
  // the scale: days at least 1, so at most 7×; a full week unscaled; a partial day never null
  assert.deepEqual(F.tradersWeek({ n: 10, days: 0.4 }), { n: 70, days: 0.4, from: 'scaled' });
  assert.deepEqual(F.tradersWeek({ n: 10, days: 3.5 }), { n: 20, days: 3.5, from: 'scaled' });
  assert.deepEqual(F.tradersWeek({ n: 10, days: 7 }), { n: 10, days: 7, from: 'senders' });
  assert.deepEqual(F.tradersWeek(null, { txs: null }), null);
  // planted fault: the record alone (no fallback) leaves the over-the-cap pool without a flow part
  const blank = run(s, '24h', { pool: { flow: { '24h': { swaps: 40, traders: 40, markout: 0.2 } } } });
  assert.ok(blank.gem.missing.includes('flow'));
});

// ---- the new window fields: top3Share, netEx3 (and sigBasis above) --------------------------------------------------------
test('new fields: top3Share and netEx3 read the window\'s own days; null for 24 hours and under 4 days (planted fault: the top days left in)', () => {
  // every fifth UTC day five times busier
  const busy = (t) => (Math.floor(t / DAY) % 5 === 0 ? 2500 : 500);
  const s = sim({ usd: busy, price: walk(0.02, 13) });
  const ws = W.allWindows({ series: s.series, cur: s.cur, pool: { ...POOL, flow: FLOW, exact: s.exact }, config: CONFIG, chain: 'ethereum' });
  assert.deepEqual([ws['24h'].top3Share, ws['24h'].netEx3], [null, null]);
  for (const k of ['7d', '30d']) {
    const w = ws[k], span = Math.round(W.windowMs(k) / DAY), d = w.daily.slice(-span).map((x) => x.feesPer1k);
    const top = [...d].sort((a, b) => b - a).slice(0, 3), sum = (a) => a.reduce((x, y) => x + y, 0);
    assert.ok(near(w.top3Share, sum(top) / sum(d), 0.01), `${k}: top3Share ${w.top3Share} vs ${sum(top) / sum(d)}`);
    const want = w.feeApr * ((sum(d) - sum(top)) / (d.length - 3)) / (sum(d) / d.length) - w.lvr - w.swapCost - w.gas;
    assert.ok(Math.abs(w.netEx3 - want) <= 0.01 * Math.max(1, Math.abs(want)), `${k}: netEx3 ${w.netEx3} vs ${want}`);
    assert.ok(w.netEx3 < w.net && w.top3Share > 3 / span, k);
  }
  // a pool three days old: under 4 days of data, both null
  const young = sim({ days: 3, usd: busy });
  const wy = W.allWindows({ series: young.series, cur: young.cur, pool: { ...POOL, flow: FLOW, exact: young.exact }, config: CONFIG, chain: 'ethereum' });
  for (const k of ['7d', '30d']) assert.deepEqual([wy[k].top3Share, wy[k].netEx3], [null, null], k);
  // planted fault: the net with the top days left in is not netEx3
  assert.ok(Math.abs(ws['30d'].net - ws['30d'].netEx3) > 0.05);
});

// ---- the new pool fields: lpFeePct, protoFeePct (lib/pools.mjs feeSettings) ----------------------------------------------
test('new fields: lpFeePct and protoFeePct from slot0 (0 read as zero, null unread); feeTier, lpKeeps and dynamicFee made as before', () => {
  // the scan's formula before these fields (13 Dec 2026), for feeTier and the LPs' share
  const before = (p) => {
    let feeTier = null, keeps = null;
    if (p.v === 3) { feeTier = p.fee / 1e6; keeps = P.v3LpKeeps(p.s.feeProtocol, p.dex); }
    else if (Number.isFinite(p.s.lpFee) && Number.isFinite(p.s.protocolFee)) {
      const lp = p.s.lpFee / 1e6, pf = [(p.s.protocolFee & 0xfff) / 1e6, (p.s.protocolFee >> 12) / 1e6];
      const tiers = pf.map((x) => x + lp - x * lp), lpRate = pf.map((x) => lp * (1 - x));
      feeTier = (tiers[0] + tiers[1]) / 2; keeps = feeTier > 0 ? lpRate.map((r) => r / feeTier) : null;
    }
    return { feeTier, lpKeeps: keeps ? (keeps[0] + keeps[1]) / 2 : null, dynamicFee: p.v === 4 && p.fee === P.DYNAMIC_FEE };
  };
  const cases = [
    [{ v: 3, fee: 10000, dex: 'uniswap', s: { feeProtocol: 0 } }, 1, 0],                       // a v3 1% pool, protocol off
    [{ v: 3, fee: 10000, dex: 'uniswap', s: { feeProtocol: 102 } }, 10 / 12, 2 / 12],            // a thin 1% v3 pool: 1/6 each side
    [{ v: 3, fee: 10000, dex: 'uniswap', s: { feeProtocol: null } }, null, null],                // slot0 unread
    [{ v: 3, fee: 2500, dex: 'pancakeswap', s: { feeProtocol: 3300 + 3400 * 65536 } }, 0.25 * (1 - 0.335), 0.25 * 0.335],
    [{ v: 4, fee: 10000, s: { lpFee: 10000, protocolFee: 1000 + (1000 << 12) } }, 1, 0.1],       // a thin 1% v4 pool: 1% + 0.1%
    [{ v: 4, fee: P.DYNAMIC_FEE, s: { lpFee: 12000, protocolFee: 0 } }, 1.2, 0],               // SURPLUS: dynamic, no protocol cut
    [{ v: 4, fee: 3000, s: { lpFee: 3000, protocolFee: 500 + (300 << 12) } }, 0.3, 0.04],        // two directions: the mean
    [{ v: 4, fee: 3000, s: { lpFee: null, protocolFee: 0 } }, null, 0],                          // lpFee unread
  ];
  for (const [p, lpPct, protoPct] of cases) {
    const f = P.feeSettings(p), b = before(p);
    const eq = (x, y) => (x === null || y === null ? x === y : Math.abs(x - y) < 1e-9);
    assert.ok(eq(f.lpFeePct, lpPct) && eq(f.protoFeePct, protoPct), `${JSON.stringify(p)}: ${f.lpFeePct}, ${f.protoFeePct}`);
    assert.ok(eq(f.feeTier, b.feeTier) && eq(f.lpKeeps, b.lpKeeps) && f.dynamicFee === b.dynamicFee, `unchanged: ${JSON.stringify(p)}`);
  }
  // a thin 1% v4 pool: the swap pays 1.099% in all, the LPs keep 90.9% of it, as the audit read on chain
  const thin = P.feeSettings({ v: 4, fee: 10000, s: { lpFee: 10000, protocolFee: 1000 + (1000 << 12) } });
  assert.ok(Math.abs(thin.feeTier - 0.010990) < 1e-9 && Math.abs(thin.lpKeeps - 0.909) < 1e-3);
  // planted fault: the protocol's share read as the LPs' (v3 1/6 swapped) is caught by the first check above
  assert.notEqual(P.feeSettings(cases[1][0]).lpFeePct, 2 / 12);
});
