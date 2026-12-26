// node tools/sim/check.mjs ticks|replay|quotes --data DIR --chain C [--to HOURS]: the engine against the chain (validate.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { PILOT, WARMUP_DAYS, DAY, HOUR } from './period.mjs';
import { makeClock } from './clock.mjs';
import { loadData } from './dataset.mjs';
import { indexPairs, quotePool } from './engine.mjs';
import { ticksCheck, boundsCheck, daySwaps, replayPair, quotesCheck, quant } from './validate.mjs';
import { netStats } from './net.mjs';
import { rnd } from './policies.mjs';

const what = process.argv[2], arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const dir = path.resolve(arg('data', 'sim-data')), chain = arg('chain', 'ethereum'), from = PILOT.from - WARMUP_DAYS * DAY, to = arg('to') ? from + Number(arg('to')) * HOUR : PILOT.to;
const D = indexPairs(loadData(dir, chain, { from: arg('from') ? Date.parse(arg('from')) / 1000 : from, to: arg('until') ? Date.parse(arg('until')) / 1000 : to, tag: arg('tag') }, { ladder: !process.argv.includes('--no-ladder') })), raw = D.raw, clock = makeClock(JSON.parse(fs.readFileSync(path.join(dir, 'eth-midnights.json'), 'utf8')));
const pct = (x) => (x == null ? '—' : (100 * x).toFixed(1) + '%'), save = (o) => { const f = arg('out') || path.join(dir, '..', 'results', `check-${what}-${chain}.json`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o)); };
var line = (name, e) => `${name}: ${e.length} cases, median error ${pct(quant(e.map(Math.abs), 0.5))}, nine in ten within ${pct(quant(e.map(Math.abs), 0.9))}, middle ${pct(quant(e, 0.5))}`;

