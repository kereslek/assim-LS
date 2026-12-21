// Fees-vs-aggregator probe (diag.yml part "aggfee"; GitHub Actions only). For a few named PUBLIC pools (APR_POOLS, public
// market terms "PAIR FEE CHAIN VERSION", ';'-separated, as the APR audit takes them), the pool check fees-vs-aggregator
// taken apart: our 24 h fees (LP + protocol) from the last day's Swap events with the scanner's own decode and sums
// (lib/swaps.mjs), our volume, the aggregators' 24 h volume (DexScreener and GeckoTerminal, the same endpoints the pool
// list reads, plus GeckoTerminal's hourly candles), the implied fee rate, and each window's start and end. Then the same
// comparison like with like: the aggregator's hourly candles summed over our own window, and the windows shifted by the
// hours a pass's pool list can be older than its swaps (the loop rebuilds the list every 6 hours).
// The sealed store is opened read-only (live.json, the pass's own log): the named pools' pass figures and the pass's check
// counts. Public log: tickers, tiers, pool ids, USD market figures of these public pools, ratios, counts, dates and
// pass/fail. Never a wallet, a sender, a position or anything about the owner. Errors print as a category.
import fs from 'node:fs';
import { CHAINS } from '../lib/chains.mjs';
import { makeRpc, getJson, mapLimit } from '../lib/rpc.mjs';
import { makeMulticall } from '../lib/multicall.mjs';
import { encodeCall } from '../lib/abi.mjs';
import { readV4Slot0, readV3Slot0, ZERO } from '../lib/pools.mjs';
import { logsAdaptive } from '../lib/logs-adaptive.mjs';
import { SWAP_TOPICS, decodeSwap, summarize, usdOfPair } from '../lib/swaps.mjs';
import { feesVsAggregator } from '../lib/checks.mjs';
import { parseGeckoPools, parseDexScreenerPairs, dexScreenerPairsNow } from '../lib/aggregators.mjs';

