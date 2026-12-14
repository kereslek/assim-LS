// The owner's watch list, "always include" (docs/DATA.md "Watch list"): tokens or pools the owner wants among the options
// whatever their rank or value, so they can be compared across every venue, fee tier and chain the scanner reads.
// The list is private. It reaches the loop only sealed to the inbox key (watch-add / watch-remove, applied by the keys step,
// lib/guests.mjs) and lives in the owner-only guests.json (private key). No public line ever names an entry: counts only.
//   - Discovery (scripts/pools.mjs, the loop's passes only: it needs the lock): each address is classified on-chain
//     (resolveWatch). A watched token joins the universe whatever its CoinGecko rank, so every candidate pool of it (each
//     quote × fee tier, Uniswap v3 and v4, PancakeSwap v3) is looked up as discovery already does; a watched pool is added
//     as it is, and its non-quote tokens are watched with it. A token watched on Ethereum is looked for on Base too (its
//     CoinGecko Base address, or the same address answering the same symbol).
//   - The scan (scripts/scan.mjs, choosePools): the pools found are kept past the value floors (at most WATCH_POOLS_MAX a
//     chain, within a tenth of the chain's map budget; a pool proven empty stays out), flagged `watch: 1` in live.json's
//     pool object, which lib/keyring.mjs moves to owner.json (guests never see it), and carry every check and gem rule as
//     any pool: watching never makes a gem. Fees above 1% and unknown tick spacings stay out, watched or not.
// Missing is never zero: an answer nobody gave leaves the entry unread (null), never "not a token".
import fs from 'node:fs';
import path from 'node:path';
import { encodeCall, decodeWords, toAddress } from './abi.mjs';
import { getPoolCall, readGetPool, readPoolKey, readV4Slot0, poolKeysCall, v4Slot0Call } from './pools.mjs';
import { KEYS_FILE } from './keyring.mjs';
import { OUT_DIR, openStore } from './store.mjs';
import { LOCK_DIR } from './lock.mjs';

export const WATCH_MAX = 10;          // entries on the list; a watch-add past it is refused
export const WATCH_POOLS_MAX = 24;    // per chain: watched pools a scan keeps below the floors, the largest first
export const WATCH_WORDS_SHARE = 0.1; // ... and their liquidity maps within this share of the chain's map budget (maxWords)
export const WATCH_CHAINS = Object.freeze(['ethereum', 'base']);
const ADDR = /^0x[0-9a-f]{40}$/, ID64 = /^0x[0-9a-f]{64}$/;

// An address as the list keeps it: a token or v3-style pool (20 bytes) or a v4 pool id (32 bytes), lower-case; else null.
export function watchAddress(x) {
  if (typeof x !== 'string') return null;
  const a = x.trim().toLowerCase();
  return ADDR.test(a) || ID64.test(a) ? a : null;
}
export const watchChain = (x) => (x === undefined || x === null ? 'ethereum' : typeof x === 'string' && WATCH_CHAINS.includes(x.trim().toLowerCase()) ? x.trim().toLowerCase() : null);
export const entryKey = (e) => `${e.c}:${e.a}`;

// One request's body, checked: { lps: 'watch-add', a, c } (chain defaults to Ethereum) or { lps: 'watch-remove', a, c|null }
// (no chain: every entry of that address). null when it isn't one.
export function parseWatch(x) {
  if (!x || typeof x !== 'object') return null;
  const a = watchAddress(x.address);
  if (!a) return null;
  if (x.lps === 'watch-add') { const c = watchChain(x.chain); return c ? { lps: x.lps, a, c } : null; }
  if (x.lps === 'watch-remove') {
    if (x.chain === undefined || x.chain === null) return { lps: x.lps, a, c: null };
    const c = watchChain(x.chain);
    return c ? { lps: x.lps, a, c } : null;
  }
  return null;
}

