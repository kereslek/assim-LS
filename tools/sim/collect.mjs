// The collector's steps, each resumable: what is on disk is never asked again.
//   meta    who each traded pool is (factory, coins, fee, spacing, hooks) and each coin's symbol and decimals
//   pick    which pools to follow hour by hour: every one that met the sample rule at any time (samples.mjs)
//   state   hourly: price, liquidity, both fee counters, protocol fee, base fee, L1 fee
//   daily   once a day: what each v3 pool holds, each coin's supply; and how old each pool and coin was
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
import { NODE, ask, rpc, multicall, mapLimit, hx } from './net.mjs';
import { DAY, HOUR, isoH, assertOpen } from './period.mjs';
import { followed, usdHints } from './samples.mjs';

export const CH = { ethereum: ETHEREUM, base: BASE };
const only = process.argv.indexOf('--chain'), CHAINS = ['ethereum', 'base'].filter((c) => only < 0 || process.argv[only + 1] === c);
const SEL = Object.fromEntries(['factory()', 'token0()', 'token1()', 'fee()', 'tickSpacing()', 'liquidity()', 'symbol()', 'decimals()', 'totalSupply()'].map((s) => [s, selector(s)]));
const addr = (r) => { const w = readUint(r); return w == null ? null : toAddress(w); };
const num = (r) => { const w = readUint(r); return w == null ? null : Number(w); };
const jread = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const jwrite = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };

export const loadSamples = (dir, chain) => fs.readdirSync(path.join(dir, 'discover', chain)).filter((x) => x.endsWith('.json.gz')).map((x) => readGz(path.join(dir, 'discover', chain, x))).sort((a, b) => a.t - b.t);

// symbol(): a string or, on old coins, bytes32. Printable characters only.
export function readSymbol(r) {
  if (!r?.ok) return null;
  const h = r.data.slice(2), b = Buffer.from(h, 'hex');
  let s = null;
  if (b.length >= 96) { const n = Number(BigInt('0x' + h.slice(64, 128))); if (n <= 64) s = b.subarray(64, 64 + n).toString('utf8'); } else if (b.length === 32) s = b.toString('utf8');
  return s == null ? null : s.replace(/[^\x21-\x7e]/g, '').slice(0, 16) || '?';
}

async function meta({ dir, log = console.log }) {
  for (const chain of CHAINS) {
    const C = CH[chain], f = path.join(dir, `meta-${chain}.json`), M = jread(f, { pools: {}, tokens: {} });
    const samples = loadSamples(dir, chain), seen = new Map();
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
        const F = addr(fa), dex = F === C.v3Factory ? 'uniswap' : F === PANCAKE_V3.factory ? 'pancakeswap' : null;
        if (!dex) { M.pools[id] = { v: 3, none: 'other factory' }; continue; }
        const p = { v: 3, dex, t0: addr(t0), t1: addr(t1), fee: num(fee), spacing: num(sp), hooks: ZERO };
        check.push([id, p]);
      }
      const g = await multicall(chain, check.map(([, p]) => ({ target: p.dex === 'uniswap' ? C.v3Factory : PANCAKE_V3.factory, data: encodeCall('getPool(address,address,uint24)', [{ t: 'address', v: p.t0 }, { t: 'address', v: p.t1 }, { t: 'uint', v: p.fee }]) })), s.block, { at: s.t });
      check.forEach(([id, p], i) => { if (g[i]) M.pools[id] = addr(g[i]) === id ? p : { v: 3, none: 'not the factory\'s own pool' }; });
      jwrite(f, M); log(`${chain}: ${Object.keys(M.pools).length} pools known`);
    }
    const last = samples.at(-1);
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

async function pick({ dir, from, to, log = console.log }) {
  for (const chain of CHAINS) {
    const M = jread(path.join(dir, `meta-${chain}.json`)), samples = loadSamples(dir, chain);
    const r = followed(chain, samples, M, { from, to });
    jwrite(path.join(dir, `follow-${chain}.json`), r);
    log(`${chain}: ${r.pools.length} pools to follow; left out ${JSON.stringify(r.left)}`);
  }
}

// ---- hourly state -----------------------------------------------------------------------------------------------
const TS = { target: MULTICALL3, data: selector('getCurrentBlockTimestamp()') };
const L1FEE = { target: '0x420000000000000000000000000000000000000f', data: encodeCall('getL1FeeUpperBound(uint256)', [{ t: 'uint', v: 700n }]) }; // Base: the L1 part of a transaction of about 700 bytes
export const stateCalls = (chain, pools) => [TS, ...(chain === 'base' ? [L1FEE] : []), ...pools.flatMap((p) => (p.v === 3
  ? [{ target: p.id, data: selector('slot0()') }, { target: p.id, data: SEL['liquidity()'] }, ...feeGrowthCalls(p)]
  : [v4Slot0Call(CH[chain].v4StateView, p.id), { target: CH[chain].v4StateView, data: encodeCall('getLiquidity(bytes32)', [{ t: 'bytes32', v: p.id }]) }, ...feeGrowthCalls(p, CH[chain].v4StateView)]))];
