// The training results judged by the frozen rules (protocol.mjs): node tools/sim/judge.mjs --out DIR   (trainrun.mjs's files)
import fs from 'node:fs';
import path from 'node:path';
import { PROTOCOL } from './protocol.mjs';
import { FACTORS } from './grid.mjs';
import { MONTHS, RUN, PERIOD } from './period.mjs';
import { draws, realityCheck, quantile, range, mean, maxDrawdown } from './stats.mjs';
import { rnd } from './policies.mjs';

const key = (x) => JSON.stringify(x);
export function load(dir) { return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !/^(audits|quotes|fix|check|judged)/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); }
// Profit per $1,000 of start money in each third.
export const THIRDS = PERIOD === 'train' ? PROTOCOL.thirds : RUN.map((m) => [m.id]); // outside the training year: its three months
export function thirdsOf(r, months = r.months, start = r.start) { const at = new Map(months); let v = start; return THIRDS.map((t) => { const e = at.get(t.at(-1)); if (e == null) return null; const x = ((e - v) / start) * 1000; v = e; return x; }); }
export function clip(y, [lo, hi] = PROTOCOL.clip) { const a = quantile(y, lo), b = quantile(y, hi); return y.map((x) => Math.min(b, Math.max(a, x))); }

// Every value's own effect with the other switches held equal: least squares on one 0/1 column per value, each switch's
// effects summing to zero (a tiny ridge settles what the data cannot tell apart).
export function design(rows, names) {
  const cols = []; for (const n of names) for (const v of [...new Set(rows.map((r) => key(r[n])))].sort()) cols.push([n, v]);
  const X = rows.map((r) => [1, ...cols.map(([n, v]) => (key(r[n]) === v ? 1 : 0))]), k = cols.length + 1;
  const A = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => X.reduce((s, x) => s + x[i] * x[j], 0) + (i === j && i ? 1e-6 : 0)));
  const I = A.map((r, i) => [...r, ...r.map((_, j) => (i === j ? 1 : 0))]); // the inverse once, for many outcomes
  for (let i = 0; i < k; i++) { let p = i; for (let j = i + 1; j < k; j++) if (Math.abs(I[j][i]) > Math.abs(I[p][i])) p = j; [I[i], I[p]] = [I[p], I[i]]; const d = I[i][i]; for (let c = 0; c < 2 * k; c++) I[i][c] /= d; for (let j = 0; j < k; j++) if (j !== i) { const f = I[j][i]; if (f) for (let c = 0; c < 2 * k; c++) I[j][c] -= f * I[i][c]; } }
  const inv = I.map((r) => r.slice(k));
  return { cols, fit(y) { const b = X[0].map((_, i) => X.reduce((s, x, j) => s + x[i] * y[j], 0)), w = inv.map((r) => r.reduce((s, x, i) => s + x * b[i], 0)).slice(1); const out = new Map(); for (const n of names) { const ix = cols.map(([m], i) => (m === n ? i : -1)).filter((i) => i >= 0), m = mean(ix.map((i) => w[i])); ix.forEach((i) => out.set(n + '=' + cols[i][1], w[i] - m)); } return out; } };
}
// One group: each switch's values in the three thirds and over all, what is kept, and how likely chance alone is to show an
// effect as large as that anywhere among all switches (outcomes dealt out again among the wallets).
export function switches(rs, group, { reps = 2000 } = {}) {
  const rows = rs.map((r) => r.g), names = Object.keys(FACTORS[group].levels).filter((n) => new Set(rows.map((r) => key(r[n]))).size > 1), X = design(rows, names), T = rs.map((r) => thirdsOf(r));
  const y3 = [0, 1, 2].map((t) => clip(T.map((x) => x[t]))), all = clip(T.map((x) => x.reduce((s, v) => s + v, 0))), e3 = y3.map((y) => X.fit(y)), eAll = X.fit(all);
  const sizes = new Map(X.cols.map(([n, v]) => [n + '=' + v, rows.filter((r) => key(r[n]) === v).length])), z = (e, k) => Math.abs(e) * Math.sqrt(sizes.get(k)), maxes = [];
  for (let i = 0; i < reps; i++) { const y = [...all]; for (let j = y.length - 1; j > 0; j--) { const k = Math.floor(rnd('perm', group, i, j) * (j + 1)); [y[j], y[k]] = [y[k], y[j]]; } let m = 0; for (const [k, e] of X.fit(y)) m = Math.max(m, z(e, k)); maxes.push(m); }
  const out = []; for (const n of names) {
    const vs = X.cols.filter(([m]) => m === n).map(([, v]) => n + '=' + v), best = (m) => vs.reduce((a, b) => (m.get(b) > m.get(a) ? b : a)), b3 = e3.map(best), bAll = best(eAll), wins = b3.filter((x) => x === bAll).length;
    out.push({ switch: n, values: vs.map((v) => ({ value: v.slice(n.length + 1), n: sizes.get(v), thirds: e3.map((m) => m.get(v)), all: eAll.get(v), luck: maxes.filter((x) => x >= z(eAll.get(v), v)).length / reps })), best: bAll.slice(n.length + 1), wins, kept: wins >= 2 });
  }
  return out;
}
export const kept = (sw) => Object.fromEntries(sw.filter((x) => x.kept).map((x) => [x.switch, JSON.parse(x.best)]));

