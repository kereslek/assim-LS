// APR check, round 1 (scripts/aprround.mjs): made-up pools whose figures agree everywhere pass every check, and each planted
// fault is caught by the check meant for it; a missing value is never a pass; a pool on the owner's lists is never named.
import test from 'node:test';
import assert from 'node:assert/strict';
import { main, runChecks, causesOf, nameGuard, cmp, worst, none, hours24, llamaMatch, settled, boundCheck, CHECKS, bandOf } from '../scripts/aprround.mjs';
import { termHash, countHits } from '../lib/sensitive.mjs';

const DAY = 86400e3, H = 3600e3, T = Date.UTC(2026, 0, 31, 9), TICKET = 2000, GAS = 1.5;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const conc = (r) => 1 / (1 - Math.exp(-r / 2));
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
// a pool that trades `vol` a day, evenly; v3 0.3%, LPs keep 3/4
function make(n, { vol = 1e6, tier = 0.003, keeps = 0.75, tvl = 5e6, V = 1e6, sigma = 0.05, r = 0.19, sym = `AAA${n}`, chain = 'ethereum', v = 3 } = {}) {
  const lp = tier * keeps, w = (days) => {
    const F = vol * lp * days, N = (365 * sigma ** 2) / r ** 2, feeApr = (365 * F) / days / (V + TICKET), lvr = ((365 * sigma ** 2) / 8) * conc(r), swapCost = N * 0.5 * (tier + 0.0005), gas = (N * GAS) / TICKET;
    return { days, partial: false, volUsd: vol * days, lpFeesUsd: F, protocolFeesUsd: vol * tier * (1 - keeps) * days, feeSrc: { s: days, x: 0 }, priceSrc: { m: days, t: 0 }, swaps: days === 1 ? 400 : null, sigma, range: r, inRangeUsd: V, feeApr, lvr, swapCost, gas, net: feeApr - lvr - swapCost - gas, edge: feeApr / lvr, aggApr: (365 * F) / days / tvl };
  };
  const p = {
    id: v === 4 ? '0x' + n.toString(16).padStart(64, '0') : addr(n), chain, dex: 'uniswap', v, pair: `${sym}/WETH`, t0: { sym, addr: addr(1000 + n), dec: 18, usd: 1, links: { cg: `made-up-${n}` } }, t1: { sym: 'WETH', addr: WETH, dec: 18, usd: 3000, links: { cg: 'weth' } },
    feeTier: tier, dynamicFee: false, lpKeeps: keeps, lpFeePct: tier * keeps * 100, protoFeePct: tier * (1 - keeps) * 100, routeTier: tier, hooks: null, tvlUsd: v === 4 ? null : tvl, mapUsd: v === 4 ? tvl : tvl * 0.99, offMarket: false,
    checks: ['volume-vs-aggregator', 'fees-vs-aggregator', 'fee-identity', 'window-vs-replay'].map((id) => ({ id, ok: true })), flowDaily: [[Math.floor(T / DAY) * DAY, 0.5, vol * lp, 0.5]], w: { '24h': w(1), '7d': w(7), '30d': w(30) },
  };
  const y = [], yv = [], yt = [], days = new Map();
  for (let k = 40; k >= 1; k--) { const t = Math.floor(T / DAY) * DAY - k * DAY; y.push([t, vol * lp, 's']); yv.push([vol, 's']); yt.push([tvl, 'b']); days.set(t, [vol, 1]); }
  return { p, h: { y, yv, yt }, g: { t: T, b: 0, days }, vol, tvl, apr: (365 * vol * lp) / tvl };
}
// the outside world, answering for the made-up pools
const net = (all, { vol = (x) => x.vol, llama = true } = {}) => async (url) => {
  if (url.includes('dexscreener')) return { pairs: all.filter((x) => url.includes(x.p.id)).map((x) => ({ chainId: x.p.chain, dexId: 'uniswap', labels: [`v${x.p.v}`], pairAddress: x.p.id, volume: { h24: vol(x) }, liquidity: { usd: x.tvl } })) };
  if (url.includes('llama')) { if (!llama) throw new Error('HTTP 503'); return { data: all.map((x) => ({ project: `uniswap-v${x.p.v}`, chain: 'Ethereum', underlyingTokens: [x.p.t0.addr, x.p.t1.addr], poolMeta: '0.3%', tvlUsd: x.tvl, apyBase: x.apr * 100, apyBase7d: x.apr * 100, volumeUsd1d: x.vol, volumeUsd7d: x.vol * 7 })) }; }
  const x = all.find((q) => url.includes(q.p.id)); return { data: { attributes: { ohlcv_list: Array.from({ length: 72 }, (_, k) => [(Math.floor(T / H) - k) * 3600, 1, 1, 1, 1, x.vol / 24]) } } };
};
const run = async (all, { watch = [], watchRead = true, configSealed = true, sensitive = [], now = T + H, ...o } = {}) => {
  const lines = [];
  const r = await main({ env: {}, now, getJson: net(all, o), pause: async () => {}, out: (l) => lines.push(l), gtMs: 0,
    data: { live: { v: 1, t: T, ticket: TICKET, chains: [{ id: 'ethereum', gasUsd: GAS }], pools: all.map((x) => x.p) }, hist: { t: T, pools: Object.fromEntries(all.map((x) => [x.p.id, x.h])) }, gt: new Map(all.map((x) => [x.p.id, x.g])), watchRead, watch, configSealed, sensitive } });
  return { ...r, text: lines.join('\n') };
};
const failsOf = (r, k = 0) => CHECKS.map((c) => c.id).filter((id) => r.rows[k].R[id].ok === false);

