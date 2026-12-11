// Market-valuation probe (run in GitHub Actions only: it opens the sealed data with the scanner's own lock; diag.yml part
// "market"). Read-only. The owner's design "A + C" (11 Dec 2026): a figure the sanity gates refuse with 'px' (the pool's own
// price more than 10% off the market that day, lib/sanity.mjs) could instead be valued at the MARKET price, when the market
// book holds a reference for that pool-day. Before the engine changes, this counts what that would bring back:
//   - the 'px' refusals by field (fees, volume, TVL), and whether the day's row still stands on another source;
//   - how many have a market reference that day (the coarse quote-token check has none: those stay refused);
//   - how many have the pool's token amounts known one by one: the caches keep each figure as [q, px], q in token1 with
//     token0's side ALREADY converted at the pool's own price, so only a counters' day whose raw rows are still in the
//     snapshot tiers (its fee counters per token) can be valued without that price;
//   - the recovered figures through the other gates (cap, nan, rate, tvl), both exactly (token amounts known) and the
//     split-less way (q at the market's USD per token1: token0's side still at the pool's own price), for scale only.
// The public log gets ONLY counts, ratios and categories: never an address, an id, a ticker, an amount, a date or which pools.
import fs from 'node:fs';
import { openStore } from '../lib/store.mjs';
import { parseStore } from '../lib/snapshots.mjs';
import { CHAINS } from '../lib/chains.mjs';
import { feeYear, unpackGt, exactValue, closeNear, dayRows, exactDay, FEEHIST } from '../lib/feehist.mjs';
import { volTvlYear, unpackTv, reachDay } from '../lib/tvlhist.mjs';
import { unpackSx } from '../lib/exactfees.mjs';
import { deltaFg, PARTS } from '../lib/windows.mjs';
import { marketBook, gatePool, crossGate, absurd, SANE } from '../lib/sanity.mjs';

const out = [], pub = console.log.bind(console);
for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'table']) console[m] = () => {}; // only this script's lines
const say = (msg) => { out.push(msg); pub(msg); };
const done = (code = 0) => {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### market-valuation probe\n\n' + out.map((l) => `- ${l}`).join('\n') + '\n');
  process.exit(code);
};
const cat = (e) => (String(e?.message || e).match(/^[A-Za-z ]+/) || ['error'])[0].trim().split(/\s+/).slice(0, 3).join(' ').slice(0, 30);
process.on('unhandledRejection', (e) => { say(`error: ${cat(e)}`); done(1); });
process.on('uncaughtException', (e) => { say(`error: ${cat(e)}`); done(1); });

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const DAY = 86400e3;
const inc = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);
const show = (m) => [...m].filter(([, v]) => v).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '—');

const store = openStore();
const live = store.get('live.json'), hist = store.get('history.json'), snapO = store.get('snapshots.json');
if (!live || !hist || !snapO) { say(`data: live ${!!live}, history ${!!hist}, snapshots ${!!snapO}: nothing to probe`); done(1); }
let snaps = new Map();
try { snaps = parseStore(snapO); } catch { snaps = new Map(); }
const gt = unpackGt(snapO.gt), sx = unpackSx(snapO.sx), tv = unpackTv(snapO.tv);
const meta = new Map((live.pools || []).map((p) => [p.id, p]));
const now = hist.t;
const ZERO = '0x0000000000000000000000000000000000000000', NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const quotesOf = new Map(Object.values(CHAINS).map((C) => [C.id, new Set(C.c.quotes.map((q) => q.address))]));
const wethOf = (chain) => CHAINS[chain]?.c.quotes.find((q) => q.symbol === 'WETH')?.address ?? null;
const tokOf = (a, weth) => { const x = String(a || '').toLowerCase(); return (x === ZERO || x === NATIVE) && weth ? String(weth).toLowerCase() : x; };
const bookPool = (p) => ({ id: p.id, chain: p.chain, t0: p.t0?.addr, t1: p.t1?.addr, tvl: p.tvlUsd ?? p.mapUsd ?? 0, weth: wethOf(p.chain) });
const book = marketBook([...meta.values()].map(bookPool), gt);
const rateOf = (p) => (p && isNum(p.feeTier) && isNum(p.lpKeeps) && p.feeTier > 0 && p.lpKeeps > 0 ? p.feeTier * p.lpKeeps : null);
const raw = (s) => [...(s?.h || []), ...(s?.d || []), ...(s?.y?.r || [])];
const feeRead = (r) => r && r.fg0 != null && r.fg1 != null && r.L != null;

