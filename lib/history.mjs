// USD price history for the volatility cross-check (tokenHistory), from three sources in this order:
//  - DefiLlama's chart API (coins.llama.fi/chart, daily points, small batches): first, no key.
//  - GeckoTerminal (public API, no key, about 30 calls a minute): for a token DefiLlama lacks, its top pool's
//    hourly USD candles (2 calls a token), a few tokens a pass.
//  - CoinGecko by contract address (Demo key, header x-cg-demo-api-key): /coins/{platform}/contract/
//    {address}/market_chart?vs_currency=usd&days=30 (hourly points), last, within the daily CoinGecko budget
//    (lib/apicount.mjs) and leaving room for the other CoinGecko readers.
// Each token's answer is kept for the UTC day in a small cache file, written as the answers come (every few
// tokens), so a pass that is stopped or a cancelled run resumes where it was instead of fetching everything again;
// a source that said it doesn't know a token is not asked again that day.
// Keys look like "ethereum:0x…". A coin no source answers is absent (unread), never a flat line.
import fs from 'node:fs';
import path from 'node:path';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const category = (e) => String(e?.message || e).replace(/[^A-Za-z0-9 ]/g, '').trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 24) || 'error';

export function parseChart(json) {
  const out = new Map();
  for (const [k, v] of Object.entries(json?.coins || {})) {
    const pts = (v?.prices || []).filter((p) => p && p.price > 0 && Number.isFinite(p.timestamp)).map((p) => ({ t: p.timestamp, price: p.price }));
    if (pts.length) out.set(k.toLowerCase(), pts.sort((a, b) => a.t - b.t));
  }
  return out;
}

// CoinGecko market_chart → [{ t (seconds), price }] ascending; null when the answer has no prices.
export function parseMarketChart(json) {
  if (!Array.isArray(json?.prices)) return null;
  const pts = json.prices.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && p[1] > 0).map(([ms, price]) => ({ t: Math.floor(ms / 1000), price }));
  return pts.length ? pts.sort((a, b) => a.t - b.t) : null;
}

// The day's answers on disk: { v: 1, entries: { key: { day: 'YYYY-MM-DD', t: ms, pts: [[t, price]], src?, no?: { source: 1 } } } }.
// A broken or missing file is an empty cache, never an error. With a file, every `saveEvery` answers are written
// at once (the progress survives a pass that is stopped).
export function makeHistoryCache(file, { now = Date.now(), saveEvery = 5 } = {}) {
  let data = { v: 1, entries: {} }, unsaved = 0;
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j?.v === 1 && j.entries && typeof j.entries === 'object') data = j; } catch { /* empty cache */ }
  const today = dayOf(now);
  const cur = (key) => { const e = data.entries[key]; return e && e.day === today ? e : null; };
  const c = {
    today,
    fresh(key) { const e = cur(key); return e && Array.isArray(e.pts) && e.pts.length ? e.pts.map(([t, price]) => ({ t, price })) : null; },
    missedToday(key) { const e = cur(key); return !!(e && (e.miss || e.no?.coingecko)); }, // CoinGecko said it doesn't know this token
    saidNo(key, src) { const e = cur(key); return !!(e && (e.no?.[src] || (src === 'coingecko' && e.miss))); },
    put(key, pts, src = null) { data.entries[key] = { day: today, t: now, pts: pts.map((p) => [p.t, p.price]), ...(src ? { src } : {}) }; c.tick(); },
    miss(key) { c.no(key, 'coingecko'); },
    no(key, src) { const e = cur(key); if (e?.pts?.length) return; data.entries[key] = { day: today, t: now, pts: [], ...(src === 'coingecko' ? { miss: true } : {}), no: { ...(e?.no || {}), [src]: 1 } }; c.tick(); },
    tick() { if (file && saveEvery > 0 && ++unsaved >= saveEvery) { try { c.save(); } catch { /* the end of the pass writes it */ } } },
    save() {
      unsaved = 0;
      for (const [k, e] of Object.entries(data.entries)) if (!(now - e.t < 3 * 86400e3)) delete data.entries[k]; // keep it small
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    },
    size: () => Object.keys(data.entries).length,
    // every entry as kept (the D1 raw tables' writer reads the settled days of each, lib/d1raw.mjs priceRows)
    entries: () => data.entries,
  };
  return c;
}

