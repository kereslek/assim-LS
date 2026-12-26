// Exact fees (the owner's pick, 14 Nov 2026): each pool's LP fees per UTC day summed from its own swap events,
// history.json y src 's' (docs/DATA.md). The fee counters' day (Δ feeGrowth × liquidity, src 'x') mis-states a day
// on which a large LP adds or removes liquidity, since one liquidity figure stands for the whole interval; the
// swaps do not depend on liquidity at all.
//
// A day's LP fees = Σ over its swaps of the input amount × the swap's fee rate × (1 − the protocol's share), plus
// v3 flash-loan fees (less the protocol's share) and v4 donations, which also go to the LPs (lib/swaps.mjs signs:
// a v3 pool's positive amount is paid in; v4's PoolManager reports the trader's side, negative = paid in).
//   - Uniswap v3: the pool's tier; the protocol keeps 1/N of the fee (slot0.feeProtocol, one nibble per input
//     token), read at the block before the day and followed through the day's SetFeeProtocol events.
//   - PancakeSwap v3: the pool's tier; each Swap event carries the protocol's part itself (lp = fee − that part).
//   - Uniswap v4: the Swap event carries the swap's whole fee (dynamic fees included); the protocol's part is
//     slot0.protocolFee for the direction (12 bits each), followed through ProtocolFeeUpdated events.
//   The setting read at the block before the day, carried through the day's own change events, must arrive at the
//   setting read at the day's last block: anything else means a change was missed, and the day is not exact.
// A day counts only when every one of its blocks was read: the day's first and last block found from block
// timestamps (the first block at or after 00:00 UTC, and the block before the next day's first), every log chunk
// in between read (lib/logs-adaptive.mjs: an unread stretch is null, never "no events"), and the pool's state read at
// both ends. Anything less leaves the day unread (null), never a partial sum.
// A UTC day is read once, 30 minutes after it ended (EXACT.settleMs), and kept in snapshots.json `sx` (sealed); a
// day held is never read again. Newest days first, the pools in the order the dashboard ranks them (gem first),
// up to a year back and never before a pool existed, within each chain's per-pass caps (lib/chains.mjs caps.exact).
// Never past the chain's archive reach (Base, lib/chains.mjs archiveDays): a day whose start state the archive nodes no
// longer serve is not asked (it would only fail); it stays null, counted in the stats as `past`.
// Each day's fees are kept as [q, px] like the deep record (lib/feehist.mjs): q = token1 raw units with token0's
// side converted at px, px = token1 raw per token0 raw at the day's end (the pool's own price at its last block).
// Pure, except chainIo (the chain reads, through the scan's public nodes).
import { topic } from './keccak.mjs';
import { decodeWords, encodeCall } from './abi.mjs';
import { decodeSwap, decodeExtra, swapFees, SWAP_TOPICS, EXTRA_TOPICS } from './swaps.mjs';
import { v3ProtocolCut, readV3Slot0, readV4Slot0, readUint, v4Slot0Call } from './pools.mjs';
import { makeRpc, mapLimit } from './rpc.mjs';
import { makeMulticall, MULTICALL3 } from './multicall.mjs';
import { capRpc, makeBudget } from './budget.mjs';
import { feeGrowthCalls, readFeeGrowth } from './maps.mjs';
import { logsAdaptive } from './logs-adaptive.mjs';
import { blockAtTime } from './chains.mjs';
import { inLane } from './keyrpc.mjs';

const DAY = 86400e3;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const sig = (x, n) => (isNum(x) ? Number(x.toPrecision(n)) : null);
const dayOf = (t) => Math.floor(t / DAY);
const hexNum = (x) => (typeof x === 'number' ? x : parseInt(x, 16));

export const EXACT = Object.freeze({
  days: 365, // the fee history's year (lib/feehist.mjs FEEHIST.days)
  settleMs: 30 * 60e3, // a day is read once it ended 30 minutes ago
  group: 40, // pools per log filter, as the scan's 24 h read (v3-style ones at most lib/chains.mjs logAddrs)
  // and at most this many swaps a day per filter (each pool's 24 h swap count from the scan, w): a probe (diag tiers,
  // 21 Nov 2026) read one day of 40 busy pools (65,430 logs) in 83 s, over the 60 s a pass gives Ethereum's exact fees;
  // a job the cap cuts is read again from its start next pass, newest day first, so such a group held its slot every
  // pass and its light pools never got a day. At the probe's pace (about 800 logs a second) 15,000 takes about 20 s;
  // a pool busier than that is a group of its own, the light pools around it stay in groups of 40.
  maxWeight: 15000,
  stopAfter: 3, // unread jobs in a row: the rest wait for the next pass
  // at most this long a job (one day of one group): a job that runs past it is left for a later pass, not unread, and its
  // slot moves on (15 Dec 2026: a day too heavy to read within a pass, tried first every pass, held a slot all pass long).
  // jobCaps: the cap by the passes its pool-days were already tried without a read (0, 1, 2 or more; within the pass's own
  // budget): a day slower than 25 s to read (a thin 1% v4 pool's, the probe of 15 Dec 2026: 6 of 7 past 25 s) gets longer
  // each time instead of being cut at the same point forever
  jobMs: 25e3,
  jobCaps: Object.freeze([25e3, 60e3, 120e3]),
  chronic: 3, // tries without a read after which a pool-day waits behind everything (the longest cap had its turn)
  recent: 32, // the days planDays reads first: the windows' 30 days and their edges
  concurrency: 2,
  keepMs: 30 * DAY, // a pool not scanned for 30 days leaves the cache
  maxSteps: 24, // block-timestamp reads to find one day's first block
});

// The explorer's cross-check (exactFeesChain): a candidate pool has minW..maxW swaps a day (busy enough that the RPC's chunks
// carry logs, light enough for two explorer calls), at most `tries` candidates, each RPC read within `ms` of the pass;
// `reserve` calls are kept for it when the explorer's jobs are put first.
export const EXACT_XC = Object.freeze({ minW: 1, maxW: 600, tries: 2, ms: 15e3, reserve: 4 });

// The fee-setting changes a day's log read carries alongside the swaps.
export const SETTING_TOPICS = Object.freeze({
  v3: topic('SetFeeProtocol(uint8,uint8,uint8,uint8)'), // Uniswap v3 pool: old0, old1, new0, new1 (nibbles)
  pcs3: topic('SetFeeProtocol(uint32,uint32,uint32,uint32)'), // PancakeSwap v3 pool: old0, old1, new0, new1 (/10,000)
  v4: topic('ProtocolFeeUpdated(bytes32,uint24)'), // v4 PoolManager, topic1 = pool id: the new protocolFee
});

// A fee-setting change → { kind: 'setting', v, dex, pool, old (null for v4: the event carries only the new value),
// value (packed as slot0 holds it), block, logIndex }; null for anything else.
export function decodeSetting(log) {
  const t = log?.topics, d = decodeWords(log?.data);
  if (!t || !d) return null;
  const t0 = String(t[0]).toLowerCase(), at = { block: hexNum(log.blockNumber), logIndex: hexNum(log.logIndex) };
  if ((t0 === SETTING_TOPICS.v3 || t0 === SETTING_TOPICS.pcs3) && d.length >= 4) {
    const pcs = t0 === SETTING_TOPICS.pcs3, k = pcs ? 65536 : 16, n = d.map(Number);
    if (n.slice(0, 4).some((x) => !(x >= 0 && x < k))) return null;
    return { kind: 'setting', v: 3, dex: pcs ? 'pancakeswap' : 'uniswap', pool: String(log.address).toLowerCase(), old: n[0] + n[1] * k, value: n[2] + n[3] * k, ...at };
  }
  if (t0 === SETTING_TOPICS.v4 && d.length >= 1 && t[1]) return { kind: 'setting', v: 4, dex: 'uniswap', pool: String(t[1]).toLowerCase(), old: null, value: Number(d[0] & 0xffffffn), ...at };
  return null;
}

