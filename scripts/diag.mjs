// Diagnostics for the cross-checks (run in GitHub Actions; this session can't reach chain or market
// hosts). Public data only: counts, ratios, block numbers, HTTP status codes and cause categories.
// Never an address, a key or a private value.
//   node scripts/diag.mjs probe    price-history sources: why DefiLlama's chart answers 400, CoinGecko's shape
//   node scripts/diag.mjs events   v3 PoolCreated events per provider: which ranges come back short, and why
import fs from 'node:fs';
import { makeRpc, mapLimit, getJson } from '../lib/rpc.mjs';
import { ETHEREUM as C, TOPICS, decodePoolCreated } from '../lib/pools.mjs';
import { pageLogs } from '../lib/logs.mjs';
import { makeApiCounter, statusOf } from '../lib/apicount.mjs';

const mode = process.argv[2] || 'probe';
const out = [];
const KEY = process.env.COINGECKO_KEY || '';
const scrub = (x) => (KEY ? String(x).split(KEY).join('[key]') : String(x)); // a key never reaches the log, even if an API echoes it
const say = (area, msg) => { const l = scrub(`${area}: ${msg}`); out.push(l); console.log(l); };
const clean = (x, n = 50) => String(x ?? '').replace(/0x[0-9a-fA-F]+/g, '0x…').replace(/[^A-Za-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const median = (a) => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const done = () => {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### diag ${mode}\n\n` + out.map((l) => `- ${l}`).join('\n') + '\n');
  process.exit(0);
};

async function raw(url, headers = {}) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 30000);
  try {
    const r = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: c.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text };
  } catch (e) {
    return { status: 0, json: null, text: e?.name === 'AbortError' ? 'timeout' : String(e?.cause?.code || e?.message || e) };
  } finally { clearTimeout(t); }
}

