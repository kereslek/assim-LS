// Keyed RPC providers (Alchemy, Infura) as the first nodes on Ethereum and Base, when a GitHub Actions secret holds a key: the
// owner's "yes, build in the Alchemy key" (20 Dec 2026), then "Alchemy or Infura, whichever key exists" the same day. With
// ALCHEMY_KEY set Alchemy is first in each chain's lists, with INFURA_KEY Infura (after Alchemy when both are set), and the
// public nodes follow as the fallback. Without either key nothing here is used: lib/chains.mjs's lists are the public nodes
// alone, exactly as before. A provider is one more node (rule 12: its answers go through the same checks as any node's;
// missing is never zero), first in line, within a budget that keeps its free plan's quota whole.
//
// A key never leaves this module. The node lists hold a placeholder with the host and a lane, never a path or a key
// (https://eth-mainnet.g.alchemy.com/#head, https://base-mainnet.infura.io/#archive, …/#exact); the key is joined to the path
// (/v2/<key>, /v3/<key>) only in the request itself; every failure of such a request is rebuilt from safe parts (the provider,
// the chain, an HTTP status, a category word) and never carries the request's own error, its cause, the URL or the answer's
// text; an error message an answer carries is scrubbed before anyone reads it. The public lines, health and stats are counts.
//
// The free plans (searched 20 Dec 2026; the providers' sites are out of the session's reach, so the diag part `rpckeys`
// measures the rest from Actions):
//   Alchemy: 30M compute units (CU) a month, about 300 CU a second (sources say 300-500), eth_getLogs limited to a small block
//     range (10 blocks, by a third-party table); each method costs its CU, a batch the sum of its requests.
//   Infura: 3M credits a day (reset 00:00 UTC; HTTP 402 once spent), 500 credits a second; eth_call 80, eth_getLogs 255,
//     eth_chainId 5, most others 80; a batch costs each request plus the batch itself; eth_getLogs answers at most 10,000 logs.
//
// The guard (each provider's own, PROVIDERS below), so a free quota never runs out:
//   - a day's cap (both chains together, every process of the UTC day: out/cache/keyrpc-<provider>.json between processes,
//     live.json health.rpcKeys between loop jobs): Alchemy 450,000 CU (under half of its plan's ~970,000 a day; and 14M of
//     the month's 30M), Infura 1,200,000 credits (40% of its 3M a day);
//   - paced through the day: by a moment, at most dayCap × (the day's share gone + 2 h), so the first passes after 00:00 UTC
//     can't spend the whole day;
//   - lanes by what is read, so bulk reads the public nodes already serve can't starve the reads where they fail: the latest
//     state (#head: maps, state, prices) at most 25% of the day's allowance, past state outside the exact-day reader
//     (#archive: past maps, backfills) at most 35%; the exact-day reader's reads (#exact: block times, state at each day's
//     ends, its logs) and every eth_getLogs take the rest;
//   - throughput: on average at most 150 CU (Alchemy) or 150 credits (Infura) a second, under half the plan's, 2 s of it at
//     once, and Infura at most 5 requests in flight (its free plan refuses past about 6-7 at once: diag rpckeys, 20 Dec 2026);
//     a request that would go past either is not sent to the provider (the next node answers), so the pass never waits;
//   - HTTP 429 (or an answer that names a per-second rate): the provider pauses 2 s, doubling to 60 s, and after 5 such
//     refusals in a process it is off for the rest of that process (the pass); an answer that names the plan's quota (Infura's
//     402, Alchemy's monthly capacity) marks the quota's period out (Infura: the UTC day, Alchemy: the month), carried, and
//     clears itself when the period ends, as CoinGecko's quota does (lib/apicount.mjs);
//   - eth_getLogs: a plan's block-range limit is learned from its first refusal ("... up to a N block range" on the free plan)
//     and kept (re-tried after a week); a log read over that span is not sent to that provider (the next node reads it), one
//     within it is. A result cap (Infura's 10,000 logs, Alchemy's response size) is not a plan limit: the reader halves its
//     chunk as for any refusal;
//   - eth_blockNumber never goes to a keyed provider: the chain's head comes from the public nodes, so the state read at that
//     block is one every node already holds (a provider may run a block or two ahead of them);
//   - 401/403 (a refused key, or a chain the key's app does not serve): off for that chain for the process.
// A request a provider is not asked, or does not answer, moves on to the next node at once ("fell back"); nothing is retried.
//
//   meter('alchemy').post(url, body, timeoutMs)  // lib/rpc.mjs makeRpc's post for a keyed URL: the JSON answer, or throws
//                                                 // KeySkip (not sent / not answered: next node, no refusal) or a safe Error
//   keyedLines() → the public lines, keyedHealth() → live.json health.rpcKeys, seedKeyed(health.rpcKeys)
import fs from 'node:fs';
import path from 'node:path';

