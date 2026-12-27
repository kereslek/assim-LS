// PancakeSwap's CAKE farms on Base, read as they stood at each hour (MasterChefV3). How they pay, from the contract:
//   - CAKE flows at latestPeriodCakePerSecond × the pool's allocPoint ÷ totalAllocPoint, in periods of about 36 hours. A period
//     that ran out without a new one pays nothing; no allocPoints, nothing.
//   - It is shared by time, not by trades, among the STAKED liquidity whose range holds the price: each pool has a small
//     "LM pool" that keeps that figure (lmLiquidity) and a counter of CAKE per unit of it (rewardGrowthGlobalX128), moved on
//     by the first trade of a block. Out of range pays nothing.
//   - A staked position keeps earning the pool's swap fees (Aerodrome's gauges take those away; README).
//   - The boost (up to 2×, for locked CAKE) still has its contract, but every farm's boosted liquidity equals its plain one:
//     nobody has one, and the simulator gives none.
import fs from 'node:fs';
import path from 'node:path';
import { selector } from '../../lib/keccak.mjs';
import { decodeWords, encodeCall, toAddress } from '../../lib/abi.mjs';
import { MULTICALL3 } from '../../lib/multicall.mjs';
import { multicall, mapLimit } from './net.mjs';
import { writeGz, readGz } from './discover.mjs';
import { DAY, HOUR, isoH } from './period.mjs';
import { aliveAt } from './aero.mjs';
import { bridgeShare, hourTicks, fineTick } from './fees.mjs';

export const FARM = Object.freeze({ base: Object.freeze({ chef: '0xc6a2db661d5a5690172d8eb0a7dea2d3008665a3', cake: '0x3055913c90fcc1a6ce9a358911721eeb942013a1', nft: '0x46a15b0b27311cedf172ab29e4f4766fbe7f4364' }) });
const Q128 = 2 ** 128, MASK = (1n << 256n) - 1n;
export const words = (r) => { const w = r?.ok ? decodeWords(r.data) : null; return w?.length ? w : null; };
export const call = (target, sig, args = []) => ({ target, data: encodeCall(sig, args) });
const TS = { target: MULTICALL3, data: selector('getCurrentBlockTimestamp()') };

// Hourly: [ts, totalAllocPoint, CAKE per second (all farms), the period's start and end] and per pool [allocPoint, staked
// liquidity at the price, counter (hex), the counter's own time]. null: not read; 0: the pool or its farm did not exist yet.
export async function farmStep({ dir, clock, from, to, lead = from, tick = null, log = console.log }) {
  const chain = 'base', { chef } = FARM[chain], f = path.join(dir, `farm-${chain}.json`); let P = {}; try { P = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* first time */ }
  // every farm that was paid at any of six dates of the span, whoever follows its pool; a pool's farm number and LM pool never change
  const paid = new Set();
  for (let i = 0; i <= 5; i++) {
    const t = from + Math.floor(((to - from) * i) / 5 / HOUR) * HOUR, b = clock(chain, t), [len] = (await multicall(chain, [call(chef, 'poolLength()')], b, { at: t })).map(words);
    if (!len) throw new Error('farm list not read');
    const a = (await multicall(chain, Array.from({ length: Number(len[0]) }, (_, j) => call(chef, 'poolInfo(uint256)', [{ t: 'uint', v: j + 1 }])), b, { at: t })).map(words);
    a.forEach((x, j) => { if (x && x[0] > 0n) paid.add(`${j + 1}:${toAddress(x[1])}`); });
  }
  const ask = [...paid].map((x) => x.split(':')).filter(([, id]) => !P[id]?.pid);
  if (ask.length) { const a = (await multicall(chain, ask.map(([, id]) => call(id, 'lmPool()')), clock(chain, to), { at: to })).map(words); ask.forEach(([pid, id], i) => { if (a[i]) P[id] = { pid: Number(pid), lm: toAddress(a[i][0]) }; }); fs.writeFileSync(f + '.tmp', JSON.stringify(P)); fs.renameSync(f + '.tmp', f); }
  const list = [...paid].map((x) => x.split(':')[1]).filter((id) => P[id]?.pid).map((id) => [id, P[id]]), days = []; for (let t = Math.floor(from / DAY) * DAY; t <= to; t += DAY) days.push(t);
  let n = 0, bad = 0;
  await mapLimit(days, 4, async (d) => {
    const g = path.join(dir, 'farm', chain, isoH(d).slice(0, 10) + '.json.gz'); let H = {}; try { H = readGz(g); } catch { /* none */ }
    let fresh = false;
    for (let t = d; t < d + DAY && t <= to; t += HOUR) {
      const ps = list.filter(([id]) => H[t]?.p[id] === undefined); if (!ps.length) continue;
      const a = (await multicall(chain, [TS, call(chef, 'totalAllocPoint()'), call(chef, 'latestPeriodCakePerSecond()'), call(chef, 'latestPeriodStartTime()'), call(chef, 'latestPeriodEndTime()'),
        ...ps.flatMap(([, x]) => [call(chef, 'poolInfo(uint256)', [{ t: 'uint', v: x.pid }]), call(x.lm, 'lmLiquidity()'), call(x.lm, 'rewardGrowthGlobalX128()'), call(x.lm, 'lastRewardTimestamp()')])], clock(chain, t), { at: t }));
      if (a.some((x) => x == null)) { bad++; continue; }
      const w = a.map(words), ts = Number(w[0][0]); if (Math.abs(ts - t) > 300) { bad++; continue; } // the block must be the hour asked for
      H[t] = { ts, all: Number(w[1]?.[0] ?? 0n), cps: Number(w[2]?.[0] ?? 0n) / 1e30, start: Number(w[3]?.[0] ?? 0n), end: Number(w[4]?.[0] ?? 0n), p: Object.assign(H[t]?.p || {}, Object.fromEntries(ps.map(([id], i) => { const [q, L, r, l] = w.slice(5 + 4 * i, 9 + 4 * i); return [id, q && L && r && l ? [Number(q[0]), Number(L[0]), r[0].toString(16), Number(l[0])] : 0]; }))) };
      fresh = true; n++;
    }
    if (fresh) writeGz(g, H);
    tick?.(Math.min(1, (n / 24 + 1) / days.length));
  });
  log(`${chain}: farm: ${list.length} farmed pools, ${n} hours read, ${bad} not read`);
}
export function loadFarm(dir, chain, hours) {
  const f = path.join(dir, `farm-${chain}.json`); if (!fs.existsSync(f)) return null;
  const by = new Map(), P = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const d of new Set(hours.map((t) => isoH(t).slice(0, 10)))) { const g = path.join(dir, 'farm', chain, d + '.json.gz'); if (fs.existsSync(g)) for (const [t, x] of Object.entries(readGz(g))) by.set(Number(t), x); }
  return { cake: FARM[chain].cake, pools: P, hours: hours.map((t) => by.get(t) ?? null) };
}

