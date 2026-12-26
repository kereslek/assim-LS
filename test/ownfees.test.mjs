// The fee APR is what a position of the ticket earned, not the pool's fees times a share read off today's map (lib/ownfees.mjs;
// the owner's yes, 26 Dec 2026). Made-up pools traded swap by swap (test/fakes/lppool.mjs, MOCKUP · MADE-UP NUMBERS); the truth is
// the same swaps replayed with a position of the ticket re-centred on every exit (lib/backtest.mjs simulate, the engine real
// positions agreed with within 2%), which sees neither a counter nor a map.
//   1  each proven cause: the map's figure is far off, the position's own within a few percent, in every window
//   2  own liquidity, the range left, a missing day, a donation, wrapped counters, hourly against daily rows
//   3  the window's other figures follow it (net, gem, daily record, SPIKY's net); missing stays missing
// Each planted fault runs the same check on the rule taken out, and is caught.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as W from '../lib/windows.mjs';
import { OWN, OWN_PARTS, ownSpans, ownOver, readKnown, yieldOver } from '../lib/ownfees.mjs';
import { HOUR, DAY, merge, emptySeries } from '../lib/snapshots.mjs';
import { makePool, wander, NOW, FEE, D } from './fakes/lppool.mjs';

const T = 1000, R = 0.1, WINS = ['24h', '7d', '30d'], CONFIG = { ticket: T, holdDays: { ethereum: 14 }, windows: WINS };
const flat = Array.from({ length: 33 * 24 }, (_, k) => ({ t: NOW - k * HOUR, px: 1 })).reverse();
const run = (s, w, { parts = {}, pool = {}, r = R, config = CONFIG, cur = s.cur, series = s.series } = {}) => W.windowMetrics({ window: w, series, cur, chain: 'ethereum', config,
  pool: { feeTier: FEE / 1e6, lpKeeps: 1, d0: D, d1: D, usd0: s.usdHist[0].at(-1).px, usd1: 1, tvlUsd: 1e6, gasUsd: 0.1, exact: s.exact, exactVol: s.exactVol, oneOff: s.oneOff, replay: s.replay, usdHist: s.usdHist, ...pool } },
  { parts: { ...W.PARTS, marketHours: () => flat, onMarket: () => true, hourVariance: () => (r * r) / 14, ...parts } }); // a volatility that gives the range r
const near = (a, b, rel) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a / b - 1) <= rel;
const against = (s, w, o) => { const m = run(s, w, o), t = s.truth(m.days * DAY, m.range, o?.config?.ticket ?? T); return { m, own: m.feeApr / t.apr, map: m.feeAprMap / t.apr, t }; };
const tight = { L: (t, k) => (Math.abs(k) < 150 ? 20000 : 500) }, CASES = [
  ['liquidity even over the range all window', {}, { '24h': [0.95, 1.05], '7d': [0.95, 1.05], '30d': [0.95, 1.05] }],
  ['LPs tighter around the price than the range', tight, { '24h': [5, 7], '7d': [5, 7], '30d': [5, 7] }],
  ['liquidity that left two days ago', { L: (t) => (t < NOW - 2 * DAY ? 10000 : 1000) }, { '24h': [0.9, 1.1], '7d': [6, 9], '30d': [8, 11] }],
  ['a price that spent the window in a deep stretch and is in a thin one now', { path: wander(0.01, (t) => (t < NOW - 2 * DAY ? 0.2 : 0)), L: (t, k) => (k > 1000 ? 10000 : 500) }, { '24h': [0.9, 1.1], '7d': [12, 20], '30d': [15, 25] }],
  ['an LP that joined two hours before the scan', { L: (t) => (t < NOW - 2 * HOUR ? 1000 : 10000) }, { '24h': [0.1, 0.25], '7d': [0.08, 0.15], '30d': [0.08, 0.15] }],
  ['a pool thin at the price and deep around it', { L: (t, k) => (Math.abs(k) < 150 ? 500 : 10000) }, { '24h': [0.04, 0.08], '7d': [0.04, 0.08], '30d': [0.04, 0.08] }],
];

