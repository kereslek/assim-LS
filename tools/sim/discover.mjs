// The universe without hindsight: which pools were really traded, at the time. Several times a day all Swap events of one
// 100-block stretch are read, whatever the pool (no list of today's pools is ever used), so a pool that died later is found
// exactly as one that lives. The same rule decides what is collected and what a wallet may see: a pool counts as known at
// time t only once it was seen in enough samples before t (dataset.mjs).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { decodeSwap, SWAP_TOPICS } from '../../lib/swaps.mjs';
import { LOGNODE, rpc, hx, mapLimit } from './net.mjs';
import { HOUR } from './period.mjs';

export const SAMPLE = Object.freeze({ blocks: 100, everyH: { ethereum: 4, base: 2 } });
export const writeGz = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', zlib.gzipSync(JSON.stringify(o))); fs.renameSync(f + '.tmp', f); };
export const readGz = (f) => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));

// One sample's logs → per pool: swaps, amounts paid in per side (raw, as numbers), the last price, liquidity and fee.
export function foldSample(logs) {
  const m = new Map();
  for (const l of logs) {
    const s = decodeSwap(l);
    if (!s) continue;
    const k = s.pool;
    let r = m.get(k);
    if (!r) { r = { v: s.v, dex: s.v === 4 ? 'uniswap' : s.dex, n: 0, in0: 0, in1: 0 }; m.set(k, r); }
    r.n++;
    if (s.in === 0) r.in0 += Number(s.amountIn); else if (s.in === 1) r.in1 += Number(s.amountIn);
    r.sp = Number(s.sqrtPriceX96) / 2 ** 96; r.L = Number(s.liquidity); if (s.fee != null) r.fee = s.fee;
  }
  return Object.fromEntries(m);
}

export async function discover({ dir, clock, from, to, chains = ['ethereum', 'base'], newestFirst = false, log = console.log, onSample = null }) {
  for (const chain of chains) {
    const ts = [];
    for (let t = from; t < to; t += SAMPLE.everyH[chain] * HOUR) ts.push(t);
    if (newestFirst) ts.reverse();
    let done = 0, miss = 0, cached = 0;
    await mapLimit(ts, 3, async (t) => {
      const f = path.join(dir, 'discover', chain, `${t}.json.gz`);
      if (fs.existsSync(f)) { cached++; onSample?.(chain, t, true); return; }
      const b = clock(chain, t);
      // the 100 blocks that end at t: seen at t means traded before t
      const logs = await rpc(LOGNODE[chain], 'eth_getLogs', [{ topics: [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3, SWAP_TOPICS.v4]], fromBlock: hx(b - SAMPLE.blocks + 1), toBlock: hx(b) }], { at: t });
      if (!Array.isArray(logs)) { miss++; return; }
      writeGz(f, { t, block: b, logs: logs.length, pools: foldSample(logs) }); onSample?.(chain, t, false);
      if (++done % 20 === 0) log(`${chain}: ${done} samples read, ${ts.length - done - cached} to go`);
    });
    log(`${chain}: ${ts.length} samples, ${cached} held before, ${done} read, ${miss} not read`);
  }
}