if (mode === 'probe') {
  const WETH = C.quotes[0].address, UNI = '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984';
  const now = Math.floor(Date.now() / 1000), start = now - 31 * 86400;
  const many = [...C.quotes.filter((q) => q.address !== '0x0000000000000000000000000000000000000000').map((q) => q.address), UNI,
    '0x514910771af9ca656af840dff83e8264ecf986ca', '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9'].map((a) => `ethereum:${a}`).join(',');
  const L = 'https://coins.llama.fi';
  const variants = [
    ['current form, 8 coins', `${L}/chart/${many}?start=${start}&span=32&period=1d&searchWidth=600`],
    ['current form, 1 coin', `${L}/chart/ethereum:${WETH}?start=${start}&span=32&period=1d&searchWidth=600`],
    ['no searchWidth', `${L}/chart/ethereum:${WETH}?start=${start}&span=32&period=1d`],
    ['searchWidth 4h', `${L}/chart/ethereum:${WETH}?start=${start}&span=32&period=1d&searchWidth=4h`],
    ['span 10', `${L}/chart/ethereum:${WETH}?start=${start}&span=10&period=1d`],
    ['no start (end now)', `${L}/chart/ethereum:${WETH}?end=${now}&span=32&period=1d`],
    ['no span', `${L}/chart/ethereum:${WETH}?start=${start}&period=1d`],
    ['coingecko id', `${L}/chart/coingecko:ethereum?start=${start}&span=32&period=1d`],
    ['bare', `${L}/chart/ethereum:${WETH}`],
    ['prices/historical', `${L}/prices/historical/${start}/ethereum:${WETH}`],
    ['prices/current', `${L}/prices/current/ethereum:${WETH}`],
  ];
  for (const [name, url] of variants) {
    const r = await raw(url);
    const coins = r.json?.coins ? Object.values(r.json.coins) : [];
    const pts = coins.reduce((s, c) => s + (Array.isArray(c?.prices) ? c.prices.length : c?.price > 0 ? 1 : 0), 0);
    say(`defillama ${name}`, r.status === 200 ? `HTTP 200, ${coins.length} coins, ${pts} points` : `HTTP ${r.status}: ${clean(r.json?.message || r.json?.error || r.text)}`);
    await pause(1500);
  }
  const key = process.env.COINGECKO_KEY;
  say('coingecko key', key ? 'present' : 'absent');
  const G = 'https://api.coingecko.com/api/v3', H = key ? { 'x-cg-demo-api-key': key } : {};
  for (const [name, path] of [
    ['UNI 30 days', `/coins/ethereum/contract/${UNI}/market_chart?vs_currency=usd&days=30`],
    ['UNI 30 days daily', `/coins/ethereum/contract/${UNI}/market_chart?vs_currency=usd&days=30&interval=daily`],
    ['WETH 30 days', `/coins/ethereum/contract/${WETH}/market_chart?vs_currency=usd&days=30`],
    ['unknown contract', `/coins/ethereum/contract/0x000000000000000000000000000000000000dead/market_chart?vs_currency=usd&days=30`],
  ]) {
    const r = await raw(G + path, H);
    const p = Array.isArray(r.json?.prices) ? r.json.prices : null;
    if (r.status === 200 && p) {
      const gaps = p.slice(1).map((x, i) => (x[0] - p[i][0]) / 60000);
      say(`coingecko ${name}`, `HTTP 200, ${p.length} points, median spacing ${Math.round(median(gaps))} min, newest ${Math.round((Date.now() - p[p.length - 1][0]) / 60000)} min old, oldest ${((Date.now() - p[0][0]) / 86400e3).toFixed(1)} days`);
    } else say(`coingecko ${name}`, `HTTP ${r.status}: ${clean(r.json?.error || r.json?.status?.error_message || r.text)}`);
    await pause(2500);
  }
  // the monthly mark (lib/apicount.mjs): one call through the scanner's own fetcher (an endpoint the quota refuses;
  // /simple/price was still answered with the quota out, 14 Nov 2026); a refusal for the month must set it,
  // and the next call must not be sent
  const apis = makeApiCounter({});
  const gj = apis.wrap(getJson);
  const one = () => gj(`${G}/coins/ethereum/contract/${UNI}/market_chart?vs_currency=usd&days=30`, { headers: { accept: 'application/json', ...H } }, 20000).then(() => 'answered', (e) => (e?.budget ? 'not sent (the mark)' : `refused (HTTP ${statusOf(e) ?? '—'})`));
  const first = await one(), second = await one();
  say('coingecko monthly mark', `through the scanner's fetcher: first call ${first}, second ${second}; quota out: ${apis.isOut() ? `yes (${apis.health().coingecko.out})` : 'no'}; calls sent ${apis.used()}${apis.outLine() ? `; ${apis.outLine()}` : ''}`);
  done();
}

