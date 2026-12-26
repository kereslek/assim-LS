// Where in the price the fees were earned. A pool's global counter adds up every move of its price, also the seconds in
// which a big swap in a thin pool drives the price far away and a bot brings it back: a range near the price earns nothing
// out there. (Found on the first look at the top of the ranking: a thin 0.01% pool looked three to fifteen times better
// than its swaps.) A pool also keeps, at every tick where a real range begins or ends, the fee growth beyond that tick. So
// each day up to eight such ticks around the price are chosen per pool, and read every hour: the hour's fee growth is then
// known exactly for each zone between them.
import fs from 'node:fs';
import path from 'node:path';
import { ticksInWord } from '../../lib/v3math.mjs';
import { decodeWords, encodeCall } from '../../lib/abi.mjs';
import { suggestRange } from '../../lib/economics.mjs';
import { multicall, mapLimit, paceLine } from './net.mjs';
import { writeGz, readGz } from './discover.mjs';
import { CH } from './collect.mjs';
import { HOUR, isoH } from './period.mjs';
import { HOLD } from './hold.mjs';

const MASK = (1n << 256n) - 1n, LN = Math.log(1.0001);
export const LADDER = Object.freeze({ at: [0.15, 0.45, 1, 2.2], maxWords: 24, firstR: 0.1, minHours: 24 });
const words = (r) => (r?.ok ? decodeWords(r.data) : null), int = (v) => ({ t: 'int', v });
export const bitmapCall = (chain, p, w) => (p.v === 3 ? { target: p.id, data: encodeCall('tickBitmap(int16)', [int(w)]) } : { target: CH[chain].v4StateView, data: encodeCall('getTickBitmap(bytes32,int16)', [{ t: 'bytes32', v: p.id }, int(w)]) });
export const tickCall = (chain, p, t) => (p.v === 3 ? { target: p.id, data: encodeCall('ticks(int24)', [int(t)]) } : { target: CH[chain].v4StateView, data: encodeCall('getTickInfo(bytes32,int24)', [{ t: 'bytes32', v: p.id }, int(t)]) });
export const wordOf = (tick, S) => Math.floor(Math.floor(tick / S) / 256);

// The scanner's range for the pool from the hours before h0 (then-known), for placing the rungs and for the standard ranges.
export function rangeAt(D, p, h0) {
  const o = p * D.T, a = Math.max(0, h0 - 1 - 336), q = h0 - 1; if (q < 1) return LADDER.firstR;
  const n = D.cumN[o + q] - D.cumN[o + a]; if (n < LADDER.minHours) return LADDER.firstR;
  return suggestRange(Math.sqrt(((D.cumR2[o + q] - D.cumR2[o + a]) / n) * 24), HOLD[D.chain]);
}
// ticks: the initialized ones near the price → the rungs nearest to ±(at × r), sorted.
export function rungs(ticks, tick, r, at = LADDER.at) {
  const lows = ticks.filter((x) => x <= tick), highs = ticks.filter((x) => x > tick), s = new Set();
  const near = (l, x) => l.reduce((m, y) => (Math.abs(y - x) < Math.abs(m - x) ? y : m));
  for (const f of at) { const d = (f * r) / LN; if (lows.length) s.add(near(lows, tick - d)); if (highs.length) s.add(near(highs, tick + d)); }
  return [...s].sort((x, y) => x - y);
}
const dayDir = (dir, chain, t) => path.join(dir, 'ladder', chain, isoH(t).slice(0, 10));

