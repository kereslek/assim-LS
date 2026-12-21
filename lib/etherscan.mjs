// contract-verified: is a token's source code published on Etherscan (v2 API: chainid 1 for Ethereum, 8453 for
// Base; Blockscout's Etherscan-compatible API answers where Etherscan's doesn't, e.g. a free key refused for a
// chain)? Unverified
// code is where honeypots and hidden mint or blacklist switches hide. One call per token, cached for
// 7 days in a small file the next passes reuse. The key travels only in the request; a failed call is
// unread (null), never a pass, and only its category is ever reported.
import fs from 'node:fs';
import path from 'node:path';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const WEEK = 7 * 86400e3;
const category = (e) => String(e?.message || e).replace(/[^A-Za-z0-9 ]/g, '').trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 24) || 'error';

// One getsourcecode answer → true (verified), false (no source), null (unreadable answer).
export function readVerified(json) {
  const r = Array.isArray(json?.result) ? json.result[0] : null;
  if (json?.status !== '1' || !r || typeof r.SourceCode !== 'string') return null;
  return r.SourceCode.trim().length > 0;
}

export function makeVerifiedCache(file, { now = Date.now() } = {}) {
  let data = { v: 1, entries: {} };
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j?.v === 1 && j.entries && typeof j.entries === 'object') data = j; } catch { /* empty cache */ }
  return {
    get(a) { const e = data.entries[a]; return e && now - e.t < WEEK && typeof e.ok === 'boolean' ? e.ok : null; },
    put(a, ok) { data.entries[a] = { t: now, ok }; },
    save() {
      for (const [k, e] of Object.entries(data.entries)) if (!(now - e.t < WEEK)) delete data.entries[k];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    },
  };
}

// addresses → Map(address → true | false | null). Without a key nothing is read (all null).
// chainId: Etherscan's chain id; blockscout: that chain's Blockscout API base (no key), tried when Etherscan
// gives no answer. Cache keys carry the chain for any chain but Ethereum (whose cache predates the others).
// budget (lib/budget.mjs): each call spends one; once spent, the tokens left are unread (null) at once.
// breaker: after that many tokens in a row a source left unread, it is not asked again this pass (a source that
// refuses a chain, e.g. a free Etherscan key on Base, costs a few calls, not one per token); 0 = never.
export async function verifiedSources(getJson, addresses, { key, cache = null, spacingMs = 250, tries = 2, maxCalls = 400, chainId = 1, blockscout = null, budget = null, breaker = 0 } = {}) {
  const out = new Map();
  let calls = 0, fetched = 0, cached = 0, lastError = null, esMiss = 0, bsMiss = 0;
  const off = { etherscan: false, blockscout: false };
  const take = () => { if (budget && !budget.take()) return false; calls++; return true; };
  for (const a of addresses) {
    const ck = chainId === 1 ? a : `${chainId}:${a}`;
    const hit = cache?.get(ck);
    if (hit != null) { out.set(a, hit); cached++; continue; }
    const useEs = !!key && !off.etherscan, useBs = !!blockscout && !off.blockscout;
    if ((!useEs && !useBs) || calls >= maxCalls || budget?.over()) { out.set(a, null); continue; }
    let ok = null;
    for (let i = 0; i < tries && ok == null && useEs; i++) {
      if (!take()) break;
      try { ok = readVerified(await getJson(`https://api.etherscan.io/v2/api?chainid=${chainId}&module=contract&action=getsourcecode&address=${a}&apikey=${key}`, { headers: { accept: 'application/json' } }, 20000)); if (ok == null) lastError = 'unreadable answer'; } catch (e) { lastError = category(e); }
      await pause(ok == null ? spacingMs * 4 : spacingMs);
    }
    if (useEs) { esMiss = ok == null ? esMiss + 1 : 0; if (breaker && esMiss >= breaker) off.etherscan = true; }
    if (ok == null && useBs && take()) {
      try { ok = readVerified(await getJson(`${blockscout}?module=contract&action=getsourcecode&address=${a}`, { headers: { accept: 'application/json' } }, 20000)); } catch (e) { lastError = category(e); }
      bsMiss = ok == null ? bsMiss + 1 : 0;
      if (breaker && bsMiss >= breaker) off.blockscout = true;
      await pause(spacingMs);
    }
    out.set(a, ok);
    if (ok != null) { cache?.put(ck, ok); fetched++; }
  }
  return { verified: out, calls, fetched, cached, lastError, off: Object.keys(off).filter((k) => off[k]) };
}

