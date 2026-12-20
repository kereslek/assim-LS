// The APR audit probe's section F (scripts/aprcheck.mjs, diag.yml part "apr"; GitHub Actions only): the fixes of 15 Dec 2026
// run on each named public pool's own data, since the live loop runs the pinned code and this job runs this branch's.
//   F1 the exact-day cache (snapshots.json sx, opened read-only in the job) for the pool: what it holds in the window, which
//      days the windows count and why not
//   F2 the exact-day reader itself (lib/exactfees.mjs exactFeesChain) on public chain data for the window's days, from an
//      empty cache, against the probe's own swap maths
//   F3 σ from the market's hourly prices (lib/history.mjs hourlyHistory, DefiLlama period=1h) and the windows recomputed
//      (lib/windows.mjs) from the stored rows: the old code's way (the pool's own hours, the counters after the exact days)
//      and the new (the market's hours, the swap replay after them), each with the same inputs
//   F4 the last 24 hours by hour: the counters (Δ fee growth × the interval's liquidity) against the swaps, and how far the
//      liquidity the swaps met moved within each hour
//   F5 (20 Dec 2026) the reader with its explorer fallback (lib/etherscan.mjs makeExplorerLogs, ETHERSCAN_KEY) on the pool's
//      missing window days, each marked tried once as the live cache's tries mark them, the loop's pass size: the days filled,
//      the explorer's calls and cross-check, each filled day against this script's own swap maths, and the windows' 30-day LP
//      fees a day before and after (the new code's windows, the same inputs). F0's two passes run with the fallback too.
//   F6 (20 Dec 2026, the owner's "Use day prices") the same windows with every fee at its own day's market price (lib/windows.mjs
//      DAYPX; the tokens' USD paths from DefiLlama's hourly and daily charts, lib/history.mjs usdPath) against today's prices:
//      LP fees a day, fee APR, net, the top-3 share and netEx3, the gem, on F3's days and (with the fallback) F5's
// Public market data of these public pools only: USD figures, ratios, counts, dates. Never a wallet, a position or anything
// about the owner. makeFixCheck(env) → fixCheck({ t, X, CH, C, id, v4, key, dec, sNow, pf, nib, swaps, extras, band,
// tsOfBlock, ind }) with the probe's own per-pool values (scripts/aprcheck.mjs section I).
import { CHAINS } from '../lib/chains.mjs';
import { ZERO } from '../lib/pools.mjs';
import { makeBudget } from '../lib/budget.mjs';
import { windowDays, exactFeesChain, chainIo, emptyCache, replayOf, existedBefore, planDays, explorerLine, FILTER_TOPICS } from '../lib/exactfees.mjs';
import { makeExplorerLogs, EXPLORER } from '../lib/etherscan.mjs';
import { windowSeries } from '../lib/feehist.mjs';
import { marketBook } from '../lib/sanity.mjs';
import { allWindows, sigmaHours, gemWarnings, replayCheck, PARTS as WPARTS } from '../lib/windows.mjs';
import { hourlyHistory, hourlyPath, dailyHistory, ratioAt, usdPath } from '../lib/history.mjs';
import { DEFAULTS as CONFIG0 } from '../lib/config.mjs';
import { markouts } from '../lib/flow.mjs';
import { swapFees } from '../lib/swaps.mjs';