// ---- the arrays ------------------------------------------------------------------------------------------------------
// The CAKE the contract hands a pool from one read to the next: each read's own rate for its own part of the time, and
// nothing after a period's end. a, b: hourly rows; id: the pool.
export function paidBetween(a, b, id) {
  const rate = (x) => { const p = x.p[id]; return p && x.all > 0 ? (x.cps * p[0]) / x.all : 0; }, part = (r, t0, t1, end) => r * Math.max(0, Math.min(t1, end) - t0);
  if (b.start > a.start) return part(rate(a), a.ts, Math.min(b.start, b.ts), a.end) + part(rate(b), Math.max(a.ts, b.start), b.ts, b.end);
  return part(rate(a), a.ts, b.ts, Math.min(a.end, b.end) || a.end);
}
// The counter as it stands at the read itself: the contract moves it only when somebody trades.
export function counterAt(x, id) {
  const [alloc, L, r, last] = x.p[id], rate = x.all > 0 ? (x.cps * alloc) / x.all : 0, lag = Math.max(0, Math.min(x.ts, x.end) - last);
  return { base: BigInt('0x' + r), add: L > 0 ? (rate * lag * 1e18) / L : 0 };
}
const blank = (D) => (D.farm ||= { coin: new Int32Array(D.N).fill(-1), ok: new Uint8Array(D.N * D.T), paid: new Float32Array(D.N * D.T).fill(NaN), per: new Float64Array(D.N * D.T).fill(NaN), rate: new Float32Array(D.N * D.T).fill(NaN), staked: new Float64Array(D.N * D.T).fill(NaN) });
// D.farm, per pool: the coin it is paid in (-1: no farm); per pool and hour: paid, the coins the farm handed out since the last
// read; per, how many of them one unit of staked liquidity got that was at the price all hour; rate and staked, what is known
// at that hour about the next one (coins a second, 0 once the period is over; staked liquidity at the price).
export function addCake(D, farm) {
  const { T } = D, idx = new Map(D.pools.map((p) => [p.id, p.i])), ids = Object.entries(farm.pools).filter(([id, x]) => x.pid > 0 && idx.has(id)).map(([id]) => id), cake = D.coins.findIndex((c) => c.addr === farm.cake);
  if (cake < 0 || !ids.length) return;
  const F = blank(D); for (const id of ids) F.coin[idx.get(id)] = cake;
  for (let h = 0; h < T; h++) {
    const b = farm.hours[h], a = h ? farm.hours[h - 1] : null; if (!b) continue;
    for (const id of ids) {
      const k = idx.get(id) * T + h, q = b.p[id]; if (q === undefined) continue; if (!q) { F.rate[k] = 0; F.staked[k] = 0; continue; }
      F.rate[k] = b.all > 0 && b.end > b.ts ? (b.cps * q[0]) / b.all : 0; F.staked[k] = q[1];
      if (!a?.p[id]) continue;
      const c0 = counterAt(a, id), c1 = counterAt(b, id);
      F.paid[k] = paidBetween(a, b, id); F.per[k] = Math.max(0, Number((c1.base - c0.base) & MASK) / Q128 + c1.add - c0.add) / 1e18; F.ok[k] = 1;
    }
  }
}
// Aerodrome's gauges, from the pool's own state row (aero.mjs): [staked, counter, rate, counter's time, reserve, period end].
export function gaugeAt(g, t) {
  const staked = Number(BigInt('0x' + g[0])), rate = Number(BigInt('0x' + g[2])) / 1e18, res = Number(BigInt('0x' + g[4])) / 1e18, run = Math.min(rate * Math.max(0, t - g[3]), res);
  return { staked, rate, base: BigInt('0x' + g[1]), add: staked > 0 ? run / staked : 0, left: res - run, end: g[5] };
}
export function addGauges(D, raw, token) {
  const { T } = D, aero = D.coins.findIndex((c) => c.addr === token); if (aero < 0) return;
  for (const p of D.pools) {
    if (p.dex !== 'aerodrome') continue; let F = null, a = null; const life = raw.alive?.[raw.follow?.[p.i]?.gauge];
    for (let h = 0; h < T; h++) {
      const g = raw.states[h]?.[p.id]?.[7], k = p.i * T + h, b = g ? gaugeAt(g, D.hours[h]) : null;
      if (b) {
        F ||= blank(D); F.coin[p.i] = aero; F.rate[k] = b.left > 0 && b.end > D.hours[h] && aliveAt(life, D.hours[h]) === 1 ? b.rate : 0; /* a killed gauge takes no new stake: to a newcomer it pays nothing */ F.staked[k] = b.staked;
        if (a) { // the same week: the rate for the time, as long as the week's coins last. A new week begun in this hour: what the counter says was paid
          F.per[k] = Math.max(0, Number((b.base - a.base) & MASK) / Q128 / 1e18 + b.add - a.add);
          F.paid[k] = b.end === a.end ? Math.min(a.rate * 3600, a.left) : Math.min((F.per[k] * (a.staked + b.staked)) / 2, 3600 * Math.max(a.rate, b.rate)); /* never more than an hour at the week's rate: the counter alone runs up when nobody is staked at the price */ F.ok[k] = 1;
        }
      }
      a = b;
    }
  }
}