const out = [], pub = console.log.bind(console);
for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'table']) console[m] = () => {};
const KEYS = [process.env.ETHERSCAN_KEY, process.env.COINGECKO_KEY, process.env.LOCK_PASSPHRASE].filter((k) => k && k.length >= 6);
const scrub = (s) => { let x = String(s); for (const k of KEYS) x = x.split(k).join('[key]'); return x; };
const say = (m) => { const l = scrub(m); out.push(l); pub(l); };
const finish = (code = 0) => {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### Fees vs aggregator\n\n```\n' + out.join('\n') + '\n```\n');
  process.exit(code);
};
const cat = (e) => String(e?.message || e).replace(/0x[0-9a-fA-F]+/g, '').replace(/https?:\S+/g, '').replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).slice(0, 5).join(' ').slice(0, 50) || 'error';
process.on('unhandledRejection', (e) => { say(`error: ${cat(e)}`); finish(1); });
process.on('uncaughtException', (e) => { say(`error: ${cat(e)}`); finish(1); });
setTimeout(() => { say('watchdog: stopped at 25 min'); finish(0); }, 25 * 60e3).unref();

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const lower = (a) => String(a || '').toLowerCase();
const H = 3600e3, DAY = 86400e3, NOW = Date.now();
const iso = (t) => (isNum(t) ? new Date(t).toISOString().slice(5, 16).replace('T', ' ') : '—');
const usd = (x) => (!isNum(x) ? '—' : Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(3)}M` : Math.abs(x) >= 1e4 ? `$${(x / 1e3).toFixed(2)}K` : `$${x.toFixed(2)}`);
const r3 = (x) => (!isNum(x) ? '—' : x.toFixed(3));
const pc = (x, d = 3) => (!isNum(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = a.filter(isNum).sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

// The default: well-known, busy benchmark pools (v3 and v4, Ethereum and Base), the APR audit's list, so the probe needs no
// pool named by anyone; pass APR_POOLS (diag.yml's pool input) for others. A pool id after the version is allowed and
// ignored here: only pools in the scanner's pass are read.
const DEFAULT = 'USDC/WETH 0.05 ethereum 3 0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640; WETH/USDT 0.05 ethereum 3 0x11b815efb8f581194ae79006d24e0d814b7697f6; '
  + 'UNI/WETH 0.30 ethereum 3 0x1d42064fc4beb5f8aaf85f4617ae8b3b5b8bd801; WETH/USDC 0.05 base 3 0xd0b53d9277642d899df5c87a3966a349a798f224; '
  + 'ETH/USDC 0.05 ethereum 4 0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27';
const WANT = String(process.env.APR_POOLS || DEFAULT).split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
  const [pair, fee, chain, v] = s.split(/\s+/);
  return { pair, fee: Number(fee), chain: lower(chain), v: Number(v), label: `${pair} ${Number(fee).toFixed(2)}% ${chain} v${v}` };
}).filter((w) => w.pair && isNum(w.fee) && CHAINS[w.chain] && (w.v === 3 || w.v === 4));
say(`fees-vs-aggregator probe: ${WANT.length} public pools; public market data only`);

// ---- the scanner's pass (sealed store, read-only) ----
let live = null, passLog = null;
if (process.env.LOCK_PASSPHRASE) {
  try {
    const { openStore } = await import('../lib/store.mjs');
    const store = openStore();
    live = store.get('live.json');
    try { passLog = store.get('log.json'); } catch { /* optional */ }
  } catch (e) { say(`scanner data: ${cat(e)}`); }
}
const passT = isNum(live?.t) ? live.t : null;
say(`scanner pass: ${passT ? `${iso(passT)} UTC, ${live.pools?.length ?? 0} pools` : 'not read'}; probe now ${iso(NOW)} UTC`);
// the pass's own count lines (the sealed log's check tallies: counts and ratios by design)
{
  const keep = /^(log )?(PASS|FAIL|N\/A) +((base )?volume check|pool checks)\b/;
  const lines = Array.isArray(passLog?.lines) ? passLog.lines.filter((l) => keep.test(String(l))) : [];
  for (const l of lines.slice(0, 6)) say(`pass log: ${String(l).replace(/0x[0-9a-fA-F]{6,}/g, '0x…').slice(0, 500)}`);
}
// every pool of the pass: fees-vs-aggregator and volume-vs-aggregator as it set them (counts only), and how many gems
// they alone blank
if (live?.pools?.length) {
  const ck = (p, id) => (p.checks || []).find((c) => c.id === id)?.ok;
  const tally = (arr) => `${arr.filter((x) => x === true).length} pass / ${arr.filter((x) => x === false).length} fail / ${arr.filter((x) => x == null).length} not run`;
  const P = live.pools;
  say(`pass checks, all ${P.length} pools: fees-vs-aggregator ${tally(P.map((p) => ck(p, 'fees-vs-aggregator')))}; volume-vs-aggregator ${tally(P.map((p) => ck(p, 'volume-vs-aggregator')))}`);
  const fails = P.filter((p) => ck(p, 'fees-vs-aggregator') === false);
  const onlyThis = fails.filter((p) => (p.checks || []).filter((c) => c.ok === false).length === 1);
  const byVol = (x) => `${x.filter((p) => ck(p, 'volume-vs-aggregator') === true).length} pass / ${x.filter((p) => ck(p, 'volume-vs-aggregator') === false).length} fail / ${x.filter((p) => ck(p, 'volume-vs-aggregator') == null).length} not run`;
  say(`  of the ${fails.length} failing fees-vs-aggregator: ${onlyThis.length} fail no other check (their gem blank for this alone); their volume-vs-aggregator ${byVol(fails)}; by chain ${[...new Set(fails.map((p) => p.chain))].map((c) => `${c} ${fails.filter((p) => p.chain === c).length}`).join(', ') || '—'}; by venue v3 ${fails.filter((p) => p.v === 3).length}, v4 ${fails.filter((p) => p.v === 4).length}`);
  const swaps = (p) => p.w?.['24h']?.swaps;
  const bucket = (x) => [[0, 50], [50, 200], [200, 1000], [1000, Infinity]].map(([a, b]) => `${a}-${b === Infinity ? '∞' : b} swaps ${x.filter((p) => isNum(swaps(p)) && swaps(p) >= a && swaps(p) < b).length}`).join(', ');
  say(`  failing by the day's swaps: ${bucket(fails)}; all pools: ${bucket(P)}`);
}