// The list as guests.json keeps it: [{ a, c, at }], checked (anything else in it is dropped).
export const cleanWatch = (list) => (Array.isArray(list) ? list.filter((e) => e && watchAddress(e.a) === e.a && WATCH_CHAINS.includes(e.c) && Number.isFinite(e.at)).map((e) => ({ a: e.a, c: e.c, at: e.at })) : []);

// One parsed request on the list (pure). → { list, did: 'added' | 'same' | 'removed' | 'refused' }
export function applyWatch(list, r, { max = WATCH_MAX } = {}) {
  const cur = cleanWatch(list);
  if (r.lps === 'watch-add') {
    if (cur.some((e) => e.a === r.a && e.c === r.c)) return { list: cur, did: 'same' };
    if (cur.length >= max) return { list: cur, did: 'refused' };
    return { list: [...cur, { a: r.a, c: r.c, at: r.at }], did: 'added' };
  }
  if (r.lps === 'watch-remove') {
    const left = cur.filter((e) => !(e.a === r.a && (r.c == null || e.c === r.c)));
    return left.length < cur.length ? { list: left, did: 'removed' } : { list: cur, did: 'refused' };
  }
  return { list: cur, did: 'refused' };
}

// The list, read with the lock (guests.json, private key). { read, entries }: read false when it could not be opened (no
// lock, a wrong passphrase, a file that won't open, or key slots without a guests.json); with no key slots and no
// guests.json there is no list (read, empty).
export function readWatchList({ store = null, env = process.env, outDir = OUT_DIR, lockDir = LOCK_DIR } = {}) {
  if (!store && !env.LOCK_PASSPHRASE) return { read: false, entries: [] };
  try {
    const s = store || openStore({ lockDir, outDir, env });
    const G = s.get('guests.json');
    if (G == null) return fs.existsSync(path.join(s.outDir || outDir, KEYS_FILE)) ? { read: false, entries: [] } : { read: true, entries: [] };
    return { read: true, entries: cleanWatch(G.watch) };
  } catch { return { read: false, entries: [] }; }
}

// ---- on-chain: what each address is ---------------------------------------------------------------------------------
// An answer: undefined = unread (nobody answered), null = answered "no" (a revert, or no code: empty data), else the words.
const words = (r) => { if (r == null) return undefined; if (!r.ok) return null; const w = decodeWords(r.data); return w && w.length ? w : null; };
const uintOf = (r) => { const w = words(r); return w === undefined ? undefined : w ? w[0] : null; };
const addrOf = (r) => { const w = words(r); if (w === undefined) return undefined; return w && w[0] > 0n && w[0] < 1n << 160n ? toAddress(w[0]) : null; };
// A token's symbol(): an ABI string, or bytes32 (older tokens). Control characters dropped, at most 24 characters; null if none.
export function readSymbol(r) {
  if (r == null) return undefined;
  if (!r.ok) return null;
  const h = String(r.data || '').replace(/^0x/, '').toLowerCase();
  if (!/^[0-9a-f]*$/.test(h)) return null;
  let bytes = null;
  if (h.length >= 192 && BigInt('0x' + h.slice(0, 64)) === 32n) {
    const len = Number(BigInt('0x' + h.slice(64, 128)));
    if (len <= 256 && h.length >= 128 + len * 2) bytes = Buffer.from(h.slice(128, 128 + len * 2), 'hex');
  } else if (h.length === 64) {
    const b = Buffer.from(h, 'hex'), end = b.indexOf(0);
    bytes = b.subarray(0, end < 0 ? 32 : end);
  }
  if (!bytes) return null;
  const s = bytes.toString('utf8').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffd]/g, '').trim().slice(0, 24);
  return s || null;
}
const call = (target, sig, args) => ({ target, data: encodeCall(sig, args) });

