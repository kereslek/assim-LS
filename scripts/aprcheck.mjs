// APR audit probe (diag.yml part "apr"; run in GitHub Actions only). For a few named PUBLIC pools (APR_POOLS, public market
// terms "PAIR FEE CHAIN VERSION", ';'-separated), two columns side by side:
//   S  the scanner's own numbers: live.json's windows (24h, 7d, 30d), gem parts and "why", and the per-day pool fees its
//      method gives on its own stored daily rows (Δ feeGrowthGlobal × the interval's liquidity, at today's prices) — the
//      sealed store is opened here read-only, and only these pools' public market figures are printed;
//   I  an independent rebuild from public chain data: the pool key and protocol setting, the hook's permission bits, every
//      Swap / Donate / Flash event of the last 30 days with this script's own fee maths (amount in × the swap's fee less
//      the protocol's part), valued at the swap's own pool price × the day's ETH price (DefiLlama); a counterfactual
//      $1,000 re-centred ±r position earning each swap's LP fee × L_you ÷ (L_swap + L_you); the in-range value and TVL
//      from the pool's full ModifyLiquidity (v4) / Mint+Burn (v3) history; σ from the pool's own daily closes and from
//      market prices; LVR, re-range costs and net APR with the scanner's formulas (lib/economics.mjs) on those inputs;
//      the counters method on archive reads at each UTC midnight (to measure its error against the exact swaps);
//      volume quality (distinct senders, the top sender's share, round trips, both-way transactions, the busiest days);
//      and GeckoTerminal / DexScreener for an outside view.
// Public log: tickers, tiers, pool ids, hook contracts and their permission bits, USD market figures, ratios, counts,
// dates and pass/fail. Never a wallet, a sender, a position or anything about the owner. Errors print as a category.
import fs from 'node:fs';
import { CHAINS, blockAtTime } from '../lib/chains.mjs';
import { makeRpc, getJson, mapLimit } from '../lib/rpc.mjs';
import { makeMulticall, MULTICALL3 } from '../lib/multicall.mjs';
import { encodeCall, decodeWords, signed, toAddress } from '../lib/abi.mjs';
import { readV4Slot0, readV3Slot0, readUint, decodeModifyLiquidity, DYNAMIC_FEE, ZERO, TOPICS, poolKeysCall, readPoolKey } from '../lib/pools.mjs';
import { feeGrowthCalls, readFeeGrowth, readMaps } from '../lib/maps.mjs';
import { firstBlockAt } from '../lib/exactfees.mjs';
import { logsAdaptive } from '../lib/logs-adaptive.mjs';
import { SWAP_TOPICS, EXTRA_TOPICS, decodeSwap, decodeExtra } from '../lib/swaps.mjs';
import { topic } from '../lib/keccak.mjs';
import { lvrApr, rerangesPerYear, suggestRange, swapCostPerRerange, concentration } from '../lib/economics.mjs';
import { gtUrl, parseOhlcv, baseSide } from '../lib/feehist.mjs';
import { routerName } from '../lib/routers.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { unpackSx } from '../lib/exactfees.mjs';
import { unpackGt } from '../lib/feehist.mjs';
import { makeFixCheck } from './aprfix.mjs';

