// The farms against people who really staked (public data; only ratios are printed, never who).
//   stakers  every range staked in a farm at the start of a past day and still there, unchanged, at its end: what the farm's own
//            books say it earned in between, against the engine for the same range and liquidity
//   claims   real Harvest / ClaimRewards events: the coins paid out, less what was already waiting some hours before, against
//            the engine for those hours
import { topic } from '../../lib/keccak.mjs';
import { signed, toAddress } from '../../lib/abi.mjs';
import { multicall, rpc, LOGNODE, hx, mapLimit } from './net.mjs';
import { FARM, words, call } from './farm.mjs';
import { rewardGain } from './farm.mjs';
import { rnd } from './policies.mjs';

const MASK = (1n << 256n) - 1n, Q128 = 2 ** 128, u = (v) => ({ t: 'uint', v }), int = (v) => ({ t: 'int', v }), adr = (v) => ({ t: 'address', v });
const { chef, nft } = FARM.base;
export const AERO_NFT = Object.freeze({ '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a': '0x827922686190790b37229fd06084350e74485b72', '0xade65c38cd4849adba595a4323a8c7ddfe89716a': '0xa990c6a764b73bf43cee5bb40339c3322fb9d55f', '0xf8f2eb4940cfe7d13603dddd87f123820fc061ef': '0xe1f8cd9ac4e4a65f54f38a5cdafca44f6dd68b53' });
// a staked CAKE range: [liquidity, boosted liquidity, lower, upper, …, owner, farm number, boost]
export const cakeInfo = (id) => call(chef, 'userPositionInfos(uint256)', [u(id)]);
export const readCakeInfo = (w) => (w && w.length >= 9 && w[0] > 0n ? { L: w[0], boosted: w[1], lo: Number(signed(w[2])), hi: Number(signed(w[3])), pid: Number(w[7]) } : null);
export const readNftPos = (w) => (w && w.length >= 8 && w[7] > 0n ? { L: w[7], lo: Number(signed(w[5])), hi: Number(signed(w[6])) } : null); // positions(): …, 5 lower, 6 upper, 7 liquidity

async function many(ask, h, D, clock) { return (await multicall('base', ask, clock('base', D.hours[h]), { at: D.hours[h], chunk: 900 })).map(words); }

// The ranges staked at hour h: { pool index → [{ id, L, lo, hi }] }; cap: at most so many, drawn at random.
export async function stakedAt(D, raw, clock, h, { cap = 4000, perGauge = 60, only = null } = {}) {
  const out = [], T = D.T;
  const [n] = await many([call(nft, 'balanceOf(address)', [adr(chef)])], h, D, clock), total = Number(n[0]), pick = Array.from({ length: total }, (_, i) => i).sort((a, b) => rnd('s', h, a) - rnd('s', h, b)).slice(0, cap);
  const ids = (await many(pick.map((i) => call(nft, 'tokenOfOwnerByIndex(address,uint256)', [adr(chef), u(i)])), h, D, clock)).filter(Boolean).map((w) => w[0]);
  const byPid = new Map(); if (raw.farm) for (const [id, x] of Object.entries(raw.farm.pools)) if (x.pid) byPid.set(x.pid, id); const idx = new Map(D.pools.map((p) => [p.id, p.i]));
  (await many(ids.map(cakeInfo), h, D, clock)).forEach((w, i) => { const x = readCakeInfo(w), p = x && idx.get(byPid.get(x.pid)); if (x && p != null && D.farm.rate[p * T + h] > 0 && (!only || only === 'cake')) out.push({ kind: 'cake', id: ids[i], p, ...x }); });
  if (only !== 'cake') for (const p of D.pools.filter((q) => q.dex === 'aerodrome' && D.farm.coin[q.i] >= 0 && D.farm.rate[q.i * T + h] > 0)) {
    const f = raw.follow[p.i], N = AERO_NFT[f.factory], [c] = await many([call(N, 'balanceOf(address)', [adr(f.gauge)])], h, D, clock); if (!c) continue;
    const k = Array.from({ length: Number(c[0]) }, (_, i) => i).sort((a, b) => rnd('g', h, a) - rnd('g', h, b)).slice(0, perGauge); if (!k.length) continue;
    const t = (await many(k.map((i) => call(N, 'tokenOfOwnerByIndex(address,uint256)', [adr(f.gauge), u(i)])), h, D, clock)).filter(Boolean).map((w) => w[0]);
    (await many(t.map((id) => call(N, 'positions(uint256)', [u(id)])), h, D, clock)).forEach((w, i) => { const x = readNftPos(w); if (x) out.push({ kind: 'aero', id: t[i], p: p.i, nft: N, ...x }); });
  }
  return out;
}
const growthCall = (D, raw, x) => (x.kind === 'cake' ? call(raw.farm.pools[D.pools[x.p].id].lm, 'getRewardGrowthInside(int24,int24)', [int(x.lo), int(x.hi)]) : call(D.pools[x.p].id, 'getRewardGrowthInside(int24,int24,uint256)', [int(x.lo), int(x.hi), u(0)]));
const infoCall = (x) => (x.kind === 'cake' ? cakeInfo(x.id) : call(x.nft, 'positions(uint256)', [u(x.id)])), readInfo = (x, w) => (x.kind === 'cake' ? readCakeInfo(w) : readNftPos(w));
const ownerCall = (x) => call(x.kind === 'cake' ? nft : x.nft, 'ownerOf(uint256)', [u(x.id)]);