// the read the scan now makes (lib/aggregators.mjs dexScreenerPairsNow): every pool of the pass, by chain, in batches
const fresh = new Map();
for (const chain of [...new Set((live?.pools || []).map((p) => p.chain))]) {
  const P = live.pools.filter((p) => p.chain === chain), t0 = Date.now();
  const r = await dexScreenerPairsNow(getJson, CHAINS[chain]?.dexscreener ?? chain, P.map((p) => p.id));
  for (const [id, x] of r.got) fresh.set(id, { ...x, t: r.t });
  const by = (f) => `v3 ${P.filter((p) => p.v === 3 && f(p)).length}, v4 ${P.filter((p) => p.v === 4 && f(p)).length}`;
  say(`DexScreener pairs now (${chain}): ${P.length} pools in ${r.calls} calls, ${Math.round((Date.now() - t0) / 1000)} s; answered ${r.got.size} (${by((p) => r.got.has(lower(p.id)))}), with a 24 h volume ${[...r.got.values()].filter((x) => isNum(x.volumeUsd24h)).length}; unread ${r.unread.size}; not listed ${P.length - r.got.size - r.unread.size} (${by((p) => !r.got.has(lower(p.id)) && !r.unread.has(lower(p.id)))})`);
  // coverage against the pass (which pools the list's figure let the volume check run on): counts only
  const ran = (p) => (p.checks || []).find((c) => c.id === 'volume-vs-aggregator')?.ok != null, has = (p) => isNum(r.got.get(lower(p.id))?.volumeUsd24h) && r.got.get(lower(p.id)).volumeUsd24h > 0;
  say(`  coverage (${chain}): the pass ran volume-vs-aggregator on ${P.filter(ran).length}; of those the read now has a figure for ${P.filter((p) => ran(p) && has(p)).length} (lost ${P.filter((p) => ran(p) && !has(p)).length}: ${by((p) => ran(p) && !has(p))}); new ${P.filter((p) => !ran(p) && has(p)).length} pools the pass could not run it on`);
}

// ---- helpers ----
async function patient(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try { return await getJson(url, { headers: { accept: 'application/json' } }, 20000); } catch (e) { if (i === tries - 1) { say(`  ${url.split('/').slice(2, 3)}: ${cat(e)}`); return null; } await pause(4000 * 2 ** i); }
  }
  return null;
}
const llamaKey = (chain, a) => (lower(a) === ZERO ? 'coingecko:ethereum' : `${CHAINS[chain].llama}:${lower(a)}`);
// ETH's hourly USD (DefiLlama), for the swaps valued at their own hour
let ethH = null;
async function ethHourly() {
  if (ethH) return ethH;
  ethH = new Map();
  const j = await patient(`https://coins.llama.fi/chart/coingecko:ethereum?start=${Math.floor((NOW - 50 * H) / 1000)}&span=52&period=1h&searchWidth=1200`);
  for (const q of j?.coins?.['coingecko:ethereum']?.prices || []) if (q.price > 0) ethH.set(Math.floor((q.timestamp * 1000) / H) * H, q.price);
  return ethH;
}
const ethAt = (t) => { const h = Math.floor(t / H) * H; for (const d of [0, -H, H, -2 * H, 2 * H]) if (ethH?.has(h + d)) return ethH.get(h + d); return null; };

