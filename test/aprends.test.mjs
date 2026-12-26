// The ends check (scripts/aprends.mjs): made-up pools, each planted fault caught at the end it would reach: a 30-day fee APR 29
// times too high in the top 10%, a missing value turned into a 0 in the bottom 10%, an entry with nothing to check it against
// counted as fine, and a pool on the owner's lists named.
import test from 'node:test';
import assert from 'node:assert/strict';
import { endsOf, judge, judgeAll, viewOf, band, FINE, ENDS, reportEnds } from '../scripts/aprends.mjs';
import { main, settled, remake } from '../scripts/aprround.mjs';
import { merge, emptySeries } from '../lib/snapshots.mjs';
import { emptyCache } from '../lib/exactfees.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import * as windows from '../lib/windows.mjs';
import * as exactfees from '../lib/exactfees.mjs';
import * as sanity from '../lib/sanity.mjs';
import { suggestRange } from '../lib/economics.mjs';
import { valueInRange, ticksForLog } from '../lib/v3math.mjs';

const DAY = 86400e3, H = 3600e3, T = Date.UTC(2026, 0, 31, 9), D0 = Math.floor(T / DAY) * DAY, TICKET = 2000, GAS = 1.5, S = 0.05;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0'), L0 = 10n ** 24n;
const conc = (r) => 1 / (1 - Math.exp(-r / 2)), CONFIG = { ...DEFAULTS, ticket: TICKET };
const rng = (s) => () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
// one shared price walk of 5% a day, hour by hour, so the volatility the pools show is the one their own prices give
const walk = (() => { const g = rng(7), m = new Map(); let lp = 0; for (let t = D0 - 34 * DAY; t <= T; t += H) { m.set(t, Math.exp(lp)); lp += (S / Math.sqrt(24)) * Math.sqrt(12) * (g() - 0.5); } return m; })();
const PX = walk.get(T), PATH = [...walk].map(([t, px]) => ({ t, px })), FLAT = PATH.map(({ t }) => ({ t, px: 1 }));
function make(n, { vol = 1e6, sym = `AAA${n}`, swaps = 400 } = {}) {
  const tier = 0.003, keeps = 0.75, lp = tier * keeps, usd = vol * lp, tick = Math.floor(Math.log(PX) / Math.log(1.0001)), Vof = (rg) => { const tr = Math.round(ticksForLog(rg)); return Number(L0) * Number(valueInRange(1n, tick - tr, tick + tr, Math.sqrt(PX), 18)); }, tvl = Vof(0.19) * 4;
  const w = (days) => { const [S, RG] = SIG[days], V = Vof(RG), F = usd * days, N = (365 * S ** 2) / RG ** 2, feeApr = (365 * usd) / (V + TICKET), lvr = ((365 * S ** 2) / 8) * conc(RG), swapCost = N * 0.5 * (tier + 0.0005), gas = (N * GAS) / TICKET;
    return { days, partial: false, volUsd: vol * days, lpFeesUsd: F, protocolFeesUsd: vol * tier * (1 - keeps) * days, feeSrc: { s: days, x: 0 }, priceSrc: { m: days, t: 0 }, swaps: days === 1 ? swaps : null, sigma: S, sigBasis: '1h', range: RG, inRangeUsd: V, feeApr, lvr, swapCost, gas, net: feeApr - lvr - swapCost - gas, edge: feeApr / lvr, aggApr: (365 * usd) / tvl, markout: days === 1 ? 0.3 : null, gem: { total: 50, why: { mk: 0.3, tr: 80, wn: [], dn: [], sn: [] } } }; };
  const p = { id: addr(n), chain: 'ethereum', dex: 'uniswap', v: 3, pair: `${sym}/USDC`, t0: { sym, addr: addr(1000 + n), dec: 18, usd: PX, links: { cg: `made-up-${n}` } }, t1: { sym: 'USDC', addr: addr(9), dec: 18, usd: 1, links: { cg: 'usd' } },
    feeTier: tier, dynamicFee: false, lpKeeps: keeps, lpFeePct: tier * keeps * 100, protoFeePct: tier * (1 - keeps) * 100, routeTier: tier, hooks: null, tvlUsd: tvl, mapUsd: tvl * 0.99, offMarket: false, marketRatio: 1, verified: true,
    checks: ['volume-vs-aggregator', 'fees-vs-aggregator', 'fee-identity'].map((id) => ({ id, ok: true })), flowDaily: [], w: { '24h': w(1), '7d': w(7), '30d': w(30) } };
  const y = [], yv = [], yt = [], days = new Map(), sd = new Map(), rows = []; let fg = 0n;
  for (let k = 33; k >= 1; k--) { const t = D0 - k * DAY; y.push([t, usd, 's']); yv.push([vol, 's']); yt.push([tvl, 'b']); days.set(t, [vol, 1]); sd.set(t, [usd * 1e18, 1, vol * 1e18, 0, usd * 1e18, 0, vol * 1e18]); }
  for (let t = D0 - 33 * DAY; t <= T; t += H) { rows.push({ t, block: 1 + (t - D0 + 40 * DAY) / 12e3, sqrtPriceX96: BigInt(Math.round(Math.sqrt(walk.get(t)) * 2 ** 48)) << 48n, tick: Math.floor(Math.log(walk.get(t)) / Math.log(1.0001)), L: L0, fg0: 0n, fg1: fg, parked: 0.1 }); fg += (BigInt(Math.round((usd / 24) * 1e6)) * 10n ** 12n << 128n) / L0; }
  return { p, h: { y, yv, yt }, g: { t: T, b: null, days }, d: sd, series: merge(emptySeries(), rows, { now: T }), vol, tvl };
}
// the volatility and range each window's own hours give
const SIG = Object.fromEntries([1, 7, 30].map((d) => { const s = windows.sigmaHours({ market: PATH, from: T - d * DAY - H, to: T }).sigma; return [d, [s, suggestRange(s, 14)]]; }));
const LIBS = { exactfees, windows, sanity, chains: {} };
const data = (all, o = {}) => { const sx = emptyCache(); for (const x of all) sx.p.set(x.p.id, { c: 'ethereum', t: T, d: x.d, s0: null });
  return { live: { v: 1, t: T, ticket: TICKET, chains: [{ id: 'ethereum', gasUsd: GAS }], pools: all.map((x) => x.p) }, hist: { t: T, pools: Object.fromEntries(all.map((x) => [x.p.id, x.h])) }, gt: new Map(all.map((x) => [x.p.id, x.g])), sx, snaps: new Map(all.map((x) => [x.p.id, x.series])), config: CONFIG, usdHist: () => [PATH, FLAT], watchRead: true, watch: [], configSealed: true, sensitive: [], ...o }; };
