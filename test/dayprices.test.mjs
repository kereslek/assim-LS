// Day prices (the owner's "Use day prices", 20 Dec 2026; lib/windows.mjs DAYPX, lib/history.mjs usdPath) on made-up pools
// (MOCKUP · MADE-UP NUMBERS): every fee amount a window turns into USD is valued at the market's price of its own day (a
// settled UTC day at its close, a counters interval at its end, a replay swap at its own moment), today's price only where
// the market has none within 3 days (counted: Window priceSrc), never 0; the denominators stay at today's value.
// A small simulator: token0's market price walks (halving over 30 days in most tests), token1 is a $1 coin; the pool's own
// price follows the market (or, where a test says so, sits off it); a swap every 10 minutes, the two sides in turn, fixed token
// amounts, a 1% fee the LPs keep whole; passes snapshot the pool's counters; the market's hourly points sit 1 minute past each
// hour. The swap list, each swap at its own moment's market price, is the independent answer.
// Every test fails on d307838 (the code before: today's prices for every fee; no priceSrc, no usdPath), and the planted faults
// (today's price, a no-price day dropped, the pool's own off-market price) are each caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../lib/windows.mjs';
import * as H from '../lib/history.mjs';
import { HOUR, DAY, TIERS, merge, emptySeries, rowsIn, tierFor } from '../lib/snapshots.mjs';

const NOW = Date.UTC(2026, 11, 20, 10, 30);
const D0 = 18, D1 = 6;
const CONFIG = { ticket: 1000, holdDays: { ethereum: 14 }, toxicMarkout: 0.6, minPairAgeDays: 180, windows: ['24h', '7d', '30d'] };
const FLOW = { '24h': { swaps: 144, traders: 144, markout: 0.2, traders7d: 150, tradersDays: 7 }, '7d': { gemFlow: { markoutToFee: 0.2, traders7d: 150, tradersDays: 7 } }, '30d': { gemFlow: { markoutToFee: 0.2, traders7d: 150, tradersDays: 7 } } };
const near = (a, b, rel) => Number.isFinite(a) && Number.isFinite(b) && (a === b || Math.abs(a / b - 1) <= rel);
const halving = (t) => 2.5 * 2 ** ((NOW - t) / (30 * DAY)); // token0: $5 thirty days ago, $2.50 now
const sqrtX96 = (px) => BigInt(Math.round(Math.sqrt(px * 10 ** (D1 - D0)) * 2 ** 96));
const tickOf = (px) => Math.floor(Math.log(px * 10 ** (D1 - D0)) / Math.log(1.0001));

