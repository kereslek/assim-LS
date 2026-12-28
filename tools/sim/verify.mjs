// A second opinion on the hourly reads: node tools/sim/verify.mjs state|ladder|daily --chain base --from 2026-11-15 --to 2026-12-26 [--every 1] [--fix]
// Found in the exam (27 Dec 2026): from about 19 November on, one of the machines behind mainnet.base.org now and then answers a question
// about an old block with a value from a later one. A pool's fee counter then steps back an hour later, which cannot be. So the same
// questions are put to another archive node; where the two differ both are asked again, and with --fix the value the second node
// gives twice is kept (--quick: the first node is asked twice more, and the second only about what does not agree three times; the second
// node alone is slow) (states: a further part of the hour, which the loader reads last; ladders: the file, the old one beside it as .bad).
import fs from 'node:fs';
import path from 'node:path';
import { HOUR, DAY, isoH, assertOpen } from './period.mjs';
import { makeClock } from './clock.mjs';
import { readGz, writeGz } from './discover.mjs';
import { stateCalls, readState, stateFiles } from './collect.mjs';
import { tickCall } from './ladder.mjs';
import { multicall, mapLimit, netStats, paceLine, SECOND, STATE_NODES } from './net.mjs';
import { decodeWords, encodeCall } from '../../lib/abi.mjs';
import { selector } from '../../lib/keccak.mjs';

export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// stored, second node, second node again → { value, right: was the stored one right, sure }
export function settle(had, second, again) { if (same(had, second)) return { value: had, right: true, sure: true }; if (again != null && same(second, again)) return { value: second, right: false, sure: true }; if (same(had, again)) return { value: had, right: true, sure: true }; return { value: null, right: false, sure: false }; }