const out = [], pub = console.log.bind(console);
for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'table']) console[m] = () => {}; // only this script's lines
const KEYS = [process.env.ETHERSCAN_KEY, process.env.COINGECKO_KEY, process.env.LOCK_PASSPHRASE].filter((k) => k && k.length >= 6);
const scrub = (s) => { let x = String(s); for (const k of KEYS) x = x.split(k).join('[key]'); return x; };
const say = (m) => { const l = scrub(m); out.push(l); pub(l); };
const finish = (code = 0) => {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### APR audit\n\n```\n' + out.join('\n') + '\n```\n');
  process.exit(code);
};
const cat = (e) => String(e?.message || e).replace(/0x[0-9a-fA-F]+/g, '').replace(/https?:\S+/g, '').replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).slice(0, 5).join(' ').slice(0, 50) || 'error';
process.on('unhandledRejection', (e) => { say(`error: ${cat(e)}`); finish(1); });
process.on('uncaughtException', (e) => { say(`error: ${cat(e)}`); finish(1); });

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const DAY = 86400e3, NOW = Date.now(), TODAY = Math.floor(NOW / DAY) * DAY, NDAYS = Number(process.env.APR_DAYS) > 0 ? Number(process.env.APR_DAYS) : 30;
const day = (t) => new Date(t).toISOString().slice(5, 10);
const usd = (x) => (!isNum(x) ? '—' : Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : Math.abs(x) >= 1e4 ? `$${(x / 1e3).toFixed(1)}K` : Math.abs(x) >= 100 ? `$${x.toFixed(0)}` : `$${x.toFixed(2)}`);
const pc = (x, d = 1) => (!isNum(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const r2 = (x, d = 2) => (!isNum(x) ? '—' : x.toFixed(d));
const hex = (n) => '0x' + n.toString(16);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = a.filter(isNum).sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const sum = (a) => a.reduce((s, x) => s + (isNum(x) ? x : 0), 0);
const lower = (a) => String(a || '').toLowerCase();
const Q96 = 2 ** 96;
const TICKET = 1000;

// The default: well-known, busy benchmark pools (v3 and v4, Ethereum and Base) with their public ids, so the probe needs no
// pool named by anyone; pass APR_POOLS (diag.yml's pool input) for others. Busy pools make a 30-day swap rebuild slow.
const DEFAULT = 'USDC/WETH 0.05 ethereum 3 0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640; WETH/USDT 0.05 ethereum 3 0x11b815efb8f581194ae79006d24e0d814b7697f6; '
  + 'UNI/WETH 0.30 ethereum 3 0x1d42064fc4beb5f8aaf85f4617ae8b3b5b8bd801; WETH/USDC 0.05 base 3 0xd0b53d9277642d899df5c87a3966a349a798f224; '
  + 'ETH/USDC 0.05 ethereum 4 0x21c67e77068de97969ba93d4aab21826d33ca12bb9f565d8496e8fda8a82ca27';
const WANT = String(process.env.APR_POOLS || DEFAULT).split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
  const [pair, fee, chain, v, pid] = s.split(/\s+/); // pid (optional): the public pool id, for a pool not in the scanner's pass
  return { pair, fee: Number(fee), chain: lower(chain), v: Number(v), id: /^0x[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/.test(pid || '') ? lower(pid) : null, label: `${pair} ${Number(fee).toFixed(2)}% ${chain} v${v}` };
}).filter((w) => w.pair && isNum(w.fee) && CHAINS[w.chain] && (w.v === 3 || w.v === 4));
say(`APR audit: ${WANT.length} public pools, ${NDAYS} days; public market data only`);

// v4 hook permission bits (v4-core Hooks.sol), bit → name
const HOOK_BITS = [[13, 'beforeInitialize'], [12, 'afterInitialize'], [11, 'beforeAddLiquidity'], [10, 'afterAddLiquidity'], [9, 'beforeRemoveLiquidity'], [8, 'afterRemoveLiquidity'],
  [7, 'beforeSwap'], [6, 'afterSwap'], [5, 'beforeDonate'], [4, 'afterDonate'], [3, 'beforeSwapReturnsDelta'], [2, 'afterSwapReturnsDelta'], [1, 'afterAddLiquidityReturnsDelta'], [0, 'afterRemoveLiquidityReturnsDelta']];
const hookFlags = (h) => { const b = BigInt(h) & 0x3fffn; return HOOK_BITS.filter(([i]) => (b >> BigInt(i)) & 1n).map(([, n]) => n); };
const T = {
  protoV4: topic('ProtocolFeeUpdated(bytes32,uint24)'),
  setFeeV3: topic('SetFeeProtocol(uint8,uint8,uint8,uint8)'),
  mint: topic('Mint(address,address,int24,int24,uint128,uint256,uint256)'),
  burn: topic('Burn(address,int24,int24,uint128,uint256,uint256)'),
};

// ================================================================================================================
// S. The scanner's own numbers (sealed store, read-only, inside Actions)
// ================================================================================================================
let live = null, snaps = null, sx = null, gt = null, passLog = null;
if (process.env.LOCK_PASSPHRASE) {
  try {
    const { openStore } = await import('../lib/store.mjs');
    const { parseStore } = await import('../lib/snapshots.mjs');
    const store = openStore();
    live = store.get('live.json');
    try { passLog = store.get('log.json'); } catch { /* the pass's log: optional (section D) */ }
    try { const o = store.get('snapshots.json'); snaps = parseStore(o); sx = unpackSx(o?.sx); gt = unpackGt(o?.gt); } catch (e) { say(`scanner snapshots: ${cat(e)}`); }
  } catch (e) { say(`scanner data: ${cat(e)}`); }
}
say(`scanner data: live.json ${live ? `read (pass ${new Date(live.t).toISOString().slice(0, 16)} UTC, ${live.pools?.length ?? 0} pools)` : 'not read'}; snapshot rows ${snaps ? 'read' : 'not read'}; exact-day cache ${sx ? `${sx.p.size} pools` : 'not read'}; candle cache ${gt ? `${gt.size} pools` : 'not read'}`);

// D. Why a named pool is absent from the pass (public counts only): the pass's chains and unread maps, each named pool's
// last stored row, and the pass's own count lines (its sealed log's maps, swaps and windows lines: counts by design)
if (live) {
  const iso = (t) => (isNum(t) ? new Date(t).toISOString().slice(5, 16) : '—');
  say(`D the pass ${iso(live.t)}: ${(live.chains || []).map((c) => `${c.id} ${c.pools} pools, ${c.unread} unread (state or map)`).join('; ')}; maps-complete ${JSON.stringify((live.health?.checks || []).find((c) => c.id === 'maps-complete')?.ok ?? null)}`);
  for (const w of WANT.filter((x) => x.id)) {
    const sr = snaps?.get(w.id), e = sx?.p.get(w.id), rows = [...(sr?.h || [])].filter((r) => r.sqrtPriceX96 != null);
    say(`D ${w.label}: in this pass ${(live.pools || []).some((x) => lower(x.id) === w.id) ? 'yes' : 'NO'}; its last stored hourly row ${iso(rows.at(-1)?.t)}, ${rows.filter((r) => r.t > live.t - DAY).length} rows in the pass's last 24 h; exact-day cache last scanned ${iso(e?.t)}`);
  }
  const keepL = (l) => /^(log )?(PASS|FAIL|N\/A) +(maps|swaps|windows|read caps|scan)\b/.test(l);
  const clean = (l) => String(l).replace(/0x[0-9a-fA-F]{6,}/g, '0x…').replace(/\$\s?\d[\d.,]*[KMB]?/g, '$…').slice(0, 400);
  const lines = Array.isArray(passLog?.lines) ? passLog.lines.filter(keepL) : [];
  say(`D the pass's own count lines (${passLog ? `sealed log of ${iso(passLog.t)}` : 'no sealed log'}): ${lines.length ? '' : 'none'}`);
  for (const l of lines.slice(0, 12)) say(`D   ${clean(l)}`);
}

const { PARTS } = await import('../lib/windows.mjs');
const targets = [];
for (const w of WANT) {
  const hits = (live?.pools || []).filter((p) => p.pair === w.pair && p.chain === w.chain && p.v === w.v && isNum(p.feeTier) && Math.abs(p.feeTier * 100 - w.fee) < 0.006);
  if (!hits.length) {
    // not in this pass: audited from its public id (section I) and run through the new code on its stored data (section F,
    // its pool record made from chain reads), with no live figures to compare
    say(`S ${w.label}: not in the scanner's pass${w.id ? '; audited from its public id, section F on its stored rows' : ''}`);
    if (w.id) targets.push({ want: w, s: null, id: w.id, chain: w.chain, v: w.v, label: w.label, absent: true });
    continue;
  }
  if (hits.length > 1) say(`S ${w.label}: ${hits.length} pools match (each audited)`);
  for (const p of hits) targets.push({ want: w, s: p, id: lower(p.id), chain: p.chain, v: p.v, label: `${w.label}${hits.length > 1 ? ` [${p.id.slice(0, 10)}]` : ''}` });
}
// explicit ids (public pool ids) when the sealed data is not available: APR_IDS="chain:v:id;..."
for (const s of String(process.env.APR_IDS || '').split(';').map((x) => x.trim()).filter(Boolean)) {
  const [chain, v, id] = s.split(':');
  if (CHAINS[chain] && !targets.some((t) => t.id === lower(id))) targets.push({ want: null, s: null, id: lower(id), chain, v: Number(v), label: `${chain} v${v} ${id.slice(0, 10)}` });
}
if (!targets.length) { say('no pool to audit'); finish(1); }

const fW = (w) => (!w ? 'no window' : `days ${r2(w.days, 1)}${w.partial ? ' (partial)' : ''} · LP fees ${usd(w.lpFeesUsd)} (${usd(isNum(w.lpFeesUsd) && w.days > 0 ? w.lpFeesUsd / w.days : null)}/d) · vol ${usd(w.volUsd)} (${usd(isNum(w.volUsd) && w.days > 0 ? w.volUsd / w.days : null)}/d) · protocol ${usd(w.protocolFeesUsd)} · σ ${pc(w.sigma, 2)}/d · r ±${pc(w.range, 0)} · in range ${usd(w.inRangeUsd)} · fee APR ${pc(w.feeApr, 0)} · LVR ${pc(w.lvr, 0)} · swaps ${pc(w.swapCost, 1)} · gas ${pc(w.gas, 2)} · net ${pc(w.net, 0)} (${usd(isNum(w.net) ? (w.net * TICKET) / 365 : null)}/d) · edge ${r2(w.edge)} · re-range ${r2(w.rerangeDays, 1)} d · fees÷TVL APR ${pc(w.aggApr, 0)}`);
const fG = (w) => { const g = w?.gem; if (!g) return 'no gem'; const y = g.why || {};
  return `gem ${g.total ?? '—'} = yield ${g.yield ?? '—'} + thin ${g.thinness ?? '—'} + flow ${g.flow ?? '—'} + staying ${g.staying ?? '—'}; warnings [${(g.warnings || []).join(' | ')}]; missing [${(g.missing || []).join(',')}]; tags [${(g.tags || []).join(',')}]; why: typical net/$1k/d ${y.y ?? '—'} over ${y.yd ?? '—'} d, thin ${y.th ?? '—'}/d, markout÷fee ${y.mk ?? '—'}, "traders"/wk ${y.tr ?? '—'}, persistence ${y.ps ?? '—'}, safety ok ${y.sp ?? '—'} fail [${(y.sf || []).join(',')}] not run [${(y.sn || []).join(',')}], data ok ${y.dp ?? '—'} fail [${(y.df || []).join(',')}] not run [${(y.dn || []).join(',')}]`; };

function scannerDays(t) {
  // the scanner's per-day pool LP fees from its own stored daily rows: Δfg × L of the interval (lib/windows.mjs PARTS), at
  // the pass's prices (as the windows value them)
  const series = snaps?.get(t.id) || snaps?.get(t.s?.id);
  const out = new Map();
  if (!series || !t.s) return out;
  const d0 = t.s.t0?.dec, d1 = t.s.t1?.dec, u0 = t.s.t0?.usd, u1 = t.s.t1?.usd;
  const rows = (series.d || []).filter((r) => r.fg0 != null && r.fg1 != null && r.L != null).sort((a, b) => a.t - b.t);
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    const [r0, r1] = PARTS.poolRaw(PARTS.deltaFg(a.fg0, b.fg0), PARTS.deltaFg(a.fg1, b.fg1), PARTS.intervalL(a.L, b.L));
    const v = (Number(r0) / 10 ** d0) * u0 + (Number(r1) / 10 ** d1) * u1;
    const span = (b.t - a.t) / DAY;
    if (isNum(v) && span > 0.5 && span < 1.5) out.set(Math.floor(a.t / DAY) * DAY, { usd: v / span, L: [a.L, b.L] });
  }
  return out;
}

for (const t of targets) {
  const p = t.s;
  if (!p) continue;
  const hookB = p.hooks ? `${p.hooks} (${/^0x0{40}$/i.test(p.hooks) ? 'the ZERO address: no hook' : `bits ${hookFlags(p.hooks).join(',') || 'none'}`})` : 'none';
  say(`S ${t.label}: id ${t.id}; tier ${pc(p.feeTier, 4)}${p.dynamicFee ? ' DYNAMIC' : ''} · LPs keep ${pc(p.lpKeeps, 1)} · hook ${hookB} · verified ${p.verified} · TVL ${usd(p.tvlUsd)} · map ${usd(p.mapUsd)} · agg ${usd(p.aggUsd)} · market ratio ${r2(p.marketRatio, 3)} · band9 ${r2(p.shape?.band9, 3)} · pair age ${r2(p.pairAgeDays, 1)} d · created ${p.createdAt ? new Date(p.createdAt).toISOString().slice(0, 10) : '—'}`);
  say(`  checks: ${(p.checks || []).map((c) => `${c.id} ${c.ok === true ? 'ok' : c.ok === false ? 'FAIL' : 'not run'}`).join(', ')}`);
  for (const wk of ['24h', '7d', '30d']) {
    const w = p.w?.[wk];
    say(`  ${wk}: ${fW(w)}`);
    if (w) {
      const N = isNum(w.rerangeDays) && w.rerangeDays > 0 ? 365 / w.rerangeDays : null;
      say(`  ${wk}: implied hold days (r/σ)² ${r2(isNum(w.range) && w.sigma > 0 ? (w.range / w.sigma) ** 2 : null, 1)} · implied re-range gas ${usd(isNum(w.gas) && N ? (w.gas * TICKET) / N : null)} · swaps ${w.swaps ?? '—'} · "traders" (= distinct txs) ${w.traders ?? '—'} · flow ${JSON.stringify(w.flow || {})} · lenses [${(w.lenses || []).join(',')}] · pattern ${w.pattern ?? '—'}`);
      say(`  ${wk}: ${fG(w)}`);
    }
  }
  const dl = (p.daily || []).slice(-10);
  say(`  daily (default window's record, last ${dl.length}): ${dl.map((d) => `${day(d.t)} fees/$1k ${r2(d.feesPer1k)} net ${r2(d.net)}`).join(' · ') || 'none'}`);
  t.sDays = scannerDays(t);
  say(`  scanner per-day pool LP fees from its stored daily rows (counters × interval L, today's prices): ${t.sDays.size} days, 30-day mean ${usd(t.sDays.size ? sum([...t.sDays.values()].map((x) => x.usd)) / t.sDays.size : null)}/d`);
}