const DAY = 86400e3, TICKET = 1000;
const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const day = (t) => new Date(t).toISOString().slice(5, 10);
const usd = (x) => (!isNum(x) ? '—' : Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : Math.abs(x) >= 1e4 ? `$${(x / 1e3).toFixed(1)}K` : Math.abs(x) >= 100 ? `$${x.toFixed(0)}` : `$${x.toFixed(2)}`);
const pc = (x, d = 1) => (!isNum(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const r2 = (x, d = 2) => (!isNum(x) ? '—' : x.toFixed(d));
const lower = (a) => String(a || '').toLowerCase();
const median = (a) => { const s = a.filter(isNum).sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };

// env: { say, live, sx, gt, snaps, getJson, NOW, TODAY, NDAYS, dayOf (X, block) → UTC day ms, fsum (the summary's lines),
//        chainIoOf? (tests: a fake chainIo) }
export function makeFixCheck({ say, live, sx, gt, snaps, getJson, NOW, TODAY, NDAYS, dayOf, fsum, audited = new Map(), chainIoOf = chainIo, esKey = process.env.ETHERSCAN_KEY || '', explorerOf = null }) {
  let f0done = false;
  // the explorer as the scan makes it (a pass's caps, its own count of the day's calls); tests give a fake
  const mkExplorer = (CH) => (explorerOf ? explorerOf(CH) : esKey && EXPLORER.chains.includes(CH.id) ? makeExplorerLogs({ getJson, key: esKey, chainId: CH.etherscan, poolManager: CH.c.v4PoolManager, topics: FILTER_TOPICS }) : null);
  // the cross-check's candidates: the pass's pools of the chain, their swaps a day (live.json's 24 h window)
  const xcOf = (CH, not = new Set()) => (live?.pools || []).filter((x) => x.chain === CH.id && !not.has(x.id)).map((x) => ({ id: x.id, v: x.v, dex: x.dex, fee: x.v === 3 && isNum(x.feeTier) ? Math.round(x.feeTier * 1e6) : null, createdAt: null, w: x.w?.['24h']?.swaps ?? null }));
  const seenOf = (pid) => { let m = null; const sr = snaps?.get(pid); for (const r of [...(sr?.d || []), ...(sr?.h || [])]) if (r.sqrtPriceX96 != null && BigInt(r.sqrtPriceX96) > 0n && isNum(r.t) && (m == null || r.t < m)) m = r.t; return m; };
  // F0: the live cache's window coverage, the order the pinned code asks in, and two passes of this branch's reader on a copy
  async function readerPasses({ CH, X, winDays }) {
    const lp = (live.pools || []).filter((x) => x.chain === CH.id);
    const pools = lp.map((x) => ({ id: x.id, v: x.v, dex: x.dex, fee: x.v === 3 && isNum(x.feeTier) ? Math.round(x.feeTier * 1e6) : null, createdAt: isNum(x.createdAt) ? x.createdAt : null, seenAt: seenOf(x.id), w: x.w?.['24h']?.swaps ?? null }));
    const copy = () => { const c = emptyCache(); for (const x of pools) { const e = sx.p.get(x.id); if (e) c.p.set(x.id, { c: e.c, t: e.t, d: new Map(e.d), s0: e.s0 ?? null }); } c.b.set(CH.id, new Map(sx.b.get(CH.id) || [])); c.u = new Map(sx.u || []); return c; };
    const held = (c) => { let h = 0, poss = 0, short = 0, oldest = []; for (const x of pools) { const e = c.p.get(x.id); const f = Math.max(isNum(x.createdAt) ? Math.floor(x.createdAt / DAY) * DAY : -Infinity, isNum(x.seenAt) ? Math.floor(x.seenAt / DAY) * DAY + DAY : -Infinity); const ds = winDays.filter((d) => d >= f); poss += ds.length; const n = ds.filter((d) => e?.d?.has(d)).length; h += n; if (n < ds.length) short++; const o = e?.d?.size ? Math.min(...e.d.keys()) : null; if (o != null) oldest.push(o); } oldest.sort((a, b) => a - b); return { h, poss, short, oldest: oldest.length ? `${day(oldest[0])} / ${day(oldest[Math.floor(oldest.length / 2)])}` : '—' }; };
    const c0 = copy(), h0 = held(c0);
    say(`F0 the live exact-day cache, ${pools.length} ${CH.id} pools: ${h0.h} of ${h0.poss} window pool-days held (since each pool's first stored state); ${h0.short} pools short of their window; the oldest held day min / median ${h0.oldest}; tries remembered ${c0.u.size}`);
    const today = Math.floor(NOW / DAY), last = NOW >= today * DAY + 30 * 60e3 ? today - 1 : today - 2;
    const old = planDays(pools, c0, { last, first: today - 365, recent: 0 });
    const desc = (j) => `${day(j.day)} v${j.v} ${j.pools.length} pool${j.pools.length > 1 ? 's' : ''} ${j.pools.reduce((a, x) => a + (x.w ?? 0), 0)} swaps/d (max ${Math.max(...j.pools.map((x) => x.w ?? 0))})`;
    say(`F0 the pinned code's order (newest first alone): ${old.jobs.length} jobs for ${old.wanted} pool-days; first: ${old.jobs.slice(0, 8).map(desc).join(' · ')}`);
    for (const [aid, label] of audited) { if (!pools.some((x) => x.id === aid)) continue; const k = old.jobs.findIndex((j) => j.pools.some((x) => x.id === aid)); say(`F0 ${label}: its first job is number ${k < 0 ? '— (nothing missing)' : k + 1} of ${old.jobs.length} in that order`); }
    const c = copy(), before = new Map(pools.map((x) => [x.id, c.p.get(x.id)?.d.size ?? 0]));
    for (let pass = 1; pass <= 2; pass++) {
      const budget = makeBudget({ ...(CH.caps?.exact || {}) }), calls = [];
      const io0 = chainIoOf(CH, { budget, head: X.head });
      const dayOfB = (b) => { for (const [t0, x] of X.bound) { const nx = X.bound.get(t0 + DAY); if (b >= x && (nx == null || b < nx)) return t0; } return null; };
      const io = { ...io0, logs: async (v, ids, a, z, o) => { const t0 = Date.now(), r = await io0.logs(v, ids, a, z, o); calls.push(`${dayOfB(a) == null ? '?' : day(dayOfB(a))} v${v} ${ids.length}p ${ids.reduce((s0, i) => s0 + (pools.find((x) => x.id === i)?.w ?? 0), 0)} sw/d → ${r == null ? 'unread' : r.length + ' logs'} ${Math.round((Date.now() - t0) / 1000)} s`); return r; } };
      const explorer = mkExplorer(CH);
      const st = await exactFeesChain({ chain: CH.id, pools, cache: c, now: NOW, io, budget, explorer });
      if (st.ex) say(`F0   ${explorerLine([st]).line}`);
      say(`F0 this branch's reader, pass ${pass} (the live cap ${budget.note()}): ${st.added} pool-days in ${st.read} of ${st.jobs} jobs read (${st.unread} unread${Object.keys(st.why).length ? `: ${Object.entries(st.why).map(([k, n]) => `${k} ${n}`).join(', ')}` : ''}; ${st.left} left${st.stopped ? ` by ${st.stopped}` : ''}; past the job cap ${st.long}; false first days dropped ${st.healed}); tries remembered ${c.u.size}`);
      say(`F0   its log reads: ${calls.slice(0, 12).join(' · ') || 'none'}${calls.length > 12 ? ` · +${calls.length - 12} more` : ''}`);
    }
    const h1 = held(c);
    const gained = pools.filter((x) => (c.p.get(x.id)?.d.size ?? 0) > before.get(x.id));
    say(`F0 after the two passes: ${h1.h} of ${h1.poss} window pool-days held (+${h1.h - h0.h}); pools short of their window ${h1.short}; ${gained.length} pools gained days; the audited ones: ${[...audited].filter(([aid]) => pools.some((x) => x.id === aid)).map(([aid, label]) => `${label} +${(c.p.get(aid)?.d.size ?? 0) - (before.get(aid) ?? 0)}`).join(', ') || 'none'}`);
  }
  return fixCheck;
  async function fixCheck({ t, X, CH, C, id, v4, key, dec, sNow, pf, nib, swaps, extras, band, tsOfBlock, ind }) {
    say(`--- F ${t.label} ---`);
    // a pool absent from the pass: its record from chain reads (section I): tokens, decimals, USD at this price, fee settings;
    // no live windows or checks (the gem reads none of them, so its "not run" penalties are not applied)
    const synth = () => {
      if (!t.absent || !ind?.usd || !key) return null;
      const [s0, s1] = String(t.want?.pair || '').split('/');
      const whole = (i) => (v4 ? (pf[i] + sNow.lpFee - (pf[i] * sNow.lpFee) / 1e6) / 1e6 : key.fee / 1e6);
      const keep = (i) => (v4 ? (sNow.lpFee * (1 - pf[i] / 1e6)) / 1e6 / whole(i) : nib[i] ? 1 - 1 / nib[i] : 1);
      return { id, chain: t.chain, v: t.v, pair: t.want.pair, t0: { sym: s0, addr: lower(key.t0), dec: dec[0], usd: ind.usd[0] }, t1: { sym: s1, addr: lower(key.t1), dec: dec[1], usd: ind.usd[1] },
        feeTier: whole(0), lpKeeps: (keep(0) + keep(1)) / 2, routeTier: null, hooks: v4 && !/^0x0{40}$/i.test(String(key.hooks || '')) ? key.hooks : null,
        checks: [], w: {}, shape: { walls: null }, cex: {}, offMarket: null, tvlUsd: null, mapUsd: null, createdAt: null, synthetic: true };
    };
    const p = t.s ?? synth();
    if (!p) { say('F: not in the scanner\'s pass, and no pool record made'); return; }
    if (p.synthetic) say(`F the pool's record from chain reads: tier ${pc(p.feeTier, 4)}, LPs keep ${pc(p.lpKeeps, 1)}, ${p.t0.sym} ${usd(p.t0.usd)}, ${p.t1.sym} ${usd(p.t1.usd)}; no live windows or checks`);
    const d0 = p.t0?.dec, d1 = p.t1?.dec, u0 = p.t0?.usd, u1 = p.t1?.usd;
    const usdAt = (a0, a1) => (isNum(u0) && isNum(u1) && Number.isInteger(d0) && Number.isInteger(d1) && isNum(a0) && isNum(a1) ? (a0 / 10 ** d0) * u0 + (a1 / 10 ** d1) * u1 : null);
    const lpPipsOf = (s0) => (v4 ? Math.max(0, s0.fee - pf[s0.in]) : key.fee * (nib[s0.in] ? 1 - 1 / nib[s0.in] : 1));
    // this script's exact LP fees per UTC day, raw per token (each swap's own fee, v4 donations / v3 flash loans to the LPs)
    const iRaw = new Map();
    for (const s0 of swaps || []) { const d = dayOf(X, s0.block); if (d == null || s0.in == null) continue; const a = iRaw.get(d) || [0, 0]; a[s0.in] += (Number(s0.amountIn) * lpPipsOf(s0)) / 1e6; iRaw.set(d, a); }
    for (const x of extras || []) { const d = dayOf(X, x.block); if (d == null) continue; const a = iRaw.get(d) || [0, 0]; for (const i of [0, 1]) { const amt = Number(x.paid[i]); if (amt > 0) a[i] += amt * (v4 ? 1 : nib[i] ? 1 - 1 / nib[i] : 1); } iRaw.set(d, a); }
    const iUsd = (d) => (swaps ? (iRaw.has(d) ? usdAt(...iRaw.get(d)) : 0) : null);
    const winDays = [...X.bound.keys()].filter((d) => d >= TODAY - NDAYS * DAY && d < TODAY).sort((a, b) => a - b);

    // ---- F1 the exact-day cache ----
    const weth = lower(C.quotes.find((q) => q.symbol === 'WETH').address);
    const book = gt ? marketBook((live?.pools || []).map((x) => ({ id: x.id, chain: x.chain, t0: x.t0?.addr, t1: x.t1?.addr, tvl: x.tvlUsd ?? x.mapUsd ?? 0, weth: lower(CHAINS[x.chain]?.c?.quotes?.find((q) => q.symbol === 'WETH')?.address) })), gt) : null;
    const mP = { id: p.id, chain: p.chain, t0: p.t0?.addr, t1: p.t1?.addr, tvl: p.tvlUsd ?? p.mapUsd ?? 0, weth };
    const mkt = (d) => (book ? book.pxOn(mP, d) : null);
    const e = sx?.p.get(p.id) ?? sx?.p.get(id) ?? null;
    const exNow = e ? windowDays(e, { d0, d1, mkt, from: TODAY - 32 * DAY }) : new Map();
    const kinds = { split: 0, q: 0, zero: 0 }, gate = { kept: 0, noRef: 0, off: 0, bad: 0 };
    const verdict = new Map();
    for (const d of winDays) {
      const v = e?.d?.get(d);
      if (!v) { verdict.set(d, { kind: 'none' }); continue; }
      const [q, px] = v, split = isNum(v[3]) && isNum(v[4]);
      const kind = split ? 'split' : q === 0 ? 'zero' : 'q';
      kinds[kind]++;
      let why = exNow.has(d) ? 'kept' : 'bad';
      if (!exNow.has(d) && kind === 'q') { const m = mkt(d), pxH = isNum(px) ? px * 10 ** (d0 - d1) : null; why = !isNum(m) || !(m > 0) ? 'noRef' : isNum(pxH) && Math.abs(pxH / m - 1) > 0.1 ? 'off' : 'bad'; verdict.set(d, { kind, why, off: isNum(m) && isNum(pxH) ? pxH / m : null }); }
      else verdict.set(d, { kind, why });
      gate[why]++;
      if (split) verdict.get(d).usd = usdAt(v[3], v[4]);
      else if (isNum(q)) verdict.get(d).usd = usdAt(0, q);
    }
    const fsrc = ['24h', '7d', '30d'].map((k) => `${k} ${JSON.stringify(p.w?.[k]?.feeSrc ?? null)}`).join(' · ');
    say(`F1 exact-day cache: ${e ? `${winDays.filter((d) => e.d.has(d)).length} of the window's ${winDays.length} days held (split ${kinds.split}, token1 total only ${kinds.q}, zero ${kinds.zero}); first possible day (s0) ${isNum(e.s0) ? day(e.s0) : 'none'}; held in all ${e.d.size} days, the oldest ${e.d.size ? day(Math.min(...e.d.keys())) : '—'}; last scanned ${isNum(e.t) ? new Date(e.t).toISOString().slice(0, 16) : '—'}` : 'NO ENTRY for this pool'}`);
    // the pool's first stored state with a price (what the scan now passes the reader as seenAt)
    const sr = snaps?.get(t.id) || snaps?.get(p.id);
    let seenAt = null; for (const r of [...(sr?.d || []), ...(sr?.h || [])]) if (r.sqrtPriceX96 != null && BigInt(r.sqrtPriceX96) > 0n && isNum(r.t) && (seenAt == null || r.t < seenAt)) seenAt = r.t;
    const contra = e && isNum(e.s0) ? existedBefore({ seenAt, createdAt: p.createdAt ?? null }, e, e.s0) : null;
    say(`F1 the pool's first stored state ${isNum(seenAt) ? new Date(seenAt).toISOString().slice(0, 10) : '—'}; its first possible day (s0) ${e && isNum(e.s0) ? `${day(e.s0)}: ${contra ? 'CONTRADICTED (the reader now drops it and reads the days before)' : 'consistent'}` : 'none'}`);
    say(`F1 the windows count ${gate.kept} of them; left to the counters: no market reference ${gate.noRef}, pool price off market ${gate.off}, other ${gate.bad}; live feeSrc ${fsrc}`);
    say('F1 day  | cache | cache $ (pass prices) | windows | exact $ here (pass prices) | cache ÷ exact | stored counters $');
    for (const d of winDays) {
      const v = verdict.get(d) || { kind: 'none' }, ex = iUsd(d), sr = t.sDays?.get(d)?.usd;
      say(`F1 ${day(d)} | ${v.kind.padEnd(5)} | ${usd(v.usd).padStart(8)} | ${(v.why ?? '—').padEnd(5)}${isNum(v.off) ? ` ×${r2(v.off, 3)}` : ''} | ${usd(ex).padStart(8)} | ${r2(isNum(v.usd) && ex > 0 ? v.usd / ex : null)} | ${usd(sr)}`);
    }

    // ---- F0 (once, Ethereum) the reader's pass on a copy of the live cache: what it asks first, what it gets ----
    if (CH.id === 'ethereum' && !f0done && sx && live) { f0done = true; await readerPasses({ CH, X, winDays }); }

    // ---- F2 the exact-day reader on this pool's missing days (a copy of its cache entry, so only those are asked) ----
    if (CH.id === 'ethereum' && process.env.APR_F2 !== '0') {
      const cache = emptyCache();
      cache.b.set(CH.id, new Map(X.bound));
      if (e) cache.p.set(id, { c: CH.id, t: NOW, d: new Map(e.d), s0: e.s0 ?? null });
      const missing = winDays.filter((d) => !e?.d?.has(d)).length;
      // passes of the live loop's size (lib/chains.mjs caps.exact), the tries carried from one to the next as sx u carries them
      const passes = Number(process.env.APR_F2_PASSES) > 0 ? Number(process.env.APR_F2_PASSES) : 4, per = [];
      let both = 0, sumR = 0, sumI = 0, far = 0, oldest = null;
      for (let k = 0; k < passes; k++) {
        const budget = makeBudget({ ...(CH.caps?.exact || { ms: 60e3, calls: 600 }) });
        const st2 = await exactFeesChain({ chain: CH.id, pools: [{ id, v: t.v, dex: 'uniswap', fee: v4 ? null : key.fee, createdAt: null, seenAt, w: null }], cache, now: NOW, io: chainIoOf(CH, { budget, head: X.head }), budget, days: NDAYS });
        per.push(`+${st2.added} (${st2.long} past the cap, ${st2.unread} unread, ${budget.note()})`);
      }
      const e2 = cache.p.get(id);
      for (const d of winDays) { if (e?.d?.has(d)) continue; const v = e2?.d.get(d); if (!v) continue; oldest = oldest == null ? d : Math.min(oldest, d); const u = isNum(v[3]) && isNum(v[4]) ? usdAt(v[3], v[4]) : usdAt(0, v[0]); const ex = iUsd(d); if (isNum(u) && isNum(ex)) { both++; sumR += u; sumI += ex; if (ex > 0 && Math.abs(u / ex - 1) > 0.02) far++; } }
      const got = winDays.filter((d) => !e?.d?.has(d) && e2?.d?.has(d)).length;
      say(`F2 the reader on this pool's ${missing} missing window days, ${passes} passes of the loop's size: ${per.join(' · ')}; ${got} of ${missing} read; the oldest ${oldest == null ? '—' : day(oldest)}; reader ${usd(sumR)} vs this script ${usd(sumI)} on ${both} days (× ${r2(sumI > 0 ? sumR / sumI : null, 3)}), days off by > 2%: ${far}`);
    }

    // ---- F5 the reader with the explorer's fallback on the same missing days (a copy of the entry, each missing day tried once) ----
    let f5 = null;
    if (CH.id === 'ethereum' && process.env.APR_F5 !== '0' && mkExplorer(CH)) try {
      const cache = emptyCache();
      cache.b.set(CH.id, new Map(X.bound));
      if (e) cache.p.set(id, { c: CH.id, t: NOW, d: new Map(e.d), s0: e.s0 ?? null });
      const miss5 = winDays.filter((d) => !e?.d?.has(d));
      for (const d of miss5) cache.u.set(`${id}|${d}`, Math.max(1, sx?.u?.get(`${id}|${d}`) ?? 0));
      const pool5 = { id, v: t.v, dex: 'uniswap', fee: v4 ? null : key.fee, createdAt: null, seenAt, w: p.w?.['24h']?.swaps ?? null };
      const xcPools = xcOf(CH, new Set([id, ...audited.keys()]));
      const passes = Number(process.env.APR_F5_PASSES) > 0 ? Number(process.env.APR_F5_PASSES) : 3, per = [];
      for (let k = 0; k < passes && miss5.some((d) => !cache.p.get(id)?.d.has(d)); k++) {
        const budget = makeBudget({ ...(CH.caps?.exact || { ms: 60e3, calls: 600 }) }), explorer = mkExplorer(CH);
        const st5 = await exactFeesChain({ chain: CH.id, pools: [pool5], cache, now: NOW, io: chainIoOf(CH, { budget, head: X.head }), budget, days: NDAYS, explorer, xcPools });
        per.push(`pass ${k + 1}: +${st5.added} (${st5.unread} unread, ${st5.left} left; RPC ${budget.note()}); ${explorerLine([st5])?.line ?? 'no explorer'}`);
      }
      const e5 = cache.p.get(id);
      let both = 0, sumR = 0, sumI = 0, far = 0;
      for (const d of miss5) { const v = e5?.d.get(d); if (!v) continue; const u = isNum(v[3]) && isNum(v[4]) ? usdAt(v[3], v[4]) : usdAt(0, v[0]); const ex = iUsd(d); if (isNum(u) && isNum(ex)) { both++; sumR += u; sumI += ex; if (ex > 0 && Math.abs(u / ex - 1) > 0.02) far++; } }
      const filled = miss5.filter((d) => e5?.d?.has(d)).length;
      for (const l of per) say(`F5 ${l}`);
      say(`F5 the reader with the explorer's fallback on this pool's ${miss5.length} missing window days: ${filled} of ${miss5.length} filled; filled days ${usd(sumR)} vs this script ${usd(sumI)} on ${both} days (× ${r2(sumI > 0 ? sumR / sumI : null, 3)}), days off by > 2%: ${far}`);
      f5 = { e5, filled, missing: miss5.length };
    } catch (err) { say(`F5 broke: ${String(err?.message || err).replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).slice(0, 4).join(' ')}`); }

    // ---- F3 σ from the market's hours, and the windows recomputed ----
    const keyOfT = (a) => `${CH.coingecko}:${lower(a) === ZERO ? weth : lower(a)}`;
    const k0 = keyOfT(p.t0?.addr), k1 = keyOfT(p.t1?.addr);
    const hh = await hourlyHistory(getJson, [k0, k1], { budget: makeBudget({ ms: 60e3, calls: 24 }) });
    const desc = (k, sym) => { const a = hh.series.get(k); if (!a?.length) return `${sym} unread`; const gaps = a.slice(1).map((x, i) => x.t - a[i].t).sort((x, y) => x - y); return `${sym} ${a.length} points over ${r2((a.at(-1).t - a[0].t) / 86400, 1)} d, spacing median ${r2(gaps[Math.floor(gaps.length / 2)] / 60, 0)} min (max ${r2(gaps.at(-1) / 3600, 1)} h), last ${new Date(a.at(-1).t * 1000).toISOString().slice(5, 16)}`; };
    const path = hourlyPath(hh.series.get(k0), hh.series.get(k1));
    // the scan's own market path for the gate (scripts/scan.mjs p.mktPath: DefiLlama's daily chart, token0's moments)
    let dailyPath = null, dSeries = new Map();
    try { const dh = await dailyHistory(getJson, [k0, k1], { days: 31 }); dSeries = dh.series; const a0 = dh.series.get(k0), c0 = dh.series.get(k1); dailyPath = a0 && c0 ? ratioAt(a0, c0, a0.map((x) => x.t)).map((x) => ({ t: x.t * 1000, px: x.price })) : null; } catch { /* the gate falls back to the hourly path */ }
    // F6 (20 Dec 2026) the day prices: each token's market USD path as the scan builds it (lib/history.mjs usdPath: the hourly
    // points, the daily ones where they leave a stretch; checked against live.json's price at its pass)
    const nowS6 = (isNum(live?.t) ? live.t : NOW) / 1000;
    const usdHist = [usdPath(hh.series.get(k0), dSeries.get(k0), { usdNow: u0, nowS: nowS6 }), usdPath(hh.series.get(k1), dSeries.get(k1), { usdNow: u1, nowS: nowS6 })];
    const sm = (days0) => sigmaHours({ market: path || [], rows: [], from: NOW - days0 * DAY, to: NOW, minReturns: 12 });
    const m30 = sm(30), m7 = sm(7), m1 = sm(1);
    say(`F3 hourly market prices (DefiLlama period=1h, ${hh.calls} calls${hh.lastError ? `, ${hh.lastError}` : ''}): ${desc(k0, p.t0?.sym)} · ${desc(k1, p.t1?.sym)}; the pool's path ${path ? path.length + ' hours' : 'none'}`);
    say(`F3 σ from the market's hours alone (two-scale, 1 h and ${m30?.lagPairs ? '6' : '—'} h): 30 d ${pc(m30?.sigma, 2)}/d (${m30?.n ?? 0} returns; plain hourly ${pc(m30?.plain, 2)}) · 7 d ${pc(m7?.sigma, 2)}/d (plain ${pc(m7?.plain, 2)}) · 24 h ${pc(m1?.sigma, 2)}/d (plain ${pc(m1?.plain, 2)}) · vs the pool's daily closes ${pc(ind?.sigmaPool, 2)}/d and DefiLlama's daily ${pc(ind?.sigmaMkt, 2)}/d (section I)`);
    { // the long lag's choice, 30 days: 6, 12 and 24 hours, the market's hours and the pool's own stored ones
      const sr0 = windowSeries(snaps?.get(t.id) || snaps?.get(p.id)), hrs = (sr0?.h || []).filter((r) => r.t >= NOW - 30 * DAY);
      const at = (lagH, src) => sigmaHours({ market: src === 'm' ? path || [] : [], rows: src === 'p' ? hrs : [], from: NOW - 30 * DAY, to: NOW, minReturns: 12, lagH })?.sigma;
      say(`F3 σ 30 d by the long lag: the market's hours 6 h ${pc(at(6, 'm'), 2)} · 12 h ${pc(at(12, 'm'), 2)} · 24 h ${pc(at(24, 'm'), 2)} | the pool's own stored hours (14 d) 6 h ${pc(at(6, 'p'), 2)} · 12 h ${pc(at(12, 'p'), 2)} · 24 h ${pc(at(24, 'p'), 2)} (plain ${pc(sigmaHours({ rows: hrs, from: NOW - 30 * DAY, to: NOW, minReturns: 12 })?.plain, 2)})`);
    }
    const series = windowSeries(snaps?.get(t.id) || snaps?.get(p.id));
    const fr = (r) => r && r.fg0 != null && r.fg1 != null && r.L != null && r.sqrtPriceX96 != null;
    const cur = series ? [...series.h].reverse().find(fr) : null;
    if (!cur) { say('F3 stored rows: none to recompute from'); return; }
    // the last 24 hours' replay from this script's own swaps, ending at the stored row's block
    const DB = Math.round(86400 / CH.secPerBlock), rFrom = cur.block - DB + 1;
    const meta = v4 ? { protocolFee: sNow.protocolFee } : { fee: key.fee, feeProtocol: sNow.feeProtocol, dex: 'uniswap' };
    const timeOf = (b) => { const x = tsOfBlock ? tsOfBlock(b) : null; return isNum(x) ? x * 1000 : null; };
    const rp = swaps && isNum(timeOf(rFrom)) ? replayOf(swaps.filter((s0) => s0.block >= rFrom && s0.block <= cur.block), (extras || []).filter((x) => x.block >= rFrom && x.block <= cur.block), meta, { timeOf, from: timeOf(rFrom), to: cur.t }) : null;
    const ws = p.w || {}, why = ws['24h']?.gem?.why || ws['30d']?.gem?.why || {};
    const N30 = isNum(ws['30d']?.rerangeDays) && ws['30d'].rerangeDays > 0 ? 365 / ws['30d'].rerangeDays : null;
    // an absent pool's flow from this script's own reads: the last day's markouts (lib/flow.mjs, the scan's 5-minute horizon)
    // and the week's distinct senders (section I)
    let mk0 = null, n24 = null, tx24 = null;
    if (p.synthetic && swaps) {
      const day24 = swaps.filter((s0) => s0.block >= rFrom && s0.block <= cur.block);
      n24 = day24.length; tx24 = new Set(day24.map((s0) => s0.tx)).size;
      mk0 = markouts(day24, { horizon: Math.round(300 / CH.secPerBlock), endBlock: cur.block, feeOf: (s0) => swapFees(s0, meta)?.total ?? null })?.ratio ?? null;
    }
    const gemFlow = p.synthetic ? { markoutToFee: mk0, traders7d: ind?.traders7d ?? null, tradersDays: 7 } : { markoutToFee: why.mk ?? null, traders7d: why.tr ?? null, tradersDays: why.td ?? null };
    const base = {
      feeTier: p.feeTier, routeTier: p.routeTier ?? null, lpKeeps: p.lpKeeps, d0, d1, usd0: u0, usd1: u1, tvlUsd: p.tvlUsd ?? p.mapUsd ?? null,
      gasUsd: isNum(ws['30d']?.gas) && N30 ? (ws['30d'].gas * TICKET) / N30 : ind?.gasUsd ?? null, walls: p.shape?.walls ?? null, inactiveShare: null,
      warnings: gemWarnings({ v: p.v, hooks: p.v === 4 ? (p.hooks ?? ZERO) : null, swaps24h: p.synthetic ? n24 : ws['24h']?.swaps ?? null, offMarket: p.offMarket ?? null }),
      flowq: Object.fromEntries(Object.entries(ws).map(([k, w]) => [k, w?.flow || {}])), cex: p.cex || {},
      flow: p.synthetic ? { '24h': { swaps: n24, traders: tx24, markout: mk0, traders7d: gemFlow.traders7d, tradersDays: 7, tradersFrom: 'senders' }, '7d': { gemFlow }, '30d': { gemFlow } }
        : { '24h': { swaps: ws['24h']?.swaps ?? null, traders: ws['24h']?.traders ?? null, markout: ws['24h']?.markout ?? null, traders7d: why.tr ?? null, tradersDays: why.td ?? null, tradersFrom: why.tx ? 'txs' : null }, '7d': { gemFlow }, '30d': { gemFlow } },
      inRangeUsd: band ? (r) => band(r) : undefined, market: dailyPath ?? path, exact: exNow,
    };
    const run = (pool, checkList) => allWindows({ series, cur, pool: { ...base, ...pool, checkList }, config: CONFIG0, chain: t.chain });
    const liveChecks = (p.checks || []).map((c) => ({ ...c }));
    const old = run({ marketH: null, replay: null }, liveChecks);
    // the check the scan makes now (scripts/scan.mjs): the counters alone against the replay, within 10%, or explained by the
    // fee identity (the swaps reproduce the counters along their price path) with a whole replay in the windows
    const rpUsd = rp ? usdAt(rp.swaps.reduce((a, x) => a + x.raw[0], 0), rp.swaps.reduce((a, x) => a + x.raw[1], 0)) : null;
    const wr = isNum(old['24h']?.lpFeesUsd) && rpUsd > 0 ? old['24h'].lpFeesUsd / rpUsd : null, fid = liveChecks.find((c) => c.id === 'fee-identity')?.ok ?? null;
    const newChecks = liveChecks.map((c) => (c.id === 'window-vs-replay' ? { ...c, ok: replayCheck(wr, { feeIdentity: fid, replay: rp != null }) } : c));
    // the days the exact-day reader would add once its first day is no longer believed (F1: not held now), from this
    // script's own per-day swap maths in the cache's split form (the reader's own figures, F2, agree to the unit)
    const add = new Map();
    if (swaps) for (const d of winDays) if (!e?.d?.has(d)) { const a0 = iRaw.get(d) || [0, 0]; add.set(d, [0, null, null, a0[0], a0[1], null, null]); /* q stands aside: the split counts */ }
    const exNew = new Map([...windowDays({ d: add }, { d0, d1 }), ...exNow]);
    say(`F3 exact days in the windows: held and counted now ${exNow.size}; with the days the reader would add ${exNew.size}`);
    const neu = run({ marketH: path, replay: rp, exact: exNew }, newChecks);
    const g = (w) => (!w ? 'no window' : w.gem?.total ?? (w.gem?.warnings?.length ? `— (${w.gem.warnings.length} fail)` : '—'));
    const fd = (w) => (isNum(w?.lpFeesUsd) && w.days > 0 ? w.lpFeesUsd / w.days : null);
    say(`F3 stored rows: ${series.h.length} hours, ${series.d.length} days; the last row ${new Date(cur.t).toISOString().slice(5, 16)}; replay ${rp ? `${rp.swaps.length} fees over ${r2((rp.to - rp.from) / 3600e3, 1)} h, ${usd(rpUsd)}` : 'none (swaps unread)'}; 24 h counters ÷ replay × ${r2(wr, 3)}; fee identity ${fid}; window-vs-replay live ${liveChecks.find((c) => c.id === 'window-vs-replay')?.ok} → new ${newChecks.find((c) => c.id === 'window-vs-replay')?.ok}`);
    for (const k of ['24h', '7d', '30d']) {
      const L = ws[k], o = old[k], n = neu[k];
      say(`F3 ${k}: σ live ${pc(L?.sigma, 2)} (${L?.sigBasis ?? '—'}) · old ${pc(o?.sigma, 2)} (${o?.sigBasis ?? '—'}) → new ${pc(n?.sigma, 2)} (${n?.sigBasis ?? '—'}) | r ±${pc(L?.range, 0)} · ±${pc(o?.range, 0)} → ±${pc(n?.range, 0)} | LP fees/d live ${usd(fd(L))} ${JSON.stringify(L?.feeSrc ?? null)} · old ${usd(fd(o))} ${JSON.stringify(o?.feeSrc ?? null)} → new ${usd(fd(n))} ${JSON.stringify(n?.feeSrc ?? null)} | fee APR ${pc(L?.feeApr, 0)} · ${pc(o?.feeApr, 0)} → ${pc(n?.feeApr, 0)} | LVR ${pc(L?.lvr, 0)} · ${pc(o?.lvr, 0)} → ${pc(n?.lvr, 0)} | net ${pc(L?.net, 0)} · ${pc(o?.net, 0)} → ${pc(n?.net, 0)} | gem ${L?.gem?.total ?? '—'} · ${g(o)} → ${g(n)}`);
    }
    // ---- F6 the day prices: the same windows with every fee at its own day's market price (lib/windows.mjs DAYPX) ----
    let f6 = null;
    try {
      const pathOk = usdHist.map((x) => (x ? `${x.length} points, the oldest ${day(x[0].t)}` : 'none (today\'s price)')).join(' · ');
      say(`F6 the tokens' market USD paths (DefiLlama hourly, its daily where they leave a stretch): ${p.t0?.sym} ${pathOk.split(' · ')[0]} · ${p.t1?.sym} ${pathOk.split(' · ')[1]}`);
      const sets = [['F3 days', { marketH: path, replay: rp, exact: exNew }]];
      if (f5) sets.push(['F5 days', { marketH: path, replay: rp, exact: windowDays(f5.e5, { d0, d1, mkt, from: TODAY - 32 * DAY }) }]);
      for (const [lab, inp] of sets) {
        const a = run(inp, newChecks), b = run({ ...inp, usdHist }, newChecks);
        for (const k of ['24h', '7d', '30d']) {
          const x = a[k], y = b[k];
          say(`F6 ${lab} ${k}: LP fees/d today's prices ${usd(fd(x))} → day prices ${usd(fd(y))} (× ${r2(isNum(fd(x)) && fd(x) > 0 ? fd(y) / fd(x) : null, 3)}; days at their own market price ${y?.priceSrc?.m ?? '—'}, at today's ${y?.priceSrc?.t ?? '—'})${k === '30d' ? ` vs this script's independent ${usd(ind?.F)}/d` : ''} | fee APR ${pc(x?.feeApr, 0)} → ${pc(y?.feeApr, 0)} | net ${pc(x?.net, 0)} → ${pc(y?.net, 0)} | top 3 days ${pc(x?.top3Share, 0)} → ${pc(y?.top3Share, 0)}, net without them ${pc(x?.netEx3, 0)} → ${pc(y?.netEx3, 0)} | gem ${g(x)} → ${g(y)}`);
        }
        f6 = { lab, a: a['30d'], b: b['30d'] };
      }
      fsum.push(`${t.label} F6 (${f6.lab}) | 30d LP fees/d ${usd(fd(f6.a))} → ${usd(fd(f6.b))} vs ${usd(ind?.F)} independent | fee APR ${pc(f6.a?.feeApr, 0)} → ${pc(f6.b?.feeApr, 0)} | net ${pc(f6.a?.net, 0)} → ${pc(f6.b?.net, 0)} | priced today ${f6.b?.priceSrc?.t ?? '—'} d`);
    } catch (err) { say(`F6 broke: ${String(err?.message || err).replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).slice(0, 4).join(' ')}`); }
    if (f5) try { // the windows with the cache's held days only, then with the days the fallback filled (the new code, the same inputs)
      const before = run({ marketH: path, replay: rp, exact: exNow }, newChecks)['30d'], after = run({ marketH: path, replay: rp, exact: windowDays(f5.e5, { d0, d1, mkt, from: TODAY - 32 * DAY }) }, newChecks)['30d'];
      say(`F5 30d LP fees/d: before ${usd(fd(before))} ${JSON.stringify(before?.feeSrc ?? null)} → after ${usd(fd(after))} ${JSON.stringify(after?.feeSrc ?? null)}; this script's independent ${usd(ind?.F)}/d at each swap's own prices (section I); fee APR ${pc(before?.feeApr, 0)} → ${pc(after?.feeApr, 0)}, net ${pc(before?.net, 0)} → ${pc(after?.net, 0)}`);
      fsum.push(`${t.label} F5 | ${f5.filled} of ${f5.missing} days filled | 30d LP fees/d ${usd(fd(before))} → ${usd(fd(after))} vs ${usd(ind?.F)} independent`);
    } catch (err) { say(`F5 windows broke: ${String(err?.message || err).replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).slice(0, 4).join(' ')}`); }
    fsum.push(`${t.label} | ${pc(ws['30d']?.sigma, 2)} / ${pc(old['30d']?.sigma, 2)} / ${pc(neu['30d']?.sigma, 2)} (${neu['30d']?.sigBasis ?? '—'}) / ${pc(ind?.sigmaPool, 2)} | ${usd(fd(ws['30d']))} / ${usd(fd(old['30d']))} / ${usd(fd(neu['30d']))} / ${usd(ind?.F)} | ${usd(fd(old['7d']))} / ${usd(fd(neu['7d']))} | ${pc(ws['30d']?.net, 0)} / ${pc(old['30d']?.net, 0)} / ${pc(neu['30d']?.net, 0)} | ${ws['24h']?.gem?.total ?? '—'} / ${g(old['24h'])} / ${g(neu['24h'])} | × ${r2(wr, 3)}, ${newChecks.find((c) => c.id === 'window-vs-replay')?.ok}`);

    // ---- F4 the last 24 hours by hour: counters vs swaps ----
    if (rp && swaps) {
      const hrs = series.h.filter((r) => fr(r) && r.t >= cur.t - 25 * 3600e3 && r.t <= cur.t).sort((a, b) => a.t - b.t);
      let shown = 0;
      for (let i = 1; i < hrs.length; i++) {
        const a = hrs[i - 1], b = hrs[i];
        const [r0, r1] = WPARTS.poolRaw(WPARTS.deltaFg(a.fg0, b.fg0), WPARTS.deltaFg(a.fg1, b.fg1), WPARTS.intervalL(a.L, b.L));
        const cu = usdAt(Number(r0), Number(r1));
        const inside = swaps.filter((s0) => s0.block > a.block && s0.block <= b.block);
        const raw = [0, 0]; for (const s0 of inside) if (s0.in != null) raw[s0.in] += (Number(s0.amountIn) * lpPipsOf(s0)) / 1e6;
        const su = usdAt(raw[0], raw[1]);
        if (!inside.length && !(cu > 0.01)) continue;
        const Ls = inside.map((s0) => Number(s0.liquidity)).filter((x) => x > 0);
        if (shown++ < 30) say(`F4 ${new Date(b.t).toISOString().slice(5, 13)}h | swaps ${String(inside.length).padStart(3)} | swaps ${usd(su).padStart(7)} | counters ${usd(cu).padStart(7)} ×${r2(su > 0 ? cu / su : null)} | L end÷start ${r2(Number(b.L) / Math.max(1, Number(a.L)))} | the swaps' liquidity max÷min ${r2(Ls.length ? Math.max(...Ls) / Math.min(...Ls) : null, 1)}, end-row L ÷ their median ${r2(Ls.length ? Number(b.L) / median(Ls) : null)}`);
      }
    }
  }
}