const freeze = (o) => Object.freeze(o);
export const PROVIDERS = freeze({
  alchemy: freeze({
    id: 'alchemy', env: 'ALCHEMY_KEY', unit: 'CU', path: '/v2/', quota: 'month',
    hosts: freeze({ ethereum: 'eth-mainnet.g.alchemy.com', base: 'base-mainnet.g.alchemy.com' }),
    // Alchemy's compute-unit table (the higher figure where sources differ); methods not listed cost costDefault
    cost: freeze({
      eth_blockNumber: 10, eth_chainId: 10, eth_gasPrice: 20, eth_feeHistory: 20, eth_call: 26, eth_getLogs: 75,
      eth_getBlockByNumber: 20, eth_getBlockByHash: 20, eth_getCode: 20, eth_getBalance: 20, eth_getStorageAt: 20,
      eth_getTransactionByHash: 20, eth_getTransactionReceipt: 20, eth_getTransactionCount: 26, eth_estimateGas: 87, eth_getBlockReceipts: 500,
    }),
    costDefault: 100, batchCost: 0,
    dayCap: 450_000, monthCap: 14_000_000, cups: 150, maxInFlight: Infinity,
  }),
  infura: freeze({
    id: 'infura', env: 'INFURA_KEY', unit: 'credits', path: '/v3/', quota: 'day',
    hosts: freeze({ ethereum: 'mainnet.infura.io', base: 'base-mainnet.infura.io' }),
    // Infura's credit table: 80 a request unless listed
    cost: freeze({ eth_chainId: 5, eth_getLogs: 255, eth_estimateGas: 300, eth_getBlockReceipts: 1000 }),
    costDefault: 80, batchCost: 80,
    // throughput: 150 credits a second and at most 5 requests in flight (diag rpckeys, run 50677426446: about 6-7 requests at
    // once pass the free plan, 3-4 of 10 at once drew a 429; a real pass at 200 a second and no in-flight cap was rate-limited 7 times)
    dayCap: 1_200_000, monthCap: Infinity, cups: 150, maxInFlight: 5,
  }),
});
export const PROVIDER_ORDER = Object.freeze(['alchemy', 'infura']); // Alchemy first when both keys are set
export const LANES = Object.freeze(['head', 'archive', 'exact']);
// the guard's settings every provider shares
export const KEYRPC = freeze({
  share: freeze({ head: 0.25, archive: 0.35 }), // a lane's most of the day's allowance (#exact and eth_getLogs: the total only)
  paceLeadMs: 2 * 3600e3, burstSec: 2,
  backoffMs: 2000, backoffMaxMs: 60e3, maxRateLimited: 5,
  spanRecheckMs: 7 * 86400e3,
  saveEvery: 50,
});
export const fileOf = (provider) => `out/cache/keyrpc-${provider}.json`;

const HOSTS = new Map(); // host → [provider, chain]
for (const p of Object.values(PROVIDERS)) for (const [c, h] of Object.entries(p.hosts)) HOSTS.set(h, [p.id, c]);

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
// A provider's key as the environment gives it, or null: missing, or not in the form the providers issue (letters, digits,
// - and _), which would otherwise end up inside a URL parser's error text.
export const keyOf = (provider, env = process.env) => { const k = String(env?.[PROVIDERS[provider]?.env] ?? '').trim(); return KEY_RE.test(k) ? k : null; };
export const keyState = (provider, env = process.env) => (!String(env?.[PROVIDERS[provider]?.env] ?? '').trim() ? 'none' : keyOf(provider, env) ? 'set' : 'malformed');
// the providers with a key, in order
export const keyedProviders = (env = process.env) => PROVIDER_ORDER.filter((p) => keyOf(p, env));