if (what === 'ticks') {
  const days = (arg('days') || '2,6,10,14,18,22,26,32,37,42,47,52,57').split(',').map(Number).filter((d) => d * 24 + 24 < D.T), rows = [];
  for (const d of days) { const r = await ticksCheck(D, raw, clock, d * 24); rows.push(...r.map((x) => ({ d, ...x }))); console.log(`day ${d}: ${r.length} real ranges`); }
  save(rows); report(rows.filter((x) => !D.zones || x.zoned > 0.9));
}
if (what === 'ticks-again') report(JSON.parse(fs.readFileSync(path.join(dir, '..', 'results', `check-ticks-${chain}.json`), 'utf8')).map((x) => ({ ...x, zoned: D.zones.subarray(x.pool * D.T + x.h0 + 1, x.pool * D.T + x.h0 + 25).reduce((a, z) => a + z, 0) / 24 })).filter((x) => x.zoned > 0.9)); // from the saved answers
function report(rows) { // the ranges whose zones were read: a wallet can only hold those
  const sum = (a, k) => a.reduce((s, x) => s + x[k], 0), usd = (x) => x.exact * x.perK; // a $1,000 range's fees that day
  console.log(`${rows.length} ranges in ${new Set(rows.map((x) => x.pool)).size} pools; ${rows.filter((x) => x.exact > 0).length} earned something`);
  for (const m of [...(D.zones ? ['zones'] : []), 'bridge', 'ends']) {
    const ok = rows.filter((x) => usd(x) > 0.01);
    console.log(m, line('all', ok.map((x) => x[m] / x.exact - 1)), `; all of $1,000 each: ${pct(ok.reduce((s, x) => s + x[m] * x.perK, 0) / ok.reduce((s, x) => s + usd(x), 0) - 1)}`);
    for (const [a, b] of [[0, 0.005], [0.005, 0.015], [0.015, 0.04], [0.04, 0.12], [0.12, 9]]) { const g = ok.filter((x) => x.half >= a && x.half < b); if (g.length) console.log('  ', line(`half-width ${pct(a)}-${pct(b)}`, g.map((x) => x[m] / x.exact - 1)), `; sum ${pct(g.reduce((s, x) => s + x[m] * x.perK, 0) / g.reduce((s, x) => s + usd(x), 0) - 1)}`); }
    for (const x of [...ok].sort((a, b) => Math.abs(b[m] - b.exact) * b.perK - Math.abs(a[m] - a.exact) * a.perK).slice(0, 6)) console.log('     worst:', x.name, 'day', x.d, '±' + pct(x.half), 'exact $' + usd(x).toFixed(2), 'engine $' + (x[m] * x.perK).toFixed(2), 'global counter $' + (x.all * x.perK).toFixed(2));
    const z = rows.filter((x) => x.exact === 0); console.log(`   earned nothing in truth: ${z.length}, the engine gave some ${z.filter((x) => x[m] * x.perK > 0.01).length} times`);
  }
}
if (what === 'replay') {
  const d = Number(arg('day', 20)), hrs = Number(arg('hours', 24)), hA = d * 24, hB = hA + hrs, n = Number(arg('pools', 24));
  const live = D.pools.filter((p) => { for (let h = hA; h <= hB; h++) if (!D.ok[p.i * D.T + h] || !(D.L[p.i * D.T + h] > 0)) return false; return D.seen[p.i * D.T + hA] && p.c0 !== p.c1; });
  const fee = (p) => D.cumFee[p.i * D.T + hB] - D.cumFee[p.i * D.T + hA], pick = [...live].sort((a, b) => rnd('pick', d, a.i) - rnd('pick', d, b.i)).filter((p) => fee(p) > 0).slice(0, n);
  const got = await daySwaps(D, clock, pick, hA, hB, { log: console.log }); if (!got) { console.log('swaps not read'); process.exit(1); }
  const out = [];
  for (const p of pick) for (const usd of [1000, 25_000, 100_000]) for (const r of [0.02, 0.1]) { const x = replayPair(D, p, got.by.get(p.id), got, hA, hB, { r, usd, feeProtocol: raw.states[hA][p.id][5] }); if (x) out.push(x); }
  save(out);
  const ok = out.filter((x) => x.exact > 0.01 * (x.usd / 1000));
  for (const usd of [1000, 25_000, 100_000]) { const g = ok.filter((x) => x.usd === usd); console.log(line(`$${usd}`, g.map((x) => x.est / x.exact - 1)), `; sum ${pct(g.reduce((s, x) => s + x.est, 0) / g.reduce((s, x) => s + x.exact, 0) - 1)}; without dilution ${pct(g.reduce((s, x) => s + x.bare, 0) / g.reduce((s, x) => s + x.exact, 0) - 1)}`); }
  for (const x of ok.sort((a, b) => Math.abs(b.est / b.exact - 1) - Math.abs(a.est / a.exact - 1)).slice(0, 12)) console.log('  ', x.name, '±' + pct(x.r), '$' + x.usd, 'exact', x.exact.toFixed(2), 'engine', x.est.toFixed(2), 'own share', pct(x.share), 'swaps', x.swaps);
}
if (what === 'quotes') {
  const sw = [], hs = [30, 200, 400, 700, 900, 1100, 1300].filter((h) => h < D.T);
  for (const h of hs) for (const p of D.pools.filter((q) => D.ok[q.i * D.T + h] && D.seen[q.i * D.T + h]).sort((a, b) => rnd('q', h, a.i) - rnd('q', h, b.i)).slice(0, 40)) for (const usd of [500, 5000, 50_000]) { const side = rnd('s', h, p.i) < 0.5 ? 0 : 1, c = side ? p.c1 : p.c0, u = D.usd[c * D.T + h]; if (u > 0) sw.push({ p, h, side, raw: (usd / u) * 10 ** (side ? p.d1 : p.d0), usd }); }
  const r = await quotesCheck(D, raw, clock, sw); save(r.map(({ p, ...x }) => ({ pool: p.i, name: p.name, ...x })));
  for (const usd of [500, 5000, 50_000]) { const g = r.filter((x) => x.usd === usd && x.chain > 0 && x.engine > 0); console.log(line(`$${usd} swap, engine's coins out against the quoter`, g.map((x) => x.engine / x.chain - 1)), `; quoter refused ${r.filter((x) => x.usd === usd && x.chain == null).length}`); }
}
if (what === 'bounds') { // every range of the pilot's wallets, against what the ticks prove; writes the factors for the second pass
  const P = JSON.parse(fs.readFileSync(arg('run'), 'utf8')), ps = [];
  for (const w of P.wallets.filter((x) => P.rows.find((r) => r.id === x.id && r.chain === chain))) for (const q of [...w.closed, ...w.open.map((x) => ({ ...x, closed: x.h }))]) if (q.closed > q.opened) ps.push({ w: w.id, id: q.id, p: q.p, lo: q.lo, hi: q.hi, opened: q.opened, closed: q.closed, g0: q.g0, g1: q.g1, feeUsd: q.feeUsd, usd0: q.usd0, fix: q.fix ?? 1 });
  const r = await boundsCheck(D, raw, clock, ps), fix = {}; let over = 0, under = 0, tot = 0;
  for (const x of r) { const f = x.est > x.most * 1.0001 ? x.most / x.est : x.est < x.least * 0.9999 && x.est > 0 ? x.least / x.est : 1, off = f / x.fix; tot += x.fee; if (off < 1) over += x.fee * (1 - off); if (off > 1) under += x.fee * (off - 1); if (f !== 1) (fix[x.w] ||= {})[x.id] = f; }
  save({ rows: r, fix });
  console.log(`${r.length} ranges, ${r.filter((x) => x.loose < 0.05).length} bounded on both sides (nearly) all the time; fees $${tot.toFixed(0)}, above what the ticks allow by $${over.toFixed(0)}, below by $${under.toFixed(0)}; ${Object.values(fix).reduce((s, x) => s + Object.keys(x).length, 0)} ranges corrected in the next pass (the figures are what this pass still had wrong)`);
  const both = r.filter((x) => x.fee > 0); console.log(`room between least and most, as a share of the most: median ${pct(quant(both.map((x) => (x.most - x.least) / Math.max(x.most, 1e-300)), 0.5))}; summed over dollars ${pct(both.reduce((s, x) => s + (x.fee * (x.most - x.least)) / x.est, 0) / both.reduce((s, x) => s + x.fee, 0))}`);
  for (const x of [...r].sort((a, b) => Math.abs(b.fee * (1 - Math.min(b.most, Math.max(b.least, b.est)) / b.est)) - Math.abs(a.fee * (1 - Math.min(a.most, Math.max(a.least, a.est)) / a.est))).slice(0, 8)) console.log('  ', x.w, x.pool, `hours ${x.opened}-${x.closed}`, `booked $${x.fee.toFixed(2)}`, `least ${pct(x.least / x.est)} most ${pct(x.most / x.est)} of it`);
}
if (what === 'ends') { // the best and the worst ranges of the wallets, replayed swap by swap with their own liquidity in the pool (at most the first `cap` hours of each)
  const P = JSON.parse(fs.readFileSync(arg('run'), 'utf8')), ps = [], n = Number(arg('n', 8)), cap = Number(arg('cap', 72));
  for (const w of P.wallets.filter((x) => /^P/.test(x.id) && P.rows.find((r) => r.id === x.id && r.chain === chain))) for (const q of [...w.closed, ...w.open.map((x) => ({ ...x, closed: x.h }))]) if (q.closed - q.opened >= 6 && !q.full) ps.push({ ...q, w: w.id, net: q.feeUsd + q.div });
  const best = [...ps].sort((a, b) => b.feeUsd / b.usd0 / (b.closed - b.opened) - a.feeUsd / a.usd0 / (a.closed - a.opened)).slice(0, n), worst = [...ps].sort((a, b) => a.net - b.net).slice(0, Math.ceil(n / 2)); let ex = 0, es = 0;
  for (const [name, list] of [['best', best], ['worst', worst]].filter((x) => !arg('which') || x[0] === arg('which'))) for (const q of list) {
    const p = D.pools[q.p], hA = q.opened, hB = Math.min(q.closed, hA + cap), got = await daySwaps(D, clock, [p], hA, hB); if (!got) { console.log(name, q.w, p.name, 'swaps not read'); continue; }
    const x = replayPair(D, p, got.by.get(p.id), got, hA, hB, { r: ((q.hi - q.lo) / 2) * Math.log(1.0001), usd: q.usd0, range: [q.lo, q.hi], feeProtocol: raw.states[hA][p.id][5] }); if (!x) { console.log(name, q.w, p.name, 'no replay'); continue; }
    ex += x.exact; es += x.est; console.log(name, q.w, p.name, `hours ${hA}-${hB}`, `$${q.usd0.toFixed(0)}`, `swaps ${x.swaps}`, `exact $${x.exact.toFixed(2)}`, `engine $${x.est.toFixed(2)}`, pct(x.est / x.exact - 1), 'own share', pct(x.share));
  }
  console.log(`all of these: engine against exact ${pct(es / ex - 1)}`);
}
if (what === 'trades') { // every swap the pilot's wallets made, asked of the chain's own quoter at that block
  const P = JSON.parse(fs.readFileSync(arg('run'), 'utf8')), sw = []; if (arg('quotes') && fs.existsSync(arg('quotes'))) D.quoteFix = new Map(Object.entries(JSON.parse(fs.readFileSync(arg('quotes'), 'utf8'))).filter(([k]) => k.startsWith(chain)).map(([k, v]) => [k.slice(chain.length + 1), v]));
  for (const w of P.wallets.filter((x) => P.rows.find((r) => r.id === x.id)?.chain === chain)) for (const t of w.trades) {
    let c = t.a, amt = t.amt; for (const i of t.path) { const p = D.pools[i], side = p.c0 === c ? 0 : 1, rawIn = amt * 10 ** (side === 0 ? p.d0 : p.d1); sw.push({ p, h: t.h, side, raw: rawIn, w: w.id, usd: amt * D.usd[c * D.T + t.h] }); amt = quotePool(D, p, t.h, side, rawIn) / 10 ** (side === 0 ? p.d1 : p.d0); c = side === 0 ? p.c1 : p.c0; }
  }
  const r = await quotesCheck(D, raw, clock, sw), ok = r.filter((x) => x.chain > 0 && x.engine > 0), e = (x) => x.booked / x.chain - 1;
  const old = arg('quotes') && fs.existsSync(arg('quotes')) ? JSON.parse(fs.readFileSync(arg('quotes'), 'utf8')) : {}; for (const x of ok) if (Math.abs(x.engine / x.chain - 1) > 0.0002) old[`${chain}:${x.p.i}:${x.h}:${x.side}`] = [x.raw, x.chain / x.engine]; // for the next pass
  if (arg('quotes')) fs.writeFileSync(arg('quotes'), JSON.stringify(old));
  save(r.map(({ p, ...x }) => ({ pool: p.i, name: p.name, ...x })));
  console.log(line(`${sw.length} swap legs`, ok.map(e)), `; refused ${r.filter((x) => x.chain == null).length}; dollars the engine was too kind by: ${ok.reduce((s, x) => s + e(x) * x.usd, 0).toFixed(2)} of ${ok.reduce((s, x) => s + x.usd, 0).toFixed(0)} swapped`);
  for (const x of ok.sort((a, b) => Math.abs(e(b)) * b.usd - Math.abs(e(a)) * a.usd).slice(0, 10)) console.log('  ', x.w, x.p.name, '$' + x.usd.toFixed(0), pct(e(x)));
}
const ratios = (name, r) => { // engine against truth: the middle, the spread, the sum
  const g = r.filter((x) => x.truth > 0); if (!g.length) { console.log(`${name}: nothing paid`); return; }
  const e = g.map((x) => x.est / x.truth - 1); console.log(`${line(name, e)}; all together ${pct(g.reduce((s, x) => s + x.est, 0) / g.reduce((s, x) => s + x.truth, 0) - 1)}; truth nothing but the engine something: ${r.filter((x) => !(x.truth > 0) && x.est > 0).length} of ${r.filter((x) => !(x.truth > 0)).length}`);
};
if (what === 'stakers-again') { // the saved truths against the engine as it is now
  const { rewardGain } = await import('./farm.mjs'), idx = new Map(D.pools.map((p) => [p.id, p.i])), rows = JSON.parse(fs.readFileSync(path.join(dir, '..', 'results', `check-stakers-${chain}.json`), 'utf8')).filter((x) => idx.has(x.poolId)).map((x) => { const p = idx.get(x.poolId); let est = 0; for (let t = x.h + 1; t <= x.h + 24; t++) est += (rewardGain(D, p, t, { lo: x.lo, hi: x.hi, L: 1e-9 }) / 1e-9) * x.L; return { ...x, p, est }; });
  for (const k of new Set(rows.map((x) => x.kind))) { const g = rows.filter((x) => x.kind === k); ratios(k, g); ratios('in range every hour', g.filter((x) => x.inside === 1)); ratios('in and out', g.filter((x) => x.inside < 1 && x.inside > 0)); for (const [a, b] of [[0, 0.005], [0.005, 0.02], [0.02, 0.1], [0.1, 99]]) ratios(`half-width ${pct(a)}-${pct(b)}`, g.filter((x) => x.half >= a && x.half < b)); for (const x of g.map((y) => ({ ...y, d: y.est - y.truth })).sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 6)) console.log('  worst', x.pool, 'hour', x.h, 'paid', x.truth.toFixed(1), 'engine', x.est.toFixed(1), 'in range', pct(x.inside), '±' + pct(x.half)); }
}
if (what === 'stakers') { // a farm's real stakers over whole past days
  const { stakersCheck } = await import('./farmcheck.mjs'), rows = [];
  for (const d of arg('days', '3,20,40,55').split(',').map(Number)) { const r = await stakersCheck(D, raw, clock, d * 24, { only: arg('only'), cap: Number(arg('cap', 4000)), perGauge: Number(arg('gauge', 60)) }); rows.push(...r); console.log(`day ${d}: ${r.length} ranges staked all day`); save(rows); }
  for (const k of new Set(rows.map((x) => x.kind))) {
    const g = rows.filter((x) => x.kind === k); console.log(`${k}: ${g.length} ranges in ${new Set(g.map((x) => x.p)).size} farms; boosted above 1: ${g.filter((x) => x.boost > 1.0001).length}`);
    ratios('all', g); ratios('in range every hour', g.filter((x) => x.inside === 1)); ratios('in and out', g.filter((x) => x.inside < 1 && x.inside > 0)); ratios('out at every hour', g.filter((x) => x.inside === 0));
    for (const [a, b] of [[0, 0.005], [0.005, 0.02], [0.02, 0.1], [0.1, 99]]) ratios(`half-width ${pct(a)}-${pct(b)}`, g.filter((x) => x.half >= a && x.half < b));
    ratios('over 5% of the stake', g.filter((x) => x.share > 0.05)); const top = new Map(); for (const x of g) top.set(x.pool, (top.get(x.pool) || 0) + 1); for (const [n] of [...top].sort((a, b) => b[1] - a[1]).slice(0, 5)) ratios('  ' + n, g.filter((x) => x.pool === n));
  }
  const F = D.farm, q = []; for (let k = 1; k < F.ok.length; k++) if (F.ok[k] && F.per[k] > 0 && F.paid[k] > 0) { const m = (F.staked[k] + F.staked[k - 1]) / 2; if (m > 0 && Math.abs(F.staked[k] / F.staked[k - 1] - 1) < 0.05) q.push(F.paid[k] / F.per[k] / m - 1); }
  console.log(line('coins handed out ÷ the staked liquidity seen = what the counter says a unit got (hours with a steady stake)', q));
}
if (what === 'claims') {
  const F = await import('./farmcheck.mjs'), claimsCheck = arg('only') === 'aero' ? F.gaugeClaims : F.claimsCheck, rows = [];
  for (const d of arg('days', '10,25,40,55').split(',').map(Number)) { rows.push(...await claimsCheck(D, raw, clock, d * 24, { windows: Number(arg('windows', 24)), log: console.log })); save(rows); }
  const g = rows.filter((x) => x.hours > 0); console.log(`${rows.length} payouts; paid ÷ waiting just before: ${line('', rows.map((x) => x.booked - 1).filter(Number.isFinite))}`); ratios('payouts against the engine', g); ratios('over 6 hours or more', g.filter((x) => x.hours >= 6));
}
console.log(JSON.stringify(netStats.byHost));