const net = (all, { ds = true, gt = true } = {}) => async (url) => {
  if (url.includes('dexscreener')) return { pairs: !ds ? [] : all.filter((x) => url.includes(x.p.id)).map((x) => ({ chainId: 'ethereum', dexId: 'uniswap', labels: ['v3'], pairAddress: x.p.id, volume: { h24: x.vol }, liquidity: { usd: x.tvl } })) };
  if (url.includes('llama') || !gt) throw new Error('HTTP 503');
  const x = all.find((q) => url.includes(q.p.id)); return { data: { attributes: { ohlcv_list: Array.from({ length: 72 }, (_, k) => [(Math.floor(T / H) - k) * 3600, 1, 1, 1, 1, x.vol / 24]) } } };
};
const run = async (all, o = {}, n = {}) => { const lines = []; const r = await main({ env: { APR_PART: 'ends' }, now: T + H, getJson: net(all, n), pause: async () => {}, out: (l) => lines.push(l), gtMs: 0, data: data(all, o) }); return { ...r, text: lines.join('\n') }; };
const many = (n = 40, f = () => ({})) => Array.from({ length: n }, (_, i) => make(i + 1, { vol: 1e5 * (i + 1), ...f(i + 1) }));
const at = (r, fig, k) => r.J.find((x) => x.fig === fig && x.k === k);
// the views of the made-up pools, to plant a fault in the new code's own figure
const views = (all, kind = 'now') => { const D = data(all), { out } = remake(D, LIBS); return all.map((x) => Object.assign(viewOf({ ...x.p, _t: T }, out.get(x.p.id), { now: T + H, live: { t: T, ticket: TICKET, gasUsd: GAS }, days7: settled(x.h, x.g.days, T, 7), days30: settled(x.h, x.g.days, T, 31), gtKnown: true, histDays: 9, ds: { volumeUsd24h: x.vol, reserveUsd: x.tvl }, dsRead: true, hour: null, llama: null, llamaWhy: '' }, CONFIG, kind), { usdHist: [PATH, FLAT], marketAt: windows.marketAt })); };

