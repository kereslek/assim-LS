// The made-up wallets' rules, swaps, ranges and daily books as a small SQLite part (results.sql).
//   node tools/simstore/results.mjs save --run DIR --name train --out PARTS [--note TEXT]
//        DIR holds one file a wallet, as tools/sim/trainrun.mjs writes them. (Or one FINAL.json of tools/sim/pilot.mjs, with two
//        more entries, since it numbers pools and coins: maps, from mapsOf below, and grid, the wallets' switches.)
//   node tools/simstore/results.mjs d1 --part PARTS/run-....sqlite.gz --out DIR      the same rows as SQL files for Cloudflare D1, at
//        most 5,000 rows a file: one file a day. Nothing here talks to D1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { NAME_RE } from '../../worker/sim-store.mjs';
import { codeOf, sqlite } from './pack.mjs';

const SCHEMA = new URL('./results.sql', import.meta.url), HOUR = 3600, DAY = 86400;
export const TABLES = Object.freeze(['sim_run', 'sim_wallet', 'sim_wallet_day', 'sim_wallet_range', 'sim_wallet_swap']);
export const D1_ROWS_A_DAY = 5000;
// The simulator numbers pools, coins and hours; this is what the numbers stand for. data: { chain: D } as loadData gives it.
export const mapsOf = (data) => Object.fromEntries(Object.entries(data).map(([c, D]) => [c, { t0: D.hours[0], pools: D.pools.map((p) => p.id), coins: D.coins.map((x) => x.addr) }]));
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null), str = (x) => (typeof x === 'string' ? x : null), js = (x) => (x == null ? null : JSON.stringify(x));