// ================================================================================================================
// I. The independent rebuild from public chain data
// ================================================================================================================
const ESKEY = process.env.ETHERSCAN_KEY || '';
const ethPx = new Map(); // chain → Map(day ms → ETH USD)
let ethNow = null;
async function ethPrices() {
  if (ethPx.size) return;
  const start = Math.floor((TODAY - (NDAYS + 3) * DAY) / 1000) + 43200;
  try {
    const j = await getJson(`https://coins.llama.fi/chart/coingecko:ethereum?start=${start}&span=${NDAYS + 5}&period=1d&searchWidth=600`, {}, 30000);
    const pts = j?.coins?.['coingecko:ethereum']?.prices || [];
    const m = new Map(); for (const q of pts) if (q.price > 0) m.set(Math.floor((q.timestamp * 1000) / DAY) * DAY, q.price);
    ethPx.set('all', m);
    const c = await getJson('https://coins.llama.fi/prices/current/coingecko:ethereum', {}, 20000);
    ethNow = c?.coins?.['coingecko:ethereum']?.price ?? null;
  } catch (e) { say(`ETH prices (DefiLlama): ${cat(e)}`); ethPx.set('all', new Map()); }
}
const ethOn = (d) => { const m = ethPx.get('all'); if (!m) return null; if (m.has(d)) return m.get(d); let best = null, bd = Infinity; for (const [k, v] of m) if (Math.abs(k - d) < bd && Math.abs(k - d) <= 2 * DAY) { bd = Math.abs(k - d); best = v; } return best ?? ethNow; };

// logs: Etherscan v2 (key), then Blockscout, then the chain's RPC nodes (chunked)
async function pagedApi(base, q, from, to, label, src) {
  const all = [], seen = new Set();
  let a = from;
  for (let k = 0; k < 400; k++) {
    const url = `${base}${base.includes('?') ? '&' : '?'}module=logs&action=getLogs&fromBlock=${a}&toBlock=${to}&page=1&offset=1000&${q}`;
    let j = null;
    for (let tr = 0; tr < 4 && !j; tr++) {
      try { j = await getJson(url, { headers: { accept: 'application/json' } }, 30000); } catch (e) { if (tr === 3) throw e; await pause(1500 * (tr + 1)); }
      if (j && j.status === '0' && /rate limit|max rate|busy/i.test(String(j.result || j.message))) { j = null; await pause(1500 * (tr + 1)); }
    }
    if (!j) throw new Error('no answer');
    if (j.status === '0' && /no records/i.test(String(j.message))) break;
    if (!Array.isArray(j.result)) throw new Error(`refused ${String(j.message || '').slice(0, 30)}`);
    let maxB = a;
    for (const l0 of j.result) {
      const l = { ...l0, topics: (l0.topics || []).filter(Boolean), logIndex: l0.logIndex === '0x' || l0.logIndex == null ? '0x0' : l0.logIndex, blockNumber: /^0x/.test(String(l0.blockNumber)) ? l0.blockNumber : hex(Number(l0.blockNumber)) };
      const key = `${l.transactionHash}:${l.logIndex}`; if (seen.has(key)) continue; seen.add(key); all.push(l); maxB = Math.max(maxB, parseInt(l.blockNumber, 16));
    }
    if (j.result.length < 1000) break;
    if (maxB <= a) throw new Error('one block over a page');
    a = maxB; // the last block again (dedupe by tx and log index)
    await pause(src === 'etherscan' ? 250 : 400);
  }
  return all;
}
const logSrc = new Map();
// The window's events, read twice: the API in block chunks (Etherscan's paging once stopped at 1,000 logs with no error) and
// the chain's RPC nodes; the union by tx and log index, with both counts printed.
async function getLogsBoth(CH, address, t0, t1, from, to, { rpcOn = true } = {}) {
  const q = `address=${address}&topic0=${t0}${t1 ? `&topic1=${t1}&topic0_1_opr=and` : ''}`;
  const CHUNK = CH.id === 'ethereum' ? 25_000 : 2_000_000;
  let api = null;
  for (const [base, src] of [...(ESKEY ? [[`https://api.etherscan.io/v2/api?chainid=${CH.etherscan}&apikey=${ESKEY}`, 'etherscan']] : []), [CH.blockscout, 'blockscout']]) {
    try { const got = []; for (let a = from; a <= to; a += CHUNK) got.push(...(await pagedApi(base, q, a, Math.min(to, a + CHUNK - 1), src, src))); api = { logs: got, src }; break; } catch (e) { logSrc.set(`${src} refused (${cat(e)})`, (logSrc.get(`${src} refused (${cat(e)})`) || 0) + 1); }
  }
  const lr = makeRpc(CH.rpcs.filter((u) => !CH.noLogs.some((x) => u.includes(x))), { timeout: 30000, maxRefusals: 1000 });
  // the RPC read within a time cap (public nodes that refuse a chunk make it halve; a long tail of tiny chunks once ate a run)
  const rpcLogs = rpcOn ? await logsAdaptive(lr, { address, topics: [t0, ...(t1 ? [t1] : [])] }, from, to, { step: CH.swapStep, maxStep: CH.swapStep, minStep: CH.id === 'ethereum' ? 250 : 2500, segments: CH.id === 'ethereum' ? 8 : 12, confirmEmpty: CH.confirmEmpty, retries: 1, budget: makeBudget({ ms: CH.id === 'ethereum' ? 240e3 : 420e3 }) }) : null;
  const seen = new Map();
  for (const l of [...(api?.logs || []), ...(rpcLogs || [])]) { const li = l.logIndex === '0x' ? '0x0' : l.logIndex; const k2 = `${lower(l.transactionHash)}:${parseInt(li, 16)}`; if (!seen.has(k2)) seen.set(k2, { ...l, logIndex: li, topics: (l.topics || []).filter(Boolean) }); }
  return { logs: api || rpcLogs ? [...seen.values()] : null, api: api ? api.logs.length : null, apiSrc: api?.src ?? null, rpc: rpcLogs ? rpcLogs.length : null };
}
async function getLogsAll(CH, address, t0, t1, from, to, { rpcMaxSpan = CH.id === 'ethereum' ? 3_000_000 : 15_000_000 } = {}) {
  const q = `address=${address}&topic0=${t0}${t1 ? `&topic1=${t1}&topic0_1_opr=and` : ''}`;
  if (ESKEY) {
    try { const r = await pagedApi(`https://api.etherscan.io/v2/api?chainid=${CH.etherscan}&apikey=${ESKEY}`, q, from, to, 'etherscan', 'etherscan'); logSrc.set('etherscan', (logSrc.get('etherscan') || 0) + 1); return r; } catch (e) { logSrc.set(`etherscan refused (${cat(e)})`, (logSrc.get(`etherscan refused (${cat(e)})`) || 0) + 1); }
  }
  try { const r = await pagedApi(CH.blockscout, q, from, to, 'blockscout', 'blockscout'); logSrc.set('blockscout', (logSrc.get('blockscout') || 0) + 1); return r; } catch (e) { logSrc.set(`blockscout refused (${cat(e)})`, (logSrc.get(`blockscout refused (${cat(e)})`) || 0) + 1); }
  if (to - from > rpcMaxSpan) { logSrc.set('rpc skipped (range too long)', (logSrc.get('rpc skipped (range too long)') || 0) + 1); return null; }
  const lr = makeRpc(CH.rpcs.filter((u) => !CH.noLogs.some((x) => u.includes(x))), { timeout: 30000, maxRefusals: 1000 });
  const step = CH.id === 'ethereum' ? 2000 : 10000;
  const r = await logsAdaptive(lr, { address, topics: [t0, ...(t1 ? [t1] : [])] }, from, to, { step, maxStep: CH.logMax, minStep: CH.id === 'ethereum' ? 250 : 2500, segments: CH.id === 'ethereum' ? 4 : 12, confirmEmpty: CH.confirmEmpty, retries: 1, budget: makeBudget({ ms: 360e3 }) });
  logSrc.set(r ? 'rpc' : 'rpc unread', (logSrc.get(r ? 'rpc' : 'rpc unread') || 0) + 1);
  return r;
}

const ctx = new Map();
async function chainCtx(id) {
  if (ctx.has(id)) return ctx.get(id);
  const CH = CHAINS[id], C = CH.c;
  const rpc = makeRpc(CH.rpcs, { timeout: 20000, maxRefusals: 6 });
  const arpc = makeRpc(CH.archive, { timeout: 25000, maxRefusals: 6 });
  const mc = makeMulticall(rpc, { chunk: 200, concurrency: 2 }), amc = makeMulticall(arpc, { chunk: 200, concurrency: 2 });
  const head = parseInt(await rpc.call('eth_blockNumber', []), 16);
  const blockTs = async (b) => { const r = await rpc.call('eth_getBlockByNumber', [hex(b), false]); const x = r && typeof r.timestamp === 'string' ? parseInt(r.timestamp, 16) : null; return Number.isFinite(x) ? x : null; };
  const headTs = await blockTs(head);
  // the first block at or after each UTC midnight, NDAYS + 1 of them
  const bound = new Map();
  let g = head - Math.ceil((headTs - TODAY / 1000) / CH.secPerBlock);
  for (let k = 0; k <= NDAYS; k++) {
    const tday = TODAY - k * DAY;
    let b = blockAtTime(CH, tday / 1000);
    if (b != null) b = b + 1 > head ? null : b; // a chain with an exact clock (Base)
    if (b == null || CH.id === 'ethereum') b = await firstBlockAt(blockTs, tday / 1000, { guess: g, spb: CH.secPerBlock, head });
    if (b != null) { bound.set(tday, b); g = b - Math.round(86400 / CH.secPerBlock); }
  }
  let gasPrice = null; try { gasPrice = parseInt(await rpc.call('eth_gasPrice', []), 16); } catch { /* unread */ }
  const X = { CH, C, rpc, mc, amc, head, headTs, bound, gasPrice, blockTs };
  ctx.set(id, X);
  say(`chain ${id}: head ${head}; UTC-midnight blocks ${bound.size} of ${NDAYS + 1}; blocks a day ${median([...bound].map(([t, b]) => (bound.has(t + DAY) ? bound.get(t + DAY) - b : null)))} (median); gas price ${isNum(gasPrice) ? (gasPrice / 1e9).toFixed(4) + ' gwei' : '—'}`);
  return X;
}

