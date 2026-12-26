// A wallet that lives through many months: each month's data is loaded by itself (with the 30 days before it), and at the
// month's end the wallet is carried over to the next one, coin by coin and range by range, at the same hour.
import { indexPairs, hour, Wallet } from './engine.mjs';
import { View } from './view.mjs';

export const baseH = (D) => Math.round(D.hours[0] / 3600); // absolute hour of index 0
export const start = (D, o) => { if (!D.pairPools) indexPairs(D); const w = new Wallet(D, o); w.stress = o.stress || null; w.record(o.h0); return begin({ w, policy: o.policy, me: w.snapshot(o.h0), out: { series: [], closed: [], trades: [], notes: [], seams: [] } }); };
// What the month's own audit counts from (audit.mjs).
function begin(r) { const w = r.w; w.seg = { h: w.h, led: { ...w.led } }; for (const q of w.pos) q.seg = { h: w.h, fee: q.feeUsd, rewAll: q.rewAll, rewUsd: q.rewUsd }; return r; }
export function runTo(r, h1) { const v = new View(r.w.D, r.w.h); for (let h = r.w.h + 1; h <= h1; h++) r.me = hour(r.w, r.policy, v, r.me, h); return r; }

// The month's logs with names that outlive its data: hours since 1970, pool ids, coin addresses.
export function flush(r) {
  const { w, out } = r, D = w.D, b = baseH(D), pid = (i) => D.pools[i].id, coin = (c) => (c >= 0 ? D.coins[c].addr : null);
  out.series.push(...w.series.map((x) => [x[0] + b, ...x.slice(1)])); out.closed.push(...w.closed.map((q) => ({ ...q, p: pid(q.p), pool: D.pools[q.p].name, opened: q.opened + b, closed: q.closed + b, rc: coin(q.rc) })));
  const trade = (t) => ({ ...t, h: t.h + b, a: coin(t.a), b: coin(t.b), path: t.path.map(pid) });
  out.trades.push(...w.trades.map(trade)); out.notes.push(...w.notes.map((n) => ({ ...n, h: n.h + b, ...(n.swaps ? { swaps: n.swaps.map(trade) } : {}) })));
  w.series = []; w.closed = []; w.trades = []; w.notes = [];
}
// Carries the wallet from its month's data to the next month's (N). Whatever N does not know is left first: a pool nobody
// traded for a month is closed, its coins sold, in the old month. The two months can price a coin a hair apart (they follow
// different pools): that difference is booked as a price move and kept in `seams`.
export function carry(r, N) {
  const { w, policy } = r, D = w.D, h = w.h; if (!N.pairPools) indexPairs(N);
  const pi = new Map(N.pools.map((p) => [p.id, p.i])), ci = new Map(N.coins.map((c, i) => [c.addr, i])), to = (c) => ci.get(D.coins[c].addr);
  for (const q of [...w.pos]) if (!pi.has(D.pools[q.p].id)) { const p = D.pools[q.p]; if (w.close(q, h, 'no longer followed', { sell: true })) w.toCash(h, 'no longer followed', [p.c0, p.c1]); }
  const drop = (m) => { for (const [c, x] of [...m]) if (x > 0 && to(c) == null) { const v = x * w.usd(c, h); w.led.price -= v; w.notes.push({ h, note: 'written off: a coin no pool followed trades', usd: v }); m.set(c, 0); } };
  if ([...w.bal].some(([c, x]) => x > 0 && to(c) == null)) w.toCash(h, 'no longer followed'); drop(w.bal); drop(w.rew);
  w.check(h); w.series.pop(); w.record(h); const before = w.count(h); flush(r);
  const s = baseH(D) - baseH(N), move = (m) => new Map([...m].filter(([c]) => to(c) != null).map(([c, x]) => [to(c), x]));
  w.bal = move(w.bal); w.rew = move(w.rew); w.sold = move(w.sold); w.home = to(w.home); w.approved = new Set([...w.approved].map((k) => { const m = /^(\d+)(\D.*)$/.exec(k); return m ? (to(Number(m[1])) == null ? null : to(Number(m[1])) + m[2]) : k; }).filter(Boolean));
  for (const q of w.pos) { q.p = pi.get(D.pools[q.p].id); q.h += s; q.opened += s; if (q.stakedAt != null) q.stakedAt += s; if (q.rc >= 0) q.rc = to(q.rc); }
  w.refused = new Map([...w.refused].filter(([p]) => pi.has(D.pools[p].id)).map(([p, t]) => [pi.get(D.pools[p].id), t + s]));
  w.D = N; w.h = h + s; let div = 0;
  for (const q of w.pos) { const p = N.pools[q.p], d = w.posValue(q, w.h) - q.e0 * w.usd(p.c0, w.h) - q.e1 * w.usd(p.c1, w.h); div += d - q.div; q.div = d; }
  const diff = w.count(w.h) - before; w.led.div += div; w.led.price += diff - div; r.out.seams.push([w.h + baseH(N), diff]); w.check(w.h);
  if (policy.start != null) policy.start += s; policy.log = []; r.me = w.snapshot(w.h);
  return begin(r);
}