// probes: [{ key, addr, want: 'any' | 'token', symbol? }]: 'any' classifies the address (a v3-style pool, a token, a v4 pool
// id); 'token' asks only whether it is a token (with `symbol`: one answering that symbol, any case).
// C: { quoteSet: Set, factories: { uniswap, pancakeswap }, stateView, positionManager }.
// initKeys(ids) → Map(id → key | false | null): a v4 pool's key from its Initialize event, for an initialised id the
// PositionManager doesn't know (optional; without it such an id stays unread).
// Returns one result per probe: { key, addr, kind: 'token' | 'pool' | 'none' | null (unread), venue, pool, tokens }, where
// pool = { v, dex, id, t0, t1, fee, tickSpacing?, hooks?, slot0? } when its venue is one the scanner reads (else null: its
// tokens are still watched), and tokens = the watched tokens [{ address, decimals, symbol }] (a pool's non-quote ones).
// Two multicalls at most (plus initKeys).
export async function resolveWatch(mc, tag, { probes, quoteSet = new Set(), factories = {}, stateView, positionManager, initKeys = null }) {
  const out = probes.map((p) => ({ key: p.key, addr: p.addr, kind: null, venue: null, pool: null, tokens: [] }));
  const calls = [], plan = [];
  probes.forEach((p, i) => {
    const a = watchAddress(p.addr);
    if (a && ID64.test(a) && p.want === 'any' && stateView && positionManager) { plan.push({ i, how: 'v4', at: calls.length }); calls.push(v4Slot0Call(stateView, a), poolKeysCall(positionManager, a)); }
    else if (a && ADDR.test(a)) {
      const any = p.want === 'any';
      plan.push({ i, how: any ? 'any' : 'token', at: calls.length });
      if (any) calls.push(call(a, 'token0()'), call(a, 'token1()'), call(a, 'fee()'));
      calls.push(call(a, 'decimals()'), call(a, 'symbol()'));
    } else out[i].kind = 'none';
  });
  const r = calls.length ? await mc(calls, tag) : [];
  const tokenFrom = (address, dr, sr) => { const d = uintOf(dr), s = readSymbol(sr); return d === undefined || s === undefined ? undefined : d != null && d <= 36n ? { address, decimals: Number(d), symbol: s } : null; };
  const v4Pool = (id, k, s) => ({ v: 4, dex: 'uniswap', id, t0: k.currency0, t1: k.currency1, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks, slot0: s });
  const later = [], needKey = [];
  for (const { i, how, at } of plan) {
    const p = probes[i], o = out[i], a = watchAddress(p.addr);
    if (how === 'v4') {
      const s = readV4Slot0(r[at]), k = readPoolKey(r[at + 1], a);
      if (s === null) continue; // unread
      if (s === false) { o.kind = 'none'; continue; } // no pool of that id on this chain
      if (k) { Object.assign(o, { kind: 'pool', venue: 'uniswap', pool: v4Pool(a, k, s) }); continue; }
      if (k === false) needKey.push({ o, a, s }); // initialised, not known to the PositionManager: its Initialize event
      continue;
    }
    if (how === 'token') {
      const t = tokenFrom(a, r[at], r[at + 1]);
      if (t === undefined) continue;
      const ok = t && (!p.symbol || (t.symbol && t.symbol.toUpperCase() === String(p.symbol).toUpperCase()));
      Object.assign(o, ok ? { kind: 'token', tokens: [t] } : { kind: 'none' });
      continue;
    }
    const t0 = addrOf(r[at]), t1 = addrOf(r[at + 1]), fee = uintOf(r[at + 2]), tok = tokenFrom(a, r[at + 3], r[at + 4]);
    if ([t0, t1, fee, tok].includes(undefined)) continue;
    if (t0 && t1 && BigInt(t0) < BigInt(t1) && fee != null && fee < 1000000n) later.push({ o, a, t0, t1, fee: Number(fee), tok });
    else if (tok) Object.assign(o, { kind: 'token', tokens: [tok] });
    else o.kind = 'none';
  }
  // a v3-style pool: which factory made it (its getPool gives it back), and its non-quote tokens
  if (later.length) {
    const c2 = [], venues = Object.entries(factories).filter(([, f]) => f);
    for (const x of later) {
      x.at = c2.length;
      for (const [, f] of venues) c2.push(getPoolCall(f, { t0: x.t0, t1: x.t1, fee: x.fee }));
      x.mine = [x.t0, x.t1].filter((t) => !quoteSet.has(t));
      for (const t of x.mine) c2.push(call(t, 'decimals()'), call(t, 'symbol()'));
    }
    const r2 = await mc(c2, tag);
    for (const x of later) {
      const made = venues.map((_, m) => readGetPool(r2[x.at + m])), k = x.at + venues.length;
      const toks = x.mine.map((t, m) => tokenFrom(t, r2[k + 2 * m], r2[k + 2 * m + 1]));
      if (made.includes(null) || toks.includes(undefined)) continue; // unread: the next list asks again
      const venue = venues.find((_, m) => made[m] === x.a)?.[0] ?? null;
      // a token with pool-like getters (a vault's share token) made by no factory the scanner reads stays a token
      if (!venue && x.tok) { Object.assign(x.o, { kind: 'token', tokens: [x.tok] }); continue; }
      Object.assign(x.o, { kind: 'pool', venue, pool: venue ? { v: 3, dex: venue, id: x.a, t0: x.t0, t1: x.t1, fee: x.fee } : null, tokens: toks.filter(Boolean) });
    }
  }
  // a v4 pool the PositionManager doesn't know: its key from its Initialize event (hashing back to the id)
  if (needKey.length && initKeys) {
    let keys = null;
    try { keys = await initKeys(needKey.map((x) => x.a)); } catch { keys = null; }
    for (const x of needKey) { const k = keys?.get(x.a); if (k) Object.assign(x.o, { kind: 'pool', venue: 'uniswap', pool: v4Pool(x.a, k, x.s) }); }
  }
  // a v4 pool's tokens: its non-quote currencies, read as tokens (decimals and symbol)
  const v4s = out.filter((o) => o.pool?.v === 4);
  if (v4s.length) {
    const c3 = [], at3 = [];
    for (const o of v4s) { at3.push(c3.length); o.mine = [o.pool.t0, o.pool.t1].filter((t) => !quoteSet.has(t)); for (const t of o.mine) c3.push(call(t, 'decimals()'), call(t, 'symbol()')); }
    const r3 = c3.length ? await mc(c3, tag) : [];
    v4s.forEach((o, j) => {
      const toks = o.mine.map((t, m) => tokenFrom(t, r3[at3[j] + 2 * m], r3[at3[j] + 2 * m + 1]));
      delete o.mine;
      if (toks.includes(undefined)) Object.assign(o, { kind: null, venue: null, pool: null, tokens: [] }); else o.tokens = toks.filter(Boolean);
    });
  }
  return out;
}

