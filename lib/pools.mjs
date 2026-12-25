// Pool discovery for Uniswap v3 and v4: candidate pairs (universe token × quote token × fee tier)
// looked up on-chain. v3 pools come from the factory's getPool; v4 pools have no registry, so
// their ids are computed from the pool key and checked through StateView (an uninitialised pool
// reads sqrtPrice 0). Creation events (PoolCreated, Initialize) give pool ages and catch the pools
// a lookup can't, such as v4 pools with hooks or unusual fees.
import { keccakHex, topic, selector } from './keccak.mjs';
import { encodeCall, decodeWords, signed, toAddress } from './abi.mjs';

export const ZERO = '0x0000000000000000000000000000000000000000';

export const ETHEREUM = {
  name: 'ethereum',
  chainId: 1,
  v3Factory: '0x1f98431c8ad98523631ae4a59f267346ea31f984',
  v3FactoryBlock: 12369621,
  v4PoolManager: '0x000000000004444c5dc75cb358380d2e3de08a90',
  v4PoolManagerBlock: 21688329, // the PoolManager's deployment block (its creation transaction, read 14 Nov 2026)
  v4StateView: '0x7ffe42c4a5deea5b0fec41c94c136cf115597227',
  v4PositionManager: '0xbd216513d74c8cf14cf4747e6aaa6420ff64ee9e',
  // Quote tokens. ETH (address zero) exists only in v4, where native ETH replaces WETH.
  quotes: [
    { symbol: 'WETH', address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', decimals: 18, v3: true, v4: true },
    { symbol: 'ETH', address: ZERO, decimals: 18, v3: false, v4: true, priceAs: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' },
    { symbol: 'USDC', address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6, v3: true, v4: true },
    { symbol: 'USDT', address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6, v3: true, v4: true },
    { symbol: 'DAI', address: '0x6b175474e89094c44da98b954eedeac495271d0f', decimals: 18, v3: true, v4: true },
    { symbol: 'WBTC', address: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', decimals: 8, v3: true, v4: true },
  ],
};

// Base (chain 8453): the same Uniswap v3 and v4 contracts, at Base's own addresses (public contract facts,
// verify). Native ETH again exists only in v4. cbBTC is Base's main BTC quote (Coinbase's wrapper).
export const BASE = {
  name: 'base',
  chainId: 8453,
  v3Factory: '0x33128a8fc17869897dce68ed026d694621f6fdfd',
  v3FactoryBlock: 1371680,
  v4PoolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b',
  v4PoolManagerBlock: 25350988, // the PoolManager's deployment block (its creation transaction, read 14 Nov 2026)
  v4StateView: '0xa3c0c9b65bad0b08107aa264b0f3db444b867a71',
  v4PositionManager: '0x7c5f5a4bbd8fd63184577525326123b519429bdc',
  quotes: [
    { symbol: 'WETH', address: '0x4200000000000000000000000000000000000006', decimals: 18, v3: true, v4: true },
    { symbol: 'ETH', address: ZERO, decimals: 18, v3: false, v4: true, priceAs: '0x4200000000000000000000000000000000000006' },
    { symbol: 'USDC', address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6, v3: true, v4: true },
    { symbol: 'cbBTC', address: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf', decimals: 8, v3: true, v4: true },
  ],
};

// PancakeSwap v3: Uniswap v3's maths and pool layout under its own factory (one address on Ethereum, BNB
// Chain and Base; verify), with tiers 0.01/0.05/0.25/1%. Two differences matter here:
//   - slot0.feeProtocol is a uint32 holding two shares of the swap fee in 1/10,000ths (token0 in the low 16
//     bits, token1 in the high 16; PancakeV3Pool PROTOCOL_FEE_SP = 65536, PROTOCOL_FEE_DENOMINATOR = 10000),
//     where Uniswap keeps 1/N per nibble. A probe (7 Nov 2026) read 32-34%: LPs keep 66-68%.
//   - its Swap event carries two more words, the swap's protocol fees per token (lib/swaps.mjs).
export const PANCAKE_V3 = Object.freeze({
  factory: '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865',
  fromBlock: Object.freeze({ ethereum: 16950686, base: 2912007 }),
  fees: Object.freeze([100, 500, 2500, 10000]),
  spacing: Object.freeze({ 100: 1, 500: 10, 2500: 50, 10000: 200 }),
});
export const UNISWAP_V3_SPACING = Object.freeze({ 100: 1, 500: 10, 3000: 60, 10000: 200 });
export const DEXES = Object.freeze(['uniswap', 'pancakeswap']);

// The protocol's cut of one v3 swap's fee for the input token, as num/den of the fee: Uniswap 1/N (N the
// nibble, 0 = off), PancakeSwap fp/10,000. null when the setting is unread or impossible (never assume).
export function v3ProtocolCut(feeProtocol, side, dex = 'uniswap') {
  if (!Number.isInteger(feeProtocol) || feeProtocol < 0 || (side !== 0 && side !== 1)) return null;
  if (dex === 'pancakeswap') {
    const f = side === 0 ? feeProtocol % 65536 : Math.floor(feeProtocol / 65536);
    return f <= 10000 ? { num: BigInt(f), den: 10000n } : null;
  }
  if (dex !== 'uniswap' || feeProtocol > 255) return null;
  const n = side === 0 ? feeProtocol % 16 : feeProtocol >> 4;
  return n > 0 ? { num: 1n, den: BigInt(n) } : { num: 0n, den: 1n };
}

// What LPs keep of a v3 pool's fee, per input token [token0 in, token1 in]; null when unread.
export function v3LpKeeps(feeProtocol, dex = 'uniswap') {
  const c = [0, 1].map((side) => v3ProtocolCut(feeProtocol, side, dex));
  return c.every(Boolean) ? c.map((x) => 1 - Number(x.num) / Number(x.den)) : null;
}

// A pool's fee settings as live.json publishes them (docs/DATA.md Pool), from its slot0 (p: { v, fee, dex, s }):
//   feeTier   what a swap pays in all (fraction): v3 the tier; v4 the mean of the two directions' protocolFee + lpFee −
//             their product (the PoolManager's own sum)
//   keeps     the share LPs keep after the protocol's cut, per input side [token0 in, token1 in] (null unread)
//   lpFeePct  the LPs' fee per swap in percent: v3 the tier × the LPs' share (the mean of both sides), v4 the lpFee
//   protoFeePct the protocol's cut per swap in percent: v3 the tier × its share, v4 the protocolFee (the mean of both
//             directions). 0 when read as zero; null when the setting was not read (never assumed).
// feeTier and keeps are made exactly as before these fields (13 Dec 2026), and lpKeeps is the mean of keeps.
export function feeSettings(p) {
  const s = p?.s || {}, num = (x) => typeof x === 'number' && Number.isFinite(x);
  let feeTier = null, keeps = null, lpFeePct = null, protoFeePct = null;
  if (p?.v === 3) {
    feeTier = num(p.fee) ? p.fee / 1e6 : null;
    keeps = v3LpKeeps(s.feeProtocol, p.dex);
    if (feeTier != null && keeps) {
      const k = (keeps[0] + keeps[1]) / 2;
      lpFeePct = feeTier * k * 100;
      protoFeePct = feeTier * (1 - k) * 100;
    }
  } else if (p?.v === 4) {
    const pfOk = Number.isInteger(s.protocolFee) && s.protocolFee >= 0;
    const pf = pfOk ? [(s.protocolFee & 0xfff) / 1e6, (s.protocolFee >> 12) / 1e6] : null;
    if (num(s.lpFee) && s.lpFee >= 0) lpFeePct = s.lpFee / 1e4;
    if (pf) protoFeePct = ((pf[0] + pf[1]) / 2) * 100;
    if (num(s.lpFee) && pf) {
      const lp = s.lpFee / 1e6, tiers = pf.map((x) => x + lp - x * lp), lpRate = pf.map((x) => lp * (1 - x));
      feeTier = (tiers[0] + tiers[1]) / 2; keeps = feeTier > 0 ? lpRate.map((r) => r / feeTier) : null;
    }
  }
  return { feeTier, keeps, lpKeeps: keeps ? (keeps[0] + keeps[1]) / 2 : null, lpFeePct, protoFeePct, dynamicFee: p?.v === 4 && p.fee === DYNAMIC_FEE };
}

export const V3_FEES = [100, 500, 3000, 10000];
export const V4_STANDARD = [[100, 1], [500, 10], [3000, 60], [10000, 200]]; // [fee, tickSpacing], no hooks
export const DYNAMIC_FEE = 0x800000;

export const TOPICS = {
  poolCreated: topic('PoolCreated(address,address,uint24,int24,address)'),
  initialize: topic('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)'),
  modifyLiquidity: topic('ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)'),
};

const lower = (a) => String(a).toLowerCase();
const addrWord = (a) => lower(a).replace(/^0x/, '').padStart(64, '0');
const uWord = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0');
const hexBytes = (h) => Uint8Array.from((h.replace(/^0x/, '').match(/../g) || []).map((x) => parseInt(x, 16)));

export const sortPair = (a, b) => (BigInt(a) < BigInt(b) ? [lower(a), lower(b)] : [lower(b), lower(a)]);

// v4 PoolId = keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks)).
export function v4PoolId({ currency0, currency1, fee, tickSpacing, hooks = ZERO }) {
  return keccakHex(hexBytes(addrWord(currency0) + addrWord(currency1) + uWord(fee) + uWord(tickSpacing) + addrWord(hooks)));
}

// Every pair of a universe token with a quote token, plus quote × quote pairs; deduplicated.
function pairs(tokens, quotes) {
  const seen = new Set(), out = [];
  const add = (x, y) => {
    if (lower(x) === lower(y)) return;
    const [t0, t1] = sortPair(x, y), k = t0 + t1;
    if (!seen.has(k)) { seen.add(k); out.push([t0, t1]); }
  };
  for (const q of quotes) {
    for (const t of tokens) add(t, q);
    for (const q2 of quotes) add(q, q2);
  }
  return out;
}

export const v3Candidates = (tokens, quotes, fees = V3_FEES) =>
  pairs(tokens, quotes).flatMap(([t0, t1]) => fees.map((fee) => ({ v: 3, t0, t1, fee })));

export const v4Candidates = (tokens, quotes, combos = V4_STANDARD) =>
  pairs(tokens, quotes).flatMap(([t0, t1]) => combos.map(([fee, tickSpacing]) => {
    const key = { currency0: t0, currency1: t1, fee, tickSpacing, hooks: ZERO };
    return { v: 4, t0, t1, fee, tickSpacing, hooks: ZERO, id: v4PoolId(key) };
  }));

export const getPoolCall = (factory, c) => ({
  target: factory,
  data: encodeCall('getPool(address,address,uint24)', [{ t: 'address', v: c.t0 }, { t: 'address', v: c.t1 }, { t: 'uint', v: c.fee }]),
});
export const v4Slot0Call = (stateView, id) => ({ target: stateView, data: encodeCall('getSlot0(bytes32)', [{ t: 'bytes32', v: id }]) });

// A multicall answer → pool address, null = unread (never "no pool"), false = no pool.
export function readGetPool(r) {
  if (!r || !r.ok) return null;
  const w = decodeWords(r.data);
  if (!w || w.length < 1) return null;
  return w[0] === 0n ? false : toAddress(w[0]);
}

// StateView.getSlot0 → { sqrtPriceX96, tick, protocolFee, lpFee }; false = not initialised.
export function readV4Slot0(r) {
  if (!r || !r.ok) return null;
  const w = decodeWords(r.data);
  if (!w || w.length < 4) return null;
  if (w[0] === 0n) return false;
  return { sqrtPriceX96: w[0], tick: Number(signed(w[1])), protocolFee: Number(w[2]), lpFee: Number(w[3]) };
}

// v3 pool slot0 → { sqrtPriceX96, tick, feeProtocol }.
export function readV3Slot0(r) {
  if (!r || !r.ok) return null;
  const w = decodeWords(r.data);
  if (!w || w.length < 7) return null;
  return { sqrtPriceX96: w[0], tick: Number(signed(w[1])), feeProtocol: Number(w[5]) };
}

export function readUint(r) {
  if (!r || !r.ok) return null;
  const w = decodeWords(r.data);
  return w && w.length >= 1 ? w[0] : null;
}

const hexNum = (x) => (x == null ? null : typeof x === 'number' ? x : parseInt(x, 16));

// PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)
export function decodePoolCreated(log) {
  const t = log?.topics, d = decodeWords(log?.data);
  if (!t || t.length < 4 || lower(t[0]) !== TOPICS.poolCreated || !d || d.length < 2) return null;
  return {
    v: 3, id: toAddress(d[1]), t0: toAddress(BigInt(t[1])), t1: toAddress(BigInt(t[2])), fee: Number(BigInt(t[3])),
    tickSpacing: Number(signed(d[0])), block: hexNum(log.blockNumber), time: hexNum(log.timeStamp ?? log.blockTimestamp),
  };
}

// Initialize(PoolId indexed id, Currency indexed currency0, Currency indexed currency1, uint24 fee,
//            int24 tickSpacing, IHooks hooks, uint160 sqrtPriceX96, int24 tick)
export function decodeInitialize(log) {
  const t = log?.topics, d = decodeWords(log?.data);
  if (!t || t.length < 4 || lower(t[0]) !== TOPICS.initialize || !d || d.length < 5) return null;
  return {
    v: 4, id: lower(t[1]), t0: toAddress(BigInt(t[2])), t1: toAddress(BigInt(t[3])), fee: Number(d[0]),
    tickSpacing: Number(signed(d[1])), hooks: toAddress(d[2]), sqrtPriceX96: d[3], tick: Number(signed(d[4])),
    block: hexNum(log.blockNumber), time: hexNum(log.timeStamp ?? log.blockTimestamp),
  };
}

// Human price of token0 in token1 from sqrtPriceX96.
export function poolPrice(sqrtPriceX96, d0, d1) {
  if (sqrtPriceX96 == null || !(BigInt(sqrtPriceX96) > 0n)) return null;
  const s = Number(sqrtPriceX96) / 2 ** 96;
  return s * s * 10 ** (d0 - d1);
}

// USD value of the tokens a v3 pool holds. Any missing input → null, never a partial sum.
export function tvlUsd({ bal0, bal1, d0, d1, usd0, usd1 }) {
  if (bal0 == null || bal1 == null || !(usd0 > 0) || !(usd1 > 0) || d0 == null || d1 == null) return null;
  return (Number(bal0) / 10 ** d0) * usd0 + (Number(bal1) / 10 ** d1) * usd1;
}

// The base token's USD price at the pool's own rate, given the quote side's feed price.
export function baseUsdAtPool({ price, quoteIs, quoteUsd }) {
  if (!(price > 0) || !(quoteUsd > 0)) return null;
  return quoteIs === 1 ? price * quoteUsd : quoteUsd / price;
}

// v4 PositionManager.poolKeys(bytes25): the key of any pool it has minted a position in. bytes25 is
// the pool id's first 25 bytes, left-aligned. The key must hash back to the id; false = not registered.
export const poolKeysCall = (positionManager, id) => ({ target: positionManager, data: selector('poolKeys(bytes25)') + lower(id).replace(/^0x/, '').slice(0, 50).padEnd(64, '0') });
export function readPoolKey(r, id) {
  if (!r || !r.ok) return null;
  const w = decodeWords(r.data);
  if (!w || w.length < 5) return null;
  const key = { currency0: toAddress(w[0]), currency1: toAddress(w[1]), fee: Number(w[2]), tickSpacing: Number(signed(w[3])), hooks: toAddress(w[4]) };
  if (key.tickSpacing === 0) return false;
  return v4PoolId(key) === lower(id) ? key : false;
}

// ModifyLiquidity(PoolId indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)
export function decodeModifyLiquidity(log) {
  const t = log?.topics, d = decodeWords(log?.data);
  if (!t || t.length < 2 || lower(t[0]) !== TOPICS.modifyLiquidity || !d || d.length < 3) return null;
  return { id: lower(t[1]), sender: t[2] ? toAddress(BigInt(t[2])) : null, tickLower: Number(signed(d[0])), tickUpper: Number(signed(d[1])), liquidityDelta: signed(d[2]), salt: d[3] != null ? d[3].toString(16) : '0', block: hexNum(log.blockNumber) };
}

// Fees above 1% are not a market (traps and mistakes); dynamic-fee pools are judged by their hook.
export const extremeFee = (fee) => fee !== DYNAMIC_FEE && fee > 10000;

// A pool chosen this pass whose state or liquidity map came back unread (or failed a check) is not dropped from live.json
// (15 Dec 2026, missing is never zero: a pass that missed two tracked pools showed them gone): its entry from the previous
// pass stays, marked stale with the moment of its last read, while that read is under maxAgeMs old; older, it is left out
// as before. chosen: the ids the pass chose; out: the entries it made; prev: the previous live.json. → the entries to add.
export const STALE_MAX_MS = 2 * 3600e3;
// The limit at a slower pace (everyH: hours between scans, SCAN_EVERY_H from loop.yml's economy pace): the last scan's entry still
// stands in for a missed read, once (8 hours between scans → 10), else one missed read would take a pool off the page for hours.
export const staleMaxMs = (everyH) => (Number.isFinite(everyH) && everyH > 0 ? Math.max(STALE_MAX_MS, (everyH + 2) * 3600e3) : STALE_MAX_MS);
export function carryStale(out, { chosen = [], prev = null, now, maxAgeMs = STALE_MAX_MS } = {}) {
  const have = new Set((out || []).map((x) => x.id)), prevBy = new Map((prev?.pools || []).map((x) => [x.id, x]));
  const carried = [];
  for (const id of new Set(chosen)) {
    if (have.has(id)) continue;
    const pp = prevBy.get(id);
    if (!pp) continue;
    const at = Number.isFinite(pp.stale) ? pp.stale : prev?.t;
    if (!(Number.isFinite(at) && Number.isFinite(now) && now - at < maxAgeMs)) continue;
    carried.push({ ...pp, stale: at });
  }
  return carried;
}
