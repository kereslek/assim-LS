// Who trades in the pools that pay a wallet? node tools/sim/volume.mjs --out DIR --wallet S [--sample 60] [--pools 12]   (Ethereum; information only)
// A pool paid by volume bots pays only as long as they like. For each pool that paid the wallet: up to `sample` of its swaps, spread
// evenly over days it was held on, each with the address that sent the transaction and the contract it called. Of the money traded:
//   repeated   by addresses that made at least 5% of the sampled swaps each (volume bots, market makers, busy traders)
//   private    through a contract that is no public router (arbitrage and other bots)
//   balanced   by repeated addresses whose buys and sells nearly cancel (net under 15% of what they traded): the mark of volume for its own sake
import fs from 'node:fs';
import path from 'node:path';
import { load } from './judge.mjs';
import { rpc, NODE, hx, netStats } from './net.mjs';
import { makeClock } from './clock.mjs';
import { SWAP_TOPICS, decodeSwap } from '../../lib/swaps.mjs';
import { ETHEREUM } from '../../lib/pools.mjs';

export const ROUTERS = new Set(['0x66a9893cc07d91d95644aedd05d03f95e1dba8af', '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad', '0xef1c6e67703c7bd7107eed8303fbe6ec2554bf6b', '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', '0xe592427a0aece92de3edee1f18e0157c05861564', '0x111111125421ca6dc452d289314280a0f8842a65', '0x1111111254eeb25477b68fb85ed929f73a960582', '0xdef1c0ded9bec7f1a1670819833240f027b25eff']); // Uniswap's, 1inch's and 0x's public routers
export function classify(rows) { // rows: [{ from, to, usd (either sign: bought +, sold -) }] → shares of the money traded
  const by = new Map(), all = rows.reduce((s, r) => s + Math.abs(r.usd), 0); for (const r of rows) { const x = by.get(r.from) || { n: 0, v: 0, net: 0 }; x.n++; x.v += Math.abs(r.usd); x.net += r.usd; by.set(r.from, x); }
  const rep = [...by.values()].filter((x) => x.n >= 3 && x.n >= 0.05 * rows.length), sum = (l) => l.reduce((s, x) => s + x.v, 0) / all;
  return { n: rows.length, senders: by.size, repeated: sum(rep), balanced: sum(rep.filter((x) => Math.abs(x.net) < 0.15 * x.v)), private: rows.filter((r) => !ROUTERS.has(r.to)).reduce((s, r) => s + Math.abs(r.usd), 0) / all };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; }, dir = path.resolve(arg('data', process.env.SIM_DATA)), clock = makeClock(JSON.parse(fs.readFileSync(path.join(dir, 'eth-midnights.json'), 'utf8'))), meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta-ethereum.json'), 'utf8'));
  const r = load(path.resolve(arg('out'))).find((x) => x.g.id === arg('wallet')), by = new Map(), per = Number(arg('sample', 60)); for (const q of [...r.closed, ...r.open]) { const x = by.get(q.p) || { name: q.pool, fee: 0, spans: [] }; x.fee += q.feeUsd; x.spans.push([q.opened, q.closed]); by.set(q.p, x); }
  const tot = [...by.values()].reduce((s, x) => s + x.fee, 0), sum = { repeated: 0, balanced: 0, private: 0, seen: 0 };
  for (const [id, x] of [...by].sort((a, b) => b[1].fee - a[1].fee).slice(0, Number(arg('pools', 12)))) {
    const p = meta.pools[id], ask = async (f, b, t) => { const o = []; for (const z of [299, 199, 99]) { const l = await rpc(NODE.ethereum, 'eth_getLogs', [{ ...f, fromBlock: hx(b - z), toBlock: hx(b - z + 99) }], { at: t, timeout: 12000, tries: 3 }); if (!Array.isArray(l)) return null; o.push(...l); } return o; }, hours = x.spans.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + 1 + i)), at = Array.from({ length: Math.min(12, hours.length) }, (_, i) => hours[Math.floor(((i + 0.5) * hours.length) / Math.min(12, hours.length))]), rows = []; let swaps = 0, read = 0;
    for (const h of at) { const t = h * 3600, b = clock('ethereum', t), f = p.v === 4 ? { address: ETHEREUM.v4PoolManager, topics: [[SWAP_TOPICS.v4], [id]] } : { address: id, topics: [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3]] }, l = await ask(f, b, t); if (!Array.isArray(l)) continue; read++; swaps += l.length;
      const some = l.length <= per / 12 ? l : Array.from({ length: Math.ceil(per / 12) }, (_, i) => l[Math.floor(((i + 0.5) * l.length) / Math.ceil(per / 12))]); for (const g of some) { const s = decodeSwap(g), tx = await rpc(NODE.ethereum, 'eth_getTransactionByHash', [g.transactionHash], { at: t, timeout: 12000, tries: 3 }); if (s && tx?.from) rows.push({ from: tx.from.toLowerCase(), to: (tx.to || '').toLowerCase(), usd: s.in === 1 ? Number(s.amountIn) : -Number(s.amountOut) }); } }
    if (!rows.length) { console.log(`${x.name}: ${(100 * x.fee / tot).toFixed(0)}% of the income; ${read} hours read, no swap in them`); continue; } const c = classify(rows), w = x.fee / tot; for (const k of ['repeated', 'balanced', 'private']) sum[k] += w * c[k]; sum.seen += w;
    console.log(`${x.name}: ${(100 * w).toFixed(0)}% of the income; about ${(swaps / read).toFixed(0)} swaps an hour; ${c.n} looked at, ${c.senders} senders; by repeated addresses ${(100 * c.repeated).toFixed(0)}%, of that balanced ${(100 * c.balanced).toFixed(0)}%; through private contracts ${(100 * c.private).toFixed(0)}%`);
  }
  console.log(`over ${(100 * sum.seen).toFixed(0)}% of the income: repeated ${(100 * sum.repeated / sum.seen).toFixed(0)}%, balanced ${(100 * sum.balanced / sum.seen).toFixed(0)}%, private contracts ${(100 * sum.private / sum.seen).toFixed(0)}%`); console.log(JSON.stringify(netStats.byHost));
}