// → { ts, l1, rows: { id: [sqrtPriceX96 hex, tick, L hex, fg0 hex, fg1 hex, protocol setting, lpFee|null] | 0 (no such pool yet) | null (not read) } }
export function readState(chain, pools, a) {
  const ts = num(a[0]); if (ts == null) return null;
  let k = chain === 'base' ? 2 : 1; const rows = {};
  for (const p of pools) {
    const n = p.v === 3 ? 4 : 3, q = a.slice(k, k + n); k += n;
    if (q.some((x) => x == null)) { rows[p.id] = null; continue; }
    if (p.v === 3 && q[0].ok && q[0].data === '0x') { rows[p.id] = 0; continue; } // no contract there yet
    const s = p.v === 3 ? readV3Slot0(q[0]) : readV4Slot0(q[0]), L = readUint(q[1]), fg = readFeeGrowth(p, q.slice(2));
    if (s === false || s?.sqrtPriceX96 === 0n) { rows[p.id] = 0; continue; }
    if (!s || L == null || !fg) { rows[p.id] = null; continue; }
    const h = (x) => x.toString(16);
    rows[p.id] = [h(s.sqrtPriceX96), s.tick, h(L), h(fg[0]), h(fg[1]), p.v === 3 ? s.feeProtocol : s.protocolFee, p.v === 4 ? s.lpFee : null];
  }
  return { ts, l1: chain === 'base' ? num(a[1]) : null, rows };
}
export const stateFiles = (dir, chain, t) => { const d = path.join(dir, 'state', chain, isoH(t).slice(0, 10)); let l = []; try { l = fs.readdirSync(d); } catch { /* none */ } return l.filter((x) => x.startsWith(isoH(t).slice(11) + '-') && x.endsWith('.gz')).map((x) => path.join(d, x)); };

async function stateStep({ dir, clock, from, to, log = console.log }) {
  await Promise.all(CHAINS.map(async (chain) => {
    const F = jread(path.join(dir, `follow-${chain}.json`)).pools, ts = [];
    for (let t = from; t <= to; t += HOUR) ts.push(t);
    let done = 0, bad = 0, skipped = 0; const t0 = Date.now();
    await mapLimit(ts, 3, async (t) => {
      const files = stateFiles(dir, chain, t), have = new Set();
      for (const f of files) for (const [id, r] of Object.entries(readGz(f).rows)) if (r !== null) have.add(id);
      const want = F.filter((p) => !have.has(p.id));
      if (!want.length) { skipped++; return; }
      const block = clock(chain, t), a = await multicall(chain, stateCalls(chain, want), block, { at: t }), s = readState(chain, want, a);
      if (!s || Math.abs(s.ts - t) > 300) { bad++; return; }
      writeGz(path.join(dir, 'state', chain, isoH(t).slice(0, 10), `${isoH(t).slice(11)}-${files.length}.json.gz`), { t, block, ...s });
      if (++done % 100 === 0) log(`${chain}: ${done} hours read (${(done / ((Date.now() - t0) / 1000)).toFixed(2)}/s), ${ts.length - done - skipped} to go, ${bad} not read`);
    });
    log(`${chain}: state done: ${done} read, ${skipped} held before, ${bad} not read, ${F.length} pools`);
  }));
}