for (const [name, spec, was] of CASES) test(`cause: ${name}: the map's figure is off, the position's own is within 5% of its replay`, () => {
  const s = makePool(spec);
  for (const w of WINS) {
    const x = against(s, w);
    assert.ok(near(x.own, 1, 0.05), `${w}: own ÷ replay ${x.own.toFixed(3)}`);
    assert.ok(x.map >= was[w][0] && x.map <= was[w][1], `${w}: map ÷ replay ${x.map.toFixed(2)}`);
    // the old figure is kept, and a gap of 2× or more either way is said
    const g = x.m.feeAprMap / x.m.feeApr;
    if (g >= 2 || g <= 0.5) assert.ok(near(x.m.mapGap, g, 0.01), `${w}: mapGap ${x.m.mapGap}`); else assert.ok(!('mapGap' in x.m));
    // planted fault: the ticket's share 8× too high
    assert.ok(!near(against(s, w, { parts: { cost: (h, sp, usd) => OWN_PARTS.cost(h, sp, usd) / 8 } }).own, 1, 0.5));
  }
});

test('the counters alone (no swap-read day, no replay) say the same: no liquidity figure is in the yield', () => {
  const s = makePool(tight);
  for (const w of WINS) assert.ok(near(against(s, w, { pool: { exact: null, replay: null, exactVol: null, oneOff: null } }).own, 1, 0.05), w);
});

test('own liquidity: a ticket as big as the pool, in a pool whose liquidity swings 9× over the week (planted fault: it does not dilute)', () => {
  const s = makePool({ L: (t) => (Math.floor(t / (2 * DAY)) % 2 ? 9 : 1) });
  for (const w of WINS) {
    const x = against(s, w);
    assert.ok(x.t.share > 0.3 && x.t.share < 0.95, `precondition: the ticket keeps ${x.t.share.toFixed(2)} of the pool's fees`);
    assert.ok(x.own > 0.8 && x.own < 1.05, `${w}: ${x.own.toFixed(3)}`); // 30d on daily rows: on the low side where a day met both
    assert.ok(against(s, w, { parts: { ownShare: () => 1 } }).own > 1.4, `${w}: the fault`);
  }
  // never more than the pool's own fees, however big the ticket
  const big = { ...CONFIG, ticket: 1e7 };
  for (const w of WINS) { const m = run(s, w, { config: big }); assert.ok((m.feeApr * 1e7 * m.days) / 365 <= m.lpFeesUsd * 1.0001, w); }
});

test('the range left: a price that jumps past the edge pays the position for the way inside it only (planted fault: all of it)', () => {
  // one leap of 0.3 (three ranges) in the week, in a price that hardly moves otherwise: nearly all the fees are paid on the leap
  // (one, because a leap costs a position a tenth of its value, and the replay's is not topped up again)
  const s = makePool({ path: (t, u = 0.5) => 0.0001 * u + (t > NOW - 2.4 * DAY ? 0.3 : 0) });
  const x = against(s, '7d'), f = against(s, '7d', { parts: { inside: () => 1 } });
  assert.ok(x.m.inShare < 0.5 && x.m.inShare > 0.3, `in range for ${x.m.inShare} of the fees`);
  assert.ok(near(x.own, 1, 0.15), `own ÷ replay ${x.own.toFixed(3)}`);
  assert.ok(f.own > 1.8, `the fault ${f.own.toFixed(2)}`);
  // a price that never comes near the edge: all of it in range
  assert.equal(run(makePool(), '7d').inShare, 1);
  // the rule itself: past the edge by half of the way → half; over a day at most an hour's look an exit
  assert.ok(near(OWN_PARTS.inside(0, 0.2, 0, 0.1, HOUR), 0.5, 1e-9));
  assert.ok(near(OWN_PARTS.inside(0, 0.2, 0, 0.1, DAY), 1 - 1 / 24, 1e-9));
  assert.equal(OWN_PARTS.inside(0, 0.09, 0, 0.1, HOUR), 1);
});