// hourly: DefiLlama's chart at period=1h (lib/history.mjs hourlyHistory), why the scan's requests get 400 (20 Dec 2026). Well-known
// public tokens only for the request shapes (their URLs printed); the scanner's own token set (the market-data cache, when restored)
// as counts only, never an address.
if (mode === 'hourly') {
  const L = 'https://coins.llama.fi', now = Math.floor(Date.now() / 1000), H = Math.floor(now / 3600) * 3600;
  const KNOWN = ['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', '0xdac17f958d2ee523a2206206994597c13d831ec7',
    '0x6b175474e89094c44da98b954eedeac495271d0f', '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',
    '0x514910771af9ca656af840dff83e8264ecf986ca', '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9', '0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2',
    '0x5a98fcbea516cf06857215779fd812ca3bef1b32', '0xd533a949740bb3306d119cc777fa900ba034cd52', '0x6982508145454ce325ddbe47a25d4ec3d2311933',
    '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce', '0xc00e94cb662c3520282e6f5717214004a7f26888', '0xc011a73ee8576fb46f5e1c5751ca3b9fe0af2a6f',
    '0xae7ab96520de3a18e5e111b5eaab095312d7fe84', '0x111111111117dc0aa78b770fa6a738034120c302', '0xc944e90c64b2c07662a292be6244bdf05cda44a7',
    '0xc18360217d8f7ab5e7c516566761ea12ce7f9d72', '0x4d224452801aced8b2f0aebe155379bb5d594381', '0x6b3595068778dd592e39a122f4f5a5cf09c90fe2',
    '0x0bc529c00c6401aef6d220be8c6ea1667f6ad93e', '0xba100000625a3754423978a60c9317c58a424e3d', '0xd33526068d116ce69f19a9ee46f0bd304f21a51f',
    '0xbbbbca6a901c926f240b89eacb641d8aec7aeafd', '0x0f5d2fb29fb7d3cfee444a200298f468908cc942', '0x3845badade8e6dff049820680d1f14bd3903a5d0',
    '0xbb0e17ef65f82ab018d8edd776e8dd940327b28b', '0x0d8775f648430679a709e98d2b0cb6250d2887ef', '0xe41d2489571d322189246dafa5ebde1f4699f498',
    '0x4e3fbd56cd56c3e72c1403e103b45db9da5b9d2b', '0x3432b6a60d23ca0dfca7761b7ab56459d9c964d0', '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0',
    '0xae78736cd615f374d3085123a210448e74fc6393', '0xbe9895146f7af43049ca1c1ae358b0541ea49704', '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0'].map((a) => `ethereum:${a}`);
  const k = (n) => KNOWN.slice(0, n).join(',');
  const errText = (r) => clean(r.json?.message || r.json?.error || r.json?.errorMessage || r.text, 160);
  const ask = async (url) => {
    const r = await raw(url);
    const coins = r.json?.coins ? Object.values(r.json.coins) : [];
    const pts = coins.reduce((s, c) => s + (Array.isArray(c?.prices) ? c.prices.length : 0), 0);
    const lastT = Math.max(-Infinity, ...coins.flatMap((c) => (c?.prices || []).map((p) => p.timestamp)));
    await pause(700);
    return { ...r, coins: coins.length, pts, lastAge: Number.isFinite(lastT) ? Math.round((now - lastT) / 60) : null, url };
  };
  const line = (r) => (r.status === 200 ? `HTTP 200, ${r.coins} coins, ${r.pts} points${r.lastAge != null ? `, newest ${r.lastAge} min old` : ''}` : `HTTP ${r.status}: ${errText(r)}`);
  const q = (coins, qs) => `${L}/chart/${coins}?${qs}`;
  // 1. the scan's own shapes. Incremental: from the last hour held (hour-aligned), span = ceil((now − start)/1 h) + 1, so the last
  //    point asked can lie up to an hour in the future; first read: 31 days back in chunks of 240 points.
  const a2 = H - 2 * 3600, nOld = Math.min(240, Math.ceil((now - a2) / 3600) + 1), nNow = Math.floor((now - a2) / 3600) + 1;
  say('clock', `now is ${now - H} s past the hour; incremental start 2 h before the hour: the scan asks ${nOld} points (the last ${a2 + (nOld - 1) * 3600 - now} s ahead of now), ${nNow} reach no further than now`);
  const shapes = [
    ['scan incremental, 8 coins (last point ahead of now)', q(k(8), `start=${a2}&span=${nOld}&period=1h&searchWidth=600`)],
    ['scan incremental, 1 coin (last point ahead of now)', q(k(1), `start=${a2}&span=${nOld}&period=1h&searchWidth=600`)],
    ['incremental, 8 coins, last point no later than now', q(k(8), `start=${a2}&span=${nNow}&period=1h&searchWidth=600`)],
    ['incremental, 1 coin, last point no later than now', q(k(1), `start=${a2}&span=${nNow}&period=1h&searchWidth=600`)],
    ['1 coin, start at the hour, span 2 (second point ahead)', q(k(1), `start=${H}&span=2&period=1h&searchWidth=600`)],
    ['1 coin, start at the hour, span 1', q(k(1), `start=${H}&span=1&period=1h&searchWidth=600`)],
    ['scan first read, 8 coins, 240 points', q(k(8), `start=${now - 744 * 3600}&span=240&period=1h&searchWidth=600`)],
    ['scan first read, 1 coin, 240 points', q(k(1), `start=${now - 744 * 3600}&span=240&period=1h&searchWidth=600`)],
    ['end=now instead of start, 8 coins, span 4', q(k(8), `end=${now}&span=4&period=1h&searchWidth=600`)],
    ['8 coins, span 4, no searchWidth', q(k(8), `start=${now - 3 * 3600}&span=4&period=1h`)],
    ['8 coins, span 4, searchWidth 10m', q(k(8), `start=${now - 3 * 3600}&span=4&period=1h&searchWidth=10m`)],
    ['8 coins, span 4, period 3600', q(k(8), `start=${now - 3 * 3600}&span=4&period=3600&searchWidth=600`)],
    ['8 coins, start 40 days back, span 24', q(k(8), `start=${now - 40 * 86400}&span=24&period=1h&searchWidth=600`)],
    ['7 coins + 1 unknown contract', q(k(7) + ',ethereum:0x000000000000000000000000000000000000dead', `start=${now - 3 * 3600}&span=4&period=1h&searchWidth=600`)],
    ['7 coins + 1 malformed key', q(k(7) + ',ethereum:0xdead', `start=${now - 3 * 3600}&span=4&period=1h&searchWidth=600`)],
    ['7 coins + 1 coin on another chain prefix', q(k(7) + ',base:0x4200000000000000000000000000000000000006', `start=${now - 3 * 3600}&span=4&period=1h&searchWidth=600`)],
  ];
  for (const [name, url] of shapes) { const r = await ask(url); say(`shape ${name}`, line(r)); }
  say('shape url', `the first form in full: ${shapes[0][1].replace(L, '')}`);
  // 2. the limit: coins × points, every point no later than now
  const grid = [];
  for (const n of [1, 4, 8, 16, 36]) for (const s of [4, 25, 100, 240, 500]) {
    const r = await ask(q(k(n), `start=${now - (s - 1) * 3600}&span=${s}&period=1h&searchWidth=600`));
    grid.push(`${n}×${s}=${n * s}: ${r.status === 200 ? `200 (${r.coins}c ${r.pts}p)` : `${r.status} ${errText(r).slice(0, 40)}`}`);
  }
  say('grid coins×span', grid.join('; '));
  // 3. the scanner's own tokens (the market-data cache, when restored): counts only
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync('out/cache/history-1h.json', 'utf8')); } catch { /* not restored */ }
  if (cache?.entries) {
    const keys = Object.keys(cache.entries), last = (x) => { const p = cache.entries[x]?.pts || []; return p.length ? p[p.length - 1][0] : null; };
    const withPts = keys.filter((x) => last(x) != null), ages = withPts.map((x) => (now - last(x)) / 3600).sort((a, b) => a - b);
    const startOf = (x) => Math.max(now - 744 * 3600, last(x) != null ? Math.floor(last(x) / 3600) * 3600 : -Infinity);
    const groups = new Map();
    for (const x of keys) { const s = startOf(x); if (!groups.has(s)) groups.set(s, []); groups.get(s).push(x); }
    say('scanner tokens', `${keys.length} in the hourly cache (${keys.filter((x) => x.startsWith('ethereum:')).length} ethereum, ${keys.filter((x) => x.startsWith('base:')).length} base), ${withPts.length} with points; last point age median ${ages.length ? ages[Math.floor(ages.length / 2)].toFixed(1) : '—'} h, max ${ages.length ? ages.at(-1).toFixed(1) : '—'} h; ${groups.size} distinct start hours (the scan's batches never mix them)`);
    const malformed = keys.filter((x) => !/^(ethereum|base):0x[0-9a-f]{40}$/.test(x)).length;
    say('scanner keys', `${malformed} not of the form chain:0x + 40 hex`);
    // the scan's old request for the first batches of the three largest start groups, and the same with no point ahead of now
    const big = [...groups].sort((a, b) => b[1].length - a[1].length).slice(0, 3);
    const tally = { old: {}, fixed: {} };
    for (const [s, ks] of big) {
      const part = ks.slice(0, 8).join(','), nO = Math.min(240, Math.ceil((now - s) / 3600) + 1), nF = Math.min(240, Math.floor((now - s) / 3600) + 1);
      const o = await ask(q(part, `start=${s}&span=${nO}&period=1h&searchWidth=600`)), f = await ask(q(part, `start=${s}&span=${nF}&period=1h&searchWidth=600`));
      const cat = (r) => (r.status === 200 ? `200 ${r.coins}/${Math.min(8, ks.length)} coins` : `${r.status} ${errText(r).slice(0, 60)}`);
      tally.old[cat(o)] = (tally.old[cat(o)] || 0) + 1; tally.fixed[cat(f)] = (tally.fixed[cat(f)] || 0) + 1;
    }
    say('scanner batches', `old form: ${Object.entries(tally.old).map(([c, n]) => `${n}× ${c}`).join('; ')} · no point ahead of now: ${Object.entries(tally.fixed).map(([c, n]) => `${n}× ${c}`).join('; ')}`);
    // single coins, no point ahead of now: does any coin of the set 400 alone?
    const one = { ok: 0, empty: 0, refused: 0, why: {} };
    for (const x of keys.filter((_, i) => i % Math.max(1, Math.floor(keys.length / 12)) === 0).slice(0, 12)) {
      const r = await ask(q(x, `start=${now - 3 * 3600}&span=4&period=1h&searchWidth=600`));
      if (r.status !== 200) { one.refused++; one.why[errText(r).slice(0, 50)] = (one.why[errText(r).slice(0, 50)] || 0) + 1; } else if (r.pts) one.ok++; else one.empty++;
    }
    say('scanner single coins', `12 sampled, span 4: answered with points ${one.ok}, answered empty ${one.empty}, refused ${one.refused}${one.refused ? ` (${Object.entries(one.why).map(([c, n]) => `${n}× ${c}`).join('; ')})` : ''}`);
    // the scanner's own reader, as it is in this checkout, on the whole set with the production budget
    const { hourlyHistory } = await import('../lib/history.mjs');
    const { makeBudget } = await import('../lib/budget.mjs');
    for (const [chain, cap] of [['ethereum', { ms: 20e3, calls: 12 }], ['base', { ms: 15e3, calls: 8 }]]) {
      const ks = keys.filter((x) => x.startsWith(chain + ':'));
      const t0 = Date.now(), r = await hourlyHistory(getJson, ks, { from: new Map(ks.map((x) => [x, last(x)])), budget: makeBudget(cap) });
      say(`reader ${chain}`, `${r.series.size} of ${ks.length} tokens answered in ${r.calls} calls, ${Math.round((Date.now() - t0) / 1000)} s; ${r.skipped.length} left for later; unread ${r.unread.length}${r.lastError ? ` (${r.lastError})` : ''}${r.stats ? `; ${JSON.stringify(r.stats)}` : ''}`);
    }
  } else say('scanner tokens', 'no market-data cache restored');
  done();
}

