// Keyed RPC providers probe (diag.yml part "rpckeys"; public market data only, no lock, no sealed file): for each provider
// whose key is set (ALCHEMY_KEY, INFURA_KEY; lib/keyrpc.mjs), its free plan's real limits on Ethereum and Base, measured:
//   1. latency: eth_blockNumber five times, the provider against the first public node;
//   2. eth_getLogs: the largest block range it answers on a busy public pool (Uniswap v3 USDC/WETH 0.05%, by the factory),
//      and the most logs one answer holds (the Swap topic alone over a few spans);
//   3. archive: the state at 30, 90, 180, 365 and 730 days back (Multicall3's block timestamp at that block, checked
//      against the block's header), the provider against each public archive node;
//   4. throughput and batches: bursts of 10 and 30 requests at once, batches of 10 and 50 (statuses only);
//   5. the exact-day reader (lib/exactfees.mjs) before and after: one pass over a few public pools with empty caches, through
//      the public nodes alone and with the provider first, twice each, within the chain's own caps (lib/chains.mjs
//      caps.exact): days filled per pass, jobs read and unread (why), seconds, calls; and the provider's spend (its meter).
// Prints tickers, tiers, spans, days back, counts, statuses, milliseconds and the providers' error texts (scrubbed): never a
// key, a URL path or a private value. Exits 1 if its own output held a key or a provider URL path (the line is not shown).
import fs from 'node:fs';
import { CHAINS, PUBLIC_NODES, blockAtTime, timeOfBlock } from '../lib/chains.mjs';
import { makeRpc } from '../lib/rpc.mjs';
import { makeMulticall, MULTICALL3 } from '../lib/multicall.mjs';
import { encodeCall } from '../lib/abi.mjs';
import { getPoolCall, readGetPool, readUint } from '../lib/pools.mjs';
import { exactFeesChain, chainIo, emptyCache } from '../lib/exactfees.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { SWAP_TOPICS } from '../lib/swaps.mjs';
import { PROVIDERS, PROVIDER_ORDER, keyOf, keyState, withKeyed, makeMeter, setMeter, probeOnce, scrubKeys, rangeLimitOf } from '../lib/keyrpc.mjs';

const KEYS = PROVIDER_ORDER.map((p) => keyOf(p)).filter(Boolean);
const out = [];
const say = (area, msg) => { const l = scrubKeys(`${area}: ${msg}`, KEYS); out.push(l); console.log(l); };
const LEAK = /(?:g\.alchemy\.com|infura\.io)\/v[0-9]+\//i;
const finish = (code = 0) => {
  const leaked = out.some((l) => KEYS.some((k) => l.includes(k)) || LEAK.test(l));
  console.log(`own output: a key or a provider URL path in it: ${leaked ? 'YES (the probe fails)' : 'no'}`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### keyed RPC providers\n\n```\n' + (leaked ? 'withheld (a key or URL path in the output)' : out.join('\n')) + '\n```\n');
  process.exit(leaked ? 1 : code);
};
const cat = (e) => scrubKeys(String(e?.message || e), KEYS).replace(/0x[0-9a-fA-F]+/g, '0x…').replace(/[^A-Za-z0-9 .…,:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) || 'error';
process.on('unhandledRejection', (e) => { say('error', cat(e)); finish(1); });
process.on('uncaughtException', (e) => { say('error', cat(e)); finish(1); });

const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const hex = (n) => '0x' + n.toString(16);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const tally = (a) => [...a.reduce((m, k) => m.set(k, (m.get(k) || 0) + 1), new Map())].map(([k, v]) => `${k}×${v}`).join(' ');
const errMsg = (r) => (r.json?.error ? cat(r.json.error.message) : r.status && r.status !== 200 ? `HTTP ${r.status}${r.why ? ` ${cat(r.why)}` : ''}` : r.why ? cat(r.why) : 'no answer');

const present = PROVIDER_ORDER.filter((p) => keyOf(p));
for (const p of PROVIDER_ORDER) say(`${p} key`, keyState(p) === 'set' ? 'set' : keyState(p) === 'malformed' ? 'set but not in the form keys are issued in (not used)' : 'not set');
if (!present.length) { say('keyed providers', 'no key set (secrets ALCHEMY_KEY / INFURA_KEY): nothing to probe'); finish(0); }

// the public pools (Uniswap v3, by the factory; tickers and tiers only in the log)
const PAIRS = {
  ethereum: [['USDC', 'WETH', 500, 15000], ['WBTC', 'WETH', 3000, 15000], ['WETH', 'USDT', 3000, 15000], ['UNI', 'WETH', 10000, 50], ['LINK', 'WETH', 10000, 50], ['DAI', 'WETH', 10000, 50]],
  base: [['WETH', 'USDC', 500, 15000], ['WETH', 'USDC', 3000, 15000], ['WETH', 'cbBTC', 3000, 15000], ['WETH', 'USDC', 10000, 50], ['cbBTC', 'USDC', 10000, 50]],
};
const EXTRA = { UNI: '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984', LINK: '0x514910771af9ca656af840dff83e8264ecf986ca' };
const addrOf = (CH, sym) => CH.c.quotes.find((q) => q.symbol === sym)?.address ?? EXTRA[sym];
const pub = {}, heads = {}, pools = {};
for (const chain of ['ethereum', 'base']) {
  const CH = CHAINS[chain];
  pub[chain] = makeRpc(PUBLIC_NODES[chain].rpcs, { timeout: 20000, maxRefusals: 50 });
  heads[chain] = parseInt(await pub[chain].call('eth_blockNumber', []), 16);
  if (!Number.isFinite(heads[chain])) { say(chain, 'no block number from the public nodes'); continue; }
  const mc = makeMulticall(pub[chain], { chunk: 50 });
  const want = PAIRS[chain].map(([a, b, fee, w]) => ({ t0: addrOf(CH, a), t1: addrOf(CH, b), fee, w, name: `${a}/${b} ${fee / 1e4}%` })).filter((x) => x.t0 && x.t1);
  const got = await mc(want.map((x) => getPoolCall(CH.c.v3Factory, x)), hex(heads[chain]));
  pools[chain] = want.map((x, i) => ({ ...x, id: readGetPool(got[i]) })).filter((x) => x.id);
  say(`${chain} pools`, `${pools[chain].length} of ${want.length} found by the factory: ${pools[chain].map((x) => x.name).join(', ')}`);
}

const busy = (chain) => pools[chain]?.[0] ?? null;
const swapFilter = (addr, a, b) => ({ ...(addr ? { address: addr } : {}), topics: [SWAP_TOPICS.v3], fromBlock: hex(a), toBlock: hex(b) });
const tsCall = { target: MULTICALL3, data: encodeCall('getCurrentBlockTimestamp()') };
const ethCall = (b) => ({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: MULTICALL3, data: tsCall.data }, hex(b)] });

