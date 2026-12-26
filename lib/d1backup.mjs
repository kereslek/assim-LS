// The D1 archive's sealed copy (docs/RESTORE.md "The D1 archive"; scripts/d1.mjs backup, restore-check, restore). Every table of
// assim-ls-archive (the archive's; from migration 3 the raw scraped facts': lib/d1raw.mjs; from migration 4 the daily scores':
// lib/d1score.mjs; a copy of a database before a migration holds none of its tables), its schema and its rows, read through the
// archive's own REST client (lib/d1.mjs makeClient: /raw) and
// sealed with the lock (lib/lock.mjs seal: AES-256-GCM, gzip first, under the vault's private key like the owner files) as
// one file of a dated backup folder: <stamp>/d1/archive.json (.github/workflows/backup.yml).
// - Reading: each table in its primary key's order, a page at a time by keyset (WHERE (key) > (the page's last key), never
//   OFFSET), so D1 reads each row once. First a cheap estimate (per-pool MIN/MAX seeks: about 5 rows read a pool); then a
//   hard cap on the rows D1 says it read (BACKUP.readCap, 30% of the free plan's 5 million a day): over it the read stops
//   and nothing is written.
// - The file (sealed): { v: 1, kind: 'd1-archive', db (the database's name), t (the read's start, ms), t1 (its end),
//   schemaVersion, read (rows D1 read), schema: [[type, name, tbl_name, sql]] (sqlite_master), tables: [{ name, key, cols,
//   n, sha256, data }] } with data one array per column (columns compress far better than rows). sha256 is over the rows
//   as JSON lines in key order (the columns' names first when there are rows): checked without D1 (checkArchive) and
//   against it (compareLive).
// - restore (restoreArchive): only the rows the database lacks, ON CONFLICT DO NOTHING (nothing is ever overwritten, the
//   archive's own rule), within the day's write budget, resumable; never automatic (scripts/d1.mjs asks for the exact
//   confirmation).
// Errors carry a category word or a fixed sentence with counts only: never a value, a pool, the account or a database id.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { DB_NAME, D1Error, LIMITS, SCHEMA_FILE, dayOf, parseMigrations, statements } from './d1.mjs';
import { seal, open, isEnvelope } from './lock.mjs';

export const D1_DIR = 'd1', D1_FILE = 'archive.json', KIND = 'd1-archive';
// The archive's tables (db/schema.sql), each with its primary key and the column that says when a row was written.
export const TABLES = Object.freeze([
  { name: 'schema_migrations', key: ['version'], at: 'applied_at' },
  { name: 'meta', key: ['k'], at: null },
  { name: 'pools', key: ['pool_key'], at: 'written_at' },
  { name: 'pool_day', key: ['pool_id', 'day_utc'], at: 'written_at' },
  { name: 'pool_hour', key: ['pool_key', 'hour'], at: 'written_at' },
  // the raw scraped facts (migration 3, lib/d1raw.mjs): a copy of a database before that migration has none of them
  { name: 'raw_day_block', key: ['chain', 'day_utc'], at: 'written_at', since: 3 },
  { name: 'raw_exact_day', key: ['chain', 'pool_id', 'day_utc'], at: 'written_at', since: 3 },
  { name: 'raw_tvl_day', key: ['chain', 'pool_id', 'day_utc'], at: 'written_at', since: 3 },
  { name: 'raw_gt_day', key: ['chain', 'pool_id', 'day_utc'], at: 'written_at', since: 3 },
  { name: 'raw_price_day', key: ['chain', 'token', 'res', 'src', 'day_utc'], at: 'written_at', since: 3 },
  // what the page showed, a row a pool a day (migration 4, lib/d1score.mjs)
  { name: 'pool_score_day', key: ['pool_key', 'day_utc'], at: 'written_at', since: 4 },
].map((t) => Object.freeze({ ...t, key: Object.freeze(t.key) })));
// A table a copy of this schema version must hold (a table added by a later migration is absent from an older copy).
export const heldAt = (t, version) => !(t.since > (Number(version) || 0));
const BY = new Map(TABLES.map((t) => [t.name, t]));
// Tables beside the archive that are coordination state, not history (worker/api.mjs LEASE_SQL: the primary lease and the
// watchdog's last run): never copied, never restored, and not an "unknown table" that stops the copy.
export const EPHEMERAL = Object.freeze(['lease']);
export const RESTORE_ORDER = Object.freeze(['pools', 'pool_day', 'pool_hour', 'pool_score_day', 'raw_day_block', 'raw_exact_day', 'raw_tvl_day', 'raw_gt_day', 'raw_price_day', 'meta', 'schema_migrations']);
// meta's bookkeeping rows: the archive's sweep and day counters, the raw tables' (lib/d1raw.mjs) and the
// daily scores' (lib/d1score.mjs 'sw:') likewise; they move every pass
export const isBookkeeping = (k) => k === 'sweep' || k === 'swept' || k === 'rsweep' || /^(w|rw|rr|sw):/.test(k);
const counterDay = (k) => /^(?:w|rw|rr|sw):(\d{4}-\d{2}-\d{2})$/.exec(k)?.[1] ?? null;
export const BACKUP = Object.freeze({
  page: 2500,            // rows a request (about 0.5 MB of JSON for pool_day)
  readCap: 1_500_000,    // rows read by one copy or one check: 30% of the free plan's 5,000,000 a day
  freeReads: 5_000_000,
  maxKB: 45_000,         // a sealed copy over this is not written (GitHub warns at 50 MB a file and refuses 100 MB)
  sinceS: 900,           // compareLive: a row written up to 15 min before the copy's start may have missed it (a pass's
                         // rows carry the pass's start time and land up to a few minutes later)
});

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// ---- SQL literals: exact, or refused (never altered) ---------------------------------------------------------------
export function keyLit(v) {
  if (Number.isSafeInteger(v)) return String(v);
  if (typeof v === 'string' && /^[\x20-\x7e]{1,200}$/.test(v)) return `'${v.replace(/'/g, "''")}'`;
  throw new Error('refusing: a key the copy cannot page by (not an integer or plain text)');
}
export function valLit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (isNum(v)) return String(v);
  if (typeof v === 'string' && !/[\u0000-\u001f\u007f]/.test(v) && !LONE.test(v)) return `'${v.replace(/'/g, "''")}'`;
  throw new Error('refusing: a value the restore cannot write exactly');
}