test('a day no row was read is bridged by the counters, and has no figure of its own in the record (planted fault: it counts 0)', () => {
  const s = makePool(), d0 = Math.floor(NOW / DAY) * DAY - 3 * DAY, gap = (rows) => rows.filter((x) => x.t < d0 - HOUR / 2 || x.t > d0 + DAY + HOUR / 2);
  const series = { h: gap(s.series.h), d: gap(s.series.d) }, full = run(s, '7d'), m = run(s, '7d', { series });
  assert.ok(near(m.feeApr, full.feeApr, 0.005), `${(m.feeApr / full.feeApr).toFixed(4)}`);
  const f = run(s, '7d', { series, parts: { bridged: (a, b) => b.t - a.t < 2 * HOUR } });
  assert.ok(f.feeApr < 0.9 * full.feeApr, `the fault ${(f.feeApr / full.feeApr).toFixed(3)}`);
  // rows that start late: the days before them have no figure (null), never 0, and the window says how many days it covers
  const late = { h: s.series.h.filter((x) => x.t > NOW - 5 * DAY), d: s.series.d.filter((x) => x.t > NOW - 5 * DAY) }, y = run(s, '7d', { series: late });
  assert.ok(near(y.feeApr, full.feeApr, 0.06) && y.partial === true && y.days < 5.1, `${y.days} days, ${(y.feeApr / full.feeApr).toFixed(3)}`);
  const old = y.daily.filter((e) => e.t <= NOW - 6 * DAY);
  assert.ok(old.length > 3 && old.every((e) => e.feesPer1k === null && e.net === null), 'no made-up day');
});

test('a donation is income once, never a yearly rate: the same APR with and without it (planted fault: counted as recurring)', () => {
  const plain = makePool(), s = makePool({ donate: { '-3': 3000 } });
  for (const w of ['7d', '30d']) {
    const a = run(plain, w), b = run(s, w);
    assert.ok(b.lpFeesUsd > a.lpFeesUsd + 2900 && b.oneOff.days === 1, 'the pool\'s own fees still hold it, tagged');
    assert.ok(near(b.feeApr, a.feeApr, 0.02), `${w}: ${(b.feeApr / a.feeApr).toFixed(3)}`);
    assert.ok(near(b.metUsd, a.metUsd, 0.02) && near(b.gem.why.th, a.gem.why.th, 0.02) && near(b.net, a.net, 0.03));
    assert.ok(b.feeOnce > 0 && near((b.feeOnce * 365) / b.days + b.feeApr, run(s, w, { parts: { once: () => 0 } }).feeApr, 1e-3), 'the rest of it, on its own');
    assert.ok(!('feeOnce' in a));
    assert.ok(run(s, w, { parts: { once: () => 0 } }).feeApr > (w === '7d' ? 1.5 : 1.1) * a.feeApr, `${w}: the fault`);
  }
  // a day whose swaps were not read, its volume proven: counters far above it over steady liquidity are such a payment too
  const held = new Map([...s.exact].filter(([d]) => d !== Math.floor(NOW / DAY) * DAY - 3 * DAY)), g = run(s, '7d', { pool: { exact: held, volumes: s.volumes } });
  assert.ok(near(g.feeApr, run(plain, '7d').feeApr, 0.03), `${(g.feeApr / run(plain, '7d').feeApr).toFixed(3)}`);
});

test('counters that wrap at 2^256 inside the window, and an older answer among the rows, change nothing', () => {
  const s = makePool(), up = (x) => ({ ...x, fg0: BigInt.asUintN(256, x.fg0 - s.rows[600].fg0 - 5n), fg1: BigInt.asUintN(256, x.fg1 - s.rows[600].fg1 - 5n) });
  const w = { series: { h: s.series.h.map(up), d: s.series.d.map(up) }, cur: up(s.cur) }, back = s.series.h.map((x, i, l) => (i === l.length - 30 ? { ...x, fg0: l[i - 9].fg0, fg1: l[i - 9].fg1 } : x));
  assert.ok(w.series.d.some((x) => x.fg0 > 1n << 255n) && w.cur.fg0 < 1n << 200n, 'precondition: it wraps');
  for (const k of WINS) assert.ok(near(run(s, k, w).feeApr, run(s, k).feeApr, 1e-9), k);
  const y = (rows) => yieldOver(ownSpans(rows, { half: R, usdAt: (a, b) => (a + b) / 1e6, deltaFg: W.deltaFg, intervalL: W.PARTS.intervalL }), NOW - 6 * DAY, NOW).y;
  assert.ok(near(y(back), y(s.series.h), 1e-3), 'the row that went back is as unread');
});

