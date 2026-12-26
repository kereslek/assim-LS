// The simulator's data files (tools/sim/collect.mjs writes them) as rows of schema.sql, and back. Both ways are exact: the text
// a file is rebuilt to must hash to the text it came from (pack.mjs checks every file of every part). A file whose shape is not
// exactly the one known here throws Odd and is kept word for word instead (raw_file), so a change in the collector can make a
// part larger, never wrong.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export class Odd extends Error {}
const odd = (why) => { throw new Odd(why); };
export const DAY = 86400;
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const shape = (o, keys) => { if (!isObj(o) || Object.keys(o).join() !== keys) odd('keys ' + keys); return o; };
const tuple = (a, n) => { if (!Array.isArray(a) || a.length !== n) odd('not ' + n + ' values'); return a; };

// ---- numbers beyond 2^53: hex text as the collector writes it <-> bytes
export const toBlob = (h) => { if (typeof h !== 'string' || !/^(?:0|[1-9a-f][0-9a-f]*)$/.test(h)) odd('hex'); return Buffer.from(h === '0' ? '' : h.length % 2 ? '0' + h : h, 'hex'); };
export const toHex = (b) => { const h = Buffer.from(b).toString('hex'); return h ? h.replace(/^0/, '') : '0'; };

// ---- which file is what: { kind, chain, group, ... }; group: the simulator's month (from the 26th) or 'lists'; null: not data
export const dayS = (d) => Date.parse(d + 'T00:00:00Z') / 1000;
export const dayOf = (t) => new Date(t * 1000).toISOString().slice(0, 10);
export function monthOf(day) { const [y, m, d] = day.split('-').map(Number); if (d >= 26) return day.slice(0, 7); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; }
const partNo = (s) => (s ? Number(s.replace(/-/g, '')) : 0), partTag = (n) => (n ? `-${String(n).slice(0, 4)}-${String(n).slice(4)}` : ''); // '-2026-07' <-> 202607
export function kindOf(p) {
  if (/(?:^|\/)(?:progress-|old-)|\.tmp$/.test(p)) return null; // the collector's own notes and leftovers
  const D = '(20\\d\\d-\\d\\d-\\d\\d)', C = '(ethereum|base)', m = (re) => new RegExp(`^${re}\\.json\\.gz$`).exec(p); let x;
  if ((x = m(`state/${C}/${D}/([01]\\d|2[0-3])-(\\d+)`))) return { kind: 'state', chain: x[1], day: x[2], group: monthOf(x[2]), t: dayS(x[2]) + 3600 * x[3], n: Number(x[4]) };
  if ((x = m(`ladder/${C}/${D}/plan(-20\\d\\d-\\d\\d)?`))) return { kind: 'plan', chain: x[1], day: x[2], group: monthOf(x[2]), part: partNo(x[3]) };
  if ((x = m(`ladder/${C}/${D}/([01]\\d|2[0-4])(-20\\d\\d-\\d\\d)?`))) return { kind: 'ladder', chain: x[1], day: x[2], group: monthOf(x[2]), j: Number(x[3]), part: partNo(x[4]) };
  if ((x = m(`(farm|daily|gas)/${C}/${D}`))) return { kind: x[1], chain: x[2], day: x[3], group: monthOf(x[3]) };
  if ((x = m(`discover/${C}/(\\d{10})`))) { const day = dayOf(Number(x[2])); return { kind: 'sample', chain: x[1], day, group: monthOf(day), t: Number(x[2]) }; }
  if ((x = m(`llama/${C}/(0x[0-9a-f]{40})`))) return { kind: 'price', chain: x[1], group: 'lists', coin: x[2] };
  // kept word for word: a month's own list and marker with the month, the lists that grow until the collection ends with the lists
  if ((x = /^(?:follow-(ethereum|base)-(20\d\d-\d\d)\.json|done\/(ethereum|base)-(20\d\d-\d\d)\.json)$/.exec(p))) return { kind: 'list', chain: x[1] || x[3], group: x[2] || x[4] };
  if ((x = /^(?:(?:meta|births|follow|farm)-(ethereum|base)|eth-midnights)\.json$/.exec(p))) return { kind: 'list', chain: x[1] || 'ethereum', group: 'lists' };
  // anything else, word for word too: with its month when it names a day, else with the lists
  const day = /20\d\d-\d\d-\d\d/.exec(p)?.[0];
  return { kind: 'raw', chain: /(?:^|[/-])base(?:[/.-]|$)/.test(p) ? 'base' : 'ethereum', group: day ? monthOf(day) : 'lists', ...(day ? { day } : {}) };
}
export const readText = (f) => { const b = fs.readFileSync(f); return (f.endsWith('.gz') ? zlib.gunzipSync(b) : b).toString('utf8'); };

