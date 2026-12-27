// The collector's steps, each resumable: what is on disk is never asked again.
//   meta    who each traded pool is (factory, coins, fee, spacing, hooks) and each coin's symbol and decimals
//   pick    which pools to follow hour by hour: every one that met the sample rule at any time (samples.mjs)
//   state   hourly: price, liquidity, both fee counters, protocol fee, base fee, L1 fee
//   daily   once a day: what each v3 pool holds, each coin's supply; and how old each pool and coin was
//   farm    hourly: PancakeSwap's CAKE farms on Base (farm.mjs)
//   gas     hourly base fee and the median tip
//   llama   hourly market prices of the followed coins (an independent source)
import fs from 'node:fs';
import path from 'node:path';
import { selector } from '../../lib/keccak.mjs';
import { decodeWords, toAddress, signed, encodeCall } from '../../lib/abi.mjs';
import { ETHEREUM, BASE, PANCAKE_V3, poolKeysCall, readPoolKey, readV3Slot0, readV4Slot0, readUint, v4Slot0Call, ZERO } from '../../lib/pools.mjs';
import { feeGrowthCalls, readFeeGrowth } from '../../lib/maps.mjs';
import { MULTICALL3 } from '../../lib/multicall.mjs';
import { writeGz, readGz, SAMPLE } from './discover.mjs';
import { KNOWN } from './coins.mjs';
import { NODE, ask, rpc, multicall, mapLimit, hx, paceLine } from './net.mjs';
import { DAY, HOUR, PILOT, WARMUP_DAYS, isoH, assertOpen } from './period.mjs';
import { followed, usdHints, btcHint } from './samples.mjs';
import { AERO, isAero, aeroCalls, aeroCount, readAero, aeroPoolCall, gaugeCall } from './aero.mjs';

export const CH = { ethereum: ETHEREUM, base: BASE };
const only = process.argv.indexOf('--chain'), CHAINS = ['ethereum', 'base'].filter((c) => only < 0 || process.argv[only + 1] === c);
const SEL = Object.fromEntries(['factory()', 'token0()', 'token1()', 'fee()', 'tickSpacing()', 'liquidity()', 'symbol()', 'decimals()', 'totalSupply()'].map((s) => [s, selector(s)]));
const addr = (r) => { const w = readUint(r); return w == null ? null : toAddress(w); };
const num = (r) => { const w = readUint(r); return w == null ? null : Number(w); };
// coins the farms pay in: always priced (PancakeSwap's CAKE, Aerodrome's AERO)
export const FARM_COINS = ['0x3055913c90fcc1a6ce9a358911721eeb942013a1', '0x940181a94a35a4569e4529a3cdfb74e38fd98631'];
const jread = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const jwrite = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };

export const followFile = (dir, chain, tag) => path.join(dir, `follow-${chain}${tag ? '-' + tag : ''}.json`);
export const loadSamples = (dir, chain, from = -Infinity, to = Infinity) => fs.readdirSync(path.join(dir, 'discover', chain)).filter((x) => x.endsWith('.json.gz') && parseInt(x, 10) >= from && parseInt(x, 10) < to).map((x) => readGz(path.join(dir, 'discover', chain, x))).sort((a, b) => a.t - b.t);

// symbol(): a string or, on old coins, bytes32. Printable characters only.
export function readSymbol(r) {
  if (!r?.ok) return null;
  const h = r.data.slice(2), b = Buffer.from(h, 'hex');
  let s = null;
  if (b.length >= 96) { const n = Number(BigInt('0x' + h.slice(64, 128))); if (n <= 64) s = b.subarray(64, 64 + n).toString('utf8'); } else if (b.length === 32) s = b.toString('utf8');
  return s == null ? null : s.replace(/[^\x21-\x7e]/g, '').slice(0, 16) || '?';
}