test('the ends: 10% each, a fixed least, ties whole, zeros a group of their own, never one pool at both', () => {
  const l = (a) => a.map((x, v) => ({ v, x })), xs = (a) => a.map((i) => i.x);
  let e = endsOf(l(Array.from({ length: 200 }, (_, i) => i + 1))); assert.equal(e.k, 20); assert.deepEqual([e.top.length, e.bottom.length, e.middle.length], [20, 20, 160]); assert.equal(e.bottom[0].x, 1); assert.equal(e.top[0].x, 200);
  assert.equal(endsOf(l(Array.from({ length: 50 }, (_, i) => i))).k, ENDS.min);
  e = endsOf(l([...Array(12).fill(9), ...Array.from({ length: 48 }, (_, i) => i / 10 + 1)])); assert.equal(e.top.length, 12, 'the tie at the cut is taken whole');
  e = endsOf(l([...Array(30).fill(0), ...Array.from({ length: 60 }, (_, i) => i + 1), null, NaN])); assert.equal(e.n, 90); assert.equal(e.zeros.length, 30); assert.deepEqual(xs(e.bottom), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  e = endsOf(l([1, 2, 3])); assert.equal(e.top.length + e.bottom.length + e.middle.length, 3); assert.equal(endsOf(l([1])).k, 0);
});

test('pools that agree everywhere: every end confirmed; the remade 24 hours are the published ones', async () => {
  const all = many(), r = await run(all); assert.equal(r.code, 0, r.text);
  for (const L of r.J) for (const s of ['top', 'bottom', 'zeros', 'middle']) for (const i of L[s]) assert.equal(i.verdict, 'confirmed', `${L.fig} ${L.k} ${s}: ${i.verdict} ${i.why}`);
  assert.equal(at(r, 'feeApr', '30d').top.length, 10); assert.match(r.text, /feeApr 30d: 40 pools ranked; top 10: 10 \/ 0 \/ 0 \/ 0; bottom 10: 10 \/ 0 \/ 0 \/ 0/);
  for (const v of r.views) { const a = v.w['24h'], b = all.find((x) => x.p.id === v.p.id).p.w['24h']; assert.ok(Math.abs(a.lpFeesUsd / a.days / (b.lpFeesUsd / b.days) - 1) < 0.01, `${a.lpFeesUsd / a.days / b.lpFeesUsd}`); }
  // a burst in the hour before the window: a figure published before 26 Dec 2026 has that hour in it (25 hours), the remake has not
  const x = make(1), usd = x.vol * 0.00225, h = x.series.h, i = h.findIndex((q) => q.t >= T - DAY - H); for (let j = i + 1; j < h.length; j++) h[j] = { ...h[j], fg1: h[j].fg1 + (BigInt(Math.round(usd)) * 10n ** 18n << 128n) / L0 };
  x.d.set(D0 - DAY, x.d.get(D0 - DAY).map((q, j) => (j === 0 || j === 2 || j === 4 || j === 6 ? q * 2 : q)));
  x.p.w['24h'].lpFeesUsd = usd * 2; x.p.w['24h'].days = 25 / 24; const w = remake(data([x]), LIBS).out.get(x.p.id).w['24h'].now;
  assert.ok(Math.abs(w.lpFeesUsd / usd - 1) < 0.05 && w.days === 1, `${w.lpFeesUsd / usd}`);
});

test('a chain read minutes after the first is remade to its own row of the pass, not to the hour before (planted fault: by the pass\'s one moment)', () => {
  // the live record carries Ethereum's moment; this pool's chain was read 8 minutes later, and its swaps jumped in the last hour
  const x = make(1), late = T + 8 * 60e3, h = x.series.h, last = h.at(-1), jump = (BigInt(Math.round(5 * x.vol * 0.00225)) * 10n ** 18n << 128n) / L0;
  x.p.chain = 'base'; h.push({ ...last, t: late, block: last.block + 40, fg1: last.fg1 + jump }); h.splice(h.indexOf(last), 1);
  const D = data([x]), of = (chains) => remake({ ...D, live: { ...D.live, chains } }, LIBS).out.get(x.p.id);
  assert.equal(of([{ id: 'ethereum', gasUsd: GAS, block: 1 }, { id: 'base', gasUsd: GAS, block: last.block + 40 }]).now, late);
  assert.equal(of([{ id: 'base', gasUsd: GAS }]).now, T - H, 'the fault: without the chain\'s own block it ends an hour early');
  // a store from a later pass: its rows are past the chain's block and stay out
  h.push({ ...h.at(-1), t: late + H, block: last.block + 400 });
  assert.equal(of([{ id: 'base', gasUsd: GAS, block: last.block + 40 }]).now, late);
});

test('the pools whose last day of swaps the pass could not read are counted, with what the outside volumes say of them; never named', async () => {
  const all = many(); for (const x of all) x.p.checks.push({ id: 'swaps-read', ok: true });
  const r0 = await run(all); assert.match(r0.text, /the last 24 hours' swaps unread in the pass: 0 of 40 pools$/m);
  for (const i of [3, 4, 5]) all[i].p.checks.at(-1).ok = null; all[4].vol *= 3; for (const c of all[4].p.checks) if (/aggregator/.test(c.id)) c.ok = null; all[5].p.stale = T - H; // an unread one that agrees, one DexScreener contradicts, one carried from an older pass
  const r = await run(all); assert.match(r.text, /the last 24 hours' swaps unread in the pass: 2 of 40 pools \(ethereum v3 2\); their 24h fees against the outside volumes: 1 agree, 1 contradicted, 0 without one$/m);
});

test('planted: a 30-day fee APR 29 times too high is called wrong in the top 10%', () => {
  const v = views(many()), bad = v[3], w = bad.w['30d'];
  for (const f of ['lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'feeApr', 'aggApr']) w[f] *= 29; w.net = w.feeApr - w.lvr - w.swapCost - w.gas;
  const b = Object.assign(viewOf({ ...bad.p, w: bad.w }, { ...bad.r, w: {} }, bad.X, CONFIG), { usdHist: bad.usdHist, marketAt: bad.marketAt }), J = judgeAll([...v.filter((x) => x !== bad), b]);
  for (const fig of ['feeApr', 'aggApr', 'net']) { const e = J.find((x) => x.fig === fig && x.k === '30d').top.find((i) => i.v === b); assert.ok(e, fig); assert.equal(e.verdict, 'wrong', `${fig} ${e.why}`); assert.match(e.why, /our own settled swap days|contradicted/); }
  // contradicted from outside alone, too (the days from the counters)
  b.memo = {}; w.feeSrc = { s: 5, x: 25 }; b.R['days-30d'] = { ok: null }; assert.equal(judge(b, 'feeApr', '30d', 'top').verdict, 'wrong');
});

test('cents on a dead pool: two figures under a dollar a day are the same whatever their ratio; a dollar more and they are not', () => {
  for (const [vol, seen, want] of [[60, 80, 'confirmed'], [60, 400, 'confirmed'], [60, 1000, 'wrong'], [1000, 60, 'wrong']]) { // LP fee 0.225%: $1 of fees = $444 traded
    const v = views([...many(12), make(99, { vol, swaps: 2 })]), x = v.at(-1);
    for (const c of x.p.checks) if (/aggregator/.test(c.id)) c.ok = false;
    x.X.ds = { ...x.X.ds, volumeUsd24h: seen }; x.X.hour = { gt24: seen }; x.memo = {};
    for (const fig of ['fees', 'vol']) assert.equal(judge(x, fig, '24h', 'middle').verdict === 'wrong' ? 'wrong' : 'confirmed', want, `${fig}: ${vol} against ${seen}: ${judge(x, fig, '24h', 'middle').why}`);
  }
});

test('before and after: the published window 29 times too high is wrong, the new code\'s is not', async () => {
  const all = many(), w = all[3].p.w['30d']; for (const f of ['lpFeesUsd', 'volUsd', 'protocolFeesUsd', 'feeApr', 'aggApr']) w[f] *= 29; w.net = w.feeApr - w.lvr - w.swapCost - w.gas; w.feeSrc = { s: 14, x: 16 };
  const r = await run(all); assert.match(r.text, /\nfeeApr 30d: top 1 \/ 0 -> 0 \/ 0; bottom 0 \/ 0 -> 0 \/ 0; middle 0 \/ 0 -> 0 \/ 0; ranked 40 -> 40; 9 of 10/);
});

test('planted: a missing value turned into a 0 is caught in the bottom 10%; a read 0 is confirmed', () => {
  const v = views(many()), z = v[20], w = z.w['7d']; w.lpFeesUsd = 0; w.feeApr = 0; w.aggApr = 0; z.memo = {};
  let L = judgeAll(v).find((x) => x.fig === 'fees' && x.k === '7d'), e = [...L.bottom, ...L.zeros].find((i) => i.v === z);
  assert.ok(e); assert.equal(e.verdict, 'wrong'); assert.match(e.why, /a 0 while/);
  // no rows, no source: not fine either
  z.memo = {}; z.r = { ...z.r, series: null }; z.R['gt-7d'] = { ok: null }; w.feeSrc = null; z.p.checks = [];
  e = judge(z, 'fees', '7d', 'bottom'); assert.equal(e.verdict, 'unconfirmed'); assert.ok(!FINE.has(e.verdict));
  // a pool nobody traded: the counters stood still
  const q = make(50); q.vol = 0; for (const r of q.series.h.concat(q.series.d)) r.fg1 = 5n; for (const x of q.h.y) x[1] = 0; for (const x of q.h.yv) x[0] = 0; q.g.days.clear(); for (const k of q.d.keys()) q.d.set(k, [0, 1, 0, 0, 0, 0, 0]);
  for (const x of Object.values(q.p.w)) Object.assign(x, { lpFeesUsd: 0, volUsd: 0, feeApr: 0, aggApr: 0, net: -x.lvr - x.swapCost - x.gas }); q.p.checks = [];
  const [Q] = views([q]); assert.equal(Q.w['7d'].lpFeesUsd, 0); assert.equal(judge(Q, 'fees', '7d', 'bottom').verdict, 'confirmed');
});

test('planted: an entry with nothing to check it against is never fine, whatever would explain it', async () => {
  const all = many(), x = all[39]; x.g.days.clear(); x.p.checks = []; x.p.createdAt = T; for (const w of Object.values(x.p.w)) w.feeSrc = { s: 0, x: w.days }; x.d.clear(); for (const y of x.h.y) y[2] = 'e';
  x.p.w['24h'].burst = { oneTrader: 0.9 }; // a driver, but nothing confirms the figure
  const ds = net(all), r = await main({ env: { APR_PART: 'ends' }, now: T + 6 * H, getJson: async (u) => { if (u.includes('gecko')) throw new Error('HTTP 404'); return ds(u); }, pause: async () => {}, out: () => {}, gtMs: 0, data: data(all) });
  for (const k of ['24h', '7d']) { const e = at(r, 'fees', k).top.find((i) => i.v.p.id === x.p.id); assert.equal(e.verdict, 'unconfirmed', `${k} ${e.why}`); }
  const e = at(r, 'fees', '24h').top.find((i) => i.v.p.id === x.p.id); assert.ok(e.drivers.length); assert.ok(!FINE.has(e.verdict));
  assert.match(r.lines.join('\n'), /fees 24h: 40 pools ranked; top 10: 9 \/ 0 \/ 0 \/ 1;.*not fine: top 10%/);
  // a stale pool and a pool that could not be made again are not fine either
  const v = views(many()); v[0].p.stale = T - H; v[1].remade = false; assert.equal(judge(v[0], 'fees', '7d', 'bottom').verdict, 'unconfirmed'); assert.equal(judge(v[1], 'fees', '7d', 'bottom').verdict, 'unconfirmed');
});

test('a pool on the owner\'s lists is never named, no address, no ticket, fee and net APR as bands', async () => {
  const all = many(40, (n) => (n === 40 ? { sym: 'SECRETA' } : n === 1 ? { sym: 'SECRETB' } : {})); all[39].p.watch = 1;
  const r = await run(all, { sensitive: [all[0].p.id] }); assert.match(r.text, /AAA39\/USDC 0\.3% ethereum v3 /); assert.doesNotMatch(r.text, /SECRET|0x[0-9a-f]{8}|2,?000\b(?!%)/i);
  const off = await run(many(), { watchRead: false }); assert.doesNotMatch(off.text, /AAA/);
  assert.equal(band(29), 'over 1,000%'); assert.equal(band(-0.05), '-10% to 0%'); assert.equal(band(0.05), '0% to 10%'); assert.equal(band(-20), 'below -1,000%');
});

test('drivers and inputs: capital that left, the volatility input, points lost to checks not run, a tiny base', () => {
  const v = views(many(), 'map'), a = v[39]; a.r = { ...a.r, cur: { ...a.r.cur, L: L0 / 5n } }; a.memo = {};
  const e = judge(a, 'feeApr', '7d', 'top'); assert.equal(e.verdict, 'explained'); assert.match(e.why, /capital left/);
  // the position's own figure does not rest on today's capital: nothing to explain
  const o2 = views(many())[39]; o2.r = { ...o2.r, cur: { ...o2.r.cur, L: L0 / 5n } }; assert.equal(judge(o2, 'feeApr', '7d', 'top').verdict, 'confirmed');
  const b = v[0]; b.w['30d'] = { ...b.w['30d'], sigma: 0.2 }; const w = b.w['30d']; // costs made from a volatility 4 times the price's own
  w.range = Math.round(0.2 * Math.sqrt(14) * 100) / 100; const N = (365 * 0.04) / w.range ** 2; w.lvr = ((365 * 0.04) / 8) * conc(w.range); w.swapCost = N * 0.5 * 0.0035; w.gas = (N * GAS) / TICKET; w.net = w.feeApr - w.lvr - w.swapCost - w.gas;
  const s = judge(b, 'net', '30d', 'bottom'); assert.equal(s.verdict, 'wrong', s.why); assert.match(s.why, /volatility input above/);
  const g = v[5]; g.w['7d'].gem = { total: 20, why: { dn: ['a', 'b'] } }; g.gem['7d'] = 20; assert.match(judge(g, 'gem', '7d', 'bottom', { cut: 25 }).why, /did not run/); assert.equal(judge(g, 'gem', '7d', 'bottom', { cut: 45 }).verdict, 'explained');
  // pool value: a map with nothing on it is an empty pool only when nobody outside counts more
  const o = v[7]; Object.assign(o.p, { v: 4, tvlUsd: null, mapUsd: 0 }); o.memo = {}; o.R['tvl-ds'] = { ok: false, ratio: 0 }; assert.equal(judge(o, 'tvl', 'now', 'bottom').verdict, 'wrong');
  o.memo = {}; o.R['tvl-ds'] = { ok: null }; o.R['tvl-llama'] = { ok: null }; assert.equal(judge(o, 'tvl', 'now', 'bottom').verdict, 'unconfirmed'); o.memo = {}; o.r = { ...o.r, cur: { ...o.r.cur, L: 0n } }; assert.deepEqual([judge(o, 'tvl', 'now', 'bottom').verdict, judge(o, 'tvl', 'now', 'bottom').why], ['explained', 'an empty pool']);
  o.memo = {}; o.p.hooks = addr(77); assert.equal(judge(o, 'tvl', 'now', 'bottom').verdict, 'unconfirmed');
  // one outside source that agrees against two that do not confirms nothing
  const u = v[8]; u.memo = {}; u.p.v = 4; u.p.aggUsd = u.p.tvlUsd; u.R['tvl-ds'] = { ok: false, ratio: 2 }; u.R['tvl-llama'] = { ok: false, ratio: 2 }; assert.equal(judge(u, 'tvl', 'now', 'top').verdict, 'unconfirmed');
  const t = v[38]; t.w['7d'].inRangeUsd = 5000; assert.ok(judge(t, 'feeApr', '7d', 'top').drivers.includes('tiny capital in range'));
  assert.ok(reportEnds(v, { say: () => {}, name: () => 'a pool' }).length === 17);
});

test('the position\'s own fee APR: its ends confirmed by a second read; a share 8 times too high, or one above the pool\'s own fees, is called wrong (planted)', async () => {
  const all = many(), v = views(all), bad = v[39], w = bad.w['30d'];
  assert.ok(w.feeApr > 0 && w.metUsd > 0 && w.inShare > 0.9 && w.feeAprMap > 0); assert.equal(judge(bad, 'feeApr', '30d', 'top').verdict, 'confirmed');
  w.feeApr *= 8; w.net = w.feeApr - w.lvr - w.swapCost - w.gas; bad.memo = {}; const e = judge(bad, 'feeApr', '30d', 'top'); assert.equal(e.verdict, 'wrong'); assert.match(e.why, /counters paid/);
  const q = { ...v[38].p, w: { ...v[38].w, '7d': { ...v[38].w['7d'], feeApr: ((365 * v[38].w['7d'].lpFeesUsd) / 7 / TICKET) * 1.1 } } }; assert.equal(viewOf(q, { ...v[38].r, w: {} }, v[38].X, CONFIG).R['fee-own'].ok, false);
  // counters nothing else confirms are said to be unconfirmed
  const u = v[37]; u.memo = {}; u.p.checks = u.p.checks.filter((c) => c.id !== 'fee-identity'); u.r = { ...u.r, newDays: new Map() }; assert.equal(judge(u, 'feeApr', '7d', 'top').verdict, 'unconfirmed');
  // the before and after, against made-up replays of the same windows: one that agrees, one half of it
  const bt = (f) => ({ v: 1, t: T, ticket: TICKET, pools: Object.fromEntries(all.slice(0, 8).map((x, i) => { const m = v[i].w['7d']; return [x.p.id, { '7d': { days: 7, range: m.range, feesUsd: ((v[i].w['7d'].feeApr * TICKET * 7) / 365) * f, series: { t: [T - 7 * DAY, T] }, tir: 1, share: 0.1 } }]; })) });
  const r = await run(all, { backtest: bt(1) }); assert.equal(r.code, 0, r.text); assert.match(r.text, /H\. THE FEE APR BY TODAY'S MAP/); assert.match(r.text, /7d: own \/ replay (1\.0\d|0\.9\d) .*within 5% 8, within 10% 8 of 8/);
  const half = await run(all, { backtest: bt(0.5) }); assert.match(half.text, /7d: own \/ replay (2\.0\d|1\.9\d) .*within 5% 0/);
  assert.doesNotMatch(r.text, /0x[0-9a-f]{8}|2,?000\b(?!%)/i);
});