const dayOf = (X, b) => { for (const [t, x] of X.bound) { const nx = X.bound.get(t + DAY); if (b >= x && (nx == null ? b <= X.head : b < nx)) return t; } return null; };
// value of liquidity L over ticks [a, b] at sqrt price s (raw), in raw token1
function valueRaw(L, a, b, s) {
  if (!(b > a) || !(L > 0)) return 0;
  const sa = Math.pow(1.0001, a / 2), sb = Math.pow(1.0001, b / 2);
  if (s <= sa) return L * (1 / sa - 1 / sb) * s * s;
  if (s >= sb) return L * (sb - sa);
  return L * (1 / s - 1 / sb) * s * s + L * (s - sa);
}

// a watchdog under the job's limit: the summary of what was done prints before the runner stops the step
setTimeout(() => { say('\nwatchdog: stopped at 48 min (the job limit is 60)'); printSummary(); finish(0); }, 48 * 60e3).unref();
await ethPrices();
say(`ETH: now ${usd(ethNow)}; daily closes ${ethPx.get('all')?.size ?? 0} (DefiLlama)`);
const summary = [], fsum = []; // fsum: section F's lines (scripts/aprfix.mjs)
const fixCheck = makeFixCheck({ say, live, sx, gt, snaps, getJson, NOW, TODAY, NDAYS, dayOf, fsum, audited: new Map(targets.filter((x) => x.s).map((x) => [x.id, x.label])) });