async function meta({ dir, window = [], chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const C = CH[chain], f = path.join(dir, `meta-${chain}.json`), M = jread(f, { pools: {}, tokens: {} });
    const samples = loadSamples(dir, chain, ...window), seen = new Map();
    for (const s of samples) for (const [id, r] of Object.entries(s.pools)) { const x = seen.get(id) || { n: 0, v: r.v, last: null }; x.n++; x.last = s; seen.set(id, x); }
    const want = [...seen].filter(([id, x]) => x.n >= 3 && !M.pools[id]);
    const by = new Map(); // asked at the last sample that saw them, a few blocks for the whole list
    for (const [id, x] of want) { const k = x.last.t - (x.last.t % (5 * DAY)) + 5 * DAY; const s = samples.filter((q) => q.t <= k).at(-1); if (!by.has(s.t)) by.set(s.t, { s, ids: [] }); by.get(s.t).ids.push([id, x.v]); }
    for (const { s, ids } of by.values()) {
      const calls = ids.flatMap(([id, v]) => (v === 4 ? [poolKeysCall(C.v4PositionManager, id)] : ['factory()', 'token0()', 'token1()', 'fee()', 'tickSpacing()'].map((x) => ({ target: id, data: SEL[x] }))));
      const a = await multicall(chain, calls, s.block, { at: s.t });
      let k = 0; const check = [];
      for (const [id, v] of ids) {
        if (v === 4) {
          const r = a[k++]; if (!r) continue;
          const key = readPoolKey(r, id);
          M.pools[id] = key ? { v: 4, dex: 'uniswap', t0: key.currency0, t1: key.currency1, fee: key.fee, spacing: key.tickSpacing, hooks: key.hooks } : { v: 4, none: 'key unknown' };
          continue;
        }
        const [fa, t0, t1, fee, sp] = a.slice(k, k + 5); k += 5;
        if (!fa) continue;
        const F = addr(fa), dex = F === C.v3Factory ? 'uniswap' : F === PANCAKE_V3.factory ? 'pancakeswap' : chain === 'base' && AERO.factories.includes(F) ? 'aerodrome' : null;
        if (!dex) { M.pools[id] = { v: 3, none: 'other factory' }; continue; }
        const p = { v: 3, dex, t0: addr(t0), t1: addr(t1), fee: num(fee), spacing: num(sp), hooks: ZERO, ...(dex === 'aerodrome' ? { factory: F } : {}) };
        check.push([id, p]);
      }
      const g = await multicall(chain, check.map(([, p]) => (isAero(p) ? aeroPoolCall(p.factory, p) : { target: p.dex === 'uniswap' ? C.v3Factory : PANCAKE_V3.factory, data: encodeCall('getPool(address,address,uint24)', [{ t: 'address', v: p.t0 }, { t: 'address', v: p.t1 }, { t: 'uint', v: p.fee }]) })), s.block, { at: s.t });
      const ga = check.filter(([, p]) => isAero(p)), gg = await multicall(chain, ga.map(([id]) => gaugeCall(id)), s.block, { at: s.t }); ga.forEach(([, p], i) => { const a = addr(gg[i]); p.gauge = a && a !== ZERO ? a : null; }); // only a gauge the Voter knows
      check.forEach(([id, p], i) => { if (g[i]) M.pools[id] = addr(g[i]) === id ? p : { v: 3, none: 'not the factory\'s own pool' }; });
      jwrite(f, M); log(`${chain}: ${Object.keys(M.pools).length} pools known`);
    }
    const last = samples.at(-1);
    // a gauge can be made after its pool was first seen: pools without one that traded in this span are asked again
    const bare = [...seen.keys()].filter((id) => isAero(M.pools[id] || {}) && !M.pools[id].gauge); if (bare.length) { const gg = await multicall(chain, bare.map(gaugeCall), last.block, { at: last.t }); let n = 0; bare.forEach((id, i) => { const a = addr(gg[i]); if (a && a !== ZERO) { M.pools[id].gauge = a; n++; } }); if (n) log(`${chain}: ${n} pools have a gauge now that had none`); }
    const toks = [...new Set(Object.values(M.pools).filter((p) => p.t0).flatMap((p) => [p.t0, p.t1]))].filter((t) => t !== ZERO && !M.tokens[t]);
    const ta = await multicall(chain, toks.flatMap((t) => [{ target: t, data: SEL['symbol()'] }, { target: t, data: SEL['decimals()'] }]), last.block, { at: last.t });
    toks.forEach((t, i) => { if (ta[2 * i] && ta[2 * i + 1]) M.tokens[t] = { sym: readSymbol(ta[2 * i]), d: num(ta[2 * i + 1]) }; });
    M.tokens[ZERO] = { sym: 'ETH', d: 18 };
    for (const [a, k] of Object.entries(KNOWN[chain])) { const t = M.tokens[a]; if (t && (t.d !== k.d || String(t.sym).toLowerCase().replace('₮', 't') !== k.sym.toLowerCase())) log(`${chain}: known coin check: ${k.sym} reads ${t.sym} ${t.d}`); }
    jwrite(f, M);
    const why = {}; for (const p of Object.values(M.pools)) { const w = p.none || (p.hooks !== ZERO ? 'hook' : 'ok'); why[w] = (why[w] || 0) + 1; }
    log(`${chain}: ${JSON.stringify(why)}; ${Object.keys(M.tokens).length} coins`);
  }
}