// keys: "ethereum:0x…". Returns { series: Map(key → points), unread: [keys], skipped: [keys], fetched, cached, calls, lastError }.
// budget (lib/budget.mjs): each call spends one; once spent, the keys left are unread and listed in skipped (not
// asked this pass: the day's cache fills over the next passes), with no waiting.
export async function coinGeckoHistory(getJson, keys, { key, days = 30, cache = null, spacingMs = 2200, tries = 3, maxCalls = 600, budget = null } = {}) {
  const series = new Map(), unread = [], skipped = [];
  let fetched = 0, cached = 0, calls = 0, lastError = null;
  const headers = { accept: 'application/json', ...(key ? { 'x-cg-demo-api-key': key } : {}) };
  for (const k of keys) {
    const hit = cache?.fresh(k);
    if (hit) { series.set(k, hit); cached++; continue; }
    if (cache?.missedToday(k)) { unread.push(k); continue; }
    const [platform, address] = k.split(':');
    if (!platform || !/^0x[0-9a-f]{40}$/.test(address || '') || calls >= maxCalls) { unread.push(k); continue; }
    if (budget?.over()) { unread.push(k); skipped.push(k); continue; }
    let pts = null, unknown = false;
    for (let i = 0; i < tries && !pts; i++) {
      if (budget && !budget.take()) break;
      calls++;
      try {
        pts = parseMarketChart(await getJson(`https://api.coingecko.com/api/v3/coins/${platform}/contract/${address}/market_chart?vs_currency=usd&days=${days}`, { headers }, 30000));
        if (!pts) { lastError = 'no prices'; break; }
      } catch (e) {
        lastError = category(e);
        if (/404/.test(lastError)) { unknown = true; break; } // CoinGecko doesn't know this contract: no retry today
        if (/budget/.test(lastError)) break; // the daily budget is spent: not asked again this pass
        await pause(Math.min(spacingMs * 8 * 2 ** i, budget ? budget.left() : Infinity)); // 429 or a hiccup: back off
      }
    }
    if (pts) { series.set(k, pts); cache?.put(k, pts, 'coingecko'); fetched++; } else { unread.push(k); if (unknown) cache?.miss(k); }
    if (!budget?.over()) await pause(spacingMs);
  }
  return { series, unread, skipped, fetched, cached, calls, lastError };
}

// DefiLlama's chart, the fallback. A probe (1 Nov 2026) found calls of 1 to 8 coins answer 200 while
// the scan's 30-coin calls got 400, so batches stay small, and a batch that gets 400 is split in
// halves until a coin it can't take stands alone (unread). (The cause, found 20 Dec 2026: at most 500 points a call,
// coins × span; 30 × 32 was 960, 8 × 32 is 256. See hourlyHistory.)
// budget (lib/budget.mjs): each call spends one; once spent, the keys left are unread at once.
export async function dailyHistory(getJson, keys, { days = 31, now = Math.floor(Date.now() / 1000), batch = 8, spacingMs = 1200, tries = 3, budget = null } = {}) {
  const out = new Map(), unread = [];
  let lastError = null, splits = 0;
  const start = now - days * 86400;
  async function read(part) {
    let j = null, bad = false;
    for (let k = 0; k < tries && !j && !bad; k++) {
      if (budget && !budget.take()) break;
      try { j = await getJson(`https://coins.llama.fi/chart/${part.join(',')}?start=${start}&span=${days + 1}&period=1d&searchWidth=600`, {}, 30000); } catch (e) {
        lastError = category(e);
        bad = /400/.test(lastError); // a bad request is not retried as is
        if (!bad) await pause(Math.min(spacingMs * 3 * 2 ** k, budget ? budget.left() : Infinity));
      }
    }
    if (!j && bad && part.length > 1 && !budget?.over()) { splits++; const h = Math.ceil(part.length / 2); await read(part.slice(0, h)); await read(part.slice(h)); return; }
    if (!j) { unread.push(...part); return; }
    for (const [k, v] of parseChart(j)) out.set(k, v);
    await pause(spacingMs);
  }
  for (let i = 0; i < keys.length; i += batch) await read(keys.slice(i, i + batch));
  return { series: out, unread, lastError, splits };
}