// ---- the order of a file's lists, kept only where it is not the ids' own: per list null (sorted), [numbers], or the index of an
// earlier list of the file with the same order
function orders() {
  const out = [], seen = new Map();
  return {
    add(ids, nums) { let ok = true; for (let i = 1; i < ids.length && ok; i++) ok = ids[i - 1] < ids[i]; if (ok) return void out.push(null); const k = nums.join(); if (seen.has(k)) out.push(seen.get(k)); else { seen.set(k, out.length); out.push(nums); } },
    text: () => (out.some((x) => x !== null) ? JSON.stringify(out) : null),
  };
}
const inOrder = (text, i, nums, name) => { const o = text ? JSON.parse(text) : null; let l = o?.[i] ?? null; if (typeof l === 'number') l = o[l]; return l ?? [...nums].sort((a, b) => (name[a] < name[b] ? -1 : 1)); };

// ---- file -> rows. x: { ins: table -> insert(...values), pid(id), cid(addr), plan(day, part) } ---------------------------------
const pools = (m, o, x) => { const ids = Object.keys(m), n = ids.map(x.pid); o.add(ids, n); return ids.map((id, i) => [n[i], m[id]]); };
export const ENCODE = {
  state(k, j, x) {
    shape(j, 't,block,ts,l1,rows'); if (j.t !== k.t) odd('time'); const o = orders();
    x.ins.hour_read(k.t, k.n, j.block, j.ts, j.l1);
    for (const [p, r] of pools(j.rows, o, x)) {
      if (r === 0 || r === null) { x.ins.pool_hour(p, k.t, k.n, r, null, null, null, null, null, null, null); continue; }
      if (!Array.isArray(r) || (r.length !== 7 && r.length !== 8)) odd('state row');
      x.ins.pool_hour(p, k.t, k.n, 1, toBlob(r[0]), r[1], toBlob(r[2]), toBlob(r[3]), toBlob(r[4]), r[5], r[6]);
      if (r.length === 8) { const g = tuple(r[7], 6); x.ins.gauge_hour(p, k.t, k.n, toBlob(g[0]), toBlob(g[1]), toBlob(g[2]), g[3], toBlob(g[4]), g[5]); }
    }
    return { order: o.text() };
  },
  plan(k, j, x) { const o = orders(); pools(j, o, x); x.plan(k.day, k.part); return { order: o.text() }; },
  ladder(k, j, x) {
    const P = x.plan(k.day, k.part), o = orders(), day = dayS(k.day), rows = pools(j, o, x); // P: { rungs: pid -> how many, last: pid,i -> text }
    if (rows.length !== P.rungs.size) odd('pools of the plan');
    for (const [p, a] of rows) { if (P.rungs.get(p) !== tuple(a, a?.length).length) odd('rungs of the plan'); for (const q of a) if (q !== null) tuple(q, 2).forEach(toBlob); }
    x.ins.tick_hour_read(day, k.part, k.j);
    for (const [p, a] of rows) a.forEach((q, i) => { const key = `${p},${i}`, v = q === null ? '' : q.join(); if (P.last.get(key) === v) return; P.last.set(key, v); x.ins.tick_read(p, day, k.part, i, k.j, q && toBlob(q[0]), q && toBlob(q[1])); });
    return { order: o.text() };
  },
  farm(k, j, x) {
    const o = orders();
    for (const [t, h] of Object.entries(j)) {
      shape(h, 'ts,all,cps,start,end,p'); x.ins.farm_hour(Number(t), h.ts, h.all, h.cps, h.start, h.end);
      for (const [p, r] of pools(h.p, o, x)) { if (r === 0) x.ins.farm_pool_hour(p, Number(t), 0, null, null, null, null); else { tuple(r, 4); x.ins.farm_pool_hour(p, Number(t), 1, r[0], r[1], toBlob(r[2]), r[3]); } }
    }
    return { order: o.text() };
  },
  daily(k, j, x) {
    shape(j, 'bal,sup'); const o = orders(), day = dayS(k.day);
    for (const [p, r] of pools(j.bal, o, x)) { tuple(r, 2); x.ins.pool_day(p, day, r[0], r[1]); }
    const c = Object.keys(j.sup), n = c.map(x.cid); o.add(c, n); c.forEach((a, i) => x.ins.coin_day(n[i], day, j.sup[a]));
    return { order: o.text() };
  },
  gas(k, j, x) { for (const [t, r] of Object.entries(j)) { tuple(r, 2); x.ins.gas_hour(dayS(k.day), Number(t), r[0], r[1]); } return {}; },
  sample(k, j, x) {
    shape(j, 't,block,logs,pools'); if (j.t !== k.t) odd('time'); x.ins.sample(j.t, j.block, j.logs);
    Object.entries(j.pools).forEach(([id, r], i) => { const fee = 'fee' in r; shape(r, 'v,dex,n,in0,in1,sp,L' + (fee ? ',fee' : '')); if (fee && r.fee === null) odd('fee'); x.ins.sample_pool(j.t, i, x.pid(id), r.v, r.dex, r.n, r.in0, r.in1, r.sp, r.L, fee ? r.fee : null); });
    return {};
  },
  price(k, j, x) {
    if (Object.keys(j).join() !== 't,pts') shape(j, 't,spans,pts'); if (j.t !== k.coin) odd('coin'); const c = x.cid(j.t);
    j.pts.forEach((q) => { tuple(q, 2); x.ins.coin_price(c, q[0], q[1]); });
    return { more: j.spans ? JSON.stringify({ spans: j.spans }) : null };
  },
};
// Files in the order the encoder needs them: a day's plan before its hours.
export const sortKey = (p) => p.replace(/\/plan([^/]*)$/, '/!plan$1');