// ---- daily: holdings, supply, ages --------------------------------------------------------------------------------
export const AGE_GRID = Object.freeze([1, 2, 3, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 365]); // days before the start
async function daily({ dir, clock, from, to, log = console.log }) {
  for (const chain of CHAINS) {
    const F = jread(path.join(dir, `follow-${chain}.json`)).pools, f = path.join(dir, `daily-${chain}.json`), D = jread(f, { days: {}, age: {} });
    const toks = [...new Set(F.flatMap((p) => [p.t0, p.t1]))].filter((t) => t !== ZERO);
    const v3 = F.filter((p) => p.v === 3), bal = (t, a) => ({ target: t, data: encodeCall('balanceOf(address)', [{ t: 'address', v: a }]) });
    const days = []; for (let t = from; t <= to; t += DAY) days.push(t);
    await mapLimit(days, 2, async (t) => {
      const have = D.days[t] || { bal: {}, sup: {} };
      const wp = v3.filter((p) => !have.bal[p.id]), wt = toks.filter((x) => have.sup[x] == null);
      if (!wp.length && !wt.length) return;
      const a = await multicall(chain, [...wp.flatMap((p) => [bal(p.t0, p.id), bal(p.t1, p.id)]), ...wt.map((x) => ({ target: x, data: SEL['totalSupply()'] }))], clock(chain, t), { at: t });
      wp.forEach((p, i) => { const b = [readUint(a[2 * i]), readUint(a[2 * i + 1])]; if (b.every((x) => x != null)) have.bal[p.id] = b.map(Number); });
      wt.forEach((x, i) => { const s = readUint(a[2 * wp.length + i]); if (s != null) have.sup[x] = Number(s); });
      D.days[t] = have; jwrite(f, D);
    });
    // ages: the first grid day a pool or coin already existed on (the coin answers totalSupply, the pool has a price)
    for (const g of AGE_GRID) {
      if (D.age[g]) continue;
      const t = from - g * DAY, block = chain === 'base' ? clock(chain, t) : await ethBlock(dir, t);
      const a = await multicall(chain, [...toks.map((x) => ({ target: x, data: SEL['totalSupply()'] })), ...F.map((p) => (p.v === 3 ? { target: p.id, data: selector('slot0()') } : v4Slot0Call(CH[chain].v4StateView, p.id)))], block, { at: t });
      if (a.some((x) => x == null)) { log(`${chain}: age ${g}: not all read`); continue; }
      const up = {}; toks.forEach((x, i) => { if (readUint(a[i]) > 0n) up[x] = 1; });
      F.forEach((p, i) => { const s = p.v === 3 ? readV3Slot0(a[toks.length + i]) : readV4Slot0(a[toks.length + i]); if (s && s.sqrtPriceX96 > 0n) up[p.id] = 1; });
      D.age[g] = up; jwrite(f, D);
    }
    log(`${chain}: daily done: ${Object.keys(D.days).length} days, ${toks.length} coins, ages ${Object.keys(D.age).length} of ${AGE_GRID.length}`);
  }
}
async function ethBlock(dir, t) { // a day well before the pilot: a rough block is enough for an age
  const m = jread(path.join(dir, 'eth-midnights.json')), ks = Object.keys(m).map(Number).sort((a, b) => a - b), k = ks[0], k2 = ks.at(-1);
  return Math.round(m[k] - (k - t) / ((k2 - k) / (m[k2] - m[k])));
}

async function gas({ dir, clock, from, to, log = console.log }) {
  for (const chain of CHAINS) {
    const f = path.join(dir, `gas-${chain}.json`), G = jread(f, {}), ts = [];
    for (let t = from; t <= to; t += HOUR) if (!G[t]) ts.push(t);
    let n = 0;
    await mapLimit(ts, 3, async (t) => {
      const r = await rpc(NODE[chain], 'eth_feeHistory', [hx(5), hx(clock(chain, t)), [50]], { at: t });
      if (!r?.baseFeePerGas) return;
      const tips = (r.reward || []).map((x) => parseInt(x[0], 16)).sort((a, b) => a - b), base = r.baseFeePerGas.slice(0, 5).map((x) => parseInt(x, 16)).sort((a, b) => a - b);
      G[t] = [base[2], tips[Math.floor(tips.length / 2)]];
      if (++n % 200 === 0) jwrite(f, G);
    });
    jwrite(f, G); log(`${chain}: gas for ${Object.keys(G).length} hours, ${ts.length - n} not read`);
  }
}

// ---- the market's hourly prices (DefiLlama): 500 points a call --------------------------------------------------
async function llama({ dir, from, to, log = console.log }) {
  for (const chain of CHAINS) {
    const F = jread(path.join(dir, `follow-${chain}.json`)).pools;
    const toks = [...new Set(F.flatMap((p) => [p.t0, p.t1]))].filter((t) => t !== ZERO);
    let none = 0, n = 0;
    await mapLimit(toks, 2, async (t) => {
      const f = path.join(dir, 'llama', chain, `${t}.json.gz`);
      if (fs.existsSync(f)) return;
      const pts = {};
      for (let s = from; s <= to; s += 480 * HOUR) {
        const span = Math.min(480, Math.floor((to - s) / HOUR) + 1);
        assertOpen(s + (span - 1) * HOUR);
        const j = await ask(`https://coins.llama.fi/chart/${chain}:${t}?start=${s}&span=${span}&period=1h&searchWidth=1800`);
        if (!j?.coins) { if (j === null) return; continue; }
        for (const p of Object.values(j.coins)[0]?.prices || []) if (p.price > 0 && p.timestamp <= to) pts[p.timestamp] = p.price;
      }
      if (!Object.keys(pts).length) none++;
      writeGz(f, { t, pts: Object.entries(pts).map(([a, b]) => [Number(a), b]).sort((a, b) => a[0] - b[0]) });
      if (++n % 100 === 0) log(`${chain}: market prices of ${n} coins read`);
    });
    log(`${chain}: ${toks.length} coins, ${none} of those read now have no market price`);
  }
}

// ---- the zones around the price (ladder.mjs): needs the hourly states first
async function ladder(ctx) {
  const { loadData } = await import('./dataset.mjs'), { ladderStep } = await import('./ladder.mjs');
  for (const chain of CHAINS) await ladderStep({ ...ctx, D: loadData(ctx.dir, chain, ctx, { ladder: false }) });
}

const STEPS = { ladder, meta, pick, state: stateStep, daily, gas, llama };
export async function run(step, ctx) { if (!STEPS[step]) throw new Error('no such step: ' + step); await STEPS[step](ctx); }