// u0(t): token0's market USD; own(t): the pool's own token1 per token0 (default: the market's); boost(t): token0-side swaps' size
function sim({ days = 33, u0 = halving, own = null, boost = () => 1, passMin = 30, offsetMin = 5 } = {}) {
  const from = NOW - days * DAY, fg = [5n << 128n, 9n << 128n], L = 10n ** 18n, rows = [], swaps = [], m0 = [], m1 = [];
  const pxOf = (t) => (own ? own(t) : u0(t));
  let side = 0;
  for (let t = from; t < NOW; t += 300e3) {
    const mm = Math.round((t % HOUR) / 60e3);
    if ((mm - offsetMin + 60) % passMin === 0) rows.push({ t, block: 20_000_000 + Math.round((t - from) / 12e3), sqrtPriceX96: sqrtX96(pxOf(t)), tick: tickOf(pxOf(t)), L, fg0: fg[0], fg1: fg[1], parked: 0.3 });
    if (mm === 0) { m0.push({ t: t + 60e3, px: u0(t + 60e3) }); m1.push({ t: t + 60e3, px: 1 }); }
    if (mm % 10 !== 0) continue;
    side ^= 1;
    const tt = t + 150e3, amountIn = side === 0 ? BigInt(Math.round(40 * boost(tt))) * 10n ** 18n : 100n * 10n ** 6n;
    const lp = amountIn / 100n;
    fg[side] = BigInt.asUintN(256, fg[side] + (lp << 128n) / L);
    swaps.push({ t: tt, side, lp });
  }
  rows.push({ t: NOW, block: 20_000_000 + Math.round((NOW - from) / 12e3), sqrtPriceX96: sqrtX96(pxOf(NOW)), tick: tickOf(pxOf(NOW)), L, fg0: fg[0], fg1: fg[1], parked: 0.3 });
  const exact = new Map();
  for (const s of swaps) { const d = Math.floor(s.t / DAY) * DAY; if (d + DAY > NOW) continue; const a = exact.get(d) || [0, 0]; a[s.side] += Number(s.lp); exact.set(d, a); }
  const replay = { from: NOW - DAY, to: NOW, swaps: swaps.filter((s) => s.t >= NOW - DAY && s.t <= NOW).map((s) => ({ t: s.t, raw: s.side === 0 ? [Number(s.lp), 0] : [0, Number(s.lp)] })) };
  const usdOfSwap = (s, at = s.t) => (s.side === 0 ? (Number(s.lp) / 1e18) * u0(at) : Number(s.lp) / 1e6);
  return {
    rows, cur: rows.at(-1), swaps, exact, replay, usdHist: [m0, m1], series: merge(emptySeries(), rows, { now: NOW }), u0,
    // the independent answers: each swap at its own moment's market price, or every one at today's
    truth: (a, b) => swaps.filter((s) => s.t > a && s.t <= b).reduce((x, s) => x + usdOfSwap(s), 0),
    today: (a, b) => swaps.filter((s) => s.t > a && s.t <= b).reduce((x, s) => x + usdOfSwap(s, NOW), 0),
  };
}
// what $1,000 over ±r earned from fees of `usd` paid at moment t to this pool's one liquidity (lib/ownfees.mjs), the capital at
// token0's price `at0`: the pool's liquidity over ±r is worth `cap` then, and the ticket shares it
const capAt = (s, t, range, at0 = s.u0(t)) => { const sp = Math.sqrt(s.u0(t) * 10 ** (D1 - D0)), e = 1 - Math.exp(-range / 2); return 1e18 * e * (at0 / 10 ** D0 / sp + sp / 10 ** D1); };
const per1k = (s, t, usd, range, at0) => (usd * 1000) / (capAt(s, t, range, at0) + CONFIG.ticket);
const poolOf = (s, extra = {}) => ({ feeTier: 0.01, lpKeeps: 1, d0: D0, d1: D1, usd0: s.u0(NOW), usd1: 1, tvlUsd: 5e5, gasUsd: 0.06, inRangeUsd: () => 50000, flow: FLOW, ...extra });
const run = (s, w, pool, parts) => W.windowMetrics({ window: w, series: s.series, cur: s.cur, pool, config: CONFIG, chain: 'ethereum' }, parts ? { parts: { ...W.PARTS, ...parts } } : undefined);
// where a window's fees start: its own start, or its first row with the counters where that is later (the tier's rows from one step before)
const firstRow = (s, wk) => { const Wm = W.windowMs(wk), tier = tierFor(Wm); return Math.max(NOW - Wm, rowsIn(W.PARTS.view(s.series, NOW, Wm), tier, NOW - Wm - TIERS[tier].step, NOW - 1)[0].t); };