// ---- rows -> files. Calls emit(path, text) for every file of an opened part. The part is a private copy: indexes are added. -------
export const INDEXES = ['pool_hour (t, n)', 'gauge_hour (t, n)', 'rung_day (day, part)', 'rung (day, part)', 'tick_read (day, part)', 'farm_pool_hour (t)', 'pool_day (day)', 'coin_day (day)'];
export function decode(db, emit, { only = null } = {}) {
  for (const [i, s] of INDEXES.entries()) db.exec(`CREATE INDEX IF NOT EXISTS unpack_${i} ON ${s}`);
  const pool = [], coin = []; for (const r of db.prepare('SELECT pid, id FROM pool').all()) pool[r.pid] = r.id; for (const r of db.prepare('SELECT cid, addr FROM coin').all()) coin[r.cid] = r.addr;
  const st = new Map(), q = (sql) => { if (!st.has(sql)) st.set(sql, db.prepare(sql)); return st.get(sql); };
  const build = (f, i, m, name) => { const o = {}, l = inOrder(f.key_order, i, m.keys(), name); if (l.length !== m.size) throw new Error('rows and order differ'); for (const n of l) { if (!m.has(n)) throw new Error('a row is missing'); o[name[n]] = m.get(n); } return o; };
  const by = (rows, k, v) => new Map(rows.map((r) => [r[k], v(r)]));
  let lad = null; // one day and part of the ladder: its rungs, and the readings applied so far
  const ladder = (day, part) => {
    if (lad?.key === `${day},${part}`) return lad;
    const P = by(q('SELECT pid, r FROM rung_day WHERE day = ? AND part = ?').all(day, part), 'pid', (r) => ({ r: r.r, z: [], cur: [] }));
    for (const r of q('SELECT pid, i, tick FROM rung WHERE day = ? AND part = ? ORDER BY pid, i').all(day, part)) { const z = P.get(r.pid).z; if (r.i !== z.length) throw new Error('a rung is missing'); z.push(r.tick); }
    return (lad = { key: `${day},${part}`, P, rows: q('SELECT pid, i, j, out0, out1 FROM tick_read WHERE day = ? AND part = ? ORDER BY j').all(day, part), at: 0, j: -1 });
  };
  const DEC = {
    state(k, f) {
      const h = q('SELECT * FROM hour_read WHERE t = ? AND n = ?').get(k.t, k.n), g = by(q('SELECT * FROM gauge_hour WHERE t = ? AND n = ?').all(k.t, k.n), 'pid', (r) => [toHex(r.staked), toHex(r.reward_growth), toHex(r.reward_rate), r.updated, toHex(r.reserve), r.period_end]);
      const m = by(q('SELECT * FROM pool_hour WHERE t = ? AND n = ?').all(k.t, k.n), 'pid', (r) => (r.got !== 1 ? r.got : [toHex(r.sqrt_price), r.tick, toHex(r.liquidity), toHex(r.growth0), toHex(r.growth1), r.protocol_fee, r.lp_fee, ...(g.has(r.pid) ? [g.get(r.pid)] : [])]));
      return { t: k.t, block: h.block, ts: h.ts, l1: h.l1_fee, rows: build(f, 0, m, pool) };
    },
    plan(k, f) { const L = ladder(dayS(k.day), k.part); return build(f, 0, new Map([...L.P].map(([p, x]) => [p, { r: x.r, z: x.z }])), pool); },
    ladder(k, f) {
      if (!q('SELECT 1 FROM tick_hour_read WHERE day = ? AND part = ? AND j = ?').get(dayS(k.day), k.part, k.j)) throw new Error('an hour is missing');
      const L = ladder(dayS(k.day), k.part); if (k.j < L.j) { L.at = 0; for (const x of L.P.values()) x.cur = []; } L.j = k.j;
      for (; L.at < L.rows.length && L.rows[L.at].j <= k.j; L.at++) { const r = L.rows[L.at]; L.P.get(r.pid).cur[r.i] = r.out0 === null ? null : [toHex(r.out0), toHex(r.out1)]; }
      return build(f, 0, new Map([...L.P].filter(([, x]) => x.z.length).map(([p, x]) => [p, x.cur])), pool);
    },
    farm(k, f) {
      const o = {}; let i = 0, d = dayS(k.day);
      for (const h of q('SELECT * FROM farm_hour WHERE t >= ? AND t < ? ORDER BY t').all(d, d + DAY)) o[h.t] = { ts: h.ts, all: h.total_alloc, cps: h.cake_per_s, start: h.period_start, end: h.period_end, p: build(f, i++, by(q('SELECT * FROM farm_pool_hour WHERE t = ?').all(h.t), 'pid', (r) => (r.got === 1 ? [r.alloc, r.staked, toHex(r.growth), r.updated] : r.got)), pool) };
      return o;
    },
    daily(k, f) { const d = dayS(k.day); return { bal: build(f, 0, by(q('SELECT * FROM pool_day WHERE day = ?').all(d), 'pid', (r) => [r.bal0, r.bal1]), pool), sup: build(f, 1, by(q('SELECT * FROM coin_day WHERE day = ?').all(d), 'cid', (r) => r.supply), coin) }; },
    gas(k) { return Object.fromEntries(q('SELECT t, base_fee, tip FROM gas_hour WHERE day = ? ORDER BY t').all(dayS(k.day)).map((r) => [r.t, [r.base_fee, r.tip]])); },
    sample(k) {
      const s = q('SELECT * FROM sample WHERE t = ?').get(k.t);
      return { t: s.t, block: s.block, logs: s.logs, pools: Object.fromEntries(q('SELECT * FROM sample_pool WHERE t = ? ORDER BY ord').all(k.t).map((r) => [pool[r.pid], { v: r.v, dex: r.dex, n: r.swaps, in0: r.in0, in1: r.in1, sp: r.sqrt_price, L: r.liquidity, ...(r.fee === null ? {} : { fee: r.fee }) }])) };
    },
    price(k, f) { const c = q('SELECT cid FROM coin WHERE addr = ?').get(k.coin).cid; return { t: k.coin, ...(f.more ? JSON.parse(f.more) : {}), pts: q('SELECT t, usd FROM coin_price WHERE cid = ? ORDER BY t').all(c).map((r) => [r.t, r.usd]) }; },
  };
  for (const f of db.prepare('SELECT * FROM file').all().sort((a, b) => (sortKey(a.path) < sortKey(b.path) ? -1 : 1))) {
    if (only && !only(f.path)) continue;
    let text = null; try { text = f.kind === 'raw' || f.kind === 'list' ? q('SELECT body FROM raw_file WHERE fid = ?').get(f.fid).body : JSON.stringify(DEC[f.kind](kindOf(f.path), f)); } catch { /* rows gone or spoiled: null, refused by the caller */ }
    emit(f, text);
  }
}
export const safePath = (p) => /^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/.test(p) && !p.includes('..') && path.posix.normalize(p) === p;
