// Runs wallets through the training months: node tools/sim/trainrun.mjs --chain base --who grid|scenarios|pilot|baselines|finalists|twins|all --out DIR
//   --months 2025-12,2026-01   (default: all nine, in order)   --part 0/2 (every second wallet)   --twins 20   --stress KIND
//   --rule off   without the quote rule (README: it was added after the freeze, so results are shown both ways)
//   --judged FILE   where the finalists are written (judge.mjs)
//   --check FILE   what the chain said about an earlier pass (traincheck.mjs): swap answers and fee corrections
// Writes one file per wallet: a row a day, every range, every swap; blind twins and later starts as their value a month.
import fs from 'node:fs';
import path from 'node:path';
import { RUN as MONTHS, RUN_FIRST as FIRST, DAY, HOUR } from './period.mjs';
import { loadData } from './dataset.mjs';
import { indexPairs, Wallet } from './engine.mjs';
import { Policy, DEFAULT } from './policies.mjs';
import { Features } from './features.mjs';
import { makeGrid, SCENARIOS, PILOT10, scenarioPolicy, toPolicy } from './grid.mjs';
import { PROTOCOL } from './protocol.mjs';
import { auditWallet } from './audit.mjs';
import { start, runTo, carry, flush, baseH } from './months.mjs';
import { sandwiched, refused, blackout, wash, worstDay, bestPool } from './stress.mjs';

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const isEthUsdc = (view, f) => [f.p.c0, f.p.c1].includes(view.eth) && [f.p.c0, f.p.c1].includes(view.usdc);
export const fileOf = (id) => id.replace(/[^\w().-]+/g, '-') + '.json';
const HOLD = { decide: () => [], start: null };
// The baselines, $25,000 each on every chain.
export const BASELINES = Object.freeze([
  { id: 'hold ETH', home: 'eth', idle: true }, { id: 'hold USDC', home: 'usdc', idle: true }, { id: 'half ETH half USDC', home: 'usdc', idle: true, split: ['eth'] }, { id: 'half ETH half BTC', home: 'eth', idle: true, split: ['btc'] },
  { id: 'full range ETH/USDC', home: 'usdc', policy: { classes: ['major'], rank: 'fees', full: true, trigger: 'none', n: 1, better: null, exitDecay: null, exitDrain: null, exitDev: null, pick: isEthUsdc, minScore: -Infinity, payback: null } },
  { id: 'always the top gem', home: 'usdc', policy: { classes: ['major', 'est'], rank: 'gem', k: 1, trigger: 'exit', n: 1, better: 1, minHoldD: 1, payback: null } },
  ...Array.from({ length: 20 }, (_, i) => ({ id: `random pools ${i + 1}`, home: 'usdc', policy: { classes: ['major', 'est'], rank: 'random', seed: i + 1, k: 1, trigger: 'exit', n: 1, better: null, payback: null, minScore: -Infinity } })),
].map((x) => Object.freeze({ usd: 25_000, baseline: true, ...x })));
export const blindOf = (o, seed) => ({ ...o, rank: 'random', seed, better: null, payback: null, minScore: -Infinity }); // the same rules, pools at random
const ownPolicy = (g) => (g.idle ? null : g.policy ? g.policy : g.scenario ? scenarioPolicy(g) : toPolicy(g));
// A scenario names its pair, so it has two kinds of blind twin: at random among the pools of its pair (as picked), and among all pools
// of its class (anyPool; those hold at least what every other wallet asks of a pool).
export const policyOf = (g) => { const o = ownPolicy(g); return !g.twinOf ? o : blindOf(g.anyPool ? { ...o, pick: null, minTvl: DEFAULT.minTvl } : o, g.seed); };

