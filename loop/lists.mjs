// The pool lists kept between the economy pace's loop runs (loop/pace.mjs, HANDOVER.md 2.3 "Pace on GitHub"). Building them takes about
// 19 minutes (scripts/pools.mjs), and a run used to start by building them again. loop.yml copies this folder into the pinned
// checkout and runs it there, so ../lib is the pinned code's:
//
//   node loop/lists.mjs open --dir <kept folder>   before the scan: under 44 hours old → opened, brought up to date, written to
//                                                   out/pools-<chain>.json (the live pass then goes straight to the scan);
//                                                   older, missing or not up to date → the live pass builds the list as always
//   node loop/lists.mjs save --dir <kept folder>   after the scan: this run's lists, sealed, for the next run
//
// - Sealed, always (the lock's private key, AES-256-GCM): the lists carry the owner's watch list (lib/watch.mjs), and GitHub's
//   actions cache of a public repository can be read by others' pull-request runs. One file, lists.json.
// - A kept list is never used as it was: scripts/scan.mjs reads prices and TVLs from it. open reads again, at one new block, every
//   pool's state and token balances, every token's price (DefiLlama, then GeckoTerminal) and the aggregator's reserve of the pools
//   that have one, and values the pools again, with the pool list's own code (lib/discover.mjs readState, priceTvl). A price nobody
//   gave is null, never the old one. Quote tokens unpriced, no block, or states mostly unread, twice: Ethereum's list is built anew
//   (Base's is used as kept while its own time is under 2 days old, the scan's rule for a Base rebuild that broke).
//   What stays as built until the next rebuild (48 hours at most): which pools and tokens there are, ages, ranks.
// - A list past 44 hours whose rebuild can't work is not thrown away (31 Dec 2026: every scan failed for 28 hours that way): while
//   CoinGecko's monthly quota is out and the saved coin list is over its 45 days (blockedBuild), or for 20 hours after a rebuild that
//   left no list (failedAt), it is brought up to date like a younger one, to 10 days old at most.
// - The scan sets the Ethereum list's file time to 1970 when the owner's watch list changed: save then keeps no Ethereum list, so
//   the next run builds it.
// Public log: counts, ages and yes/no only. Never fails the run (exit 0): without a list the pass builds one.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isEnvelope, open, openLock, seal } from '../lib/lock.mjs';
import { ringFor } from '../lib/keyring.mjs';
import { CHAINS } from '../lib/chains.mjs';
import { ZERO } from '../lib/pools.mjs';
import { readState, priceTvl } from '../lib/discover.mjs';
import { priceTokens, UNIVERSE_STALE_MS } from '../lib/universe.mjs';
import { dexScreenerPairsNow } from '../lib/aggregators.mjs';
import { makeMulticall } from '../lib/multicall.mjs';
import { makeRpc, getJson as rawGetJson } from '../lib/rpc.mjs';
import { makeApiCounter } from '../lib/apicount.mjs';
import { ECONOMY } from './pace.mjs';

export const KEPT = 'lists.json', CHAIN_IDS = Object.freeze(['ethereum', 'base']);
export const AGG_FLOOR = 50_000; // a v3 pool's aggregator reserve is asked again from this TVL
const H = 3600e3;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const fileOf = (id, outDir = 'out') => path.join(outDir, `pools-${id}.json`);
const text = (list) => JSON.stringify(list, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
const word = (e) => (/^(missing|bad|wrong|refusing|unread|not )/.test(String(e?.message)) ? String(e.message).replace(/[^A-Za-z ,.:]/g, '').slice(0, 60) : e?.name || 'Error');

// ---- the kept file: { v: 1, kind: 'pool-lists', t, lists: { <chain>: { builtAt, list } | null } }, sealed --------------------------
export function readKept(dir, keys) {
  const f = path.join(dir, KEPT);
  if (!fs.existsSync(f)) return null;
  let env;
  try { env = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { throw new Error('bad kept file: not JSON'); }
  if (!isEnvelope(env)) throw new Error('refusing: the kept lists are not sealed');
  for (const k of keys) { let x = null; try { x = open(env, k); } catch { x = null; } if (x != null) { const o = JSON.parse(x); if (o?.v === 1 && o.kind === 'pool-lists' && o.lists) return o; break; } }
  throw new Error('bad kept file: it does not open with this lock');
}
export function writeKept(dir, kept, key) {
  const env = seal(kept, key, { t: kept.t });
  if (!isEnvelope(env)) throw new Error('refusing: not sealed');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, KEPT), JSON.stringify(env));
}