// ---- 1. a token that halved: the window's fees at the prices they were earned at ---------------------------------------
test('day prices: a token that halved over 30 days reads its 30-day fees at the prices they were earned at, from the counters, the exact days and the replay alike; today\'s prices read 18% low (planted fault: today\'s price)', () => {
  const s = sim();
  for (const [label, extra] of [['counters', {}], ['exact days + replay', { exact: s.exact, replay: s.replay }]]) {
    for (const wk of ['30d', '7d', '24h']) {
      const w = run(s, wk, poolOf(s, { ...extra, usdHist: s.usdHist })), w0 = run(s, wk, poolOf(s, extra));
      const tr = s.truth(firstRow(s, wk), NOW), td = s.today(firstRow(s, wk), NOW);
      // the counters' 30d window reads daily rows: each day at its close, half a day's drift (1.2% on token0's side) under its average
      assert.ok(near(w.lpFeesUsd, tr, wk === '24h' ? 0.004 : 0.012), `${label} ${wk}: ${(w.lpFeesUsd / tr).toFixed(4)} of the swaps at their own prices`);
      assert.ok(near(w0.lpFeesUsd, td, 0.004), `${label} ${wk}: without the paths, today's prices as before (${(w0.lpFeesUsd / td).toFixed(4)})`);
      if (wk === '30d') assert.ok(w0.lpFeesUsd < 0.85 * tr, `precondition: today's prices read ${(w0.lpFeesUsd / tr).toFixed(3)} of it`);
      assert.ok(w.priceSrc && w.priceSrc.t === 0 && Math.abs(w.priceSrc.m - w.days) < 0.05, `${label} ${wk}: ${JSON.stringify(w.priceSrc)} over ${w.days} d`);
      assert.ok(w0.priceSrc && w0.priceSrc.m === 0 && Math.abs(w0.priceSrc.t - w0.days) < 0.05, `no paths: every day at today's price, counted ${JSON.stringify(w0.priceSrc)}`);
      // volume and protocol fees follow the same prices (volume = LP fees ÷ the LP fee rate, per token)
      assert.ok(near(w.volUsd / w0.volUsd, w.lpFeesUsd / w0.lpFeesUsd, 1e-9) && w.protocolFeesUsd === 0);
    }
  }
  // planted fault: today's price for every amount, the paths read and ignored
  const f = run(s, '30d', poolOf(s, { exact: s.exact, replay: s.replay, usdHist: s.usdHist }), { orToday: (m, today) => today });
  assert.ok(f.lpFeesUsd < 0.85 * s.truth(firstRow(s, '30d'), NOW), 'the fault reads today\'s prices again');
});

