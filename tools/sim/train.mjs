// The long collection: the whole training year, month by month, newest first, so that a cut-off still leaves whole months.
//   node tools/sim/train.mjs alive               after the collection: which Aerodrome gauges could be staked in, hour by hour
//   node tools/sim/train.mjs discover            swap samples (its own process: log reads have their own pace)
//   node tools/sim/train.mjs collect --chain C   everything else for each month, as soon as its samples are there
//   node tools/sim/train.mjs status              what is done and when the rest should be
// Everything is resumable: started again, it goes on where it stopped (what is on disk is never asked twice). The exam's
// months are not in the list, and every read refuses them (period.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { DAY, HOUR, RUN as MONTHS, RUN_FIRST as FIRST, PERIOD, assertOpen } from './period.mjs';
import { ethMidnights, makeClock } from './clock.mjs';
import { discover, SAMPLE } from './discover.mjs';
import { STEPS } from './collect.mjs';
import { netStats, multicall } from './net.mjs';
import { aliveCall, aliveList, joinLives } from './aero.mjs';
import { decodeWords } from '../../lib/abi.mjs';

const what = process.argv[2], arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const dir = path.resolve(arg('data', process.env.SIM_DATA || 'sim-data')), LEAD = 30 * DAY, RULE = 7 * DAY, WARM = 14 * DAY;
export const LIST = process.env.SIM_ORDER === 'oldest' ? [...MONTHS] : [...MONTHS].reverse(); // newest first unless told otherwise
const now = () => Date.now() / 1000, stamp = () => new Date().toISOString().slice(11, 19), log = (s) => console.log(stamp(), s);
const jread = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const prog = (who) => path.join(dir, `progress-${PERIOD === 'train' ? '' : PERIOD + '-'}${who}.json`);
assertOpen(MONTHS.at(-1).to); // the exam's months only with the exam opened
const put = (who, o) => { const f = prog(who); fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); };

if (what === 'discover') {
  const t0 = now(), all = Object.fromEntries(Object.entries(SAMPLE.everyH).map(([c, h]) => [c, Math.ceil((MONTHS.at(-1).to - FIRST) / (h * HOUR))])), n = { ethereum: 0, base: 0 }, fresh = { ethereum: 0, base: 0 };
  const mid = await ethMidnights(dir, FIRST - DAY, MONTHS.at(-1).to), clock = makeClock(mid);
  const seen = (c, t, cached) => { n[c]++; if (!cached) fresh[c]++; if ((n.ethereum + n.base) % 10 === 0) put('discover', { t: now(), t0, n, all, fresh }); };
  await Promise.all(['ethereum', 'base'].map(async (c) => { for (let i = 0; i < 3; i++) await discover({ dir, clock, from: FIRST, to: MONTHS.at(-1).to, chains: [c], newestFirst: true, log, onSample: i ? null : seen }); }));
  put('discover', { t: now(), t0, n, all, fresh, done: true }); log('samples done ' + JSON.stringify(netStats.byHost));
}
const samplesReady = (chain, from, to) => { const step = SAMPLE.everyH[chain] * HOUR, d = path.join(dir, 'discover', chain); let have = 0, want = 0; for (let t = FIRST; t < to; t += step) if (t >= from) { want++; if (fs.existsSync(path.join(d, `${t}.json.gz`))) have++; } return have >= want - 2; };

