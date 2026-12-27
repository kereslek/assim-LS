// The exam judged, once: node tools/sim/exam.mjs --main DIR --twins DIR [--norule DIR] [--freeze FILE]   (exam.sh writes them)
// The pass rule is the frozen one (protocol.mjs): a finalist passes if it beats holding ETH and its blind twins' median, with
// p < 0.05 in the reality check over the finalists. Written down before any exam data was read (exam-freeze.json):
//   beats          more profit per dollar of start money at the end of the three months, after all costs
//   holding ETH    the baseline on the finalist's own chain
//   blind twins    20, each run and checked against the chain like the finalist. The scenario among the finalists has two kinds
//                  (at random among its pair's pools; at random among all pools of its class) and has to beat the median of both
//   p              the days drawn again in blocks of 5, 2,000 times, the same days for all finalists, each finalist's own mean
//                  lead over holding ETH taken out: how often chance alone gives the best of the finalists a lead as good as this
//                  one's. For the best finalist this is realityCheck's p; the others' are held against the same best.
import fs from 'node:fs';
import path from 'node:path';
import { load, thirdsOf } from './judge.mjs';
import { STRESS } from './stress.mjs';
import { draws, range, quantile, mean, maxDrawdown } from './stats.mjs';

const days = (r) => { const d = r.daily.map((x) => x[1]); return d.slice(1).map((v, i) => (v - d[i]) / r.start); }, gain = (r) => (r.end - r.start) / r.start;
// p for every entry against the best that chance gives anywhere among them
export function chances(edges, D) {
  const m = edges.map(mean), n = edges[0].length, best = D.map((ix) => { let b = -Infinity; edges.forEach((e, k) => { let s = 0; for (const i of ix) s += e[i]; b = Math.max(b, s / n - m[k]); }); return b; });
  return m.map((x) => best.filter((b) => b >= x).length / D.length);
}
export function verdict(F, base, twins, { reps = 2000 } = {}) {
  const eth = (c) => base.find((r) => r.g.id === `hold ETH (${c})`), n = Math.min(...F.map((r) => days(r).length)), B = draws(n, { reps }), edge = (r) => { const e = days(eth(r.g.chain)); return days(r).slice(0, n).map((x, i) => x - e[i]); }, E = F.map(edge), p = chances(E, B);
  return F.map((r, i) => {
    const mine = twins.filter((x) => x.g.twinOf === r.g.id), kinds = [mine.filter((x) => !x.g.anyPool), mine.filter((x) => x.g.anyPool)].filter((l) => l.length).map((l) => ({ kind: l[0].g.anyPool ? 'any pool' : 'blind', n: l.length, mid: quantile(l.map(gain), 0.5), beats: l.filter((x) => gain(x) < gain(r)).length / l.length }));
    if (!kinds.length) throw new Error(`${r.g.id} has no blind twins: no verdict`);
    const ge = gain(eth(r.g.chain)), beatsEth = gain(r) > ge, beatsTwins = kinds.every((k) => gain(r) > k.mid);
    return { id: r.g.id, chain: r.g.chain, start: r.start, usd: r.end - r.start, gain: gain(r), eth: ge, lead: gain(r) - ge, twins: kinds, p: p[i], beatsEth, beatsTwins, passes: beatsEth && beatsTwins && p[i] < 0.05, ci: range(days(r).slice(0, n), B), ciLead: range(E[i], B), thirds: thirdsOf(r), fall: maxDrawdown(r.hourly), later: (r.later || []).map((x) => (x.values.at(-1)[1] - r.start) / r.start), led: r.led };
  });
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; }, pc = (x) => (x == null || !Number.isFinite(x) ? '—' : (100 * x).toFixed(1) + '%'), d = arg('main'), has = (x) => x && fs.existsSync(x) && fs.readdirSync(x).length;
  const all = load(path.join(d, 'final')), want = JSON.parse(fs.readFileSync(arg('freeze'), 'utf8')).finalists.map((g) => g.id), F = want.map((id) => all.find((r) => r.g.id === id && !r.g.baseline)), base = all.filter((r) => r.g.baseline), T = load(path.join(arg('twins'), 'final')), V = verdict(F, base, T);
  if (F.some((x) => !x)) throw new Error('a finalist is missing');
  const S = Object.fromEntries(Object.keys(STRESS).filter((k) => has(path.join(d, 'stress-' + k))).map((k) => [k, load(path.join(d, 'stress-' + k))])), N = has(arg('norule') && path.join(arg('norule'), 'final')) ? load(path.join(arg('norule'), 'final')) : [];
  for (const v of V) {
    console.log(`${v.id} ${v.passes ? 'PASSES' : 'FAILS'}: $${v.usd.toFixed(0)} on $${v.start} = ${pc(v.gain)} (90% ${pc(v.ci.lo)}..${pc(v.ci.hi)}); holding ETH on ${v.chain} ${pc(v.eth)}, lead ${pc(v.lead)} (${pc(v.ciLead.lo)}..${pc(v.ciLead.hi)}) ${v.beatsEth ? 'yes' : 'NO'}; twins ${v.twins.map((k) => `${k.kind} (${k.n}) median ${pc(k.mid)}, beats ${pc(k.beats)}`).join(', ')} ${v.beatsTwins ? 'yes' : 'NO'}; p ${v.p.toFixed(4)} ${v.p < 0.05 ? 'yes' : 'NO'}`);
    const k = 1000 / v.start; console.log(`   months per $1,000 ${v.thirds.map((x) => x.toFixed(0)).join(' / ')}; largest fall ${pc(v.fall)}; begun 2, 8, 16 h later ${v.later.map(pc).join(' ')}; per $1,000 ${Object.entries(v.led).map(([a, x]) => `${a} ${(x * k).toFixed(0)}`).join(' ')}`);
    console.log('   ' + Object.entries(S).map(([a, l]) => { const s = l.find((x) => x.g.id === v.id); return `${STRESS[a]}: ${pc(s && gain(s))}`; }).join('; ')); const o = N.find((x) => x.g.id === v.id); if (o) console.log(`   without the quote rule (for information): ${pc(gain(o))}`);
  }
  console.log('\nBASELINES'); for (const r of base.filter((x) => !/random/.test(x.g.id))) console.log(`${r.g.id}: ${pc(gain(r))}, months ${thirdsOf(r).map((x) => x.toFixed(0)).join(' / ')}, largest fall ${pc(maxDrawdown(r.hourly))}`);
  for (const c of ['ethereum', 'base']) { const q = base.filter((x) => /random/.test(x.g.id) && x.g.chain === c).map(gain); if (q.length) console.log(`random pools ${c} (${q.length}): middle ${pc(quantile(q, 0.5))}, 10th to 90th ${pc(quantile(q, 0.1))}..${pc(quantile(q, 0.9))}`); }
  console.log(`\n${V.filter((v) => v.passes).map((v) => v.id).join(', ') || 'none'} of ${V.length} finalists pass`); fs.writeFileSync(path.join(d, 'verdict.json'), JSON.stringify(V));
}