// One page of a table in key order, after the key `after` (null: the first page).
export function pageSql(t, after, n = BACKUP.page, what = '*') {
  const order = t.key.join(', ');
  const where = after == null ? '' : t.key.length === 1 ? ` WHERE ${t.key[0]} > ${keyLit(after[0])}` : ` WHERE (${order}) > (${after.map(keyLit).join(', ')})`;
  return `SELECT ${what} FROM ${t.name}${where} ORDER BY ${order} LIMIT ${Number(n)}`;
}

// The rows read so far (D1's own count), against a cap.
export function readBudget(cap = BACKUP.readCap) {
  const b = { read: 0, calls: 0, cap, take(r) { b.calls++; const n = Number(r?.meta?.rows_read); b.read += Number.isFinite(n) ? n : (r?.rows?.length || 0); if (b.read > cap) throw new D1Error('cap'); } };
  return b;
}

// Every row of a table, a page at a time; onRows gets each page. Returns { cols, n }.
export async function scanTable(c, db, t, { page = BACKUP.page, budget = readBudget(), what = '*', onRows = () => {} } = {}) {
  let after = null, cols = null, ki = null, n = 0;
  for (let i = 0; i <= Math.ceil(budget.cap / page) + 2; i++) {
    const r = await c.raw(db, pageSql(t, after, page, what));
    budget.take(r);
    if (r.rows.length) {
      if (!cols) {
        cols = r.columns.map(String);
        ki = t.key.map((k) => cols.indexOf(k));
        if (ki.some((x) => x < 0)) throw new Error('refusing: a table without its key columns');
      } else if (r.columns.length && r.columns.join('\u0001') !== cols.join('\u0001')) throw new Error('refusing: a table\'s columns changed while it was read');
      if (r.rows.some((row) => !Array.isArray(row) || row.length !== cols.length)) throw new Error('refusing: a row that does not match its columns');
      onRows(r.rows, cols);
      n += r.rows.length;
    }
    if (r.rows.length < page) return { cols: cols || [], n };
    const next = ki.map((x) => r.rows.at(-1)[x]);
    if (after && JSON.stringify(next) === JSON.stringify(after)) throw new Error('refusing: paging did not advance');
    after = next;
  }
  throw new D1Error('cap');
}