if (what === 'collect') {
  const chain = arg('chain'), t0 = now(), mark = jread(prog(chain), { done: {}, spent: {} });
  const parts = chain === 'base' ? ['meta', 'pick', 'daily', 'prune', 'births', 'state', 'ladder', 'farm', 'gas', 'llama'] : ['meta', 'pick', 'daily', 'prune', 'births', 'state', 'ladder', 'gas', 'llama'];
  for (const m of LIST) {
    if (mark.done[m.id] === parts.length) continue;
    while (!samplesReady(chain, Math.max(FIRST, m.from - LEAD - RULE), m.to)) { put(chain, { ...mark, t: now(), at: `${m.id} waits for its samples` }); await new Promise((r) => setTimeout(r, 20_000)); }
    const mid = await ethMidnights(dir, FIRST - DAY, MONTHS.at(-1).to), clock = makeClock(mid), start = now();
    // the month's own list needs 14 days of history before it (what a score looks back on)
    const from = Math.max(FIRST, m.from - WARM), ctx = { dir, clock, chains: [chain], tag: m.id, from, to: m.to, lead: Math.max(FIRST, m.from - LEAD), window: [Math.max(FIRST, m.from - LEAD - RULE), m.to], log, arg };
    for (const [i, p] of parts.entries()) {
      const tick = (x) => { if (Math.random() < 0.05 || x >= 1) put(chain, { ...mark, t: now(), at: `${m.id} ${p}`, part: (i + x) / parts.length }); };
      tick(1e-9); const s = now(); put(chain, { ...mark, t: now(), at: `${m.id} ${p}` });
      await STEPS[p]({ ...ctx, tick, ...(p === 'pick' ? { from: ctx.lead } : {}) });
      (mark.spent[p] ||= []).push(Math.round(now() - s));
    }
    // the marker a month is finished with: from here on none of its day files change (README: what lies where)
    const f = path.join(dir, 'done', `${chain}-${m.id}.json`); fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f + '.tmp', JSON.stringify({ chain, month: m.id, from: m.from, to: m.to, finished: new Date().toISOString(), dayFiles: ['discover', 'state', 'ladder', 'daily', 'gas', ...(chain === 'base' ? ['farm'] : [])], list: `follow-${chain}-${m.id}.json`, stillGrowing: [`meta-${chain}.json`, `births-${chain}.json`, `llama/${chain}`, 'eth-midnights.json'] })); fs.renameSync(f + '.tmp', f);
    mark.done[m.id] = parts.length; mark.months = [...(mark.months || []), { id: m.id, min: Math.round((now() - start) / 60) }]; put(chain, { ...mark, t: now(), at: m.id + ' done' });
    log(`${chain}: ${m.id} done in ${Math.round((now() - start) / 60)} min ` + JSON.stringify(netStats.byHost));
  }
  log(`${chain}: all months done`);
}

if (what === 'alive') { // once the lists of pools are complete: which gauges took stakes, and when
  const meta = jread(path.join(dir, 'meta-base.json')), used = new Set(MONTHS.flatMap((m) => jread(path.join(dir, `follow-base-${m.id}.json`), { pools: [] }).pools.map((p) => p.id))), gauges = [...new Set([...used].map((id) => meta.pools[id]?.gauge).filter(Boolean))], clock = makeClock(await ethMidnights(dir, FIRST - DAY, MONTHS.at(-1).to));
  const ask = async (l, t) => (await multicall('base', l.map(aliveCall), clock('base', t), { at: t })).map((r) => (r?.ok ? Number(decodeWords(r.data)[0]) : null)), o = await aliveList(gauges, { from: FIRST, to: MONTHS.at(-1).to, ask, log }), f = path.join(dir, 'alive-base.json');
  for (const [g, l] of Object.entries(jread(f, {}))) o[g] = joinLives(l, o[g]); // what an earlier run found stays as it was
  fs.writeFileSync(f + '.tmp', JSON.stringify(o)); fs.renameSync(f + '.tmp', f); log(`${gauges.length} gauges; ${Object.values(o).filter((l) => l.some((x) => x[1] === 0)).length} were killed at some time, ${Object.values(o).filter((l) => !l.length).length} never read`);
}
if (what === 'status') {
  const d = jread(prog('discover'), null), eta = (m) => (m == null || !Number.isFinite(m) ? '?' : m < 90 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`);
  if (d) for (const c of ['ethereum', 'base']) { const left = d.all[c] - d.n[c], pace = d.fresh[c] / Math.max(1, d.t - d.t0); console.log(`samples ${c}: ${((100 * d.n[c]) / d.all[c]).toFixed(0)}%, ${eta(left / pace / 60)} left`); }
  for (const c of ['ethereum', 'base']) { const p = jread(prog(c), null); if (!p) continue; const k = Object.keys(p.done).length, ms = (p.months || []).map((x) => x.min), avg = ms.length ? ms.reduce((a, b) => a + b, 0) / ms.length : null; console.log(`${c}: ${k} of ${LIST.length} months; now ${p.at}${p.part ? ` (${(100 * p.part).toFixed(0)}% of the month's steps)` : ''}; about ${eta(avg == null ? null : (LIST.length - k) * avg)} left; months took ${ms.join(', ') || '-'} min`); }
}