// tag: a month's own list: the pools that met the rule from 30 days before it to its end
async function pick({ dir, from, to, window = [], tag = null, chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const M = jread(path.join(dir, `meta-${chain}.json`)), samples = loadSamples(dir, chain, ...window);
    const r = followed(chain, samples, M, { from, to, keepFrom: tag ? from : -Infinity });
    jwrite(followFile(dir, chain, tag), r);
    log(`${chain}: ${r.pools.length} pools to follow; left out ${JSON.stringify(r.left)}`);
  }
}

// ---- hourly state -----------------------------------------------------------------------------------------------
const TS = { target: MULTICALL3, data: selector('getCurrentBlockTimestamp()') };
const L1FEE = { target: '0x420000000000000000000000000000000000000f', data: encodeCall('getL1FeeUpperBound(uint256)', [{ t: 'uint', v: 700n }]) }; // Base: the L1 part of a transaction of about 700 bytes
export const stateCalls = (chain, pools) => [TS, ...(chain === 'base' ? [L1FEE] : []), ...pools.flatMap((p) => (isAero(p) ? aeroCalls(p) : p.v === 3
  ? [{ target: p.id, data: selector('slot0()') }, { target: p.id, data: SEL['liquidity()'] }, ...feeGrowthCalls(p)]
  : [v4Slot0Call(CH[chain].v4StateView, p.id), { target: CH[chain].v4StateView, data: encodeCall('getLiquidity(bytes32)', [{ t: 'bytes32', v: p.id }]) }, ...feeGrowthCalls(p, CH[chain].v4StateView)]))];
// → { ts, l1, rows: { id: [sqrtPriceX96 hex, tick, L hex, fg0 hex, fg1 hex, protocol setting, lpFee|null] | 0 (no such pool yet) | null (not read) } }
export function readState(chain, pools, a) {
  const ts = num(a[0]); if (ts == null) return null;
  let k = chain === 'base' ? 2 : 1; const rows = {};
  for (const p of pools) {
    const n = isAero(p) ? aeroCount(p) : p.v === 3 ? 4 : 3, q = a.slice(k, k + n); k += n;
    if (q.some((x) => x == null)) { rows[p.id] = null; continue; }
    if (p.v === 3 && q[0].ok && q[0].data === '0x') { rows[p.id] = 0; continue; } // no contract there yet
    if (isAero(p)) { rows[p.id] = readAero(p, q); continue; }
    const s = p.v === 3 ? readV3Slot0(q[0]) : readV4Slot0(q[0]), L = readUint(q[1]), fg = readFeeGrowth(p, q.slice(2));
    if (s === false || s?.sqrtPriceX96 === 0n) { rows[p.id] = 0; continue; }
    if (!s || L == null || !fg) { rows[p.id] = null; continue; }
    const h = (x) => x.toString(16);
    rows[p.id] = [h(s.sqrtPriceX96), s.tick, h(L), h(fg[0]), h(fg[1]), p.v === 3 ? s.feeProtocol : s.protocolFee, p.v === 4 ? s.lpFee : null];
  }
  return { ts, l1: chain === 'base' ? num(a[1]) : null, rows };
}
export const stateFiles = (dir, chain, t) => { const d = path.join(dir, 'state', chain, isoH(t).slice(0, 10)); let l = []; try { l = fs.readdirSync(d); } catch { /* none */ } return l.filter((x) => x.startsWith(isoH(t).slice(11) + '-') && x.endsWith('.gz')).map((x) => path.join(d, x)); };