// ---- 2. no market price within 3 days: today's, counted, never 0 ----------------------------------------------------------
test('day prices: a day with no market price within 3 days takes today\'s price and is counted (priceSrc t), never 0; a token with no path keeps today\'s for its own side only; a token unpriced today stays unpriced (planted fault: the day dropped)', () => {
  const s = sim();
  // token0's market path at each UTC day's close only, with a hole: no point from 18 to 10 days ago (8 days)
  const closes = Array.from({ length: 34 }, (_, k) => Math.floor(NOW / DAY) * DAY - k * DAY).filter((t) => t <= NOW).sort((a, b) => a - b);
  const holeA = NOW - 18 * DAY, holeB = NOW - 10 * DAY;
  const path0 = closes.filter((t) => !(t > holeA && t < holeB)).map((t) => ({ t, px: s.u0(t) }));
  const pool = poolOf(s, { exact: s.exact, usdHist: [path0, s.usdHist[1]] });
  const w = run(s, '30d', pool), start = firstRow(s, '30d');
  // the expected figure, worked out here: each exact day at the nearest point to its close within 3 days (2-day gaps are
  // interpolated, but this path's points sit at the closes themselves), else today's; the counters' head and tail
  // (before the first exact day, after the last) at their end's price
  const near3 = (t) => { const c = path0.filter((p) => Math.abs(p.t - t) <= 3 * DAY).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0]; return c ? c.px : null; };
  let exp = 0, todayDays = 0;
  const days = [...s.exact].filter(([d]) => d >= start && d + DAY <= NOW);
  for (const [d, a] of days) {
    const u = near3(d + DAY);
    if (u == null) todayDays++;
    exp += (a[0] / 1e18) * (u ?? s.u0(NOW)) + a[1] / 1e6;
  }
  assert.ok(todayDays >= 1 && todayDays <= 3, `precondition: ${todayDays} days in the hole with no point within 3 days`);
  const firstEx = Math.min(...days.map(([d]) => d)), lastEx = Math.max(...days.map(([d]) => d)) + DAY;
  const rest = s.truth(start, firstEx) + s.truth(lastEx, NOW); // the head and the tail: counters, a few hours to a day
  assert.ok(near(w.lpFeesUsd, exp + rest, 0.006), `${(w.lpFeesUsd / (exp + rest)).toFixed(4)} of the expected`);
  assert.ok(Math.abs(w.priceSrc.t - todayDays) < 0.01, `priceSrc ${JSON.stringify(w.priceSrc)} vs ${todayDays} days at today's price`);
  assert.ok(Math.abs(w.priceSrc.m + w.priceSrc.t - w.days) < 0.05);
  // those days' token0 side, valued at today's price (token1's own path prices its side)
  const hole = days.filter(([d]) => near3(d + DAY) == null).reduce((x, [, a]) => x + (a[0] / 1e18) * s.u0(NOW), 0);
  assert.ok(hole > 0);
  // the daily record holds those days too, never 0 or blank
  const rec = w.daily.filter((e) => e.src === 's');
  assert.ok(rec.length >= 28 && rec.every((e) => Number.isFinite(e.feesPer1k) && e.feesPer1k > 0), JSON.stringify(rec.map((e) => e.feesPer1k)));
  // planted fault: a day with no market price counts 0 (or the window's fees go blank)
  const f = run(s, '30d', pool, { orToday: (m) => (m > 0 ? m : 0) });
  assert.ok(near(w.lpFeesUsd - f.lpFeesUsd, hole, 1e-6), `the fault drops the hole's days: ${f.lpFeesUsd} vs ${w.lpFeesUsd} (${hole})`);
  // the record's hole days: token0's side at today's price there; the fault leaves only token1's side
  const holeDays = days.filter(([d]) => near3(d + DAY) == null);
  for (const [d, a] of holeDays) {
    const e = w.daily.find((x) => x.t === d + DAY), u = (a[0] / 1e18) * s.u0(NOW) + a[1] / 1e6;
    assert.ok(e && near(e.feesPer1k, per1k(s, d + DAY / 2, u, w.range, s.u0(NOW)), 0.01), `the record's ${new Date(d).toISOString().slice(5, 10)}: ${e?.feesPer1k}`);
  }
  // a token with no path at all: its own side at today's price (counted), the other side still at its days' prices
  const w1 = run(s, '30d', poolOf(s, { exact: s.exact, usdHist: [null, s.usdHist[1]] })), w0 = run(s, '30d', poolOf(s, { exact: s.exact }));
  assert.ok(near(w1.lpFeesUsd, w0.lpFeesUsd, 1e-9) && Math.abs(w1.priceSrc.t - w1.days) < 0.05, JSON.stringify(w1.priceSrc));
  // token1 has a path, token0 none: token0's side at today's, never the pool's own price × token1's (rule 12)
  const own = run(s, '30d', poolOf(s, { exact: s.exact, usdHist: [null, s.usdHist[1]] }), { dayUsd: (hist, t) => { const u1 = W.marketAt(hist[1], t, W.DAYPX); return [u1 * s.u0(t), u1]; } });
  assert.ok(own.lpFeesUsd > 1.1 * w1.lpFeesUsd, 'precondition: the pool\'s own price would have moved it');
  // a token unpriced today (usd0 and usd1 both missing) stays unpriced: the path never prices it alone
  const un = run(s, '30d', { ...poolOf(s, { exact: s.exact, usdHist: s.usdHist }), usd0: null, usd1: null });
  assert.ok(un.lpFeesUsd === null && un.priceSrc === null && un.feeApr === null);
});