const ctx = new Map();
async function chainCtx(id) {
  if (ctx.has(id)) return ctx.get(id);
  const CH = CHAINS[id];
  const rpc = makeRpc(CH.rpcs, { timeout: 20000, maxRefusals: 6 });
  const mc = makeMulticall(rpc, { chunk: 200, concurrency: 2 });
  const logRpc = makeRpc(CH.rpcs.filter((u) => !CH.noLogs.some((x) => u.includes(x))), { timeout: 30000, maxRefusals: 1000 });
  const head = parseInt(await rpc.call('eth_blockNumber', []), 16);
  const X = { CH, rpc, mc, logRpc, head, tsCache: new Map() };
  ctx.set(id, X);
  return X;
}
async function blockTimes(X, blocks) {
  const need = [...new Set(blocks)].filter((b) => !X.tsCache.has(b));
  const got = await X.rpc.batch(need.map((b) => ({ method: 'eth_getBlockByNumber', params: ['0x' + b.toString(16), false] })));
  need.forEach((b, i) => { const t = got[i]?.timestamp; if (typeof t === 'string') X.tsCache.set(b, parseInt(t, 16) * 1000); });
}

await ethHourly();
say(`ETH hourly prices (DefiLlama): ${ethH.size} hours`);

const summary = [];
for (const w of WANT) {
  const hits = (live?.pools || []).filter((p) => p.pair === w.pair && p.chain === w.chain && p.v === w.v && isNum(p.feeTier) && Math.abs(p.feeTier * 100 - w.fee) < 0.006);
  if (!hits.length) { say(`\n=== ${w.label}: not in the scanner's pass`); continue; }
  for (const p of hits) {
    const X = await chainCtx(p.chain), { CH } = X, C = CH.c, id = lower(p.id), v4 = p.v === 4;
    say(`\n=== ${w.label} (id ${id}) ===`);
    const ck = (cid) => { const c = (p.checks || []).find((x) => x.id === cid); return c ? (c.ok === true ? 'pass' : c.ok === false ? 'FAIL' : 'not run') : 'absent'; };
    const w24 = p.w?.['24h'];
    say(`pass: tier ${pc(p.feeTier, 4)}${p.dynamicFee ? ' DYNAMIC' : ''} · LPs keep ${pc(p.lpKeeps, 1)} · token USD ${p.t0?.sym} ${p.t0?.usd ?? '—'} / ${p.t1?.sym} ${p.t1?.usd ?? '—'} · fees-vs-aggregator ${ck('fees-vs-aggregator')} · volume-vs-aggregator ${ck('volume-vs-aggregator')} · fee-identity ${ck('fee-identity')} · window-vs-replay ${ck('window-vs-replay')} · gem ${w24?.gem?.total ?? '—'} (failed [${(w24?.gem?.why?.df || []).join(',')}]) · 24h window: vol ${usd(w24?.volUsd)}, LP fees ${usd(w24?.lpFeesUsd)}, protocol ${usd(w24?.protocolFeesUsd)}, swaps ${w24?.swaps ?? '—'}`);
    // state now: the fee settings the scanner's decode needs
    const stc = v4 ? [{ target: C.v4StateView, data: encodeCall('getSlot0(bytes32)', [{ t: 'bytes32', v: id }]) }] : [{ target: id, data: encodeCall('slot0()') }];
    const s = (v4 ? readV4Slot0 : readV3Slot0)((await X.mc(stc))[0]);
    if (!s) { say('state: unread'); continue; }
    const feeV3 = v4 ? null : Math.round(p.feeTier * 1e6);
    const meta = new Map([[id, v4 ? { protocolFee: s.protocolFee } : { fee: feeV3, feeProtocol: s.feeProtocol, dex: p.dex }]]);
    say(`state now: ${v4 ? `lpFee ${s.lpFee} pips, protocolFee ${s.protocolFee}` : `fee ${feeV3} pips, feeProtocol ${s.feeProtocol}`}`);
    // the swaps: from 34 hours before the pass (or now) to the head, so the pass's own window and the shifted ones fit
    const back = Math.round(((NOW - (passT ?? NOW)) + 34 * H) / 1000 / CH.secPerBlock);
    const from = X.head - back;
    const filter = v4 ? { address: C.v4PoolManager, topics: [SWAP_TOPICS.v4, id] } : { address: id, topics: [SWAP_TOPICS.v3] };
    const logs = await logsAdaptive(X.logRpc, filter, from, X.head, { step: CH.swapStep, maxStep: CH.swapStep, segments: 4, confirmEmpty: CH.confirmEmpty, retries: 2 });
    if (!logs) { say(`swaps: unread (${from}–${X.head})`); continue; }
    const sw = logs.map(decodeSwap).filter((x) => x && x.in != null && x.pool === id);
    await blockTimes(X, [...sw.map((x) => x.block), from, X.head]);
    for (const x of sw) x.t = X.tsCache.get(x.block) ?? null;
    say(`swaps read: ${sw.length} in blocks ${from}–${X.head} (${iso(X.tsCache.get(from))} – ${iso(X.tsCache.get(X.head))}); untimed ${sw.filter((x) => x.t == null).length}`);
    const d0 = p.t0?.dec, d1 = p.t1?.dec, u0 = p.t0?.usd, u1 = p.t1?.usd;
    const ethSide = lower(p.t0?.addr) === ZERO || /^W?ETH$/.test(p.t0?.sym) ? 0 : /^W?ETH$/.test(p.t1?.sym) ? 1 : null;
    // one window: the scanner's sums at the pass's prices, and each swap at its own hour (the ETH leg × that hour's ETH)
    const win = (a, b) => {
      const xs = sw.filter((x) => x.t != null && x.t > a && x.t <= b);
      const r = summarize(xs, meta).get(id);
      if (!r) return { n: 0, vol: 0, fees: 0, lp: 0, proto: 0, volOut: 0, volEthLeg: 0, big: null };
      const lp = usdOfPair(r.lp, d0, d1, u0, u1), proto = usdOfPair(r.protocol, d0, d1, u0, u1), vol = usdOfPair(r.volume, d0, d1, u0, u1);
      let volOut = 0, volEthLeg = 0, big = 0;
      for (const x of xs) {
        const dIn = x.in === 0 ? d0 : d1, dOut = x.in === 0 ? d1 : d0, uIn = x.in === 0 ? u0 : u1, uOut = x.in === 0 ? u1 : u0;
        const vin = (Number(x.amountIn) / 10 ** dIn) * uIn;
        volOut += (Number(x.amountOut) / 10 ** dOut) * uOut;
        big = Math.max(big, vin);
        if (ethSide != null) { const e = ethAt(x.t), amt = x.in === ethSide ? x.amountIn : x.amountOut; volEthLeg += isNum(e) ? (Number(amt) / 1e18) * e : NaN; }
      }
      return { n: r.swaps, vol, fees: lp != null && proto != null ? lp + proto : null, lp, proto, volOut, volEthLeg: ethSide == null ? null : volEthLeg, big: vol > 0 ? big / vol : null, unpriced: r.unpriced };
    };
    // the aggregators, as the pool list reads them, and the pool's own pages
    const token = [p.t0, p.t1].find((t) => t && lower(t.addr) !== ZERO && !/^W?ETH$/.test(t.sym) && !/^(USDC|USDT|DAI)$/.test(t.sym)) || p.t0;
    const dsList = await patient(`https://api.dexscreener.com/token-pairs/v1/${CH.dexscreener}/${lower(token.addr)}`);
    const dsRows = dsList ? parseDexScreenerPairs(dsList, CH.dexscreener).filter((x) => x.id === id) : null;
    const dsRaw = (Array.isArray(dsList) ? dsList : dsList?.pairs || []).filter((x) => lower(x?.pairAddress) === id);
    await pause(1200);
    const gtList = await patient(`https://api.geckoterminal.com/api/v2/networks/${CH.gecko}/tokens/${lower(token.addr)}/pools?page=1`);
    const gtRows = gtList ? parseGeckoPools(gtList).filter((x) => x.id === id) : null;
    await pause(2500);
    const gtPool = await patient(`https://api.geckoterminal.com/api/v2/networks/${CH.gecko}/pools/${id}`);
    const ga = gtPool?.data?.attributes || null;
    await pause(2500);
    const gtH = await patient(`https://api.geckoterminal.com/api/v2/networks/${CH.gecko}/pools/${id}/ohlcv/hour?aggregate=1&limit=60&currency=usd`);
    const hours = new Map();
    for (const row of gtH?.data?.attributes?.ohlcv_list || []) if (Array.isArray(row) && isNum(Number(row[5]))) hours.set(Number(row[0]) * 1000, Number(row[5]));
    await pause(2500);
    const dsV = dsRaw[0]?.volume || null;
    say(`DexScreener token list: ${dsRows ? `${dsRows.length} rows for this id` : 'unread'}${dsRaw.length ? ` · dex ${dsRaw[0].dexId}${dsRaw[0].labels ? ` [${dsRaw[0].labels.join(',')}]` : ''} · volume h24 ${usd(Number(dsV?.h24))}, h6 ${usd(Number(dsV?.h6))}, h1 ${usd(Number(dsV?.h1))}, m5 ${usd(Number(dsV?.m5))} · txns h24 ${dsRaw[0]?.txns?.h24 ? dsRaw[0].txns.h24.buys + dsRaw[0].txns.h24.sells : '—'}` : ''}`);
    say(`GeckoTerminal token list: ${gtRows ? `${gtRows.length} rows for this id${gtRows[0] ? ` · volume h24 ${usd(gtRows[0].volumeUsd24h)}` : ' (not in its first page)'}` : 'unread'} · pool page: ${ga ? `dex ${gtPool.data.relationships?.dex?.data?.id ?? '—'} · volume h24 ${usd(Number(ga.volume_usd?.h24))}, h6 ${usd(Number(ga.volume_usd?.h6))}, h1 ${usd(Number(ga.volume_usd?.h1))} · txns h24 ${ga.transactions?.h24 ? ga.transactions.h24.buys + ga.transactions.h24.sells : '—'}` : 'unread'} · hourly candles ${hours.size}`);
    const fr = fresh.get(id);
    say(`DexScreener pairs endpoint (the scan's read): ${fr ? `volume h24 ${usd(fr.volumeUsd24h)} at ${iso(fr.t)}; our window now ÷ it ${r3(fr.volumeUsd24h > 0 ? win(NOW - DAY, NOW).vol / fr.volumeUsd24h : null)}` : 'not answered'}`);
    const aggNow = Math.max(...[...(dsRows || []), ...(gtRows || [])].map((x) => x.volumeUsd24h).filter(isNum), -1);
    const agg = aggNow > 0 ? aggNow : null;
    // windows: the pass's own (its block's 24 h, at the pass's prices, as p.fees24h), and now's
    const T = passT ?? NOW;
    const wPass = win(T - DAY, T), wNow = win(NOW - DAY, NOW);
    const tier = p.dynamicFee ? null : p.feeTier;
    const ratio = (f, v) => (isNum(f) && v > 0 && tier > 0 ? f / (v * tier) : null);
    say(`window now   (${iso(NOW - DAY)} – ${iso(NOW)}): swaps ${wNow.n} · our volume ${usd(wNow.vol)} (in) / ${usd(wNow.volOut)} (out) / ${usd(wNow.volEthLeg)} (ETH leg at each swap's hour) · fees LP ${usd(wNow.lp)} + protocol ${usd(wNow.proto)} = ${usd(wNow.fees)} · fees ÷ our volume ${pc(isNum(wNow.fees) && wNow.vol > 0 ? wNow.fees / wNow.vol : null, 4)} (tier ${pc(tier, 4)}) · largest swap ${pc(wNow.big, 1)} of the volume`);
    say(`  vs the aggregators now: max(DS, GT lists) ${usd(agg)} → check ratio ${r3(ratio(wNow.fees, agg))} (${feesVsAggregator({ feesUsd: wNow.fees, aggVolumeUsd: agg, feeTier: tier }).ok}) · volume ratio ours ÷ agg ${r3(agg ? wNow.vol / agg : null)} · DS h24 ${r3(ratio(wNow.fees, Number(dsV?.h24)))} · GT page h24 ${r3(ratio(wNow.fees, Number(ga?.volume_usd?.h24)))}`);
    // like with like: GeckoTerminal's hourly candles over our exact hours (whole hours inside the window)
    const gtSum = (a, b) => { let v = 0, n = 0; for (const [t, x] of hours) if (t >= a && t + H <= b) { v += x; n++; } return { v, n }; };
    const ourSum = (a, b) => win(a - 1, b - 1); // the same whole hours: (a, b] on swap times ≈ [a, b)
    const h0 = Math.floor(NOW / H) * H;
    {
      const g = gtSum(h0 - 24 * H, h0), o = ourSum(h0 - 24 * H, h0);
      say(`  like with like, the 24 whole hours ${iso(h0 - 24 * H)} – ${iso(h0)}: GT candles ${usd(g.v)} (${g.n} h) · ours ${usd(o.vol)} (in) / ${usd(o.volEthLeg)} (ETH leg) → ours ÷ GT ${r3(g.v > 0 ? o.vol / g.v : null)} / ${r3(g.v > 0 && isNum(o.volEthLeg) ? o.volEthLeg / g.v : null)} · check ratio on those hours ${r3(ratio(o.fees, g.v))}`);
    }
    // the pass's window, with the aggregator's 24 h ending k hours earlier (the list read k hours before the swaps' end)
    if (passT) {
      const hp = Math.floor(passT / H) * H;
      say(`pass window (${iso(T - DAY)} – ${iso(T)}): swaps ${wPass.n} · our volume ${usd(wPass.vol)} · fees ${usd(wPass.fees)} (the pass's 24 h window showed vol ${usd(w24?.volUsd)}, LP ${usd(w24?.lpFeesUsd)}) · ratio ours ÷ the pass's window vol ${r3(w24?.volUsd > 0 ? wPass.vol / w24.volUsd : null)}`);
      const rows = [];
      for (let k = 0; k <= 8; k++) {
        const g = gtSum(hp - k * H - 24 * H, hp - k * H), o = ourSum(hp - k * H - 24 * H, hp - k * H);
        rows.push(`k=${k}h GT ${usd(g.v)}${g.n < 24 ? `(${g.n}h)` : ''} → ours-at-pass ÷ GT ${r3(g.v > 0 ? wPass.vol / g.v : null)}, check ${r3(ratio(wPass.fees, g.v))} · same hours ours ÷ GT ${r3(g.v > 0 ? o.vol / g.v : null)}`);
      }
      say(`  the aggregator's 24 h ending k hours before the pass's last whole hour, against the pass's swaps:`);
      for (const r of rows) say(`    ${r}`);
    }
    // hour by hour, the last 30 whole hours: ours (in, at the pass's prices) vs GeckoTerminal's candle
    const hh = [];
    for (let k = 30; k >= 1; k--) {
      const a = h0 - k * H, o = ourSum(a, a + H), g = hours.get(a);
      hh.push(`${new Date(a).toISOString().slice(11, 13)}h ${o.n}:${Math.round(o.vol)}/${isNum(g) ? Math.round(g) : '—'}`);
    }
    say(`  by hour (UTC hour swaps:our $/GT $): ${hh.join(' ')}`);
    const hr = []; for (let k = 30; k >= 1; k--) { const a = h0 - k * H, o = ourSum(a, a + H), g = hours.get(a); if (g > 0 && o.vol > 0) hr.push(o.vol / g); }
    say(`  hours with both: ${hr.length}; median ours ÷ GT ${r3(median(hr))}; hours we have swaps and GT none ${(() => { let n = 0; for (let k = 30; k >= 1; k--) { const a = h0 - k * H; if (ourSum(a, a + H).n > 0 && !(hours.get(a) > 0)) n++; } return n; })()}; GT volume and we none ${(() => { let n = 0; for (let k = 30; k >= 1; k--) { const a = h0 - k * H; if (ourSum(a, a + H).n === 0 && hours.get(a) > 0) n++; } return n; })()}`);
    summary.push(`${w.label}: now check ${r3(ratio(wNow.fees, agg))} (vol ratio ${r3(agg ? wNow.vol / agg : null)}, fees÷vol ${pc(isNum(wNow.fees) && wNow.vol > 0 ? wNow.fees / wNow.vol : null, 3)}, tier ${pc(tier, 3)}), largest swap ${pc(wNow.big, 1)}; pass check ${ck('fees-vs-aggregator')}`);
  }
}
say('\nsummary:');
for (const l of summary) say(`  ${l}`);
finish(0);