export const rowLine = (row) => JSON.stringify(row);
export function tableSha(cols, rows) {
  const h = crypto.createHash('sha256');
  if (rows.length) h.update(JSON.stringify(cols) + '\n');
  for (const r of rows) h.update(rowLine(r) + '\n');
  return h.digest('hex');
}
export const toColumns = (cols, rows) => cols.map((_, i) => rows.map((r) => r[i]));
export function rowsOf(table) {
  const out = new Array(table.n);
  for (let r = 0; r < table.n; r++) out[r] = table.cols.map((_, i) => table.data[i][r]);
  return out;
}

// ---- the estimate: an upper bound of the rows a copy reads, from per-pool MIN/MAX seeks ---------------------------------
export const ESTIMATE_SQL = 'SELECT COUNT(*), '
  + 'SUM((SELECT MAX(hour) FROM pool_hour WHERE pool_key = p.pool_key) - (SELECT MIN(hour) FROM pool_hour WHERE pool_key = p.pool_key) + 1), '
  + 'SUM(julianday((SELECT MAX(day_utc) FROM pool_day WHERE pool_id = p.pool_id)) - julianday((SELECT MIN(day_utc) FROM pool_day WHERE pool_id = p.pool_id)) + 1), '
  + '(SELECT COUNT(*) FROM meta), (SELECT COUNT(*) FROM schema_migrations) FROM pools AS p';
// The raw tables (migration 3): their pool-days by the same per-pool seeks (a pool the archive's pools table lacks is not seen: the
// read's own cap still holds), the prices' and the day blocks' rows counted (small tables).
const rawSpan = (t) => `SUM(COALESCE(julianday((SELECT MAX(day_utc) FROM ${t} WHERE chain = p.chain AND pool_id = p.pool_id)) - julianday((SELECT MIN(day_utc) FROM ${t} WHERE chain = p.chain AND pool_id = p.pool_id)) + 1, 0))`;
export const ESTIMATE_RAW_SQL = `SELECT ${['raw_exact_day', 'raw_tvl_day', 'raw_gt_day'].map(rawSpan).join(', ')}, (SELECT COUNT(*) FROM raw_price_day), (SELECT COUNT(*) FROM raw_day_block) FROM pools AS p`;
// The daily scores (migration 4): their pool-days by the same seeks.
export const ESTIMATE_SCORES_SQL = 'SELECT SUM(COALESCE(julianday((SELECT MAX(day_utc) FROM pool_score_day WHERE pool_key = p.pool_key)) - julianday((SELECT MIN(day_utc) FROM pool_score_day WHERE pool_key = p.pool_key)) + 1, 0)) FROM pools AS p';
export async function estimateRows(c, db, budget = readBudget(), { raw = false, scores = false } = {}) {
  const r = await c.raw(db, ESTIMATE_SQL);
  budget.take(r);
  const [pools, hours, days, meta, mig] = (r.rows[0] || []).map((x) => Math.max(0, Math.round(Number(x) || 0)));
  const more = async (on, sql) => {
    if (!on) return 0;
    const q = await c.raw(db, sql);
    budget.take(q);
    return (q.rows[0] || []).reduce((a, x) => a + Math.max(0, Math.round(Number(x) || 0)), 0);
  };
  const rawRows = await more(raw, ESTIMATE_RAW_SQL), scoreRows = await more(scores, ESTIMATE_SCORES_SQL);
  return { rows: (pools || 0) + (hours || 0) + (days || 0) + (meta || 0) + (mig || 0) + rawRows + scoreRows, pools, hours, days, raw: rawRows, scores: scoreRows };
}

export const SCHEMA_SQL = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND substr(name, 1, 7) <> 'sqlite_' "
  + "AND substr(name, 1, 4) <> '_cf_' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name";

