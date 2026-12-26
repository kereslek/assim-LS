// The pilot: ten made-up wallets over the pilot month, beside what the same money would have done otherwise.
// node tools/sim/pilot.mjs --data DIR --out FILE.json   (reads only what collect.mjs saved; no network)
import fs from 'node:fs';
import path from 'node:path';
import { PILOT, WARMUP_DAYS, DAY, HOUR } from './period.mjs';
import { loadData } from './dataset.mjs';
import { simulate, indexPairs } from './engine.mjs';
import { Policy } from './policies.mjs';
import { PILOT10, toPolicy } from './grid.mjs';
import { hold, halfHalf, fullRangeEthUsdc, topGem, randomPicks } from './baselines.mjs';
import { auditWallet } from './audit.mjs';
import { daily, draws, range, realityCheck, firstPlace, maxDrawdown, quantile } from './stats.mjs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };

// One finished wallet as a row: dollars, share of the start money, and where they came from.
export function rowOf(w, extra = {}) {
  const v = w.series.at(-1)[1], l = w.led;
  return { id: w.id, start: w.start, end: v, pnl: v - w.start, pct: (v - w.start) / w.start, fees: l.fees, price: l.price, div: l.div, gas: -l.gas, swaps: -l.swap, dd: maxDrawdown(w.series), opened: w.closed.length + w.pos.length, reranges: w.closed.filter((x) => x.why === 'rerange').length, exits: w.closed.filter((x) => x.why !== 'rerange').map((x) => x.why), ...extra };
}

