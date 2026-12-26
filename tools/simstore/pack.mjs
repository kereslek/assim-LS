// The simulator's collected chain data <-> SQLite parts (README.md). Reads the data directory only, never changes or locks it.
//   node tools/simstore/pack.mjs pack   --data DIR --out PARTS [--chain base] [--lists] [--all] [--sim TREE]
//        what is not in a part yet: one part per chain and month once the collector has marked the month done, and one with the lists
//        when the collection has ended. --lists: the lists now, as they stand; --all: everything now
//   node tools/simstore/pack.mjs unpack --parts PARTS --to DIR [--only sim-base-2026-08]   the simulator's input, every file checked
//   node tools/simstore/pack.mjs verify --parts PARTS [--data DIR]        every part against itself, and against the data directory
//   node tools/simstore/pack.mjs status --data DIR --out PARTS            what is packed and what is waiting
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ENCODE, Odd, dayS, decode, kindOf, readText, safePath, sortKey } from './codec.mjs';

export const FORMAT = 'assim-sim/1';
export const MAX_PART = 85_000_000; // bytes, compressed; the store takes at most 90 million
const SCHEMA = new URL('./schema.sql', import.meta.url);
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const jread = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const putFile = (f, b) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f + '.tmp', b); fs.renameSync(f + '.tmp', f); };
export const sqlite = async () => (await import('node:sqlite')).DatabaseSync;