// ---- 3. the 24 h replay at hourly prices ------------------------------------------------------------------------------------
test('day prices: the last 24 hours\' swap replay values each swap at the market\'s hourly price at its own moment: a 20% fall within the day reads right, today\'s price 5% low (planted fault: today\'s price)', () => {
  const fall = (t) => (t <= NOW - DAY ? 3.125 : 2.5 * Math.exp(Math.log(1.25) * ((NOW - t) / DAY))); // $3.125 → $2.50 in 24 h
  const s = sim({ u0: fall, days: 10 });
  const pool = poolOf(s, { exact: s.exact, replay: s.replay, usdHist: s.usdHist });
  const w = run(s, '24h', pool), w0 = run(s, '24h', poolOf(s, { exact: s.exact, replay: s.replay }));
  assert.ok(w.feeSrc.s >= 0.95, JSON.stringify(w.feeSrc));
  const tr = s.truth(firstRow(s, '24h'), NOW);
  // (the counters' hour before the replay counts its share of the hour by time, not by swap: a few tenths of a percent)
  assert.ok(near(w.lpFeesUsd, tr, 0.006), `${(w.lpFeesUsd / tr).toFixed(4)} of the swaps at their own moments`);
  assert.ok(w0.lpFeesUsd < 0.96 * tr, `precondition: today's prices read ${(w0.lpFeesUsd / tr).toFixed(3)}`);
  // the daily record's last entry (the 7d window's, which the 24h window's gem reads) is the replay at the same prices
  const last = w.daily.at(-1), trR = s.truth(s.replay.from - 1, NOW);
  assert.equal(last.src, 's');
  const w7 = run(s, '7d', pool), want = s.swaps.filter((x) => x.t >= s.replay.from).reduce((a, x) => a + per1k(s, x.t, s.truth(x.t - 1, x.t) , w7.range), 0);
  assert.ok(trR > 0 && last.feesPer1k < want && near(last.feesPer1k, want, 0.025), `${(last.feesPer1k / want).toFixed(4)}`); // a 20% fall left the ±16% range once: the way past its edge is not earned
  // the sparkline's buckets add up to the window's fees at the same prices
  const spark = w.spark.fees.reduce((a, x) => a + (x ?? 0), 0);
  assert.ok(near(spark, w.lpFeesUsd, 0.01), `spark ${spark} vs ${w.lpFeesUsd}`);
  // planted fault: today's price
  assert.ok(run(s, '24h', pool, { orToday: (m, today) => today }).lpFeesUsd < 0.96 * tr);
});

// ---- 4. SPIKY, top 3, netEx3 and the gem's yield from the day-priced days -------------------------------------------------
test('day prices: the top-3 share (SPIKY above half), netEx3 and the gem\'s yield read the day-priced days: three big early days earned 56% of the fees at their own prices, 48% at today\'s (planted fault: today\'s price)', () => {
  const big = (t) => { const k = Math.floor((NOW - t) / DAY); return k >= 24 && k <= 26 ? 20 : 1; }; // three big token0 days 25 days ago
  const s = sim({ boost: big });
  const pool = poolOf(s, { exact: s.exact, replay: s.replay, usdHist: s.usdHist });
  const w = run(s, '30d', pool), w0 = run(s, '30d', poolOf(s, { exact: s.exact, replay: s.replay }));
  // the expected share from the record's own days: each settled day at its close's price, the last entry the replay's swaps
  const ent = [...s.exact].filter(([d]) => d >= NOW - 31 * DAY && d + DAY <= NOW - 20 * HOUR).sort((a, b) => a[0] - b[0])
    .map(([d, a]) => (a[0] / 1e18) * s.u0(d + DAY) + a[1] / 1e6);
  ent.push(s.truth(s.replay.from - 1, NOW));
  const ds = ent.slice(-30), all = ds.reduce((a, x) => a + x, 0), top = [...ds].sort((a, b) => b - a).slice(0, 3).reduce((a, x) => a + x, 0);
  assert.ok(near(w.top3Share, top / all, 0.01), `top3Share ${w.top3Share} vs ${top / all}`);
  assert.ok(w.top3Share > 0.5 && w0.top3Share < 0.5, `SPIKY at the days' prices (${w.top3Share.toFixed(3)}), not at today's (${w0.top3Share.toFixed(3)})`);
  // netEx3: the fee APR scaled by the other days' mean ÷ every day's (each a day long), less the same costs
  const costs = w.lvr + w.swapCost + w.gas;
  const rec = w.daily.map((d) => d.feesPer1k), best = [...rec].sort((a, b) => b - a).slice(0, 3).reduce((a, x) => a + x, 0), sumR = rec.reduce((a, x) => a + x, 0);
  assert.ok(rec.length === 30 && near(w.netEx3, w.feeApr * ((sumR - best) / 27 / (sumR / 30)) - costs, 0.01), `netEx3 ${w.netEx3}`);
  // the gem's yield reads the daily record: the typical day's net at the days' own prices (the median of 30 such days)
  const typical = [...ent.keys()].map((i) => { const e = w.daily[i - ent.length + 30]; return e ? e.feesPer1k : null; }).filter((x) => x != null).sort((a, b) => a - b), med = (typical[14] + typical[15]) / 2;
  assert.ok(near(w.gem.why.y, med - (costs * 1000) / 365, 0.02), `the yield's typical day ${w.gem.why.y}`);
  const q = [...s.exact].filter(([d]) => d + DAY <= NOW - 20 * HOUR).at(-9)[0], e = w.daily.find((x) => x.t === q + DAY); // an ordinary day of the record
  assert.ok(near(e.feesPer1k, per1k(s, q + DAY / 2, s.truth(q, q + DAY), w.range), 0.02), `a day of it ${e.feesPer1k}`);
  // planted fault: today's price → the share falls back under half
  assert.ok(run(s, '30d', pool, { orToday: (m, today) => today }).top3Share < 0.5);
});