// fix: { wallet: { range: factor } } from check.mjs bounds, for the second pass
export function runPilot(data, { seeds = 40, log = console.log, fix = {} } = {}) {
  const h0 = WARMUP_DAYS * 24, h1 = h0 + (PILOT.to - PILOT.from) / HOUR, chains = Object.keys(data);
  const rows = [], wallets = [], bad = [];
  const keep = (w, extra) => { const b = auditWallet(w.D, w); bad.push(...b.map((x) => `${w.id}: ${x}`)); if (extra.kind === 'base' && extra.chain !== 'any') w.id += ' ' + extra.chain; rows.push(rowOf(w, extra)); wallets.push(w); return w; };
  for (const g of PILOT10.filter((x) => data[x.chain])) {
    const D = data[g.chain], o = { start: g.usd, home: g.home, h0, h1 }, t = Date.now();
    const w = keep(simulate(D, { id: g.id, ...o, policy: new Policy(toPolicy(g)), fix: fix[g.id] ? new Map(Object.entries(fix[g.id]).map(([k, v]) => [Number(k), v])) : null }), { kind: 'wallet', chain: g.chain, note: g.note });
    const eth = hold(D, { start: g.usd, coin: 'eth', h0, h1, id: 'eth' }), r = rows.at(-1);
    r.vsEth = r.pnl - (eth.series.at(-1)[1] - g.usd); r.days = daily(w.series).map((x) => x / g.usd); r.ethDays = daily(eth.series).map((x) => x / g.usd);
    // the same wallet picking its pools blindly: was it the picking, or the market?
    const twins = []; for (let s = 1; s <= seeds; s++) { const x = simulate(D, { id: `${g.id} blind ${s}`, ...o, policy: new Policy({ ...toPolicy(g), rank: 'random', seed: s, better: null, payback: null, minScore: -Infinity }) }); const b = auditWallet(D, x); if (b.length) bad.push(`${x.id}: ${b[0]}`); twins.push(x.series.at(-1)[1] - g.usd); }
    r.blind = { lo: quantile(twins, 0.1), mid: quantile(twins, 0.5), hi: quantile(twins, 0.9), beat: twins.filter((x) => x < r.pnl).length / twins.length };
    // the same rules begun 2 to 22 hours later: how much hangs on a few decisions
    const later = []; for (let s = 2; s < 24; s += 2) { const x = simulate(D, { id: `${g.id} +${s}h`, ...o, h0: h0 + s, policy: new Policy(toPolicy(g)) }); later.push(x.series.at(-1)[1] - g.usd); }
    r.later = { lo: Math.min(...later), mid: quantile(later, 0.5), hi: Math.max(...later) };
    log(`${g.id} ${((Date.now() - t) / 1000).toFixed(1)}s`);
  }
  for (const chain of chains) {
    const D = data[chain], usd = 25_000, o = { start: usd, home: 'usdc', h0, h1 };
    if (chain === chains[0]) { keep(hold(D, { start: usd, coin: 'eth', h0, h1, id: 'hold ETH' }), { kind: 'base', chain: 'any' }); keep(halfHalf(D, { start: usd, h0, h1 }), { kind: 'base', chain: 'any' }); keep(hold(D, { start: usd, coin: 'usdc', h0, h1, id: 'hold USDC' }), { kind: 'base', chain: 'any' }); }
    keep(fullRangeEthUsdc(D, o), { kind: 'base', chain }); keep(topGem(D, o, ['major', 'est']), { kind: 'base', chain });
    const rs = []; for (let s = 1; s <= 3 * seeds; s++) rs.push(randomPicks(D, o, ['major', 'est'], s)); const p = rs.map((w) => w.series.at(-1)[1] - usd);
    rows.push({ id: `random picks (${rs.length} runs)`, kind: 'base', chain, start: usd, pnl: quantile(p, 0.5), pct: quantile(p, 0.5) / usd, lo: quantile(p, 0.1), hi: quantile(p, 0.9), fees: quantile(rs.map((w) => w.led.fees), 0.5), price: quantile(rs.map((w) => w.led.price), 0.5), div: quantile(rs.map((w) => w.led.div), 0.5), gas: -quantile(rs.map((w) => w.led.gas), 0.5), swaps: -quantile(rs.map((w) => w.led.swap), 0.5), exits: [] });
  }
  const ws = rows.filter((r) => r.kind === 'wallet'), B = draws(ws[0].days.length);
  for (const r of ws) { r.ci = range(r.days, B); r.ciEth = range(r.days.map((x, i) => x - r.ethDays[i]), B); }
  const first = firstPlace(ws.map((r) => r.days), B); ws.forEach((r, i) => { r.first = first[i]; });
  return { rows, wallets, bad, luck: { vsUsdc: realityCheck(ws.map((r) => r.days), B), vsEth: realityCheck(ws.map((r) => r.days.map((x, i) => x - r.ethDays[i])), B) }, h0, h1 };
}
const $ = (x) => (x == null || !Number.isFinite(x) ? '—' : (x < 0 ? '-' : '') + '$' + Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: Math.abs(x) < 100 ? 1 : 0 }));
const pc = (x) => (x == null || !Number.isFinite(x) ? '—' : (100 * x).toFixed(1) + '%');
export function table({ rows, luck, bad }) {
  const o = ['id | chain | start | P&L | % | 90% range | fees | price | divergence | gas | swaps | vs holding ETH | begun 2-22 h later | beats blind twins | first in redraws | max fall | ranges opened'];
  for (const r of rows) o.push([r.id, r.chain, $(r.start), $(r.pnl), pc(r.pct), r.ci ? `${pc(r.ci.lo)} to ${pc(r.ci.hi)}` : r.lo != null ? `${pc(r.lo / r.start)} to ${pc(r.hi / r.start)}` : '', $(r.fees), $(r.price), $(r.div), $(r.gas), $(r.swaps), r.vsEth != null ? $(r.vsEth) : '', r.later ? `${pc(r.later.lo / r.start)}, ${pc(r.later.mid / r.start)}, ${pc(r.later.hi / r.start)}` : '', r.blind ? pc(r.blind.beat) + ` (blind: ${pc(r.blind.lo / r.start)}, ${pc(r.blind.mid / r.start)}, ${pc(r.blind.hi / r.start)})` : '', r.first != null ? pc(r.first) : '', r.dd != null ? pc(r.dd) : '', r.opened ?? ''].join(' | '));
  o.push(`best of ten by luck alone: against dollars p = ${luck.vsUsdc.p.toFixed(2)}, against holding ETH p = ${luck.vsEth.p.toFixed(2)}`, `audits: ${bad.length ? bad.join('; ') : 'clean'}`);
  return o.join('\n');
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = path.resolve(arg('data', 'sim-data')), span = { from: PILOT.from - WARMUP_DAYS * DAY, to: PILOT.to }, data = {};
  for (const c of (arg('chain') ? [arg('chain')] : ['ethereum', 'base'])) { const t = Date.now(); data[c] = indexPairs(loadData(dir, c, span)); console.log(`${c}: ${data[c].N} pools, ${data[c].coins.length} coins, ${data[c].T} hours, loaded in ${((Date.now() - t) / 1000).toFixed(1)}s, ${Math.round(process.memoryUsage().rss / 1e6)} MB`); }
  if (arg('quotes')) for (const [c, D] of Object.entries(data)) D.quoteFix = new Map(Object.entries(JSON.parse(fs.readFileSync(arg('quotes'), 'utf8'))).filter(([k]) => k.startsWith(c + ':')).map(([k, v]) => [k.slice(c.length + 1), v]));
  const fix = Object.assign({}, ...(arg('fix') || '').split(',').filter(Boolean).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')).fix)), r = runPilot(data, { seeds: Number(arg('seeds', 40)), fix });
  console.log(table(r));
  const out = arg('out'); if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, JSON.stringify({ rows: r.rows, luck: r.luck, bad: r.bad, wallets: r.wallets.map((w) => ({ id: w.id, series: w.series, closed: w.closed, open: w.pos.map((q) => ({ ...q, fix: w.fix?.get(q.id) ?? 1 })), trades: w.trades, notes: w.notes })) })); }
}
