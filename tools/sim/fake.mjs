// A made-up little market for the tests: a few pools on a random walk with known fees. Never real data.
import { rnd } from './policies.mjs';
import { WETH, USDC, ZERO } from './coins.mjs';
import { build } from './dataset.mjs';

export const COIN = '0x' + '11'.repeat(20), CAKE = '0x' + '22'.repeat(20);
const hex = (x) => BigInt(Math.round(x)).toString(16);
const gauss = (...s) => Math.sqrt(-2 * Math.log(1 - rnd(...s, 'a'))) * Math.cos(2 * Math.PI * rnd(...s, 'b'));
const Q96 = 2n ** 96n, big = (x, bits) => { const m = Math.floor(Math.log2(x)); const f = BigInt(Math.floor((x / 2 ** m) * 2 ** 52)); const e = m - 52 + bits; return e >= 0 ? f << BigInt(e) : f >> BigInt(-e); };

export function fakeRaw({ T = 24 * 20, t0 = Date.UTC(2026, 6, 1) / 1000, sigma = 0.006, L = 1e18, dieAt = null, missing = [], wrap = false, farm = null, extra = {} } = {}) {
  const chain = 'ethereum', hours = Array.from({ length: T }, (_, i) => t0 + i * 3600);
  const met = hours.filter((_, h) => h >= 24 && h % 4 === 0);
  const follow = [
    { id: '0x' + 'a1'.repeat(20), v: 3, dex: 'uniswap', t0: USDC[chain], t1: WETH[chain], fee: 500, spacing: 10, hooks: ZERO, met },
    { id: '0x' + 'b2'.repeat(20), v: 3, dex: 'uniswap', t0: USDC[chain], t1: WETH[chain], fee: 3000, spacing: 60, hooks: ZERO, met },
    { id: '0x' + 'c3'.repeat(20), v: 3, dex: 'uniswap', t0: COIN, t1: WETH[chain], fee: 3000, spacing: 60, hooks: ZERO, met: dieAt == null ? met : met.filter((t) => t < t0 + dieAt * 3600) },
  ];
  // farm: { change: hour, end: hour, again: hour }: pool 1 pays CAKE, at a third of the rate from `change`, nothing from `end` to `again`
  if (farm) follow.push({ id: '0x' + 'e5'.repeat(20), v: 3, dex: 'pancakeswap', t0: CAKE, t1: WETH[chain], fee: 2500, spacing: 50, hooks: ZERO, met });
  const tokens = { [CAKE]: { sym: 'Cake', d: 18 }, [USDC[chain]]: { sym: 'USDC', d: 6 }, [WETH[chain]]: { sym: 'WETH', d: 18 }, [COIN]: { sym: 'COIN', d: 18 } };
  const states = hours.map(() => ({})), llama = { [CAKE]: [], [COIN]: [], [WETH[chain]]: [] };
  let eth = 2500, coin = 5, cake = 2; const fg = follow.map(() => [wrap ? (1n << 256n) - (1n << 100n) : 12345n, wrap ? (1n << 256n) - 7n : 999n]); const lastS = follow.map(() => null);
  for (let h = 0; h < T; h++) {
    if (h) { eth *= Math.exp(sigma * gauss('eth', h)); coin *= Math.exp(1.5 * sigma * gauss('coin', h)); }
    if (dieAt != null && h >= dieAt) coin *= 0.5;
    if (h) cake *= Math.exp(sigma * gauss('cake', h));
    follow.forEach((p, i) => {
      const P = p.t0 === COIN ? coin / eth : p.t0 === CAKE ? cake / eth : (1 / eth) * 10 ** (18 - 6), s = Math.sqrt(P), Lh = p.t0 === CAKE ? L * 1000 : p.t0 === COIN ? (dieAt != null && h >= dieAt ? 0 : L * 1000) : L;
      if (lastS[i] != null) { const v = 6 * Math.abs(s - lastS[i]) + s * 1e-4; fg[i][1] = (fg[i][1] + big((v * p.fee) / 1e6, 128)) & ((1n << 256n) - 1n); fg[i][0] = (fg[i][0] + big(((v / (s * s)) * p.fee) / 1e6, 128)) & ((1n << 256n) - 1n); }
      lastS[i] = s;
      const row = [((big(s, 96))).toString(16), Math.floor(Math.log(P) / Math.log(1.0001)), hex(Lh), fg[i][0].toString(16), fg[i][1].toString(16), 0, null];
      if (!missing.includes(h)) states[h][p.id] = row;
    });
    llama[COIN].push([hours[h], coin]); llama[CAKE].push([hours[h], cake]); llama[WETH[chain]].push([hours[h], eth]);
  }
  let fh = null;
  if (farm) { // the contract's own rows: the counter moves only up to its last trade, up to 20 minutes before the hour
    const id = follow[1].id, st = (h) => L * (0.3 + 0.2 * Math.sin(h / 9)), rate = (h) => (h >= farm.change ? 0.01 : 0.03), P = (h) => (h < farm.end ? { start: hours[0] - 1, end: hours[farm.end] } : h >= farm.again ? { start: hours[farm.again], end: hours[T - 1] + 1e6 } : { start: hours[0] - 1, end: hours[farm.end] }); let g = 0;
    const over = (x, y, u, v) => Math.max(0, Math.min(y, v) - Math.max(x, u)), live = (x, y) => over(x, y, 0, hours[farm.end]) + over(x, y, hours[farm.again] ?? Infinity, Infinity); let at = hours[0], Lm = st(0);
    fh = hours.map((t, h) => { const lag = (h % 3) * 600, to = h ? t - lag : t; if (h) { const r0 = rate(h - 1); g += (r0 * live(at, to)) / Lm; Lm = st(h); at = to; } return { ts: t, all: 100, cps: rate(h) * 2, ...P(h), p: { [id]: [50, Lm, (g > 0 ? big(g * 1e18, 128) : 0n).toString(16), at] } }; });
  }
  const days = {}, births = Object.fromEntries([COIN, ...follow.map((p) => p.id)].map((x) => [x, t0 - 365 * 86400]));
  for (let h = 0; h < T; h += 24) days[hours[h]] = { bal: Object.fromEntries(follow.map((p) => [p.id, p.t0 === COIN || p.t0 === CAKE ? [1e24, 1e21] : [2e12, 1e21]])), sup: { [CAKE]: 1e26, [COIN]: 1e26, [USDC[chain]]: 1e16, [WETH[chain]]: 1e24 } };
  return { chain, hours, states, follow, tokens, gas: Object.fromEntries(hours.map((t) => [t, [1e9, 1e8]])), l1: [], daily: { days }, births, llama, ...(fh ? { farm: { cake: CAKE, pools: { [follow[1].id]: { pid: 47, lm: '0x' } }, hours: fh } } : {}), ...extra };
}
export const fakeData = (o) => { const raw = fakeRaw(o); return { raw, D: build(raw) }; };
export { Q96 };