// ---- one part --------------------------------------------------------------------------------------------------------------
// files: paths inside dir, all of one chain and group. rawOnly: files to keep word for word. → the open database's file, and counts
export function build(DB, { dir, files, name, chain, group, code = null, made = new Date().toISOString(), out, rawOnly = new Set() }) {
  fs.rmSync(out, { force: true }); fs.mkdirSync(path.dirname(out), { recursive: true });
  const db = new DB(out); db.exec('PRAGMA page_size = 16384; PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -500000');
  try {
    db.exec(fs.readFileSync(SCHEMA, 'utf8'));
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((r) => r.name);
    const ins = Object.fromEntries(tables.map((t) => { const n = db.prepare(`PRAGMA table_info(${t})`).all().length, s = db.prepare(`INSERT INTO ${t} VALUES (${Array(n).fill('?').join()})`); return [t, (...v) => { if (v.length !== n) throw new Odd(t); s.run(...v); }]; }));
    const pid = new Map(), cid = new Map(), plans = new Map();
    const x = { ins,
      pid(id) { let p = pid.get(id); if (!p) { pid.set(id, (p = pid.size + 1)); } return p; },
      cid(a) { let c = cid.get(a); if (!c) { cid.set(a, (c = cid.size + 1)); } return c; },
      // a day's plan, from the data directory: its rungs go in once, whether the plan file itself is in this part or an earlier one
      plan(day, part) {
        const k = `${day},${part}`; if (plans.has(k)) return plans.get(k);
        const tag = part ? `-${String(part).slice(0, 4)}-${String(part).slice(4)}` : '', f = path.join(dir, 'ladder', chain, day, `plan${tag}.json.gz`); if (!fs.existsSync(f)) throw new Odd('no plan');
        const j = JSON.parse(readText(f)), P = { rungs: new Map(), last: new Map() }, d = dayS(day);
        for (const [id, r] of Object.entries(j)) { if (Object.keys(r).join() !== 'r,z' || !Array.isArray(r.z)) throw new Odd('plan'); const p = x.pid(id); ins.rung_day(p, d, part, r.r); r.z.forEach((t, i) => ins.rung(p, d, part, i, t)); if (r.z.length) P.rungs.set(p, r.z.length); }
        plans.set(k, P); return P;
      } };
    db.exec('BEGIN'); let fid = 0, raw = 0, bytes = 0;
    for (const p of [...files].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1))) {
      const k = kindOf(p), text = readText(path.join(dir, p)); let kind = k.kind, r = {}; bytes += Buffer.byteLength(text);
      if (kind !== 'raw' && kind !== 'list') {
        const had = [pid.size, cid.size, plans.size];
        db.exec('SAVEPOINT f');
        try { if (rawOnly.has(p)) throw new Odd('rebuilt differently'); r = ENCODE[kind](k, JSON.parse(text), x) || {}; } catch (e) {
          if (!(e instanceof Odd) && !/^ERR_(?:SQLITE|INVALID)/.test(e.code || '') && !(e instanceof TypeError)) throw e;
          db.exec('ROLLBACK TO f'); kind = 'raw';
          if (plans.size !== had[2]) plans.delete([...plans.keys()].at(-1)); // its rungs went with the rollback
        }
        db.exec('RELEASE f');
      }
      ins.file(++fid, p, kind, Buffer.byteLength(text), sha(text), r.order ?? null, r.more ?? null);
      if (kind === 'raw' || kind === 'list') ins.raw_file(fid, text); if (kind === 'raw') raw++;
    }
    lists(db, { dir, chain, group, files, x, pid, cid, ins });
    const one = (sql) => Object.values(db.prepare(sql).get())[0], rows = {};
    for (const t of tables) if (!['manifest', 'file', 'raw_file'].includes(t)) { const n = one(`SELECT count(*) FROM ${t}`); if (n) rows[t] = n; }
    const T = 'SELECT t, block FROM hour_read UNION ALL SELECT t, block FROM sample';
    const M = { format: FORMAT, part: name, chain, grp: group, made, code, from_t: one(`SELECT min(t) FROM (${T})`), to_t: one(`SELECT max(t) FROM (${T})`), from_block: one(`SELECT min(block) FROM (${T})`), to_block: one(`SELECT max(block) FROM (${T})`), files: fid, raw_files: raw, json_bytes: bytes, rows: JSON.stringify(rows) };
    for (const [k, v] of Object.entries(M)) ins.manifest(k, v == null ? null : String(v));
    db.exec('COMMIT'); db.exec('VACUUM');
    return { ...M, rows, files: fid, raw_files: raw };
  } finally { db.close(); }
}
// Who the pools and coins are, from the collector's own list (meta-<chain>.json), and in a lists part the followed pools too.
function lists(db, { dir, chain, group, files, x, pid, cid, ins }) {
  const M = jread(path.join(dir, `meta-${chain}.json`), {}), P = M.pools || {}, C = M.tokens || {}, int = (v) => (Number.isSafeInteger(v) ? v : null), str = (v) => (typeof v === 'string' ? v : null);
  if (group === 'lists') { Object.keys(P).forEach(x.pid); Object.keys(C).forEach(x.cid); }
  for (const f of files.filter((y) => /^follow-/.test(y))) for (const p of jread(path.join(dir, f), {}).pools || []) if (typeof p?.id === 'string') ins.followed(f.slice(0, -5), x.pid(p.id), JSON.stringify(p.met ?? null));
  for (const [id, p] of pid) { const { v, dex, t0, t1, fee, spacing, hooks, ...more } = P[id] || {}; for (const a of [t0, t1]) if (str(a)) x.cid(a); ins.pool(p, id, int(v), str(dex), str(t0), str(t1), int(fee), int(spacing), str(hooks), Object.keys(more).length ? JSON.stringify(more) : null); }
  for (const [a, c] of cid) ins.coin(c, a, str(C[a]?.sym), int(C[a]?.d));
}