// a counters' day from its raw rows, the two tokens apart: { r0, r1 (raw units, scaled to 24 h), px } or null
function splitDay(a, b) {
  if (!feeRead(a) || !feeRead(b)) return null;
  const gap = b.t - a.t;
  if (!(gap >= FEEHIST.gap.min && gap <= FEEHIST.gap.max) || b.fg0 < a.fg0 || b.fg1 < a.fg1) return null;
  const L = PARTS.intervalL(a.L, b.L), k = DAY / gap;
  const r0 = Number((deltaFg(a.fg0, b.fg0) * L) >> 128n) * k, r1 = Number((deltaFg(a.fg1, b.fg1) * L) >> 128n) * k;
  const sp = b.sqrtPriceX96 != null && b.sqrtPriceX96 > 0n ? b.sqrtPriceX96 : a.sqrtPriceX96 != null && a.sqrtPriceX96 > 0n ? a.sqrtPriceX96 : null;
  return { r0, r1, px: sp == null ? null : (Number(sp) / 2 ** 96) ** 2 };
}

const F = () => ({ px: 0, stands: new Map(), ref: 0, coarse: 0, split: 0, splitMatch: 0, exactOk: 0, exactFail: new Map(), naiveOk: 0, naiveFail: new Map(), far: new Map(), age: new Map(), pools: new Set(), refPools: new Set(), exactPools: new Set(), refBy: new Map(), reread: new Map(), exactState: new Map(), pxGold: 0, exactGold: 0, naiveGold: 0 });
const S = { f: F(), v: F(), t: F() };
const hidden = { f: new Map(), v: new Map(), t: new Map() };
const naiveVsExact = new Map();
// golden days (the owner's "are we dropping golden days as outliers?", 11 Dec 2026): a pool-day whose volume (the row that
// stands, swaps or candle, sane) is in the pool's top 5% of read days and at least 3× the median of its read days in the 30
// days before (5 of them at least)
const GD = { days: 0, pools: new Set(), all: { f: new Map(), v: new Map(), t: new Map() }, gold: { f: new Map(), v: new Map(), t: new Map() },
  rate: { n: 0, e: 0, nul: 0, other: 0, gold: 0, rG: [], rN: [] }, tvl: { n: 0, low: 0, notLow: 0, noMed: 0, gold: 0 } };
const med = (a) => { const x = a.filter(isNum).sort((p, q) => p - q); return x.length ? (x.length % 2 ? x[(x.length - 1) / 2] : (x[x.length / 2 - 1] + x[x.length / 2]) / 2) : null; };
let pools = 0, skipped = 0, judgedPx = 0;
const farOf = (k) => (k > 10 || k < 0.1 ? 'over 10×' : k > 2 || k < 0.5 ? '2–10×' : Math.abs(k - 1) > 0.2 ? '20–100%' : '10–20%');
const ageOf = (t) => (now - t <= 15 * DAY ? 'last 14 days' : now - t <= 91 * DAY ? '15–90 days' : 'older');