// ---- the exact-day reader's fallback: a pool-day's logs from Etherscan's getLogs (the owner's "yes etherscan", 20 Dec 2026)
// Some Ethereum pool-days never read through the public log node within a pass (a thin 1% v4 pool's: 17 of its 30 window days,
// each slower than the 120 s a job may take; a few dozen swaps a day, most of the day's 1,000-block chunks empty and no second
// node to confirm an empty answer). The probe of 15 Dec 2026 (diag apr, F2) read the same days through Etherscan's v2 logs API
// in seconds. lib/exactfees.mjs exactFeesChain asks this reader for a pool-day that was already tried without a read (or
// whose pool has such a day), and decodes its answer with the very code the RPC path uses.
//   - The same block range as the RPC reader: the day's first block to the block before the next day's first.
//   - One query a chunk: a v3-style pool's own address (all its events; the reader keeps the RPC filter's), a v4 pool's id as
//     topic1 on the PoolManager (likewise). Should Etherscan refuse that form, each event the RPC filter asks for is queried
//     on its own (topic0 and topic1, three queries a chunk) for the rest of the pass.
//   - An answer holds at most `cap` rows (page 1 of `cap`): one that reaches it may be cut, so its chunk is split in two
//     and both halves read; a single block at the cap is unread. The first chunks come from the pool's swaps a day (w).
//   - Complete or nothing: every chunk answered, none at the cap, every row inside its chunk, on the expected contract and
//     (v4) the pool's id; anything else leaves the day unread (null), never a partial sum and never 0.
//   - At most perSec calls a second, perPass a pass and perDay a UTC day (dayUsed(): every Etherscan call of the day, the
//     scan's API counter, lib/apicount.mjs); a day whose calls the caps can no longer cover is not started ('left').
//   - `breaker` days in a row it could not read: not asked again this pass. off(why): the caller's distrust (the cross-check).
// The key travels only in the request URL, which is never printed, returned or thrown; errors are kept as a category
// (letters only, two words).
export const EXPLORER = Object.freeze({
  chains: Object.freeze(['ethereum']), // a free key serves Ethereum's logs; Base's it refuses
  perSec: 3, perPass: 40, perDay: 3000,
  cap: 1000, rowsPerChunk: 500, // w × 1.5 rows expected a day, at most rowsPerChunk a first chunk
  timeoutMs: 20000, tries: 3, busyMs: 1200, breaker: 3,
});
const word = (x) => String(x ?? '').replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 24) || 'error';
const hx = (n) => '0x' + Number(n).toString(16);
const lowerHex = (x) => String(x ?? '').toLowerCase();

// One Etherscan getLogs row → the RPC's shape (lib/swaps.mjs decodes it), or null when malformed.
export function explorerRow(l) {
  if (!l || typeof l !== 'object' || !Array.isArray(l.topics) || typeof l.data !== 'string') return null;
  const bn = /^0x[0-9a-f]+$/i.test(String(l.blockNumber)) ? parseInt(l.blockNumber, 16) : /^\d+$/.test(String(l.blockNumber)) ? Number(l.blockNumber) : NaN;
  const li = l.logIndex === '0x' || l.logIndex === '' || l.logIndex == null ? 0 : /^0x[0-9a-f]+$/i.test(String(l.logIndex)) ? parseInt(l.logIndex, 16) : /^\d+$/.test(String(l.logIndex)) ? Number(l.logIndex) : NaN;
  if (!Number.isSafeInteger(bn) || !Number.isSafeInteger(li) || typeof l.transactionHash !== 'string') return null;
  return { address: lowerHex(l.address), topics: l.topics.filter(Boolean).map(lowerHex), data: l.data, blockNumber: hx(bn), logIndex: hx(li), transactionHash: lowerHex(l.transactionHash) };
}