test('hourly and daily rows give the same 30 days; a price that halved over the window leaves the rate as it was', () => {
  const s = makePool(), daily = { h: s.series.h.filter((x) => x.t > NOW - 25 * HOUR), d: s.series.d };
  assert.ok(near(run(s, '30d', { series: daily }).feeApr, run(s, '30d').feeApr, 0.02));
  // fees and capital both at the day's own prices: what a dollar in the range earned, whatever the token did since
  const fall = makePool({ path: wander(0.01, (t) => Math.log(2) * ((NOW - t) / (30 * DAY))) }), x = run(fall, '30d'), f = run(fall, '30d', { pool: { usdHist: null } });
  assert.ok(near(x.feeApr, run(s, '30d').feeApr, 0.06), `${(x.feeApr / run(s, '30d').feeApr).toFixed(3)}`);
  assert.ok(near(f.feeApr, x.feeApr, 0.06), 'and with no price path at all (today\'s for every day) nearly the same');
});

test('the other figures follow: net, edge, the daily record, the thinness, the net without the 3 best days', () => {
  const s = makePool(tight);
  for (const w of WINS) {
    const m = run(s, w), old = run(s, w, { parts: { byMap: () => true } });
    assert.ok(near(m.net, m.feeApr - m.lvr - m.swapCost - m.gas, 1e-9) && near(m.edge, m.feeApr / m.lvr, 1e-9));
    for (const k of ['lpFeesUsd', 'volUsd', 'aggApr', 'inRangeUsd', 'lvr', 'swapCost', 'gas', 'sigma', 'range', 'days', 'top3Share']) assert.equal(m[k], old[k], `${w} ${k}: not touched`);
    assert.equal(m.feeAprMap, old.feeApr); // the old figure, whole
    assert.ok(near(m.gem.why.th, m.lpFeesUsd / m.days / m.metUsd, 0.02) && near(old.gem.why.th / m.gem.why.th, 5.9, 0.15), `${w}: ${old.gem.why.th} → ${m.gem.why.th}`);
    const mean = m.daily.slice(-7).reduce((a, d) => a + d.feesPer1k, 0) / 7;
    assert.ok(near((mean * 365) / 1000, run(s, '7d').feeApr, 0.05), 'the record adds up to the window');
    assert.ok(m.gem.total <= old.gem.total || old.gem.total == null);
  }
  const m = run(s, '30d'); assert.ok(m.netEx3 < m.net && m.netEx3 > m.net - 0.5 * m.feeApr);
});