// ---- 5. APR denominators at today's value; net and LVR consistent (no double count) ----------------------------------------
test('day prices: the position\'s own fee APR sets each day\'s fees against that day\'s capital, so a token\'s fall since moves it by little; by today\'s map the fees alone move; net moves as the fee APR does (LVR, swaps and gas unchanged: no double count)', () => {
  const s = sim();
  for (const wk of ['24h', '7d', '30d']) {
    const w = run(s, wk, poolOf(s, { exact: s.exact, replay: s.replay, usdHist: s.usdHist })), w0 = run(s, wk, poolOf(s, { exact: s.exact, replay: s.replay }));
    assert.ok(w.lpFeesUsd > ({ '24h': 1.005, '7d': 1.02, '30d': 1.05 })[wk] * w0.lpFeesUsd, `${wk}: precondition, the day prices move the fees (${(w.lpFeesUsd / w0.lpFeesUsd).toFixed(4)})`);
    for (const k of ['sigma', 'range', 'lvr', 'swapCost', 'gas', 'inRangeUsd', 'days']) assert.equal(w[k], w0[k], `${wk} ${k}`);
    assert.ok(near(w.feeAprMap / w0.feeAprMap, w.lpFeesUsd / w0.lpFeesUsd, 1e-9), `${wk}: by today's map the fee APR ∝ the fees over the same capital`);
    assert.ok(near(w.feeApr, w0.feeApr, 0.06), `${wk}: the position's own: a rate of the day's own capital (${(w.feeApr / w0.feeApr).toFixed(4)})`);
    assert.ok(Math.abs(w.net - w0.net - (w.feeApr - w0.feeApr)) < 1e-9, `${wk}: net moves with the fee APR only`);
    assert.ok(near(w.aggApr / w0.aggApr, w.lpFeesUsd / w0.lpFeesUsd, 1e-9), `${wk}: aggApr over today's TVL`);
    assert.ok(near(w.edge / w0.edge, w.feeApr / w0.feeApr, 1e-9));
  }
});

// ---- 6. rule 12: the market's price, never the pool's own -------------------------------------------------------------------
test('day prices: a pool whose own price sat 30% off the market for a week is valued at the market\'s prices (rule 12; planted fault: the pool\'s own price)', () => {
  const off = (t) => halving(t) * (t >= NOW - 14 * DAY && t < NOW - 7 * DAY ? 0.7 : 1);
  const s = sim({ own: off });
  const pool = poolOf(s, { exact: s.exact, replay: s.replay, usdHist: s.usdHist });
  const w = run(s, '30d', pool), tr = s.truth(firstRow(s, '30d'), NOW);
  assert.ok(near(w.lpFeesUsd, tr, 0.012), `${(w.lpFeesUsd / tr).toFixed(4)} of the swaps at the market's prices`);
  // planted fault: token0's day price from the pool's own price × token1's market price
  const rows = [...s.series.h, ...s.series.d].sort((a, b) => a.t - b.t);
  const ownAt = (t) => { const r = rows.reduce((b, x) => (Math.abs(x.t - t) < Math.abs(b.t - t) ? x : b), rows[0]); return (Number(r.sqrtPriceX96) / 2 ** 96) ** 2 * 10 ** (D0 - D1); };
  const f = run(s, '30d', pool, { dayUsd: (hist, t) => { const u1 = W.marketAt(hist[1], t, W.DAYPX); return [u1 * ownAt(t), u1]; } });
  assert.ok(f.lpFeesUsd < 0.96 * tr, `the fault reads the off-market week: ${(f.lpFeesUsd / tr).toFixed(4)}`);
});