function build(chain) {
  const who = arg('who', 'all'), out = [];
  if (who === 'grid' || who === 'all') out.push(...makeGrid().filter((g) => g.chain === chain));
  if ((who === 'scenarios' || who === 'all') && chain === 'base') out.push(...SCENARIOS);
  if (who === 'pilot' || who === 'all') out.push(...PILOT10.filter((g) => g.chain === chain).map((g) => ({ ...g, pilot: true }))); // tested before: counted in the luck test
  if (who === 'baselines' || who === 'all' || who === 'exam') // the exam: the finalists beside the baselines and the random picks
    out.push(...BASELINES.map((b) => ({ ...b, id: `${b.id} (${chain})`, chain })));
  const fin = /^(finalists|twins|exam)$/.test(who) ? JSON.parse(fs.readFileSync(arg('judged'), 'utf8')).finalists.filter((g) => g.chain === chain) : [];
  if (who === 'twins') out.push(...fin.flatMap((g) => (g.scenario ? [false, true] : [false]).flatMap((any) => Array.from({ length: PROTOCOL.twins }, (_, i) => ({ ...g, id: `${g.id} ${any ? 'any pool' : 'blind'} ${i + 1}`, twinOf: g.id, seed: i + 1, ...(any ? { anyPool: true } : {}) }))))); // the finalists' blind twins as wallets of their own, so that the chain is asked about every one of their swaps too
  if (who === 'finalists' || who === 'exam') out.push(...fin); // as judge.mjs built them, from the training months alone
  const only = arg('only'); return only ? out.filter((g) => only.split(',').includes(g.id)) : out;
}
const [part, parts] = (arg('part') || '0/1').split('/').map(Number), chain = arg('chain'), dir = path.resolve(arg('data', process.env.SIM_DATA || 'sim-data')), outDir = path.resolve(arg('out', 'train-out'));