// Probe results → one item per entry key: { key, kind, tokens: [{ address, decimals, symbol }], pools: [pool] }. An entry
// is a pool when any probe found one, else a token, else unread when any probe was unread, else none.
export function groupFound(results) {
  const by = new Map();
  for (const x of results) {
    const g = by.get(x.key) || { key: x.key, kinds: [], tokens: new Map(), pools: new Map() };
    g.kinds.push(x.kind);
    for (const t of x.tokens || []) if (!g.tokens.has(t.address)) g.tokens.set(t.address, t);
    if (x.pool) g.pools.set(x.pool.id, x.pool);
    by.set(x.key, g);
  }
  return [...by.values()].map((g) => ({
    key: g.key,
    kind: g.kinds.includes('pool') ? 'pool' : g.kinds.includes('token') ? 'token' : g.kinds.includes(null) ? null : 'none',
    tokens: [...g.tokens.values()], pools: [...g.pools.values()],
  }));
}

// The Base probes for the list: entries for Base, classified there; a token (or a pool's tokens) watched on Ethereum, looked
// for on Base (its CoinGecko Base address, or the same address answering the same symbol); an Ethereum entry that is
// nothing on Ethereum, classified on Base. An Ethereum entry left unread waits (the next list asks again).
// baseOf(ethAddress) → the coin's Base address from CoinGecko's platform list, or null.
export function baseProbes(entries, ethFound, { baseOf = () => null } = {}) {
  const probes = [], seen = new Set();
  const add = (p) => { const k = `${p.key}|${p.addr}|${p.symbol ?? ''}`; if (!seen.has(k)) { seen.add(k); probes.push(p); } };
  const found = new Map((ethFound || []).map((f) => [f.key, f]));
  for (const e of entries) {
    const key = entryKey(e);
    if (e.c === 'base') { add({ key, addr: e.a, want: 'any' }); continue; }
    const f = found.get(key);
    if (!f || f.kind === null) continue;
    if (f.kind === 'none') { add({ key, addr: e.a, want: 'any' }); continue; }
    for (const t of f.tokens) {
      const b = watchAddress(baseOf(t.address) || '');
      if (b && ADDR.test(b)) add({ key, addr: b, want: 'token' });
      if (t.symbol) add({ key, addr: t.address, want: 'token', symbol: t.symbol });
    }
  }
  return probes;
}