// ---- the copy ---------------------------------------------------------------------------------------------------------
// Returns { archive, stats: { read, calls, estimate, ms } }; throws D1Error('cap') when the estimate or the read passes the cap.
export async function exportArchive(c, db, { name = DB_NAME, clock = Date.now, page = BACKUP.page, readCap = BACKUP.readCap } = {}) {
  const t0 = clock(), budget = readBudget(readCap);
  // the schema first (a few rows): which tables there are. A table a later migration adds (since) may be absent: a database before
  // that migration has none of them, and its copy holds the tables it has
  const sch = await c.raw(db, SCHEMA_SQL);
  budget.take(sch);
  const schema = sch.rows.map((r) => [r[0], r[1], r[2], r[3]].map((x) => (x == null ? null : String(x)))).filter((r) => !EPHEMERAL.includes(r[2]));
  const names = schema.filter((r) => r[0] === 'table').map((r) => r[1]);
  const unknown = names.filter((n) => !BY.has(n)).length, absent = TABLES.filter((t) => !names.includes(t.name) && !t.since).length;
  if (unknown || absent) throw new Error(`refusing: the database has ${unknown} table(s) the copy does not know and lacks ${absent} of the ${TABLES.filter((t) => !t.since).length} it holds`);
  const present = TABLES.filter((t) => names.includes(t.name));
  const est = await estimateRows(c, db, budget, { raw: present.some((t) => t.since === 3), scores: present.some((t) => t.since === 4) });
  if (est.rows + budget.read > readCap) { const e = new D1Error('cap'); e.estimate = est.rows; throw e; }
  const tables = [];
  for (const t of present) {
    const rows = [];
    const { cols, n } = await scanTable(c, db, t, { page, budget, onRows: (rs) => { for (const r of rs) rows.push(r); } });
    tables.push({ name: t.name, key: [...t.key], cols, n, sha256: tableSha(cols, rows), data: toColumns(cols, rows) });
  }
  const mig = tables.find((t) => t.name === 'schema_migrations');
  const vi = mig.cols.indexOf('version');
  const schemaVersion = mig.n && vi >= 0 ? Math.max(...mig.data[vi].map(Number)) : 0;
  const t1 = clock();
  return { archive: { v: 1, kind: KIND, db: name, t: t0, t1, schemaVersion, read: budget.read, schema, tables }, stats: { read: budget.read, calls: budget.calls, estimate: est.rows, ms: t1 - t0 } };
}

export const sealArchive = (archive, key) => seal(archive, key, { t: archive.t });
// The first key that opens it (the lock's keys for the folder, lib/keyring.mjs ringOf openers), parsed; or a refusal.
export function openArchive(env, keys) {
  if (!isEnvelope(env)) throw new Error('refusing: the archive copy is not a sealed envelope');
  for (const k of keys) { let text = null; try { text = open(env, k); } catch { text = null; } if (text != null) return JSON.parse(text); }
  throw new Error('refusing: the archive copy does not open with the lock');
}

// Its shape, and every table's count and checksum recomputed from its rows. Problems are words and counts only.
export function checkArchive(x) {
  const problems = [], tables = [];
  if (!isObj(x) || x.v !== 1 || x.kind !== KIND || !isNum(x.t) || !isNum(x.t1) || x.t1 < x.t || !Array.isArray(x.schema) || !Array.isArray(x.tables)) return { ok: false, problems: ['not an archive copy'], tables };
  for (const t of TABLES) {
    const got = x.tables.filter((y) => y?.name === t.name);
    // a table a later migration added is absent from the copy of a database that did not have it yet (its own schema says so)
    if (!got.length && t.since && !x.schema.some((s) => Array.isArray(s) && s[0] === 'table' && s[1] === t.name)) continue;
    if (got.length !== 1) { problems.push(`${t.name}: ${got.length ? 'twice' : 'missing'}`); continue; }
    const y = got[0], p = [];
    if (JSON.stringify(y.key) !== JSON.stringify(t.key)) p.push('key');
    if (!Number.isInteger(y.n) || y.n < 0 || !Array.isArray(y.cols) || !y.cols.every((s) => typeof s === 'string') || !Array.isArray(y.data) || y.data.length !== y.cols.length || !y.data.every((col) => Array.isArray(col) && col.length === y.n)) p.push('shape');
    if (!p.length && y.n && !t.key.every((k) => y.cols.includes(k))) p.push('key columns');
    let sha = null;
    if (!p.length) { sha = tableSha(y.cols, rowsOf(y)); if (sha !== y.sha256) p.push('checksum'); }
    if (!x.schema.some((s) => Array.isArray(s) && s[0] === 'table' && s[1] === t.name && typeof s[3] === 'string')) p.push('schema');
    tables.push({ name: t.name, n: Number.isInteger(y.n) ? y.n : null, sha256: sha, ok: !p.length });
    for (const w of p) problems.push(`${t.name}: ${w}`);
  }
  if (x.tables.some((y) => !BY.has(y?.name))) problems.push('other tables');
  return { ok: problems.length === 0, problems, tables };
}