async function main() {
  const wanted = arg('months')?.split(','), months = MONTHS.filter((m) => !wanted || wanted.includes(m.id)), twins = Number(arg('twins', PROTOCOL.twins)), kind = arg('stress'), t0 = Date.now();
  const G = build(chain).filter((_, i) => i % parts === part), K = arg('check') ? JSON.parse(fs.readFileSync(arg('check'), 'utf8')) : null, Q = K?.quotes || null, FIX = new Map(Object.entries(K?.fix || {})), base = arg('normal');
  fs.mkdirSync(outDir, { recursive: true }); if (!G.length) return console.log(`no such wallets on ${chain}`); let runs = null; const bad = [];
  const load = (m) => {
    const t = Date.now(), D = indexPairs(loadData(dir, chain, { from: Math.max(FIRST, m.from - 30 * DAY), to: m.to, tag: arg('tag') === 'none' ? null : m.id })), b = baseH(D), pi = new Map(D.pools.map((p) => [p.id, p.i])); D.raw = null; D.askFirst = arg('rule') !== 'off';
    if (Q) D.quoteFix = new Map(Object.entries(Q).map(([k, v]) => { const [id, h, side] = k.split(':'), h1 = Number(h) - b; return pi.has(id) && h1 >= 0 && h1 < D.T ? [`${pi.get(id)}:${h1}:${side}`, v] : null; }).filter(Boolean));
    console.log(`${m.id}: ${D.N} pools, ${D.T} hours, loaded in ${((Date.now() - t) / 1000).toFixed(0)}s, ${Math.round(process.memoryUsage().rss / 1e6)} MB`); return D;
  };
  const stressOf = (g) => {
    if (!kind) return null; if (kind === 'sandwiched') return sandwiched(); if (kind === 'refused') return refused();
    const n = JSON.parse(fs.readFileSync(path.join(base, fileOf(g.id)), 'utf8')); return kind === 'blackout' ? blackout(worstDay(n.hourly)) : wash(bestPool(n.closed));
  };
  for (const [i, m] of months.entries()) {
    const D = load(m), h0 = Math.round((m.from - D.hours[0]) / HOUR), h1 = D.T - 1, feats = {}; // one set of pool features for every wallet that sees them alike
    const feat = (farm) => (feats[farm] ||= new Features({ farm })), mk = (o) => { const p = new Policy(o); p.feat = null; return p; };
    if (!runs) {
      runs = [];
      const add = (g, name, o, off = 0) => { const p = o ? mk(o) : HOLD, r = start(D, { id: name, start: g.usd, home: g.home, h0: h0 + off, policy: p, stress: name === g.id ? stressOf(g) : null }); r.w.fix = FIX; r.g = g; r.main = name === g.id; r.values = []; runs.push(r); return r; };
      for (const g of G) {
        const o = policyOf(g), r = add(g, g.id, o);
        if (g.split) { const c = g.split[0] === 'eth' ? D.eth : D.coins.findIndex((x) => x.addr === '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf'); r.w.swap(r.w.home, c, g.usd / 2 / r.w.usd(r.w.home, h0), h0, 'half'); r.w.series.pop(); r.w.record(h0); }
        if (g.baseline || g.twinOf || kind) continue;
        if (!g.scenario && !g.pilot) for (let s = 1; s <= twins; s++) add(g, `${g.id} blind ${s}`, blindOf(o, s));
        for (const s of twins ? PROTOCOL.later : []) add(g, `${g.id} +${s}h`, o, s);
      }
    } else for (const r of runs) { carry(r, D); if (!r.main) for (const k of ['series', 'closed', 'trades', 'notes']) r.out[k] = []; } // of the twins only the value at each month's end is kept
    // Features are remembered per hour: all wallets of one kind walk the month together, hour by hour
    for (const r of runs) if (r.policy.o) r.policy.feat = feat(r.policy.o.farm !== 'none');
    const t = Date.now(); lockstep(runs, h1);
    for (const r of runs) { const b = auditWallet(D, r.w); if (b.length) bad.push(...b.map((x) => `${r.w.id} ${m.id}: ${x}`)); r.values.push([m.id, r.w.count(r.w.h)]); }
    console.log(`${m.id}: ${runs.length} runs in ${((Date.now() - t) / 1000).toFixed(0)}s; audits ${bad.length ? bad.length + ' findings: ' + bad.slice(-3).join('; ') : 'clean'}`);
    fs.writeFileSync(path.join(outDir, `audits-${chain}-${part}${kind ? '-' + kind : ''}.json`), JSON.stringify(bad));
  }
  for (const r of runs.filter((x) => x.main)) {
    const { w, g } = r; flush(r); const S = r.out.series, of = (f) => runs.filter((x) => x.g === g && !x.main && f(x.w.id)).map((x) => ({ id: x.w.id, values: x.values }));
    fs.writeFileSync(path.join(outDir, fileOf(g.id)), JSON.stringify({ g: { ...g, policy: undefined }, stress: kind || null, end: w.count(w.h), led: w.led, start: w.start, daily: S.filter((x, i) => i % 24 === 0 || i === S.length - 1), hourly: S.map((x) => [x[0], +x[1].toFixed(4)]), months: r.values, closed: r.out.closed, open: w.pos.map((q) => ({ ...q, p: w.D.pools[q.p].id, pool: w.D.pools[q.p].name, opened: q.opened + baseH(w.D), h: q.h + baseH(w.D), closed: w.h + baseH(w.D), fix: w.fixOf(q) })), trades: r.out.trades, notes: r.out.notes, seams: r.out.seams, rew: [...w.rew].map(([c, x]) => [w.D.coins[c].sym, x, x * w.usd(c, w.h)]), blind: of((x) => / blind /.test(x)), later: of((x) => /\+\d+h$/.test(x)) }));
  }
  console.log(`${runs.length} runs over ${months.length} months in ${((Date.now() - t0) / 60000).toFixed(1)} min; audits: ${bad.length ? bad.length + ' findings' : 'clean'}`);
}
import { View } from './view.mjs';
import { hour } from './engine.mjs';
// Hour by hour for all wallets at once: a pool's features are worked out once an hour, through one clock, for everybody.
function lockstep(runs, h1) {
  const D = runs[0].w.D, v = new View(D, Math.min(...runs.map((r) => r.w.h)));
  for (let h = Math.min(...runs.map((r) => r.w.h)) + 1; h <= h1; h++) for (const r of runs) if (r.w.h === h - 1) r.me = hour(r.w, r.policy, v, r.me, h);
}
export { lockstep, Wallet, runTo };
if (import.meta.url === `file://${process.argv[1]}`) await main();
