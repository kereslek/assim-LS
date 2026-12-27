// Hour ↔ block. Base stamps blocks on a fixed clock (lib/chains.mjs eras). Ethereum misses slots: the block at each UTC
// midnight is searched by block time and the hours in between are laid on the straight line (off by a minute at most); the
// block's own time travels with every state read, and that time is what the simulator uses.
import fs from 'node:fs';
import path from 'node:path';
import { CHAINS, blockAtTime } from '../../lib/chains.mjs';
import { NODE, rpc, hx } from './net.mjs';
import { DAY, HOUR, assertOpen } from './period.mjs';

const ANCHOR = { t: 1790294400 - 0, block: 26053446 }; // Ethereum, about 25 Sep 2026: only a first guess for the search
export async function ethMidnights(dir, from, to) {
  const f = path.join(dir, 'eth-midnights.json');
  let c = {}; try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* none yet */ }
  const tsOf = async (b, at) => { const r = await rpc(NODE.ethereum, 'eth_getBlockByNumber', [hx(b), false], { at }); return r?.timestamp ? parseInt(r.timestamp, 16) : null; };
  let known = Object.entries(c).map(([t, b]) => [Number(t), b]);
  for (let T = to; T >= from; T -= DAY) {
    assertOpen(T);
    if (c[T] != null) continue;
    const near = known.length ? known.reduce((m, x) => (Math.abs(x[0] - T) < Math.abs(m[0] - T) ? x : m)) : [ANCHOR.t, ANCHOR.block];
    let g = near[1] + Math.round((T - near[0]) / 12.03);
    for (let i = 0; i < 12; i++) { // the last block at or before T
      const ts = await tsOf(g, T); if (ts == null) throw new Error('no block time');
      if (ts > T) { g -= Math.max(1, Math.ceil((ts - T) / 12.1)); continue; }
      if (T - ts < 12) break;
      const ts1 = await tsOf(g + 1, T); if (ts1 > T) break;
      g += Math.max(1, Math.floor((T - ts) / 12.1));
    }
    c[T] = g; known.push([T, g]);
    fs.writeFileSync(f + '.tmp', JSON.stringify(c)); fs.renameSync(f + '.tmp', f);
  }
  return c;
}
export function makeClock(mid) {
  return (chain, t) => {
    assertOpen(t);
    if (chain === 'base') return blockAtTime(CHAINS.base, t);
    const d = Math.floor(t / DAY) * DAY, a = mid[d], b = mid[d + DAY];
    if (t === d && a != null) return a;
    if (a == null || b == null) throw new Error('no midnight block for ' + new Date(t * 1000).toISOString());
    return Math.round(a + ((b - a) * (t - d)) / DAY);
  };
}
export const hoursIn = (from, to, step = HOUR) => { const o = []; for (let t = from; t <= to; t += step) o.push(t); return o; };