test('pools that agree everywhere pass every check that applies, and nothing fails', async () => {
  const r = await run([make(1), make(2, { vol: 5e4 }), make(3, { v: 4, keeps: 1 })]);
  assert.equal(r.code, 0);
  for (let k = 0; k < 3; k++) assert.deepEqual(failsOf(r, k), []);
  for (const id of ['pass-fees', 'ds-now', 'gt-hours', 'week-volume', 'week-fees', 'gt-7d', 'gt-30d', 'vol-7d', 'vol-30d', 'extra-fees', 'llama-volume', 'llama-apr', 'tvl-ds', 'tvl-llama', 'agg-apr', 'fee-apr', 'net-apr', 'lvr', 'swap-cost', 'gas', 'fee-settings', 'fee-split', 'swap-rate', 'replay', 'nested', 'days-7d', 'days-30d', 'missing-days', 'day-sources', 'sane', 'tvl-map', 'range-map', 'capital']) assert.equal(r.rows[0].R[id].ok, true, id);
  assert.match(r.text, /D\. THE LARGEST/);
});

test('planted: an APR 2x too high is caught, in the figure and through to the net', async () => {
  const x = make(1); x.p.w['7d'].feeApr *= 2;
  let r = await run([x]);
  assert.deepEqual(failsOf(r), ['fee-apr', 'net-apr']);
  assert.ok(Math.abs(r.rows[0].R['fee-apr'].ratio - 2) < 0.01); assert.equal(r.rows[0].R['fee-apr'].win, '7d');
  assert.match(r.text, /AAA1\/WETH 0\.3% ethereum v3: .*fee-apr x2\.00 \(7d\)/);
  // doubled all the way (fees, and every figure made from them): the inside sums agree, the outside and the settled days do not
  const y = make(2); for (const w of Object.values(y.p.w)) { for (const k of ['lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'feeApr', 'aggApr']) w[k] *= 2; w.net = w.feeApr - w.lvr - w.swapCost - w.gas; }
  r = await run([y]); const f = failsOf(r);
  for (const id of ['ds-now', 'gt-hours', 'llama-apr', 'replay', 'days-7d', 'days-30d']) assert.ok(f.includes(id), id);
  assert.ok(!f.includes('fee-apr'));
});

test('planted: a wrong fee share, a wrong cost part, a wrong setting', async () => {
  const a = make(1); a.p.lpKeeps = 1; assert.ok(failsOf(await run([a])).includes('fee-settings')); assert.ok(failsOf(await run([a])).includes('fee-split'));
  // the setting and every field made from it wrong together: only the swaps' own rate shows it
  const b = make(2), rate = 0.003; Object.assign(b.p, { lpKeeps: 1, lpFeePct: 0.3, protoFeePct: 0 }); for (const w of Object.values(b.p.w)) { w.protocolFeesUsd = 0; w.volUsd = w.lpFeesUsd / rate; }
  const f = failsOf(await run([b])); assert.ok(f.includes('swap-rate')); assert.ok(!f.includes('fee-split'));
  for (const [k, id] of [['lvr', 'lvr'], ['swapCost', 'swap-cost'], ['gas', 'gas']]) { const c = make(3); c.p.w['24h'][k] *= 1.5; const g = failsOf(await run([c])); assert.ok(g.includes(id) && g.includes('net-apr'), k); }
});

test('planted: a missing value is not checked, never a pass or a 0', async () => {
  assert.equal(cmp(null, 5, 0.1).ok, null); assert.equal(cmp(5, undefined, 0.1).ok, null); assert.equal(cmp(NaN, NaN, 0.1).ok, null); assert.equal(cmp(0, 5, 0.1).ok, false); assert.equal(cmp(5, 0, 0.1).ok, false);
  assert.equal(worst([none('x'), none('y')]).ok, null); assert.equal(worst([none('x'), { ok: true, ratio: 1 }]).ok, true);
  // a pool with every figure blank passes nothing
  const x = make(1); for (const k of ['tvlUsd', 'mapUsd', 'lpKeeps', 'lpFeePct', 'protoFeePct']) x.p[k] = null; x.p.checks = []; x.p.flowDaily = []; x.p.w = { '24h': null, '7d': null, '30d': null };
  const r = await run([{ ...x, h: { y: [], yv: [], yt: [] }, g: { days: new Map() } }], { llama: false, vol: () => null });
  assert.deepEqual(CHECKS.filter((c) => r.rows[0].R[c.id].ok === true).map((c) => c.id), []);
  assert.deepEqual(failsOf(r), []);
  assert.match(r.text, /DefiLlama not read/);
  // a day the history lacks is a hole, not a 0
  const h = make(2).h, X = { days30: settled({ y: h.y.filter((_, i) => i !== 30), yv: h.yv, yt: h.yt }, null, T, 31) };
  assert.equal(boundCheck({ ...make(2).p, _t: T }, X, '30d').ok, null);
  // a net shown while a cost part is missing is a fault, not a pass
  const n = make(3); n.p.w['24h'].gas = null; assert.ok(failsOf(await run([n])).includes('net-apr'));
});

test('planted: impossible figures, a short window not marked, totals that shrink', async () => {
  for (const [f, id] of [[(w) => { w['24h'].feeApr = -0.1; }, 'sane'], [(w) => { w['24h'].lpFeesUsd = 0; }, 'sane'], [(w) => { w['7d'].feeApr = 'NaN'; }, 'sane'], [(w) => { w['30d'].days = 12; }, 'missing-days'], [(w) => { w['30d'].lpFeesUsd /= 10; }, 'nested'], [(w) => { w['30d'].lpFeesUsd *= 1.2; }, 'days-30d'], [(w) => { w['7d'].feeSrc.s = 5; }, 'day-sources']]) {
    const x = make(1); f(x.p.w); assert.ok(failsOf(await run([x])).includes(id), id);
  }
  const ok = make(1); ok.p.w['30d'].days = 12; ok.p.w['30d'].partial = true; assert.ok(!failsOf(await run([ok])).includes('missing-days'));
  const neg = make(2, { sigma: 0.3 }); assert.ok(neg.p.w['24h'].net < 0); assert.ok(!failsOf(await run([neg])).includes('sane'), 'a negative net APR can be right');
});

test('the owner\'s pools are never named, nor is anything when the lists could not be read', async () => {
  const bad = (n, o) => { const x = make(n, o); x.p.w['7d'].feeApr *= 3; return x; };
  const all = () => [bad(1), bad(2, { sym: 'SECRETA' }), bad(3, { sym: 'SECRETB' }), bad(4, { sym: 'SECRETC' }), bad(5, { sym: 'NOTLISTED' })];
  const A = all(); A[1].p.watch = 1; A[4].p.t0.links = null;
  const o = { watch: [{ a: A[2].p.t0.addr, c: 'ethereum', at: 1 }], sensitive: [A[3].p.id] };
  const r = await run(A, o);
  assert.match(r.text, /AAA1\/WETH/); assert.doesNotMatch(r.text, /SECRET|NOTLISTED|0x[0-9a-f]{8}/i);
  assert.equal(r.text.match(/^(\* )?a pool: /gm).length, 4);
  // counted in the totals like any other
  assert.equal(r.rows.filter((x) => x.R['fee-apr'].ok === false).length, 5);
  // another pool of a watched token is hidden too
  const twin = bad(6, { sym: 'SECRETA' }); twin.p.t0.addr = A[1].p.t0.addr; assert.doesNotMatch((await run([...A, twin], o)).text, /SECRET/);
  for (const q of [{ watchRead: false }, { configSealed: false }]) { const t = (await run(all(), q)).text; assert.doesNotMatch(t, /AAA1\/|SECRET/); }
  // lib/sensitive.mjs's own terms (a made-up list here)
  const hits = (t) => countHits(t, { hashes: [termHash('secretc')] }), g = nameGuard({ pools: A.map((x) => x.p), watchRead: true, configSealed: true, hits });
  assert.equal(g(A[3].p), 'a pool'); assert.match(g(A[0].p), /^AAA1/);
  // a pool under the scanner's floors shares its band with ordinary ones; the ticket is never printed
  assert.equal(bandOf({ tvlUsd: 5e4 }), bandOf({ tvlUsd: 9e5 })); assert.doesNotMatch(r.text, /ticket 2,?000|\$2,?000/);
});

test('causes: the clock, a wrong aggregator, a wrong window, flash loans', async () => {
  // DexScreener's day alone is off: the pass agreed and GeckoTerminal's same hours agree
  let r = await run([make(1)], { vol: (x) => x.vol * 3 });
  assert.match(r.rows[0].C.find((c) => c.id === 'ds-now').cause, /^clock/);
  const x = make(2); x.p.checks[0].ok = x.p.checks[1].ok = false; r = await run([x], { vol: (q) => q.vol * 3 });
  assert.equal(r.rows[0].C.find((c) => c.id === 'pass-fees').whose, 'outside');
  // too old a pass: the live 24 h is not compared
  assert.equal((await run([make(3)], { now: T + 6 * H })).rows[0].R['ds-now'].ok, null);
  // the 30d window alone 40% too high: the settled days and the candles both say so, so it is ours, proven
  const w = make(4); for (const k of ['lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'aggApr', 'feeApr']) w.p.w['30d'][k] *= 1.4; w.p.w['30d'].feeSrc = { s: 20, x: 10 };
  r = await run([w]); assert.ok(['days-30d', 'gt-30d', 'vol-30d'].every((id) => failsOf(r).includes(id))); assert.ok(!failsOf(r).includes('gt-7d'));
  const c = r.rows[0].C.find((x) => x.id === 'days-30d'); assert.equal(c.whose, 'ours'); assert.equal(c.sure, true); assert.match(c.cause, /too high/);
  // a flash-loan day: fees no swap paid; the fees stand, the volume made from them does not
  const f = make(5), extra = f.vol * 0.00225 * 20; f.h.y[35][1] += extra; for (const k of ['7d', '30d']) { f.p.w[k].lpFeesUsd += extra; f.p.w[k].volUsd = f.p.w[k].lpFeesUsd / 0.00225; }
  r = await run([f]); assert.equal(r.rows[0].R['days-7d'].ok, true); assert.equal(r.rows[0].R['extra-fees'].ok, false);
  assert.match(r.rows[0].C.find((x) => x.id === 'vol-7d').cause, /as if they were volume/); assert.equal(r.rows[0].C.find((x) => x.id === 'gt-7d').whose, 'basis');
  // the same day tagged in the window (Window oneOff) and its volume the swaps' own: nothing is left to explain
  for (const k of ['7d', '30d']) Object.assign(f.p.w[k], { volUsd: f.vol * f.p.w[k].days, oneOff: { usd: extra, days: 1 } });
  r = await run([f]); for (const id of ['gt-7d', 'gt-30d', 'vol-7d', 'vol-30d', 'fee-split']) assert.equal(r.rows[0].R[id].ok, true, id);
  // DefiLlama's day off, its reference made from its own volume and TVL
  const p = { ...make(6).p, _t: T }, X = { now: T, live: { t: T, ticket: TICKET, gasUsd: GAS }, days7: [], days30: [], ds: null, llama: { tvl: 5e6, apy1: null, apy7: null, vol1: 1e6, vol7: 14e6 } };
  const R = runChecks(p, X); assert.equal(R['llama-apr'].ok, false); assert.equal(R['days-7d'].ok, null); assert.ok(causesOf(p, X, R).some((q) => q.id === 'llama-apr'));
});

test('section F (round 2): the windows made again beside the published ones; a window 29 times too high comes back, a pool not named shows ratios only', async () => {
  const { merge, emptySeries } = await import('../lib/snapshots.mjs'), { emptyCache } = await import('../lib/exactfees.mjs'), { DEFAULTS } = await import('../lib/config.mjs');
  const D0 = Math.floor(T / DAY) * DAY, build = (n, sym) => {
    const x = make(n, { sym, vol: 1e6 }), usd = x.vol * 0.00225, rows = []; let fg = 0n; // the rows meet 29 times the liquidity the swaps do
    for (let t = D0 - 33 * DAY; t < T; t += H) { if ((t - D0) % DAY === 0) rows.push({ t: t + 300e3, block: 1 + (t - D0 + 40 * DAY) / 12e3, sqrtPriceX96: 2n ** 96n, tick: 0, L: 29n * 10n ** 21n, fg0: 0n, fg1: fg, parked: 0.1 }); fg += (BigInt(Math.round((usd / 24) * 1e6)) * 10n ** 12n << 128n) / 10n ** 21n; }
    rows.push({ t: T, block: 9e6, sqrtPriceX96: 2n ** 96n, tick: 0, L: 29n * 10n ** 21n, fg0: 0n, fg1: fg, parked: 0.1 });
    for (const t of [x.p.t0, x.p.t1]) t.usd = 1;
    // held without the two amounts before the last 14 days, as read before 11 Dec 2026: the published window left them to the counters
    const d = new Map(); for (let k = 33; k >= 1; k--) { const q = usd * 1e18, v = x.vol * 1e18; d.set(D0 - k * DAY, k > 14 ? [q, 1, v] : [q, 1, v, 0, q, 0, v]); }
    const w = x.p.w['30d']; for (const k of ['lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'feeApr', 'aggApr']) w[k] *= 15; w.feeSrc = { s: 14.38, x: 15.62 };
    return { ...x, series: merge(emptySeries(), rows, { now: T }), d };
  };
  const all = [build(1, 'AAA1'), build(2, 'SECRETA')]; all[1].p.watch = 1;
  const sx = emptyCache(); for (const x of all) sx.p.set(x.p.id, { c: 'ethereum', t: T, d: x.d, s0: null });
  const lines = [], path = Array.from({ length: 60 }, (_, k) => ({ t: D0 - (50 - k) * DAY, px: 1 })), go = (o = {}) => { lines.length = 0; return main({ env: { APR_PART: 'after' }, now: T + H, getJson: net(all), pause: async () => {}, out: (l) => lines.push(l), gtMs: 0,
    data: { live: { v: 1, t: T, ticket: TICKET, chains: [{ id: 'ethereum', gasUsd: GAS }], pools: all.map((x) => x.p) }, hist: { t: T, pools: Object.fromEntries(all.map((x) => [x.p.id, x.h])) }, gt: new Map(all.map((x) => [x.p.id, { ...x.g, b: null }])), sx, snaps: new Map(all.map((x) => [x.p.id, x.series])), config: DEFAULTS, usdHist: () => [path, path], watchRead: true, watch: [], configSealed: true, sensitive: [], ...o } }); };
  assert.equal((await go()).code, 0); let text = lines.join('\n');
  assert.match(text, /30 pool-days in 2 pools \(2\+ days: 2\) refused for want of a market price/);
  assert.match(text, /AAA1\/WETH 0\.3% ethereum v3: 30d fees a day \$33\.8K -> \$\d+\.\dK -> \$2\.3K; .*candles: x\S+ x\S+ -> x\S+ x\S+ -> ok ok; swap days used 14, held 29 \(refused 15, read late 0\)/, text);
  assert.match(text, /days-30d: 0 \/ 2 \/ 0 {2}-> {2}0 \/ 2 \/ 0 {2}-> {2}2 \/ 0 \/ 0/);
  assert.doesNotMatch(text, /SECRET|0x[0-9a-f]{8}/i); assert.match(text, /^ {2}a pool: 30d fees a day x1 -> x\d/m); assert.doesNotMatch(text, /^ {2}a pool: [^\n]*\$/m);
  // planted: no market price anywhere, so the days stay unused; the candles then prove the window instead
  await go({ usdHist: () => [null, null] }); text = lines.join('\n'); assert.match(text, /with a day at the proven volume 2/); assert.match(text, /days-30d: .*2 \/ 0 \/ 0 \(/);
});

test('hours24 and llamaMatch: whole answers only, one to one only', () => {
  const l = Array.from({ length: 48 }, (_, k) => [(T / H - k) * 3600, 1, 1, 1, 1, 10]);
  assert.ok(Math.abs(hours24(l, T + H / 2).gt24 - 240) < 1e-9); assert.equal(hours24(l.slice(0, 10), T), null); assert.equal(hours24([], T), null);
  const p = make(1).p, row = { project: 'uniswap-v3', chain: 'Ethereum', underlyingTokens: [p.t0.addr, p.t1.addr], poolMeta: '0.3%', tvlUsd: 1 };
  assert.equal(llamaMatch([p], [row], () => WETH).got.size, 1); assert.equal(llamaMatch([p], [row, row], () => WETH).got.size, 0); assert.equal(llamaMatch([p, { ...p, id: 'b' }], [row], () => WETH).got.size, 0);
});

test('diag.yml: the part runs alone (no other part\'s name inside it, nor it inside another\'s)', async () => {
  const y = (await import('node:fs')).readFileSync(new URL('../.github/workflows/diag.yml', import.meta.url), 'utf8');
  const parts = [...new Set([...y.matchAll(/contains\(inputs\.parts, '(\w+)'\)/g)].map((m) => m[1]))];
  assert.ok(parts.includes('round1') && parts.length > 8);
  for (const p of parts) if (p !== 'round1') assert.ok(!'round1'.includes(p) && !p.includes('round1'), p);
});
