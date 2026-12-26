// The chains the scanner reads and how it reads each one: public RPCs (archive nodes for past state),
// block time, how many blocks one eth_getLogs may span, the ids each data source uses for the chain,
// and the per-pass read budget. Contract addresses live in lib/pools.mjs; routers in lib/routers.mjs.
// Public facts only. Blocks per hour and log spans follow docs/handout.md rule 11 (9k blocks on
// Ethereum, 10k on L2s); a chain's blocks are always routed to that chain's own nodes.
// With a keyed provider's GitHub Actions secret set (ALCHEMY_KEY, INFURA_KEY: the owner's "yes, build in the Alchemy key",
// 20 Dec 2026, then "whichever key exists"), that provider is first in each chain's rpcs and archive lists, Alchemy before
// Infura (lib/keyrpc.mjs: a placeholder with the host and a lane; the key joins the request only there, within the free
// plan's budget); the public nodes follow as the fallback. Without a key the lists are the public nodes alone, exactly as
// before (PUBLIC_NODES).
import { ETHEREUM, BASE } from './pools.mjs';
import { withKeyed } from './keyrpc.mjs';

// The public nodes (keyless): each chain's lists without Alchemy.
export const PUBLIC_NODES = Object.freeze({
  ethereum: Object.freeze({
    rpcs: Object.freeze(['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io/eth', 'https://rpc.mevblocker.io', 'https://rpc.flashbots.net', 'https://eth.blockscout.com/api/eth-rpc']),
    // nodes that serve old state (probes: state at block 15,000,000; diag rpckeys, 20 Dec 2026: both to 730 days back).
    // eth.blockscout.com's RPC is no archive (the same run: no state 30 days back or older): it stays in rpcs for the latest
    // state, and Blockscout's own API (the pool list's creation-event pages, lib/chains.mjs blockscout) is another service
    archive: Object.freeze(['https://eth.drpc.org', 'https://rpc.mevblocker.io']),
  }),
  base: Object.freeze({
    rpcs: Object.freeze(['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://mainnet.base.org', 'https://1rpc.io/base']),
    // old state (diag rpckeys, run 50677426446, 20 Dec 2026): drpc and mainnet.base.org to 730 days back, publicnode 30 days
    // only: its reach (reachDays) keeps any older state read off it (lib/rpc.mjs makeRpc asks it only within that)
    archive: Object.freeze(['https://base.drpc.org', 'https://mainnet.base.org', 'https://base-rpc.publicnode.com']),
    reachDays: Object.freeze({ 'https://base-rpc.publicnode.com': 30 }),
  }),
});
// A chain's node lists for an environment: the keyed providers first when their keys are set, else the public nodes' own lists.
export const nodeLists = (id, env = process.env) => Object.freeze({
  rpcs: withKeyed(id, 'head', PUBLIC_NODES[id].rpcs, env),
  archive: withKeyed(id, 'archive', PUBLIC_NODES[id].archive, env),
});
const ETH_NODES = nodeLists('ethereum'), BASE_NODES = nodeLists('base');