// getJson: the scan's fetcher (counted by host, lib/apicount.mjs); key: ETHERSCAN_KEY; chainId: Etherscan's chain id;
// poolManager: the chain's v4 PoolManager; topics: the RPC filter's topic0 sets ({ v3: [...], v4: [...] }, lib/exactfees.mjs
// filterOf). clock / sleep: tests give fakes.
export function makeExplorerLogs({ getJson, key, chainId = 1, poolManager, topics, perSec = EXPLORER.perSec, perPass = EXPLORER.perPass, perDay = EXPLORER.perDay, dayUsed = null,
  cap = EXPLORER.cap, rowsPerChunk = EXPLORER.rowsPerChunk, timeoutMs = EXPLORER.timeoutMs, tries = EXPLORER.tries, busyMs = EXPLORER.busyMs, breaker = EXPLORER.breaker, clock = Date.now, sleep = pause } = {}) {
  const st = { calls: 0, read: 0, failed: 0, left: 0, why: {}, mode: 'topic1', off: null };
  const pm = lowerHex(poolManager), gap = 1000 / Math.max(0.1, perSec);
  let nextAt = 0, missRow = 0;
  const off = (why) => { if (!st.off) st.off = why; };
  const room = () => { const d = dayUsed ? Number(dayUsed()) : NaN; return Math.max(0, Math.min(perPass - st.calls, perDay - Math.max(st.calls, Number.isFinite(d) ? d : 0))); };
  class Left extends Error { constructor(why) { super(why); this.left = why; } }
  const qsOf = (v, id) => (v === 4
    ? (st.mode === 'topic1' ? [`address=${pm}&topic1=${id}`] : topics.v4.map((t0) => `address=${pm}&topic0=${t0}&topic0_1_opr=and&topic1=${id}`))
    : [`address=${id}`]);
  // one call: rows | 'split' (the answer may be cut, or the range is too much for it) | throws (unread / Left)
  async function ask(q, a, b) {
    for (let k = 0; k < tries; k++) {
      if (st.off) throw new Left(st.off);
      if (room() < 1) throw new Left(st.calls >= perPass ? 'pass cap' : 'day cap');
      st.calls++; // counted (and its moment reserved) before the wait: calls side by side stay within the caps and spaced
      const t = clock(), wait = Math.max(0, nextAt - t);
      nextAt = Math.max(t, nextAt) + gap;
      if (wait) await sleep(wait);
      let j;
      try { j = await getJson(`https://api.etherscan.io/v2/api?chainid=${chainId}&module=logs&action=getLogs&fromBlock=${a}&toBlock=${b}&page=1&offset=${cap}&${q}&apikey=${key}`, { headers: { accept: 'application/json' } }, timeoutMs); } catch (e) { if (k === tries - 1) throw new Error(word(e?.message || e)); await sleep(busyMs * (k + 1)); continue; }
      const msg = `${typeof j?.result === 'string' ? j.result : ''} ${typeof j?.message === 'string' ? j.message : ''}`;
      if (j?.status === '1' && Array.isArray(j.result)) return j.result.length >= cap ? 'split' : j.result;
      if (j?.status === '0' && /no records/i.test(msg) && (j.result == null || (Array.isArray(j.result) && j.result.length === 0))) return [];
      if (/rate limit|max rate|busy|too many/i.test(msg)) { await sleep(busyMs * (k + 1)); continue; }
      if (/timeout|smaller result|too large|exceed/i.test(msg)) return 'split';
      const e = new Error(word(msg.replace(/\b(NOTOK|Error)\b/gi, ' '))); e.refused = true; e.text = msg; throw e;
    }
    throw new Error('no answer');
  }
  // a chunk's rows over every query, split while an answer reaches the cap; null when a single block does
  async function chunk(v, id, a, b) {
    const out = [];
    for (const q of qsOf(v, id)) {
      const r = await ask(q, a, b);
      if (r === 'split') {
        if (b <= a) return null;
        const m = Math.floor((a + b) / 2), lo = await chunk(v, id, a, m);
        if (lo == null) return null;
        const hi = await chunk(v, id, m + 1, b);
        return hi == null ? null : [...lo, ...hi]; // both halves carry every query
      }
      out.push(...r);
    }
    return out;
  }
  const chunksFor = (w, span) => Math.max(1, Math.min(span, Math.ceil(((Number.isFinite(w) && w > 0 ? w : 0) * 1.5) / rowsPerChunk)));
  return {
    stats: st,
    // calls a day's read needs at the least (its first chunks, each query)
    need: (v, w, span = 7200) => chunksFor(w, span) * (v === 4 && st.mode !== 'topic1' ? topics.v4.length : 1),
    can: (n = 1) => !!key && !st.off && room() >= n,
    left: room,
    off,
    // one pool's logs over [from, to] → { logs } (the RPC's shape, only the RPC filter's events) | { left } | { unread }
    async day(v, id, from, to, { w = null } = {}) {
      if (!key) return { left: 'no key' };
      const want = new Set((v === 4 ? topics.v4 : topics.v3).map(lowerHex)), idl = lowerHex(id);
      const n = chunksFor(w, to - from + 1), per = Math.ceil((to - from + 1) / n), rows = [];
      try {
        for (let a = from; a <= to; a += per) {
          const b = Math.min(to, a + per - 1);
          let got;
          try { got = await chunk(v, idl, a, b); } catch (e) {
            // the v4 form refused (not the key, the plan or the caps): each event on its own, once a pass
            if (e.refused && v === 4 && st.mode === 'topic1' && !/key|plan|limit|access/i.test(e.text)) { st.mode = 'each'; got = await chunk(v, idl, a, b); } else throw e;
          }
          if (got == null) throw new Error('cap');
          for (const l0 of got) {
            const l = explorerRow(l0);
            if (!l) throw new Error('row');
            const n0 = parseInt(l.blockNumber, 16);
            if (n0 < a || n0 > b) continue; // outside the chunk: dropped, as the RPC reader drops them
            if (l.address !== (v === 4 ? pm : idl)) throw new Error('address');
            if (v === 4 && l.topics[1] !== idl) throw new Error('filter'); // the pool's id ignored: never another pool's rows
            if (want.has(l.topics[0])) rows.push(l);
          }
        }
      } catch (e) {
        if (e.left) { st.left++; return { left: e.left }; }
        const why = word(e.message);
        st.failed++; st.why[why] = (st.why[why] || 0) + 1;
        if (++missRow >= breaker && breaker > 0) off('breaker');
        return { unread: why };
      }
      missRow = 0; st.read++;
      const seen = new Set();
      return { logs: rows.filter((l) => { const k = `${l.transactionHash}:${l.logIndex}`; if (seen.has(k)) return false; seen.add(k); return true; }) };
    },
  };
}
