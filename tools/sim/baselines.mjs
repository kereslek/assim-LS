// What the same money would have done without us: ETH held, the start coins held half and half, dollars held, and the
// simplest liquidity positions. They run through the same engine and pay the same costs.
import { simulate, Wallet } from './engine.mjs';
import { Policy } from './policies.mjs';

const idle = { decide: () => [] };
export function hold(D, { start, coin, h0, h1, id }) { return simulate(D, { id, start, home: coin, policy: idle, h0, h1 }); }
export function halfHalf(D, { start, h0, h1, id = 'half ETH half USDC' }) {
  const w = new Wallet(D, { id, start, home: 'usdc', h0 }); w.swap(D.usdc, D.eth, start / 2, h0, 'half'); w.record(h0);
  for (let h = h0 + 1; h <= h1; h++) { w.step(h); w.record(h); } return w;
}
const isEthUsdc = (view, f) => [f.p.c0, f.p.c1].sort().join() === [view.eth, view.usdc].sort().join();
export const fullRangeEthUsdc = (D, o) => simulate(D, { id: 'full range ETH/USDC', ...o, policy: new Policy({ classes: ['major'], rank: 'fees', full: true, trigger: 'none', n: 1, better: null, exitDecay: null, exitDrain: null, exitDev: null, pick: isEthUsdc, minScore: -Infinity, payback: null }) });
export const topGem = (D, o, classes) => simulate(D, { id: 'always the top gem', ...o, policy: new Policy({ classes, rank: 'gem', k: 1, trigger: 'exit', n: 1, better: 1, minHoldD: 1, payback: null }) });
export const randomPicks = (D, o, classes, seed) => simulate(D, { id: 'random ' + seed, ...o, policy: new Policy({ classes, rank: 'random', seed, k: 1, trigger: 'exit', n: 1, better: null, payback: null, minScore: -Infinity }) });
