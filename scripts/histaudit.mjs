// History audit (run in GitHub Actions only: it opens the sealed data with the scanner's own lock; diag.yml part "absurd").
// The owner's "audit all these figures" (3 Dec 2026): across every pool, how many of history.json's day figures (fees y,
// volume yv, TVL yt, the swap days, the daily and hourly chart rows) are absurd, why (the valuation path, the pool's own
// price against the market that day, decimals, the venue and tier), and what the sanity gates (lib/sanity.mjs) refuse when
// the same caches are valued again with them.
// The public log gets ONLY counts, ratios, categories and public market terms (a venue and fee tier, in aggregate): never an
// address, an id, a ticker, an amount, a date or which pools. Errors print as a category only.
import fs from 'node:fs';
import { openStore } from '../lib/store.mjs';
import { parseStore } from '../lib/snapshots.mjs';
import { CHAINS } from '../lib/chains.mjs';
import { feeYear, unpackGt, exactValue, closeNear, dayRows, exactDay } from '../lib/feehist.mjs';
import { volTvlYear, unpackTv } from '../lib/tvlhist.mjs';
import { unpackSx } from '../lib/exactfees.mjs';
import { marketBook, offMarket, gatePool, gateStored, SANE, CODES } from '../lib/sanity.mjs';

const out = [], pub = console.log.bind(console);
for (const m of ['log', 'info', 'debug', 'warn', 'error', 'trace', 'dir', 'table']) console[m] = () => {}; // only this script's lines
const say = (msg) => { out.push(msg); pub(msg); };
const done = (code = 0) => {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '### history audit\n\n' + out.map((l) => `- ${l}`).join('\n') + '\n');
  process.exit(code);
};
const cat = (e) => (String(e?.message || e).match(/^[A-Za-z ]+/) || ['error'])[0].trim().split(/\s+/).slice(0, 3).join(' ').slice(0, 30);
process.on('unhandledRejection', (e) => { say(`error: ${cat(e)}`); done(1); });
process.on('uncaughtException', (e) => { say(`error: ${cat(e)}`); done(1); });

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const DAY = 86400e3;
const tally = () => new Map();
const inc = (m, k, by = 1) => m.set(k, (m.get(k) || 0) + by);
const show = (m) => [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
const venue = (p) => (p ? `${p.dex ?? '?'} v${p.v ?? '?'} ${isNum(p.feeTier) ? (p.feeTier * 100).toFixed(2) + '%' : '?'}${p.dynamicFee ? ' dynamic' : ''}` : 'unscored');

const store = openStore();
const live = store.get('live.json'), hist = store.get('history.json'), snapO = store.get('snapshots.json');
if (!live || !hist || !snapO) { say(`data: live ${!!live}, history ${!!hist}, snapshots ${!!snapO}: nothing to audit`); done(1); }
let snaps = new Map();
try { snaps = parseStore(snapO); } catch { snaps = new Map(); }
const gt = unpackGt(snapO.gt), sx = unpackSx(snapO.sx), tv = unpackTv(snapO.tv);
const meta = new Map((live.pools || []).map((p) => [p.id, p]));
const now = hist.t;
say(`data: ${Object.keys(hist.pools || {}).length} pools in history, ${meta.size} scored, ${snaps.size} in the snapshot store; caches: candles ${gt.size}, swap days ${sx.p.size}, TVL readings ${tv.size}; live and history from the same pass: ${live.t === hist.t ? 'yes' : 'no'}`);

const CAP = SANE.maxUsd, HUGE = 1e12;
const quotesOf = new Map(Object.values(CHAINS).map((C) => [C.id, new Set(C.c.quotes.map((q) => q.address))]));
const wethOf = (chain) => CHAINS[chain]?.c.quotes.find((q) => q.symbol === 'WETH')?.address ?? null;
const bookPool = (p) => ({ id: p.id, chain: p.chain, t0: p.t0?.addr, t1: p.t1?.addr, tvl: p.tvlUsd ?? p.mapUsd ?? 0, weth: wethOf(p.chain) });
const book = marketBook([...meta.values()].map(bookPool), gt);
const rateOf = (p) => (p && isNum(p.feeTier) && isNum(p.lpKeeps) && p.feeTier > 0 && p.lpKeeps > 0 ? p.feeTier * p.lpKeeps : null);

// ---- A. the stored history, as published ------------------------------------------------------------------------------
const A = { y: { n: 0, cap: 0, huge: 0, bad: 0, src: tally(), pools: new Set() }, yv: { n: 0, cap: 0, huge: 0, bad: 0, src: tally(), pools: new Set() }, yt: { n: 0, cap: 0, huge: 0, bad: 0, src: tally(), pools: new Set() },
  d: { cap: 0 }, h: { cap: 0 }, misaligned: 0 };
const ft = { both: 0, x1: 0, x10: 0, x100: 0, dust: 0, src1: tally(), src10: tally() };
const fr = { both: 0, x4: 0, x10: 0, zeroVol: 0, src4: tally(), src10: tally() };
const absurdPools = new Set(), absurdDays = [];
for (const [id, h] of Object.entries(hist.pools || {})) {
  const y = Array.isArray(h.y) ? h.y : [], m = meta.get(id), rate = rateOf(m);
  const yv = Array.isArray(h.yv) && h.yv.length === y.length ? h.yv : null, yt = Array.isArray(h.yt) && h.yt.length === y.length ? h.yt : null;
  if ((h.yv && !yv) || (h.yt && !yt)) A.misaligned++;
  y.forEach((r, i) => {
    for (const [k, x, src] of [['y', r[1], r[2]], ['yv', yv?.[i]?.[0], yv?.[i]?.[1]], ['yt', yt?.[i]?.[0], yt?.[i]?.[1]]]) {
      if (x == null) continue;
      const S = A[k];
      if (!isNum(x) || x < 0) { S.bad++; S.pools.add(id); absurdPools.add(id); absurdDays.push({ id, i, k, src }); continue; }
      S.n++;
      if (x > HUGE) S.huge++;
      if (x > CAP) { S.cap++; inc(S.src, src ?? 'none'); S.pools.add(id); absurdPools.add(id); absurdDays.push({ id, i, k, src }); }
    }
    const f = r[1], v = yv?.[i]?.[0], t = yt?.[i]?.[0];
    if (isNum(f) && isNum(t) && t > 0 && f <= CAP && t <= CAP) {
      ft.both++;
      const q = f / t;
      if (q > 1) { ft.x1++; inc(ft.src1, `${r[2]}/${yt[i][1]}`); if (t < SANE.minTvlUsd) ft.dust++; }
      if (q > 10) { ft.x10++; inc(ft.src10, `${r[2]}/${yt[i][1]}`); }
      if (q > 100) ft.x100++;
    }
    if (isNum(f) && f >= SANE.minFeeUsd && isNum(v) && rate && !m?.dynamicFee && f <= CAP && v <= CAP) {
      fr.both++;
      if (v === 0) fr.zeroVol++;
      else {
        const q = f / (v * rate);
        if (q > 4) { fr.x4++; inc(fr.src4, `${r[2]}/${yv[i][1]}`); }
        if (q > 10) { fr.x10++; inc(fr.src10, `${r[2]}/${yv[i][1]}`); }
      }
    }
  });
  for (const r of h.d || []) if ([r[2], r[3]].some((x) => x != null && (!isNum(x) || x > CAP))) A.d.cap++;
  for (const r of h.h || []) if (r[3] != null && (!isNum(r[3]) || r[3] > CAP)) A.h.cap++;
}
for (const k of ['y', 'yv', 'yt']) {
  const S = A[k];
  say(`stored ${k}: ${S.n} figures; above $1e12 ${S.huge}, above $50B ${S.cap} (by source ${show(S.src)}), not a finite number or below 0 ${S.bad}; in ${S.pools.size} pools`);
}
say(`stored chart rows above $50B or not finite: daily ${A.d.cap}, hourly ${A.h.cap}; pools whose yv or yt is not aligned to y: ${A.misaligned}`);
say(`stored fees vs end TVL (both read, sane, TVL > 0): ${ft.both} days; fees above the TVL ${ft.x1} (fee/TVL source ${show(ft.src1)}; TVL under $1,000 on ${ft.dust}), above 10× ${ft.x10} (${show(ft.src10)}), above 100× ${ft.x100}`);
say(`stored fees vs volume × LP fee rate (fees ≥ $10, volume read, static-fee pools): ${fr.both} days; volume 0 ${fr.zeroVol}; above 4× ${fr.x4} (fee/volume source ${show(fr.src4)}), above 10× ${fr.x10} (${show(fr.src10)})`);

// ---- B. why: each absurd figure's valuation, again from the caches ----------------------------------------------------
const raw = (s) => [...(s?.h || []), ...(s?.d || []), ...(s?.y?.r || [])];
const exOf = (s) => {
  const ex = new Map(s?.y?.f || []), by = dayRows(raw(s));
  for (const [b, r] of by) { const x = exactDay(r, by.get(b + 1)); if (x) ex.set(b * DAY, x); }
  return ex;
};
// the figure's [q, px] in the caches: a swap day's fees or volume, the counters' day, the TVL reading
const figureOf = (id, k, src, t, ex) => {
  if (k === 'yt') { const r = tv.get(id)?.d.get(t); return r ? [r[0], r[1]] : null; }
  if (src === 's') { const r = sx.p.get(id)?.d.get(t); return r ? (k === 'yv' ? (isNum(r[2]) ? [r[2], r[1]] : null) : [r[0], r[1]]) : null; }
  if (src === 'x') return ex.get(t) ?? null;
  return null;
};
const B = { pools: absurdPools.size, venues: tally(), dec18: 0, decDiff: 0, side: tally(), path: tally(), close: tally(), extreme: 0, farNow: 0, ref: 0, refOff: 0, refIn: 0, coarse: 0, noFig: 0, recomputed: 0, match: 0, est: 0, cand: 0 };
for (const id of absurdPools) {
  const m = meta.get(id);
  inc(B.venues, venue(m));
  if (m && (m.t0?.dec !== 18 || m.t1?.dec !== 18)) B.dec18++;
  if (m && m.t0?.dec !== m.t1?.dec) B.decDiff++;
  const e = gt.get(id);
  inc(B.side, e && !isNum(e.miss) ? (e.b === 0 ? 'token0' : e.b === 1 ? 'token1' : 'unknown') : 'no candles');
}
const exCache = new Map();
for (const a of absurdDays) {
  const h = hist.pools[a.id], m = meta.get(a.id), t = h.y[a.i][0], e = gt.get(a.id), days = e && !isNum(e.miss) ? e.days : new Map();
  if (a.src === 'e' || a.src === 'g') { B.est++; continue; }
  if (!exCache.has(a.id)) exCache.set(a.id, exOf(snaps.get(a.id)));
  const fig = figureOf(a.id, a.k, a.src, t, exCache.get(a.id));
  if (!fig || !m) { B.noFig++; continue; }
  const close = closeNear(days, t), side = e?.b ?? null;
  const val = { close, side, d0: m.t0?.dec, d1: m.t1?.dec, usd0: m.t0?.usd ?? null, usd1: m.t1?.usd ?? null, pxNow: m.price ?? null };
  const v = exactValue(fig, val);
  inc(B.path, close && side === 1 ? 'the close of token1' : close && side === 0 && v?.pxH ? 'the close of token0 ÷ the pool price' : isNum(val.usd1) && val.usd1 > 0 ? "token1's price today" : "token0's price today ÷ the pool price now");
  inc(B.close, close ? (close.same ? 'same day' : 'within 3 days') : 'none');
  if (v) { B.recomputed++; const stored = a.k === 'y' ? h.y[a.i][1] : h[a.k][a.i][0]; if (isNum(stored) && Math.abs(v.usd / stored - 1) < 0.01) B.match++; }
  if (isNum(fig[1]) && fig[1] > 0 && Math.abs(Math.log(fig[1]) / Math.log(1.0001)) > 800000) B.extreme++;
  if (v?.pxH && isNum(m.price) && m.price > 0 && (v.pxH / m.price > 100 || v.pxH / m.price < 0.01)) B.farNow++;
  const mk = book.pxOn(bookPool(m), t);
  if (mk != null) { B.ref++; if (offMarket(v, mk) === true) B.refOff++; else B.refIn++; }
  const q = quotesOf.get(m.chain) || new Set();
  if (offMarket(v, null, { q0: q.has(m.t0?.addr), q1: q.has(m.t1?.addr), usd0: m.t0?.usd ?? null, usd1: m.t1?.usd ?? null }) === true) B.coarse++;
}
say(`absurd figures (above $50B or not finite): ${absurdDays.length} in ${B.pools} pools; pools by venue and tier: ${show(B.venues)}; pools with a token not of 18 decimals ${B.dec18}, with the two tokens' decimals different ${B.decDiff}; GeckoTerminal base side: ${show(B.side)}`);
say(`absurd figures, valued again from the caches: ${B.recomputed} (the stored figure reproduced within 1%: ${B.match}; estimates or candles ${B.est}; not in the caches ${B.noFig}); valuation path: ${show(B.path)}; candle close: ${show(B.close)}`);
say(`absurd figures' pool price: at an extreme tick (beyond ±800,000) ${B.extreme}; over 100× from the pool's price now ${B.farNow}; a market reference that day ${B.ref} (more than 10% off it ${B.refOff}, within ${B.refIn}); a quote token valued at over 10× or under a tenth of its price today ${B.coarse}`);

// ---- C. the gates on every pool: the same caches valued again, as the scan does with lib/sanity.mjs ---------------------
const C = { pools: 0, skipped: 0, touched: 0, touchedAbsurd: 0, f: tally(), v: tally(), t: tally(), fell: 0, judged: 0, refDays: 0, left: 0, rebuilt: 0, same: 0, sameGated: 0, refused: 0, refusedElsewhere: 0, poolsElsewhere: 0 };
const dev = { n: 0, in2: 0, in10: 0, in50: 0, over50: 0 };
for (const [id, h] of Object.entries(hist.pools || {})) {
  const m = meta.get(id), s = snaps.get(id);
  if (!m || !s || !Array.isArray(h.y)) { C.skipped++; continue; }
  C.pools++;
  const reachMs = isNum(CHAINS[m.chain]?.archiveDays) ? CHAINS[m.chain].archiveDays * DAY : null, rate = rateOf(m), q = quotesOf.get(m.chain) || new Set();
  const pool = { d0: m.t0?.dec, d1: m.t1?.dec, usd0: m.t0?.usd ?? null, usd1: m.t1?.usd ?? null, pxNow: m.price ?? null };
  const P = bookPool(m), mkt = (t) => book.pxOn(P, t);
  const gate = { mkt: (t) => { const x = mkt(t); return x; }, quotes: { q0: q.has(m.t0?.addr), q1: q.has(m.t1?.addr), usd0: pool.usd0, usd1: pool.usd1 } };
  // without the gates first: does the probe rebuild what the loop stored?
  const fy0 = feeYear({ series: s, gt: gt.get(id) ?? null, sx: sx.p.get(id) ?? null, now, reachMs, pool: { ...pool, rate, dyn: !!m.dynamicFee, createdAt: m.createdAt } });
  const same = (rows) => rows.filter((r, i) => { const o = h.y[i]; return o && o[0] === r[0] && o[2] === r[2] && ((o[1] == null && r[1] == null) || (isNum(o[1]) && isNum(r[1]) && Math.abs(o[1] - r[1]) <= 1e-3 * Math.max(1, Math.abs(o[1])))); }).length;
  C.rebuilt += fy0.y.length; C.same += same(fy0.y);
  const fy = feeYear({ series: s, gt: gt.get(id) ?? null, sx: sx.p.get(id) ?? null, now, reachMs, pool: { ...pool, rate, dyn: !!m.dynamicFee, createdAt: m.createdAt }, gate });
  const vt = volTvlYear({ y: fy.y, gt: gt.get(id) ?? null, sx: sx.p.get(id) ?? null, tv: tv.get(id) ?? null, now, reachMs, pool: { ...pool, v: m.v }, gate });
  const cg = gatePool({ fy, vt, rate, dyn: !!m.dynamicFee });
  C.sameGated += same(cg.y);
  let refused = 0;
  for (const c of CODES) {
    const f = cg.n.f[c] || 0, v = cg.n.v[c] || 0, t = cg.n.t[c] || 0;
    inc(C.f, c, f); inc(C.v, c, v); inc(C.t, c, t); refused += f + v + t;
  }
  C.fell += cg.n.fell; C.judged += cg.n.judged; C.refDays += cg.n.refDays;
  if (refused) { C.touched++; C.refused += refused; if (absurdPools.has(id)) C.touchedAbsurd++; else { C.poolsElsewhere++; C.refusedElsewhere += refused; } }
  for (const [rows, at] of [[cg.y, 1], [cg.yv, 0], [cg.yt, 0]]) for (const r of rows || []) if (r[at] != null && (!isNum(r[at]) || r[at] > CAP)) C.left++;
  // how far the exact figures' pool prices sit from the market that day, where there is a reference
  const ex = exOf(s), e = gt.get(id), days = e && !isNum(e.miss) ? e.days : new Map();
  for (const r of h.y) {
    const t = r[0], mk = mkt(t);
    if (mk == null) continue;
    for (const fig of [ex.get(t), sx.p.get(id)?.d.get(t), tv.get(id)?.d.get(t)]) {
      if (!fig || !isNum(fig[1]) || !(fig[1] > 0) || fig[0] === 0) continue;
      const pxH = fig[1] * 10 ** ((pool.d0 ?? 0) - (pool.d1 ?? 0)), d = Math.abs(pxH / mk - 1);
      dev.n++; if (d <= 0.02) dev.in2++; else if (d <= 0.1) dev.in10++; else if (d <= 0.5) dev.in50++; else dev.over50++;
    }
    void days;
  }
}
say(`gates on every pool (the caches valued again): ${C.pools} pools (${C.skipped} not scored or no snapshots); the stored fee rows match the rebuild without gates on ${C.same} of ${C.rebuilt} days, with the gates on ${C.sameGated}`);
say(`gates refuse: fees ${show(C.f)}; volume ${show(C.v)}; TVL ${show(C.t)}; ${C.fell} days fell back to the next source; in ${C.touched} pools (${C.touchedAbsurd} of them with an absurd stored figure; ${C.poolsElsewhere} others, ${C.refusedElsewhere} figures)`);
say(`after the gates: figures above $50B or not finite ${C.left}; exact figures judged ${C.judged}, with a market reference that day ${C.refDays}`);
say(`exact figures' pool price against the market that day (${dev.n} with a reference): within 2% ${dev.in2}, 2–10% ${dev.in10}, 10–50% ${dev.in50}, over 50% ${dev.over50}`);

// ---- D. the read-side gate on the stored rows (what a reader of the published history refuses without the caches) -----
const R = { f: tally(), v: tally(), t: tally(), pools: 0 };
for (const [id, h] of Object.entries(hist.pools || {})) {
  const m = meta.get(id), g = gateStored(h, { rate: rateOf(m), dyn: !!m?.dynamicFee });
  if (!g.n) continue;
  let any = 0;
  for (const k of ['f', 'v', 't']) for (const c of CODES) { inc(R[k], c, g.n[k][c]); any += g.n[k][c]; }
  if (any) R.pools++;
}
say(`read-side gate on the stored rows (no caches): fees ${show(new Map([...R.f].filter(([, v]) => v)))}; volume ${show(new Map([...R.v].filter(([, v]) => v)))}; TVL ${show(new Map([...R.t].filter(([, v]) => v)))}; in ${R.pools} pools`);
done(0);
