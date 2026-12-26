// Checks on a finished run, worked out a second way from the raw arrays, so that a fault in the engine shows up here.
// Each returns a list of plain sentences; empty means clean.
import { GAS } from './engine.mjs';
import { followed } from './samples.mjs';
import { sharers } from './farm.mjs';

// Every position's fees against what the pool's counters allow, its time in range, and the gas of every transaction.
export function auditWallet(D, w, { slack = 1.02 } = {}) {
  const bad = [], T = D.T, all = [...w.closed, ...w.pos.map((q) => ({ ...q, closed: w.h, open: true }))];
  let txs = 0, fees = 0;
  for (const q of all) {
    const p = D.pools[q.p]; let most = 0, near = false;
    const since = q.seg?.h ?? q.opened, feeUsd = q.feeUsd - (q.seg?.fee ?? 0); // a range carried over from the month before counts from the month's start
    txs += (q.open ? 1 : 2) - (q.seg ? 1 : 0); fees += feeUsd;
    for (let h = since + 1; h <= q.closed; h++) {
      const k = q.p * T + h; if (!D.ok[k] || D.prev[k] < 0) continue;
      const a = D.tick[q.p * T + D.prev[k]], b = D.tick[k], pad = 6.01 * Math.sqrt(h - D.prev[k]) * hourMove(D, q.p, h); // far outside at both ends: nothing can have been earned
      if (Math.max(a, b) + pad < q.lo || Math.min(a, b) - pad > q.hi) continue;
      near = true;
      const Lp = Math.min(D.L[q.p * T + D.prev[k]], D.L[k]), u0 = D.usd[p.c0 * T + h] || 0, u1 = D.usd[p.c1 * T + h] || 0;
      most += ((D.g0[k] / 10 ** p.d0) * u0 + (D.g1[k] / 10 ** p.d1) * u1) * ((q.L * Lp) / (Lp + q.L)); // the whole hour in range, own liquidity in the pool
    }
    if (q.staked && p.dex === 'aerodrome') { if (q.feeUsd > (q.feeAtStake ?? 0) + 1e-9) bad.push(`position ${q.id} is staked on Aerodrome and yet was paid swap fees`); }
    if (!near && feeUsd > 0) bad.push(`position ${q.id} earned fees though the price was never near its range`);
    most *= Math.max(1, q.fix ?? w.fix?.get(q.id) ?? 1); // where the ticks beside the range prove more than the hourly counters show (traincheck.mjs), that much is allowed
    if (feeUsd > most * slack + 1e-9) bad.push(`position ${q.id} earned more than the pool's counters allow (${feeUsd.toFixed(4)} against ${most.toFixed(4)})`);
  }
  const L0 = w.seg?.led || { fees: 0, reward: 0, gas: 0 };
  if (Math.abs(fees - (w.led.fees - L0.fees)) > 1e-6 * Math.max(1, w.start)) bad.push(`fees in the books (${(w.led.fees - L0.fees).toFixed(4)}) are not the sum of the positions' (${fees.toFixed(4)})`);
  // rewards: what the farm's own counter gave a unit of staked liquidity each hour (thinned by this range's own part) is owed in
  // full while the price was well inside, nothing while it was well outside, and at most that near an edge
  let rewUsd = 0;
  for (const q of all.filter((x) => x.staked)) {
    const F = D.farm; let lo = 0, hi = 0; rewUsd += q.rewUsd - (q.seg?.rewUsd ?? 0); const got = q.rewAll - (q.seg?.rewAll ?? 0);
    for (let h = Math.max(q.seg?.h ?? q.opened, q.stakedAt ?? q.opened) + 1; h <= q.closed; h++) {
      const k = q.p * T + h; if (!F.ok[k] || !D.ok[k] || D.prev[k] < 0) continue;
      const paid = F.paid[k], full = paid > 0 ? (paid * q.L) / (q.L + sharers(F, k)) : 0;
      const a = D.tick[q.p * T + D.prev[k]], b = D.tick[k], pad = 6.01 * Math.sqrt(h - D.prev[k]) * hourMove(D, q.p, h);
      if (Math.max(a, b) + pad < q.lo || Math.min(a, b) - pad > q.hi) continue;
      hi += full; if (Math.min(a, b) - pad > q.lo && Math.max(a, b) + pad < q.hi) lo += full;
    }
    if (got > hi * 1.001 + 1e-12) bad.push(`position ${q.id} was paid more reward than the farm had for it (${got.toFixed(6)} against ${hi.toFixed(6)})`);
    if (got < lo * 0.999 - 1e-12) bad.push(`position ${q.id} was paid less reward than the farm owed it (${got.toFixed(6)} against ${lo.toFixed(6)})`);
  }
  if (Math.abs(rewUsd - (w.led.reward - L0.reward)) > 1e-6 * Math.max(1, w.start)) bad.push('reward in the books is not the sum of the positions\'');
  txs += w.trades.length;
  const lo = Math.min(...[...D.gasWei].filter((x) => x > 0)), ethLo = Math.min(...[...D.usd.subarray(D.eth * T, D.eth * T + T)].filter((x) => x > 0)), floor = (txs * GAS.swap * 0.9 * lo * ethLo) / 1e18;
  if (txs && !(w.led.gas - L0.gas >= floor)) bad.push(`${txs} transactions cost ${(w.led.gas - L0.gas).toFixed(6)} in gas, under the least possible ${floor.toFixed(6)}`);
  for (const t of w.trades) if (t.cost < -1e-6 * t.inV - 1e-9) { bad.push(`a swap at hour ${t.h} came out ${((-100 * t.cost) / t.inV).toFixed(2)}% above the market`); break; }
  if (w.series.some(([, v]) => !Number.isFinite(v))) bad.push('an hour without a value');
  for (const [h, v, f, p, d, g, s, c, cp, cs] of w.series) if (Math.abs(v - (w.start + f + p + d - g - s + c + cp - cs)) > 1e-6 * Math.max(1, w.start)) { bad.push(`the books do not add up at hour ${h}`); break; }
  return bad;
}
const hourMove = (D, p, h) => { const o = p * D.T, a = Math.max(0, h - 24), n = D.cumN[o + h] - D.cumN[o + a]; return n > 0 ? Math.sqrt((D.cumR2[o + h] - D.cumR2[o + a]) / n) / Math.log(1.0001) : 0; };

