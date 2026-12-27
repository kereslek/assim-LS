// The training runs against the chain: node tools/sim/traincheck.mjs --chain C --out DIR [--months …]
// Every swap a wallet made is asked again at its block, and every range is held against what the ticks beside its edges prove
// (validate.mjs has the method); the swaps a wallet refused are asked too. What was asked once is kept and not asked again. Writes DIR/check-<chain>.json: quotes and fee corrections for the next pass of trainrun.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { RUN as MONTHS, RUN_FIRST as FIRST, DAY, HOUR, isoH } from './period.mjs';
import { makeClock } from './clock.mjs';
import { loadData } from './dataset.mjs';
import { readGz } from './discover.mjs';
import { CH } from './collect.mjs';
import { decodeWords, signed } from '../../lib/abi.mjs';
import { ticksInWord } from '../../lib/v3math.mjs';
import { multicall, mapLimit, netStats } from './net.mjs';
import { inside, outs, wordOf, bitmapCall, tickCall, quoteCall, quant } from './validate.mjs';
import { indexPairs, quoteFlat, quotePool, feeAt } from './engine.mjs';
import { baseH } from './months.mjs';

const MASK = (1n << 256n) - 1n, Q128 = 2 ** 128, words = (r) => (r?.ok ? decodeWords(r.data) : null), pc = (x) => (x == null ? '—' : (100 * x).toFixed(2) + '%');
// The exact answer for any v3-style pool, by walking its ticks (for Slipstream, whose quoters are one per factory): the ticks
// ahead of the price are read, then the swap is stepped through them. swaps: [{ p, side, raw }] at one block → raw out | null.
export async function walkQuotes(chain, block, at, swaps, { fee, state, span = 3, most = 400 } = {}) {
  const C = CH[chain], bm = await multicall(chain, swaps.flatMap((s) => { const w = wordOf(state(s).tick, s.p.spacing), d = s.side === 0 ? -1 : 1; return Array.from({ length: span }, (_, i) => bitmapCall(C, s.p, w + d * i)); }), block, { at });
  const ts = swaps.map((s, i) => { const { tick } = state(s), w = wordOf(tick, s.p.spacing), d = s.side === 0 ? -1 : 1, t = []; for (let j = 0; j < span; j++) { const v = words(bm[i * span + j]); if (!v) return null; t.push(...ticksInWord(w + d * j, v[0], s.p.spacing)); } return t.filter((x) => (s.side === 0 ? x <= tick : x > tick)).sort((a, b) => (s.side === 0 ? b - a : a - b)).slice(0, most); });
  const tr = await multicall(chain, swaps.flatMap((s, i) => (ts[i] || []).map((t) => tickCall(C, s.p, t))), block, { at }); let k = 0;
  return swaps.map((s, i) => {
    if (!ts[i]) return null; const nets = ts[i].map(() => { const v = words(tr[k++]); return v ? Number(signed(v[1], v[1] >> 255n ? 256 : 128)) : null; }); if (nets.some((x) => x == null)) return null;
    let { sp, L } = state(s), left = s.raw * (1 - fee(s)), out = 0;
    for (let j = 0; j <= ts[i].length; j++) {
      const to = j < ts[i].length ? Math.pow(1.0001, ts[i][j] / 2) : null; if (to == null && ts[i].length === most) return null; // ran past what was read
      const need = to == null ? Infinity : s.side === 0 ? L * Math.max(0, 1 / to - 1 / sp) : L * Math.max(0, to - sp);
      if (left <= need) { if (!(L > 0)) return out; return out + (s.side === 0 ? L * (sp - 1 / (1 / sp + left / L)) : L * (1 / sp - 1 / (sp + left / L))); }
      out += s.side === 0 ? L * (sp - to) : L * (1 / sp - 1 / to); left -= need; L += s.side === 0 ? -nets[j] : nets[j]; sp = to;
    }
    return out;
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; }, chain = arg('chain'), dir = path.resolve(arg('data', process.env.SIM_DATA)), out = path.resolve(arg('out')), what = arg('what', 'swaps,ranges').split(',');
  const clock = makeClock(JSON.parse(fs.readFileSync(path.join(dir, 'eth-midnights.json'), 'utf8'))), f = path.join(out, `check-${chain}.json`), J = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : { quotes: {}, fix: {} }, SEEN = (J.seen ||= {}), months = MONTHS.filter((m) => !arg('months') || arg('months').split(',').includes(m.id));
  const W = fs.readdirSync(out).filter((x) => x.endsWith('.json') && !/^(audits|check|judged)/.test(x)).map((x) => JSON.parse(fs.readFileSync(path.join(out, x), 'utf8'))).filter((r) => r.g.chain === chain && !r.g.idle);
  if (!W.length) { whole(JSON.stringify(J)); console.log('no wallets to check'); process.exit(0); }
  const whole = (x) => { fs.writeFileSync(f + '.tmp', x); fs.renameSync(f + '.tmp', f); }; // a stop in the middle never leaves half a file
  // every answer is kept, in order of the amount asked about
  for (const [k, v] of Object.entries(J.quotes)) if (!Array.isArray(v[0])) J.quotes[k] = [v];
  const keep = (k, raw, x) => { const l = (J.quotes[k] ||= []); if (!l.some((q) => Math.abs(raw / q[0] - 1) < 0.002)) { l.push([raw, x]); l.sort((a, c) => a[0] - c[0]); } };
  // raw state rows by absolute hour, a file at a time
  const memo = new Map(), rowAt = (h, id) => { if (!memo.has(h)) { if (memo.size > 400) memo.clear(); const d = path.join(dir, 'state', chain, isoH(h * 3600).slice(0, 10)), o = {}; let l = []; try { l = fs.readdirSync(d); } catch { /* none */ } for (const x of l.filter((y) => y.startsWith(isoH(h * 3600).slice(11) + '-') && y.endsWith('.gz'))) for (const [k, r] of Object.entries(readGz(path.join(d, x)).rows)) if (Array.isArray(r)) o[k] = r; memo.set(h, o); } return memo.get(h)[id]; };
  let tot = { swaps: 0, declined: 0, usd: 0, kind: 0, refused: 0, ranges: 0, fees: 0, over: 0, under: 0, tight: 0 }; const errs = [], worst = [], fixes = {}; // by pool, edges and opening hour: the truth about a range is the same for every wallet
  for (const m of months) {
    const D = indexPairs(loadData(dir, chain, { from: Math.max(FIRST, m.from - 30 * DAY), to: m.to, tag: m.id }, { ladder: false })), raw = D.raw, b = baseH(D), pi = new Map(D.pools.map((p) => [p.id, p.i])), ci = new Map(D.coins.map((c, i) => [c.addr, i])), T = D.T, m0 = m.from / HOUR, m1 = m.to / HOUR;
    D.askFirst = arg('rule') !== 'off'; D.quoteFix = new Map(Object.entries(J.quotes).map(([k, v]) => { const [id, h, s] = k.split(':'); return pi.has(id) ? [`${pi.get(id)}:${Number(h) - b}:${s}`, [...v]] : null; }).filter(Boolean));
    if (what.includes('swaps')) {
      const byH = new Map(); let n = 0;
      for (const r of W) for (const t of [...r.trades, ...r.notes.flatMap((n) => n.swaps || []).map((x) => ({ ...x, refused: true }))]) if (t.h >= m0 && t.h < m1 + (m === MONTHS.at(-1) ? 1 : 0)) { let c = ci.get(t.a), amt = t.amt; for (const id of t.path) { const p = D.pools[pi.get(id)]; if (!p) break; const h = t.h - b, side = p.c0 === c ? 0 : 1, raw0 = amt * 10 ** (side === 0 ? p.d0 : p.d1); if (!(raw0 >= 1000)) break; /* nothing came out of the first leg: no question for the second */ if (!byH.has(h)) byH.set(h, []); byH.get(h).push({ p, h, side, raw: raw0, w: r.g.id, refused: !!t.refused, usd: amt * D.usd[c * T + h] }); n++; const o = quotePool(D, p, h, side, raw0); amt = o / 10 ** (side === 0 ? p.d1 : p.d0); c = side === 0 ? p.c1 : p.c0; } }
      await mapLimit([...byH], 6, async ([h, list]) => {
        // asked before at (nearly) the same size: the answer stands
        const known = (s) => J.quotes[`${s.p.id}:${h + b}:${s.side}`]?.find((q) => Math.abs(s.raw / q[0] - 1) < 0.002), all = list; list = all.filter((s) => !known(s));
        for (const s of all) { const q = known(s); if (q) s.chain = quoteFlat(D, s.p, h, s.side, s.raw) * q[1]; }
        const at = D.hours[h], blk = clock(chain, at), A = list.filter((s) => s.p.dex !== 'aerodrome'), S = list.filter((s) => s.p.dex === 'aerodrome');
        const a = await multicall(chain, A.map((s) => quoteCall(chain, s.p, raw.follow[s.p.i], s.side, s.raw)), blk, { at, chunk: 60 });
        // many quotes in one call can run out of gas, and the rest then look refused: every "no" is asked again by itself
        for (let i = 0; i < A.length; i++) if (a[i] == null || !a[i].ok) a[i] = (await multicall(chain, [quoteCall(chain, A[i].p, raw.follow[A[i].p.i], A[i].side, A[i].raw)], blk, { at }))[0];
        A.forEach((s, i) => { const q = words(a[i]); s.chain = q ? Number(q[0]) : null; s.no = a[i] != null && (!a[i].ok || q?.[0] === 0n); }); // nothing at all for it is a no as well
        if (S.length) (await walkQuotes(chain, blk, at, S, { fee: (s) => feeAt(D, s.p, h), state: (s) => ({ tick: D.tick[s.p.i * T + h], sp: D.sp[s.p.i * T + h], L: D.L[s.p.i * T + h] }) })).forEach((x, i) => { S[i].chain = x; });
        for (const s of all) { const flat = quoteFlat(D, s.p, h, s.side, s.raw), eng = quotePool(D, s.p, h, s.side, s.raw); if (!s.refused) { tot.swaps++; tot.usd += s.usd; } else tot.declined++; if (!(s.chain > 0)) { tot.refused++; worst.push([s.usd / 100, `${s.w} ${s.p.name} $${s.usd.toFixed(0)} no answer (${s.no ? 'refused' : 'unread'})`]); if (s.no) keep(`${s.p.id}:${h + b}:${s.side}`, s.raw, 1e-6); continue; /* the quoter itself says no: it cannot be sold there */ } const e = eng / s.chain - 1; if (!s.refused) { errs.push(Math.abs(e)); tot.kind += e * s.usd; } if (!s.refused && Math.abs(e * s.usd) > 20) worst.push([Math.abs(e * s.usd), `${s.w} ${s.p.name} $${s.usd.toFixed(0)} ${pc(e)}`]); const k = `${s.p.id}:${h + b}:${s.side}`, x = s.chain / flat; keep(k, s.raw, x); }
      });
    }
    if (what.includes('ranges')) {
      const ps = W.flatMap((r) => [...r.closed, ...r.open].filter((q) => q.closed > q.opened && q.closed > m0 && q.closed <= m1 && pi.has(q.p) && !(q.staked && /aero/.test(q.pool))).map((q) => ({ ...q, w: r.g.id }))), key = (q) => [q.p, q.lo, q.hi, q.opened, q.closed].join(':'), fresh = [...new Map(ps.filter((q) => !SEEN[key(q)]).map((q) => [key(q), q])).values()], now = {}, C = CH[chain], calls = new Map(), ask = (h, x) => { if (!calls.has(h)) calls.set(h, []); calls.get(h).push(x); };
      const run = async (fn) => { await mapLimit([...calls].sort((a, c) => a[0] - c[0]), 6, async ([h, l]) => { const a = await multicall(chain, l.map((x) => x.call), clock(chain, h * 3600), { at: h * 3600 }); l.forEach((x, i) => fn(h, x, words(a[i]), a[i] == null)); }); calls.clear(); };
      for (const q of fresh) { const p = (q.P = D.pools[pi.get(q.p)]), ws = new Set(); for (const e of [q.lo, q.hi]) for (const j of [-1, 0, 1]) ws.add(wordOf(e, p.spacing) + j); q.ts = []; for (const w of ws) ask(q.opened, { q, w, call: bitmapCall(C, p, w) }); }
      await run((h, x, v, unread) => { if (unread) x.q.miss = true; if (v) x.q.ts.push(...ticksInWord(x.w, v[0], x.q.P.spacing)); });
      for (const q of fresh) {
        const pick = (g, best) => { const l = q.ts.filter(g); return l.length ? best(...l) : null; }; q.t = { li: pick((x) => x >= q.lo && x < q.hi, Math.min), hi: pick((x) => x <= q.hi && x > q.lo, Math.max), lo: pick((x) => x <= q.lo, Math.max), ho: pick((x) => x >= q.hi, Math.min) }; q.got = {};
        const step = q.closed - q.opened > 400 ? 12 : 4; q.hs = [q.opened]; for (let h = q.opened + 1; h < q.closed; h++) if (h % step === 0) q.hs.push(h); q.hs.push(q.closed);
        for (const h of q.hs) for (const [k, t] of Object.entries(q.t)) if (t != null) ask(h, { q, k, call: tickCall(C, q.P, t) });
      }
      await run((h, x, v, unread) => { if (unread) x.q.miss = true; if (v && v[0] > 0n) x.q.got[`${x.k}:${h}`] = outs(x.q.P, v); });
      for (const h of [...new Set(fresh.flatMap((q) => q.hs))].sort((a, c) => a - c)) for (const q of fresh) if (h >= q.opened && h <= q.closed && q.hs.includes(h)) { const r = rowAt(h, q.p); if (r) (q.rows ||= {})[h] = [r[1], BigInt('0x' + r[3]), BigInt('0x' + r[4])]; }
      for (const q of fresh) {
        const h = q.closed - b, p = q.P, u0 = D.usd[p.c0 * T + h], u1 = D.usd[p.c1 * T + h], val = (x) => (x[0] / 10 ** p.d0) * u0 + (x[1] / 10 ** p.d1) * u1, R = q.rows || {}, hs = q.hs.filter((x) => R[x]); if (hs.length < 2 || !(u0 > 0) || !(u1 > 0)) continue;
        const grew = (x, y, h0, h1) => { if (q.t[x] == null || q.t[y] == null || q.t[x] >= q.t[y]) return null; const r = [h0, h1].map((t) => { const l = q.got[`${x}:${t}`], u = q.got[`${y}:${t}`]; return l && u ? inside(R[t][0], [R[t][1], R[t][2]], q.t[x], q.t[y], l, u) : null; }); if (!r[0] || !r[1]) return null; const d = [0, 1].map((s) => (r[1][s] - r[0][s]) & MASK), G = [0, 1].map((s) => (R[h1][s + 1] - R[h0][s + 1]) & MASK); return d.some((v, s) => v > G[s]) ? null : d.map((v) => Number(v) / Q128); };
        let least = 0, most = 0, loose = 0, all = 0; for (let j = 1; j < hs.length; j++) { const [h0, h1] = [hs[j - 1], hs[j]], G = val([1, 2].map((s) => Number((R[h1][s] - R[h0][s]) & MASK) / Q128)), x = grew('li', 'hi', h0, h1), y = grew('lo', 'ho', h0, h1); all += G; least += x ? val(x) : 0; most += y ? val(y) : G; if (!x || !y) loose += G; }
        (q.miss ? now : SEEN)[key(q)] = [least, most, loose, all, u0 / 10 ** p.d0, u1 / 10 ** p.d1];
      }
      for (const q of ps) {
        const s = SEEN[key(q)] || now[key(q)]; if (!s) continue; const [least, most, loose, all, v0, v1] = s, est = q.g0 * v0 + q.g1 * v1, full = q.lo < -880000 && q.hi > 880000, /* its least holds the far spikes that its own liquidity would thin away (fees.mjs) */ fac = est > most * 1.0001 ? most / est : !full && est < least * 0.9999 && est > 0 ? least / est : 1, off = fac / (q.fix ?? 1);
        tot.ranges++; tot.fees += q.feeUsd; if (loose < 0.05 * all) tot.tight++; if (off < 1) tot.over += q.feeUsd * (1 - off); if (off > 1) tot.under += q.feeUsd * (off - 1); if (Math.abs(q.feeUsd * (1 - off)) > 20) worst.push([Math.abs(q.feeUsd * (1 - off)), `${q.w} ${q.pool} range ${q.id} fees $${q.feeUsd.toFixed(0)} should be ${pc(off)}`]);
        fixes[q.w + '|' + q.key] = fac; if (Math.abs(fac - 1) > 1e-4) fixes[q.key] = fac;
      }
    }
    whole(JSON.stringify({ quotes: J.quotes, seen: SEEN, fix: { ...J.fix, ...fixes } })); console.log(m.id, JSON.stringify(Object.fromEntries(Object.entries(tot).map(([k, v]) => [k, Math.round(v)]))));
  }
  if (what.includes('ranges')) whole(JSON.stringify({ quotes: J.quotes, seen: SEEN, fix: fixes }));
  console.log(`swaps: ${tot.swaps} legs, $${Math.round(tot.usd)}; median off ${pc(quant(errs, 0.5))}, nine in ten within ${pc(quant(errs, 0.9))}; the engine was too kind by $${tot.kind.toFixed(0)}; not answered ${tot.refused}; refused by the wallets as too dear ${tot.declined}`);
  console.log(`ranges: ${tot.ranges}, ${tot.tight} bounded on both sides nearly all the time; fees $${Math.round(tot.fees)}, over what the ticks allow by $${tot.over.toFixed(0)}, under by $${tot.under.toFixed(0)}`);
  for (const [, s] of worst.sort((x, y) => y[0] - x[0]).slice(0, 12)) console.log('  ', s); console.log(JSON.stringify(netStats.byHost));
}