async function stateStep({ dir, clock, from, to, tag = null, chains = CHAINS, tick = null, log = console.log }) {
  await Promise.all(chains.map(async (chain) => {
    const F = jread(followFile(dir, chain, tag)).pools, ts = [];
    for (let t = from; t <= to; t += HOUR) ts.push(t);
    if (tag) ts.reverse(); // newest first
    let done = 0, bad = 0, skipped = 0; const t0 = Date.now();
    await mapLimit(ts, 5, async (t) => {
      const files = stateFiles(dir, chain, t), have = new Set();
      for (const f of files) for (const [id, r] of Object.entries(readGz(f).rows)) if (r !== null) have.add(id);
      const want = F.filter((p) => !have.has(p.id));
      if (!want.length) { skipped++; tick?.((done + skipped) / ts.length); return; }
      const block = clock(chain, t), a = await multicall(chain, stateCalls(chain, want), block, { at: t }), s = readState(chain, want, a);
      if (!s || Math.abs(s.ts - t) > 300) { bad++; return; }
      writeGz(path.join(dir, 'state', chain, isoH(t).slice(0, 10), `${isoH(t).slice(11)}-${files.length}.json.gz`), { t, block, ...s });
      tick?.((done + 1 + skipped) / ts.length);
      if (++done % 100 === 0) log(`${chain}: ${done} hours read (${(done / ((Date.now() - t0) / 1000)).toFixed(2)}/s), ${ts.length - done - skipped} to go, ${bad} not read; ${paceLine()}`);
    });
    log(`${chain}: state done: ${done} read, ${skipped} held before, ${bad} not read, ${F.length} pools`);
  }));
}

// ---- daily: holdings, supply; and births ----------------------------------------------------------------------------
const dayFile = (dir, kind, chain, t) => path.join(dir, kind, chain, isoH(t).slice(0, 10) + '.json.gz');
async function daily({ dir, clock, from, to, tag = null, chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const F = jread(followFile(dir, chain, tag)).pools, toks = [...new Set(F.flatMap((p) => [p.t0, p.t1]))].filter((t) => t !== ZERO);
    const v3 = F.filter((p) => p.v === 3), bal = (t, a) => ({ target: t, data: encodeCall('balanceOf(address)', [{ t: 'address', v: a }]) });
    const days = []; for (let t = from; t <= to; t += DAY) days.push(t);
    await mapLimit(days, 2, async (t) => {
      const f = dayFile(dir, 'daily', chain, t); let have = { bal: {}, sup: {} }; try { have = readGz(f); } catch { /* none yet */ }
      const wp = v3.filter((p) => !have.bal[p.id]), wt = toks.filter((x) => have.sup[x] == null);
      if (!wp.length && !wt.length) return;
      const a = await multicall(chain, [...wp.flatMap((p) => [bal(p.t0, p.id), bal(p.t1, p.id)]), ...wt.map((x) => ({ target: x, data: SEL['totalSupply()'] }))], clock(chain, t), { at: t }); let n = 0;
      wp.forEach((p, i) => { const b = [readUint(a[2 * i]), readUint(a[2 * i + 1])]; if (b.every((x) => x != null)) { have.bal[p.id] = b.map(Number); n++; } });
      wt.forEach((x, i) => { const s = readUint(a[2 * wp.length + i]); if (s != null) { have.sup[x] = Number(s); n++; } });
      if (n) writeGz(f, have);
    });
    log(`${chain}: daily: ${days.length} days, ${toks.length} coins`);
  }
}
// How old a pool or coin was: the oldest of these days before the month's start on which it already existed (a coin answers
// totalSupply, a pool has a price). An age read this way is never too high. births-<chain>.json: id → that day (s), or 0.
export const AGE_GRID = Object.freeze([1, 3, 7, 14, 30, 45, 60, 90, 120, 150, 180, 240, 300, 365]);
async function births({ dir, clock, from, tag = null, chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const F = jread(followFile(dir, chain, tag)).pools, f = path.join(dir, `births-${chain}.json`), B = jread(f, { done: {}, at: {} }), k = tag || 'pilot';
    if (B.done[k] === F.length) continue;
    const toks = [...new Set(F.flatMap((p) => [p.t0, p.t1]))].filter((t) => t !== ZERO); let miss = 0;
    for (const g of AGE_GRID) {
      const t = from - g * DAY, block = chain === 'base' ? clock(chain, t) : await ethBlock(dir, t);
      const a = await multicall(chain, [...toks.map((x) => ({ target: x, data: SEL['totalSupply()'] })), ...F.map((p) => (p.v === 3 ? { target: p.id, data: selector('slot0()') } : v4Slot0Call(CH[chain].v4StateView, p.id)))], block, { at: t });
      miss += a.filter((x) => x == null).length;
      const up = (id) => { B.at[id] = Math.min(B.at[id] || Infinity, t); };
      toks.forEach((x, i) => { if (readUint(a[i]) > 0n) up(x); });
      F.forEach((p, i) => { const s = a[toks.length + i], w = s?.ok ? decodeWords(s.data) : null; if (w?.length && w[0] > 0n) up(p.id); });
    }
    if (!miss) B.done[k] = F.length;
    jwrite(f, B); log(`${chain}: births: ${Object.keys(B.at).length} known, ${miss} reads missing`);
  }
}
async function ethBlock(dir, t) { // a day well before the data: a rough block is enough for an age
  const m = jread(path.join(dir, 'eth-midnights.json')); if (m[t]) return m[t];
  const ks = Object.keys(m).map(Number).sort((a, b) => a - b), k = ks[0], k2 = ks.at(-1);
  return Math.round(m[k] - (k - t) / ((k2 - k) / (m[k2] - m[k])));
}