// ---- one list brought up to date, in place --------------------------------------------------------------------------------
// deps: { getJson, mc, tag, block, now, pairs?, prices? }. Throws ('unread: …') when it can't be: the caller builds the list anew.
export async function refreshList(list, CH, { getJson, mc, tag, block, now, pairs = dexScreenerPairsNow, prices = priceTokens }) {
  const C = CH.c, quotes = C.quotes, isQuote = new Set(quotes.map((q) => q.address)), v3 = list.v3, v4 = list.v4;
  let unread = await readState(mc, tag, { v3, v4, stateView: C.v4StateView });
  if (unread) { // asked once more: only what nobody answered
    await readState(mc, tag, { v3: v3.filter((p) => !p.slot0 || p.liquidity == null || p.bal0 == null || p.bal1 == null), v4: v4.filter((p) => p.liquidity == null), stateView: C.v4StateView });
    unread = v3.filter((p) => p.bal0 == null || p.bal1 == null).length + v4.filter((p) => p.liquidity == null).length;
  }
  if (unread > 0.05 * (v3.length + v4.length)) throw new Error('unread: pool states');
  // prices, as scripts/pools.mjs reads them: the quote tokens fresh and confident only, then every other token of a listed pool
  const usd = new Map(), real = quotes.filter((q) => q.address !== ZERO);
  const lj = await getJson(`https://coins.llama.fi/prices/current/${real.map((q) => `${CH.llama}:${q.address}`).join(',')}`, {}, 20000).catch(() => null);
  const llama = new Map(Object.entries(lj?.coins || {}).map(([k, v]) => [k.toLowerCase(), v]));
  for (const q of quotes) {
    const c = llama.get(`${CH.llama}:${q.priceAs || q.address}`);
    if (c && c.price > 0 && now / 1000 - c.timestamp < 3600 && (c.confidence ?? 1) >= 0.9) usd.set(q.address, c.price);
  }
  if (quotes.some((q) => !usd.has(q.address))) throw new Error('unread: quote prices');
  const inPools = new Set([...v3, ...v4].flatMap((p) => [p.t0, p.t1]));
  const want = list.tokens.map((t) => t.address).filter((a) => !isQuote.has(a) && inPools.has(a));
  const tp = await prices(getJson, CH.llama, want);
  for (const a of want) if (tp.usd.has(a)) usd.set(a, tp.usd.get(a));
  for (const t of list.tokens) t.usd = usd.get(t.address) ?? null;
  priceTvl(v3, { dec: new Map(list.tokens.map((t) => [t.address, t.decimals])), usd, quoteSet: isQuote });
  // the aggregator's reserves (which v4 pools are scanned hangs on them): a pool it answered without has none now; one nobody
  // answered for keeps the list's figure (under 48 hours old, only the scan's first sieve)
  const ids = [...v4.filter((p) => p.aggReserveUsd != null || p.liquidity > 0n), ...v3.filter((p) => p.aggReserveUsd != null || p.tvl >= AGG_FLOOR)].map((p) => p.id);
  const ag = await pairs(getJson, CH.dexscreener, ids).catch(() => null);
  if (ag) {
    const asked = new Set(ids);
    for (const p of [...v3, ...v4]) {
      const a = ag.got.get(p.id);
      if (a) { p.aggReserveUsd = a.reserveUsd ?? null; p.aggVolumeUsd24h = a.volumeUsd24h ?? null; } else if (asked.has(p.id) && !ag.unread.has(p.id)) { p.aggReserveUsd = null; p.aggVolumeUsd24h = null; }
    }
  }
  list.t = now; list.block = block;
  return { pools: v3.length + v4.length, unread, priced: want.filter((a) => usd.has(a)).length, tokens: want.length, aggregator: ag ? ag.got.size : null };
}

