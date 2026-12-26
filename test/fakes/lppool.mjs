// A made-up pool traded swap by swap (MOCKUP · MADE-UP NUMBERS), for the tests of the fee APR (test/ownfees.test.mjs): the price
// follows path(t), each swap meets the liquidity L(t, tick) and pays the fee, and the pool books what a v3 pool books (fee growth
// per unit of liquidity). Out come the rows the scanner would have stored, each settled day's fees from the swaps, the day's
// replay, today's map; and `truth`: the same swaps replayed with a position of the ticket re-centred on every exit
// (lib/backtest.mjs simulate, the engine real positions agreed with within 2%), which never sees a counter or a map.
import { HOUR, DAY, merge, emptySeries } from '../../lib/snapshots.mjs';
import { prepare, simulate } from '../../lib/backtest.mjs';

export const NOW = Date.UTC(2026, 11, 14, 9), Q96 = 2 ** 96, FEE = 3000, D = 6, CREATED = NOW - 33 * DAY;
const day0 = (t) => Math.floor(t / DAY) * DAY, LN = Math.log(1.0001);
export const rand = (seed) => { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; };
// a price that wanders inside ±band (log) of centre(t): a sum of three slow waves and a little noise, always the same
export const wander = (band, centre = () => 0) => (t, u = 0) => centre(t) + band * (0.55 * Math.sin(t / 2.7e6) + 0.3 * Math.sin(t / 9.1e6 + 1) + 0.15 * (2 * u - 1));

// L(t, tick) → liquidity in units of 1e9; donate: { '<days back>': USD paid to the LPs at noon by no swap }; skip(t): the rows not read
export function makePool({ days = 33, path = wander(0.01), L = () => 1000, everyMin = 5, donate = {}, seed = 7, rowMin = 5 } = {}) {
  const from = day0(NOW) - days * DAY, r = rand(seed), swaps = [], rows = [], exact = new Map(), exactVol = new Map(), oneOff = new Map(), volumes = new Map(), last = [], feesAt = [];
  let sp = Math.exp(path(from, 0.5) / 2), fg = [0n, 0n], block = 1;
  const tickOf = (s) => Math.floor((2 * Math.log(s)) / LN), big = (x) => BigInt(Math.round(x)), bump = (m, d, i, x) => { const e = m.get(d) || [0, 0]; e[i] += x; m.set(d, e); };
  const row = (t) => rows.push({ t, block, sqrtPriceX96: big(sp * Q96), tick: tickOf(sp), L: big(L(t, tickOf(sp)) * 1e9), fg0: fg[0], fg1: fg[1], parked: 0.3 });
  const start = { t: from, sp, tick: tickOf(sp) };
  for (let t = from; t < NOW; t += everyMin * 60e3) {
    if ((t - from) % HOUR === 0) row(t + rowMin * 1e3); // the scanner's hourly look, before the hour's first swap
    const at = t + 60e3, d = day0(at), l = L(at, tickOf(sp)) * 1e9, to = Math.exp(path(at, r()) / 2);
    if (to === sp) continue;
    const i = to > sp ? 1 : 0, net = i ? l * (to - sp) : l * (1 / to - 1 / sp), inp = net / (1 - FEE / 1e6), lp = inp - net, P = sp * sp;
    fg[i] += (big(lp) << 128n) / big(l);
    sp = to; block += 25;
    const s = { v: 3, dex: 'uniswap', in: i, amountIn: big(inp), sqrtPriceX96: big(sp * Q96), tick: tickOf(sp), liquidity: big(l), t: at, block, logIndex: 1 };
    swaps.push(s); bump(exact, d, i, lp); bump(exactVol, d, i, inp);
    volumes.set(d, (volumes.get(d) || 0) + (i ? inp : inp * P) / 10 ** D);
    if (at >= NOW - DAY) last.push({ t: at, raw: i ? [0, lp] : [lp, 0], vol: i ? [0, inp] : [inp, 0] });
    const gift = donate[Math.round((d - day0(NOW)) / DAY)];
    if (gift && t - d === 12 * HOUR) { const x = gift * 10 ** D; fg[1] += (big(x) << 128n) / big(l); bump(exact, d, 1, x); bump(oneOff, d, 1, x); if (at >= NOW - DAY) last.push({ t: at, raw: [0, x], vol: [0, 0], one: 1 }); }
  }
  row(NOW);
  for (const m of [exact, exactVol, oneOff, volumes]) for (const d of [...m.keys()]) if (d + DAY > NOW) m.delete(d);
  const cur = { ...rows.at(-1) }, seg = [];
  for (let k = -20000; k < 20000; k += 10) seg.push({ lo: k, hi: k + 10, L: big(L(NOW, k) * 1e9) });
  const hourly = []; let j = 0, q = start.sp; for (let t = from; t <= NOW; t += HOUR) { while (j < swaps.length && swaps[j].t <= t) q = Number(swaps[j++].sqrtPriceX96) / Q96; hourly.push({ t, px: q * q }); }
  const prep = prepare(swaps, { meta: { fee: FEE, feeProtocol: 0, dex: 'uniswap' }, d0: D, d1: D, ref: 1 });
  // a position of `ticket` over ±r from t0 to now, re-centred on every exit; no gas, no swap cost → its fees as a yearly rate
  const truth = (span, r0, ticket, trigger = 'exit') => {
    const t0 = NOW - span, near = hourly.filter((x) => x.t <= t0).at(-1), at = swaps.filter((s) => s.t <= t0).at(-1), sp0 = at ? Number(at.sqrtPriceX96) / Q96 : Math.sqrt(near.px);
    const o = simulate(prep, { start: { t: t0, sp: sp0, tick: tickOf(sp0) }, end: { t: NOW }, d0: D, d1: D, ref: 1, refUsd: 1, ticket, gasUsd: 0, swapRate: 0, spacing: 1, points: 2 }, { id: 'x', sleeves: [{ w: 1, r: r0 }], trigger });
    return { apr: (o.feesUsd * 365 * DAY) / span / ticket, tir: o.tir, share: o.share, fees: o.feesUsd };
  };
  return { cur: { ...cur, segments: seg }, rows, series: merge(emptySeries(), rows, { now: NOW }), exact, exactVol, oneOff, volumes, replay: { from: NOW - DAY, to: NOW, swaps: last }, usdHist: [hourly, hourly.map((x) => ({ t: x.t, px: 1 }))], swaps, truth };
}
