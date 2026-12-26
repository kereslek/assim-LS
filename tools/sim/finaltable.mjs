// The finalists over the training months, with what each stress takes from them: node tools/sim/finaltable.mjs --final DIR --finalists DIR [--twins DIR]
// (DIR/final and DIR/stress-<kind> as train.sh writes them; --final is the grid's DIR/final, for the baselines).
import fs from 'node:fs';
import path from 'node:path';
import { load, thirdsOf } from './judge.mjs';
import { STRESS } from './stress.mjs';
import { draws, range, realityCheck, quantile, maxDrawdown } from './stats.mjs';

const days = (r) => { const d = r.daily.map((x) => x[1]); return d.slice(1).map((v, i) => (v - d[i]) / r.start); }, gain = (r) => (r.end - r.start) / r.start;
export function finalTable(F, base, stressed = {}, twins = []) { // twins: the blind twins run and checked as wallets of their own, instead of those beside the run
  const eth = (c) => base.find((r) => r.g.id === `hold ETH (${c})`), n = Math.min(...F.map((r) => days(r).length)), B = draws(n, { reps: 2000 }), edge = (r) => { const e = days(eth(r.g.chain)); return days(r).slice(0, n).map((x, i) => x - e[i]); };
  const rows = F.map((r) => {
    const last = (x) => (x.values.at(-1)[1] - r.start) / r.start, own = twins.filter((x) => x.g.twinOf === r.g.id).map(gain), blind = own.length ? own : (r.blind || []).map(last), ci = range(days(r).slice(0, n), B), ce = range(edge(r), B);
    return { id: r.g.id, g: r.g, start: r.start, usd: r.end - r.start, gain: gain(r), ci, vsEth: gain(r) - gain(eth(r.g.chain)), ceth: ce, thirds: thirdsOf(r), fall: maxDrawdown(r.hourly), later: (r.later || []).map(last), blind: blind.length ? { mid: quantile(blind, 0.5), beats: blind.filter((x) => x < gain(r)).length / blind.length } : null,
      stress: Object.fromEntries(Object.keys(STRESS).map((k) => { const s = stressed[k]?.find((x) => x.g.id === r.g.id); return [k, s ? gain(s) : null]; })) };
  });
  return { rows, check: realityCheck(F.map(edge), B) };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k) => process.argv[process.argv.indexOf('--' + k) + 1], d = arg('finalists'), has = (x) => fs.existsSync(path.join(d, x)), pc = (x) => (x == null ? '—' : (100 * x).toFixed(1) + '%');
  const t = finalTable(load(path.join(d, 'final')), load(arg('final')), Object.fromEntries(Object.keys(STRESS).filter((k) => has('stress-' + k)).map((k) => [k, load(path.join(d, 'stress-' + k))])), process.argv.includes('--twins') ? load(arg('twins')) : []);
  for (const r of t.rows) { console.log(`${r.id} (${r.g.chain}, $${r.start}): $${r.usd.toFixed(0)} = ${pc(r.gain)}, 90% ${pc(r.ci.lo)}..${pc(r.ci.hi)}; over holding ETH ${pc(r.vsEth)} (${pc(r.ceth.lo)}..${pc(r.ceth.hi)}); thirds per $1,000 ${r.thirds.map((x) => x.toFixed(0)).join('/')}; largest fall ${pc(r.fall)}; begun later ${r.later.map(pc).join(' ')}; ${r.blind ? `blind twins' middle ${pc(r.blind.mid)}, beats ${pc(r.blind.beats)}` : 'no blind twins'}`); console.log('   ' + Object.entries(r.stress).map(([k, x]) => `${STRESS[k]}: ${pc(x)} (${x == null ? '—' : pc(x - r.gain)})`).join('; ')); }
  console.log(`best over holding ETH: chance alone does as well in ${pc(t.check.p)} (over ${t.rows.length}, in the training months they were chosen on)`);
}
