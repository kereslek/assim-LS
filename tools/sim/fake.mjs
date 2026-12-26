// A made-up little market for the tests: a few pools on a random walk with known fees. Never real data.
import { rnd } from './policies.mjs';
import { WETH, USDC, ZERO } from './coins.mjs';
import { build } from './dataset.mjs';

export const COIN = '0x' + '11'.repeat(20);
const hex = (x) => BigInt(Math.round(x)).toString(16);
const gauss = (...s) => Math.sqrt(-2 * Math.log(1 - rnd(...s, 'a'))) * Math.cos(2 * Math.PI * rnd(...s, 'b'));
const Q96 = 2n ** 96n, big = (x, bits) => { const m = Math.floor(Math.log2(x)); const f = BigInt(Math.floor((x / 2 ** m) * 2 ** 52)); const e = m - 52 + bits; return e >= 0 ? f << BigInt(e) : f >> BigInt(-e); };

export function fakeRaw({ T = 24 * 20, t0 = Date.UTC(2026, 6, 1) / 1000, sigma = 0.006, L = 1e18, dieAt = null, missing = [], wrap = false, extra = {} } = {}) {
  const chain = 'ethereum', hours = Array.from({ length: T }, (_, i) => t0 + i * 3600);
  const met = hours.filter((_, h) => h >= 24 && h % 4 === 0);
  const follow = [
    { id: '0x' + 'a1'.repeat(20), v: 3, dex: 'uniswap', t0: USDC[chain], t1: WETH[chain], fee: 500, spacing: 10, hooks: ZERO, met },
    { id: '0x' + 'b2'.repeat(20), v: 3, dex: 'uniswap', t0: USDC[chain], t1: WETH[chain], fee: 3000, spacing: 60, hooks: ZERO, met },
    { id: '0x' + 'c3'.repeat(20), v: 3, dex: 'uniswap', t0: COIN, t1: WETH[chain], fee: 3000, spacing: 60, hooks: ZERO, met: dieAt == null ? met : met.filter((t) => t < t0 + dieAt * 3600) },
  ];
  const tokens = { [USDC[chain]]: { sym: 'USDC', d: 6 }, [WETH[chain]]: { sym: 'WETH', d: 18 }, [COIN]: { sym: 'COIN', d: 18 } };
  const states = hours.map(() => ({})), llama = { [COIN]: [], [WETH[chain]]: [] };
  let eth = 2500, coin = 5; const fg = follow.map(() => [wrap ? (1n << 256n) - (1n << 100n) : 12345n, wrap ? (1n << 256n) - 7n : 999n]); const lastS = follow.map(() => null);
  for (let h = 0; h < T; h++) {
    if (h) { eth *= Math.exp(sigma * gauss('eth', h)); coin *= Math.exp(1.5 * sigma * gauss('coin', h)); }
    if (dieAt != null && h >= dieAt) coin *= 0.5;
    follow.forEach((p, i) => {
      const P = p.t0 === COIN ? coin / eth : (1 / eth) * 10 ** (18 - 6), s = Math.sqrt(P), Lh = p.t0 === COIN ? (dieAt != null && h >= dieAt ? 0 : L * 1000) : L;
      if (lastS[i] != null) { const v = 6 * Math.abs(s - lastS[i]) + s * 1e-4; fg[i][1] = (fg[i][1] + big((v * p.fee) / 1e6, 128)) & ((1n << 256n) - 1n); fg[i][0] = (fg[i][0] + big(((v / (s * s)) * p.fee) / 1e6, 128)) & ((1n << 256n) - 1n); }
      lastS[i] = s;
      const row = [((big(s, 96))).toString(16), Math.floor(Math.log(P) / Math.log(1.0001)), hex(Lh), fg[i][0].toString(16), fg[i][1].toString(16), 0, null];
      if (!missing.includes(h)) states[h][p.id] = row;
    });
    llama[COIN].push([hours[h], coin]); llama[WETH[chain]].push([hours[h], eth]);
  }
  const days = {}, age = { 365: Object.fromEntries([COIN, ...follow.map((p) => p.id)].map((x) => [x, 1])) };
  for (let h = 0; h < T; h += 24) days[hours[h]] = { bal: Object.fromEntries(follow.map((p) => [p.id, p.t0 === COIN ? [1e24, 1e21] : [2e12, 1e21]])), sup: { [COIN]: 1e26, [USDC[chain]]: 1e16, [WETH[chain]]: 1e24 } };
  return { chain, hours, states, follow, tokens, gas: Object.fromEntries(hours.map((t) => [t, [1e9, 1e8]])), l1: [], daily: { days, age }, llama, ...extra };
}
export const fakeData = (o) => { const raw = fakeRaw(o); return { raw, D: build(raw) }; };
export { Q96 };