// D: the dataset as built from the hourly states alone. Every day: the rungs from that midnight's tick maps, then hourly reads.
// Kept per day in parts: each month's list adds only the pools an earlier part does not have (plan-<part>, HH-<part>).
const planParts = (d) => { try { return fs.readdirSync(d).filter((x) => x.startsWith('plan')).map((x) => x.slice(4, -8)); } catch { return []; } }; // '' or '-2026-07'
export async function ladderStep({ dir, clock, D, from = -Infinity, tag = null, tick = null, log = console.log }) {
  const { chain, T, hours } = D, part = tag ? '-' + tag : ''; let n = 0, bad = 0, seenDays = 0; const t0 = Date.now();
  const days = []; for (let h = 0; h + 1 < T; h += 24) if (hours[h] >= from) days.push(h);
  if (tag) days.reverse();
  await mapLimit(days, 8, async (h0) => {
    const d = dayDir(dir, chain, hours[h0]), pf = path.join(d, `plan${part}.json.gz`); let plan = null;
    if (fs.existsSync(pf)) plan = readGz(pf);
    else {
      const shown = (p) => { for (let h = Math.max(0, tag ? h0 - 336 : 0); h <= Math.min(T - 1, h0 + 24); h++) if (D.seen[p.i * T + h]) return true; return false; }; // from the day it is visible until two weeks after it was last: a wallet may still hold it when it has gone quiet, and its rules make it leave within days
      const held = new Set(planParts(d).flatMap((x) => Object.keys(readGz(path.join(d, `plan${x}.json.gz`)))));
      const ps = D.pools.filter((p) => !held.has(p.id) && D.ok[p.i * T + h0] && p.c0 !== p.c1 && shown(p));
      const q = ps.map((p) => { const r = rangeAt(D, p.i, h0), t = D.tick[p.i * T + h0], half = (LADDER.at.at(-1) * 1.25 * r) / LN; let a = wordOf(t - half, p.spacing), b = wordOf(t + half, p.spacing); const c = wordOf(t, p.spacing); while (b - a + 1 > LADDER.maxWords) { if (c - a > b - c) a++; else b--; } return { p, r, t, a, b }; });
      const calls = q.flatMap((x) => Array.from({ length: x.b - x.a + 1 }, (_, i) => bitmapCall(chain, x.p, x.a + i)));
      const ans = await multicall(chain, calls, clock(chain, hours[h0]), { at: hours[h0] }); let k = 0; plan = {};
      for (const x of q) { const ts = []; let miss = false; for (let w = x.a; w <= x.b; w++) { const v = words(ans[k++]); if (!v) { miss = true; continue; } ts.push(...ticksInWord(w, v[0], x.p.spacing)); } if (!miss) plan[x.p.id] = { r: x.r, z: rungs(ts, x.t, x.r) }; }
      writeGz(pf, plan);
    }
    const by = D.pools.filter((p) => plan[p.id]?.z.length);
    for (let h = h0; h <= Math.min(T - 1, h0 + 24); h++) {
      if (!by.length) break; const f = path.join(d, `${String(h - h0).padStart(2, '0')}${part}.json.gz`); if (fs.existsSync(f)) continue;
      const a = await multicall(chain, by.flatMap((p) => plan[p.id].z.map((t) => tickCall(chain, p, t))), clock(chain, hours[h]), { at: hours[h] }); let k = 0; const o = {};
      if (a.filter((x) => x == null).length > 0.02 * a.length) { bad++; continue; }
      for (const p of by) o[p.id] = plan[p.id].z.map(() => { const w = words(a[k++]), o = p.dex === 'aerodrome' ? 3 : 2; return w && w[0] > 0n ? [w[o].toString(16), w[o + 1].toString(16), ...(o === 3 ? [w[5].toString(16)] : [])] : null; }); // Slipstream: the AERO growth beyond the tick too // null: not read, or no range ends there any more
      writeGz(f, o); if (++n % 100 === 0) log(`${chain}: ladder ${n} hours read (${(n / ((Date.now() - t0) / 1000)).toFixed(2)}/s), ${bad} not read; ${paceLine()}`);
    }
    tick?.(++seenDays / days.length);
  });
  log(`${chain}: ladder done, ${n} hours read, ${bad} not read`);
}

// From disk: per pool and hour h (≥ 1) the zones of the hour that ended at h: { z: rungs, a, b: the outside counters then and now }.
export function loadLadder(dir, D) {
  const { T, hours, chain } = D, plans = [], reads = new Map();
  for (let h0 = 0; h0 + 1 < T; h0 += 24) {
    const d = dayDir(dir, chain, hours[h0]), P = {}, parts = planParts(d); for (const x of parts) Object.assign(P, readGz(path.join(d, `plan${x}.json.gz`))); plans.push(P);
    for (let j = 0; j <= 24 && h0 + j < T; j++) { const o = {}; let any = false; for (const x of parts) { const g = path.join(d, `${String(j).padStart(2, '0')}${x}.json.gz`); if (fs.existsSync(g)) { Object.assign(o, readGz(g)); any = true; } } if (any) reads.set(`${h0 / 24}:${j}`, o); }
  }
  return { plans, reads };
}
// Growth below a tick from its outside counter, the global counter and the price's tick (v3-core Tick).
const below = (g, out, t, tick) => (tick >= t ? out : (g - out) & MASK);
// The hour's growth in each zone, per token: zones (-∞, z0), [z0, z1) … [zn, ∞). A rung that was cleared, set anew or not
// read is dropped (its two zones become one), so a zone is exact or wider, never wrong. → { z, g0, g1 } with z the rungs kept.
export function zones(rung, a, b, row0, row1) {
  const G = [3, 4].map((i) => [BigInt('0x' + row0[i]), BigInt('0x' + row1[i])]), tot = G.map(([x, y]) => (y - x) & MASK);
  const z = [], cum = [[], []];
  rung.forEach((t, i) => {
    if (!a?.[i] || !b?.[i]) return;
    const c = [0, 1].map((s) => (below(G[s][1], BigInt('0x' + b[i][s]), t, row1[1]) - below(G[s][0], BigInt('0x' + a[i][s]), t, row0[1])) & MASK);
    if (c.some((x, s) => x > tot[s] || x < (cum[s].at(-1) ?? 0n))) return; // not a clean rung over this hour
    z.push(t); c.forEach((x, s) => cum[s].push(x));
  });
  const g = [0, 1].map((s) => { const e = [0n, ...cum[s], tot[s]], o = []; for (let i = 1; i < e.length; i++) o.push(Number(e[i] - e[i - 1]) / 2 ** 128); return o; });
  return { z, g0: g[0], g1: g[1] };
}