// Hours that were not read must be unread everywhere, and the first read after a gap must carry the whole gap's fees.
export function auditGaps(D, raw) {
  const bad = [], M = (1n << 256n) - 1n;
  for (const p of D.pools) {
    let last = null, sum = 0, first = null;
    for (let h = 0; h < D.T; h++) {
      const r = raw.states[h]?.[p.id], k = p.i * D.T + h;
      if (!Array.isArray(r)) { if (D.ok[k] || !Number.isNaN(D.sp[k]) || !Number.isNaN(D.g0[k])) bad.push(`${p.name}: hour ${h} was not read but has a value`); continue; }
      first ||= r; last = r; if (!Number.isNaN(D.g0[k])) sum += D.g0[k];
    }
    if (first && last) { const whole = Number((BigInt('0x' + last[3]) - BigInt('0x' + first[3])) & M) / 2 ** 128; if (Math.abs(sum - whole) > 1e-9 * Math.max(whole, 1e-300)) bad.push(`${p.name}: the hours' fees do not add up to the counter's`); }
  }
  return bad;
}
// Every pool that ever met the sample rule is in the data, the dead ones too.
export function auditUniverse(D, chain, samples, meta) {
  const have = new Set(D.pools.map((p) => p.id)), want = followed(chain, samples, meta, {}).pools;
  return want.filter((p) => !have.has(p.id)).map((p) => `${p.id.slice(0, 10)} met the rule but is not in the data`);
}