// GeckoTerminal: a token's top pool (by GeckoTerminal's own ranking), then that pool's hourly candles priced in
// USD for this token. ohlcv_list rows are [open time s, o, h, l, c, v]; a point is the close at the hour's end.
export const GT_NETWORK = { ethereum: 'eth', base: 'base' };
export function parseGtOhlcv(json, { nowS = Date.now() / 1000 } = {}) {
  const rows = json?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(rows)) return null;
  const pts = rows.filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number(r[4]) > 0).map((r) => ({ t: Math.min(r[0] + 3600, Math.floor(nowS)), price: Number(r[4]) })).filter((p) => p.t > 0);
  return pts.length ? pts.sort((a, b) => a.t - b.t) : null;
}
export async function geckoTerminalHistory(getJson, keys, { cache = null, hours = 744, spacingMs = 2500, maxTokens = 6, budget = null, nowS = Date.now() / 1000 } = {}) {
  const series = new Map(), unread = [];
  let calls = 0, asked = 0, lastError = null;
  const call = async (url) => { if (budget && !budget.take()) throw new Error('budget spent'); calls++; const j = await getJson(url, { headers: { accept: 'application/json' } }, 20000); await pause(spacingMs); return j; };
  for (const k of keys) {
    const [platform, address] = k.split(':'), net = GT_NETWORK[platform];
    if (!net || !/^0x[0-9a-f]{40}$/.test(address || '') || asked >= maxTokens || budget?.over()) { unread.push(k); continue; }
    asked++;
    try {
      const pools = await call(`https://api.geckoterminal.com/api/v2/networks/${net}/tokens/${address}/pools?page=1`);
      const top = Array.isArray(pools?.data) ? pools.data.map((p) => String(p?.attributes?.address || '').toLowerCase()).find((a) => /^0x[0-9a-f]{40,64}$/.test(a)) : null;
      if (!top) { unread.push(k); cache?.no(k, 'geckoterminal'); continue; }
      const pts = parseGtOhlcv(await call(`https://api.geckoterminal.com/api/v2/networks/${net}/pools/${top}/ohlcv/hour?aggregate=1&limit=${hours}&currency=usd&token=${address}`), { nowS });
      if (pts) { series.set(k, pts); cache?.put(k, pts, 'geckoterminal'); } else { unread.push(k); cache?.no(k, 'geckoterminal'); }
    } catch (e) {
      lastError = category(e);
      unread.push(k);
      if (/404/.test(lastError)) cache?.no(k, 'geckoterminal');
      if (/429|budget/.test(lastError)) { for (const r of keys.slice(keys.indexOf(k) + 1)) unread.push(r); break; } // rate-limited: the rest wait for a later pass
    }
  }
  return { series, unread, calls, asked, lastError };
}

