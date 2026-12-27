// The universe without hindsight: which pools were really traded, at the time. Several times a day all Swap events of one
// 100-block stretch are read, whatever the pool (no list of today's pools is ever used), so a pool that died later is found
// exactly as one that lives. The same rule decides what is collected and what a wallet may see: a pool counts as known at
// time t only once it was seen in enough samples before t (dataset.mjs).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { decodeSwap, SWAP_TOPICS } from '../../lib/swaps.mjs';
import { LOGNODE, rpc, hx, mapLimit, logsFrom, RECENT } from './net.mjs';
import { HOUR } from './period.mjs';

export const SAMPLE = Object.freeze({ blocks: 100, everyH: { ethereum: 4, base: 2 } });
// A sample watches the same stretch of time all year: 100 blocks, and on Base, whose blocks came every 2 seconds until 5 November
// 2026 and every 0.2 seconds since, the blocks of the same 200 seconds, asked 100 at a time (the free node's most).
export const sampleParts = (chain, t, clock) => { const b = clock(chain, t), n = chain === 'base' ? b - clock(chain, t - 2 * SAMPLE.blocks) : SAMPLE.blocks, o = []; for (let a = b - n + 1; a <= b; a += SAMPLE.blocks) o.push([a, Math.min(b, a + SAMPLE.blocks - 1)]); return o; };
export const writeGz = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', zlib.gzipSync(JSON.stringify(o))); fs.renameSync(f + '.tmp', f); };
export const readGz = (f) => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));

// Base's fast blocks make a sample ten reads at that node; the node that serves the last month's logs gives it in one. Used only if it
// answers such a question at all (three refusals and it is left alone), and never when the answer may be cut off.
let refused = 0;
export async function recentLogs(chain, t, parts, ask = rpc) {
  if (parts.length < 2 || refused >= 3 || logsFrom(chain, t) !== RECENT) return null;
  const l = await ask(RECENT.url, 'eth_getLogs', [{ topics: [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3, SWAP_TOPICS.v4]], fromBlock: hx(parts[0][0]), toBlock: hx(parts.at(-1)[1]) }], { at: t, tries: 2 });
  if (!Array.isArray(l) || !l.length || l.length % 1000 === 0) { refused++; return null; } refused = 0; return l;
}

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
      const b = clock(chain, t), logs = [];
      // the blocks that end at t: seen at t means traded before t
      const whole = await recentLogs(chain, t, sampleParts(chain, t, clock)); if (whole) for (const q of whole) logs.push(q);
      else for (const [x, y] of sampleParts(chain, t, clock)) { const l = await rpc(LOGNODE[chain], 'eth_getLogs', [{ topics: [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3, SWAP_TOPICS.v4]], fromBlock: hx(x), toBlock: hx(y) }], { at: t }); if (!Array.isArray(l)) { miss++; return; } for (const q of l) logs.push(q); } // a part not read: the sample is not read
      writeGz(f, { t, block: b, logs: logs.length, pools: foldSample(logs) }); onSample?.(chain, t, false);
      if (++done % 20 === 0) log(`${chain}: ${done} samples read, ${ts.length - done - cached} to go`);
    });
    log(`${chain}: ${ts.length} samples, ${cached} held before, ${done} read, ${miss} not read`);
  }
}