const hostOf = (u) => { try { return new URL(String(u)).hostname; } catch { return null; } };
const quick = (u) => typeof u === 'string' && (u.includes('.g.alchemy.com') || u.includes('infura.io'));
export const isKeyedUrl = (u) => quick(u) && HOSTS.has(hostOf(u));
export const providerOf = (u) => (isKeyedUrl(u) ? HOSTS.get(hostOf(u))[0] : null);
export const chainOfUrl = (u) => (isKeyedUrl(u) ? HOSTS.get(hostOf(u))[1] : null);
export const laneOf = (u) => { const m = /#(\w+)$/.exec(String(u)); return m && LANES.includes(m[1]) ? m[1] : 'head'; };
// The placeholder a node list holds: host and lane only.
export const keyedUrl = (provider, chain, lane = 'head') => `https://${PROVIDERS[provider].hosts[chain]}/#${LANES.includes(lane) ? lane : 'head'}`;
// A chain's node list with each keyed provider first (Alchemy, then Infura) when its key is set; with none the very same list.
export function withKeyed(chain, lane, list, env = process.env) {
  const ps = keyedProviders(env).filter((p) => PROVIDERS[p].hosts[chain]);
  if (!ps.length) return list;
  return Object.freeze([...ps.map((p) => keyedUrl(p, chain, lane)), ...list.filter((u) => !isKeyedUrl(u))]);
}
// A list's keyed entries moved to another lane (lib/exactfees.mjs chainIo: the exact-day reader's own reads).
export const inLane = (list, lane) => list.map((u) => (isKeyedUrl(u) ? keyedUrl(providerOf(u), chainOfUrl(u), lane) : u));

// Any text with the keys and every keyed provider's URL path taken out: the host alone stays.
const URL_RE = /(?:(?:https?|wss?):\/\/)?((?:[a-z0-9-]+\.)*(?:g\.alchemy\.com|infura\.io))(?::\d+)?(?:[/#?][^\s"'`<>()[\]{},;|\\]*)?/gi;
export function scrubKeys(s, keys = activeKeys()) {
  let t = String(s ?? '').replace(URL_RE, '$1');
  for (const k of keys) if (k) t = t.split(k).join('[key]');
  return t;
}
let envKeys;
const activeKeys = () => {
  envKeys ??= PROVIDER_ORDER.map((p) => keyOf(p, process.env)).filter(Boolean);
  return [...new Set([...envKeys, ...Object.values(meters).map((m) => m?.key).filter(Boolean)])];
};

// Not sent to the provider, or not answered in a way the next node should wait for: makeRpc moves on, no refusal counted.
export class KeySkip extends Error {
  constructor(provider, why) { super(`${provider} not used (${why})`); this.name = 'KeySkip'; this.skip = true; this.why = why; }
}
const safeError = (provider, chain, what, status = null) => { const e = new Error(`${provider} ${chain}: ${what}`); if (status != null) e.status = status; return e; };
// a failed request's category: a timeout, a system code (capitals, digits and _ only), else "network"
const netWhy = (e) => {
  if (e?.name === 'AbortError' || e?.name === 'TimeoutError') return 'timeout';
  for (const c of [e?.cause?.code, e?.code]) if (typeof c === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(c)) return c;
  return 'network';
};

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);
const n0 = (x) => (isNum(x) && x >= 0 ? x : 0);
const hex = (x) => (typeof x === 'string' && /^0x[0-9a-f]+$/i.test(x) ? parseInt(x, 16) : isNum(x) ? x : null);
// an eth_getLogs request's block span, or null (a tag, a block hash: not known here)
export const spanOf = (q) => { const f = q?.params?.[0], a = hex(f?.fromBlock), b = hex(f?.toBlock); return a != null && b != null && b >= a ? b - a + 1 : null; };

const RATE_TEXT = /per second|throughput|rate limit|request rate|too many requests/i;
const QUOTA_TEXT = /monthly|month'?s? (capacity|limit)|capacity limit exceeded|out of compute units|quota|daily (request|credit)|request count exceeded|credits? (limit|exceeded|exhausted)/i;
const PLAN_TEXT = /free|tier|plan|upgrade|pay as you go|payg/i;
// The plan's eth_getLogs block-range limit an error names, or null: "up to a 10 block range", "up to a 2K block range", or the
// range it suggests ("this block range should work: [0x…, 0x…]"), only where it names the plan. A result cap (a response
// size, "more than 10000 results ... try with this block range") is that query's alone: null.
export function rangeLimitOf(msg) {
  const m = String(msg ?? '');
  if (!/block range|blocks? range/i.test(m) || !PLAN_TEXT.test(m) || /response size|results/i.test(m)) return null;
  const a = /up to an? ([\d,.]+)\s*([kK])?\s*block range/i.exec(m);
  if (a) { const n = Math.round(Number(a[1].replace(/,/g, '')) * (a[2] ? 1000 : 1)); if (n >= 1) return n; }
  const b = /should work:?\s*\[\s*(0x[0-9a-f]+)\s*,\s*(0x[0-9a-f]+)\s*\]/i.exec(m);
  if (b) { const n = parseInt(b[2], 16) - parseInt(b[1], 16) + 1; if (n >= 1) return n; }
  return null;
}
const errOf = (x) => (x && typeof x === 'object' && !Array.isArray(x) && x.error ? x.error : null);
const errText = (e) => (e ? `${e.message ?? ''} ${typeof e.data === 'string' ? e.data : ''}` : '');
// an answer's error fields with the keys and provider URLs taken out (a result itself is never touched)
const cleanErr = (x, keys) => {
  const e = errOf(x);
  if (!e) return x;
  const out = { ...x, error: { ...e } };
  if (e.message != null) out.error.message = scrubKeys(e.message, keys);
  if (e.data != null) out.error.data = typeof e.data === 'string' ? scrubKeys(e.data, keys) : e.data && typeof e.data === 'object' ? JSON.parse(scrubKeys(JSON.stringify(e.data), keys)) : e.data;
  return out;
};

const fresh = () => ({ calls: 0, logs: 0, archive: 0, exact: 0, head: 0, cost: 0, ok: 0, rateLimited: 0, fellBack: 0, errors: 0, skip: {} });

// One provider's meter. key: its key (null: never sends); file: the day's counts between processes; caps: overrides of the
// provider's settings (tests); fetch: the fetcher (default globalThis.fetch).
export function makeMeter({ provider, key = null, file = null, clock = Date.now, caps = {}, fetch: fetchFn = null, onExit = true } = {}) {
  const P = PROVIDERS[provider];
  if (!P) throw new Error('unknown provider');
  const C = { ...KEYRPC, ...P, ...caps, share: { ...KEYRPC.share, ...(caps.share || {}) } };
  const doFetch = fetchFn || ((...a) => globalThis.fetch(...a));
  const k = KEY_RE.test(String(key ?? '')) ? String(key) : null;
  const keys = k ? [k] : [];
  const per = {};
  const st = (c) => (per[c] ??= fresh());
  let day = dayOf(clock()), month = monthOf(clock());
  const cu = { day: 0, month: 0, head: 0, archive: 0 };
  let out = null; // the period (a day or a month, P.quota) the plan's quota ran out
  const span = {}; // chain → { max, t }: the plan's eth_getLogs block-range limit, as learned
  const off = {}; // chain → why (this process only)
  let pauseUntil = 0, rl = 0, offAll = null, sinceSave = 0, used = false, inFlight = 0;
  let tokens = C.cups * C.burstSec, refilled = clock();
  const period = () => (C.quota === 'day' ? day : month);
  const isOut = () => out != null && out === period();

  const roll = () => {
    const t = clock(), d = dayOf(t), mo = monthOf(t);
    if (mo !== month) { month = mo; cu.month = 0; }
    if (d !== day) { day = d; cu.day = 0; cu.head = 0; cu.archive = 0; }
    if (out != null && out !== period()) out = null;
  };
  const take = (x) => {
    if (!x || typeof x !== 'object') return;
    if (x.month === month) cu.month = Math.max(cu.month, n0(x.cu?.month));
    if (x.day === day) for (const l of ['day', 'head', 'archive']) cu[l] = Math.max(cu[l], n0(x.cu?.[l]));
    if (x.out != null && x.out === period()) out = x.out;
    for (const [c, s] of Object.entries(x.span || {})) {
      if (!P.hosts[c] || !isNum(s?.max) || s.max < 1 || !isNum(s?.t)) continue;
      if (!span[c] || s.t > span[c].t) span[c] = { max: Math.floor(s.max), t: s.t };
    }
  };
  if (file) { try { take(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* no file yet: today starts at 0 (or the seed) */ } }

  // the day's allowance by now (paced)
  const allowance = () => { const into = clock() - Date.parse(`${day}T00:00:00Z`); return C.dayCap * Math.min(1, Math.max(0, into + C.paceLeadMs) / 86400e3); };
  const reqLane = (q, urlLane) => (q?.method === 'eth_getLogs' ? 'logs' : urlLane);
  const costOf = (q) => (C.cost[q?.method] ?? C.costDefault);
  const costAll = (reqs, batch) => reqs.reduce((a, q) => a + costOf(q), batch ? C.batchCost : 0);
  const spanKnown = (c) => { const s = span[c]; return s && clock() - s.t < C.spanRecheckMs ? s.max : null; };
  const refill = () => { const t = clock(); tokens = Math.min(C.cups * C.burstSec, tokens + ((t - refilled) / 1000) * C.cups); refilled = t; };

  // why a request is not sent to the provider, or null
  function gate(chain, urlLane, reqs, batch) {
    if (!k) return 'no key';
    if (offAll) return offAll;
    if (off[chain]) return off[chain];
    roll();
    if (isOut()) return 'quota out';
    if (clock() < pauseUntil) return 'cooldown';
    if (reqs.some((q) => q?.method === 'eth_blockNumber')) return 'head tag';
    if (inFlight >= C.maxInFlight) return 'busy';
    const lim = spanKnown(chain);
    if (lim != null && reqs.some((q) => q?.method === 'eth_getLogs' && !(spanOf(q) != null && spanOf(q) <= lim))) return 'range';
    const cost = costAll(reqs, batch), allow = allowance();
    if (cu.month + cost > C.monthCap) return 'month cap';
    if (cu.day + cost > allow) return allow < C.dayCap ? 'pace' : 'day cap';
    for (const l of ['head', 'archive']) {
      const lc = reqs.filter((q) => reqLane(q, urlLane) === l).reduce((a, q) => a + costOf(q), 0);
      if (lc && cu[l] + lc > C.share[l] * allow) return `${l === 'head' ? 'latest-state' : 'past-state'} share`;
    }
    refill();
    if (tokens < cost) return 'throttle';
    return null;
  }
  function charge(chain, urlLane, reqs, batch) {
    const s = st(chain), extra = batch ? C.batchCost : 0;
    s.cost += extra; cu.day += extra; cu.month += extra; tokens -= extra;
    for (const q of reqs) {
      const c = costOf(q), l = reqLane(q, urlLane);
      s.calls++; s.cost += c; cu.day += c; cu.month += c; tokens -= c;
      if (l === 'logs') s.logs++;
      if (urlLane === 'archive') s.archive++; else if (urlLane === 'exact') s.exact++; else s.head++;
      if (l === 'head' || l === 'archive') cu[l] += c;
    }
    used = true;
    if (++sinceSave >= C.saveEvery) { sinceSave = 0; m.save(); }
  }
  const skip = (chain, why) => { const s = st(chain); s.fellBack++; s.skip[why] = (s.skip[why] || 0) + 1; return new KeySkip(provider, why); };
  const rateLimited = (chain) => {
    st(chain).rateLimited++; rl++;
    pauseUntil = clock() + Math.min(C.backoffMaxMs, C.backoffMs * 2 ** (rl - 1));
    if (rl >= C.maxRateLimited) offAll = 'rate limited';
  };
  const markOut = () => { if (!isOut()) { out = period(); m.save(); } };
  const learn = (chain, n) => { if (isNum(n) && n >= 1) { span[chain] = { max: Math.floor(n), t: clock() }; m.save(); } };

  const m = {
    provider, key: k,
    on: () => !!k,
    used: () => used,
    async post(u, body, timeout = 15000) {
      const chain = providerOf(u) === provider ? chainOfUrl(u) : null;
      if (!chain) throw new KeySkip(provider, 'not its host');
      const urlLane = laneOf(u), batch = Array.isArray(body), reqs = batch ? body : [body];
      const why = gate(chain, urlLane, reqs, batch);
      if (why) throw skip(chain, why);
      charge(chain, urlLane, reqs, batch);
      const s = st(chain);
      const c = new AbortController(), t = setTimeout(() => c.abort(), timeout);
      let r, text = '';
      inFlight++; // counted from the send until its answer is read (or failed): gate() runs before any await, so this holds
      try {
        r = await doFetch(`https://${P.hosts[chain]}${P.path}${k}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: c.signal });
        text = await r.text();
      } catch (e) {
        s.errors++; s.fellBack++;
        throw safeError(provider, chain, netWhy(e)); // the request's own error and its cause stay here: they may hold the URL
      } finally { clearTimeout(t); inFlight--; }
      let j = null;
      try { j = JSON.parse(text); } catch { /* not JSON */ }
      const errs = (Array.isArray(j) ? j : [j]).map(errOf).filter(Boolean);
      const said = scrubKeys(`${errs.map(errText).join(' ')} ${j == null || !r.ok ? text.slice(0, 600) : ''}`, keys);
      // the plan's quota (Infura's 402, a quota named in a refusal): its period out; a per-second refusal: back off
      const quota = r.status === 402 || ((r.status >= 400 || errs.length) && QUOTA_TEXT.test(said) && !/per second/i.test(said));
      if (quota) { markOut(); throw skip(chain, 'quota out'); }
      if (r.status === 429 || errs.some((e) => Number(e.code) === 429) || (errs.length && RATE_TEXT.test(said))) {
        rateLimited(chain);
        if (!batch || r.status >= 400) throw skip(chain, 'rate limited');
      }
      if (r.status === 401 || r.status === 403) { off[chain] = 'key refused'; throw skip(chain, 'key refused'); }
      // the plan's log range: learned from the refusal, and this read goes to the next node
      const lim = errs.map((e) => rangeLimitOf(errText(e))).find((x) => x != null);
      if (lim != null) { learn(chain, lim); if (!batch) throw skip(chain, 'range'); }
      if (!r.ok && !(j && errs.length)) { s.errors++; s.fellBack++; throw safeError(provider, chain, `HTTP ${r.status}`, r.status); }
      if (j == null) { s.errors++; s.fellBack++; throw safeError(provider, chain, 'not JSON'); }
      if (!batch && errs.length) { s.errors++; s.fellBack++; } // an error answer: makeRpc refuses it and asks the next node
      else {
        s.ok++;
        // a log read wider than the span learned answered: the plan allows more now
        for (const q of reqs) { const sp = spanOf(q); if (!batch && q?.method === 'eth_getLogs' && sp != null && span[chain] && sp > span[chain].max) learn(chain, sp); }
      }
      return batch && Array.isArray(j) ? j.map((x) => cleanErr(x, keys)) : cleanErr(j, keys);
    },
    stats: () => JSON.parse(JSON.stringify(per)),
    spent: () => ({ ...cu }),
    inFlight: () => inFlight,
    span: (c) => spanKnown(c),
    out: () => { roll(); return isOut() ? out : null; },
    health() {
      roll();
      return { day, month, cu: { ...cu }, cap: { day: C.dayCap, month: isNum(C.monthCap) ? C.monthCap : null }, out: isOut() ? out : null, span: JSON.parse(JSON.stringify(span)) };
    },
    seed(x) { roll(); take(x); },
    // the public line: counts only
    line() {
      if (!k) return null;
      roll();
      const f = (x) => Math.round(x).toLocaleString('en-US');
      const chains = Object.keys(P.hosts).map((c) => {
        const s = per[c] || fresh(), sk = Object.entries(s.skip).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${w} ${n}`).join(', ');
        return `${c} ${s.calls} calls (${s.logs} getLogs, ${s.archive} archive, ${s.exact} exact-day), ${s.rateLimited} rate-limited, ${s.fellBack} fell back${sk ? ` (${sk})` : ''}${s.errors ? `, ${s.errors} errors` : ''}`;
      });
      const spans = Object.keys(P.hosts).map((c) => `${c} ${span[c] ? `≤ ${f(span[c].max)} blocks` : 'not limited so far'}`).join(', ');
      const why = offAll || (isOut() ? `quota out until ${C.quota === 'day' ? 'the next UTC day' : 'the 1st'}` : null);
      return `${provider}: ${chains.join('; ')}; ~${C.unit} today ${f(cu.day)} of cap ${f(C.dayCap)} (${f(allowance())} by now; latest state ${f(cu.head)}, past state ${f(cu.archive)})`
        + `${isNum(C.monthCap) ? `, month ${f(cu.month)} of ${f(C.monthCap)}` : ''}; getLogs range ${spans}${why ? `; off: ${why}` : ''}`;
    },
    save() {
      if (!file) return;
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ v: 1, provider, ...m.health() })); } catch { /* live.json's copy carries it */ }
    },
  };
  if (file && onExit) process.once('exit', () => m.save());
  return m;
}