for (const t of targets) {
  const X = await chainCtx(t.chain), { CH, C } = X;
  const id = t.id, v4 = t.v === 4;
  say(`\n=== I ${t.label} (${t.chain}, id ${id}) ===`);
  // ---- key, tokens, state now ----
  let key = null, created = null;
  if (v4) {
    const pk = readPoolKey((await X.mc([poolKeysCall(C.v4PositionManager, id)]))[0], id);
    if (pk) key = { t0: pk.currency0, t1: pk.currency1, fee: pk.fee, tickSpacing: pk.tickSpacing, hooks: pk.hooks };
    const ini = await getLogsAll(CH, C.v4PoolManager, TOPICS.initialize, id, C.v4PoolManagerBlock, X.head, { rpcMaxSpan: 0 });
    const l = (ini || [])[0];
    if (l) {
      const d = decodeWords(l.data);
      const k2 = { t0: toAddress(BigInt(l.topics[2])), t1: toAddress(BigInt(l.topics[3])), fee: Number(d[0]), tickSpacing: Number(signed(d[1])), hooks: toAddress(d[2]) };
      if (key && (lower(key.hooks) !== lower(k2.hooks) || key.fee !== k2.fee)) say('key: PositionManager and Initialize DISAGREE');
      key = key || k2;
      created = parseInt(l.blockNumber, 16);
    }
    say(`key source: ${pk ? 'PositionManager.poolKeys' : 'Initialize event'}; creation block ${created ?? 'unread (history from the PoolManager deployment)'}`);
  } else {
    const a = await X.mc([{ target: id, data: encodeCall('token0()') }, { target: id, data: encodeCall('token1()') }, { target: id, data: encodeCall('fee()') }, { target: id, data: encodeCall('tickSpacing()') }]);
    const w = a.map((r) => (r?.ok ? decodeWords(r.data) : null));
    if (w.every((x) => x?.length)) key = { t0: toAddress(w[0][0]), t1: toAddress(w[1][0]), fee: Number(w[2][0]), tickSpacing: Number(signed(w[3][0])), hooks: null };
    created = C.v3FactoryBlock;
  }
  if (!key) { say('key: unread'); continue; }
  const weth = lower(C.quotes.find((q) => q.symbol === 'WETH').address);
  const ethIdx = lower(key.t0) === ZERO || lower(key.t0) === weth ? 0 : lower(key.t1) === weth ? 1 : null;
  const decAns = await X.mc([key.t0, key.t1].map((a) => (lower(a) === ZERO ? null : { target: a, data: encodeCall('decimals()') })).filter(Boolean));
  let k = 0; const dec = [key.t0, key.t1].map((a) => (lower(a) === ZERO ? 18 : Number(readUint(decAns[k++]))));
  const stCalls = (tag) => (v4 ? [{ target: C.v4StateView, data: encodeCall('getSlot0(bytes32)', [{ t: 'bytes32', v: id }]) }, { target: C.v4StateView, data: encodeCall('getLiquidity(bytes32)', [{ t: 'bytes32', v: id }]) }, ...feeGrowthCalls({ v: 4, id }, C.v4StateView)]
    : [{ target: id, data: encodeCall('slot0()') }, { target: id, data: encodeCall('liquidity()') }, ...feeGrowthCalls({ v: 3, id }, C.v4StateView)]);
  const readSt = (a) => { const s = v4 ? readV4Slot0(a[0]) : readV3Slot0(a[0]); const L = readUint(a[1]), fg = readFeeGrowth({ v: t.v }, a.slice(2)); return s ? { ...s, L, fg } : null; };
  const sNow = readSt(await X.mc(stCalls()));
  if (!sNow) { say('state now: unread'); continue; }
  const sp = Number(sNow.sqrtPriceX96) / Q96; // raw sqrt price, token1 raw per token0 raw
  const pf = v4 ? [sNow.protocolFee & 0xfff, sNow.protocolFee >> 12] : null;
  const nib = !v4 ? [sNow.feeProtocol % 16, sNow.feeProtocol >> 4] : null;
  let hookTxt = 'none (v3)';
  if (v4) {
    const zero = /^0x0{40}$/i.test(key.hooks);
    if (zero) hookTxt = 'NONE (the zero address)';
    else {
      let code = null; try { code = await X.rpc.call('eth_getCode', [key.hooks, 'latest']); } catch { /* unread */ }
      let name = null;
      if (ESKEY) { try { const j = await getJson(`https://api.etherscan.io/v2/api?chainid=${CH.etherscan}&module=contract&action=getsourcecode&address=${key.hooks}&apikey=${ESKEY}`, {}, 20000); const r0 = j?.result?.[0]; name = r0 ? (r0.SourceCode ? `verified "${String(r0.ContractName).slice(0, 40)}"` : 'NOT verified') : null; } catch { /* unread */ } }
      hookTxt = `${key.hooks} · code ${code ? Math.max(0, (code.length - 2) / 2) + ' bytes' : '—'} · ${name ?? 'source unread'} · permission bits: ${hookFlags(key.hooks).join(', ') || 'none'}`;
      if (ESKEY) {
        try {
          const j = await getJson(`https://api.etherscan.io/v2/api?chainid=${CH.etherscan}&module=contract&action=getsourcecode&address=${key.hooks}&apikey=${ESKEY}`, {}, 20000);
          let src = String(j?.result?.[0]?.SourceCode || '');
          if (src.startsWith('{{')) { try { const o = JSON.parse(src.slice(1, -1)); src = Object.entries(o.sources || {}).map(([f, v]) => `// FILE ${f}\n${v.content}`).join('\n'); } catch { /* as is */ } }
          else if (src.startsWith('{')) { try { const o = JSON.parse(src); src = Object.entries(o.sources || o).map(([f, v]) => `// FILE ${f}\n${v.content ?? ''}`).join('\n'); } catch { /* as is */ } }
          const fns = [];
          const re = /function\s+(_?beforeAddLiquidity|_?beforeSwap|_?afterSwap|_?afterAddLiquidity|_?afterRemoveLiquidity)\s*\(/g;
          let m;
          while ((m = re.exec(src)) && fns.length < 10) {
            let i = src.indexOf('{', m.index), depth = 0, k3 = i;
            if (i < 0) break;
            for (; k3 < src.length; k3++) { if (src[k3] === '{') depth++; else if (src[k3] === '}') { depth--; if (!depth) break; } }
            const body = src.slice(m.index, k3 + 1).replace(/\s+/g, ' ');
            if (body.length < 40 || /HookNotImplemented/.test(body) || /onlyPoolManager[^{]*\{ *return (self\.)?_/.test(body)) continue;
            fns.push(body.slice(0, 520));
          }
          say(`hook source (${src.length} chars, public verified code): ${fns.length ? '' : 'no hook functions found'}`);
          for (const f of fns) say(`  ${f}`);
          const gate = /OnlyInitializer|onlyInitializer|Unauthorized|NotAllowed|CannotAddLiquidity|OnlyMigrator|onlyMigrator|OnlyOwner/.exec(src);
          say(`  add-liquidity gate words in the source: ${gate ? gate[0] : 'none found'}`);
        } catch (e) { say(`hook source: ${cat(e)}`); }
      }
    }
  }
  const tierKey = v4 ? (key.fee === DYNAMIC_FEE ? 'DYNAMIC (0x800000)' : `${(key.fee / 1e4).toFixed(4)}%`) : `${(key.fee / 1e4).toFixed(2)}%`;
  say(`key: fee ${tierKey} · tick spacing ${key.tickSpacing} · token decimals ${dec.join('/')} · ETH side ${ethIdx ?? '—'} · created block ${created}`);
  say(`hook: ${hookTxt}`);
  if (v4) {
    const tot = pf.map((x) => x + sNow.lpFee - (x * sNow.lpFee) / 1e6);
    say(`protocol: slot0 lpFee ${sNow.lpFee} pips (${(sNow.lpFee / 1e4).toFixed(4)}%), protocolFee ${sNow.protocolFee} → ${pf[0]} / ${pf[1]} pips per direction (${(pf[0] / 1e4).toFixed(3)}% / ${(pf[1] / 1e4).toFixed(3)}%); a swap pays ${(tot[0] / 1e4).toFixed(4)}% / ${(tot[1] / 1e4).toFixed(4)}% in all; LPs keep ${pc((sNow.lpFee * (1 - pf[0] / 1e6)) / tot[0], 1)} / ${pc((sNow.lpFee * (1 - pf[1] / 1e6)) / tot[1], 1)}`);
  } else say(`protocol: slot0 feeProtocol ${sNow.feeProtocol} → 1/${nib[0] || '∞'} / 1/${nib[1] || '∞'} of the fee per input token; LPs keep ${pc(nib[0] ? 1 - 1 / nib[0] : 1, 1)} / ${pc(nib[1] ? 1 - 1 / nib[1] : 1, 1)}`);

  // price helpers: USD per raw unit of each token at raw sqrt price s and ETH price e
  const usdPerRaw = (side, s, e) => {
    if (ethIdx == null || !isNum(e)) return null;
    const P = s * s; // raw token1 per raw token0
    if (side === ethIdx) return e / 1e18;
    return ethIdx === 0 ? e / 1e18 / P : (e / 1e18) * P;
  };

  // ---- states at each UTC midnight: the counters method and the pool's daily closes ----
  const B = [...X.bound].sort((a, b) => a[0] - b[0]);
  const st = new Map();
  await mapLimit(B, 3, async ([tday, b]) => {
    if (b < created) return;
    try { const a = await X.amc([{ target: MULTICALL3, data: encodeCall('getCurrentBlockTimestamp()') }, ...stCalls()], hex(b)); const s = readSt(a.slice(1)); const ts = readUint(a[0]); if (s && s.sqrtPriceX96 > 0n && ts != null) st.set(tday, { ...s, ts: Number(ts) }); } catch { /* unread */ }
  });
  const closes = B.map(([tday]) => st.get(tday)).filter(Boolean);
  let s2 = 0, dts = 0, nret = 0;
  for (let i = 1; i < closes.length; i++) { const r = Math.log(Number(closes[i].sqrtPriceX96) / Number(closes[i - 1].sqrtPriceX96)) * 2, dt = (closes[i].ts - closes[i - 1].ts) / 86400; if (dt > 0) { s2 += r * r; dts += dt; nret++; } }
  const sigmaPool = nret >= 5 ? Math.sqrt(s2 / dts) : null;
  const cDay = new Map(); // counters method per day (USD at the day's price)
  for (const [tday] of B) {
    const a = st.get(tday), b = st.get(tday + DAY);
    if (!a || !b || a.fg == null || b.fg == null || a.L == null || b.L == null) continue;
    const L = PARTS.intervalL(a.L, b.L), [r0, r1] = PARTS.poolRaw(PARTS.deltaFg(a.fg[0], b.fg[0]), PARTS.deltaFg(a.fg[1], b.fg[1]), L);
    const sMid = Math.sqrt((Number(a.sqrtPriceX96) / Q96) * (Number(b.sqrtPriceX96) / Q96)), e = ethOn(tday);
    const u0 = usdPerRaw(0, sMid, e), u1 = usdPerRaw(1, sMid, e);
    cDay.set(tday, { usd: isNum(u0) && isNum(u1) ? Number(r0) * u0 + Number(r1) * u1 : null, Lratio: Number(b.L) / Math.max(1, Number(a.L)) });
  }

  // ---- the window's events ----
  const from = X.bound.get(TODAY - NDAYS * DAY) ?? (X.head - Math.round((NDAYS * 86400) / CH.secPerBlock));
  const swT = v4 ? SWAP_TOPICS.v4 : SWAP_TOPICS.v3;
  const addr = v4 ? C.v4PoolManager : id, t1 = v4 ? id : null;
  const swB = await getLogsBoth(CH, addr, swT, t1, from, X.head), swLogs = swB.logs;
  const apiOk = swB.api != null;
  const exB = await getLogsBoth(CH, addr, v4 ? EXTRA_TOPICS.donate : EXTRA_TOPICS.flash, t1, from, X.head, { rpcOn: !apiOk }), exLogs = exB.logs;
  const prB = await getLogsBoth(CH, addr, v4 ? T.protoV4 : T.setFeeV3, t1, from, X.head, { rpcOn: !apiOk }), prLogs = prB.logs;
  say(`log reads: swaps API ${swB.api ?? 'unread'} (${swB.apiSrc ?? '—'}) · RPC ${swB.rpc ?? 'unread'} · union ${swLogs?.length ?? '—'}; ${v4 ? 'donations' : 'flash'} API ${exB.api ?? '—'} · RPC ${exB.rpc ?? '—'}; protocol events API ${prB.api ?? '—'} · RPC ${prB.rpc ?? '—'}`);
  if (!swLogs) { say('swaps: UNREAD'); try { await fixCheck({ t, X, CH, C, id, v4, key, dec, sNow, pf, nib, swaps: null, extras: null, band: null, tsOfBlock: null, ind: null }); } catch (e) { say(`F: ${cat(e)}`); } continue; }
  const Bsorted = [...X.bound].sort((a, b) => a[1] - b[1]);
  const tsOfBlock = (b) => { for (let i = 0; i < Bsorted.length; i++) { const [ta, ba] = Bsorted[i], nx = Bsorted[i + 1]; const [tb, bb] = nx || [X.headTs * 1000, X.head]; if (b >= ba && b <= bb) return Math.round((ta + ((b - ba) / Math.max(1, bb - ba)) * (tb - ta)) / 1000); } return null; };
  const swaps = swLogs.map((l) => ({ ...decodeSwap({ ...l, topics: l.topics.filter(Boolean) }) })).filter((s) => s && s.in != null).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  for (const s of swaps) s.blockTs = tsOfBlock(s.block);
  const extras = (exLogs || []).map((l) => decodeExtra({ ...l, topics: l.topics.filter(Boolean) })).filter(Boolean);
  say(`events (${NDAYS} d from block ${from}): swaps ${swaps.length}, ${v4 ? 'donations' : 'flash loans'} ${exLogs ? extras.length : 'unread'}, protocol-setting changes ${prLogs ? prLogs.length : 'unread'}${prLogs?.length ? ' (the current setting is used for every swap: CHECK)' : ''}`);

  // per swap: LP fee (own maths), USD, the counterfactual $1,000 position's share
  const sigmaS = t.s?.w?.['30d']?.sigma, rS = t.s?.w?.['30d']?.range;
  const holdDays = isNum(rS) && sigmaS > 0 ? Math.round((rS / sigmaS) ** 2) : (t.chain === 'base' ? 7 : 14);
  const feeVals = new Map(); // fee pips → volume USD
  const days = new Map(); // day → { fees, vol, swaps, cf, cfS }
  const rUse = suggestRange(sigmaPool, holdDays) ?? rS;
  const rForCf = isNum(rS) ? rS : rUse;
  let unpriced = 0, feeTotUsd = 0, protoUsd = 0;
  for (const s of swaps) {
    const d = dayOf(X, s.block); if (d == null) continue;
    const e = ethOn(d), sw = Number(s.sqrtPriceX96) / Q96, uIn = usdPerRaw(s.in, sw, e);
    if (!isNum(uIn)) { unpriced++; continue; }
    const amt = Number(s.amountIn);
    let lpPips, totPips;
    if (v4) { totPips = s.fee; lpPips = Math.max(0, s.fee - pf[s.in]); } else { totPips = key.fee; lpPips = key.fee * (nib[s.in] ? 1 - 1 / nib[s.in] : 1); }
    const vol = amt * uIn, lpUsd = (amt * lpPips / 1e6) * uIn;
    feeTotUsd += (amt * totPips / 1e6) * uIn; protoUsd += (amt * (totPips - lpPips) / 1e6) * uIn;
    feeVals.set(totPips, (feeVals.get(totPips) || 0) + vol);
    // the counterfactual: $1,000 at ±r around this swap's price → liquidity L_you; its share of this swap's LP fee
    const u1 = usdPerRaw(1, sw, e), Lev = Number(s.liquidity);
    const Lyou = isNum(u1) && isNum(rForCf) ? TICKET / (u1 * 2 * sw * (1 - Math.exp(-rForCf / 2))) : null;
    const share = isNum(Lyou) ? Lyou / (Lev + Lyou) : null;
    const e0 = days.get(d) || { fees: 0, vol: 0, swaps: 0, cf: 0, txs: new Set() };
    e0.fees += lpUsd; e0.vol += vol; e0.swaps++; e0.txs.add(s.tx); if (isNum(share)) e0.cf += lpUsd * share;
    days.set(d, e0);
    s.vol = vol; s.lpUsd = lpUsd; s.d = d;
  }
  for (const x of extras) {
    const d = dayOf(X, x.block); if (d == null) continue;
    const st0 = st.get(d), sw = st0 ? Number(st0.sqrtPriceX96) / Q96 : sp, e = ethOn(d);
    let u = 0;
    for (const side of [0, 1]) { const amt = Number(x.paid[side]); if (!(amt > 0)) continue; const k1 = usdPerRaw(side, sw, e); const keep = v4 ? 1 : (nib[side] ? 1 - 1 / nib[side] : 1); if (isNum(k1)) u += amt * k1 * keep; }
    const e0 = days.get(d) || { fees: 0, vol: 0, swaps: 0, cf: 0, txs: new Set() }; e0.fees += u; e0.extra = (e0.extra || 0) + u; days.set(d, e0);
  }
  const dKeys = [...days.keys()].sort((a, b) => a - b);
  // σ from the pool's own price path at the last swap of each hour (hours with no swap carry the price forward)
  const sigmaPath = (stepH) => {
    const t0h = Math.floor((TODAY - NDAYS * DAY) / 3600e3), t1h = Math.floor(TODAY / 3600e3), lastOf = new Map();
    for (const s of swaps) { const tt = s.blockTs ?? null; if (tt == null) continue; lastOf.set(Math.floor(tt / (stepH * 3600)), Number(s.sqrtPriceX96)); }
    let prev = null, s2h = 0, n = 0;
    for (let h = Math.floor((t0h) / stepH); h < Math.floor(t1h / stepH); h++) { const v = lastOf.get(h) ?? prev; if (v != null && prev != null) { const r = 2 * Math.log(v / prev); s2h += r * r; n++; } if (v != null) prev = v; }
    return n > 24 / stepH ? Math.sqrt(s2h / ((n * stepH) / 24)) : null;
  };
  const lpTot = sum(dKeys.map((d) => days.get(d).fees)), volTot = sum(dKeys.map((d) => days.get(d).vol)), cfTot = sum(dKeys.map((d) => days.get(d).cf)), exTot = sum(dKeys.map((d) => days.get(d).extra || 0));
  let startMs = TODAY - NDAYS * DAY;
  if (isNum(created) && created > from) { const ct = await X.blockTs(created); if (isNum(ct)) startMs = ct * 1000; }
  const span = (X.headTs * 1000 - startMs) / DAY;
  if (startMs > TODAY - NDAYS * DAY) say(`young pool: created ${new Date(startMs).toISOString().slice(0, 16)} UTC, ${r2(span, 1)} days of the window`);
  say(`fees (own maths, ${NDAYS} d): LP ${usd(lpTot)} (${usd(lpTot / span)}/d) of which ${v4 ? 'donations' : 'flash'} ${usd(exTot)} · all swap fees ${usd(feeTotUsd)} · protocol ${usd(protoUsd)} (${pc(feeTotUsd > 0 ? protoUsd / feeTotUsd : null, 1)}) · volume ${usd(volTot)} (${usd(volTot / span)}/d) · LP fee ÷ volume ${pc(volTot > 0 ? (lpTot - exTot) / volTot : null, 3)} · unpriced swaps ${unpriced}`);
  const fv = [...feeVals].sort((a, b) => b[1] - a[1]);
  say(`swap fee field (pips, total incl. protocol): ${fv.slice(0, 6).map(([f, vol]) => `${f} (${(f / 1e4).toFixed(4)}%) ${pc(vol / Math.max(1e-9, volTot), 1)} of volume`).join(' · ')}${fv.length > 6 ? ` · +${fv.length - 6} more values` : ''}`);

  // ---- per day: exact vs the counters method (chain) vs the scanner's stored rows ----
  say('day   | swaps | exact LP fees | volume   | counters (chain) ÷ exact | L end÷start | scanner rows ÷ exact');
  const cmpC = [], cmpS = [];
  for (const [tday] of B) {
    if (tday >= TODAY) continue;
    const e0 = days.get(tday), c = cDay.get(tday), sR = t.sDays?.get(tday);
    const ex = e0 ? e0.fees : (st.get(tday) && st.get(tday + DAY) ? 0 : null);
    const rc = isNum(c?.usd) && ex > 0 ? c.usd / ex : null, rs = isNum(sR?.usd) && ex > 0 ? sR.usd / ex : null;
    if (isNum(c?.usd) && isNum(ex)) cmpC.push([c.usd, ex]);
    if (isNum(sR?.usd) && isNum(ex)) cmpS.push([sR.usd, ex]);
    say(`${day(tday)} | ${String(e0?.swaps ?? 0).padStart(5)} | ${usd(ex).padStart(9)} | ${usd(e0?.vol).padStart(8)} | ${usd(c?.usd).padStart(8)} ×${r2(rc).padStart(6)} | ${r2(c?.Lratio).padStart(6)} | ${usd(sR?.usd).padStart(8)} ×${r2(rs)}`);
  }
  const tot = (a, i) => sum(a.map((x) => x[i]));
  const holes = B.filter(([tday]) => tday < TODAY && (cDay.get(tday)?.usd ?? 0) > 5 && !(days.get(tday)?.swaps > 0)).length;
  say(`log completeness: ${holes ? `${holes} days whose fee counters moved with NO swap read: the swap logs are INCOMPLETE` : 'every day the counters moved has swaps'}`);
  say(`counters method over the window: chain reads ${usd(tot(cmpC, 0))} vs exact ${usd(tot(cmpC, 1))} (× ${r2(tot(cmpC, 1) > 0 ? tot(cmpC, 0) / tot(cmpC, 1) : null)}, ${cmpC.length} days); median day ratio ${r2(median(cmpC.filter((x) => x[1] > 0).map((x) => x[0] / x[1])))}; days off by > 25%: ${cmpC.filter((x) => x[1] > 0 && Math.abs(x[0] / x[1] - 1) > 0.25).length}`);
  if (cmpS.length) say(`scanner's stored rows over the window: ${usd(tot(cmpS, 0))} vs exact ${usd(tot(cmpS, 1))} (× ${r2(tot(cmpS, 1) > 0 ? tot(cmpS, 0) / tot(cmpS, 1) : null)}, ${cmpS.length} days)`);

  // ---- spike days ----
  const dayFees = dKeys.map((d) => days.get(d).fees).sort((a, b) => b - a);
  const top3 = sum(dayFees.slice(0, 3));
  say(`days: ${dKeys.length} with fees; busiest ${usd(dayFees[0])}, median ${usd(median(dayFees))}, max ÷ median ${r2(dayFees[0] / Math.max(1e-9, median(dayFees)), 1)}; the top 3 days carry ${pc(lpTot > 0 ? top3 / lpTot : null, 0)} of the window's LP fees`);

  // ---- volume quality: senders from the transactions (counts and shares only) ----
  const hashes = [...new Set(swaps.map((s) => s.tx))];
  const txInfo = new Map();
  for (let i = 0; i < hashes.length; i += 50) {
    const chunk = hashes.slice(i, i + 50);
    const r = await X.rpc.batch(chunk.map((h) => ({ method: 'eth_getTransactionByHash', params: [h] })));
    chunk.forEach((h, j) => { const x = r[j]; if (x && typeof x.from === 'string') txInfo.set(h, { from: lower(x.from), to: lower(x.to) }); });
  }
  const bySender = new Map(), byTx = new Map();
  let routedVol = 0, known = 0;
  for (const s of swaps) {
    if (!isNum(s.vol)) continue;
    const ti = txInfo.get(s.tx); if (!ti) continue;
    known += s.vol;
    if (routerName(t.chain, ti.to)) routedVol += s.vol;
    const e0 = bySender.get(ti.from) || { vol: 0, n: 0, fees: 0, dayBuy: new Map(), daySell: new Map() };
    e0.vol += s.vol; e0.n++; e0.fees += s.lpUsd;
    const m = s.in === 0 ? e0.dayBuy : e0.daySell; m.set(s.d, (m.get(s.d) || 0) + s.vol);
    bySender.set(ti.from, e0);
    const tx = byTx.get(s.tx) || { dirs: new Set(), vol: 0 }; tx.dirs.add(s.in); tx.vol += s.vol; byTx.set(s.tx, tx);
  }
  const senders = [...bySender.values()].sort((a, b) => b.vol - a.vol);
  let rt = 0; for (const x of senders) for (const [d, b] of x.dayBuy) { const sv = x.daySell.get(d) || 0; rt += 2 * Math.min(b, sv); }
  const bothWays = sum([...byTx.values()].filter((x) => x.dirs.size > 1).map((x) => x.vol));
  const feeTop1 = senders.length ? [...senders].sort((a, b) => b.fees - a.fees)[0].fees : null;
  say(`flow: txs ${hashes.length} (senders read for ${txInfo.size}); distinct senders ${senders.length}; top sender ${pc(known > 0 && senders[0] ? senders[0].vol / known : null, 0)} of volume (${pc(lpTot > 0 && isNum(feeTop1) ? feeTop1 / (lpTot - exTot) : null, 0)} of LP fees), top 5 ${pc(known > 0 ? sum(senders.slice(0, 5).map((x) => x.vol)) / known : null, 0)}; senders with 20+ swaps carry ${pc(known > 0 ? sum(senders.filter((x) => x.n >= 20).map((x) => x.vol)) / known : null, 0)}; sent to a known router ${pc(known > 0 ? routedVol / known : null, 0)}; same-sender same-day round trips ${pc(known > 0 ? rt / known : null, 0)}; both-way transactions ${pc(known > 0 ? bothWays / known : null, 0)}; distinct txs a day (the scanner's "traders") median ${median(dKeys.map((d) => days.get(d).txs.size))}`);

  // ---- liquidity: every position from the pool's history; value in range and TVL now ----
  const pos = new Map();
  let liqOk = true;
  if (v4) {
    let mlFrom = created;
    if (mlFrom == null) {
      try { const j = await getJson(`https://api.geckoterminal.com/api/v2/networks/${CH.gecko}/pools/${id}`, { headers: { accept: 'application/json' } }, 20000); const at = Date.parse(j?.data?.attributes?.pool_created_at || ''); if (isNum(at)) { const b = blockAtTime(CH, at / 1000 - 86400); mlFrom = b ?? (await firstBlockAt(X.blockTs, at / 1000 - 86400, { guess: X.head - Math.round((X.headTs - at / 1000) / CH.secPerBlock), spb: CH.secPerBlock, head: X.head })); say(`creation (GeckoTerminal): ${new Date(at).toISOString().slice(0, 16)} UTC → liquidity history read from block ${mlFrom}`); } } catch (e) { say(`creation (GeckoTerminal): ${cat(e)}`); }
      await pause(2500);
    }
    const ml = await getLogsAll(CH, C.v4PoolManager, TOPICS.modifyLiquidity, id, mlFrom ?? C.v4PoolManagerBlock, X.head, { rpcMaxSpan: CH.id === 'ethereum' ? 600_000 : 25_000_000 });
    if (!ml) liqOk = false;
    const bySnd = new Map();
    for (const l of ml || []) { const m = decodeModifyLiquidity({ ...l, topics: l.topics.filter(Boolean) }); if (!m) continue; const k2 = `${m.tickLower}:${m.tickUpper}`; pos.set(k2, (pos.get(k2) || 0n) + m.liquidityDelta); if (m.liquidityDelta > 0n) bySnd.set(lower(m.sender), (bySnd.get(lower(m.sender)) || 0) + 1); }
    if (ml) say(`liquidity adds: ${sum([...bySnd.values()])} from ${bySnd.size} distinct callers; through the Uniswap PositionManager ${bySnd.get(lower(C.v4PositionManager)) ?? 0}; through the hook itself ${key.hooks && !/^0x0{40}$/i.test(key.hooks) ? bySnd.get(lower(key.hooks)) ?? 0 : '—'}`);
  } else {
    const mi = await getLogsAll(CH, id, T.mint, null, created, X.head, { rpcMaxSpan: 0 }), bu = await getLogsAll(CH, id, T.burn, null, created, X.head, { rpcMaxSpan: 0 });
    if (!mi || !bu) liqOk = false;
    for (const l of mi || []) { const d = decodeWords(l.data); const k2 = `${Number(signed(BigInt(l.topics[2])))}:${Number(signed(BigInt(l.topics[3])))}`; pos.set(k2, (pos.get(k2) || 0n) + d[1]); }
    for (const l of bu || []) { const d = decodeWords(l.data); const k2 = `${Number(signed(BigInt(l.topics[2])))}:${Number(signed(BigInt(l.topics[3])))}`; pos.set(k2, (pos.get(k2) || 0n) - d[0]); }
  }
  const tick = sNow.tick, u1Now = usdPerRaw(1, sp, ethNow);
  const live2 = [...pos].filter(([, L]) => L > 0n).map(([k2, L]) => { const [a, b] = k2.split(':').map(Number); return { a, b, L: Number(L) }; });
  if (!live2.length) liqOk = false;
  const activeSum = live2.filter((x) => x.a <= tick && tick < x.b).reduce((s, x) => s + x.L, 0);
  // the same from the pool's tick map now (StateView / pool ticks: the scanner's reading method, this script's band maths)
  let segs = null;
  try { const m = (await readMaps(X.mc, [{ v: t.v, id, tickSpacing: key.tickSpacing, tick, liquidity: sNow.L }], { stateView: C.v4StateView }))[0]; if (m && Array.isArray(m.segments)) segs = m.segments.map((x) => ({ a: x.lo, b: x.hi, L: Number(x.L) })).filter((x) => x.L > 0); } catch { /* unread */ }
  if ((!liqOk || !live2.length) && segs) { live2.splice(0, live2.length, ...segs); liqOk = true; say('liquidity: from the tick map (the history was unread)'); }
  const bandOf = (list, r) => { const tk = Math.max(1, Math.round(r / Math.log(1.0001))); return sum(list.map((x) => valueRaw(x.L, Math.max(x.a, tick - tk), Math.min(x.b, tick + tk), sp))) * u1Now; };
  const band = (r) => (liqOk && live2.length ? bandOf(live2, r) : null);
  if (segs) say(`tick map now: in ±9% ${usd(bandOf(segs, 0.09))}, TVL ${usd(sum(segs.map((x) => valueRaw(x.L, x.a, x.b, sp))) * u1Now)}`);
  const tvlPos = liqOk ? sum(live2.map((x) => valueRaw(x.L, x.a, x.b, sp))) * u1Now : null;
  let tvlBal = null;
  if (!v4) {
    const a = await X.mc([key.t0, key.t1].map((tk) => ({ target: tk, data: encodeCall('balanceOf(address)', [{ t: 'address', v: id }]) })));
    const b0 = readUint(a[0]), b1 = readUint(a[1]);
    if (b0 != null && b1 != null) tvlBal = Number(b0) * usdPerRaw(0, sp, ethNow) + Number(b1) * usdPerRaw(1, sp, ethNow);
  }
  say(`liquidity: ${liqOk ? 'history read' : 'history UNREAD'}; ${live2.length} live ranges; active L from the history ÷ the pool's own ${r2(sNow.L ? activeSum / Number(sNow.L) : null, 3)}; TVL from positions ${usd(tvlPos)}${v4 ? '' : ` · balances ${usd(tvlBal)}`}; in ±9% ${usd(band(0.09))}; in ±r ${usd(isNum(rUse) ? band(rUse) : null)} (r ±${pc(rUse, 0)} from this σ) · in the scanner's ±${pc(rS, 0)} ${usd(isNum(rS) ? band(rS) : null)}`);

  // ---- outside sources ----
  const net = CH.gecko;
  let gtVol = null, gtDays = 0, gtRes = null, gtVol24 = null, dsLiq = null, dsVol24 = null;
  try { const j = await getJson(`https://api.geckoterminal.com/api/v2/networks/${net}/pools/${id}`, { headers: { accept: 'application/json' } }, 20000); const a = j?.data?.attributes; gtRes = Number(a?.reserve_in_usd) || null; gtVol24 = Number(a?.volume_usd?.h24) || null; } catch (e) { say(`GeckoTerminal pool: ${cat(e)}`); }
  await pause(2500);
  try { const g = parseOhlcv(await getJson(gtUrl(net, id, NDAYS + 2), { headers: { accept: 'application/json' } }, 20000)); if (g) { const ds = [...g.days].filter(([d]) => d >= TODAY - NDAYS * DAY && d < TODAY); gtDays = ds.length; gtVol = sum(ds.map(([, x]) => x[0])); } } catch (e) { say(`GeckoTerminal candles: ${cat(e)}`); }
  await pause(2500);
  try { const j = await getJson(`https://api.dexscreener.com/latest/dex/pairs/${CH.dexscreener}/${id}`, {}, 20000); const pr = (j?.pairs || [])[0]; dsLiq = Number(pr?.liquidity?.usd) || null; dsVol24 = Number(pr?.volume?.h24) || null; } catch (e) { say(`DexScreener: ${cat(e)}`); }
  const ownFull = sum([...days].filter(([d]) => d < TODAY).map(([, x]) => x.vol));
  say(`outside: GeckoTerminal ${gtDays} day candles, volume ${usd(gtVol)} (own ${usd(ownFull)} on full days: × ${r2(gtVol > 0 ? ownFull / gtVol : null)}), reserve ${usd(gtRes)}, 24 h volume ${usd(gtVol24)} · DexScreener liquidity ${usd(dsLiq)}, 24 h volume ${usd(dsVol24)}`);

  // ---- market σ (DefiLlama token ÷ ETH, daily) ----
  let sigmaMkt = null;
  const other = ethIdx === 0 ? key.t1 : ethIdx === 1 ? key.t0 : null;
  if (other) {
    try {
      const start = Math.floor((TODAY - (NDAYS + 1) * DAY) / 1000);
      const j = await getJson(`https://coins.llama.fi/chart/${CH.llama}:${lower(other)},coingecko:ethereum?start=${start}&span=${NDAYS + 2}&period=1d&searchWidth=600`, {}, 30000);
      const a = j?.coins?.[`${CH.llama}:${lower(other)}`]?.prices || [], b = j?.coins?.['coingecko:ethereum']?.prices || [];
      const m = new Map(b.map((q) => [Math.round(q.timestamp / 86400), q.price]));
      const ratio = a.map((q) => [q.timestamp, m.get(Math.round(q.timestamp / 86400)) ? q.price / m.get(Math.round(q.timestamp / 86400)) : null]).filter((x) => x[1] > 0);
      let s3 = 0, d3 = 0, n3 = 0; for (let i = 1; i < ratio.length; i++) { const r = Math.log(ratio[i][1] / ratio[i - 1][1]), dt = (ratio[i][0] - ratio[i - 1][0]) / 86400; if (dt > 0) { s3 += r * r; d3 += dt; n3++; } }
      sigmaMkt = n3 >= 5 ? Math.sqrt(s3 / d3) : null;
      const mNow = a.length ? a[a.length - 1].price : null, poolNow = usdPerRaw(ethIdx === 0 ? 1 : 0, sp, ethNow) * 10 ** dec[ethIdx === 0 ? 1 : 0];
      say(`market: token price ${usd(mNow)} vs the pool's ${usd(poolNow)} (× ${r2(mNow > 0 ? poolNow / mNow : null, 3)}); σ token÷ETH from DefiLlama ${pc(sigmaMkt, 2)}/d (${n3} returns) · from the pool's daily closes ${pc(sigmaPool, 2)}/d (${nret} returns)`);
    } catch (e) { say(`market: ${cat(e)}`); }
  }

  // ---- the economics on these inputs (lib/economics.mjs formulas) ----
  const tier = v4 ? (pf[0] + pf[1]) / 2e6 + sNow.lpFee / 1e6 : key.fee / 1e6;
  // the scanner's re-centre route (live.json routeTier: the pair's cheapest liquid pool, else its own tier; a pass
  // before the APR fixes has none, and its own tier stands)
  const routeS = isNum(t.s?.routeTier) ? t.s.routeTier : null;
  const sig = sigmaPool ?? sigmaMkt, r = suggestRange(sig, holdDays);
  const gasUsd = (() => { const w = t.s?.w?.['30d']; const N = isNum(w?.rerangeDays) && w.rerangeDays > 0 ? 365 / w.rerangeDays : null; return isNum(w?.gas) && N ? (w.gas * TICKET) / N : isNum(X.gasPrice) && isNum(ethNow) ? (X.gasPrice * 630000 / 1e18) * ethNow : null; })();
  const econ = (F, V, sg, rr) => {
    if (![F, V, sg, rr].every(isNum)) return null;
    const feeApr = (365 * F) / (V + TICKET), lvr = lvrApr(sg, rr), N = rerangesPerYear(sg, rr);
    const swapsC = N * swapCostPerRerange(tier, routeS), swapsOwn = N * 0.5 * (tier + 0.0005), gas = isNum(gasUsd) ? (N * gasUsd) / TICKET : 0;
    return { feeApr, lvr, N, swapsC, swapsOwn, gas, net: feeApr - lvr - swapsC - gas, netOwn: feeApr - lvr - swapsOwn - gas };
  };
  const Fday = lpTot / span, Vr = isNum(r) ? band(r) : null;
  const E = econ(Fday, Vr, sig, r);
  const cfApr = isNum(rForCf) ? (cfTot / span) * 365 / TICKET : null;
  const lvrCf = isNum(rForCf) && isNum(sig) ? lvrApr(sig, rForCf) : null, Ncf = isNum(rForCf) && isNum(sig) ? rerangesPerYear(sig, rForCf) : null;
  const netCf = [cfApr, lvrCf, Ncf].every(isNum) ? cfApr - lvrCf - Ncf * swapCostPerRerange(tier, routeS) - (isNum(gasUsd) ? (Ncf * gasUsd) / TICKET : 0) : null;
  // without the top 3 days
  const Fx3 = (lpTot - top3) / Math.max(1, span - 3), Ex3 = econ(Fx3, Vr, sig, r);
  say(`economics (σ ${pc(sig, 2)}/d, hold ${holdDays} d → r ±${pc(r, 0)}, concentration ${r2(isNum(r) ? concentration(r) : null, 1)}×, gas ${usd(gasUsd)}/re-range): F ${usd(Fday)}/d over V ${usd(Vr)} → fee APR ${pc(E?.feeApr, 0)} · LVR ${pc(E?.lvr, 0)} · re-ranges ${r2(E?.N, 1)}/yr · swaps ${pc(E?.swapsC, 1)} (the scanner's route: ${isNum(routeS) ? `${pc(routeS, 3)} tier` : 'its own tier'}) / ${pc(E?.swapsOwn, 1)} (this pool's own fee) · gas ${pc(E?.gas, 2)} · NET ${pc(E?.net, 0)} (${usd(isNum(E?.net) ? E.net * TICKET / 365 : null)}/d) · with the own-fee swaps ${pc(E?.netOwn, 0)}`);
  say(`counterfactual $1,000 re-centred at ±${pc(rForCf, 0)} earning each swap's LP fee × L_you÷(L_swap+L_you): fee APR ${pc(cfApr, 0)} (${usd(cfTot / span)}/d) → net ${pc(netCf, 0)}; without the top 3 days: fee APR ${pc(Ex3?.feeApr, 0)}, net ${pc(Ex3?.net, 0)}`);
  const sH = sigmaPath(1), s4 = sigmaPath(4), s24 = sigmaPath(24);
  const lvrH = isNum(sH) && isNum(r) ? lvrApr(sH, r) : null;
  say(`σ by sampling (the pool's own swap prices): hourly ${pc(sH, 2)}/d · 4-hourly ${pc(s4, 2)}/d · daily ${pc(s24, 2)}/d → LVR at ±${pc(r, 0)}: ${pc(isNum(sig) && isNum(r) ? lvrApr(sig, r) : null, 0)} (daily closes) vs ${pc(lvrH, 0)} (hourly); net with the hourly σ at the same range ${pc(isNum(E?.feeApr) && isNum(lvrH) ? E.feeApr - lvrH - E.swapsC - E.gas : null, 0)}`);
  const w30 = t.s?.w?.['30d'];
  summary.push({ label: t.label, s: w30 ? { tier: t.s.feeTier, sigma: w30.sigma, r: w30.range, V: w30.inRangeUsd, F: isNum(w30.lpFeesUsd) && w30.days > 0 ? w30.lpFeesUsd / w30.days : null, vol: isNum(w30.volUsd) && w30.days > 0 ? w30.volUsd / w30.days : null, feeApr: w30.feeApr, lvr: w30.lvr, net: w30.net, tvl: t.s.tvlUsd ?? t.s.mapUsd, gem: w30.gem?.total } : null,
    i: { tier, keyFee: key.fee, hook: v4 ? (/^0x0{40}$/i.test(key.hooks) ? 'none' : hookFlags(key.hooks).join('+') || 'no bits') : 'v3', sigma: sig, r, V: Vr, F: Fday, vol: volTot / span, feeApr: E?.feeApr, lvr: E?.lvr, net: E?.net, netOwn: E?.netOwn, cf: cfApr, netCf, tvl: v4 ? tvlPos : tvlBal, gtVol: gtVol > 0 ? gtVol / Math.max(1, gtDays) : null, top3: lpTot > 0 ? top3 / lpTot : null, senders: senders.length, top1: known > 0 && senders[0] ? senders[0].vol / known : null } });
  // for a pool absent from the pass (section F makes its record from these): its tokens' USD at this price, gas, the week's
  // distinct senders and the day's markouts' inputs
  const b7 = X.bound.get(TODAY - 7 * DAY), s7 = new Set();
  for (const s0 of swaps) if (s0.block >= b7) { const ti = txInfo.get(s0.tx); if (ti) s7.add(ti.from); }
  try { await fixCheck({ t, X, CH, C, id, v4, key, dec, sNow, pf, nib, swaps, extras, band, tsOfBlock, ind: { sigmaPool, sigmaMkt, F: Fday, usd: [0, 1].map((i) => usdPerRaw(i, sp, ethNow) * 10 ** dec[i]), gasUsd, traders7d: s7.size } }); } catch (e) { say(`F: ${cat(e)}`); }
}

printSummary();
finish(0);
function printSummary() {
say(`\nlog sources: ${[...logSrc].map(([k, n]) => `${k} ${n}`).join(', ')}`);
if (fsum.length) {
  say('\n=== F summary (the fixes of 15 Dec 2026 run here on each pool\'s data; 30 d unless named; live = the pinned scanner\'s pass) ===');
  say('pool | σ 30d live / old code / new (basis) / daily closes (I) | LP fees/d live / old / new / I | 7d LP fees/d old / new | net 30d live / old / new | gem 24h live / old / new | 24h counters÷replay, check new');
  for (const x of fsum) say(x);
}
say('\n=== summary (30 d; S = scanner, I = independent) ===');
say('pool | tier S/I | σ S/I | r S/I | in range S/I | LP fees/d S/I | vol/d S/I/GT | TVL S/I | fee APR S/I/cf | LVR S/I | net S/I/cf | gem | top3 days | senders, top1');
for (const x of summary) {
  const s = x.s || {}, i = x.i;
  say(`${x.label} | ${pc(s.tier, 3)}/${pc(i.tier, 3)} | ${pc(s.sigma, 2)}/${pc(i.sigma, 2)} | ${pc(s.r, 0)}/${pc(i.r, 0)} | ${usd(s.V)}/${usd(i.V)} | ${usd(s.F)}/${usd(i.F)} | ${usd(s.vol)}/${usd(i.vol)}/${usd(i.gtVol)} | ${usd(s.tvl)}/${usd(i.tvl)} | ${pc(s.feeApr, 0)}/${pc(i.feeApr, 0)}/${pc(i.cf, 0)} | ${pc(s.lvr, 0)}/${pc(i.lvr, 0)} | ${pc(s.net, 0)}/${pc(i.net, 0)}/${pc(i.netCf, 0)} | ${s.gem ?? '—'} | ${pc(i.top3, 0)} | ${i.senders}, ${pc(i.top1, 0)}`);
}
}