if (import.meta.url === `file://${process.argv[1]}`) {
  const what = process.argv[2], arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; }, chain = arg('chain', 'base'), dir = path.resolve(arg('data', process.env.SIM_DATA)), from = Date.parse(arg('from')) / 1000, to = assertOpen(Date.parse(arg('to')) / 1000), every = Number(arg('every', 1)), fix = process.argv.includes('--fix'), quick = process.argv.includes('--quick'), nodes = [SECOND[chain]], first = STATE_NODES[chain];
  const clock = makeClock(JSON.parse(fs.readFileSync(path.join(dir, 'eth-midnights.json'), 'utf8'))), P = new Map(); for (const f of fs.readdirSync(dir).filter((x) => new RegExp(`^follow-${chain}.*json$`).test(x)).sort()) for (const p of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).pools) P.set(p.id, { ...P.get(p.id), ...p });
  const tot = { hours: 0, values: 0, wrong: 0, unsure: 0, unread: 0, wrongHours: 0 }, wrongIds = new Map(), fields = {}, byDay = {}, bad = (id, t) => { wrongIds.set(id, (wrongIds.get(id) || 0) + 1); if (t) { const d = isoH(t).slice(5, 10); byDay[d] = (byDay[d] || 0) + 1; } }, only = arg('only')?.split(','); const say = () => console.log(`${what} ${chain} ${arg('from')} to ${arg('to')}, every ${every} h: ${tot.hours} hours, ${tot.values} pool values; wrong ${tot.wrong} in ${tot.wrongHours} hours and ${wrongIds.size} pools${tot.doubted != null ? ` (doubted ${tot.doubted})` : ''}, unsure ${tot.unsure}, not read again ${tot.unread} ${JSON.stringify(fields)} | ${paceLine()}`);
  if (what === 'state') {
    const ts = []; for (let t = from; t <= to; t += every * HOUR) ts.push(t);
    await mapLimit(ts, quick ? 5 : 3, async (t) => {
      const have = {}; for (const f of stateFiles(dir, chain, t).sort()) for (const [id, r] of Object.entries(readGz(f).rows)) if (r !== null) have[id] = r; const ids = Object.keys(have).filter((id) => P.has(id) && (!only || only.some((x) => id.startsWith(x)))); if (!ids.length) return;
      const pools = ids.map((id) => ({ ...P.get(id), ...(Array.isArray(have[id]) && have[id].length < 8 ? { gauge: null } : {}) })), ask = async (l, from = nodes) => { if (!l.length) return { rows: {} }; const a = await multicall(chain, stateCalls(chain, l), clock(chain, t), { at: t, nodes: from }), s = readState(chain, l, a); return s && s.ts === undefined ? null : s; };
      let look = pools; if (quick) { const q = await Promise.all([ask(pools, first), ask(pools, first)]); if (q.some((x) => !x)) { tot.unread++; return; } look = pools.filter((p) => q.some((x) => x.rows[p.id] !== null && !same(have[p.id], x.rows[p.id]))); tot.values += pools.length - look.length; tot.doubted = (tot.doubted || 0) + look.length; }
      const s = await ask(look); if (!s) { tot.unread++; return; } tot.hours++; if (tot.hours % 40 === 0) say(); const odd = look.filter((p) => { if (s.rows[p.id] === null) { tot.unread++; return false; } tot.values++; return !same(have[p.id], s.rows[p.id]); }); if (!odd.length) return;
      const z = await ask(odd), rows = {}; let n = 0; for (const p of odd) { const x = settle(have[p.id], s.rows[p.id], z?.rows[p.id]); if (!x.sure) { tot.unsure++; continue; } if (x.right) continue; n++; tot.wrong++; bad(p.id, t); rows[p.id] = x.value; (Array.isArray(have[p.id]) && Array.isArray(x.value) ? x.value.map((v, i) => (same(v, have[p.id][i]) ? null : ['price', 'tick', 'liquidity', 'fees0', 'fees1', 'cut', 'fee', 'gauge'][i])).filter(Boolean) : ['whole']).forEach((k) => { fields[k] = (fields[k] || 0) + 1; }); }
      if (n) { tot.wrongHours++; if (fix) writeGz(path.join(dir, 'state', chain, isoH(t).slice(0, 10), `${isoH(t).slice(11)}-z.json.gz`), { t, block: clock(chain, t), ts: t, l1: s.l1, rows, second: SECOND[chain] }); }
    });
  }
  if (what === 'ladder') {
    const days = []; for (let t = Math.floor(from / DAY) * DAY; t < to; t += DAY) days.push(t); const jobs = [];
    for (const t of days) { const d = path.join(dir, 'ladder', chain, isoH(t).slice(0, 10)); if (!fs.existsSync(d)) continue; for (const f of fs.readdirSync(d).filter((x) => /^\d\d(-[\d-]+)?\.json\.gz$/.test(x))) { const h = Number(f.slice(0, 2)); if (h % every) continue; jobs.push({ t: t + h * HOUR, f: path.join(d, f), plan: path.join(d, 'plan' + f.slice(2)) }); } }
    const w = (r) => (r?.ok ? decodeWords(r.data) : null);
    await mapLimit(jobs.filter((j) => j.t <= to), quick ? 5 : 3, async (j) => {
      const o = readGz(j.f), plan = readGz(j.plan), ids = Object.keys(o).filter((id) => plan[id] && P.has(id) && (!only || only.some((x) => id.startsWith(x)))), calls = (l) => l.flatMap((id) => plan[id].z.map((t) => tickCall(chain, P.get(id), t))), read = (l, a) => { let k = 0; return Object.fromEntries(l.map((id) => { let miss = false; const v = plan[id].z.map(() => { const r = a[k++]; if (r == null) miss = true; const x = w(r), s = P.get(id).dex === 'aerodrome' ? 3 : 2; return x && x[0] > 0n ? [x[s].toString(16), x[s + 1].toString(16), ...(s === 3 ? [x[5].toString(16)] : [])] : null; }); return [id, miss ? undefined : v]; })); };
      const ask = async (l, from = nodes) => (l.length ? read(l, await multicall(chain, calls(l), clock(chain, j.t), { at: j.t, nodes: from })) : {}); let look = ids; tot.hours++; if (tot.hours % 40 === 0) say();
      if (quick) { const cutTo = (id, v) => v?.map((x, i) => (x && o[id]?.[i] ? x.slice(0, o[id][i].length) : x)), q = await Promise.all(Array.from({ length: Number(arg('times', 2)) }, () => ask(ids, first))); look = ids.filter((id) => q.some((x) => x[id] !== undefined && !same(o[id], x[id]?.map((v, i) => (v && o[id]?.[i] ? v.slice(0, o[id][i].length) : v))))); if (look.length && q.length > 1) { const m = await Promise.all([ask(look, first), ask(look, first)]); look = look.filter((id) => [...q, ...m].filter((x) => x[id] !== undefined && same(o[id], cutTo(id, x[id]))).length < 3); } /* the stored value said by three more of four answers: it stands; anything else goes to the second node */ tot.values += ids.length - look.length; tot.doubted = (tot.doubted || 0) + look.length; }
      const s = await ask(look); const cut = (v, like) => v?.map((x, i) => (x && like?.[i] ? x.slice(0, like[i].length) : x)); // older files have no AERO counter
      const odd = look.filter((id) => { if (s[id] === undefined) { tot.unread++; return false; } tot.values++; return !same(o[id], cut(s[id], o[id])); }); if (!odd.length) return; const z = await ask(odd); let n = 0; for (const id of odd) { const x = settle(o[id], cut(s[id], o[id]), z[id] === undefined ? null : cut(z[id], o[id])); if (!x.sure) { tot.unsure++; continue; } if (x.right) continue; n++; tot.wrong++; bad(id, j.t); o[id] = x.value; }
      if (n) { tot.wrongHours++; if (fix) { if (!fs.existsSync(j.f + '.bad')) fs.copyFileSync(j.f, j.f + '.bad'); writeGz(j.f, o); } }
    });
  }
  if (what === 'daily') { // what the pools held and the coins' supply, at midnight
    const days = []; for (let t = from; t <= to; t += DAY) days.push(t); const bal = (t, a) => ({ target: t, data: encodeCall('balanceOf(address)', [{ t: 'address', v: a }]) }), num = (r) => { const w = r?.ok ? decodeWords(r.data) : null; return w?.length ? Number(w[0]) : null; };
    for (const t of days) {
      const f = path.join(dir, 'daily', chain, isoH(t).slice(0, 10) + '.json.gz'); if (!fs.existsSync(f)) continue; const o = readGz(f), ids = Object.keys(o.bal).filter((id) => P.has(id)), cs = Object.keys(o.sup), calls = [...ids.flatMap((id) => [bal(P.get(id).t0, id), bal(P.get(id).t1, id)]), ...cs.map((c) => ({ target: c, data: selector('totalSupply()') }))], had = [...ids.flatMap((id) => o.bal[id]), ...cs.map((c) => o.sup[c])];
      const a = (await multicall(chain, calls, clock(chain, t), { at: t, nodes })).map(num); tot.hours++; const odd = calls.map((_, i) => i).filter((i) => { if (a[i] == null) { tot.unread++; return false; } tot.values++; return a[i] !== had[i]; }); if (!odd.length) continue;
      const z = (await multicall(chain, odd.map((i) => calls[i]), clock(chain, t), { at: t, nodes })).map(num); let n = 0; odd.forEach((i, k) => { const x = settle(had[i], a[i], z[k]); if (!x.sure) { tot.unsure++; return; } if (x.right) return; n++; tot.wrong++; if (i < 2 * ids.length) { o.bal[ids[i >> 1]][i & 1] = x.value; bad(ids[i >> 1]); } else { o.sup[cs[i - 2 * ids.length]] = x.value; bad(cs[i - 2 * ids.length]); } });
      if (n) { tot.wrongHours++; if (fix) writeGz(f, o); }
    }
  }
  say(); console.log('by day:', JSON.stringify(byDay)); console.log('most often:', [...wrongIds].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([id, n]) => id.slice(0, 10) + ' ' + n).join(', ')); console.log(JSON.stringify(netStats.byHost));
}