test('missing is never zero: fees held back, no volatility, a token without a price, swaps the counters never saw', () => {
  const s = makePool(), none = (m, why) => { for (const k of ['feeApr', 'net', 'edge']) assert.equal(m[k], null, `${why}: ${k}`); assert.equal(m.inShare, null); assert.equal(m.metUsd, null); };
  const held = run(s, '30d', { parts: { unproven: () => true } }); none(held, 'unproven'); assert.equal(held.feeAprMap, null);
  none(run(s, '7d', { parts: { hourVariance: () => null, hourRows: () => [] }, series: { h: s.series.h.map((x) => ({ ...x, sqrtPriceX96: null, tick: null })), d: s.series.d.map((x) => ({ ...x, sqrtPriceX96: null, tick: null })) } }), 'no price read');
  none(run(s, '7d', { pool: { usd0: null, usd1: null, usdHist: null } }), 'no price');
  const still = (x) => ({ ...x, fg0: s.rows[0].fg0, fg1: s.rows[0].fg1 });
  none(run(s, '7d', { series: { h: s.series.h.map(still), d: s.series.d.map(still) }, cur: still(s.cur) }), 'the swaps paid and the counters stood still');
  // no fees at all: a real 0
  const z = makePool({ path: () => 0 }), m = run(z, '7d'); assert.equal(m.lpFeesUsd, 0); assert.equal(m.feeApr, 0);
  // fees paid over liquidity no row shows: not a guess
  const sp = ownSpans(s.series.h.map((x) => ({ ...x, L: 0n })), { half: R, usdAt: (a, b) => (a + b) / 1e6, deltaFg: W.deltaFg, intervalL: W.PARTS.intervalL });
  const no = ownOver(sp, [], T, NOW - 2 * DAY, NOW); assert.ok(no.usd === 0 && near(no.doubt.ms, 2 * DAY, 1e-9) && (365 * no.doubt.gap) / 2 / T > 0.02, 'all of it in doubt: the window has no figure');
  const dry = (x) => ({ ...x, L: 0n }), d = run(s, '7d', { series: { h: s.series.h.map(dry), d: s.series.d.map(dry) }, cur: dry(s.cur) }); assert.equal(d.feeApr, null); assert.ok(d.doubt > 6.5);
  assert.ok(readKnown(sp, [{ a: NOW - 60 * DAY, b: NOW - 59 * DAY, usd: 5, z: 0 }])[0].k === null, 'a day the counters do not cover is borne out by nothing');
  assert.ok(OWN.gap === 2);
});

// ---- the diagnosis that sets the figure beside the pools' real swaps (scripts/aprown.mjs) ------------------------------------
const word = (x) => BigInt.asUintN(256, BigInt(x)).toString(16).padStart(64, '0');
test('moments the pool stood almost empty: dust carried the price far, the counters grew, no position could have earned it: a floor on one such day in seven, no figure on four (planted fault: counted in full)', () => {
  // at each the LP takes its liquidity out for twenty minutes, trades of cents carry the price 9% either way, and it comes back
  const empty = (on) => { const at = (t, min) => on.some((d) => t > NOW - d * DAY && t < NOW - d * DAY + min * 60e3);
    return makePool({ L: (t) => (at(t, 20) ? 0.05 : 20000), path: (t, u = 0.5) => (at(t, 14) ? 0.09 * (Math.floor(t / 240e3) % 2 ? 1 : -1) : at(t, 20) ? 0 : 0.0002 * (2 * u - 1)), everyMin: 2 }); };
  const one = empty([5.2]), x = against(one, '7d'), f = against(one, '7d', { parts: { borne: () => 1 } });
  assert.ok(near(x.own, 1, 0.05) && near(x.m.doubt, 1, 0.01), `one day: ${x.own.toFixed(3)}, doubt ${x.m.doubt}`); assert.ok(f.own > 1.3, `the fault ${f.own.toFixed(2)}`);
  const four = empty([1.2, 2.2, 5.2, 6.1]), m = run(four, '7d'), g = run(four, '7d', { parts: { borne: () => 1, doubtful: () => false } });
  for (const k of ['feeApr', 'net', 'edge', 'metUsd', 'inShare']) assert.equal(m[k], null, k); assert.ok(near(m.doubt, 3 + 9 / 24, 0.01) /* of the day the replay begins in, the nine hours before it */ && m.feeAprMap > 0 && m.lpFeesUsd > 0, 'and why'); assert.ok(g.feeApr > 2 * four.truth(7 * DAY, R, T).apr, 'the fault');
  // small change: whatever the days, a gap of under 2% of the ticket a year blanks nothing
  assert.ok(near(run(four, '7d', { parts: { doubtful: ({ days, of, rate }) => W.PARTS.doubtful({ days, of, rate, gap: 0.019 }) } }).feeApr, four.truth(7 * DAY, R, T).apr, 0.05));
  // such a day with no fees known for it (its swaps not read, no volume): at most the best known day's yield, never the counters whole
  const d0 = Math.floor((NOW - 5.2 * DAY) / DAY) * DAY, un = new Map([...one.exact].filter(([d]) => d !== d0)), q = run(one, '7d', { pool: { exact: un } }), qf = run(one, '7d', { pool: { exact: un }, parts: { borne: () => 1 } });
  assert.ok(near(q.feeApr / one.truth(7 * DAY, R, T).apr, 1, 0.06) && q.doubt > 0.9 && qf.feeApr > 1.3 * q.feeApr, `${(q.feeApr / one.truth(7 * DAY, R, T).apr).toFixed(3)}, doubt ${q.doubt}`);
  // a day the swaps say paid nothing earned nothing, whatever a row at its edge leaks into it: known, not a doubt
  const sp = ownSpans(one.series.h, { half: R, usdAt: (a, b) => (a + b) / 1e6, deltaFg: W.deltaFg, intervalL: W.PARTS.intervalL }), zero = ownOver(sp, readKnown(sp, [{ a: d0 + DAY, b: d0 + 2 * DAY, usd: 0, z: 0 }]), T, d0 + DAY, d0 + 2 * DAY);
  assert.ok(zero.usd === 0 && zero.doubt.ms === 0);
  // rows that show less liquidity than the swaps met (k over 1) take nothing off the yield; the ticket's own share is taken against
  // the little they show, so it errs low, and only where the ticket is large beside that (here a third of it)
  const even = makePool(), thin = (r) => ({ ...r, L: r.L / 29n }), t29 = { series: { h: even.series.h.map(thin), d: even.series.d.map(thin) }, cur: thin(even.cur) };
  const t = run(even, '7d', t29).feeApr / run(even, '7d').feeApr; assert.ok(t > 0.7 && t <= 1, `${t.toFixed(3)}`); assert.equal(run(even, '7d', t29).doubt, undefined);
});