// ---- 7. lib/history.mjs usdPath -------------------------------------------------------------------------------------------
test('usdPath: the hourly points, the daily history only where they leave a stretch; ms and ascending; set aside when its price now is over 10% off today\'s; nothing → null', () => {
  const nowS = NOW / 1000, hr = (from, to, px) => Array.from({ length: Math.round((to - from) / 3600) + 1 }, (_, i) => ({ t: from + i * 3600, price: px(from + i * 3600) }));
  const hourly = [...hr(nowS - 10 * 86400, nowS - 6 * 86400, () => 2), ...hr(nowS - 3 * 86400, nowS - 1800, () => 2)];
  const daily = Array.from({ length: 12 }, (_, i) => ({ t: nowS - (11 - i) * 86400 - 5000, price: 3 }));
  const p = H.usdPath(hourly, daily, { usdNow: 2, nowS });
  assert.ok(p.every((x, i) => i === 0 || x.t > p[i - 1].t), 'ascending');
  assert.ok(p.every((x) => Number.isInteger(x.t) && x.t % 1000 === 0 && x.t <= NOW), 'ms');
  const fromDaily = p.filter((x) => x.px === 3);
  // the daily points kept: before the hours start (11 days ago) and in the 3-day stretch they leave (5, 4 days ago)
  assert.ok(fromDaily.length >= 3 && fromDaily.every((x) => !hourly.some((h) => Math.abs(h.t * 1000 - x.t) <= 12 * 3600e3)), JSON.stringify(fromDaily.map((x) => (NOW - x.t) / DAY)));
  assert.equal(p.filter((x) => x.px === 2).length, hourly.length, 'every hourly point');
  // the windows read it: inside the hourly stretch the hours' price, in the gap the daily points' (log-linear between)
  assert.equal(W.marketAt(p, NOW - 8 * DAY, W.DAYPX), 2);
  assert.ok(near(W.marketAt(p, (fromDaily.find((x) => x.t > NOW - 6 * DAY && x.t < NOW - 3 * DAY) || {}).t, W.DAYPX), 3, 1e-9));
  // today's price: within 10% of the path's latest point, kept; over it, set aside (null); no point within 3 days: kept
  assert.ok(H.usdPath(hourly, daily, { usdNow: 2.15, nowS }));
  assert.equal(H.usdPath(hourly, daily, { usdNow: 2.3, nowS }), null);
  assert.equal(H.usdPath(hourly, daily, { usdNow: 1.7, nowS }), null);
  assert.ok(H.usdPath(hourly.filter((x) => x.t < nowS - 4 * 86400), [], { usdNow: 9, nowS }), 'a stale path is kept for its own days');
  assert.ok(H.usdPath(hourly, null, { usdNow: null, nowS }), 'no price today: nothing to check against');
  // nothing usable → null; bad points left out
  assert.equal(H.usdPath(null, null, { nowS }), null);
  assert.equal(H.usdPath([{ t: nowS, price: 0 }, { t: NaN, price: 2 }], [{ t: nowS, price: -1 }], { nowS }), null);
  // the same moment in both: the hourly point wins
  const same = H.usdPath([{ t: nowS - 100, price: 2 }], [{ t: nowS - 100, price: 3 }], { nowS });
  assert.deepEqual(same, [{ t: (nowS - 100) * 1000, px: 2 }]);
});