// The whole history read, in the fallback order DefiLlama → GeckoTerminal → CoinGecko, each token once a UTC day
// (the cache). apis (lib/apicount.mjs): the daily CoinGecko budget; CoinGecko history leaves cgReserve calls of it
// for the pool list, the exchange screen and the market strip, and asks at most cgMax tokens a pass.
// budget (lib/budget.mjs): a part's read cap (another chain's), spent by every call of every source.
// Returns { series, unread, skipped, by: { cache, defillama, geckoterminal, coingecko }, calls: {…}, lastError }.
export async function tokenHistory(getJson, keys, { key, cache = null, apis = null, budget = null, cgReserve = 40, cgMax = 5, gtMax = 6, days = 30,
  llama = {}, gt = {}, cg = {} } = {}) {
  const series = new Map(), by = { cache: 0, defillama: 0, geckoterminal: 0, coingecko: 0 }, calls = { defillama: 0, geckoterminal: 0, coingecko: 0 };
  let lastError = null;
  for (const k of keys) { const hit = cache?.fresh(k); if (hit) { series.set(k, hit); by.cache++; } }
  let rest = keys.filter((k) => !series.has(k));
  // 1. DefiLlama
  const askL = rest.filter((k) => !cache?.saidNo(k, 'defillama'));
  if (askL.length && !budget?.over()) {
    let n = 0;
    const counted = budget ? { over: () => budget.over(), take: () => (budget.take() ? (n++, true) : false), left: () => budget.left() } : { over: () => false, take: () => (n++, true), left: () => Infinity };
    const r = await dailyHistory(getJson, askL, { days: days + 1, ...llama, budget: counted });
    calls.defillama = n;
    const failed = new Set(r.unread);
    for (const k of askL) {
      const pts = r.series.get(k);
      if (pts) { series.set(k, pts); cache?.put(k, pts, 'defillama'); by.defillama++; } else if (!failed.has(k)) cache?.no(k, 'defillama'); // answered without it
    }
    lastError = r.lastError ?? lastError;
  }
  rest = rest.filter((k) => !series.has(k));
  // 2. GeckoTerminal
  const askG = rest.filter((k) => !cache?.saidNo(k, 'geckoterminal'));
  if (askG.length && !budget?.over()) {
    const r = await geckoTerminalHistory(getJson, askG, { cache, maxTokens: gtMax, budget, ...gt });
    calls.geckoterminal = r.calls;
    for (const [k, pts] of r.series) { series.set(k, pts); by.geckoterminal++; }
    lastError = r.lastError ?? lastError;
  }
  rest = rest.filter((k) => !series.has(k));
  // 3. CoinGecko, last, within the day's budget
  const askC = rest.filter((k) => !cache?.missedToday(k));
  const skipped = [];
  if (askC.length) {
    const gate = {
      over: () => !!budget?.over() || (apis ? !apis.allow('coingecko', { reserve: cgReserve }) : false),
      take: () => !gate.over() && (budget ? budget.take() : true),
      left: () => (budget ? budget.left() : Infinity),
    };
    const r = await coinGeckoHistory(getJson, askC, { key, days, cache, tries: 2, maxCalls: cgMax, budget: gate, ...cg });
    calls.coingecko = r.calls;
    for (const [k, pts] of r.series) { series.set(k, pts); by.coingecko++; }
    skipped.push(...r.skipped);
    lastError = r.lastError ?? lastError;
  }
  const unread = keys.filter((k) => !series.has(k));
  return { series, unread, skipped, by, calls, lastError };
}

// A series sampled at given moments: the nearest point within tol seconds (default: 1.5 h, or 60% of
// the series' own spacing when it is coarser). A moment with no point near enough is left out.
export function sampleAt(points, times, tol = null) {
  const pts = points.filter((p) => p.price > 0).sort((a, b) => a.t - b.t);
  if (!pts.length) return [];
  const gaps = pts.slice(1).map((p, i) => p.t - pts[i].t).sort((a, b) => a - b);
  const w = tol ?? Math.max(5400, 0.6 * (gaps[Math.floor(gaps.length / 2)] ?? 0));
  const out = [];
  for (const t of times) {
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m].t < t) lo = m + 1; else hi = m; }
    const c = [pts[lo], pts[lo - 1]].filter(Boolean).sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
    if (c && Math.abs(c.t - t) <= w) out.push({ t, price: c.price });
  }
  return out;
}

// Two USD series → token0 in token1 at the given moments (both sampled the same way).
export function ratioAt(a, b, times, tol = null) {
  const sb = new Map(sampleAt(b, times, tol).map((p) => [p.t, p.price]));
  return sampleAt(a, times, tol).filter((p) => sb.has(p.t)).map((p) => ({ t: p.t, price: p.price / sb.get(p.t) }));
}