test('the day the last 24 hours begin in: its fees do not come evenly, so the part inside counts by the replay\'s own fees, never by the whole day\'s (planted fault: the whole day\'s)', () => {
  // a busy morning before the window, then quiet; early in the window the pool stands almost empty for twenty minutes between two
  // looks. By the whole day the counters look borne out; by the window's own part of it they are not.
  const y0 = Math.floor(NOW / DAY) * DAY - DAY, e0 = NOW - 19.8 * HOUR, at = (t, min) => t > e0 && t < e0 + min * 60e3;
  const pool = (quiet, busy) => makePool({ L: (t) => (at(t, 20) ? 0.05 : 20000), path: (t, u = 0.5) => (at(t, 14) ? 0.09 * (Math.floor(t / 240e3) % 2 ? 1 : -1) : at(t, 20) ? 0 : (t >= y0 && t < y0 + 9 * HOUR ? busy : 1) * quiet * (2 * u - 1)), everyMin: 2 });
  const whole = { cutDay: () => false }, check = (m, S) => m.feeApr / (((365 * m.lpFeesUsd) / m.days / (m.metUsd + S)) * m.inShare); // the ends check's own rule (scripts/aprround.mjs fee-own): at most 1.1
  const s = pool(0.002, 15), big = { config: { ...CONFIG, ticket: 1e6 } };
  assert.ok(near(against(s, '24h').own, 1, 0.1) && against(s, '24h', { parts: whole }).own > 1.6, 'against the swap by swap replay');
  assert.ok(check(run(s, '24h', big), 1e6) <= 1.01 && check(run(s, '24h', { ...big, parts: whole }), 1e6) > 1.1, 'and the check says so where the ticket is large beside the pool');
  assert.ok(near(against(s, '7d').own, 1, 0.02) && against(s, '7d', { parts: whole }).own > 1.05, 'the rest of that day counts by its own part too');
  // the daily record's latest entry is those 24 hours, by the same parts
  assert.ok(near((run(s, '7d').daily.at(-1).feesPer1k * 365) / 1000, run(s, '24h').feeApr, 0.02) && !near((run(s, '7d', { parts: whole }).daily.at(-1).feesPer1k * 365) / 1000, run(s, '24h').feeApr, 0.5));
  // under 0.3 of what the counters say: a doubt, so no 24-hour figure rather than one 6 times too high
  const d = pool(0.0002, 50), m = run(d, '24h'); assert.ok(m.feeApr === null && m.net === null && m.doubt > 0.5 && m.lpFeesUsd > 0); assert.ok(against(d, '24h', { parts: whole }).own > 5);
});