export function judge(R, { reps = 2000 } = {}) {
  const grid = R.filter((r) => /^W/.test(r.g.id)), sc = R.filter((r) => r.g.scenario), pi = R.filter((r) => r.g.pilot), ba = R.filter((r) => r.g.baseline), eth = (chain) => ba.find((r) => r.g.id === `hold ETH (${chain})`);
  const days = (r) => { const d = r.daily.map((x) => x[1]); return d.slice(1).map((v, i) => (v - d[i]) / r.start); };
  const n = Math.min(...[...grid, ...sc, ...pi].map((r) => days(r).length)), B = draws(n, { reps }), edge = (r) => { const e = days(eth(r.g.chain)); return days(r).slice(0, n).map((x, i) => x - e[i]); };
  const all = [...grid, ...sc, ...pi], E = all.map(edge), P = all.map((r) => days(r).slice(0, n));
  for (const [i, r] of all.entries()) { r.per1k = ((r.end - r.start) / r.start) * 1000; r.ci = range(P[i], B); r.ciEth = range(E[i], B); r.dd = maxDrawdown(r.hourly); if (r.blind?.length) { const b = r.blind.map((x) => x.values.at(-1)[1] - r.start); r.beats = b.filter((x) => x < r.end - r.start).length / b.length; r.blindMid = quantile(b, 0.5); } }
  const luck = { settings: all.length, vsEth: realityCheck(E, B), vsUsdc: realityCheck(P, B) }; for (const k of ['vsEth', 'vsUsdc']) luck[k].id = all[luck[k].which].g.id;
  const est = switches(grid.filter((r) => r.g.group === 'est'), 'est', { reps }), small = switches(grid.filter((r) => r.g.group === 'small'), 'small', { reps });
  const D0 = PROTOCOL.default, strip = ({ usd, ...x }) => x, e = { ...D0, ...strip(kept(est)), usd: D0.usd }, s = { ...D0, ...PROTOCOL.defaultSmall, ...strip(kept(small)), usd: PROTOCOL.defaultSmall.usd };
  // the farmed scenarios against their unstaked or Uniswap twin (same pair, same width)
  const twin = { S01: ['S05', 'S07'], S02: ['S05', 'S07'], S03: ['S06', 'S08'], S04: ['S06', 'S08'], S10: ['S11'], S12: ['S07'], S13: ['S08'], S14: ['S08'], S16: ['S11'] }, by = new Map(sc.map((r) => [r.g.id, r]));
  const farmed = sc.filter((r) => twin[r.g.id]).filter((r) => { const a = thirdsOf(r), b = twin[r.g.id].map((x) => thirdsOf(by.get(x))); return a.filter((x, t) => b.every((y) => x > y[t])).length >= 2; }).sort((a, b) => b.per1k - a.per1k);
  const lucky = [...grid].sort((a, b) => b.ci.lo / 1 - a.ci.lo / 1)[0];
  return { grid, sc, pi, ba, luck, est, small, finalists: [{ id: 'E', ...e }, { id: 'S', ...s }, ...(farmed[0] ? [{ ...farmed[0].g, id: 'F', from: farmed[0].g.id }] : []), { id: 'X', ...e, chain: e.chain === 'base' ? 'ethereum' : 'base', farm: e.chain === 'base' ? 'none' : e.farm }, { ...lucky.g, id: 'L', from: lucky.g.id }] };
}
// A look aside, never the verdict: what if a forced sale had never cost more than 3% (split up, or sold elsewhere)? The simulator
// sells through the pools it knows, in one go; a real wallet leaving a drained pool has more ways out.
export function patient(R, most = 0.03) {
  return R.map((r) => {
    const l = r.trades.filter((t) => t.cost > most * t.inV).map((t) => [t.h, t.cost - most * t.inV]).sort((a, b) => a[0] - b[0]); if (!l.length) return r;
    const at = (h) => l.reduce((s, [t, x]) => s + (t <= h ? x : 0), 0), ends = new Map(MONTHS.map((m) => [m.id, m.to / 3600]));
    return { ...r, end: r.end + at(Infinity), daily: r.daily.map(([h, v, ...x]) => [h, v + at(h), ...x]), hourly: r.hourly.map(([h, v]) => [h, v + at(h)]), months: r.months.map(([id, v]) => [id, v + at(ends.get(id))]), eased: at(Infinity) };
  });
}
// The same contest without the quote rule (added after the freeze): which conclusions depend on it?
export function compare(J, N) {
  const sw = ['est', 'small'].flatMap((g) => J[g].map((x) => { const y = N[g].find((z) => z.switch === x.switch); return { group: g, switch: x.switch, with: x.kept ? x.best : null, without: y?.kept ? y.best : null }; }));
  const same = (a, b) => key({ ...a, id: 0 }) === key({ ...b, id: 0 }), fin = J.finalists.map((f) => { const g = N.finalists.find((x) => x.id === f.id); return { id: f.id, there: !!g, same: !!g && same(f, g), differs: g ? Object.keys({ ...f, ...g }).filter((k) => key(f[k]) !== key(g[k])) : [] }; });
  return { sw, changed: sw.filter((x) => x.with !== x.without), finalists: fin, onlyWithout: N.finalists.filter((x) => !J.finalists.some((y) => y.id === x.id)).map((x) => x.id) };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[process.argv.indexOf('--out') + 1], aside = process.argv.includes('--patient'), J = judge(aside ? patient(load(dir)) : load(dir)), f = (x, d = 0) => (x == null || !Number.isFinite(x) ? '—' : x.toFixed(d)), pc = (x) => f(100 * x, 1) + '%';
  const row = (r) => { const l = r.led, k = 1000 / r.start; return [r.g.id, r.g.chain, r.g.note || [r.g.classes?.join('+'), r.g.rank, r.g.width, r.g.trigger, r.g.n && 'n' + r.g.n, r.g.home, r.g.farm, r.g.fine ? 'fine' : ''].filter(Boolean).join(' '), '$' + r.start, f(r.end - r.start), pc((r.end - r.start) / r.start), r.ci ? `${pc(r.ci.lo)}..${pc(r.ci.hi)}` : '', `fees ${f(l.fees * k)} reward ${f(l.reward * k)} (price ${f(l.rewardPrice * k)}, sale ${f(-l.rewardSale * k)}) price ${f(l.price * k)} div ${f(l.div * k)} gas ${f(-l.gas * k)} swaps ${f(-l.swap * k)} per $1,000`, 'thirds ' + thirdsOf(r).map((x) => f(x)).join('/'), r.beats != null ? 'beats blind ' + pc(r.beats) : '', r.dd != null ? 'fall ' + pc(r.dd) : ''].join(' | '); };
  const by = (a, b) => b.per1k - a.per1k; for (const [n, l] of [['BASELINES', J.ba], ['SCENARIOS', J.sc], ['PILOT WALLETS', J.pi], ['GRID', J.grid]]) { console.log('\n' + n); for (const r of n === 'BASELINES' ? l.filter((x) => !/random/.test(x.g.id)) : [...l].sort(by)) console.log(row(r)); if (n === 'BASELINES') for (const c of ['ethereum', 'base']) { const q = l.filter((x) => /random/.test(x.g.id) && x.g.chain === c).map((x) => (x.end - x.start) / x.start); if (q.length) console.log(`random pools ${c}: middle ${pc(quantile(q, 0.5))}, 10th to 90th ${pc(quantile(q, 0.1))}..${pc(quantile(q, 0.9))}`); } }
  for (const g of ['est', 'small']) { console.log(`\nSWITCHES ${g} (effect in $ per $1,000 over training; thirds)`); for (const s of J[g]) console.log(`${s.switch}: ${s.kept ? 'KEPT ' + s.best : 'not kept (best ' + s.best + ', ' + s.wins + ' of 3)'} :: ${s.values.map((v) => `${v.value} ${f(v.all)} [${v.thirds.map((x) => f(x)).join('/')}] n${v.n} luck ${f(v.luck, 2)}`).join(' ; ')}`); }
  console.log('\nLUCK', JSON.stringify(J.luck)); console.log('FINALISTS'); for (const x of J.finalists) console.log(JSON.stringify(x));
  const w = process.argv.indexOf('--without'); if (w > 0) { const N = judge(load(process.argv[w + 1])), c = compare(J, N), at = new Map(N.grid.concat(N.sc, N.pi).map((r) => [r.g.id, r]));
    console.log('\nWITHOUT THE QUOTE RULE'); console.log(`${c.changed.length} of ${c.sw.length} switches decided differently: ${c.changed.map((x) => `${x.group} ${x.switch} with ${x.with ?? 'default'}, without ${x.without ?? 'default'}`).join('; ') || 'none'}`);
    for (const f1 of c.finalists) console.log(`finalist ${f1.id}: ${f1.same ? 'the same without the rule' : f1.there ? 'other without the rule: ' + f1.differs.join(', ') : 'ONLY WITH THE RULE'}`); if (c.onlyWithout.length) console.log('only without the rule: ' + c.onlyWithout.join(', '));
    for (const g of ['est', 'small']) for (const s of N[g]) console.log(`${g} ${s.switch}: ${s.kept ? 'KEPT ' + s.best : 'not kept (best ' + s.best + ', ' + s.wins + ' of 3)'} :: ${s.values.map((v) => `${v.value} ${f(v.all)} [${v.thirds.map((x) => f(x)).join('/')}] luck ${f(v.luck, 2)}`).join(' ; ')}`);
    const moved = J.grid.concat(J.sc, J.pi).map((r) => [r.g.id, r.per1k, at.get(r.g.id)?.per1k]).filter((x) => Math.abs(x[1] - x[2]) > 1).sort((x, y) => Math.abs(y[1] - y[2]) - Math.abs(x[1] - x[2])); console.log(`${moved.length} wallets differ by over $1 per $1,000; most: ${moved.slice(0, 12).map((x) => `${x[0]} ${f(x[1])} (without ${f(x[2])})`).join(', ')}`); console.log('LUCK without', JSON.stringify(N.luck));
  }
  if (!aside) fs.writeFileSync(path.join(dir, 'judged.json'), JSON.stringify({ est: J.est, small: J.small, luck: J.luck, finalists: J.finalists }));
}