for (const [id, h] of Object.entries(hist.pools || {})) {
  const m = meta.get(id), s = snaps.get(id);
  if (!m || !s || !Array.isArray(h.y)) { skipped++; continue; }
  pools++;
  const reachMs = isNum(CHAINS[m.chain]?.archiveDays) ? CHAINS[m.chain].archiveDays * DAY : null, rate = rateOf(m), q = quotesOf.get(m.chain) || new Set();
  const d0 = m.t0?.dec, d1 = m.t1?.dec;
  const pool = { d0, d1, usd0: m.t0?.usd ?? null, usd1: m.t1?.usd ?? null, pxNow: m.price ?? null };
  const P = bookPool(m), weth = P.weth;
  const gate = { mkt: (t) => book.pxOn(P, t), quotes: { q0: q.has(m.t0?.addr), q1: q.has(m.t1?.addr), usd0: pool.usd0, usd1: pool.usd1 } };
  const gtE = gt.get(id) ?? null, sxE = sx.p.get(id) ?? null, tvE = tv.get(id) ?? null;
  const fy = feeYear({ series: s, gt: gtE, sx: sxE, now, reachMs, pool: { ...pool, rate, dyn: !!m.dynamicFee, createdAt: m.createdAt }, gate });
  const vt = volTvlYear({ y: fy.y, gt: gtE, sx: sxE, tv: tvE, now, reachMs, pool: { ...pool, v: m.v }, gate });
  const cg = gatePool({ fy, vt, rate, dyn: !!m.dynamicFee });
  for (const [k, rows] of [['f', cg.yq?.f], ['v', cg.yq?.v], ['t', cg.yq?.t]]) for (const [, c] of rows || []) inc(hidden[k], c);
  const days = gtE && !isNum(gtE.miss) ? gtE.days : new Map();
  const byDay = dayRows(raw(s)), ex = new Map(s?.y?.f || []);
  for (const [b, r] of byDay) { const x = exactDay(r, byDay.get(b + 1)); if (x) ex.set(b * DAY, x); }
  const exQ = (t) => splitDay(byDay.get(t / DAY), byDay.get(t / DAY + 1));
  const idx = new Map(cg.y.map((r, i) => [r[0], i]));
  // golden volume days and the refusals on them
  const sane = (r) => (r && isNum(r[0]) && !absurd(r[0]) ? r[0] : null);
  const vols = (cg.yv || []).map(sane), tvls = (cg.yt || []).map(sane);
  const rd = vols.filter((x) => x != null).sort((a, b) => b - a), thr = rd.length ? rd[Math.max(0, Math.ceil(rd.length * 0.05) - 1)] : null;
  const trail = (arr, i) => { const t = cg.y[i][0], xs = []; for (let j = i - 1; j >= 0 && cg.y[j][0] >= t - 30 * DAY; j--) if (arr[j] != null) xs.push(arr[j]); return xs.length >= 5 ? med(xs) : null; };
  const goldMemo = new Map();
  const golden = (i) => {
    if (i == null) return false;
    if (!goldMemo.has(i)) { const v = vols[i], m30 = v != null && thr != null && v >= thr ? trail(vols, i) : null; goldMemo.set(i, m30 != null && v >= 3 * m30); }
    return goldMemo.get(i);
  };
  for (let i = 0; i < cg.y.length; i++) if (golden(i)) { GD.days++; GD.pools.add(id); }
  for (const k of ['f', 'v', 't']) for (const [t, c] of cg.yq?.[k] || []) { inc(GD.all[k], c); if (golden(idx.get(t))) inc(GD.gold[k], c); }
  for (const [t, c] of cg.yq?.f || []) {
    if (c !== 'rate') continue;
    const i = idx.get(t);
    if (i == null) continue;
    GD.rate.n++;
    const r = cg.y[i];
    if (r[1] == null) GD.rate.nul++; else if (r[2] === 'e') GD.rate.e++; else GD.rate.other++;
    const f0 = fy.y[i]?.[2] === 'x' ? fy.y[i][1] : null, v0 = vt.yv?.[i]?.[0];
    const ratio = isNum(f0) && isNum(v0) && v0 > 0 && rate ? f0 / (v0 * rate) : null;
    if (golden(i)) { GD.rate.gold++; if (ratio != null) GD.rate.rG.push(ratio); } else if (ratio != null) GD.rate.rN.push(ratio);
  }
  const tvlDays = new Set([...(cg.yq?.f || []), ...(cg.yq?.t || [])].filter(([, c]) => c === 'tvl').map(([t]) => t));
  for (const t of tvlDays) {
    const i = idx.get(t);
    if (i == null) continue;
    GD.tvl.n++;
    if (golden(i)) GD.tvl.gold++;
    const end = vt.yt?.[i]?.[0], m30 = trail(tvls, i);
    if (!isNum(end) || m30 == null || !(m30 > 0)) GD.tvl.noMed++; else if (end < 0.1 * m30) GD.tvl.low++; else GD.tvl.notLow++;
  }
  const exact = { Y: cg.y.map((r) => [...r]), V: cg.yv ? cg.yv.map((r) => [...r]) : null, T: cg.yt ? cg.yt.map((r) => [...r]) : null, put: [] };
  const naive = { Y: cg.y.map((r) => [...r]), V: cg.yv ? cg.yv.map((r) => [...r]) : null, T: cg.yt ? cg.yt.map((r) => [...r]) : null, put: [] };
  for (const [k, list] of [['f', cg.yq?.f], ['v', cg.yq?.v], ['t', cg.yq?.t]]) {
    for (const [t, code] of list || []) {
      if (code !== 'px') continue;
      const X = S[k], i = idx.get(t);
      if (i == null) continue;
      X.px++; X.pools.add(id); inc(X.age, ageOf(t));
      const gold = golden(i);
      if (gold) X.pxGold++;
      const row = k === 'f' ? cg.y[i] : k === 'v' ? cg.yv[i] : cg.yt[i], at = k === 'f' ? 1 : 0;
      inc(X.stands, row[at] != null ? `stands on ${row[at + 1]}` : 'null');
      const mk = book.pxOn(P, t);
      // the figure the gate refused first: fees the swaps' day (else the counters'), volume the swaps', TVL the reading
      const sday = sxE?.d.get(t), val = { close: closeNear(days, t), side: gtE?.b ?? null, ...pool };
      let fig = null, src = null;
      if (k === 'f') {
        const sv = sday ? exactValue([sday[0], sday[1]], val) : null;
        if (sv && sv.usd > 0) { fig = [sday[0], sday[1]]; src = 's'; } else if (ex.has(t)) { fig = ex.get(t); src = 'x'; }
      } else if (k === 'v') { if (sday && isNum(sday[2])) { fig = [sday[2], sday[1]]; src = 's'; } } else { const r = tvE?.d.get(t); if (r) { fig = [r[0], r[1]]; src = r[2]; } }
      if (mk == null) { X.coarse++; continue; }
      X.ref++; X.refPools.add(id);
      const state = row[at] != null ? `shown on ${row[at + 1]}` : 'hidden';
      inc(X.refBy, `${src ?? '?'} ${state}`);
      // what a re-read of the day's token amounts would take (the caches keep them mixed at the pool's price)
      const reach = reachDay(now, reachMs), inReach = reach == null || t >= reach, held = k === 'f' && !!exQ(t);
      inc(X.reread, held ? 'counters held one by one' : !inReach ? 'past the archive reach' : k === 't' ? (m.v === 3 ? 'balances at one archive block' : 'v4: a map, not re-readable') : k === 'f' ? 'counters at two archive blocks' : 'the day\'s swaps again');
      const v = fig && fig[0] != null ? exactValue(fig, val) : null;
      if (v?.pxH) inc(X.far, farOf(v.pxH / mk));
      const u0 = book.usdOn(P.chain, tokOf(P.t0, weth), t, P), u1 = book.usdOn(P.chain, tokOf(P.t1, weth), t, P);
      if (!(isNum(u0) && isNum(u1))) continue;
      // split-less: q at the market's USD per token1 (token0's side still at the pool's own price): for scale only
      const nUsd = fig && isNum(fig[0]) && Number.isInteger(d1) ? (fig[0] / 10 ** d1) * u1 : null;
      if (nUsd != null) naive.put.push({ k, i, t, usd: nUsd, src, gold });
      // exact: the token amounts one by one (a counters' day with its raw rows still in the tiers)
      // (a swaps' day refused: the same day's counters, when their raw rows are held)
      if (k === 'f' && Number.isInteger(d0) && Number.isInteger(d1)) {
        const sd = exQ(t), xf = ex.get(t);
        if (sd) {
          X.split++; X.exactPools.add(id);
          const qRaw = sd.r0 * (sd.px ?? 0) + sd.r1;
          if (xf && isNum(xf[0]) && xf[0] > 0 && Math.abs(qRaw / xf[0] - 1) < 1e-3) X.splitMatch++;
          const eUsd = (sd.r0 / 10 ** d0) * u0 + (sd.r1 / 10 ** d1) * u1;
          exact.put.push({ k, i, t, usd: eUsd, src: 'x', state, gold });
          if (src === 'x' && nUsd != null && eUsd > 0) { const r = nUsd / eUsd; inc(naiveVsExact, Math.abs(r - 1) <= 0.02 ? 'within 2%' : Math.abs(r - 1) <= 0.1 ? '2–10%' : Math.abs(r - 1) <= 0.5 ? '10–50%' : 'over 50%'); }
        }
      }
    }
  }
  // the recovered figures put back in their rows, then every gate again: their own ('cap', 'nan') and the cross gates
  for (const [R, okKey, failKey] of [[exact, 'exactOk', 'exactFail'], [naive, 'naiveOk', 'naiveFail']]) {
    if (!R.put.length) continue;
    const own = new Map();
    for (const p of R.put) {
      const a = absurd(p.usd);
      if (a) { own.set(p, a); continue; }
      if (p.k === 'f') R.Y[p.i] = [p.t, Number(p.usd.toPrecision(4)), p.src]; else if (p.k === 'v' && R.V) R.V[p.i] = [Number(p.usd.toPrecision(4)), 's']; else if (p.k === 't' && R.T) R.T[p.i] = [Number(p.usd.toPrecision(4)), p.src];
    }
    const g = crossGate({ y: R.Y, yv: R.V, yt: R.T, rate, dyn: !!m.dynamicFee });
    for (const p of R.put) {
      const X = S[p.k];
      const c = own.get(p) ?? g.why[p.k].get(p.t) ?? null;
      if (c) inc(X[failKey], c); else { X[okKey]++; if (okKey === 'exactOk') inc(X.exactState, p.state); if (p.gold) X[okKey === 'exactOk' ? 'exactGold' : 'naiveGold']++; }
    }
  }
  judgedPx += fy.n.px + (vt.n.v?.px || 0) + (vt.n.t?.px || 0);
}
const name = { f: 'fees', v: 'volume', t: 'TVL' };
say(`data: ${pools} pools probed (${skipped} not scored or no snapshots); market book tokens ${book.tokens}; figures refused 'px' while valuing (each source counted) ${judgedPx}`);
say(`hidden or replaced days by the gates (yq, the best source's reason): fees ${show(hidden.f)}; volume ${show(hidden.v)}; TVL ${show(hidden.t)}`);
let all = 0, allRef = 0, allExact = 0, allNaive = 0;
for (const k of ['f', 'v', 't']) {
  const X = S[k];
  all += X.px; allRef += X.ref; allExact += X.exactOk; allNaive += X.naiveOk;
  say(`${name[k]} 'px' days: ${X.px} in ${X.pools.size} pools (${show(X.stands)}; age ${show(X.age)}); a market reference that day ${X.ref} (${pct(X.ref, X.px)}, ${X.refPools.size} pools), the coarse quote-token check only ${X.coarse}; how far off the market ${show(X.far)}; with a reference, by refused source and how the day shows now ${show(X.refBy)}; to know their token amounts ${show(X.reread)}`);
  say(`${name[k]} recoverable: token amounts known one by one ${X.split} (raw rows reproduce the cached figure ${X.splitMatch}), valued at market and passing every other gate ${X.exactOk} (${pct(X.exactOk, X.px)}; ${X.exactPools.size} pools; now ${show(X.exactState)}), failing another gate ${show(X.exactFail)}; split-less for scale (token0 still at the pool's price): passing ${X.naiveOk}, failing ${show(X.naiveFail)}`);
}
say(`split-less ÷ exact market value on the counters' days with both: ${show(naiveVsExact)}`);
say(`summary: 'px' days ${all}; with a market reference ${allRef} (${pct(allRef, all)}); recoverable with the token amounts known one by one ${allExact} (${pct(allExact, all)}); split-less recoverable (would still use the pool's own price for token0's side) ${allNaive} (${pct(allNaive, all)})`);
const codes = (m) => show(m);
say(`golden days (a day's volume, read and sane, in the pool's top 5% of read days and at least 3× the median of its read days in the 30 before, 5 at least): ${GD.days} pool-days in ${GD.pools.size} pools`);
say(`golden days, refused figures on them by field and code: fees ${codes(GD.gold.f)} (of all refused ${codes(GD.all.f)}); volume ${codes(GD.gold.v)} (of ${codes(GD.all.v)}); TVL ${codes(GD.gold.t)} (of ${codes(GD.all.t)})`);
const f2 = (x) => (x == null ? '—' : x.toFixed(2));
say(`golden days, rate: ${GD.rate.n} fee refusals; fell back to the estimate (volume × rate) ${GD.rate.e}, null ${GD.rate.nul}, other ${GD.rate.other}; on golden volume days ${GD.rate.gold} (refused fee ÷ volume × rate: median ${f2(med(GD.rate.rG))} over ${GD.rate.rG.length}), elsewhere median ${f2(med(GD.rate.rN))} over ${GD.rate.rN.length}`);
say(`golden days, tvl: ${GD.tvl.n} pool-days refused (fees and TVL); end TVL under 10% of its 30-day median ${GD.tvl.low}, not ${GD.tvl.notLow}, no median or no TVL ${GD.tvl.noMed}; on golden volume days ${GD.tvl.gold}`);
say(`golden days, px: ${['f', 'v', 't'].map((k) => `${name[k]} ${S[k].pxGold} of ${S[k].px} on golden volume days (market-valued with the token amounts known ${S[k].exactGold}, split-less ${S[k].naiveGold})`).join('; ')}`);
done(0);