// trainrun.mjs's files, one a wallet; its pools and coins go by their addresses and its hours count from 1970.
export function readRun(dir) {
  const rows = [], wallets = [], grid = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && !x.startsWith('audits-')).sort()) {
    const { g, stress, start, end, daily, hourly, closed, open, trades, notes, ...rest } = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (!g?.id || !Array.isArray(daily)) continue; // hourly values are not kept: the run makes them again
    rows.push({ id: g.id, kind: g.baseline ? 'base' : g.scenario ? 'scenario' : g.pilot ? 'pilot' : 'wallet', chain: g.chain, start, end, ...(stress ? { stress } : {}), ...rest }); grid.push(g); wallets.push({ id: g.id, series: daily, closed, open, trades, notes });
  }
  if (!rows.length) throw new Error('no wallet files there'); return { rows, wallets, grid, maps: NAMES };
}
export const NAMES = Object.freeze({ any: Object.freeze({ t0: 0, pools: [], coins: [] }) });
export function writeRun(db, { run, made, code = null, note = null, rows, wallets, maps, grid = [], luck = null }) {
  const chains = Object.keys(maps || {}); if (!chains.length) throw new Error('maps are missing: the numbers of pools, coins and hours would mean nothing');
  db.exec(fs.readFileSync(SCHEMA, 'utf8'));
  const ins = Object.fromEntries(TABLES.map((t) => { const s = db.prepare(`INSERT INTO ${t} VALUES (${db.prepare(`PRAGMA table_info(${t})`).all().map(() => '?').join()})`); return [t, (...v) => s.run(...v)]; }));
  const byId = new Map(wallets.map((w) => [w.id, w])), rules = new Map(grid.map((g) => [g.id, g])); let lo = Infinity, hi = -Infinity;
  const twice = wallets.find((w) => byId.get(w.id) !== w); if (twice) throw new Error(`two files of one wallet: ${twice.id} (an older run's left over?)`);
  db.exec('BEGIN');
  rows.forEach((r, w) => {
    const W = byId.get(r.id), g = rules.get(r.id) || {}, m = maps[r.chain] || maps[chains[0]], at = (h) => m.t0 + h * HOUR; byId.delete(r.id);
    const need = (l, i, what) => { if (typeof i === 'string' && i.startsWith('0x')) return i; if (l[i] === undefined) throw new Error(`${r.id}: ${what} ${i} is not in the maps`); return l[i]; };
    const { id, kind, chain, start, end, ...rest } = r;
    ins.sim_wallet(run, w, id, str(kind), str(chain), num(start), num(end), str(g.home), js(g.classes), str(g.rank), g.width == null ? null : String(g.width), str(g.trigger), num(g.n), num(g.better), g.compound == null ? null : Number(g.compound), str(g.farm), g.fine == null ? null : Number(g.fine), rules.has(r.id) ? js(g) : null, js({ ...rest, ...(W?.notes?.length ? { notes: W.notes } : {}) }));
    if (!W) return; // a row that stands for many wallets (random picks)
    W.series.forEach((s, i) => { const t = at(s[0]); lo = Math.min(lo, t); hi = Math.max(hi, t); if (t % DAY && i && i < W.series.length - 1) return; ins.sim_wallet_day(run, w, t, ...Array.from({ length: 9 }, (_, k) => num(s[k + 1]))); });
    for (const [q, over] of [...W.closed.map((x) => [x, true]), ...(W.open || []).map((x) => [x, false])]) {
      const { id: n, p, opened, closed, why, lo: a, hi: b, L, usd0, feeUsd, div, hours, inH, ...more } = q;
      ins.sim_wallet_range(run, w, n, need(m.pools, p, 'pool'), at(opened), over ? at(closed) : null, str(why), a, b, num(L), num(usd0), num(feeUsd), num(div), num(hours), num(inH), js(more));
    }
    W.trades.forEach((x, k) => ins.sim_wallet_swap(run, w, k, at(x.h), str(x.why), need(m.coins, x.a, 'coin'), need(m.coins, x.b, 'coin'), num(x.amt), num(x.out), num(x.inV), num(x.cost), js((x.path || []).map((p) => need(m.pools, p, 'pool')))));
  });
  if (byId.size) throw new Error('a wallet without its row');
  ins.sim_run(run, made, code, Number.isFinite(lo) ? lo : null, Number.isFinite(hi) ? hi : null, note, js(luck)); db.exec('COMMIT');
  return Object.fromEntries(TABLES.map((t) => [t, db.prepare(`SELECT count(*) n FROM ${t}`).get().n]));
}
export async function saveRun({ out, name, nn = 1, made = new Date().toISOString(), ...r }) {
  const DB = await sqlite(), run = `${name}-${made.slice(0, 10).replace(/-/g, '')}`, file = `run-${run}-${String(nn).padStart(2, '0')}.sqlite.gz`; if (!NAME_RE.test(file)) throw new Error('--name: small letters and digits, at most 16');
  if (fs.existsSync(path.join(out, file))) return saveRun({ out, name, nn: nn + 1, made, ...r }); // the store never replaces a part
  fs.mkdirSync(out, { recursive: true }); const d = fs.mkdtempSync(path.join(os.tmpdir(), 'assim-run-')), f = path.join(d, 'run.sqlite');
  try {
    const db = new DB(f); let n; try { n = writeRun(db, { ...r, run: nn > 1 ? `${run}-${nn}` : run, made }); db.exec('VACUUM'); } finally { db.close(); }
    const raw = fs.readFileSync(f), gz = zlib.gzipSync(raw, { level: 9 }); fs.writeFileSync(path.join(out, file + '.tmp'), gz); fs.renameSync(path.join(out, file + '.tmp'), path.join(out, file));
    const total = Object.values(n).reduce((a, x) => a + x, 0); return { file, rows: n, total, days: Math.ceil(total / D1_ROWS_A_DAY), sqlite: raw.length, size: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
// The rows as SQL for D1, a day's worth at a time. INSERT OR IGNORE: a file run twice changes nothing.
export function* d1Days(db, perDay = D1_ROWS_A_DAY) {
  let sql = [], n = 0;
  for (const t of TABLES) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name); let vals = [], len = 0;
    const flush = () => { if (vals.length) sql.push(`INSERT OR IGNORE INTO ${t} (${cols.join()}) VALUES\n${vals.join(',\n')};`); vals = []; len = 0; };
    for (const r of db.prepare(`SELECT ${cols.map((c) => `quote(${c})`).join(" || ',' || ")} v FROM ${t}`).iterate()) {
      if (len + r.v.length > 60_000 || vals.length >= 100) flush();
      vals.push(`(${r.v})`); len += r.v.length; if (++n >= perDay) { flush(); yield { rows: n, sql: sql.join('\n') }; sql = []; n = 0; }
    }
    flush();
  }
  if (n) yield { rows: n, sql: sql.join('\n') };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2], arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : null; };
  if (what === 'save' && arg('run') && arg('name') && arg('out')) {
    const from = arg('run'), r = await saveRun({ ...(fs.statSync(from).isDirectory() ? readRun(from) : JSON.parse(fs.readFileSync(from, 'utf8'))), out: path.resolve(arg('out')), name: arg('name'), note: arg('note'), code: codeOf(arg('sim') || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')) });
    console.log(`${r.file}: ${JSON.stringify(r.rows)}, ${(r.size / 1e6).toFixed(2)} MB; into D1 at ${D1_ROWS_A_DAY} rows a day: ${r.days} days`);
  } else if (what === 'd1' && arg('part') && arg('out')) {
    const DB = await sqlite(), d = fs.mkdtempSync(path.join(os.tmpdir(), 'assim-run-')), f = path.join(d, 'run.sqlite'); fs.mkdirSync(arg('out'), { recursive: true });
    try { fs.writeFileSync(f, zlib.gunzipSync(fs.readFileSync(arg('part')))); const db = new DB(f); let i = 0; for (const x of d1Days(db)) { fs.writeFileSync(path.join(arg('out'), `day-${String(++i).padStart(3, '0')}.sql`), x.sql + '\n'); console.log(`day ${i}: ${x.rows} rows`); } db.close(); } finally { fs.rmSync(d, { recursive: true, force: true }); }
  } else { console.error('save --run --name --out, or d1 --part --out'); process.exit(2); }
}