async function gas({ dir, clock, from, to, chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const days = []; for (let t = Math.floor(from / DAY) * DAY; t <= to; t += DAY) days.push(t); let n = 0, miss = 0;
    await mapLimit(days, 3, async (d) => {
      const f = dayFile(dir, 'gas', chain, d); let G = {}; try { G = readGz(f); } catch { /* none yet */ } let k = 0;
      for (let t = d; t < d + DAY && t <= to; t += HOUR) {
        if (G[t]) continue;
        const r = await rpc(NODE[chain], 'eth_feeHistory', [hx(5), hx(clock(chain, t)), [50]], { at: t });
        if (!r?.baseFeePerGas) { miss++; continue; }
        const tips = (r.reward || []).map((x) => parseInt(x[0], 16)).sort((a, b) => a - b), base = r.baseFeePerGas.slice(0, 5).map((x) => parseInt(x, 16)).sort((a, b) => a - b);
        G[t] = [base[2], tips[Math.floor(tips.length / 2)]]; k++;
      }
      if (k) { writeGz(f, G); n += k; }
    });
    log(`${chain}: gas: ${n} hours read, ${miss} not read`);
  }
}

// ---- the market's hourly prices (DefiLlama): 500 points a call --------------------------------------------------
async function llama({ dir, from, to, tag = null, chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const F = jread(followFile(dir, chain, tag)).pools, extra = chain === 'base' ? FARM_COINS : [];
    const toks = [...new Set([...F.flatMap((p) => [p.t0, p.t1]), ...extra])].filter((t) => t !== ZERO);
    let none = 0, n = 0;
    await mapLimit(toks, 2, async (t) => {
      const f = path.join(dir, 'llama', chain, `${t}.json.gz`); let o = { t, spans: [], pts: [] };
      if (fs.existsSync(f)) { o = readGz(f); o.spans ||= [[PILOT.from - WARMUP_DAYS * DAY, PILOT.to]]; }
      if (o.spans.some(([a, b]) => a <= from && b >= to)) return;
      const pts = Object.fromEntries(o.pts); let got = 0;
      for (let s = from; s <= to; s += 480 * HOUR) {
        const span = Math.min(480, Math.floor((to - s) / HOUR) + 1);
        assertOpen(s + (span - 1) * HOUR);
        const j = await ask(`https://coins.llama.fi/chart/${chain}:${t}?start=${s}&span=${span}&period=1h&searchWidth=1800`);
        if (!j?.coins) return; // not read: asked again next time
        for (const p of Object.values(j.coins)[0]?.prices || []) if (p.price > 0 && p.timestamp <= to) { pts[p.timestamp] = p.price; got++; }
      }
      if (!got) none++;
      writeGz(f, { t, spans: [...o.spans, [from, to]], pts: Object.entries(pts).map(([a, b]) => [Number(a), b]).sort((a, b) => a[0] - b[0]) });
      if (++n % 100 === 0) log(`${chain}: market prices of ${n} coins read`);
    });
    log(`${chain}: ${toks.length} coins, ${n} read now, ${none} of those without a market price`);
  }
}