// This process's meters: each provider's key from the environment, its day's counts in out/cache/keyrpc-<provider>.json.
const meters = {};
export function meter(provider) {
  if (!PROVIDERS[provider]) throw new Error('unknown provider');
  return (meters[provider] ??= makeMeter({ provider, key: keyOf(provider), file: keyOf(provider) ? fileOf(provider) : null }));
}
export const setMeter = (provider, m) => { const prev = meters[provider] ?? null; if (m) meters[provider] = m; else delete meters[provider]; return prev; };

// The public lines (one per provider with a key; a key not in the providers' form says so, names only), [] without keys.
export function keyedLines(env = process.env) {
  const out = [];
  for (const p of PROVIDER_ORDER) {
    const s = keyState(p, env);
    if (s === 'malformed') out.push(`${p}: ${PROVIDERS[p].env} is set but not in the form keys are issued in (letters, digits, - and _); not used`);
    else if (s === 'set') { const l = meter(p).line(); if (l) out.push(l); }
  }
  return out;
}
// live.json health.rpcKeys: { alchemy?, infura? } for the providers with a key, or null with none
export function keyedHealth(env = process.env) {
  const ps = keyedProviders(env);
  return ps.length ? Object.fromEntries(ps.map((p) => [p, meter(p).health()])) : null;
}
// the last live.json's counts (health.rpcKeys) into this process's meters
export function seedKeyed(h, env = process.env) { for (const p of keyedProviders(env)) if (h?.[p]) meter(p).seed(h[p]); }