for (const provider of present) {
  const P = PROVIDERS[provider], key = keyOf(provider);
  const one = (chain, body, o = {}) => probeOnce(provider, chain, body, { key, ...o });
  let spent = 0;
  const cost = (body) => (Array.isArray(body) ? body : [body]).reduce((a, q) => a + (P.cost[q.method] ?? P.costDefault), Array.isArray(body) ? P.batchCost : 0);
  // a busy second (429) is asked once more after a pause: the probe measures limits, not its own burst
  const ask = async (chain, body, o) => {
    spent += cost(body);
    const r = await one(chain, body, o);
    if (!(r.status === 429 || r.json?.error?.code === 429) || o?.once) return r;
    await pause(1500); spent += cost(body);
    return one(chain, body, o);
  };
  for (const chain of ['ethereum', 'base']) {
    const head = heads[chain];
    if (!Number.isFinite(head)) continue;
    const tag = `${provider} ${chain}`;
    // 1. latency
    const lp = [], lq = [];
    for (let i = 0; i < 5; i++) {
      const r = await ask(chain, { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
      if (r.json?.result) lp.push(r.ms); else if (i === 0) say(`${tag} reach`, `eth_blockNumber: ${errMsg(r)}`);
      const t0 = Date.now(), x = await makeRpc([PUBLIC_NODES[chain].rpcs[0]], { timeout: 20000, maxRefusals: 1e9 }).call('eth_blockNumber', []);
      if (x) lq.push(Date.now() - t0);
    }
    say(`${tag} latency`, `eth_blockNumber median ${median(lp) ?? '—'} ms over ${lp.length} answers; the first public node ${median(lq) ?? '—'} ms over ${lq.length}`);
    if (!lp.length) continue;
    // 2. eth_getLogs: the largest range on a busy public pool, then the most logs one answer holds
    const pool = busy(chain);
    if (pool) {
      const row = [];
      let learned = null;
      for (const s of [1, 10, 11, 100, 500, 1000, 2000, 5000, 10000]) {
        const b = head - 20, a = b - s + 1;
        const r = await ask(chain, { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [swapFilter(pool.id, a, b)] });
        if (Array.isArray(r.json?.result)) row.push(`${s}: ${r.json.result.length} logs ${r.ms} ms`);
        else { const lim = rangeLimitOf(r.json?.error?.message); learned ??= lim; row.push(`${s}: refused (${errMsg(r).slice(0, 90)})`); if (lim != null && s > lim) break; }
      }
      say(`${tag} getLogs range`, `${pool.name}, spans in blocks: ${row.join('; ')}${learned != null ? `; the plan's limit as learned: ${learned} blocks` : ''}`);
      const cap = [];
      for (const s of [1, 5, 10, 50, 100]) {
        if (learned != null && s > learned) break;
        const b = head - 20, a = b - s + 1;
        const r = await ask(chain, { jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [swapFilter(null, a, b)] });
        cap.push(Array.isArray(r.json?.result) ? `${s}: ${r.json.result.length}` : `${s}: refused (${errMsg(r).slice(0, 90)})`);
        if (!Array.isArray(r.json?.result)) break;
      }
      say(`${tag} getLogs answer size`, `every v3 Swap on the chain, logs per answer by span: ${cap.join('; ')}`);
    }
    // 3. archive: the state at days back, checked against the block's header
    const CH = CHAINS[chain], nowSec = Math.floor(Date.now() / 1000);
    const blockBack = (d) => (CH.eras ? blockAtTime(CH, (timeOfBlock(CH, head) ?? nowSec) - d * 86400) : head - Math.round((d * 86400) / CH.secPerBlock));
    const rowP = [], rowN = {};
    for (const d of [30, 90, 180, 365, 730]) {
      const b = blockBack(d);
      if (!(b > 0)) continue;
      const hdr = await pub[chain].call('eth_getBlockByNumber', [hex(b), false]);
      const want = hdr?.timestamp ? parseInt(hdr.timestamp, 16) : null;
      const r = await ask(chain, ethCall(b));
      const ts = r.json?.result ? readUint({ ok: true, data: r.json.result }) : null;
      rowP.push(`${d} d: ${ts != null && want != null ? (Number(ts) === want ? 'yes' : 'wrong state') : ts != null ? 'answered (no header to check)' : `no (${errMsg(r).slice(0, 60)})`}`);
      for (const u of PUBLIC_NODES[chain].archive) {
        const host = new URL(u).hostname;
        const x = await makeRpc([u], { timeout: 20000, maxRefusals: 1e9, reach: false }).call('eth_call', [{ to: MULTICALL3, data: tsCall.data }, hex(b)]);
        const t2 = x ? readUint({ ok: true, data: x }) : null;
        (rowN[host] ??= []).push(`${d} d ${t2 != null && want != null && Number(t2) === want ? 'yes' : 'no'}`);
      }
    }
    say(`${tag} archive`, `state at days back: ${rowP.join(', ')}; public archive nodes: ${Object.entries(rowN).map(([h, xs]) => `${h} ${xs.join(' ')}`).join('; ')}`);
    // 4. throughput and batches (statuses only)
    for (const n of [10, 30]) {
      const rs = await Promise.all(Array.from({ length: n }, () => ask(chain, { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }, { once: true })));
      say(`${tag} burst ${n}`, `${n} requests at once: ${tally(rs.map((r) => (r.json?.result ? 'ok' : r.status === 429 || r.json?.error?.code === 429 ? '429' : `other ${r.status}`)))}`);
      await pause(3000);
    }
    for (const n of [10, 50]) {
      const r = await ask(chain, Array.from({ length: n }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'eth_chainId', params: [] })));
      const ok = Array.isArray(r.json) ? r.json.filter((x) => x?.result).length : 0;
      say(`${tag} batch ${n}`, `HTTP ${r.status}: ${ok} of ${n} answered${Array.isArray(r.json) ? '' : ` (${errMsg(r).slice(0, 90)})`}`);
      await pause(2000);
    }
  }
  say(`${provider} probe spend`, `about ${spent.toLocaleString('en-US')} ${P.unit} on parts 1-4 (by the published table)`);

  // 5. the exact-day reader, public nodes alone vs this provider first: one pass each, twice, empty caches
  const m = makeMeter({ provider, key, file: null });
  setMeter(provider, m);
  const env = { [P.env]: key };
  const runOne = async (chain, keyed) => {
    const CH0 = CHAINS[chain], lists = keyed ? { rpcs: withKeyed(chain, 'head', PUBLIC_NODES[chain].rpcs, env), archive: withKeyed(chain, 'archive', PUBLIC_NODES[chain].archive, env) } : PUBLIC_NODES[chain];
    const CH = { ...CH0, rpcs: lists.rpcs, archive: lists.archive };
    const budget = makeBudget(CH0.caps.exact), t0 = Date.now();
    const ps = (pools[chain] || []).map((x) => ({ id: x.id, v: 3, dex: 'uniswap', fee: x.fee, createdAt: null, seenAt: Date.parse('2024-01-01'), w: x.w }));
    const reachMs = Number.isFinite(CH0.archiveDays) ? CH0.archiveDays * 86400e3 : null;
    const r = await exactFeesChain({ chain, pools: ps, cache: emptyCache(), now: Date.now(), reachMs, io: chainIo(CH, { budget, head: heads[chain] }), budget });
    return `+${r.added} days in ${r.read} of ${r.jobs} jobs read (${r.unread} unread${Object.keys(r.why).length ? `: ${Object.entries(r.why).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}; ${r.left} left${r.stopped ? ` by ${r.stopped}` : ''}${r.long ? `, ${r.long} past their cap` : ''}), ${Math.round((Date.now() - t0) / 1000)} s, ${budget.used()} calls`;
  };
  for (let round = 1; round <= 2; round++) {
    for (const keyed of [false, true]) {
      const res = await Promise.all(['ethereum', 'base'].filter((c) => pools[c]?.length).map(async (c) => `${c} ${await runOne(c, keyed)}`));
      say(`exact days, ${keyed ? `with ${provider} first` : 'public nodes alone'}, round ${round}`, res.join('; '));
    }
  }
  say(`${provider} meter (part 5)`, m.line());
  setMeter(provider, null);
}
finish(0);