// ---- the zones around the price (ladder.mjs): needs the hourly states first
async function ladder(ctx) {
  const { loadData } = await import('./dataset.mjs'), { ladderStep } = await import('./ladder.mjs');
  for (const chain of ctx.chains || CHAINS) await ladderStep({ ...ctx, D: loadData(ctx.dir, chain, { from: ctx.lead ?? ctx.from, to: ctx.to, tag: ctx.tag }, { ladder: false }) });
}

const farm = async (ctx) => (await import('./farm.mjs')).farmStep(ctx);
// ---- pools no wallet could ever hold are not followed hour by hour --------------------------------------------------
// A wallet needs $100,000 in a pool (policies.mjs minTvl; for v4 the same depth at the price). A pool whose dollar, ETH or BTC
// side never held $20,000 on any day of the span, or whose liquidity never stood for $80,000 in any sample, never had that. And a
// Slipstream pool without a gauge is left out: thin copies of the ones that have one. (A cautious cut: under the bar, not at it.)
export const PRUNE = Object.freeze({ side: 20_000, depth: 80_000 });
async function prune({ dir, from, to, window = [], tag, chains = CHAINS, log = console.log }) {
  for (const chain of chains) {
    const f = followFile(dir, chain, tag), J = jread(f), M = jread(path.join(dir, `meta-${chain}.json`)), S = loadSamples(dir, chain, ...window), hints = usdHints(chain, S, M).filter(Boolean), eth = Math.max(...hints);
    const px = (t) => { const k = KNOWN[chain][t]; return !k ? 0 : k.kind === 'usd' ? 1 : k.kind === 'eth' ? eth : btcHint(eth); }, most = new Map(), up = (id, v) => { if (v > (most.get(id) || 0)) most.set(id, v); }; // the span's highest ETH price: again on the cautious side
    const by = new Map(J.pools.map((p) => [p.id, p])), d = (t) => 10 ** M.tokens[t].d;
    for (const x of S) for (const [id, r] of Object.entries(x.pools)) { const p = by.get(id); if (p?.v === 4 && r.sp > 0) { up(id, ((2 * r.L) / r.sp / d(p.t0)) * px(p.t0)); up(id, ((2 * r.L * r.sp) / d(p.t1)) * px(p.t1)); } }
    let read = 0; for (let t = from; t <= to; t += DAY) { const g = dayFile(dir, 'daily', chain, t); if (!fs.existsSync(g)) continue; read++; for (const [id, b] of Object.entries(readGz(g).bal)) { const p = by.get(id); if (p) { up(id, (b[0] / d(p.t0)) * px(p.t0)); up(id, (b[1] / d(p.t1)) * px(p.t1)); } } }
    if (read < (to - from) / DAY - 1) throw new Error(`${chain}: holdings not read yet`);
    const keep = J.pools.filter((p) => !(isAero(p) && !p.gauge) && (most.get(p.id) || 0) >= (p.v === 4 ? PRUNE.depth : PRUNE.side));
    log(`${chain}: ${keep.length} of ${J.pools.length} pools can matter to a wallet`); jwrite(f, { ...J, met: J.pools.length, pools: keep });
  }
}

export const STEPS = { prune, farm, ladder, meta, pick, state: stateStep, daily, births, gas, llama };
export async function run(step, ctx) { if (!STEPS[step]) throw new Error('no such step: ' + step); await STEPS[step](ctx); }