if (mode === 'events') {
  const PROVIDERS = {
    publicnode: 'https://ethereum-rpc.publicnode.com', drpc: 'https://eth.drpc.org', '1rpc': 'https://1rpc.io/eth',
    mevblocker: 'https://rpc.mevblocker.io', flashbots: 'https://rpc.flashbots.net', blockscout: 'https://eth.blockscout.com/api/eth-rpc',
  };
  const any = makeRpc(Object.values(PROVIDERS), { timeout: 20000 });
  const head = parseInt(await any.call('eth_blockNumber', []), 16);
  const START = C.v3FactoryBlock, CH = 9000, BUDGET_MS = 22 * 60e3, t0 = Date.now();
  const chunks = [];
  for (let a = START; a <= head; a += CH) chunks.push([a, Math.min(head, a + CH - 1)]);
  say('range', `blocks ${START}–${head}, ${chunks.length} chunks of ${CH}`);
  const filter = { address: C.v3Factory, topics: [TOPICS.poolCreated] };
  const ids = (logs) => new Set(logs.map(decodePoolCreated).filter(Boolean).map((e) => e.id));
  // Each provider on its own (no rotation), every chunk, one retry; unanswered stays null.
  const res = {}, errs = {};
  await Promise.all(Object.entries(PROVIDERS).map(async ([name, url]) => {
    const one = makeRpc([url], { timeout: 30000, maxRefusals: 1e9 });
    errs[name] = 0;
    res[name] = await mapLimit(chunks, 3, async ([a, b]) => {
      if (Date.now() - t0 > BUDGET_MS) return null;
      for (let k = 0; k < 2; k++) {
        const r = await one.call('eth_getLogs', [{ ...filter, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
        if (Array.isArray(r)) return { n: r.length, ids: ids(r) };
        errs[name]++;
        await pause(1500);
      }
      return null;
    });
  }));
  // Blockscout's Etherscan-style API over the range where it served the scan before.
  const bsEnd = Math.min(head, 16_500_000);
  const bs = await pageLogs(getJson, { base: 'https://eth.blockscout.com/api', address: C.v3Factory, fromBlock: START, toBlock: bsEnd, tries: 4, spacingMs: 1200, maxCalls: 40 });
  const bsIds = new Map();
  for (const l of bs.logs) {
    const e = decodePoolCreated(l);
    if (!e) continue;
    const i = Math.floor((e.block - START) / CH);
    if (!bsIds.has(i)) bsIds.set(i, new Set());
    bsIds.get(i).add(e.id);
  }
  const bsDone = bs.complete ? chunks.length : Math.floor((bs.reached - START) / CH); // chunks fully covered by the pager
  say('blockscout api', `${bs.logs.length} events in ${bs.calls} pages, ${bs.complete ? 'complete' : `stopped (${bs.reason}) at block ${bs.reached}`} up to ${bsEnd}`);
  // The union per chunk is the best record; each provider is judged against it.
  const union = chunks.map((_, i) => {
    const u = new Set();
    for (const n of Object.keys(PROVIDERS)) for (const id of res[n][i]?.ids || []) u.add(id);
    for (const id of (i < bsDone ? bsIds.get(i) : null) || []) u.add(id);
    return u;
  });
  const total = union.reduce((s, u) => s + u.size, 0);
  say('union', `${total} distinct pools created across ${chunks.length} chunks; chunks nobody answered ${union.filter((_, i) => Object.keys(PROVIDERS).every((n) => !res[n][i])).length}`);
  const bucket = (i) => `${Math.floor(chunks[i][0] / 1e6)}M`;
  for (const n of Object.keys(PROVIDERS)) {
    const r = res[n];
    const answered = r.filter(Boolean).length;
    const short = r.map((x, i) => (x && x.n < union[i].size ? i : -1)).filter((i) => i >= 0);
    const zero = short.filter((i) => r[i].n === 0).length;
    const lost = short.reduce((s, i) => s + union[i].size - r[i].n, 0);
    const sizes = new Map();
    for (const i of short) sizes.set(r[i].n, (sizes.get(r[i].n) || 0) + 1);
    const byB = new Map();
    for (const i of short) byB.set(bucket(i), (byB.get(bucket(i)) || 0) + 1);
    const maxN = Math.max(0, ...r.filter(Boolean).map((x) => x.n));
    say(`provider ${n}`, `answered ${answered} of ${chunks.length} (errors ${errs[n]}); short ${short.length} chunks (${zero} empty while others had events), ${lost} events lost; largest answer ${maxN}; short answer sizes ${[...sizes].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k}×${v}`).join(' ') || 'none'}; short by block range ${[...byB].map(([k, v]) => `${k}:${v}`).join(' ') || 'none'}`);
  }
  if (bsDone) {
    let s = 0, l = 0;
    for (let i = 0; i < bsDone; i++) { const n = bsIds.get(i)?.size || 0; if (n < union[i].size) { s++; l += union[i].size - n; } }
    say('provider blockscout-api', `covered ${bsDone} chunks; short ${s}, ${l} events lost`);
  }
  // Wide ranges at a busy stretch: does any provider cap its answer at a round number?
  const busy = chunks.map((_, i) => i).sort((a, b) => union[b].size - union[a].size)[0];
  for (const span of [50_000, 200_000, 1_000_000]) {
    const a = chunks[busy][0], b = Math.min(head, a + span - 1);
    const truth = union.reduce((s, u, i) => s + (chunks[i][0] >= a && chunks[i][1] <= b ? u.size : 0), 0);
    const covered = chunks.filter(([x, y]) => x >= a && y <= b).length * CH;
    const row = [];
    for (const [n, url] of Object.entries(PROVIDERS)) {
      const r = await raw2(url, { ...filter, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) });
      row.push(`${n} ${r}`);
    }
    say(`wide ${span}`, `from block ${a} (union over ${covered} fully covered blocks: ${truth}): ${row.join(', ')}`);
  }
  // Lookup pools no source has an event for: when were they created, and who answered those chunks?
  if (fs.existsSync('out/pools-ethereum.json')) {
    const list = JSON.parse(fs.readFileSync('out/pools-ethereum.json', 'utf8'));
    const all = new Set(union.flatMap((u) => [...u]));
    const missing = list.v3.map((p) => p.id).filter((id) => !all.has(id));
    say('lookups', `${list.v3.length} v3 pools found by lookup; ${missing.length} have no creation event in the union of all providers`);
    const per = Object.keys(PROVIDERS).map((n) => {
      const mine = new Set(res[n].flatMap((x) => (x ? [...x.ids] : [])));
      return `${n} ${list.v3.filter((p) => !mine.has(p.id)).length}`;
    });
    say('lookups per provider', `lookup pools missing from each provider alone (unanswered chunks count as missing): ${per.join(', ')}`);
    const arch = makeRpc(['https://eth.drpc.org', 'https://eth.blockscout.com/api/eth-rpc', 'https://rpc.mevblocker.io'], { timeout: 20000, maxRefusals: 50 });
    const exists = async (id, b) => { const c = await arch.call('eth_getCode', [id, '0x' + b.toString(16)]); return c == null ? null : c !== '0x'; };
    const sample = missing.slice(0, 40);
    const born = await mapLimit(sample, 4, async (id) => {
      let lo = START, hi = head;
      if (!(await exists(id, hi))) return null;
      while (lo < hi) { const mid = Math.floor((lo + hi) / 2); const e = await exists(id, mid); if (e == null) return null; if (e) hi = mid; else lo = mid + 1; }
      return lo;
    });
    const found = born.filter((b) => b != null);
    const byB = new Map();
    for (const b of found) byB.set(`${Math.floor(b / 1e6)}M`, (byB.get(`${Math.floor(b / 1e6)}M`) || 0) + 1);
    say('missing pools born', `${found.length} of ${sample.length} sampled dated by code at archive blocks; by block range ${[...byB].sort().map(([k, v]) => `${k}:${v}`).join(' ')}`);
    const answeredWithout = {};
    for (const b of found) {
      const i = Math.floor((b - START) / CH);
      for (const n of Object.keys(PROVIDERS)) { const x = res[n][i]; answeredWithout[n] = answeredWithout[n] || [0, 0]; if (x) answeredWithout[n][0]++; if (x && union[i].size === x.n) answeredWithout[n][1]++; }
    }
    say('missing pools chunks', `chunks answered / answered and matching the union, per provider: ${Object.entries(answeredWithout).map(([n, [a, m]]) => `${n} ${a}/${m}`).join(', ')}`);
    // Re-read the dated chunks narrowly (100 blocks around each birth) on each provider.
    const narrow = {};
    for (const b of found.slice(0, 15)) {
      for (const [n, url] of Object.entries(PROVIDERS)) {
        const r = await makeRpc([url], { timeout: 20000, maxRefusals: 1e9 }).call('eth_getLogs', [{ ...filter, fromBlock: '0x' + (b - 50).toString(16), toBlock: '0x' + (b + 50).toString(16) }]);
        narrow[n] = narrow[n] || [0, 0, 0];
        if (!Array.isArray(r)) narrow[n][2]++; else if (r.length) narrow[n][0]++; else narrow[n][1]++;
      }
    }
    say('missing pools narrow', `100-block reads around ${Math.min(15, found.length)} births (with events / empty / error): ${Object.entries(narrow).map(([n, [a, e, x]]) => `${n} ${a}/${e}/${x}`).join(', ')}`);
  }
  done();
}

async function raw2(url, f) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 45000);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getLogs', params: [f] }), signal: c.signal });
    const j = await r.json().catch(() => null);
    if (Array.isArray(j?.result)) return `${j.result.length}`;
    return `error(${clean(j?.error?.message || `HTTP ${r.status}`, 40)})`;
  } catch (e) { return `error(${e?.name === 'AbortError' ? 'timeout' : 'network'})`; } finally { clearTimeout(t); }
}