export const CHAINS = Object.freeze({
  ethereum: Object.freeze({
    id: 'ethereum', label: 'Ethereum', c: ETHEREUM, secPerBlock: 12,
    rpcs: ETH_NODES.rpcs,
    archive: ETH_NODES.archive, // nodes that serve old state (PUBLIC_NODES above)
    // log reads skip rpc.flashbots.net: empty or short answers with no error for ranges it doesn't hold
    noLogs: Object.freeze(['flashbots']),
    swapStep: 1000, logMax: 9000, confirmEmpty: true, // an empty log answer counts once a second node confirms it
    logAddrs: 10, // addresses in one eth_getLogs: publicnode refuses more (both chains, 26 Dec 2026; lib/dayswaps.mjs)
    coingecko: 'ethereum', llama: 'ethereum', dexscreener: 'ethereum', gecko: 'eth', etherscan: 1, blockscout: 'https://eth.blockscout.com/api',
    maxWords: 600_000, prefix: '',
    // read caps per pass for the parts added after the Uniswap list (lib/budget.mjs; see base below). Ethereum's
    // Uniswap reads stay uncapped, except the v3 factory's creation events (Dec 2026): that full-history read had
    // no limit, and when it was slow it ate the loop's whole pass (4-7 Dec: no pass done for 58 hours). It is now
    // kept between rebuilds (lib/evcache.mjs) and capped; on the cap the next rebuild goes on from where it stopped.
    caps: Object.freeze({
      // pool list: the v3 factory's creation events (Blockscout pages, then RPC chunks); a warm read takes seconds, a cold one
      // (no kept record) may take more than one rebuild. 25 of the 90 minutes the loop gives a pass that builds the list
      v3events: Object.freeze({ ms: 25 * 60e3 }),
      pancakeswap: Object.freeze({ ms: 60e3, calls: 300 }), // pool list: PancakeSwap v3 lookups, state and a week of creation events
      // pool list: listed v4 pools the PositionManager can't resolve, keys from the PoolManager's Initialize events (a
      // window around the listed creation time, then 9,000-block chunks back from the head to the deployment block)
      v4keys: Object.freeze({ ms: 90e3, calls: 1200 }),
      swapsAgain: Object.freeze({ ms: 30e3, calls: 150 }), // scan: the day's log groups still unread, once more in halves (lib/dayswaps.mjs)
      txs: Object.freeze({ ms: 20e3, calls: 40, max: 2000 }), // scan: transactions for flow quality (calls = batch posts and retries)
      // scan: exact fees, past UTC days' swaps (lib/exactfees.mjs; block timestamps, 1,000-block log chunks, state at
      // each day's ends), the rest of the year left for later passes; Ethereum and Base run side by side
      exact: Object.freeze({ ms: 60e3, calls: 600 }),
      // scan: the market's hourly prices for σ (lib/history.mjs hourlyHistory, DefiLlama; each token on from its last hour held,
      // every 2 hours), the rest next pass
      hourly: Object.freeze({ ms: 20e3, calls: 12 }),
      // pool list: the owner's watch list (lib/watch.mjs), each address classified on-chain (two or three multicalls); and,
      // only for a watched v4 pool id the PositionManager doesn't know, its key from the PoolManager's Initialize events
      watch: Object.freeze({ ms: 20e3, calls: 12 }),
      watchKeys: Object.freeze({ ms: 60e3, calls: 600 }),
      // scan: the aggregator's 24 h volume for the aggregator checks, right after the day's swaps (lib/aggregators.mjs
      // dexScreenerPairsNow: 30 pools a call, about 10 for Ethereum's pools; a call refused once is asked again)
      aggregator: Object.freeze({ ms: 30e3, calls: 24 }),
    }),
  }),
  base: Object.freeze({
    // Base's sequencer stamps blocks on a fixed clock: 2 s a block until block 53,556,126 (5 Nov 2026 18:00
    // UTC), 0.2 s since (block numbers by timestamp, 8 Nov 2026: 432,000 blocks in the last day, 43,200 a day
    // from 90 to 30 days back, both exact). secPerBlock is the current pace; eras give any block's time.
    id: 'base', label: 'Base', c: BASE, secPerBlock: 0.2,
    eras: Object.freeze([Object.freeze({ block: 52375508, t: 1791540364, sec: 2 }), Object.freeze({ block: 53556126, t: 1793901600, sec: 0.2 })]),
    rpcs: BASE_NODES.rpcs,
    archive: BASE_NODES.archive, // old state (PUBLIC_NODES above)
    // how far back the archive reads go: the scanner's history horizon (a year). The history's backfills (the TVL and fee
    // histories' past days, the exact-day reader) ask no older day and show it as not readable (null); their per-pass caps
    // (caps.backfill, caps.exact) bound what a pass reads, whatever the reach. (No history module is named here: this file
    // is in the scorers' imports: the isolation test reads it.) 90 until 20 Dec 2026: the
    // probe of 8 Nov found 90 days; the one of 20 Dec found Infura, base.drpc.org and mainnet.base.org serving 730 days back
    // (base-rpc.publicnode.com 30: never asked past that, PUBLIC_NODES reachDays). A chain without it (Ethereum) is read back
    // to the year's start.
    archiveDays: 365,
    noLogs: Object.freeze([]),
    // a probe (8 Nov 2026) found one Base node serving address-filtered logs over 2,000+ blocks, so an
    // empty answer can't wait for a second node's confirmation: it is taken as read
    // swapMax: a quiet group's chunk grows to publicnode's 50,000 blocks (26 Dec 2026: 8,996 logs of ten busy pools over 50,000 blocks,
    // the same in five parts); a busy one stays where its answers hold 2,000 logs or more (lib/logs-adaptive.mjs growBelow)
    swapStep: 10000, swapMax: 50000, logMax: 10000, logAddrs: 10, confirmEmpty: false,
    coingecko: 'base', llama: 'base', dexscreener: 'base', gecko: 'base', etherscan: 8453, blockscout: 'https://base.blockscout.com/api',
    maxWords: 250_000, prefix: 'base ',
    // Read caps per pass (lib/budget.mjs): a time limit (ms) and a call limit for each part; a part that reaches
    // either stops at once and leaves what it did not read null ("not read"), never 0. Budgeted for about
    // +4-5 min on the pool list and +2-3 min on each scan pass. top: the scan maps at most this many Base pools,
    // the largest by TVL first (the public log says how many were left out).
    caps: Object.freeze({
      list: Object.freeze({ ms: 240e3 }), // pool list: the whole Base discovery, a backstop over the parts below
      chain: Object.freeze({ ms: 200e3 }), // scan: every Base read of steps 1-5 (state, maps, swaps, counters, prices, past maps)
      events: Object.freeze({ ms: 60e3, calls: 450 }), // 72 h of creation events, three emitters (a third each)
      liquidity: Object.freeze({ ms: 30e3, calls: 250 }), // the new v4 pools' ModifyLiquidity events
      dexscreener: Object.freeze({ ms: 75e3, calls: 260 }), // the cross-check lists, tokens by rank
      keys: Object.freeze({ ms: 20e3, calls: 60 }), // listed v4 pools the PositionManager can't resolve: Initialize events near the listed creation time
      top: 150,
      swaps: Object.freeze({ ms: 80e3, calls: 600 }), // scan: a day of swaps (432,000 blocks; a run needed about 130 calls, 50 s was just short)
      swapsAgain: Object.freeze({ ms: 30e3, calls: 150 }), // scan: the groups still unread, once more in halves (lib/dayswaps.mjs)
      history: Object.freeze({ ms: 20e3, calls: 8 }), // scan: CoinGecko market history (cached by the day; the rest next pass)
      hourly: Object.freeze({ ms: 15e3, calls: 8 }), // scan: the market's hourly prices for σ (lib/history.mjs hourlyHistory)
      past: Object.freeze({ ms: 25e3 }), // scan: maps 10, 20 and 30 days ago
      backfill: Object.freeze({ ms: 25e3, batches: 40, deep: 12 }), // deep: the fee history's past days (lib/feehist.mjs), within the same 25 s
      source: Object.freeze({ ms: 15e3, calls: 30 }), // scan: contract source (Etherscan v2 chain 8453, Blockscout)
      sell: Object.freeze({ ms: 20e3, calls: 300 }), // scan: sell tests (balance-slot probes and the simulated sells)
      txs: Object.freeze({ ms: 15e3, calls: 30, max: 1000 }), // scan: transactions for flow quality
      // scan: exact fees (lib/exactfees.mjs): a day since block 53,556,126 is 432,000 blocks (44 log chunks a group),
      // one before it 43,200; kept short: older days fill over later passes
      exact: Object.freeze({ ms: 45e3, calls: 400 }),
      // pool list: the watch list's Base entries and the Ethereum tokens looked for on Base (lib/watch.mjs; no Initialize
      // sweep here: a watched v4 id the PositionManager doesn't know stays unread)
      watch: Object.freeze({ ms: 15e3, calls: 12 }),
      aggregator: Object.freeze({ ms: 15e3, calls: 12 }), // scan: the aggregator's 24 h volume for the aggregator checks (as Ethereum's)
    }),
  }),
});
export const CHAIN_IDS = Object.freeze(Object.keys(CHAINS));
// A chain can be switched off for a run without a code change: CHAINS_OFF=base (Ethereum always runs).
export const chainOn = (id, env = process.env) => id === 'ethereum' || !String(env.CHAINS_OFF || '').split(',').map((x) => x.trim()).includes(id);