// ---- hourly market prices for σ (15 Dec 2026; lib/windows.mjs SIGMA) -------------------------------------------------
// The APR audit's follow-up: a thin, high-fee pool's own hourly price bounces inside the arbitrage band, so the windows read
// σ from the MARKET's hourly prices first. DefiLlama's chart (the host and key-less API dailyHistory already reads) at
// period=1h: an aggregator's price, CoinGecko's for a listed coin.
// DefiLlama's limit (the probe of 20 Dec 2026, scripts/diag.mjs hourly): a call's coins × points at most 500 (400 "Requested
// 1920 data points exceeds the maximum of 500"), whatever the period; a coin it doesn't know, or a malformed key, is only left
// out of a 200 answer. The reader before asked 8 coins × 240 points (1,920) on every first read and read those first, so its
// calls were refused, their halves refused again, and a pass's 12 calls were spent on a handful of tokens (Ethereum, 20 Dec:
// 6 of 115 read, 109 left for later). Now (planHourly): each token's points from its start to now in hour steps (never a
// point after now); the tokens needing the fewest points first (the incremental reads, up to `batch` coins a call), the
// 31-day first reads last (2 coins × 250 points a call, 3 calls for both), packed only while packing saves calls, never more
// than maxPoints points a call. A 400 whose answer names a lower maximum reads on with it (no split); any other 400 is split
// in halves, at most maxSplits a pass (enough to single out one coin of a full batch), and a coin refused alone is refused;
// the coins of a part still refused once the splits are spent are only unread this pass. A call that fails otherwise
// (timeout, 5xx, 429) is tried `tries` times, then its coins are unread this pass. budget
// (lib/budget.mjs): each call spends one; once spent, the keys left are unread and skipped (asked on a later pass).
//   keys   "ethereum:0x…" (as tokenHistory); from: Map(key → seconds to read from) or a number (s) for every key
// → { series: Map(key → [{ t (s), price }] ascending), unread: [keys], skipped: [keys the budget left unasked],
//   refused: [keys refused alone], absent: [keys a 200 answer left out: DefiLlama doesn't know them],
//   calls, splits, lastError, why: the refusals' category ('points', or the error's own, e.g. 'HTTP 400'), maxPoints: the
//   limit read on with }. Every list holds only keys with no points; a coin no call answered is absent from series.
export const HOURLY = Object.freeze({ hours: 31 * 24, maxPoints: 500, batch: 40, maxSplits: 6, keepHours: 32 * 24, freshMs: 2 * 3600e3, noMs: 12 * 3600e3, spacingMs: 800, tol: 2400 });
const ptsFrom = (s, now) => Math.floor((now - s) / 3600) + 1; // hour steps from s, the last no later than now
const callsFor = (c, n, maxPoints) => Math.ceil(n / Math.max(1, Math.min(n, Math.floor(maxPoints / c))));
// The requests: [[key, start (s)]] → [{ keys, start }], cheapest first. A request of c coins reads floor(maxPoints / c) points a
// call (chunks from its start); a key joins the request before it only when that takes fewer calls than reading it on its own.
export function planHourly(starts, { now, maxPoints = HOURLY.maxPoints, batch = HOURLY.batch } = {}) {
  const items = [...starts].filter(([, s]) => Number.isFinite(s) && s < now).map(([k, s]) => ({ k, s, n: ptsFrom(s, now) }))
    .sort((a, b) => a.n - b.n || (a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  const out = [];
  let cur = null;
  for (const it of items) {
    if (cur) {
      const c = cur.keys.length + 1, start = Math.min(cur.start, it.s);
      if (c <= batch && c <= maxPoints && callsFor(c, ptsFrom(start, now), maxPoints) < callsFor(c - 1, ptsFrom(cur.start, now), maxPoints) + callsFor(1, it.n, maxPoints)) {
        cur.keys.push(it.k); cur.start = start; continue;
      }
    }
    cur = { keys: [it.k], start: it.s };
    out.push(cur);
  }
  return out;
}
export async function hourlyHistory(getJson, keys, { from = null, now = Math.floor(Date.now() / 1000), hours = HOURLY.hours, maxPoints = HOURLY.maxPoints, batch = HOURLY.batch, maxSplits = HOURLY.maxSplits, spacingMs = HOURLY.spacingMs, tries = 2, budget = null } = {}) {
  const series = new Map(), skipped = new Set(), refused = new Set(), failed = new Set(), seen = new Set();
  let calls = 0, splits = 0, lastError = null, why = null, maxPts = maxPoints, spent = false;
  const startOf = (k) => { const s = from instanceof Map ? from.get(k) : Number.isFinite(from) ? from : null; return Math.max(now - hours * 3600, Number.isFinite(s) ? Math.floor(s / 3600) * 3600 : -Infinity); };
  const add = (m) => { for (const [k, pts] of m) { const all = new Map((series.get(k) || []).map((p) => [p.t, p])); for (const p of pts) all.set(p.t, p); series.set(k, [...all.values()].sort((a, b) => a.t - b.t)); } };
  const limitOf = (e) => { const m = /maximum of (\d+)/i.exec(String(e?.body ?? '')); return m ? Number(m[1]) : null; };
  const isBad = (e) => e?.status === 400 || /\b400\b/.test(String(e?.message ?? e));
  async function read(part, a0) {
    let a = a0;
    while (a <= now) {
      const n = Math.min(Math.max(1, Math.floor(maxPts / part.length)), ptsFrom(a, now));
      let j = null, bad = null;
      for (let k = 0; k < tries && !j && !bad; k++) {
        if (spent || (budget && !budget.take())) { spent = true; for (const x of part) skipped.add(x); return; }
        if (calls++ && spacingMs > 0) await pause(Math.min(spacingMs, budget ? budget.left() : Infinity));
        try { j = await getJson(`https://coins.llama.fi/chart/${part.join(',')}?start=${a}&span=${n}&period=1h&searchWidth=600`, {}, 30000); } catch (e) {
          lastError = category(e);
          if (isBad(e)) bad = e;
          else if (k + 1 < tries) await pause(Math.min(spacingMs * 3 * 2 ** k, budget ? budget.left() : Infinity));
        }
      }
      if (bad) {
        const lim = limitOf(bad);
        if (lim >= 1 && lim < maxPts) { maxPts = lim; continue; } // DefiLlama's own, lower maximum: the same chunk again, within it
        if (part.length > 1 && splits < maxSplits) { splits++; const h = Math.ceil(part.length / 2); await read(part.slice(0, h), a); await read(part.slice(h), a); return; } // the halves read on from here
        why = lim ? 'points' : category(bad);
        for (const x of part) (part.length === 1 ? refused : failed).add(x); // past the split cap: unread this pass, not refused
        return;
      }
      if (!j) { for (const x of part) failed.add(x); return; } // unanswered: asked again when next due
      for (const x of part) seen.add(x);
      add(parseChart(j));
      a += n * 3600;
    }
  }
  const starts = new Map();
  for (const k of keys) starts.set(k, startOf(k));
  for (const r of planHourly(starts, { now, maxPoints: maxPts, batch })) await read(r.keys, r.start);
  const none = (s) => [...s].filter((k) => !series.has(k));
  const bad = new Set([...skipped, ...refused, ...failed]);
  return { series, unread: keys.filter((k) => !series.has(k)), skipped: none(skipped), refused: none(refused), absent: none(seen).filter((k) => !bad.has(k)),
    calls, splits, lastError, why, maxPoints: maxPts };
}

// The hourly prices kept between passes: { v: 1, entries: { key: { t: ms asked, pts: [[t (s), price]], no?: 1 } } }, keepHours
// of points. due(key): never asked, or asked freshMs ago or more; a key held with no points that DefiLlama answered without, or
// refused alone (put with { no: true }), only noMs on (it would take a 31-day first read's place every 2 hours). A broken file
// is an empty cache.
export function makeHourlyCache(file, { now = Date.now(), keepHours = HOURLY.keepHours, freshMs = HOURLY.freshMs, noMs = HOURLY.noMs } = {}) {
  let data = { v: 1, entries: {} };
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (j?.v === 1 && j.entries && typeof j.entries === 'object') data = j; } catch { /* empty cache */ }
  const cut = Math.floor(now / 1000) - keepHours * 3600;
  const ok = (p) => Array.isArray(p) && Number.isFinite(p[0]) && p[1] > 0 && p[0] >= cut;
  return {
    has: (k) => Object.hasOwn(data.entries, k),
    // a key with no entry, filled from D1's raw prices (lib/d1raw.mjs restoreHourly): its points, marked asked at t (ms; the newest
    // read time D1 holds), so last() reads on from the last point it had, not the 31-day first read. t is kept due (freshMs ago or
    // more) and inside save()'s 3 days, so a pass whose read budget leaves it unasked keeps it for the next
    seed(k, pts, t = 0) {
      if (Object.hasOwn(data.entries, k)) return false;
      const m = new Map();
      for (const p of pts || []) if (Number.isFinite(p?.t) && p.price > 0 && p.t >= cut) m.set(p.t, [p.t, p.price]);
      if (!m.size) return false;
      data.entries[k] = { t: Math.min(now - freshMs, Math.max(Number.isFinite(t) ? t : 0, now - 2 * 86400e3)), pts: [...m.values()].sort((a, b) => a[0] - b[0]) };
      return true;
    },
    entries: () => data.entries,
    due: (k) => { const e = data.entries[k]; return !e || !(now - e.t < (e.no && !(e.pts || []).some(ok) ? noMs : freshMs)); },
    // the last point held (s), for an incremental read; null with none
    last: (k) => { const e = data.entries[k]; const pts = (e?.pts || []).filter(ok); return pts.length ? pts[pts.length - 1][0] : null; },
    get: (k) => { const e = data.entries[k]; const pts = (e?.pts || []).filter(ok); return pts.length ? pts.map(([t, price]) => ({ t, price })) : null; },
    // a read's points merged in (by time), marked asked now; a key asked and not answered keeps what it had. no: answered
    // without it or refused alone (marked only while it holds no points)
    put(k, pts, { no = false } = {}) {
      const m = new Map((data.entries[k]?.pts || []).filter(ok).map((p) => [p[0], p]));
      for (const p of pts || []) if (Number.isFinite(p.t) && p.price > 0 && p.t >= cut) m.set(p.t, [p.t, p.price]);
      data.entries[k] = { t: now, pts: [...m.values()].sort((a, b) => a[0] - b[0]), ...(no && !m.size ? { no: 1 } : {}) };
    },
    save() {
      for (const [k, e] of Object.entries(data.entries)) if (!(now - e.t < 3 * 86400e3)) delete data.entries[k];
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    },
    size: () => Object.keys(data.entries).length,
  };
}

// The market's hourly path of one pool from its tokens' hourly USD prices (a: token0, c: token1): token1 per token0 (human
// units) at token0's own points, token1's nearest point within tol seconds. → [{ t (ms), px }] or null.
export function hourlyPath(a, c, { tol = HOURLY.tol } = {}) {
  if (!Array.isArray(a) || !Array.isArray(c) || !a.length || !c.length) return null;
  const r = ratioAt(a, c, a.map((x) => x.t), tol).map((x) => ({ t: x.t * 1000, px: x.price }));
  return r.length ? r : null;
}

// ---- day prices for the windows' fees (the owner's "Use day prices", 20 Dec 2026; lib/windows.mjs DAYPX) ---------------
// One token's market USD path: the hourly points (hourlyHistory, the hourly cache: DefiLlama's chart at period=1h) and, only
// where no hourly point lies within fillS of them, the daily history's (tokenHistory: DefiLlama's daily chart, else
// GeckoTerminal's or CoinGecko's hourly points). Both are an aggregator's prices of the token itself, never a pool's own price
// (rule 12). The check against today's price (usdNow, the pass's own: lib/universe.mjs priceTokens): the path's point nearest
// nowS, when one lies within nearS, more than `band` off usdNow → not the same market (a stale or low-confidence chart):
// null, and today's price stands for every day, as before (counted by the windows: Window priceSrc t).
//   hourly, daily  [{ t (s), price (USD) }]; → [{ t (ms), px (USD) }] ascending, or null (no points, or set aside)
export const USDPATH = Object.freeze({ band: 0.1, nearS: 3 * 86400, fillS: 12 * 3600 });
export function usdPath(hourly, daily, { usdNow = null, nowS = Date.now() / 1000, band = USDPATH.band, nearS = USDPATH.nearS, fillS = USDPATH.fillS } = {}) {
  const ok = (p) => p && Number.isFinite(p.t) && Number.isFinite(p.price) && p.price > 0;
  const h = (Array.isArray(hourly) ? hourly : []).filter(ok).sort((a, b) => a.t - b.t);
  const nearH = (t) => {
    let lo = 0, hi = h.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (h[m].t < t) lo = m + 1; else hi = m; }
    return [h[lo], h[lo - 1]].some((x) => x && Math.abs(x.t - t) <= fillS);
  };
  const d = (Array.isArray(daily) ? daily : []).filter(ok).filter((p) => !h.length || !nearH(p.t));
  const byT = new Map();
  for (const p of [...d, ...h]) byT.set(p.t, p.price); // an hourly point wins a shared moment
  const pts = [...byT].sort((a, b) => a[0] - b[0]).map(([t, price]) => ({ t: t * 1000, px: price }));
  if (!pts.length) return null;
  if (Number.isFinite(usdNow) && usdNow > 0 && Number.isFinite(nowS)) {
    const last = pts.reduce((best, p) => (Math.abs(p.t / 1000 - nowS) < Math.abs(best.t / 1000 - nowS) ? p : best), pts[0]);
    if (Math.abs(last.t / 1000 - nowS) <= nearS && Math.abs(last.px / usdNow - 1) > band) return null;
  }
  return pts;
}