// Coins a staked range of liquidity L over [lo, hi) was paid between the last hour's read and hour h; null when the farm was not
// read. By time: the share of the hour the price is expected to have spent inside (fees.mjs), and there by its part of the
// staked liquidity at the price, its own included. That liquidity is the hour's own average, coins paid ÷ coins per unit.
// Who else shares an hour's coins: coins paid ÷ coins per unit is the stake the counter saw. But the counter also runs up when the
// price stands for a minute where almost nobody is staked: a range near the price gets nothing of that. So when it
// says a quarter or less of the smaller stake seen at the hour's two ends, that stake counts instead (found on real stakers: one
// pool looked ten thousand times too good without this).
export const sharers = (F, k) => { const a = F.staked[k - 1] || 0, b = F.staked[k] || 0; const x = F.per[k] > 0 ? F.paid[k] / F.per[k] : 0, m = Math.min(a, b); return !(x > 0) ? Math.max(a, b) : x * SPIKE < m ? m : x; };
const SPIKE = 4; // tried on 3,242 real stakes: 1 pays 8% too little, 10 lets the spikes back in, 4 is 1.6% low in all
export function rewardGain(D, p, h, { lo, hi, L }, faults = {}) {
  const F = D.farm, k = p * D.T + h; if (!F || F.coin[p] < 0) return 0;
  if (!F.ok[k] || !D.ok[k] || D.prev[k] < 0) return null;
  let paid = F.paid[k], others = sharers(F, k); const st = Math.max(F.staked[k - 1] || 0, F.staked[k] || 0);
  if (faults.wholePool) others = D.L[k]; // planted faults (sim.test.mjs)
  if (faults.constantRate || faults.pastEnd) { let r = 0; for (let x = 0; x < h && !(r > 0); x++) r = F.paid[p * D.T + x] || 0; if (faults.constantRate || !(paid > 0)) { paid = r; others = st; } }
  if (!(paid > 0)) return 0;
  const f = faults.rewardOutOfRange ? 1 : bridgeShare(fineTick(D, p * D.T + D.prev[k]), fineTick(D, k), lo, hi, hourTicks(D, p, h) * Math.sqrt(h - D.prev[k]));
  return (paid * f * L) / (L + others);
}