// The log filter of one job: v3-style pools by address, v4 pools by id on the PoolManager.
export function filterOf(v, ids, poolManager) {
  return v === 4 ? { address: poolManager, topics: [[SWAP_TOPICS.v4, EXTRA_TOPICS.donate, SETTING_TOPICS.v4], ids] }
    : { address: ids, topics: [[SWAP_TOPICS.v3, SWAP_TOPICS.pcs3, EXTRA_TOPICS.flash, SETTING_TOPICS.v3, SETTING_TOPICS.pcs3]] };
}

// The events a job's log read keeps, by kind (topic0 sets of filterOf): the explorer's fallback reads a pool's every event and
// keeps these (lib/etherscan.mjs makeExplorerLogs), so both sources hand dayFees the same events.
export const FILTER_TOPICS = Object.freeze({ v3: Object.freeze(filterOf(3, []).topics[0]), v4: Object.freeze(filterOf(4, [], null).topics[0]) });

// Decoded events per pool (ascending; a log seen twice counted once): Map(id → [event]).
export function eventsByPool(logs) {
  const out = new Map(), seen = new Set();
  for (const l of logs || []) {
    const k = `${l?.transactionHash}:${hexNum(l?.logIndex)}:${hexNum(l?.blockNumber)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const s = decodeSwap(l), e = s ? { ...s, kind: 'swap' } : decodeExtra(l) ?? decodeSetting(l);
    if (!e) continue;
    if (!out.has(e.pool)) out.set(e.pool, []);
    out.get(e.pool).push(e);
  }
  for (const evs of out.values()) evs.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  return out;
}

// One pool's day from its events and its state at both ends.
//   pool   { v, dex, fee } (fee = the v3 tier in pips; v4 reads each swap's own)
//   events the pool's events in the day's blocks (eventsByPool), ascending
//   start  the state at the block before the day: { setting, sqrtPriceX96 } | false (not there yet) | null (unread)
//   end    the state at the day's last block, likewise
// → { kind: 'day', q, px, swaps, vq } | { kind: 'unborn' } (not there by the day's end: no row) | { kind: 'unread', why }.
// vq = the day's volume, Σ each swap's input amount (the fee included, as lib/swaps.mjs summarize counts it), in token1
// raw units with token0's side converted at px (history.json yv 's', lib/tvlhist.mjs); null when token0's side can't be
// converted.
export function dayFees(pool, events, { start, end } = {}) {
  if (end === false) return { kind: 'unborn' };
  if (start == null || end == null || end.setting == null) return { kind: 'unread', why: 'state' };
  const evs = events || [], sets = evs.filter((e) => e.kind === 'setting');
  // the setting in force before the day's first change: the day's start; a pool created during the day: the first
  // change's old value (v4's events carry none: unread), or with no change the setting at the day's end
  let cur = start !== false ? start.setting : sets.length ? sets[0].old : end.setting;
  if (cur == null) return { kind: 'unread', why: 'setting' };
  const f = [0n, 0n], vol = [0n, 0n], one = [0n, 0n]; // one: the part of f no swap paid (flash loans, donations)
  let swaps = 0;
  for (const e of evs) {
    if (e.kind === 'setting') { if ((e.dex ?? 'uniswap') !== (pool.dex ?? 'uniswap') || e.v !== pool.v) return { kind: 'unread', why: 'venue' }; cur = e.value; continue; }
    if (e.kind === 'flash' || e.kind === 'donate') {
      if (e.v !== pool.v) return { kind: 'unread', why: 'venue' };
      for (const i of [0, 1]) {
        const paid = BigInt(e.paid?.[i] ?? 0n);
        if (paid <= 0n) continue;
        if (e.kind === 'donate') { f[i] += paid; one[i] += paid; continue; }
        const c = v3ProtocolCut(cur, i, pool.dex ?? 'uniswap');
        if (!c) return { kind: 'unread', why: 'setting' };
        const lp = paid - (paid * c.num) / c.den;
        f[i] += lp; one[i] += lp;
      }
      continue;
    }
    if (e.kind !== 'swap' || e.in == null) continue; // no input side: nothing was charged
    if (e.v !== pool.v || (pool.v === 3 && (e.dex ?? 'uniswap') !== (pool.dex ?? 'uniswap'))) return { kind: 'unread', why: 'venue' };
    let lp;
    if (pool.v === 3 && e.dex === 'pancakeswap' && Array.isArray(e.protocolFees)) {
      if (pool.fee == null) return { kind: 'unread', why: 'fee' };
      const total = (BigInt(e.amountIn) * BigInt(pool.fee)) / 1000000n, prot = BigInt(e.protocolFees[e.in]);
      lp = total > prot ? total - prot : 0n;
    } else {
      const r = swapFees(e, pool.v === 3 ? { fee: pool.fee, feeProtocol: cur, dex: pool.dex ?? 'uniswap' } : { protocolFee: cur });
      if (!r) return { kind: 'unread', why: 'fee' };
      lp = r.lp;
    }
    f[e.in] += lp;
    vol[e.in] += BigInt(e.amountIn);
    swaps++;
  }
  // the day's changes must lead to the setting read at its end: otherwise a change was missed
  if (cur !== end.setting) return { kind: 'unread', why: 'setting' };
  const sp = end.sqrtPriceX96 != null && BigInt(end.sqrtPriceX96) > 0n ? BigInt(end.sqrtPriceX96) : null;
  const px = sp == null ? null : (Number(sp) / 2 ** 96) ** 2;
  if (px == null && f[0] > 0n) return { kind: 'unread', why: 'price' };
  const vq = px == null && vol[0] > 0n ? null : sig(Number(vol[0]) * (px ?? 0) + Number(vol[1]), 6);
  // the split (11 Dec 2026): each token's raw amount, so a day whose pool price was off market can be valued at the market's
  // (lib/sanity.mjs marketValue) without that price
  return { kind: 'day', q: sig(Number(f[0]) * (px ?? 0) + Number(f[1]), 6), px: px == null ? null : sig(px, 6), swaps, vq,
    f0: sig(Number(f[0]), 6), f1: sig(Number(f[1]), 6), v0: sig(Number(vol[0]), 6), v1: sig(Number(vol[1]), 6),
    // the part of the fees no swap paid (25 Dec 2026): only on a day that had one
    ...(one[0] > 0n || one[1] > 0n ? { x0: sig(Number(one[0]), 6), x1: sig(Number(one[1]), 6) } : {}) };
}
// A day's cache entry: [q, px] or [q, px, vq] as before; with the split [q, px, vq|null, f0, f1, v0, v1]; a day with fees no
// swap paid (flash loans, donations; read from 25 Dec 2026) carries them too: [..., x0, x1], raw units inside f0 and f1.
export function sxEntry(r) {
  const base = r.vq == null ? [r.q, r.px] : [r.q, r.px, r.vq];
  if (!isNum(r.f0) || !isNum(r.f1)) return base;
  const one = isNum(r.x0) && isNum(r.x1) && (r.x0 > 0 || r.x1 > 0) ? [r.x0, r.x1] : [];
  return [r.q, r.px, r.vq ?? null, r.f0, r.f1, isNum(r.v0) ? r.v0 : null, isNum(r.v1) ? r.v1 : null, ...one];
}

// The pool states a multicall answered at one block: answers[0] = the block's timestamp (Multicall3), then one
// slot0 per pool, then (when asked: chainIo) each pool's fee-growth counters (lib/maps.mjs feeGrowthCalls: two for a
// v3-style pool, one for v4). → Map(id → { setting, sqrtPriceX96, fg: [fg0, fg1] | null } | false | null), or null when the
// timestamp is unread or outside [lo, hi] (s): a node that answers an old block with today's state is not that block's state.
export function readStates(pools, answers, [lo, hi] = [-Infinity, Infinity]) {
  const ts = readUint(answers?.[0]);
  if (ts == null || Number(ts) < lo || Number(ts) > hi) return null;
  const out = new Map();
  let k = pools.length + 1; // the fee-growth answers, in the pools' order
  const fgOf = (p) => { const n = p.v === 3 ? 2 : 1, a = answers.slice(k, k + n); k += n; return a.length === n ? { fg: readFeeGrowth(p, a) } : {}; }; // not asked: no fg
  pools.forEach((p, i) => {
    const a = answers[i + 1], fg = fgOf(p);
    if (p.v === 3) {
      if (a?.ok === true && (decodeWords(a.data) || [null]).length === 0) { out.set(p.id, false); return; } // no code yet
      const s = readV3Slot0(a);
      out.set(p.id, s == null ? null : s.sqrtPriceX96 === 0n ? false : { setting: s.feeProtocol, sqrtPriceX96: s.sqrtPriceX96, ...fg });
      return;
    }
    const s = readV4Slot0(a);
    out.set(p.id, s === false ? false : s == null ? null : { setting: s.protocolFee, sqrtPriceX96: s.sqrtPriceX96, ...fg });
  });
  return out;
}

// A quiet day (15 Dec 2026): the pool's price, both fee-growth counters and its fee setting the same at the day's last block
// as at the block before it. No swap (each moves the price and the counter it pays into), no donation and no flash loan
// (each moves a counter) happened: its LP fees are a read 0, with no log to read. A day whose logs came back unread every
// pass (an empty answer the only node serving logs can't have confirmed) headed the exact-day queue every pass.
export const quietDay = (start, end) => !!(start && end && Array.isArray(start.fg) && Array.isArray(end.fg) && start.fg.every((x) => typeof x === 'bigint') && end.fg.every((x) => typeof x === 'bigint')
  && BigInt(start.sqrtPriceX96) === BigInt(end.sqrtPriceX96) && start.fg[0] === end.fg[0] && start.fg[1] === end.fg[1] && start.setting === end.setting);

// The first block whose timestamp is at or after T (s). blockTs(b) → s | null; guess: a block near it; spb: seconds
// a block (a lower bound on Ethereum, where missed slots only lengthen the gaps); head: the newest block. Brackets T
// from the guess, then narrows by interpolation, halving whenever that did not halve the bracket.
// → block, or null (a read failed, T lies past the head, or no answer within maxSteps reads).
export async function firstBlockAt(blockTs, T, { guess, spb, head, maxSteps = EXACT.maxSteps } = {}) {
  let lo = null, hi = null, b = Math.max(1, Math.min(head, Math.round(guess))), width = null, halve = false;
  for (let k = 0; k < maxSteps; k++) {
    const ts = await blockTs(b);
    if (!isNum(ts)) return null;
    if (ts >= T) { if (!hi || b < hi.b) hi = { b, ts }; } else if (!lo || b > lo.b) lo = { b, ts };
    if (lo && hi) {
      if (hi.b - lo.b <= 1) return hi.b;
      const w = hi.b - lo.b;
      halve = width != null && w > width / 2;
      width = w;
      let m = halve ? Math.floor((lo.b + hi.b) / 2) : lo.b + Math.ceil(((T - lo.ts) / (hi.ts - lo.ts)) * w);
      b = Math.min(hi.b - 1, Math.max(lo.b + 1, m));
    } else if (hi) {
      if (hi.b <= 1) return hi.b;
      b = Math.max(1, hi.b - Math.max(1, Math.ceil((hi.ts - T) / spb) + 1));
    } else {
      if (lo.b >= head) return null; // T is past the newest block
      b = Math.min(head, lo.b + Math.max(1, Math.ceil((T - lo.ts) / spb)));
    }
  }
  return null;
}

// ---- the days a time window counts (lib/windows.mjs pool.exact; the APR audit of 14 Dec 2026) --------------------------

// A pool's exact days as a window counts them: Map(UTC day ms → [a0, a1], raw units per token), valued by the window at
// its own prices like the fee counters' amounts (lib/windows.mjs). e = the pool's cache entry (sxEntry shapes):
//   - a day with the split (f0, f1: read from 11 Dec 2026) → [f0, f1]: no pool price in it
//   - a day of 0 → [0, 0] (read, nothing earned: a real 0)
//   - a day with q only (token0's side converted at px, the pool's own price at the day's end) → [0, q], only when px was
//     within `band` of the market that day (mkt(day ms) → the market's token1 per token0 in human units, lib/sanity.mjs
//     marketBook pxOn; rule 12); without a market reference that day, or off it, the day is left to the counters
// A day not held (unread) is absent, never 0. from: the first day wanted (ms).
export function windowDays(e, { d0, d1, mkt = () => null, band = 0.1, from = -Infinity } = {}) {
  const out = new Map();
  for (const [d, v] of e?.d instanceof Map ? e.d : []) {
    if (!(d >= from) || !Array.isArray(v)) continue;
    const [q, px] = v;
    if (!isNum(q) || q < 0) continue;
    if (isNum(v[3]) && isNum(v[4]) && v[3] >= 0 && v[4] >= 0) { out.set(d, [v[3], v[4]]); continue; }
    if (q === 0) { out.set(d, [0, 0]); continue; }
    if (!Number.isInteger(d0) || !Number.isInteger(d1) || !isNum(px) || px <= 0) continue;
    const m = mkt(d), pxH = px * 10 ** (d0 - d1);
    if (!isNum(m) || m <= 0 || Math.abs(pxH / m - 1) > band) continue;
    out.set(d, [0, q]);
  }
  return out;
}

// The volume and the one-off fees of the days windowDays counts (days: its result), raw units per token (25 Dec 2026):
//   vol  Map(day → [v0, v1]): Σ each swap's input amount; a day held only as token1 totals [0, vq]; a day read before the volume
//        was summed is absent (its volume is then worked out from its fees, as before)
//   one  Map(day → [x0, x1]): the part of the day's LP fees no swap paid (v3 flash loans, v4 donations), only the days with one.
//        Recorded with the days read from 25 Dec 2026. On an older day of a fixed-fee pool it is worked out where there can be
//        no doubt: fees above volume × the WHOLE fee tier (more than its swaps could have paid with no protocol cut at all),
//        less volume × the LPs' rate. A dynamic-fee pool's older days are never judged (its fee that day is not known).
// feeTier: the fee a swap pays (fraction), keeps: the LPs' share per token side; both null for a dynamic fee.
export function windowExtras(e, days, { feeTier = null, keeps = null } = {}) {
  const vol = new Map(), one = new Map(), k = Array.isArray(keeps) ? keeps : [keeps, keeps], known = isNum(feeTier) && feeTier > 0 && k.every(isNum);
  for (const [d, f] of days || []) {
    const v = e?.d?.get(d);
    if (!Array.isArray(v)) continue;
    const split = isNum(v[3]) && isNum(v[4]), w = split ? (isNum(v[5]) && isNum(v[6]) ? [v[5], v[6]] : null) : isNum(v[2]) ? [0, v[2]] : null;
    if (w) vol.set(d, w);
    if (split && isNum(v[7]) && isNum(v[8])) { if (v[7] > 0 || v[8] > 0) one.set(d, [v[7], v[8]]); continue; }
    if (!w || !known) continue;
    const mean = (k[0] + k[1]) / 2, x = [0, 1].map((i) => (f[i] > w[i] * feeTier * ONE_OFF_SLACK ? f[i] - w[i] * feeTier * (split ? k[i] : mean) : 0));
    if (x[0] > 0 || x[1] > 0) one.set(d, x);
  }
  return { vol, one };
}
const ONE_OFF_SLACK = 1.02; // the caches keep 6 digits and the fee is cut to whole units per swap: 2% above the tier is a real excess

// The last 24 hours' swap replay as the windows take it (lib/windows.mjs pool.replay; the APR audit's follow-up, 15 Dec 2026):
// the scan's own read of the day's swaps (step 3), each swap's LP fee (lib/swaps.mjs swapFees: the protocol's part out, as
// p.fees24h) and each v3 flash loan's (less the protocol's part) or v4 donation's payment to the LPs, in raw units of its
// token, at its block's moment (timeOf(block) → ms). meta: the pool's fee settings as summarize reads them. → { from, to,
// swaps: [{ t, raw: [a0, a1], vol: [v0, v1] }] } ascending (vol: the swap's input amount; a flash loan or donation: one: 1, no
// volume), or null when any fee or moment can't be worked out (a replay that is not whole
// is no replay: the counters stand) or the read was not made (swaps null).
export function replayOf(swaps, extras, meta, { timeOf, from, to } = {}) {
  if (!Array.isArray(swaps) || !meta || typeof timeOf !== 'function' || !isNum(from) || !isNum(to) || !(to > from)) return null;
  const out = [];
  for (const s of swaps) {
    if (!s || s.in == null) continue; // no input side: nothing was charged
    const f = swapFees(s, meta), t = timeOf(s.block);
    if (!f || !isNum(t)) return null;
    const a = Number(s.amountIn);
    out.push({ t, raw: s.in === 0 ? [Number(f.lp), 0] : [0, Number(f.lp)], vol: s.in === 0 ? [a, 0] : [0, a] });
  }
  for (const e of extras || []) {
    const t = timeOf(e?.block);
    if (!isNum(t) || (e.kind !== 'donate' && e.kind !== 'flash')) return null;
    const raw = [0, 0];
    for (const i of [0, 1]) {
      const paid = BigInt(e.paid?.[i] ?? 0n);
      if (paid <= 0n) continue;
      if (e.kind === 'donate') { raw[i] = Number(paid); continue; }
      const c = v3ProtocolCut(meta.feeProtocol, i, meta.dex ?? 'uniswap');
      if (!c) return null;
      raw[i] = Number(paid - (paid * c.num) / c.den);
    }
    out.push({ t, raw, vol: [0, 0], one: 1 });
  }
  return { from, to, swaps: out.sort((a, b) => a.t - b.t) };
}

// ---- the cache (snapshots.json sx) ---------------------------------------------------------------------------

// { p: Map(id → { c: chain, t: last scanned ms, d: Map(UTC day ms → [q, px], [q, px, vq] or [q, px, vq|null, f0, f1, v0, v1]),
//   s0: first possible day ms | null }),
//   b: Map(chain → Map(UTC day ms → the day's first block)) }
//   u: Map("<id>|<UTC day ms>" → n) the pool-days whose job came back unread, or ran past its own cap (jobMs), n passes since
//      they were last read; planDays puts them behind the days never tried (15 Dec 2026, below)
export const emptyCache = () => ({ p: new Map(), b: new Map(), u: new Map() });

const columns = (m, from) => {
  const ds = [...m.keys()].filter((d) => d >= from).sort((a, b) => a - b);
  const d0 = ds.length ? ds[0] : null, n = ds.length ? Math.round((ds.at(-1) - d0) / DAY) + 1 : 0;
  return { ds, d0, n };
};
// sx: { p: { "<id>": { c, t, d0, q: [<n|null>], px: [<n|null>], v?: [<n|null>], f0?, f1?, v0?, v1?: [<n|null>], s0? } },
// b: { "<chain>": { d0, n: [<block|null>] } } }, the last 366 days; a pool not scanned for keepMs is dropped. v = the day's
// swap volume (vq), only when a day has one: days read before it was summed (14 Nov 2026) have none, and are never read
// again (their volume is the candle's). f0, f1, v0, v1 = the split (fees and volume in each token's raw units), only when a
// day has it: days read before 11 Dec 2026 have none (null). x0, x1 = the part of f0, f1 no swap paid (flash loans, donations),
// only when a day read from 25 Dec 2026 had one.
const SPLIT = ['f0', 'f1', 'v0', 'v1'], ONE = ['x0', 'x1'];
export function packSx(cache, { now, keepMs = EXACT.keepMs, days = EXACT.days } = {}) {
  const from = (dayOf(now) - days - 1) * DAY, p = {}, b = {};
  for (const [id, e] of cache?.p || []) {
    if (!e || !(now - (e.t ?? 0) < keepMs)) continue;
    const { ds, d0, n } = columns(e.d || new Map(), from), q = new Array(n).fill(null), px = new Array(n).fill(null), vq = new Array(n).fill(null);
    const sp = SPLIT.map(() => new Array(n).fill(null)), xs = ONE.map(() => new Array(n).fill(null));
    for (const d of ds) {
      const i = Math.round((d - d0) / DAY), v = e.d.get(d);
      q[i] = v[0]; px[i] = v[1]; vq[i] = isNum(v[2]) ? v[2] : null;
      if (isNum(v[3]) && isNum(v[4])) SPLIT.forEach((_, k) => { sp[k][i] = isNum(v[3 + k]) ? v[3 + k] : null; });
      if (isNum(v[7]) && isNum(v[8])) ONE.forEach((_, k) => { xs[k][i] = v[7 + k]; });
    }
    const split = { ...(sp[0].some((x) => x != null) ? Object.fromEntries(SPLIT.map((k, j) => [k, sp[j]])) : {}), ...(xs[0].some((x) => x != null) ? Object.fromEntries(ONE.map((k, j) => [k, xs[j]])) : {}) };
    p[id] = { c: e.c ?? null, t: e.t, d0, q, px, ...(vq.some((x) => x != null) ? { v: vq } : {}), ...split, ...(isNum(e.s0) ? { s0: e.s0 } : {}) };
  }
  for (const [chain, m] of cache?.b || []) {
    const { ds, d0, n: len } = columns(m, from), n = new Array(len).fill(null);
    for (const d of ds) n[Math.round((d - d0) / DAY)] = m.get(d);
    if (len) b[chain] = { d0, n };
  }
  // the pool-days tried and not read (planDays): only for pools kept and days inside the year
  const u = {};
  for (const [k, n] of cache?.u || []) { const [id, d] = k.split('|'); if (p[id] && Number(d) >= from && Number.isInteger(n) && n > 0) u[k] = n; }
  return { p, b, ...(Object.keys(u).length ? { u } : {}) };
}
// The cache back from snapshots.json; anything malformed is dropped (read again), never a guess.
export function unpackSx(o) {
  const c = emptyCache();
  for (const [id, e] of Object.entries(o?.p && typeof o.p === 'object' ? o.p : {})) {
    if (!e || !isNum(e.t) || !Array.isArray(e.q) || !Array.isArray(e.px) || e.q.length !== e.px.length || (e.q.length && !(isNum(e.d0) && e.d0 % DAY === 0))) continue;
    const d = new Map(), vs = Array.isArray(e.v) && e.v.length === e.q.length ? e.v : null;
    const sp = SPLIT.every((k) => Array.isArray(e[k]) && e[k].length === e.q.length) ? SPLIT.map((k) => e[k]) : null; // a malformed split is left out
    const xs = sp && ONE.every((k) => Array.isArray(e[k]) && e[k].length === e.q.length) ? ONE.map((k) => e[k]) : null;
    const ok = (x) => isNum(x) && x >= 0;
    e.q.forEach((q, i) => {
      const px = e.px[i], v = vs?.[i];
      if (!(isNum(q) && q >= 0 && (px == null || (isNum(px) && px > 0)))) return;
      const base = isNum(v) && v >= 0 ? [q, px ?? null, v] : [q, px ?? null];
      d.set(e.d0 + i * DAY, sp && ok(sp[0][i]) && ok(sp[1][i]) ? [q, px ?? null, ok(v) ? v : null, sp[0][i], sp[1][i], ok(sp[2][i]) ? sp[2][i] : null, ok(sp[3][i]) ? sp[3][i] : null, ...(xs && ok(xs[0][i]) && ok(xs[1][i]) ? [xs[0][i], xs[1][i]] : [])] : base);
    });
    c.p.set(id, { c: typeof e.c === 'string' ? e.c : null, t: e.t, d, s0: isNum(e.s0) ? e.s0 : null });
  }
  for (const [chain, e] of Object.entries(o?.b && typeof o.b === 'object' ? o.b : {})) {
    if (!e || !Array.isArray(e.n) || (e.n.length && !(isNum(e.d0) && e.d0 % DAY === 0))) continue;
    const m = new Map();
    e.n.forEach((x, i) => { if (Number.isSafeInteger(x) && x > 0) m.set(e.d0 + i * DAY, x); });
    c.b.set(chain, m);
  }
  for (const [k, n] of Object.entries(o?.u && typeof o.u === 'object' ? o.u : {})) if (/^0x[0-9a-f]+\|\d+$/.test(k) && Number.isInteger(n) && n > 0) c.u.set(k, n);
  return c;
}

// ---- the plan and the pass -------------------------------------------------------------------------------------

// The first UTC day (index) a pool can have: the year's first, its creation day, the day after a read found it not
// there by a day's end (s0).
// The first UTC day (index) whose state at its start an archive with this reach (ms) still serves at `now`: the
// block before 00:00 may be up to an hour older (the state read's range), so the day's start minus an hour within it.
export const reachFirstDay = (now, reachMs) => (isNum(reachMs) ? Math.ceil((now - reachMs + 3600e3) / DAY) : null);

const firstDay = (p, e, first) => Math.max(first, isNum(p.createdAt) ? dayOf(p.createdAt) : -Infinity, isNum(e?.s0) ? dayOf(e.s0) : -Infinity);
// Whether the pool is known to have existed before moment m (ms): a held day that ended by then, or its creation time or first
// stored state more than an hour before (the state reads at a day's ends may be up to an hour older than the boundary).
export const existedBefore = (p, e, m) => (isNum(p?.seenAt) && p.seenAt < m - 3600e3) || (isNum(p?.createdAt) && p.createdAt < m - 3600e3) || [...(e?.d?.keys() || [])].some((d) => d + DAY <= m);

// Pools in order cut into groups of at most `group`, whose weights (w: swaps a day, unknown = 0) sum to at most maxWeight;
// a pool heavier than that alone. The order is kept.
export function cutGroups(pools, { group = EXACT.group, maxWeight = EXACT.maxWeight } = {}) {
  const out = [];
  let g = [], w = 0;
  for (const p of pools) {
    const pw = isNum(p.w) && p.w > 0 ? p.w : 0;
    if (g.length && (g.length >= group || w + pw > maxWeight)) { out.push(g); g = []; w = 0; }
    g.push(p); w += pw;
  }
  if (g.length) out.push(g);
  return out;
}

// The jobs this chain's pools need: for each UTC day from `last` back to `first` (indices), the pools still missing
// it, in the given order, cut into groups by kind (v3-style by address, v4 by id): at most `group` pools and maxWeight
// swaps a day each (cutGroups). Newest days first within five bands (15 Dec 2026): the days inside the windows' span
// (`recent` days back from `last`) never tried, then those tried without a read fewer than `chronic` times (cache.u;
// every day of a pool with any such day counts as tried once; each asked alone, its cap longer each time); the year's older days
// likewise; then every pool-day tried twice or more without a read, last. Before, newest first alone: every pass started
// on the same days that never read within it (a day too heavy for the pass, tried first each time), and the days behind
// them were never asked: a thin 1% v4 pool's cache held nothing before the day the reader first met it, so its 30-day window read
// the counters for 17 of its days. → { jobs: [{ day (ms), v, pools, band }], wanted (pool-days) }.
// addrs: the most addresses one log query may carry (lib/chains.mjs logAddrs), so a v3-style group holds no more.
export function planDays(pools, cache, { last, first, group = EXACT.group, addrs = group, maxWeight = EXACT.maxWeight, recent = EXACT.recent, chronic = EXACT.chronic } = {}) {
  const bands = [[], [], [], [], []];
  let wanted = 0;
  const from = new Map(pools.map((p) => [p.id, firstDay(p, cache?.p.get(p.id), first)]));
  // a pool any of whose days was tried without a read: its days never tried count as tried once (whatever stopped one of
  // its days, an empty answer nobody confirms or a day too heavy, most likely stops the others: they wait behind the rest)
  const failed = new Set([...(cache?.u?.keys() || [])].map((k) => k.split('|')[0]));
  // 0: never tried; 1: tried and not read fewer than `chronic` times (its cap grows with each, exactFeesChain); 2: chronic
  const tries = (p, t) => { const n = Math.max(cache?.u?.get(`${p.id}|${t}`) ?? 0, failed.has(p.id) ? 1 : 0); return n === 0 ? 0 : n < chronic ? 1 : 2; };
  for (let D = last; D >= first; D--) {
    const t = D * DAY, old = last - D >= recent;
    for (const v of [3, 4]) {
      const want = pools.filter((p) => (p.v === 4 ? 4 : 3) === v && D >= from.get(p.id) && !cache?.p.get(p.id)?.d.has(t));
      wanted += want.length;
      for (const n of [0, 1, 2]) {
        const band = n === 2 ? 4 : (old ? 2 : 0) + n;
        // a pool-day tried before is asked alone: one pool that never reads no longer holds the group it shared
        for (const g of cutGroups(want.filter((p) => tries(p, t) === n), { group: n !== 0 ? 1 : v === 3 ? Math.min(group, addrs) : group, maxWeight })) bands[band].push({ day: t, v, pools: g, band });
      }
    }
  }
  return { jobs: bands.flat(), wanted };
}

const tally = (o, k) => { o[k] = (o[k] || 0) + 1; };

// One chain's pass. pools: [{ id, v, dex, fee, createdAt (ms|null), seenAt (ms|null: the earliest moment the pool's own state
// was read with a price, its first stored snapshot row), w (the scan's 24 h swap count|null) }] in the dashboard's order; cache: emptyCache()
// shape, changed in place; io: chainIo(...) or a fake { head, spb, clock(Ts) → block|null, blockTs(b), logs(v, ids,
// from, to) → logs|null, state(pools, block, [lo, hi]) → Map|null }; budget (lib/budget.mjs): the pass stops asking
// once it is spent (what is left waits for the next pass).
// hold: a reason to read nothing this pass (e.g. the chain's own 24 h swap read came back unread: its log nodes are
// struggling), every job left for a later pass.
// reachMs: the chain's archive reach (lib/chains.mjs archiveDays × a day), or null (read back to the year's start).
// → stats: { chain, wanted, jobs, read, unread, left, added, unborn, poolUnread, why, bounds, covered, possible, past, changed, stopped,
//   healed, long (jobs left for running past jobMs) }
//   (past: pool-days of the year not held and past the archive's reach, never asked; covered and possible count the
//   readable days only; healed: first days (s0) dropped as contradicted, below).
// A "not there" state read (slot0 zero, or no code) is a pool's creation only when nothing says it existed before that
// moment: no earlier held day, no creation time or first stored state before it (the APR audit's follow-up, 15 Dec 2026:
// a thin 1% v4 pool's cache held its days only from 5 Dec on, as if it was created that day, though its own snapshot rows go back
// 90 days: one archive answer with a zeroed slot0 at the block before a day made that day its "creation", and every day
// before it was never asked again). A contradicted read is the day's state unread ('state'), and a first possible day
// (s0) that such a read set before is dropped at the next pass, so the days before it are read (missing is never zero).
// explorer (lib/etherscan.mjs makeExplorerLogs; the owner's "yes etherscan", 20 Dec 2026): a job whose pool-days were tried
// without a read, or whose pool has such a day (n ≥ 1 below: the days known to be slow on the log node), reads its logs from
// Etherscan instead, decoded by the same code; such jobs go first, as many as the explorer's calls left this pass cover. Before
// its first day the pass cross-checks the explorer (crossCheck below: one pool-day both sources read now, its swap count and
// fee sums the same) and does not use it otherwise. A job the explorer can't take (no key, its caps, its breaker, the check
// not passed) reads through the RPC as before. xcPools: the cross-check's candidates (default: pools). stats.ex: { read
// (pool-days added from the explorer), failed, left, calls, check: 'ok' | 'fail' | 'none' | null (not needed), mode, off, why }.
export async function exactFeesChain({ chain, pools, cache, now, io, budget = null, hold = null, reachMs = null, days = EXACT.days, settleMs = EXACT.settleMs, group = EXACT.group, maxWeight = EXACT.maxWeight, stopAfter = EXACT.stopAfter, concurrency = EXACT.concurrency, jobMs = EXACT.jobMs, jobCaps = EXACT.jobCaps, makeJobBudget = makeBudget, recent = EXACT.recent, explorer = null, xcPools = null } = {}) {
  const st = { chain, wanted: 0, jobs: 0, read: 0, unread: 0, left: 0, added: 0, unborn: 0, poolUnread: 0, why: {}, bounds: 0, covered: 0, possible: 0, past: 0, changed: false, stopped: null, healed: 0, long: 0 };
  const today = dayOf(now), last = now >= today * DAY + settleMs ? today - 1 : today - 2, year = today - days;
  const reach = reachFirstDay(now, reachMs), first = reach == null ? year : Math.max(year, reach);
  for (const p of pools) {
    const e = cache.p.get(p.id);
    if (e) { e.t = now; e.c = chain; } else cache.p.set(p.id, { c: chain, t: now, d: new Map(), s0: null });
    const x = cache.p.get(p.id);
    if (isNum(x.s0) && existedBefore(p, x, x.s0)) { x.s0 = null; st.healed++; st.changed = true; }
  }
  if (!cache.b.has(chain)) cache.b.set(chain, new Map());
  if (!(cache.u instanceof Map)) cache.u = new Map();
  const failedAtStart = new Set([...cache.u.keys()].map((k) => k.split('|')[0])); // as planDays reads it (a pool's failed day)
  // a pool-day tried and not read: one more pass behind the days never tried (planDays); read: forgotten
  const miss = (p, t) => { const k = `${p.id}|${t}`; cache.u.set(k, (cache.u.get(k) ?? 0) + 1); st.changed = true; };
  const got = (p, t) => { if (cache.u.delete(`${p.id}|${t}`)) st.changed = true; };
  const bmap = cache.b.get(chain), memo = new Map(), stateMemo = new Map();
  const plan = planDays(pools, cache, { last, first, group, addrs: io.addrs ?? group, maxWeight, recent });
  st.wanted = plan.wanted;
  let headTs; // read once, for a guess when nothing nearer is known
  // a chain with a fixed block clock (Base): its clock; else the nearest day start known, else the head's timestamp
  const guessOf = async (Ts) => {
    const c = io.clock ? io.clock(Ts) : null;
    if (isNum(c)) return c;
    let near = null;
    for (const [d, b] of bmap) if (!near || Math.abs(d / 1000 - Ts) < Math.abs(near[0] / 1000 - Ts)) near = [d, b];
    if (near) return near[1] + Math.round((Ts - near[0] / 1000) / io.spb);
    if (headTs === undefined) headTs = await io.blockTs(io.head);
    return isNum(headTs) ? io.head - Math.ceil((headTs - Ts) / io.spb) : null;
  };
  const boundary = (t) => {
    if (bmap.has(t)) return Promise.resolve(bmap.get(t));
    if (!memo.has(t)) memo.set(t, (async () => {
      const g = await guessOf(t / 1000);
      const b = isNum(g) ? await firstBlockAt(io.blockTs, t / 1000, { guess: g, spb: io.spb, head: io.head }) : null;
      if (b != null) { bmap.set(t, b); st.bounds++; st.changed = true; }
      return b;
    })());
    return memo.get(t);
  };
  const states = async (ps, block, range) => {
    const need = ps.filter((p) => !stateMemo.has(`${block}|${p.id}`));
    if (need.length) {
      const got = await io.state(need, block, range);
      for (const p of need) if (got) stateMemo.set(`${block}|${p.id}`, got.get(p.id) ?? null);
    }
    return new Map(ps.map((p) => [p.id, stateMemo.has(`${block}|${p.id}`) ? stateMemo.get(`${block}|${p.id}`) : null]));
  };
  // the tries a job's pool-days carry (its cap below, and the explorer's turn): the most of its pools'
  const triesOf = (job) => Math.max(0, ...job.pools.map((p) => Math.max(cache.u.get(`${p.id}|${job.day}`) ?? 0, failedAtStart.has(p.id) ? 1 : 0)));
  const ex = explorer, kindOf = (p) => (p.v === 4 ? 4 : 3);
  if (ex) st.ex = { read: 0, failed: 0, left: 0, calls: 0, check: null, mode: null, off: null, why: {} };
  // the explorer's jobs first (a first round), as many as its calls left cover (a cross-check's reserved): a few calls each at 3 a
  // second, so the RPC's jobs behind them lose seconds, and the slow days no longer wait behind every pass's new ones. A job
  // of the first round the explorer does not take after all (the cross-check not passed, its caps) goes back to its place in
  // the second round, which reads through the RPC in the plan's order as before.
  const front = [], rest = [];
  if (ex?.can()) {
    let room = ex.left() - EXACT_XC.reserve;
    for (const j of plan.jobs) {
      const need = j.pools.reduce((a, p) => a + ex.need(j.v, p.w), 0);
      if (triesOf(j) >= 1 && need <= room) { front.push(j); room -= need; } else rest.push(j);
    }
  } else rest.push(...plan.jobs);
  const order = new Map(plan.jobs.map((j, i) => [j, i])), deferred = [];
  // The cross-check (once a pass, before the explorer's first day): the newest settled day of a pool whose days read through the
  // RPC (none of its days tried without a read; its swaps a day within EXACT_XC's band, the busiest first, the job's kind
  // first), read by both sources now and decoded by the same code with the same states at both ends: the same swap count and
  // the same fee sums, or the explorer is not used for the rest of the pass ('fail'); no candidate both sources read: 'none'
  // (not used either). → 'ok' | 'fail' | 'none'.
  let xc = null;
  const eqN = (a, b) => (a == null && b == null) || (isNum(a) && isNum(b) && (a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b))));
  const crossCheck = (v) => (xc ??= (async () => {
    const t = last * DAY, T0 = t / 1000, T1 = (t + DAY) / 1000;
    const cands = (xcPools ?? pools).filter((p) => !failedAtStart.has(p.id) && isNum(p.w) && p.w >= EXACT_XC.minW && p.w <= EXACT_XC.maxW)
      .sort((a, b) => (kindOf(a) === v ? 0 : 1) - (kindOf(b) === v ? 0 : 1) || b.w - a.w).slice(0, EXACT_XC.tries);
    if (!cands.length) return 'none';
    const [from, next] = await Promise.all([boundary(t), boundary(t + DAY)]);
    if (from == null || next == null || !(next > from)) return 'none';
    for (const p of cands) {
      if (budget?.over() || !ex.can(ex.need(kindOf(p), p.w))) break;
      const [a, z] = await Promise.all([states([p], from - 1, [T0 - 3600, T0 - 1]), states([p], next - 1, [T1 - 3600, T1 - 1])]);
      const start = a.get(p.id), end = z.get(p.id);
      if (!start || !end) continue;
      const jb = makeJobBudget({ ms: EXACT_XC.ms });
      const rl = await io.logs(kindOf(p), [p.id], from, next - 1, { budget: { take: (k) => !jb.over() && (budget ? budget.take(k) : true), over: () => jb.over() || !!budget?.over(), left: () => Math.min(jb.left(), budget ? budget.left() : Infinity), why: () => budget?.why() || jb.why() } });
      if (rl == null) continue;
      const rR = dayFees(p, eventsByPool(rl).get(p.id) || [], { start, end });
      if (rR.kind !== 'day') continue;
      const xr = await ex.day(kindOf(p), p.id, from, next - 1, { w: p.w });
      if (!xr.logs) return 'none';
      const rE = dayFees(p, eventsByPool(xr.logs).get(p.id) || [], { start, end });
      if (rE.kind === 'day' && rE.swaps === rR.swaps && eqN(rE.f0, rR.f0) && eqN(rE.f1, rR.f1) && eqN(rE.q, rR.q)) return 'ok';
      ex.off('distrusted');
      return 'fail';
    }
    return 'none';
  })().then((r) => { st.ex.check = r; return r; }));
  // a job's logs from the explorer: { logs } | { left } (its caps: the job waits, no try) | { unread } | null (not asked: the RPC)
  const viaExplorer = async (job, live, from, to, n) => {
    const need = () => live.reduce((a, p) => a + ex.need(job.v, p.w), 0);
    if (!ex || n < 1 || !ex.can(need())) return null;
    if ((await crossCheck(job.v)) !== 'ok' || !ex.can(need())) return null;
    const logs = [];
    for (const p of live) { const r = await ex.day(job.v, p.id, from, to, { w: p.w }); if (!r.logs) return r; logs.push(...r.logs); }
    return { logs };
  };
  let fails = 0;
  if (hold) st.stopped = hold;
  if (hold) st.left = plan.jobs.length;
  const runJob = async (job, first) => {
    if (budget?.over() || fails >= stopAfter) { st.left++; if (!st.stopped) st.stopped = budget?.why() || 'errors'; return; }
    st.jobs++;
    // the job's own time cap on top of the pass's budget (the log read stops at either): jobCaps by the most tries of its
    // pool-days (a slow day's cap grows each time it was cut), else jobMs (null: no cap)
    const n = triesOf(job);
    const capMs = Array.isArray(jobCaps) && jobCaps.length && isNum(jobMs) ? jobCaps[Math.min(n, jobCaps.length - 1)] : jobMs;
    const jb = isNum(capMs) && capMs > 0 ? makeJobBudget({ ms: capMs }) : null;
    const both = jb ? { take: (n) => !jb.over() && (budget ? budget.take(n) : true), over: () => jb.over() || !!budget?.over(), left: () => Math.min(jb.left(), budget ? budget.left() : Infinity), why: () => budget?.why() || jb.why() } : budget;
    const t = job.day, [from, next] = await Promise.all([boundary(t), boundary(t + DAY)]);
    // a job the budget cut short is left for a later pass, not unread; so is one past its own cap (its slot moves on)
    const fail = (why) => {
      // cut by the pass's own budget: left, and a try only when it had run past the first cap (a job that holds the rest of
      // every pass must move back too, or a cap the pass can't give would hold the queue's head)
      if (budget?.over()) { st.jobs--; st.left++; if (!st.stopped) st.stopped = budget.why(); if (jb && jb.elapsed() >= (jobCaps?.[0] ?? jobMs)) for (const p of job.pools) miss(p, t); return; }
      for (const p of job.pools) miss(p, t);
      if (jb?.over()) { st.jobs--; st.left++; st.long++; return; }
      st.unread++; tally(st.why, why); fails++;
    };
    if (from == null || next == null || !(next > from)) return fail('boundary');
    // the state at both ends first (one call each): with none of it read, or no pool there by the day's end, the
    // day's logs are not worth reading
    const T0 = t / 1000, T1 = (t + DAY) / 1000;
    const [a, z] = await Promise.all([states(job.pools, from - 1, [T0 - 3600, T0 - 1]), states(job.pools, next - 1, [T1 - 3600, T1 - 1])]);
    if (job.pools.every((p) => a.get(p.id) == null || z.get(p.id) == null) && !job.pools.some((p) => z.get(p.id) === false)) return fail('state');
    // quiet pools (quietDay: nothing moved their price or counters) need no log read: their day is a read 0
    const live = job.pools.filter((p) => z.get(p.id) !== false && a.get(p.id) != null && z.get(p.id) != null && !quietDay(a.get(p.id), z.get(p.id)));
    const x = ex && live.length ? await viaExplorer(job, live, from, next - 1, n) : null;
    if (first && live.length && !x) { st.jobs--; deferred.push(job); return; } // the explorer did not take it: the RPC's round
    if (x?.left) { st.jobs--; st.left++; st.ex.left++; return; }
    if (x?.unread) { for (const p of job.pools) miss(p, t); st.unread++; tally(st.why, 'explorer'); st.ex.failed++; tally(st.ex.why, x.unread); return; } // not the log node's: no stop
    const logs = x?.logs ?? (live.length ? await io.logs(job.v, live.map((p) => p.id), from, next - 1, { budget: both }) : []);
    if (logs == null) return fail('logs');
    st.read++; if (!x) fails = 0;
    const evs = eventsByPool(logs);
    for (const p of job.pools) {
      const e = cache.p.get(p.id), start = a.get(p.id), end = z.get(p.id);
      // "not there" against what is known (above): the state unread, never a creation
      if ((start === false && existedBefore(p, e, t)) || (end === false && ((start != null && start !== false) || existedBefore(p, e, t + DAY)))) { st.poolUnread++; tally(st.why, 'state'); miss(p, t); continue; }
      const r = dayFees(p, evs.get(p.id) || [], { start, end });
      if (r.kind === 'day') {
        e.d.set(t, sxEntry(r)); st.added++; st.changed = true; got(p, t);
        // the day's swap count and source, for the D1 raw table (lib/d1raw.mjs exactRows; the cache itself keeps neither)
        if (cache.n instanceof Map) cache.n.set(`${p.id}|${t}`, { swaps: r.swaps, via: x?.logs ? 'x' : 'r', at: now });
        if (x?.logs) st.ex.read++;
        if (start === false && !(e.s0 >= t)) e.s0 = t; // created that day: nothing before it
      } else if (r.kind === 'unborn') {
        if (!(e.s0 >= t + DAY)) { e.s0 = t + DAY; st.changed = true; }
        st.unborn++; got(p, t);
      } else { st.poolUnread++; tally(st.why, r.why); miss(p, t); }
    }
  };
  if (!hold) {
    await mapLimit(front, concurrency, (j) => runJob(j, true));
    await mapLimit([...rest, ...deferred].sort((a, b) => order.get(a) - order.get(b)), concurrency, (j) => runJob(j, false));
  }
  if (ex) Object.assign(st.ex, { calls: ex.stats.calls, mode: ex.stats.mode, off: ex.stats.off });
  // coverage: the days held of the days each pool can have, from its first possible day to the last settled one
  for (const p of pools) {
    const e = cache.p.get(p.id), f = firstDay(p, e, first);
    for (let D = firstDay(p, e, year); D < f && D <= last; D++) if (!e.d.has(D * DAY)) st.past++;
    if (f > last) continue;
    st.possible += last - f + 1;
    for (let D = f; D <= last; D++) if (e.d.has(D * DAY)) st.covered++;
  }
  return st;
}

// ---- the chain reads -------------------------------------------------------------------------------------------

// How the day's logs are read: the scan's own 24 h swap read (scripts/scan.mjs step 3), the same nodes and patience: 30 s
// a call, a chunk asked 3 times before it is halved, halved down to 25 blocks on Ethereum (Base: 500, its 10,000-block
// chunks in 4 segments). A probe (diag tiers, 21 Nov 2026) found 3 of 20 day reads unread with the exact fees' former
// settings (20 s, 1 retry, down to 250 blocks) that this read took at once; and only one public Ethereum node serving
// logs to the runners, so a busy moment of that node is all it takes.
export const EXACT_LOGS = Object.freeze({ timeout: 30000, retries: 2, minStep: Object.freeze({ ethereum: 25, other: 500 }), waitMs: 2000 });
export const exactLogOpts = (CH, { budget = null, waitMs = EXACT_LOGS.waitMs } = {}) => {
  const eth = CH.id === 'ethereum';
  return { step: CH.swapStep, maxStep: CH.swapMax ?? CH.swapStep, minStep: eth ? EXACT_LOGS.minStep.ethereum : EXACT_LOGS.minStep.other, segments: eth ? 1 : 4, confirmEmpty: CH.confirmEmpty, retries: EXACT_LOGS.retries, waitMs, budget };
};

// The reads one chain's pass makes (lib/chains.mjs entry CH): block timestamps (headers, any node), the day's logs
// (the scan's log nodes and its 24 h read's settings, EXACT_LOGS, every call spending the budget) and the pools' state
// at a block (archive nodes, Multicall3 with the block's own timestamp). Its own node lists, so refusals here never drop
// a node the rest of the pass uses. make: the RPC maker (lib/rpc.mjs makeRpc; tests give a fake).
// With a keyed provider (lib/keyrpc.mjs: ALCHEMY_KEY, INFURA_KEY), the lists' keyed entries (first) read in the exact-day lane:
// beyond the shares of the day's budget the pass's bulk reads of the latest and past state may take, so they can't spend
// what these reads need.
export function chainIo(CH, { budget = null, head, timeout = 20000, make = makeRpc, waitMs = EXACT_LOGS.waitMs } = {}) {
  const rpcs = inLane(CH.rpcs, 'exact'), archive = inLane(CH.archive, 'exact');
  const logRpc = make(rpcs.filter((u) => !CH.noLogs.some((x) => u.includes(x))), { timeout: EXACT_LOGS.timeout, maxRefusals: 1000 });
  const rpc = capRpc(make(rpcs, { timeout, maxRefusals: 6 }), budget);
  const amc = makeMulticall(capRpc(make(archive, { timeout, maxRefusals: 6 }), budget), { chunk: 300, concurrency: 2 });
  const tsCall = { target: MULTICALL3, data: encodeCall('getCurrentBlockTimestamp()') };
  const slot0Of = (p) => (p.v === 4 ? v4Slot0Call(CH.c.v4StateView, p.id) : { target: p.id, data: encodeCall('slot0()') });
  return {
    head, spb: CH.secPerBlock, addrs: CH.logAddrs,
    clock: CH.eras ? (Ts) => blockAtTime(CH, Ts) : null,
    async blockTs(b) {
      const r = await rpc.call('eth_getBlockByNumber', ['0x' + b.toString(16), false]);
      const t = r && typeof r.timestamp === 'string' ? parseInt(r.timestamp, 16) : null;
      return Number.isFinite(t) && (r.number == null || parseInt(r.number, 16) === b) ? t : null;
    },
    // o.budget: the job's own (the pass's budget and the job's cap, exactFeesChain); else the pass's
    logs: (v, ids, from, to, o = {}) => logsAdaptive(logRpc, filterOf(v, ids, CH.c.v4PoolManager), from, to, exactLogOpts(CH, { budget: o.budget ?? budget, waitMs })),
    async state(pools, block, range) { return readStates(pools, await amc([tsCall, ...pools.map(slot0Of), ...pools.flatMap((p) => feeGrowthCalls(p, CH.c.v4StateView))], '0x' + block.toString(16)), range); },
  };
}

// ---- the public line -------------------------------------------------------------------------------------------

const median = (a) => { const s = a.filter(isNum).sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

// The explorer's public line (counts only; no pool, no id, no key, no URL) and its verdict: false on a cross-check that
// differed, true when it read days or its check passed, else null. runs: exactFeesChain stats (those with .ex); today /
// perDay: the day's Etherscan calls and the daily cap (lib/apicount.mjs, lib/etherscan.mjs EXPLORER.perDay).
export function explorerLine(runs, { today = null, perDay = null } = {}) {
  const xs = (runs || []).filter((r) => r?.ex);
  if (!xs.length) return null;
  const n = (k) => xs.reduce((a, r) => a + (r.ex[k] || 0), 0), why = {};
  for (const r of xs) for (const [k, v] of Object.entries(r.ex.why || {})) why[k] = (why[k] || 0) + v;
  const checks = xs.map((r) => r.ex.check), fail = checks.includes('fail'), ok = checks.includes('ok');
  const chk = fail ? 'FAIL: a day both sources read differs in its swap count or fee sums; the explorer not used this pass'
    : ok ? 'passed on 1 day (the same swap count and fee sums from both sources)'
      : checks.includes('none') ? 'no day both sources read; the explorer not used this pass' : 'not needed';
  const offs = [...new Set(xs.map((r) => r.ex.off).filter((o) => o && o !== 'distrusted'))];
  const line = `exact days via explorer: ${n('read')} read, ${n('failed')} failed${Object.keys(why).length ? ` (${Object.entries(why).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}, ${n('left')} left, ${n('calls')} calls`
    + `${isNum(today) ? ` (${today} today of ${perDay ?? '—'})` : ''}; cross-check ${chk}${xs.some((r) => r.ex.mode === 'each') ? '; each event queried on its own' : ''}${offs.length ? `; stopped by ${offs.join(', ')}` : ''}`;
  return { line, ok: fail ? false : n('read') > 0 || ok ? true : null };
}

// The public log's line (counts, ratios and seconds only) and the sealed check's verdict. runs: one stats object per
// chain (exactFeesChain, plus ms and calls); xs: swap ÷ growth ratios on days with both (lib/feehist.mjs feeYear);
// sDays: pool-days drawn from swaps. The check passes with the median within 10% of 1 over 20 days or more.
export function exactLine(runs, { xs = [], sDays = 0 } = {}) {
  const m = median(xs), off = xs.filter((r) => isNum(r) && Math.abs(r - 1) > 0.2).length;
  const per = runs.map((r) => r.broke ? `${r.chain} broke (${r.broke})`
    : `${r.chain} +${r.added} days in ${r.read} of ${r.jobs} jobs read (${r.unread} unread${Object.keys(r.why).length ? `: ${Object.entries(r.why).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}; ${r.left} left${r.stopped ? ` by ${r.stopped}` : ''}), coverage ${r.covered} of ${r.possible} pool-days${r.past ? ` (${r.past} past the archive's reach)` : ''}${r.healed ? `, ${r.healed} false first days dropped` : ''}${r.long ? `, ${r.long} jobs past their cap left` : ''}, ${Math.round((r.ms ?? 0) / 1000)} s, ${r.calls ?? 0} calls`).join('; ');
  const line = `${sDays} pool-days from swaps, median swap÷growth ${m == null ? '—' : m.toFixed(2) + 'x'} over ${xs.length} days, ${off} days differ >20%; ${per}`;
  return { line, ok: xs.length >= 20 && m != null ? Math.abs(m - 1) <= 0.1 : null, median: m };
}
