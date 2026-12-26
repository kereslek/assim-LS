// The 100 wallets as a designed experiment, not 100 favourites: each switch takes each of its values about equally often,
// and any two switches are mixed as evenly as a search can make them, so the effect of one switch can be read off the
// average over all the others. Made-up wallets only.
import { rnd } from './policies.mjs';

export const FACTORS = Object.freeze({
  // 70 on established coins
  est: { count: 70, levels: {
    chain: ['ethereum', 'base'], classes: [['major'], ['major', 'est'], ['est'], ['like']], rank: ['net', 'gem', 'fees', 'steady', 'hot'], width: [0.5, 1, 2, 'full'],
    trigger: ['exit', 'exit+12h', 'exit+24h', 'drift50', 'cost'], n: [1, 3], home: ['usdc', 'eth'], better: [1.5, null], compound: [true, false], usd: [1000, 5000, 25_000, 100_000], farm: ['none', 'sell', 'hold'], fine: [true, false] } },
  // 30 on small coins: the same switches, sizes a small pool can take
  small: { count: 30, levels: {
    chain: ['ethereum', 'base'], classes: [['small'], ['small', 'est']], rank: ['net', 'gem', 'fees', 'steady', 'hot'], width: [1, 2, 'full'],
    trigger: ['exit', 'exit+24h', 'cost'], n: [1, 3, 5], home: ['usdc', 'eth'], better: [1.5, null], compound: [true, false], usd: [1000, 5000, 25_000], farm: ['none', 'sell', 'hold'] } },
});
const key = (x) => JSON.stringify(x);
function shuffled(a, ...seed) { const b = [...a]; for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(rnd(...seed, i) * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; } return b; }
// how unevenly pairs of switches are mixed: the sum over pairs of (count - expected)²
export function imbalance(rows, names) {
  let s = 0;
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const m = new Map(), A = new Set(), B = new Set(); for (const r of rows) { const a = key(r[names[i]]), b = key(r[names[j]]); A.add(a); B.add(b); m.set(a + b, (m.get(a + b) || 0) + 1); }
    const e = rows.length / (A.size * B.size); for (const a of A) for (const b of B) s += ((m.get(a + b) || 0) - e) ** 2 / e;
  }
  return s;
}
export function makeGrid({ seed = 7, tries = 4000 } = {}) {
  const out = [];
  for (const [group, { count, levels }] of Object.entries(FACTORS)) {
    const names = Object.keys(levels), rows = Array.from({ length: count }, () => ({ group }));
    for (const n of names) { const col = shuffled(Array.from({ length: count }, (_, i) => levels[n][i % levels[n].length]), seed, group, n); rows.forEach((r, i) => { r[n] = col[i]; }); }
    let cur = imbalance(rows, names);
    for (let t = 0; t < tries; t++) { // swap two wallets' value of one switch when that mixes the pairs better
      const n = names[Math.floor(rnd(seed, group, t, 'n') * names.length)], i = Math.floor(rnd(seed, group, t, 'i') * count), j = Math.floor(rnd(seed, group, t, 'j') * count);
      if (key(rows[i][n]) === key(rows[j][n])) continue;
      [rows[i][n], rows[j][n]] = [rows[j][n], rows[i][n]]; const s = imbalance(rows, names); if (s <= cur) cur = s; else [rows[i][n], rows[j][n]] = [rows[j][n], rows[i][n]];
    }
    out.push(...rows);
  }
  // farms are read on Base only, and ranges under ±1% are for pairs of like coins only: elsewhere the switch says nothing
  return out.map((r, i) => ({ id: `W${String(i + 1).padStart(3, '0')}`, ...r, farm: r.chain === 'base' ? r.farm : 'none', ...(r.fine != null ? { fine: r.fine && r.classes.includes('like') } : {}) }));
}
// 'like': pairs of two like coins that keep the cash coin's price: dollar pairs for a wallet kept in USDC, ETH pairs for one kept
// in ETH (the pilot showed that mixing them hands a dollar wallet an ETH bet it never chose)
export const toPolicy = (g) => ({ classes: g.classes.flatMap((c) => (c === 'like' ? [g.home === 'eth' ? 'peg' : 'stable'] : [c])), rank: g.rank, k: g.width === 'full' ? 1 : g.width, full: g.width === 'full', trigger: g.width === 'full' ? 'none' : g.trigger, n: g.n, home: g.home, better: g.better, compound: g.compound, farm: g.farm ?? 'none', fine: !!g.fine });