// BNB Chain is left for later: its blocks are under a second apart (over 100k a day), so a day of swap
// logs, archive reads and the backfill would cost several times Base's, and few free nodes keep its
// old state. The scanner's maths would take it as is (PancakeSwap v3 is read on Base and Ethereum).

export const blocksIn = (ch, ms) => Math.round(ms / (ch.secPerBlock * 1000));
export const blocksPerHour = (ch) => blocksIn(ch, 3600e3);
export const blocksPerDay = (ch) => blocksIn(ch, 86400e3);

// A chain with eras has an exact clock: a block's time (s) and the block at a time (s), from the era it
// falls in (before the first era, along the first era's pace). Without eras (Ethereum: missed slots make
// 12 s a block drift) both are null and the scan's anchor-based clock (lib/backfill.mjs) is used.
const eraOfBlock = (ch, b) => { let e = ch.eras[0]; for (const x of ch.eras) if (b >= x.block) e = x; return e; };
const eraOfTime = (ch, t) => { let e = ch.eras[0]; for (const x of ch.eras) if (t >= x.t) e = x; return e; };
export function timeOfBlock(ch, b) {
  if (!ch?.eras?.length || !Number.isFinite(b)) return null;
  const e = eraOfBlock(ch, b);
  return e.t + (b - e.block) * e.sec;
}
export function blockAtTime(ch, tSec) {
  if (!ch?.eras?.length || !Number.isFinite(tSec)) return null;
  const e = eraOfTime(ch, tSec);
  return Math.floor(e.block + (tSec - e.t) / e.sec);
}
// How many blocks back from `block` a moment `secBack` seconds before `nowSec` is (chain-aware).
export function blocksBack(ch, { block, nowSec, secBack }) {
  const b = blockAtTime(ch, nowSec - secBack);
  if (b != null) { const head = blockAtTime(ch, nowSec); return Math.max(0, head - b); }
  return Math.round(secBack / ch.secPerBlock);
}
// The age (s) a block `back` blocks before the head should have: for pastBlockAnswer's ageSec.
export function ageOfBlocksBack(ch, { block, back, nowSec }) {
  const t = timeOfBlock(ch, block - back), t0 = timeOfBlock(ch, block);
  return t != null && t0 != null ? t0 - t : back * ch.secPerBlock;
}

// A node's reach for old state (PUBLIC_NODES reachDays): whether `url` can serve the state at block `block` (a number) at
// `nowMs`. True for a node without a reach, and where the block's age can't be told (a chain without eras: no node there has
// a reach); false only for a block older than the node's reach. lib/rpc.mjs makeRpc skips such a node for that read.
const REACH = new Map();
for (const [id, n] of Object.entries(PUBLIC_NODES)) for (const [u, d] of Object.entries(n.reachDays || {})) REACH.set(u, { id, sec: d * 86400 });
export const nodeReachDays = (url) => (REACH.has(url) ? REACH.get(url).sec / 86400 : null);
export function nodeServes(url, block, nowMs = Date.now()) {
  const r = REACH.get(url);
  if (!r || !Number.isFinite(block)) return true;
  const t = timeOfBlock(CHAINS[r.id], block);
  return t == null || nowMs / 1000 - t <= r.sec;
}