// ---- the copy against the live database (read-only) ----------------------------------------------------------------------
// Each table read again in key order and compared row by row with the copy:
//   same          the row is the copy's, byte for byte (their checksums, each side's own, must agree)
//   new since     not in the copy, written after it started (BACKUP.sinceS of slack); meta: a day counter of the copy's day or later
//   revised since its revisions counter moved up since (the archive's rule: a better source, or a null that gained a value)
//   filled since  pools: only columns that were null in the copy hold a value now
//   bookkeeping   meta: the sweep's place and the day's write counters move every pass; schema_migrations: the same version
//                 applied at another time (a database the restore created: d1 setup applied the schema)
//   missing       in the copy, not in the database (the archive never deletes a row): FAIL
//   absent        in the database, written before the copy, not in it: FAIL
//   differ        anything else: FAIL
export async function compareLive(c, db, archive, { page = BACKUP.page, readCap = BACKUP.readCap, sinceS = BACKUP.sinceS } = {}) {
  const budget = readBudget(readCap), out = [], startS = Math.floor(archive.t / 1000) - sinceS, copyDay = dayOf(archive.t);
  for (const t of TABLES) {
    const y = archive.tables.find((z) => z.name === t.name);
    // a table the copy's database did not have yet (a later migration's): nothing of it to compare, so nothing can differ
    if (!y && t.since) { out.push({ name: t.name, copy: 0, live: null, same: 0, newSince: 0, revisedSince: 0, filledSince: 0, bookkeeping: 0, missing: 0, absent: 0, differ: 0, shaSame: true, countsMatch: true, ok: true, notInCopy: true }); continue; }
    const rows = rowsOf(y);
    const kiC = t.key.map((k) => y.cols.indexOf(k)), keyOf = (row, ki) => JSON.stringify(ki.map((i) => row[i]));
    const at = new Map(rows.map((r, i) => [keyOf(r, kiC), i]));
    const seen = new Uint8Array(rows.length), same = new Uint8Array(rows.length);
    const r = { name: t.name, copy: rows.length, live: 0, same: 0, newSince: 0, revisedSince: 0, filledSince: 0, bookkeeping: 0, missing: 0, absent: 0, differ: 0, shaSame: false };
    const liveHash = crypto.createHash('sha256');
    let first = true;
    await scanTable(c, db, t, { page, budget, onRows: (rs, cols) => {
      if (rows.length && cols.join('\u0001') !== y.cols.join('\u0001')) throw new Error('refusing: a table\'s columns are not the copy\'s');
      const ki = t.key.map((k) => cols.indexOf(k)), wi = t.at ? cols.indexOf(t.at) : -1, ri = cols.indexOf('revisions');
      for (const row of rs) {
        r.live++;
        const i = at.get(keyOf(row, ki));
        if (i === undefined) {
          const k0 = String(row[ki[0]]);
          if (wi >= 0 ? Number(row[wi]) >= startS : t.name === 'meta' && (k0 === 'sweep' || k0 === 'swept' || k0 === 'rsweep' || (counterDay(k0) != null && counterDay(k0) >= copyDay))) r.newSince++;
          else r.absent++;
          continue;
        }
        seen[i] = 1;
        const a = rows[i];
        if (rowLine(row) === rowLine(a)) {
          same[i] = 1; r.same++;
          if (first) { liveHash.update(JSON.stringify(cols) + '\n'); first = false; }
          liveHash.update(rowLine(row) + '\n');
        } else if (ri >= 0 && Number(row[ri]) > Number(a[ri])) r.revisedSince++;
        else if (t.name === 'pools' && row.every((v, j) => v === a[j] || a[j] === null)) r.filledSince++;
        else if (t.name === 'meta' && isBookkeeping(String(a[ki[0]]))) r.bookkeeping++;
        else if (t.name === 'schema_migrations' && row.length === a.length && row.every((v, j) => v === a[j] || j === wi)) r.bookkeeping++;
        else r.differ++;
      }
    } });
    for (let i = 0; i < rows.length; i++) if (!seen[i]) r.missing++;
    const copyHash = crypto.createHash('sha256');
    let any = false;
    for (let i = 0; i < rows.length; i++) if (same[i]) { if (!any) { copyHash.update(JSON.stringify(y.cols) + '\n'); any = true; } copyHash.update(rowLine(rows[i]) + '\n'); }
    r.shaSame = copyHash.digest('hex') === liveHash.digest('hex');
    r.countsMatch = r.copy === r.live - r.newSince - r.absent + r.missing && r.missing === 0 && r.absent === 0;
    r.ok = r.missing === 0 && r.absent === 0 && r.differ === 0 && r.shaSame;
    out.push(r);
  }
  return { tables: out, ok: out.every((x) => x.ok), read: budget.read, calls: budget.calls };
}