test('against the pool\'s own swaps, read from the chain and replayed: the check agrees with the figure, and catches a share 8× too high', async () => {
  const { againstSwaps, ownRate, meanSize } = await import('../scripts/aprown.mjs'), { SWAP_TOPICS } = await import('../lib/swaps.mjs'), { CHAINS } = await import('../lib/chains.mjs');
  const s = makePool(tight), m = run(s, '7d'), id = `0x${'ab'.repeat(20)}`, px = s.usdHist[0].at(-1).px;
  // the swaps as the chain's logs: v3 shows what the pool took (+) and gave (−); the rows' blocks are the clock
  const logs = s.swaps.map((x) => { const P = (Number(x.sqrtPriceX96) / 2 ** 96) ** 2, give = -BigInt(Math.round(Number(x.amountIn) * (x.in ? 1 / P : P))); return { address: id, topics: [SWAP_TOPICS.v3, word(1), word(2)], data: `0x${[x.in ? give : x.amountIn, x.in ? x.amountIn : give, x.sqrtPriceX96, x.liquidity, x.tick].map(word).join('')}`, blockNumber: `0x${x.block.toString(16)}`, logIndex: '0x1', transactionHash: `0x${word(x.block)}` }; });
  let asked = 0; const make = () => { const call = async (method, [q]) => { asked++; return logs.filter((l) => Number(l.blockNumber) >= Number(q.fromBlock) && Number(l.blockNumber) <= Number(q.toBlock)); }; return { call, callWho: async (...a) => ({ url: 'x', result: await call(...a) }) }; };
  const p = { id, chain: 'ethereum', dex: 'uniswap', v: 3, t0: { sym: 'AAA', dec: D, usd: px }, t1: { sym: 'USDC', dec: D, usd: 1 }, feeTier: FEE / 1e6, lpKeeps: 1, lpFeePct: 0.3, w: { '24h': { swaps: 288, days: 1, lpFeesUsd: run(s, '24h').lpFeesUsd, feeSrc: { s: 1 } } } };
  const v = { p, w: { '24h': p.w['24h'], '7d': m, '30d': run(s, '30d') }, usdHist: s.usdHist, r: { series: s.series, cur: s.cur, now: NOW, newDays: s.exact, one: s.oneOff } }, L = { windows: W, chains: CHAINS }, live = { t: NOW, ticket: T };
  const [x] = await againstSwaps([v], { live }, L, { name: () => 'AAA/USDC', say: () => {}, make });
  assert.ok(asked > 0 && x && near(x.own, 1, 0.05) && near(x.full, 1, 0.05) && x.map > 5, JSON.stringify({ own: x?.own, map: x?.map }));
  assert.ok(near(ownRate(v, W, { range: m.range, ticket: T, t0: NOW - 7 * DAY, t1: NOW }).rate * 365, m.feeApr, 0.02), 'the check makes the figure the window shows');
  assert.ok(ownRate(v, W, { range: m.range, ticket: T, t0: NOW - 7 * DAY, t1: NOW, how: { ...OWN_PARTS, cost: (h, q, usd) => OWN_PARTS.cost(h, q, usd) / 8 } }).rate * 365 > 7 * m.feeApr);
  assert.deepEqual(await againstSwaps([v], { live }, L, { name: () => 'a pool', say: () => {}, make }), [], 'a pool that may not be named is not read');
  assert.ok(near(meanSize({ px: [1, 1, 1], lvr: [0, -100, -200], costs: [0, 0, 0] }, 1, 1000), 0.9, 1e-9));
});