// A watched token as the universe takes it (scripts/pools.mjs): its CoinGecko id, rank and price when the coin is in the
// cached lists (any rank), else on-chain only (rank null: the token-age-rank check then fails, as it should). w: 1 marks a
// token in the list only because it is watched.
export function universeToken(t, { markets = [], list = [], platform = 'ethereum' } = {}) {
  const coin = (list || []).find((c) => String(c?.platforms?.[platform] || '').toLowerCase() === t.address);
  const m = coin ? (markets || []).find((x) => x.id === coin.id) : null;
  return {
    id: coin?.id ?? null, symbol: m?.symbol ? String(m.symbol).toUpperCase() : t.symbol ?? null, rank: m?.market_cap_rank ?? null, address: t.address,
    usd: m?.current_price > 0 ? m.current_price : null, mcap: m?.market_cap ?? null, volume24h: m?.total_volume ?? null, decimals: t.decimals, w: 1,
  };
}

// What a pool list file keeps of the list for one chain (runner-local, never published): { read, entries, found, extra }.
// found: [{ a, c, kind, tokens: [address], pools: [id] }]; extra: the tokens in this list only because they are watched.
export function fileWatch({ read, entries, found = [], extra = [] }) {
  const byKey = new Map(entries.map((e) => [entryKey(e), e]));
  return {
    read: !!read, entries: entries.map((e) => ({ a: e.a, c: e.c })),
    found: found.filter((f) => byKey.has(f.key)).map((f) => ({ a: byKey.get(f.key).a, c: byKey.get(f.key).c, kind: f.kind, tokens: f.tokens.map((t) => t.address), pools: f.pools.map((p) => p.id) })),
    extra: [...new Set(extra)],
  };
}

// The scan's view of the list on one chain: the list file's `watch` (what discovery found) against the list read now (null:
// unread, the file's own list stands). { tokens, pools: Sets watched now; gone: tokens in the file only because they were
// watched, and no longer are (their pools leave the scan); entries; pending: entries the file has not looked up yet;
// removed: entries the file has that the list no longer holds; unread: entries the file could not resolve; changed:
// the list differs from the one the file was built with (the loop then rebuilds the pool list) }.
export function watchSets(fw, current = null) {
  const file = fw && Array.isArray(fw.entries) ? fw : { read: false, entries: [], found: [], extra: [] };
  const now = current ?? file.entries;
  const has = new Set(now.map(entryKey)), had = new Set(file.entries.map(entryKey));
  const tokens = new Set(), pools = new Set();
  let unread = 0;
  for (const f of file.found || []) {
    if (!has.has(entryKey(f))) continue;
    if (f.kind === null) unread++;
    for (const t of f.tokens || []) tokens.add(t);
    for (const id of f.pools || []) pools.add(id);
  }
  const gone = new Set((file.extra || []).filter((t) => !tokens.has(t)));
  const pending = now.filter((e) => !had.has(entryKey(e))).length, removed = file.entries.filter((e) => !has.has(entryKey(e))).length;
  return { tokens, pools, gone, entries: now.length, pending, removed, unread, read: !!file.read, changed: !!file.read && current != null && (pending > 0 || removed > 0) };
}
export const isWatched = (p, ws) => !!ws && (ws.pools.has(p.id) || ws.tokens.has(p.t0) || ws.tokens.has(p.t1));

