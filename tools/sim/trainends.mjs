// Always check both ends: node tools/sim/trainends.mjs --chain C --out DIR [--n 8] [--cap 48] [--months …] [--no-swaps]
//   --each E,S  the whole best and worst tenth of these wallets' own ranges, by result per dollar, instead of a spread over everybody's
//   --calls 500 at most so many log reads a range: a longer one is replayed from its start for as long as that reaches
// The best and the worst tenth of the training runs' wallet days, held against a second price source, and a spread of their best
// and worst ranges replayed swap by swap with their own liquidity in the pool. (Every swap and every range is checked by
// traincheck.mjs already; this asks whether what stands out is real, and says when nothing can confirm it.)
import fs from 'node:fs';
import path from 'node:path';
import { RUN as MONTHS, RUN_FIRST as FIRST, DAY, HOUR } from './period.mjs';
import { makeClock } from './clock.mjs';
import { loadData } from './dataset.mjs';
import { indexPairs } from './engine.mjs';
import { baseH } from './months.mjs';
import { load } from './judge.mjs';
import { daySwaps, replayPair } from './validate.mjs';
import { netStats } from './net.mjs';

import { logsFrom } from './net.mjs';

const pc = (x) => (x == null || !Number.isFinite(x) ? '—' : (100 * x).toFixed(1) + '%');
// The tenth at either end, and `n` of it spread evenly from the very best (or worst) inwards.
export function ends(list, f, share = 0.1) { const s = [...list].sort((a, b) => f(b) - f(a)), k = Math.ceil(s.length * share); return { top: s.slice(0, k), bottom: s.slice(-k).reverse() }; }
export const spread = (l, n) => (l.length <= n ? l : Array.from({ length: n }, (_, i) => l[Math.floor((i * i * (l.length - 1)) / ((n - 1) * (n - 1)))])); // denser near the end itself
// A day of a wallet: did the coins it held move alike in both price sources? → { state: 'alike' | 'differs' | 'unconfirmed', gap }
export function dayCheck(D, held, h0, h1, tol = 0.05) {
  let gap = 0, seen = 0, blind = 0; for (const c of held) { if (D.coins[c].kind === 'usd') continue; const at = (a, h) => a[c * D.T + h], m = at(D.usd, h1) / at(D.usd, h0), q = at(D.alt, h1) / at(D.alt, h0); if (!(m > 0) || !(q > 0)) { blind++; continue; } seen++; gap = Math.max(gap, Math.abs(m / q - 1)); }
  return { state: gap > tol ? 'differs' : blind ? 'unconfirmed' : 'alike', gap, seen, blind };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; }, chain = arg('chain'), dir = path.resolve(arg('data', process.env.SIM_DATA)), n = Number(arg('n', 8)), cap = Number(arg('cap', 48)), months = MONTHS.filter((m) => !arg('months') || arg('months').split(',').includes(m.id)), each = arg('each')?.split(','), calls = Number(arg('calls', Infinity));
  const R = load(path.resolve(arg('out'))).filter((r) => r.g.chain === chain && !r.g.idle && !/random/.test(r.g.id) && (!each || each.includes(r.g.id))), clock = makeClock(JSON.parse(fs.readFileSync(path.join(dir, 'eth-midnights.json'), 'utf8')));
  const all = R.flatMap((r) => [...r.closed, ...r.open].map((q) => ({ ...q, w: r.g.id }))), long = all.filter((q) => q.closed - q.opened >= 6 && q.usd0 > 0 && !(q.lo < -880000)), rate = (q) => (q.feeUsd + (q.rewUsd || 0)) / q.usd0 / (q.closed - q.opened), net = (q) => (q.feeUsd + (q.rewUsd || 0) + (q.div || 0)) / q.usd0;
  const days = R.flatMap((r) => r.daily.slice(1).map((x, i) => ({ r, h0: r.daily[i][0], h1: x[0], d: x[1] - r.daily[i][1], s: (x[1] - r.daily[i][1]) / r.daily[i][1] }))), E = ends(days, (x) => x.s), T = { top: {}, bottom: {} }, odd = [];
  const a = ends(long, rate), b = ends(long, net), pick = [['most fees', spread(a.top, n)], ['best result', spread(b.top, n)], ['worst result', spread(b.bottom, n)], ['full range', spread(ends(all.filter((q) => q.lo < -880000 && q.closed - q.opened >= 6), rate).top, n)]].filter((x) => !arg('which') || arg('which').split(',').includes(x[0])), sum = {};
  if (each) pick.splice(0, Infinity, ...each.flatMap((id) => { const e = ends(all.filter((q) => q.w === id && q.closed > q.opened && q.usd0 > 0), net); return e.top.length ? [[`${id} best`, e.top], [`${id} worst`, e.bottom]] : []; }));
  const reach = (h0, h1) => { if (calls === Infinity) return h1; const step = logsFrom(chain, h0 * HOUR).step; let h = h0 + 1; while (h < h1 && (clock(chain, (h + 1) * HOUR) - clock(chain, h0 * HOUR)) / step <= calls) h++; return h; };
  const one = async (name, q, D, b0, most = cap) => {
    const p = D.pools.find((x) => x.id === q.p), hA = q.opened - b0, hB = reach(q.opened, Math.min(q.closed, q.opened + most)) - b0, whole = hB + b0 === q.closed;
    const got = await daySwaps(D, clock, [p], hA, hB); if (!got) { console.log(name, q.w, p.name, 'swaps not read'); return; }
    const x = replayPair(D, p, got.by.get(p.id), got, hA, hB, { r: ((q.hi - q.lo) / 2) * Math.log(1.0001), usd: q.usd0, range: [q.lo, q.hi], feeProtocol: D.raw.states[hA][p.id][5] }); if (!x) { console.log(name, q.w, p.name, 'no replay'); return; }
    const s = (sum[name] ||= { n: 0, ex: 0, es: 0, off: [], bx: 0, bk: 0 }); s.n++; s.ex += x.exact; s.es += x.est; if (x.exact > 0) s.off.push(x.est / x.exact - 1); if (whole && !q.staked) { s.bx += x.exact; s.bk += q.feeUsd; }
    console.log(name, q.w, p.name, new Date(q.opened * 36e5).toISOString().slice(0, 13), `${hB - hA} h of ${q.closed - q.opened}`, `$${q.usd0.toFixed(0)}`, `${x.swaps} swaps`, `exact $${x.exact.toFixed(2)}`, `engine $${x.est.toFixed(2)}`, pc(x.est / x.exact - 1), whole && !q.staked ? `booked $${q.feeUsd.toFixed(2)}` : '', 'own share', pc(x.share), 'net', pc(net(q)), q.staked ? 'STAKED: these are the fees it would have had unstaked' : '');
  };
  console.log(`${chain}: ${R.length} wallets, ${days.length} wallet days (a tenth: ${E.top.length}), ${long.length} ranges held 6 hours or more (a tenth: ${a.top.length})`);
  for (const m of months) {
    const mine = (h0, h1) => h0 >= m.from / HOUR && h1 <= m.to / HOUR, D = indexPairs(loadData(dir, chain, { from: Math.max(FIRST, m.from - 30 * DAY), to: m.to, tag: arg('tag') === 'none' ? null : m.id })), b0 = baseH(D), pi = new Map(D.pools.map((p) => [p.id, p.i]));
    for (const e of ['top', 'bottom']) for (const x of E[e].filter((y) => mine(y.h0, y.h1))) {
      const held = new Set(); for (const q of [...x.r.closed, ...x.r.open]) if (q.opened < x.h1 && q.closed > x.h0 && pi.has(q.p)) { const p = D.pools[pi.get(q.p)]; held.add(p.c0); held.add(p.c1); }
      const c = dayCheck(D, held, x.h0 - b0, x.h1 - b0); T[e][c.state] = (T[e][c.state] || 0) + 1; if (c.state === 'differs') odd.push([Math.abs(x.d), `${x.r.g.id} ${new Date(x.h0 * 36e5).toISOString().slice(0, 10)} ${pc(x.s)} coins ${[...held].map((k) => D.coins[k].sym).join('+')} sources ${pc(c.gap)} apart`]);
    }
    if (!process.argv.includes('--no-swaps') && !each) for (const [name, list] of pick) for (const q of list) if (q.opened >= m.from / HOUR && q.opened < m.to / HOUR && pi.has(q.p) && reach(q.opened, Math.min(q.closed, q.opened + cap)) - b0 < D.T) await one(name, q, D, b0);
  }
  // one wallet's own ranges, each over its whole life (through the months' ends) as far as the log reads allow
  if (each) for (const [name, list] of pick) for (const q of list) { const m = MONTHS.find((x) => q.opened >= x.from / HOUR && q.opened < x.to / HOUR), D = indexPairs(loadData(dir, chain, { from: (q.opened - 48) * HOUR, to: q.closed * HOUR, tag: m.id })); await one(name, q, D, baseH(D), Infinity); }
  for (const [k, s] of Object.entries(sum)) { const o = s.off.map(Math.abs).sort((x, y) => x - y); console.log(`${k}: ${s.n} ranges replayed, median ${pc(o[Math.floor(o.length / 2)])} off, all together ${pc(s.es / s.ex - 1)}${s.bx > 0 ? `; booked against exact over whole lives ${pc(s.bk / s.bx - 1)}` : ''}`); }
  for (const e of ['top', 'bottom']) console.log(`${e} tenth of wallet days, coins against the second price source: ${JSON.stringify(T[e])}`);
  for (const [, x] of odd.sort((x, y) => y[0] - x[0]).slice(0, 12)) console.log('  ', x);
  console.log(JSON.stringify(netStats.byHost));
}