export async function stakersCheck(D, raw, clock, h, { hours = 24, ...o } = {}) {
  const S = await stakedAt(D, raw, clock, h, o), end = h + hours, a = await many(S.map((x) => growthCall(D, raw, x)), h, D, clock);
  const b = await many(S.flatMap((x) => [infoCall(x), growthCall(D, raw, x), ownerCall(x)]), end, D, clock), a2 = await many(S.map(ownerCall), h, D, clock), out = [];
  S.forEach((x, i) => {
    const y = readInfo(x, b[3 * i]); if (!y || y.L !== x.L || y.lo !== x.lo || y.hi !== x.hi || !a[i] || !b[3 * i + 1] || !a2[i] || a2[i][0] !== b[3 * i + 2]?.[0]) return; // moved, or taken out, during the day
    const grew = Number((b[3 * i + 1][0] - a[i][0]) & MASK) / Q128, L = Number(x.L), truth = (grew * L) / 1e18; let est = 0, gap = 0, inside = 0, all = 0;
    for (let t = h + 1; t <= end; t++) { // the range is part of the staked liquidity already: what one unit got, times its own
      const k = x.p * D.T + t; if (!D.farm.ok[k]) { gap++; continue; } const f = rewardGain(D, x.p, t, { lo: x.lo, hi: x.hi, L: 1e-9 }) / 1e-9; est += f * L; all += D.farm.per[k] * L; if (D.tick[k] >= x.lo && D.tick[k] < x.hi) inside++;
    }
    if (gap) return; out.push({ kind: x.kind, p: x.p, pool: D.pools[x.p].name, h, truth, est, all, inside: inside / hours, half: ((x.hi - x.lo) / 2) * Math.log(1.0001), share: L / (D.farm.staked[x.p * D.T + h] || Infinity), boost: x.boosted != null ? Number(x.boosted) / L : 1, L, lo: x.lo, hi: x.hi, poolId: D.pools[x.p].id });
  });
  return out;
}