// A pool read and holding nothing: a v3-style pool with no liquidity and both balances 0 (never a pool that was not read).
const zero = (x) => x != null && String(x) === '0';
export const provenEmpty = (p) => p.v === 3 && zero(p.liquidity) && zero(p.bal0) && zero(p.bal1);

// The scan's step 1 on one chain (scripts/scan.mjs). base(p): the floors as before. A watched pool is flagged watch: 1 and
// kept whatever its value, unless proven empty; past the floors at most `max` of them, the largest first, within `maxWords`
// map words (wordsOf). A pool of a token no longer watched (gone) is left out. Watched pools first, then the rest by value
// (the chain's read budget and its top cap reach them first); without watched pools the order is as before.
// A pool whose size is unknown (value null: its balances or the aggregator's figure unread) is never taken as 0, the
// smallest, by the cap (15 Dec 2026, missing is never zero): it takes lastValue(p), its size the last pass knew, and with
// none it is kept ahead of every pool of known size, never the first cut by `max`. The read order (pick) is as before,
// an unknown size counting 0 there (the map budget goes to the pools known to be large first).
// → { pick, found (watched pools in the list), kept (watched pools below the floors, kept) }
export function choosePools(pools, { base, watched = () => false, gone = () => false, value = (p) => p.tvl ?? p.aggReserveUsd ?? null, lastValue = () => null, max = WATCH_POOLS_MAX, maxWords = Infinity, wordsOf = () => 0 } = {}) {
  const known = (p) => { const v = value(p); if (Number.isFinite(v)) return v; const l = lastValue(p); return Number.isFinite(l) ? l : null; };
  const val = (p) => known(p) ?? Infinity; // the cap: unknown ranks with the largest
  const ord = (p) => known(p) ?? 0;        // the read order, as before
  const keep = [], extra = [];
  let found = 0;
  for (const p0 of pools) {
    const { watch: _old, ...p } = p0;
    if (gone(p)) continue;
    if (watched(p)) { p.watch = 1; found++; }
    if (base(p)) keep.push(p);
    else if (p.watch && !provenEmpty(p)) extra.push(p);
  }
  extra.sort((a, b) => val(b) - val(a) || 0);
  let words = 0;
  const kept = [];
  for (const p of extra) {
    if (kept.length >= max) break;
    const w = wordsOf(p);
    if (words + w > maxWords) continue;
    words += w; kept.push(p);
  }
  const pick = [...keep, ...kept].sort((a, b) => (b.watch ?? 0) - (a.watch ?? 0) || ord(b) - ord(a));
  return { pick, found, kept: kept.length };
}

// The public lines: counts only, never an address, a symbol or a pool.
const n_ = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export function watchLine({ entries, found = 0, kept = 0, unread = 0, pending = 0, listRead = true }) {
  if (entries == null) return 'watch: list unread';
  return `watch: ${n_(entries, 'entry', 'entries')}, ${n_(found, 'pool', 'pools')} found, ${kept} kept below the floors, ${unread} unread`
    + `${pending ? `, ${pending} waiting for the next pool list` : ''}${!listRead && entries ? ' (the pool list was built without the list)' : ''}`;
}