// ---- opening a finished part: unzipped into a private temporary file, removed afterwards ----------------------------------------
export function withPart(DB, gz, fn) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'assim-part-')), f = path.join(d, 'part.sqlite');
  try {
    fs.writeFileSync(f, zlib.gunzipSync(fs.readFileSync(gz))); const db = new DB(f);
    try { db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF'); const M = Object.fromEntries(db.prepare('SELECT k, v FROM manifest').all().map((r) => [r.k, r.v])); if (M.format !== FORMAT) throw new Error('not a part of this format'); return fn(db, M); } finally { db.close(); }
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
// Every file of a part rebuilt from its rows. sink(path, text) gets those whose hash is right. → { files, bad: [paths] }
export function check(DB, gz, sink = null) {
  return withPart(DB, gz, (db) => { const r = { files: 0, bad: [] }; decode(db, (f, text) => { r.files++; if (text === null || !safePath(f.path) || !sha(text).equals(Buffer.from(f.sha256))) r.bad.push(f.path); else sink?.(f.path, text, f); }); return r; });
}

// ---- packing ---------------------------------------------------------------------------------------------------------------
const walk = (d, at = '') => fs.readdirSync(path.join(d, at), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d, path.join(at, e.name)) : e.isFile() ? [path.join(at, e.name)] : []));
// A month is finished when the collector has marked it (done/<chain>-<month>.json). The run of the month before, which comes
// after it (tools/sim/train.mjs works newest first), still adds to its first day: that goes into a second, small part once the
// month before is marked too. What lies after the newest month is that month's closing hour; what lies before the first, its warm-up.
const FIRST_MONTH = '2025-12', monthBefore = (g) => { const [y, m] = g.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
export const marked = (dir, chain) => { try { return fs.readdirSync(path.join(dir, 'done')).flatMap((f) => (f.startsWith(chain + '-') && f.endsWith('.json') ? [f.slice(chain.length + 1, -5)] : [])).sort(); } catch { return []; } };
export function finished(done, group, second = false) {
  if (group === 'lists' || group <= FIRST_MONTH) return done.includes(FIRST_MONTH); // the lists grow until the last month is in
  if (group > (done.at(-1) ?? '9')) return done.includes(monthBefore(group));
  return done.includes(group) && (!second || done.includes(monthBefore(group)));
}
// index.json beside the parts: { parts: { name: { size, sha256, ... } }, files: { path: [gz size, mtime, sha of its text, part] } }
export const indexOf = (out) => jread(path.join(out, 'index.json'), { parts: {}, files: {} });
// Parts that lie there without an entry (fetched from the store on a new machine, or index.json lost) are read into it, so that
// packing goes on after them and never makes a name twice.
export function absorb(DB, out, log = () => {}) {
  const I = indexOf(out); let n = 0;
  for (const p of fs.existsSync(out) ? partFiles(out) : []) if (!I.parts[p]) {
    const b = fs.readFileSync(path.join(out, p)); n++;
    withPart(DB, path.join(out, p), (db, M) => { I.parts[p] = { size: b.length, sha256: sha(b).toString('hex'), files: Number(M.files), raw: Number(M.raw_files), rows: JSON.parse(M.rows), from_t: Number(M.from_t), to_t: Number(M.to_t), made: M.made, code: M.code }; for (const f of db.prepare('SELECT path, sha256 FROM file').all()) I.files[f.path] = [0, 0, Buffer.from(f.sha256).toString('hex'), p]; });
  }
  if (n) { putFile(path.join(out, 'index.json'), JSON.stringify(I)); log(`${n} parts were there without an entry: read in`); }
}
export function waiting({ dir, out, all = false, withLists = false, chains = ['ethereum', 'base'] }) {
  const I = indexOf(out), g = new Map(), held = new Map(), D = {}, done = (c) => (D[c] ??= marked(dir, c)), had = (c, x) => Object.keys(I.parts).some((n) => n.startsWith(`sim-${c}-${x}-`)); let skipped = 0;
  for (const p of walk(dir)) {
    const k = kindOf(p); if (!k) { skipped++; continue; }
    if (!safePath(p)) throw new Error('a file name this packer does not take'); if (!chains.includes(k.chain)) continue;
    const s = fs.statSync(path.join(dir, p)), h = I.files[p], key = `${k.chain} ${k.group}`;
    if (h && h[0] === s.size && h[1] === Math.round(s.mtimeMs)) continue;
    if (h && h[2] === sha(readText(path.join(dir, p))).toString('hex')) { h[0] = s.size; h[1] = Math.round(s.mtimeMs); continue; } // written again, the same
    const m = all || (withLists && k.group === 'lists') || finished(done(k.chain), k.group, had(k.chain, k.group)) ? g : held; if (!m.has(key)) m.set(key, { chain: k.chain, group: k.group, files: [] }); m.get(key).files.push(p);
  }
  // the lists go in whole each time, so that the newest lists part has them all as they stood together
  for (const x of g.values()) if (x.group === 'lists') x.files = walk(dir).filter((p) => { const k = kindOf(p); return k && k.group === 'lists' && k.chain === x.chain; });
  const order = (m) => [...m.values()].sort((a, b) => (a.group + a.chain < b.group + b.chain ? -1 : 1));
  return { I, groups: order(g), held: order(held), skipped };
}
export async function pack({ dir, out, all = false, withLists = false, chains, code = null, maxPart = MAX_PART, log = console.log, made }) {
  const DB = await sqlite(); absorb(DB, out, log); const { I, groups, held, skipped } = waiting({ dir, out, all, withLists, chains }), done = [];
  if (skipped) log(`left out: ${skipped} files of the collector's own (progress notes, leftovers)`);
  const one = (chain, group, files) => {
    const nn = 1 + Math.max(0, ...Object.keys(I.parts).filter((n) => n.startsWith(`sim-${chain}-${group}-`)).map((n) => Number(n.slice(-12, -10)))), name = `sim-${chain}-${group}-${String(nn).padStart(2, '0')}.sqlite.gz`; if (nn > 99) throw new Error('too many parts');
    const tmp = path.join(out, `.${name}.building`), gz = path.join(out, name), t0 = Date.now(), stat = new Map(files.map((p) => { const s = fs.statSync(path.join(dir, p)); return [p, [s.size, Math.round(s.mtimeMs)]]; }));
    let M, body, bad = [], raw = new Set();
    try {
      for (let i = 0; i < 2; i++) { // a file that does not come back exactly from its rows is kept word for word the second time
        M = build(DB, { dir, files, name, chain, group, code, out: tmp, rawOnly: raw, ...(made ? { made } : {}) });
        const db = fs.readFileSync(tmp); M.sqlite = db.length; body = zlib.gzipSync(db, { level: 9 });
        if (body.length > maxPart) break;
        putFile(gz, body); bad = check(DB, gz).bad; if (!bad.length) break; raw = new Set([...raw, ...bad]);
      }
    } finally { fs.rmSync(tmp, { force: true }); }
    if (body.length > maxPart) { // too large: by days, in two
      const days = [...new Set(files.map((p) => kindOf(p).day ?? p))].sort(); if (days.length < 2) throw new Error('one day is larger than a part may be');
      const mid = days[Math.floor(days.length / 2)], key = (p) => kindOf(p).day ?? p; one(chain, group, files.filter((p) => key(p) < mid)); one(chain, group, files.filter((p) => key(p) >= mid)); return;
    }
    if (bad.length) { fs.rmSync(gz, { force: true }); throw new Error(`${name}: ${bad.length} files do not come back exactly`); }
    const h = sha(body).toString('hex'), src = [...stat.values()].reduce((a, s) => a + s[0], 0);
    I.parts[name] = { size: body.length, sha256: h, sqlite: M.sqlite, source: src, files: M.files, raw: M.raw_files, rows: M.rows, from_t: M.from_t, to_t: M.to_t, made: M.made, code: M.code };
    withPart(DB, gz, (db) => { for (const f of db.prepare('SELECT path, sha256 FROM file').all()) I.files[f.path] = [...stat.get(f.path), Buffer.from(f.sha256).toString('hex'), name]; });
    putFile(path.join(out, 'index.json'), JSON.stringify(I)); done.push(name);
    log(`${name}: ${M.files} files${M.raw_files ? ` (${M.raw_files} of an unknown shape, kept word for word)` : ''}, ${mb(src)} of gz files → ${mb(M.sqlite)} SQLite → ${mb(body.length)}, every file comes back exactly, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  };
  fs.mkdirSync(out, { recursive: true });
  for (const g of groups) one(g.chain, g.group, g.files);
  putFile(path.join(out, 'index.json'), JSON.stringify(I)); // (new times of files written again)
  if (held.length) log(`waiting for the collector: ${held.map((x) => `${x.chain} ${x.group}`).join(', ')}`);
  return { done, held, index: I };
}
const mb = (n) => (n / 1e6).toFixed(1) + ' MB';
// The parts of a directory in the order they are to be read: a later one of the same month wins.
export const partFiles = (d) => fs.readdirSync(d).filter((n) => /^sim-.*-\d\d\.sqlite\.gz$/.test(n)).sort();
export async function unpack({ parts, to, only = null, log = console.log }) {
  const DB = await sqlite(); let n = 0, bad = 0;
  for (const p of partFiles(parts).filter((x) => !only || x.startsWith(only))) {
    const r = check(DB, path.join(parts, p), (f, text) => { putFile(path.join(to, f), f.endsWith('.gz') ? zlib.gzipSync(text) : text); n++; });
    bad += r.bad.length; log(`${p}: ${r.files} files${r.bad.length ? `, ${r.bad.length} REFUSED: their hash is wrong` : ''}`);
  }
  log(`${n} files written, ${bad} refused`); return { files: n, bad };
}
// Every file of the parts against its own hash and, when the data directory is given, against the file there.
export async function verify({ parts, dir = null, log = console.log }) {
  const DB = await sqlite(), last = new Map(); let bad = 0, n = 0;
  for (const p of partFiles(parts)) { const r = check(DB, path.join(parts, p), (f, text, row) => { last.set(f, Buffer.from(row.sha256).toString('hex')); }); n += r.files; bad += r.bad.length; if (r.bad.length) log(`${p}: ${r.bad.length} files do not come back`); }
  let same = 0, differ = 0, absent = 0; if (dir) for (const [f, h] of last) { const q = path.join(dir, f); if (!fs.existsSync(q)) absent++; else if (sha(readText(q)).toString('hex') === h) same++; else differ++; }
  log(`${n} files in ${partFiles(parts).length} parts, ${bad} bad${dir ? `; against the data: ${same} the same, ${differ} changed since, ${absent} gone` : ''}`); return { files: n, bad, same, differ, absent };
}
// The commit of the code that collected the data; "+changes" when its folder held uncommitted work.
export function codeOf(tree) { try { const g = (...a) => execFileSync('git', ['-C', tree, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); return g('rev-parse', 'HEAD') + (g('status', '--porcelain', '--', 'tools/sim') ? '+changes' : ''); } catch { return null; } }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2], arg = (k, d = null) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; }, need = (k, e) => { const v = arg(k, e ? process.env[e] : null); if (!v) { console.error(`--${k} is needed`); process.exit(2); } return path.resolve(v); };
  const chains = arg('chain') ? [arg('chain')] : ['ethereum', 'base'];
  if (what === 'pack') await pack({ dir: need('data', 'SIM_DATA'), out: need('out'), all: process.argv.includes('--all'), withLists: process.argv.includes('--lists'), chains, code: arg('code') ?? codeOf(arg('sim', path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'))) });
  else if (what === 'unpack') process.exitCode = (await unpack({ parts: need('parts'), to: need('to'), only: arg('only') })).bad ? 1 : 0;
  else if (what === 'verify') process.exitCode = (await verify({ parts: need('parts'), dir: arg('data') })).bad ? 1 : 0;
  else if (what === 'status') { const out = need('out'), { I, groups, held } = waiting({ dir: need('data', 'SIM_DATA'), out, chains }), P = Object.values(I.parts); console.log(`${P.length} parts, ${mb(P.reduce((a, x) => a + x.size, 0))}; to pack now: ${groups.map((g) => `${g.chain} ${g.group} (${g.files.length})`).join(', ') || 'nothing'}; waiting for the collector: ${held.map((g) => `${g.chain} ${g.group}`).join(', ') || 'nothing'}`); }
  else { console.error('pack, unpack, verify or status'); process.exit(2); }
}