// One request to a provider alone, for the probe (scripts/probe-keyrpc.mjs): never throws, never returns anything with the
// key: { status, ms, json (errors scrubbed), why (a category, or a scrubbed snippet of a non-JSON answer) }. Spends nothing
// of the meter (the probe reports what it spent).
export async function probeOnce(provider, chain, body, { key = keyOf(provider), timeout = 30000, fetch: fetchFn = null } = {}) {
  const P = PROVIDERS[provider], doFetch = fetchFn || ((...a) => globalThis.fetch(...a));
  if (!P || !key || !P.hosts[chain]) return { status: 0, ms: 0, json: null, why: 'no key' };
  const c = new AbortController(), t = setTimeout(() => c.abort(), timeout), t0 = Date.now();
  try {
    const r = await doFetch(`https://${P.hosts[chain]}${P.path}${key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: c.signal });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* not JSON */ }
    const json = Array.isArray(j) ? j.map((x) => cleanErr(x, [key])) : j ? cleanErr(j, [key]) : null;
    return { status: r.status, ms: Date.now() - t0, json, why: j == null ? scrubKeys(text.slice(0, 200), [key]) : null };
  } catch (e) {
    return { status: 0, ms: Date.now() - t0, json: null, why: netWhy(e) };
  } finally { clearTimeout(t); }
}