const EV = { cake: topic('Harvest(address,address,uint256,uint256,uint256)'), aero: topic('ClaimRewards(address,uint256)') };
// Real payouts in `windows` stretches of 100 blocks spread over the day that ends at hour hB.
export async function claimsCheck(D, raw, clock, hB, { windows = 24, back = [24, 12, 6, 3, 1], log = () => {} } = {}) {
  const T = D.T, out = [], byPid = new Map(Object.entries(raw.farm.pools).map(([id, x]) => [x.pid, id])), idx = new Map(D.pools.map((p) => [p.id, p.i])), logs = [];
  const t0 = D.hours[hB] - 86400, step = 86400 / windows;
  for (let i = 0; i < windows; i++) { const t = Math.floor(t0 + (i + 0.5) * step), b = clock('base', t); const r = await rpc(LOGNODE.base, 'eth_getLogs', [{ address: chef, topics: [[EV.cake]], fromBlock: hx(b - 99), toBlock: hx(b) }], { at: t }); if (Array.isArray(r)) logs.push(...r.map((l) => ({ l, t }))); }
  const S = []; for (const { l, t } of logs) { const pid = Number(BigInt(l.topics[2])), p = idx.get(byPid.get(pid)); if (p == null) continue; const id = BigInt(l.topics[3]), reward = BigInt('0x' + l.data.slice(66, 130)), block = parseInt(l.blockNumber, 16); if (reward > 0n) S.push({ kind: 'cake', id, p, reward, block, t: t - (clock('base', t) - block) * 2 }); }
  log(`${logs.length} payouts seen, ${S.length} from farms the data follows`);
  await mapLimit(S, 3, async (x) => {
    const pend = call(chef, 'pendingCake(uint256)', [u(x.id)]), [i0, p0] = (await multicall('base', [cakeInfo(x.id), pend], x.block - 1, { at: x.t })).map(words), info = readCakeInfo(i0); if (!info || !p0) return;
    const hE = Math.floor((x.t - D.hours[0]) / 3600), r = { pool: D.pools[x.p].name, p: x.p, booked: Number(x.reward) / Number(p0[0]), half: ((info.hi - info.lo) / 2) * Math.log(1.0001) };
    for (const k of back) {
      const h = hE - k; if (h < 1) continue; const [i1, p1] = await many([cakeInfo(x.id), pend], h, D, clock), y = readCakeInfo(i1);
      if (!y || y.L !== info.L || !p1 || p1[0] > p0[0]) continue; // not there yet, changed, or paid out in between
      let est = 0, ok = true; for (let t = h + 1; t <= hE + 1; t++) { const g = rewardGain(D, x.p, t, { lo: info.lo, hi: info.hi, L: 1e-9 }); if (g == null) { ok = false; break; } est += (g / 1e-9) * Number(info.L) * (t <= hE ? 1 : (x.t - D.hours[hE]) / 3600); }
      if (ok) { out.push({ ...r, hours: k, truth: Number(x.reward - p1[0]) / 1e18, est }); return; }
    }
    out.push({ ...r, hours: 0 });
  });
  return out;
}
// The same for Aerodrome: a stake taken out of a gauge pays its AERO in the same transaction (one of each in it, so they belong
// together); what it had earned some hours before comes from the gauge itself (earned).
const GW = topic('Withdraw(address,uint256,uint128)');
export async function gaugeClaims(D, raw, clock, hB, { windows = 24, max = 150, back = [24, 12, 6, 3, 1], log = () => {} } = {}) {
  const T = D.T, out = [], by = new Map(D.pools.filter((p) => p.dex === 'aerodrome' && D.farm.coin[p.i] >= 0).map((p) => [raw.follow[p.i].gauge, p])), logs = [], t0 = D.hours[hB] - 86400;
  for (let i = 0; i < windows; i++) { const t = Math.floor(t0 + ((i + 0.5) * 86400) / windows), b = clock('base', t), r = await rpc(LOGNODE.base, 'eth_getLogs', [{ address: [...by.keys()], topics: [[GW, EV.aero]], fromBlock: hx(b - 99), toBlock: hx(b) }], { at: t }); if (Array.isArray(r)) logs.push(...r.map((l) => ({ l, t }))); }
  const tx = new Map(); for (const x of logs) { const k = x.l.transactionHash + x.l.address; if (!tx.has(k)) tx.set(k, []); tx.get(k).push(x); }
  const S = [...tx.values()].filter((v) => v.length === 2 && v.some((x) => x.l.topics[0] === GW) && v.some((x) => x.l.topics[0] === EV.aero)).map((v) => { const w = v.find((x) => x.l.topics[0] === GW), c = v.find((x) => x.l.topics[0] === EV.aero), block = parseInt(w.l.blockNumber, 16); return { p: by.get(w.l.address.toLowerCase()), id: BigInt(w.l.topics[2]), user: toAddress(BigInt(w.l.topics[1])), reward: BigInt(c.l.data), block, t: w.t - (clock('base', w.t) - block) * 2 }; }).filter((x) => x.reward > 0n);
  // (what is waiting must grow with the hours: if not, it was paid out in between)
  // most stakes taken out are bots' that lived for minutes: first which of them were already there hours before
  for (const x of S) { x.hE = Math.floor((x.t - D.hours[0]) / 3600); x.f = raw.follow[x.p.i]; x.N = AERO_NFT[x.f.factory]; x.due = call(x.f.gauge, 'earned(address,uint256)', [adr(x.user), u(x.id)]); x.pos = call(x.N, 'positions(uint256)', [u(x.id)]); }
  for (const hE of new Set(S.map((x) => x.hE))) for (const k of [...back].sort((a, b) => a - b)) { const l = S.filter((x) => x.hE === hE && (k === Math.min(...back) || x.k)), a = await many(l.flatMap((x) => [x.pos, x.due]), hE - k, D, clock); l.forEach((x, i) => { const y = readNftPos(a[2 * i]), d = a[2 * i + 1]; if (y && d && d[0] <= (x.k ? x.was : x.reward) && (!x.k || y.L === x.y.L)) Object.assign(x, { k, y, was: d[0] }); }); }
  const old = S.filter((x) => x.k).sort((a, b) => rnd('c', String(a.id)) - rnd('c', String(b.id))).slice(0, max); log(`${logs.length} events, ${S.length} stakes taken out and paid, ${old.length} of them hours old`);
  await mapLimit(old, 3, async (x) => {
    const [p0, d0] = (await multicall('base', [x.pos, x.due], x.block - 1, { at: x.t })).map(words), info = readNftPos(p0); if (!info || !d0 || info.L !== x.y.L) return; // changed in between
    let est = 0; for (let t = x.hE - x.k + 1; t <= x.hE + 1; t++) { const g = rewardGain(D, x.p.i, t, { lo: info.lo, hi: info.hi, L: 1e-9 }); if (g == null) return; est += (g / 1e-9) * Number(info.L) * (t <= x.hE ? 1 : (x.t - D.hours[x.hE]) / 3600); }
    out.push({ pool: x.p.name, p: x.p.i, booked: d0[0] > 0n ? Number(x.reward) / Number(d0[0]) : NaN, half: ((info.hi - info.lo) / 2) * Math.log(1.0001), hours: x.k, truth: Number(x.reward - x.was) / 1e18, est });
  });
  return out;
}