// ---- the restore: only the rows the database lacks (never automatic: scripts/d1.mjs restore) ------------------------------
// The database must hold the copy's schema version (d1 setup applies db/schema.sql) or a later one this code knows: migrations only
// ever add (a table, a column that may be null), so an older copy's rows fit as they are (25 Dec 2026; before, every copy made before
// a migration was refused by the very database it was made from). And every pool both hold must have the same pool_key (pool_hour and
// pool_score_day rows point at it). Otherwise nothing is written. apply false: the plan only. budget: rows D1 may write now.
export async function restoreArchive(c, db, archive, { apply = false, budget = LIMITS.daily - LIMITS.reserve, now = Date.now(), page = BACKUP.page, readCap = BACKUP.readCap } = {}) {
  const reads = readBudget(readCap), today = dayOf(now);
  const sv = await c.raw(db, 'SELECT MAX(version) FROM schema_migrations');
  reads.take(sv);
  const have = Number(sv.rows[0]?.[0]) || 0;
  const known = parseMigrations(fs.readFileSync(SCHEMA_FILE, 'utf8')).at(-1)?.version ?? 0;
  if (have < archive.schemaVersion || (have > archive.schemaVersion && have > known)) throw new Error(`refusing: the database's schema version (${have}) is not the copy's (${archive.schemaVersion}); run d1 setup first, nothing written`);
  const plan = [];
  let conflicts = 0;
  for (const name of RESTORE_ORDER) {
    const t = BY.get(name), y = archive.tables.find((z) => z.name === name);
    if (!y && t.since) continue; // a copy from before that table's migration: nothing of it to restore
    const rows = rowsOf(y);
    const kiC = t.key.map((k) => y.cols.indexOf(k));
    const what = name === 'pools' ? 'pool_key, pool_id' : t.key.join(', ');
    const keys = new Set(), poolIds = new Map();
    await scanTable(c, db, t, { page, budget: reads, what, onRows: (rs) => { for (const r of rs) { keys.add(JSON.stringify(r.slice(0, t.key.length))); if (name === 'pools') poolIds.set(r[1], r[0]); } } });
    if (name === 'pools') {
      const byKey = new Map([...poolIds].map(([id, k]) => [k, id])), ki = y.cols.indexOf('pool_key'), ii = y.cols.indexOf('pool_id');
      for (const r of rows) if ((poolIds.has(r[ii]) && poolIds.get(r[ii]) !== r[ki]) || (byKey.has(r[ki]) && byKey.get(r[ki]) !== r[ii])) conflicts++;
    }
    const missing = rows.filter((r) => !keys.has(JSON.stringify(kiC.map((i) => r[i]))));
    plan.push({ name, cols: y.cols, copy: rows.length, target: keys.size, missing });
  }
  if (conflicts) throw new Error(`refusing: ${conflicts} pool(s) have another pool_key in the database than in the copy; restore into a new database instead, nothing written`);
  const out = { tables: plan.map((p) => ({ name: p.name, copy: p.copy, target: p.target, missing: p.missing.length, written: 0 })), written: 0, cut: null, read: reads.read, applied: !!apply };
  if (!apply) return out;
  let left = budget;
  for (const [i, p] of plan.entries()) {
    if (!p.missing.length || out.cut) continue;
    const head = `INSERT INTO ${p.name} (${p.cols.join(', ')}) VALUES `;
    for (const s of statements(p.missing.map((r) => `(${r.map(valLit).join(',')})`), head, ' ON CONFLICT DO NOTHING')) {
      if (s.rows > left) { out.cut = 'budget'; break; }
      const res = await c.query(db, s.sql);
      const w = isNum(res?.meta?.rows_written) ? res.meta.rows_written : isNum(res?.meta?.changes) ? res.meta.changes : 0;
      left -= w; out.written += w; out.tables[i].written += w;
    }
  }
  if (out.written > 0) {
    await c.query(db, `INSERT INTO meta (k, v, n) VALUES ('w:${today}', NULL, ${out.written}) ON CONFLICT (k) DO UPDATE SET n = COALESCE(meta.n, 0) + excluded.n`);
  }
  return out;
}