// ---- can the pass build the list at all? (scripts/pools.mjs needs the coin list, lib/universe.mjs cachedUniverse) ------------------
export const BRIDGE_MS = 10 * 24 * H, RETRY_BUILD_MS = 20 * H; // how old a list may get while no rebuild works; when one is tried again
// file: out/cache/universe.json. → { ageMs (null: none saved), why (null: a rebuild can work) }
export function blockedBuild({ file, out, now = Date.now() }) {
  let t = null;
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j?.v === 1 && isNum(j.t) && Array.isArray(j.markets) && j.markets.length && Array.isArray(j.list)) t = j.t; } catch { t = null; }
  const ageMs = t == null ? null : now - t;
  return { ageMs, why: out && !(ageMs != null && ageMs < UNIVERSE_STALE_MS) ? "no coin list while CoinGecko's month is out" : null };
}

// ---- open and save ----------------------------------------------------------------------------------------------------------
// chainDeps(CH) → { mc, tag, block } or null (no block).
export async function openLists({ dir, outDir = 'out', keys, now = Date.now, say = console.log, getJson, chainDeps, refresh = refreshList, maxAgeMs = ECONOMY.listMaxAgeMs, blocked = null, retryMs = 45e3, pause = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const out = {};
  let kept = null;
  try { kept = readKept(dir, keys); } catch (e) { say(`pool lists: kept copy not used (${word(e)})`); }
  if (!kept) { say('pool lists: none kept; the pass builds them'); return out; }
  await Promise.all(CHAIN_IDS.map(async (id) => {
    const k = kept.lists[id], CH = CHAINS[id];
    if (!k?.list || !isNum(k.builtAt)) { out[id] = 'none'; say(`pool list ${id}: none kept (or the watch list changed); the pass builds it`); return; }
    const age = now() - k.builtAt, h = (age / H).toFixed(1);
    // the Ethereum list decides: from 44 hours the pass builds both anew (Base's old one stays there in case its rebuild breaks)
    // unless a rebuild can't work now, or just left no list: then the kept one goes on, brought up to date
    const failed = isNum(k.failedAt) && now() - k.failedAt < RETRY_BUILD_MS, bridge = age >= maxAgeMs && age < BRIDGE_MS ? blocked || (failed ? 'the last rebuild left no list' : null) : null;
    if (id === 'ethereum' && bridge) say(`pool list ethereum: ${h} h old, not built anew (${bridge}); the kept one goes on`);
    if (id === 'ethereum' && !bridge && !(age >= 0 && age < maxAgeMs)) { out[id] = 'old'; say(`pool list ethereum: built ${h} h ago; the pass builds it anew`); return; }
    const t0 = now(), put = (list) => { fs.mkdirSync(outDir, { recursive: true }); fs.writeFileSync(fileOf(id, outDir), text(list)); };
    let why = null;
    for (let k2 = 0; k2 < 2; k2++) {
      if (k2) await pause(retryMs);
      try {
        const d = await chainDeps(CH), list = structuredClone(k.list);
        if (!d) throw new Error('unread: no block number');
        const r = await refresh(list, CH, { ...d, getJson, now: now() });
        list.listBuiltAt = k.builtAt;
        put(list);
        out[id] = 'refreshed';
        say(`pool list ${id}: built ${h} h ago, brought up to date: ${r.pools} pools read again (${r.unread} unread), ${r.priced} of ${r.tokens} tokens priced, aggregator ${r.aggregator ?? 'unread'}; ${Math.round((now() - t0) / 1000)} s`);
        return;
      } catch (e) { why = word(e); }
    }
    out[id] = 'failed';
    // Base's as it was kept: the scan takes it while its own time is under 2 days old, as after a rebuild that broke
    if (id !== 'ethereum') { put({ ...k.list, listBuiltAt: k.builtAt }); out[id] = 'as kept'; }
    say(`pool list ${id}: not brought up to date (${why}); ${id === 'ethereum' ? 'the pass builds it anew' : 'used as kept'}`);
  }));
  return out;
}

export function saveLists({ dir, outDir = 'out', key, keys = [key], now = Date.now(), say = console.log }) {
  const lists = {};
  let prev = null;
  try { prev = readKept(dir, keys); } catch { prev = null; }
  for (const id of CHAIN_IDS) {
    let list = null, changed = false;
    try {
      changed = fs.statSync(fileOf(id, outDir)).mtimeMs < 1e12; // set back to 1970 by the scan: the watch list changed
      list = JSON.parse(fs.readFileSync(fileOf(id, outDir), 'utf8'));
    } catch { list = null; }
    if (list && !changed && isNum(list.t) && Array.isArray(list.v3) && Array.isArray(list.v4) && Array.isArray(list.tokens)) lists[id] = { builtAt: isNum(list.listBuiltAt) ? list.listBuiltAt : list.t, list, ...(isNum(list.listBuiltAt) && isNum(prev?.lists?.[id]?.failedAt) ? { failedAt: prev.lists[id].failedAt } : {}) };
    else lists[id] = changed || !prev?.lists?.[id] ? null : { ...prev.lists[id], failedAt: now }; // no file this run: the kept one stands, with its age, and the rebuild counts as failed
  }
  if (!lists.ethereum && !lists.base && !prev) { say('pool lists: none to keep'); return false; }
  writeKept(dir, { v: 1, kind: 'pool-lists', t: now, lists }, key);
  say(`pool lists: kept, sealed (${CHAIN_IDS.map((id) => `${id} ${lists[id] ? `built ${((now - lists[id].builtAt) / H).toFixed(1)} h ago` : 'none: the next run builds it'}`).join(', ')})`);
  return true;
}

async function main(argv, env = process.env) {
  const i = argv.indexOf('--dir'), dir = i >= 0 ? argv[i + 1] : null;
  if (!dir || !['open', 'save'].includes(argv[0])) { console.log('usage: lists.mjs open|save --dir <kept folder>'); process.exitCode = 2; return; }
  try { const { restoreKeysFile } = await import('../scripts/publish-data.mjs'); if (argv[0] === 'open') restoreKeysFile(); } catch { /* the lock's own check decides */ }
  let ring;
  try { ring = ringFor(openLock({ env }).keys, 'out/data'); } catch (e) { console.log(`pool lists: ${argv[0] === 'open' ? 'not opened' : 'not kept'} (${word(e)})`); return; }
  const keys = ring.openers('guests.json'), key = ring.keyFor('guests.json'); // the private key: the watch list travels in the lists
  if (argv[0] === 'save') { saveLists({ dir, key, keys }); return; }
  const apis = makeApiCounter({ file: 'out/cache/apis.json' }), getJson = apis.wrap(rawGetJson);
  const chainDeps = async (CH) => {
    const rpc = makeRpc(CH.rpcs, { timeout: 25000, maxRefusals: 4 }), tag = await rpc.call('eth_blockNumber', []);
    return tag == null ? null : { mc: makeMulticall(rpc, { chunk: 400, concurrency: 3 }), tag, block: parseInt(tag, 16) };
  };
  const b = blockedBuild({ file: 'out/cache/universe.json', out: apis.isOut() });
  console.log(`coin list: ${b.ageMs == null ? 'none saved' : `${(b.ageMs / (24 * H)).toFixed(1)} days old`} (used to ${UNIVERSE_STALE_MS / (24 * H)}); CoinGecko's month: ${apis.isOut() ? 'out' : 'not out'}`);
  await openLists({ dir, keys, getJson, chainDeps, blocked: b.why });
  apis.save();
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(process.argv.slice(2)); } catch (e) { console.log(`pool lists: ${word(e)}; the pass builds them`); }
  process.exit(process.exitCode ?? 0); // no open socket keeps the step waiting
}