// The pilot's ten: chosen before any result was seen, to span the grid (7 on established coins, 3 on small ones).
export const PILOT10 = Object.freeze([
  { id: 'P01', chain: 'ethereum', classes: ['major'], rank: 'net', width: 1, trigger: 'exit', n: 1, home: 'usdc', better: 1.5, compound: true, usd: 25_000, note: 'majors, the scanner\'s range, re-centre on exit' },
  { id: 'P02', chain: 'base', classes: ['major'], rank: 'fees', width: 0.5, trigger: 'exit', n: 1, home: 'usdc', better: 1.5, compound: true, usd: 5000, note: 'majors, tight range, by realised fees' },
  { id: 'P03', chain: 'ethereum', classes: ['major', 'est'], rank: 'gem', width: 1, trigger: 'cost', n: 3, home: 'eth', better: 1.5, compound: true, usd: 100_000, note: 'gem score, three pools, cost-aware, cash in ETH' },
  { id: 'P04', chain: 'base', classes: ['major', 'est'], rank: 'steady', width: 2, trigger: 'exit+24h', n: 3, home: 'usdc', better: null, compound: true, usd: 25_000, note: 'steady earners, wide, patient, three pools' },
  { id: 'P05', chain: 'ethereum', classes: ['stable', 'peg'], rank: 'net', width: 1, trigger: 'exit+12h', n: 3, home: 'usdc', better: 1.5, compound: true, usd: 100_000, note: 'dollar and like-for-like pairs' },
  { id: 'P06', chain: 'base', classes: ['est'], rank: 'net', width: 1, trigger: 'drift50', n: 3, home: 'usdc', better: 1.5, compound: false, usd: 5000, note: 'established coins, re-centre at half way, fees to cash' },
  { id: 'P07', chain: 'ethereum', classes: ['est'], rank: 'fees', width: 'full', trigger: 'none', n: 3, home: 'eth', better: null, compound: true, usd: 25_000, note: 'established coins, full range, left alone' },
  { id: 'P08', chain: 'base', classes: ['small'], rank: 'hot', width: 1, trigger: 'exit', n: 3, home: 'usdc', better: 1.5, compound: true, usd: 5000, note: 'small coins, yesterday\'s hottest' },
  { id: 'P09', chain: 'ethereum', classes: ['small', 'est'], rank: 'gem', width: 2, trigger: 'exit+24h', n: 5, home: 'usdc', better: 1.5, compound: true, usd: 25_000, note: 'small and established, gem score, five pools' },
  { id: 'P10', chain: 'base', classes: ['small'], rank: 'steady', width: 2, trigger: 'cost', n: 1, home: 'eth', better: null, compound: true, usd: 1000, note: 'one steady small pool, cost-aware' },
]);

// Named scenarios beside the grid (they are not part of the 70/30 split): one pair, one place, managed by re-centring alone.
// Narrow is half the scanner's range, wide twice it. The pair on Aerodrome is whichever of its pools there should earn most.
const ETHBTC = { chain: 'base', pair: ['eth', 'cbbtc'] }, ETHUSD = { chain: 'base', pair: ['eth', 'usdc'] };
const PCS_BTC = '0xc211e1f853a898bd1302385ccde55f33a8c4b3f3', PCS_USD = '0x72ab388e2e2f6facef59e3c3fa2c4e29011c2d38', UNI_BTC = '0x7aea2e8a3843516afa07293a10ac8e49906dabd1', UNI_USD = '0xd0b53d9277642d899df5c87a3966a349a798f224';
const S = (id, o, width, farm, note) => ({ id, ...o, width, farm, usd: 25_000, home: 'usdc', scenario: true, note });
export const SCENARIOS = Object.freeze([
  S('S01', { ...ETHBTC, pool: PCS_BTC }, 0.5, 'sell', 'BTC/ETH PancakeSwap 0.01%, staked, narrow, CAKE sold'), S('S02', { ...ETHBTC, pool: PCS_BTC }, 0.5, 'hold', 'the same, CAKE kept'),
  S('S03', { ...ETHBTC, pool: PCS_BTC }, 2, 'sell', 'BTC/ETH PancakeSwap 0.01%, staked, wide, CAKE sold'), S('S04', { ...ETHBTC, pool: PCS_BTC }, 2, 'hold', 'the same, CAKE kept'),
  S('S05', { ...ETHBTC, pool: PCS_BTC }, 0.5, 'none', 'BTC/ETH PancakeSwap 0.01%, not staked, narrow'), S('S06', { ...ETHBTC, pool: PCS_BTC }, 2, 'none', 'not staked, wide'),
  S('S07', { ...ETHBTC, pool: UNI_BTC }, 0.5, 'none', 'BTC/ETH Uniswap 0.05%, narrow'), S('S08', { ...ETHBTC, pool: UNI_BTC }, 2, 'none', 'BTC/ETH Uniswap 0.05%, wide'),
  S('S09', { ...ETHUSD, pool: PCS_USD }, 0.5, 'sell', 'ETH/USDC PancakeSwap 0.01%, staked, narrow, CAKE sold'), S('S10', { ...ETHUSD, pool: PCS_USD }, 2, 'sell', 'ETH/USDC PancakeSwap 0.01%, staked, wide, CAKE sold'),
  S('S11', { ...ETHUSD, pool: UNI_USD }, 2, 'none', 'ETH/USDC Uniswap 0.05%, wide'),
  S('S12', { ...ETHBTC, dex: 'aerodrome' }, 0.5, 'sell', 'BTC/ETH Aerodrome, staked, narrow, AERO sold'), S('S13', { ...ETHBTC, dex: 'aerodrome' }, 2, 'sell', 'BTC/ETH Aerodrome, staked, wide, AERO sold'), S('S14', { ...ETHBTC, dex: 'aerodrome' }, 2, 'hold', 'the same, AERO kept'),
  S('S15', { ...ETHUSD, dex: 'aerodrome' }, 0.5, 'sell', 'ETH/USDC Aerodrome, staked, narrow, AERO sold'), S('S16', { ...ETHUSD, dex: 'aerodrome' }, 2, 'sell', 'ETH/USDC Aerodrome, staked, wide, AERO sold'),
]);
const CBBTC = '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf';
export function scenarioPolicy(g) {
  const other = (view) => (g.pair[1] === 'usdc' ? view.usdc : view.coins.findIndex((c) => c.addr === CBBTC)), pick = g.pool ? (view, f) => f.p.id === g.pool : (view, f) => f.p.dex === g.dex && [f.p.c0, f.p.c1].includes(view.eth) && [f.p.c0, f.p.c1].includes(other(view));
  return { classes: ['major'], rank: 'net', k: g.width, trigger: 'exit', n: 1, home: g.home, farm: g.farm, pick, better: g.pool ? null : 1.5, payback: g.pool ? null : 14, minScore: -Infinity, exitDecay: null, exitDrain: null, exitDev: null, maxShare: 0.5, minTvl: 0 };
}
