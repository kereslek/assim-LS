// The D1 archive's jobs (.github/workflows/d1.yml, lib/d1.mjs, docs/DATA.md "D1 archive"):
//   node scripts/d1.mjs check    does the token work; does the database assim-ls-archive exist (yes/no)
//   node scripts/d1.mjs setup    create assim-ls-archive if missing; apply db/schema.sql's migrations not applied yet
//   node scripts/d1.mjs import   the sweep over the restored history.json (publish-data --restore first): every pool's days
//                                and settled hours D1 lacks or holds from a worse source, within the day's write budget
//   node scripts/d1.mjs import-check  the same sweep, read-only: how many day rows it would write now, and why (new, a better
//                                source, a better close, a null filled)
//   node scripts/d1.mjs revalue-check, revalue
//                                the days of pools that left history.json and were frozen at a neighbour day's close (lib/d1revalue.mjs),
//                                worked out again from D1's own raw tables: counted, or written (only on the owner's yes)
//   node scripts/d1.mjs verify   row counts and date ranges per table; N random pool-days of history.json against D1, and whether the
//                                days still waiting for a sweep are only waiting (lib/d1.mjs waitingOf); the daily
//                                scores (lib/d1score.mjs, migration 4): each row's scan in its own day, and the rows of the newest
//                                live.json's scan against that file
//   node scripts/d1.mjs audit    the history's sanity gates (lib/sanity.mjs) on the archive: how many rows hold a figure the
//                                gates refuse (above $50B, fees above 10× the TVL, and with the restored history.json the
//                                days it refused a figure on: a pool price off market, the counters far above the volume); read-only
//   node scripts/d1.mjs fix      the same, nulling those fields (figure, source, rank) within the day's write budget; run
//                                only on the owner's yes, after a pass of the gated scanner rewrote history.json
//   node scripts/d1.mjs raw-backfill [--cache <the loop's out/cache>]
//                                the raw scraped facts (lib/d1raw.mjs, migration 3) the restored snapshots.json (sx, tv, gt, the
//                                day blocks) and the cache folder's price histories hold, into D1: every step of the raw sweep,
//                                only what D1 lacks or holds at a lower rank, within the day's raw write budget (30,000 rows);
//                                idempotent and resumable (run it again; the next UTC day for the budget). Then D1's rows per table.
//                                A cached pool the newest live.json no longer lists takes its chain and tokens from D1's pools table
//   node scripts/d1.mjs score-check [--day YYYY-MM-DD] [--ahead 7]
//                                were a past day's shown APRs and scores right: that day's rows of pool_score_day against the fees ÷
//                                TVL the archive holds for the days after it (default: 9 days ago, whose 7 days are settled and
//                                swept); read-only; medians, shares and a rank correlation over all pools, never a pool
// The archive's sealed copy (lib/d1backup.mjs, docs/RESTORE.md "The D1 archive"):
//   node scripts/d1.mjs backup --out <staged backup folder> [--lock lock]
//                                every table (schema and rows) read in key order within the read cap, sealed with the lock
//                                under the folder's keys.json (its owner slot: the private key) into <folder>/d1/archive.json,
//                                opened and checked again before it is written (backup.yml); read-only on D1
//   node scripts/d1.mjs restore-check --backup <dated folder> [--offline] [--max-age-d N] [--db assim-ls-archive] [--lock lock]
//                                opens the folder's copy, recomputes every table's rows and checksum; without --offline also
//                                reads the database again and compares row by row (lib/d1backup.mjs compareLive); read-only
//   node scripts/d1.mjs restore --backup <dated folder> [--db assim-ls-archive] [--apply --confirm "RESTORE D1 <stamp> INTO <db>"]
//                                writes only the rows the database lacks (never overwrites), within the day's write budget;
//                                a dry run unless --apply with the exact confirmation; creates an assim-ls* database first if
//                                missing (with --apply). Never automatic: only on the owner's yes (d1.yml dispatch)
// Needs CF_ACCOUNT_ID and CF_API_TOKEN (not for restore-check --offline), and LOCK_PASSPHRASE for import, verify, audit, fix and
// the archive's copy. Prints yes/no, counts, dates, sizes and category words only: never the account, the token, the database
// id, a pool, an amount or an API message.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DB_NAME, DAY, HOUR, LIMITS, D1Error, archivePools, compareDays, compareLines, dayOf, dayRows, passFigs, makeClient, migrate, rankOf, RANK, sqlStr, sync, sanityFix, sanityLines, waitingOf } from '../lib/d1.mjs';
import { revalue, revalueLines } from '../lib/d1revalue.mjs';
import { pricePath } from '../lib/d1writes.mjs';
import { RAW, RAW_TABLES, KINDS, makeRawSession } from '../lib/d1raw.mjs';
import { SCORE_SCHEMA, SCORE_TABLE, accuracy, accuracyLines, accuracySql, verifyScores } from '../lib/d1score.mjs';
import { BACKUP, D1_DIR, D1_FILE, checkArchive, compareLive, exportArchive, openArchive, restoreArchive, sealArchive } from '../lib/d1backup.mjs';
import { isEnvelope, passphraseFrom, readLock } from '../lib/lock.mjs';
import { openVault, readKeysFile, ringOf } from '../lib/keyring.mjs';
import { stampTime } from './backup.mjs';
import { CHAINS } from '../lib/chains.mjs';

const fmt = (n) => Number(n).toLocaleString('en-US');
const hourText = (h) => (h == null ? '—' : new Date(Number(h) * HOUR).toISOString().slice(0, 13) + ':00Z');

// The restored market files (out/data, scripts/publish-data.mjs --restore), opened inside Actions only.
async function market() {
  const { openLock } = await import('../lib/lock.mjs');
  const { openStore } = await import('../lib/store.mjs');
  const { loadConfig } = await import('../lib/config.mjs');
  const { keys } = openLock();
  const store = openStore({ keys });
  const { unpackGt } = await import('../lib/feehist.mjs');
  const h = store.get('history.json'), l = store.get('live.json');
  if (!h?.pools) throw new D1Error('nohistory');
  let gt = null;
  try { gt = unpackGt(store.get('snapshots.json')?.gt); } catch { gt = null; } // the candle cache: how each day was valued
  return { history: h.pools, live: l?.pools || [], exclude: loadConfig({ keys }).config.leakSensitive || [], gt, t: h.t, liveT: l?.t ?? null };
}

// The raw facts' sources for the backfill: the restored snapshots.json's caches (sx, tv, gt), live.json's pools (chain and tokens:
// a pool not among them is left for a pass that knows it), the sealed config's leak-sensitive strings, and the cache folder's
// price histories (the loop's out/cache, restored from GitHub's actions cache by d1.yml). Opened inside Actions only.
async function rawSources({ cacheDir = null, now = Date.now() } = {}) {
  const { openLock } = await import('../lib/lock.mjs');
  const { openStore } = await import('../lib/store.mjs');
  const { loadConfig } = await import('../lib/config.mjs');
  const { unpackGt } = await import('../lib/feehist.mjs');
  const { unpackSx } = await import('../lib/exactfees.mjs');
  const { unpackTv } = await import('../lib/tvlhist.mjs');
  const { makeHistoryCache, makeHourlyCache } = await import('../lib/history.mjs');
  const { keys } = openLock();
  const store = openStore({ keys });
  const o = store.get('snapshots.json'), l = store.get('live.json');
  if (!o) throw new D1Error('nosnapshots');
  const has = (f) => !!cacheDir && fs.existsSync(path.join(cacheDir, f));
  const daily = has('history.json') ? makeHistoryCache(path.join(cacheDir, 'history.json'), { now }).entries() : {};
  const hourly = has('history-1h.json') ? makeHourlyCache(path.join(cacheDir, 'history-1h.json'), { now }).entries() : {};
  const pools = (l?.pools || []).map((p) => ({ id: p.id, chain: p.chain, t0: p.t0?.addr ?? null, t1: p.t1?.addr ?? null }));
  return { sx: unpackSx(o.sx), tv: unpackTv(o.tv), gt: unpackGt(o.gt), daily, hourly, pools, exclude: loadConfig({ keys }).config.leakSensitive || [], cache: { daily: has('history.json'), hourly: has('history-1h.json') } };
}

// The cross-check's whole pools (lib/d1.mjs compareDays): every day row D1 and the history hold of these pools (read-only, 25 pools a
// query), and expect(pool, sync) = token1's market USD at that sync ÷ in the history's own scan (D1's raw_price_day, only the syncs'
// days; live.json's price of that scan), the ratio every figure at a pass's prices follows (lib/feehist.mjs exactValue); null where
// either is not known.
const DAY_FIELDS = 'pool_id, day_utc, fees_usd, fees_src, volume_usd, volume_src, tvl_usd, tvl_src, price, valued, written_at, revised_at, revisions';
export async function wholePools(c, db, pools, m) {
  const whole = new Map(), usd = new Map((m.live || []).map((p) => [String(p.id).toLowerCase(), p.t1?.usd])), paths = new Map(), days = new Set(), low = (a) => String(a || '').toLowerCase();
  const weth = Object.fromEntries(Object.values(CHAINS).map((x) => [x.id, low(x.c.quotes.find((q) => q.symbol === 'WETH')?.address)])), tokenOf = (p) => (/^0x0{40}$/.test(p.meta.token1 || '') ? weth[p.meta.chain] : p.meta.token1);
  for (let i = 0; i < pools.length; i += 25) {
    const part = pools.slice(i, i + 25), got = new Map(), rows = (await c.raw(db, `SELECT ${DAY_FIELDS} FROM pool_day WHERE pool_id IN (${part.map((p) => sqlStr(p.id, 66)).join(', ')})`)).rows;
    for (const x of rows) { got.set(`${x[0]}|${x[1]}`, x); for (const t of [x[10], x[11]]) if (Number(t) > 0) days.add(dayOf(Number(t) * 1000)); }
    for (const p of part) whole.set(p.id, { rows: dayRows(p.id, p.hp, p.rate, p.valuedAt, p.dyn), got });
  }
  for (const chain of new Set(pools.map((p) => p.meta.chain).filter(Boolean))) {
    const tokens = [...new Set(pools.filter((p) => p.meta.chain === chain).map(tokenOf).filter(Boolean))], by = new Map();
    for (let i = 0; i < tokens.length && days.size; i += 25) {
      for (const [token, day_utc, res, pts] of (await c.raw(db, `SELECT token, day_utc, res, pts FROM raw_price_day WHERE chain = ${sqlStr(chain, 24)} AND token IN (${tokens.slice(i, i + 25).map((t) => sqlStr(t, 66)).join(', ')}) AND day_utc IN (${[...days].sort().map((d) => sqlStr(d)).join(', ')})`)).rows) by.set(token, [...(by.get(token) || []), { day_utc, res, pts }]);
    }
    for (const [t, l] of by) paths.set(`${chain}|${t}`, pricePath(l));
  }
  const path = new Map(pools.map((p) => [p.id, paths.get(`${p.meta.chain}|${tokenOf(p)}`) ?? null]));
  return { whole, expect: (id, t) => { const then = path.get(id)?.(t), at = usd.get(id); return then > 0 && at > 0 ? then / at : null; } };
}

async function dbOf(c, say) {
  const db = await c.findDb(DB_NAME);
  say(`database ${DB_NAME} exists: ${db ? 'yes' : 'no'}`);
  return db;
}

// ---- the archive's sealed copy -------------------------------------------------------------------------------------
const kb = (bytes) => Math.round(bytes / 1024);
export const DB_NAME_RE = /^assim-ls[a-z0-9-]{0,40}$/;   // only ever an assim-ls* database
export const restoreConfirm = (stamp, db) => `RESTORE D1 ${stamp} INTO ${db}`;
// The keys for a dated folder: its own keys.json (the day's owner slots), opened with the passphrase; else the lock's own check.
// A wrong passphrase throws here, before anything is read or written.
export function folderRing(folder, { lockDir = 'lock', env = process.env } = {}) {
  const kf = readKeysFile(folder);
  return ringOf(openVault(readLock(lockDir), passphraseFrom(env), kf), kf);
}
const archivePath = (folder) => path.join(folder, D1_DIR, D1_FILE);
const tableLine = (tables) => tables.map((t) => `${t.name} ${fmt(t.n)}`).join(', ');
// Opens a folder's copy and checks it without D1: { archive, check, stamp, at, ok, lines }
export function openFolderCopy(folder, { lockDir = 'lock', env = process.env, now = Date.now(), maxAgeD = null } = {}) {
  const file = archivePath(folder ?? '');
  if (!folder || !fs.existsSync(file)) return { ok: false, lines: ['archive copy in the folder: no'] };
  const ring = folderRing(folder, { lockDir, env });
  let envl = null;
  try { envl = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { envl = null; }
  if (!isEnvelope(envl)) return { ok: false, lines: ['archive copy: not a sealed envelope: FAIL'] };
  const archive = openArchive(envl, ring.openers(D1_FILE));
  const check = checkArchive(archive);
  const stamp = path.basename(path.resolve(folder)), at = stampTime(stamp);
  const lines = [`archive copy: ${kb(fs.statSync(file).size).toLocaleString('en-US')} KB sealed; opens with the lock: yes; read ${new Date(archive.t).toISOString().slice(0, 16)}Z, schema version ${archive.schemaVersion}`];
  for (const t of check.tables) lines.push(`${t.name}: ${fmt(t.n ?? 0)} rows; checksum recomputed from the rows: ${t.ok ? 'match' : 'FAIL'}`);
  if (check.problems.length) lines.push(`problems: ${check.problems.length} (${check.problems.join('; ')})`);
  const checks = [['every table there, its rows and checksum as recorded', check.ok], ['the sealed time is the copy\'s own', envl.t === archive.t]];
  if (at != null) checks.push(['read within 30 min after the backup\'s stamp', archive.t >= at - 60e3 && archive.t <= at + 30 * 60e3]);
  if (maxAgeD != null) checks.push([`the copy is at most ${maxAgeD} days old`, archive.t <= now + 10 * 60e3 && now - archive.t <= maxAgeD * DAY]);
  for (const [n, ok] of checks) lines.push(`${n}: ${ok ? 'pass' : 'FAIL'}`);
  return { ok: checks.every(([, ok]) => ok), archive, check, stamp, at, lines, ageD: Math.round((now - archive.t) / DAY * 10) / 10 };
}
async function dbNamed(c, name, say) {
  const db = await c.findDb(name);
  say(`database ${name} exists: ${db ? 'yes' : 'no'}`);
  return db;
}

export async function run(mode, { env = process.env, say = (s) => console.log(`d1 ${mode}: ${s}`), fetchImpl, load = market, sample = Number(env.D1_SAMPLE) > 0 ? Math.min(2000, Number(env.D1_SAMPLE)) : 1000, now = Date.now(), args = {}, clock = Date.now } = {}) {
  const lockDir = args.lock || 'lock';
  if (mode === 'restore-check' && args.offline) {
    const r = openFolderCopy(args.backup, { lockDir, env, now, maxAgeD: args.maxAgeD ?? null });
    for (const l of r.lines) say(l);
    say(`offline (no D1 reads): ${r.ok ? 'PASS' : 'FAIL'}`);
    return r.ok ? 0 : 1;
  }
  if ((mode === 'restore-check' || mode === 'restore') && !DB_NAME_RE.test(args.db || DB_NAME)) { say('database name: not an assim-ls* name'); return 1; }
  const c = makeClient({ accountId: env.CF_ACCOUNT_ID, token: env.CF_API_TOKEN, ...(fetchImpl ? { fetchImpl } : {}) });
  if (mode === 'backup') {
    const out = args.out;
    if (!out || !fs.existsSync(path.join(out, 'lock', 'lock.json'))) { say('staged backup folder: missing'); return 1; }
    const dest = archivePath(out);
    if (fs.existsSync(path.join(out, D1_DIR))) { say('refusing: the folder holds an archive copy already; nothing written'); return 1; }
    const ring = folderRing(out, { lockDir, env });   // a wrong passphrase stops here: nothing read, nothing written
    const db = await dbOf(c, say);
    if (!db) return 1;
    let x;
    try { x = await exportArchive(c, db, { clock }); } catch (e) {
      if (e instanceof D1Error && e.category === 'cap') {
        say(`${e.estimate != null ? `about ${fmt(e.estimate)} rows to read: ` : 'the read reached '}over the copy's cap of ${fmt(BACKUP.readCap)} rows read (30% of the free plan's ${fmt(BACKUP.freeReads)} a day); nothing written (the owner's call: docs/RESTORE.md "The D1 archive")`);
        return 1;
      }
      throw e;
    }
    const a = x.archive;
    say(`schema version ${a.schemaVersion}; ${a.tables.length} tables: ${tableLine(a.tables)} rows`);
    say(`rows read ${fmt(x.stats.read)} (D1's count; estimate ${fmt(x.stats.estimate)}; cap ${fmt(BACKUP.readCap)} of the free plan's ${fmt(BACKUP.freeReads)} a day), ${x.stats.calls} requests, ${Math.round(x.stats.ms / 1000)} s`);
    const text = JSON.stringify(sealArchive(a, ring.keyFor(D1_FILE)));
    const size = kb(Buffer.byteLength(text));
    if (size > BACKUP.maxKB) { say(`sealed copy ${fmt(size)} KB: over the ${fmt(BACKUP.maxKB)} KB cap; nothing written`); return 1; }
    // opened and checked again before it is written: the lock's keys open it, every table's rows and checksum are the read's
    const back = checkArchive(openArchive(JSON.parse(text), ring.openers(D1_FILE)));
    const same = back.ok && a.tables.every((t, i) => back.tables[i]?.name === t.name && back.tables[i].n === t.n && back.tables[i].sha256 === t.sha256);
    if (!same) { say(`sealed copy read back: FAIL (${back.problems.length} problems); nothing written`); return 1; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text, { flag: 'wx' });
    if (fs.readFileSync(dest, 'utf8') !== text) { fs.rmSync(path.join(out, D1_DIR), { recursive: true, force: true }); say('written copy reads back: FAIL; removed'); return 1; }
    say(`sealed copy: ${fmt(size)} KB; opens with the lock and reads back (rows and checksums of ${back.tables.length} of ${a.tables.length} tables): pass`);
    return 0;
  }
  if (mode === 'restore-check') {
    const r = openFolderCopy(args.backup, { lockDir, env, now, maxAgeD: args.maxAgeD ?? null });
    for (const l of r.lines) say(l);
    if (!r.archive) { say('FAIL'); return 1; }
    const name = args.db || DB_NAME, db = await dbNamed(c, name, say);
    if (!db) { say('FAIL'); return 1; }
    let cmp;
    try { cmp = await compareLive(c, db, r.archive); } catch (e) {
      if (e instanceof D1Error && e.category === 'cap') { say(`the read reached the cap of ${fmt(BACKUP.readCap)} rows read; nothing compared: FAIL`); return 1; }
      throw e;
    }
    for (const t of cmp.tables) {
      say(`${t.name}: copy ${fmt(t.copy)}, live ${fmt(t.live)} rows: ${fmt(t.same)} the same, ${fmt(t.newSince)} new since the copy, ${fmt(t.revisedSince)} revised since, `
        + `${fmt(t.filledSince)} filled since, ${fmt(t.bookkeeping)} bookkeeping moved; missing from live ${fmt(t.missing)}, absent from the copy ${fmt(t.absent)}, differ ${fmt(t.differ)}; `
        + `counts match (copy = live − new since): ${t.countsMatch ? 'yes' : 'no'}; checksum of the rows the same, copy = live: ${t.shaSame ? 'yes' : 'no'}: ${t.ok ? 'pass' : 'FAIL'}`);
    }
    say(`rows read ${fmt(cmp.read)} (D1's count), ${cmp.calls} requests; nothing written`);
    const ok = r.ok && cmp.ok;
    say(`restore check: ${cmp.tables.filter((t) => t.ok).length} of ${cmp.tables.length} tables pass; ${ok ? 'PASS' : 'FAIL'}`);
    return ok ? 0 : 1;
  }
  if (mode === 'restore') {
    const r = openFolderCopy(args.backup, { lockDir, env, now });
    for (const l of r.lines) say(l);
    if (!r.ok) { say('the copy failed its checks: nothing restored'); return 1; }
    const name = args.db || DB_NAME, want = restoreConfirm(r.stamp, name);
    const apply = !!args.apply;
    if (apply && args.confirm !== want) { say('refusing: the confirmation does not match; nothing restored'); return 1; }
    let db = await dbNamed(c, name, say);
    if (!db) {
      if (!apply) { say(`dry run: would create ${name}, apply db/schema.sql, then write every row of the copy; written: nothing`); return 0; }
      db = await c.createDb(name);
      const m = await migrate(c, db);
      say(`database ${name}: created; schema version ${m.version}`);
    }
    // the write budget is the account's: what this database and the archive counted today both come off it
    const today = dayOf(now), wq = `SELECT n FROM meta WHERE k = ${sqlStr('w:' + today)}`;
    let written = Number((await c.raw(db, wq)).rows[0]?.[0]) || 0;
    if (name !== DB_NAME) { const main = await c.findDb(DB_NAME); if (main) written += Number((await c.raw(main, wq)).rows[0]?.[0]) || 0; }
    const budget = Math.max(0, LIMITS.daily - LIMITS.reserve - written);
    const res = await restoreArchive(c, db, r.archive, { apply, budget, now });
    for (const t of res.tables) say(`${t.name}: copy ${fmt(t.copy)}, database ${fmt(t.target)} rows; it lacks ${fmt(t.missing)}${apply ? `; written ${fmt(t.written)}` : ''}`);
    const need = res.tables.reduce((n, t) => n + t.missing, 0);
    if (!apply) {
      say(need ? `dry run: would write ${fmt(need)} rows, ${fmt(budget)} of them today (the day's write budget left), in about ${Math.ceil(need / Math.max(1, LIMITS.daily - LIMITS.reserve))} day(s) at the free plan's; written: nothing (to restore: confirm "${want}")`
        : 'dry run: would write 0 rows (the database lacks none of the copy\'s); written: nothing');
      return 0;
    }
    say(`written ${fmt(res.written)} rows${res.cut ? `; stopped by the day's write budget: run restore again after 00:00 UTC, it resumes` : need === res.written ? '; complete' : ''}; rows read ${fmt(res.read)}`);
    return 0;
  }
  if (mode === 'check') {
    const ok = await c.verify();
    say(`token works: ${ok ? 'yes' : 'no'}`);
    if (!ok) return 1;
    const db = await dbOf(c, say);
    if (db) {
      let v = null;
      try { v = (await c.raw(db, 'SELECT MAX(version) FROM schema_migrations')).rows[0]?.[0] ?? null; } catch { v = null; }
      say(`schema version: ${v ?? 'none yet'}`);
      // the scans' clock (worker/api.mjs scheduled): when the Worker's cron last looked, what came of it, its last start
      try {
        const [at, word, started] = (await c.raw(db, "SELECT cron_ms, cron_word, dispatched_ms FROM lease WHERE name = 'loop'")).rows[0] || [], ago = (t) => (Number(t) > 0 ? `${Math.round((now - Number(t)) / 60e3)} min ago` : 'never');
        say(`the Worker's clock last looked ${ago(at)}, outcome: ${/^[a-z ]{1,16}$/.test(String(word)) ? word : 'none'}; last claimed a start ${ago(started)}`);
      } catch { say("the Worker's clock: unread"); }
    }
    return 0;
  }
  if (mode === 'setup') {
    let db = await c.findDb(DB_NAME);
    if (db) say(`database ${DB_NAME}: already there`);
    else { db = await c.createDb(DB_NAME); say(`database ${DB_NAME}: created`); }
    const m = await migrate(c, db);
    say(`schema: ${m.applied} migration${m.applied === 1 ? '' : 's'} applied now, version ${m.version} of ${m.known} known`);
    const want = ['pools', 'pool_day', 'pool_hour', 'meta', 'schema_migrations', ...KINDS.map((k) => RAW_TABLES[k].name), SCORE_TABLE];
    const t = (await c.raw(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${want.map((n) => `'${n}'`).join(', ')})`)).rows.length;
    say(`tables present: ${t} of ${want.length}`);
    return t === want.length ? 0 : 1;
  }
  if (mode === 'import') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    const m = await load();
    const t0 = Date.now();
    const r = await sync(c, db, { ...m, now, sweep: true, fromGroup: 0, deadline: t0 + 25 * 60e3 });
    say(`${fmt(r.pools)} pools; written: ${fmt(r.poolRows)} pool rows, ${fmt(r.days)} day rows, ${fmt(r.hours)} hour rows (sent ${fmt(r.daysSent)} day and ${fmt(r.hoursSent)} hour rows D1 lacked or held from a worse source)`);
    say(`groups done ${r.groupsDone} of ${r.groups}${r.cut ? `; stopped by the ${r.cut} cap: run import again${r.cut === 'budget' ? ' after 00:00 UTC (the day\'s write budget)' : ''}, it resumes` : '; complete'}; ${Math.round((Date.now() - t0) / 1000)} s, ${c.stats.calls} calls`);
    return 0;
  }
  if (mode === 'import-check') { // what the import (or the loop's next daily sweep) would write now: read-only
    const db = await dbOf(c, say);
    if (!db) return 1;
    const m = await load(), t0 = Date.now();
    const r = await sync(c, db, { ...m, now, sweep: true, fromGroup: 0, deadline: t0 + 25 * 60e3, dry: true });
    say(`${fmt(r.pools)} pools; a sweep would send ${fmt(r.daysSent)} day rows: ${fmt(r.why.fresh)} new, ${fmt(r.why.source)} from a better source, ${fmt(r.why.close)} valued at a better close (the day's settled one in place of a neighbour day's, or a pass's prices), ${fmt(r.why.filled)} a null filled; and ${fmt(r.hoursSent)} hour rows`);
    say(`groups read ${r.groupsDone} of ${r.groups}${r.cut ? `; stopped by the ${r.cut} cap` : ''}; the day's write budget left ${fmt(r.left)}; ${Math.round((Date.now() - t0) / 1000)} s; nothing written`);
    return 0;
  }
  if (mode === 'revalue-check' || mode === 'revalue') { // the days of pools that left the list, frozen at a neighbour day's close
    const db = await dbOf(c, say);
    if (!db) return 1;
    const m = await load(), write = mode === 'revalue';
    const r = await revalue(c, db, { held: new Set(Object.keys(m.history).map((x) => x.toLowerCase())), write, now });
    for (const l of revalueLines(r, { write })) say(l);
    return 0;
  }
  if (mode === 'verify') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    const q = (await c.raw(db, 'SELECT (SELECT COUNT(*) FROM pools), (SELECT COUNT(*) FROM pool_day), (SELECT MIN(day_utc) FROM pool_day), (SELECT MAX(day_utc) FROM pool_day), '
      + '(SELECT COUNT(*) FROM pool_hour), (SELECT MIN(hour) FROM pool_hour), (SELECT MAX(hour) FROM pool_hour), (SELECT COUNT(*) FROM pool_day WHERE revisions > 0), '
      + "(SELECT COUNT(*) FROM pool_day WHERE fees_rank = 3), (SELECT COUNT(*) FROM pool_day WHERE fees_rank = 2), (SELECT COUNT(*) FROM pool_day WHERE fees_rank = 1), (SELECT n FROM meta WHERE k = " + sqlStr('w:' + dayOf(now)) + ')')).rows[0] || [];
    const [pools, days, dMin, dMax, hours, hMin, hMax, revised, ds, dx, de, wToday] = q;
    say(`pools ${fmt(pools)}; pool_day ${fmt(days)} rows (${dMin ?? '—'} to ${dMax ?? '—'}; fees from swaps ${fmt(ds)}, counters ${fmt(dx)}, estimated ${fmt(de)}, unread ${fmt(days - ds - dx - de)}; revised ${fmt(revised)}); `
      + `pool_hour ${fmt(hours)} rows (${hourText(hMin)} to ${hourText(hMax)}); written today ${fmt(wToday ?? 0)} of the ${fmt(LIMITS.daily)} budget`);
    // the cross-check: random pool-days over 4 days old (a newer day's candle is often still to come), D1 against history.json
    // over the pools D1 holds days of (an import a budget cut leaves the rest to its next run; coverage says how far it is)
    const m = await load();
    const sc = await verifyScores(c, db, { live: m.liveT != null ? m.live : null, t: m.liveT, exclude: m.exclude });
    for (const l of sc.lines) say(l);
    const cutoff = Math.floor(now / DAY) * DAY - 4 * DAY;
    const held = new Map((await c.raw(db, 'SELECT pool_id, MIN(day_utc), MAX(day_utc) FROM pool_day GROUP BY pool_id')).rows.map((x) => [x[0], [x[1], x[2]]]));
    const sweptS = Number((await c.raw(db, "SELECT n FROM meta WHERE k = 'swept'")).rows[0]?.[0]) || null;
    const ps = archivePools(m.history, m.live, m.exclude, m.gt, m.t ?? now);
    say(`coverage: D1 holds days of ${fmt(ps.filter((p) => held.has(p.id)).length)} of the ${fmt(ps.length)} pools in history.json${ps.every((p) => held.has(p.id)) ? '' : ' (the import resumes with its next run or the loop\'s daily sweep)'}`);
    const cand = ps.filter((p) => held.has(p.id)).flatMap((p) => dayRows(p.id, p.hp, p.rate, p.valuedAt, p.dyn)).filter((r) => Date.parse(r.day_utc) < cutoff);
    for (let i = cand.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [cand[i], cand[j]] = [cand[j], cand[i]]; }
    const pick = cand.slice(0, sample), got = new Map();
    for (let i = 0; i < pick.length; i += 50) {
      const part = pick.slice(i, i + 50);
      const sql = `SELECT ${DAY_FIELDS} FROM pool_day WHERE `
        + part.map((r) => `(pool_id = ${sqlStr(r.pool_id, 66)} AND day_utc = ${sqlStr(r.day_utc)})`).join(' OR ');
      for (const x of (await c.raw(db, sql)).rows) got.set(`${x[0]}|${x[1]}`, x);
    }
    const closeOf = m.gt instanceof Map ? (id, t) => m.gt.get(id)?.days?.get(t)?.[1] ?? null : null;
    // the pools with a sampled day at a pass's prices that moved: every day of theirs, and their token1's market price at each sync
    const moved = new Set(pick.filter((r) => { const x = got.get(`${r.pool_id}|${r.day_utc}`); return x && passFigs(r, x).some((f) => f.q !== 1); }).map((r) => r.pool_id));
    const { whole, expect } = await wholePools(c, db, ps.filter((p) => moved.has(p.id)), m);
    const st = compareDays(pick, got, { now, closeOf, range: held, whole, expect });
    for (const l of compareLines(st)) say(l);
    const { match, revalued, behind, differ, missing } = st, wait = waitingOf(st, { sweptT: sweptS == null ? null : sweptS * 1000, histT: m.t ?? null });
    say(wait.line);
    say(`cross-check: ${pick.length} random pool-days of those pools (of ${fmt(cand.length)} over 4 days old): ${match} match, ${revalued} revalued consistently (D1 keeps the first figure at a pass's prices), `
      + `${behind} behind (a better source or the day's settled close since: the next sweep), ${differ} differ, ${missing} missing${m.gt ? '' : ' (no candle cache: every day counted as valued at a pass\'s prices)'}`);
    const ok = pick.length > 0 && differ === 0 && st.writes.bad === 0 && wait.ok && sc.ok;
    say(ok ? 'PASS' : 'FAIL');
    return ok ? 0 : 1;
  }
  if (mode === 'score-check') {
    const day = args.day || dayOf(now - 9 * DAY), ahead = args.ahead ?? 7;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !(Date.parse(day) < now - DAY)) { say('day: not a past UTC day (YYYY-MM-DD)'); return 1; }
    const db = await dbOf(c, say);
    if (!db) return 1;
    const v = Number((await c.raw(db, 'SELECT MAX(version) FROM schema_migrations')).rows[0]?.[0]) || 0;
    if (v < SCORE_SCHEMA) { say(`schema version ${v}: ${SCORE_TABLE} comes with migration ${SCORE_SCHEMA}; run d1 setup first`); return 1; }
    const got = await c.raw(db, accuracySql(day, ahead));
    if (!got.rows.length) { say(`${day}: no rows saved that day`); return 1; }
    for (const l of accuracyLines(accuracy(got.rows, { ahead }), day, ahead)) say(l);
    return 0;
  }
  if (mode === 'raw-backfill') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    const v = Number((await c.raw(db, 'SELECT MAX(version) FROM schema_migrations')).rows[0]?.[0]) || 0;
    if (v < 3) { say(`schema version ${v}: the raw tables come with migration 3; run d1 setup first; nothing written`); return 1; }
    const m = await (args.loadRaw || rawSources)({ cacheDir: args.cache ?? null, now });
    // the pools the caches still hold that live.json's pass no longer lists (scanned within 30 days): their chain and tokens from the
    // archive's own pools table (written from live.json when each was first archived; the leak-sensitive check applies to them too)
    const known = new Set((m.pools || []).map((p) => p.id)), more = [];
    for (const [id, chain, t0, t1] of (await c.raw(db, 'SELECT pool_id, chain, token0, token1 FROM pools WHERE chain IS NOT NULL AND token0 IS NOT NULL AND token1 IS NOT NULL')).rows) {
      if (!known.has(id)) { more.push({ id, chain, t0, t1 }); known.add(id); }
    }
    m.pools = [...(m.pools || []), ...more];
    const session = makeRawSession({ env, ...(fetchImpl ? { fetchImpl } : {}), exclude: m.exclude, now, clock, budget: { pass: Infinity, readPass: RAW.readDaily } });
    const rows = session.rowsOf(m);
    say(`the caches: ${KINDS.map((k) => `${fmt(rows[k].length)} ${k === 'exact' ? 'exact days' : k === 'tvl' ? 'tvl readings' : k === 'gt' ? 'gt days' : k === 'price' ? 'price days' : 'day blocks'}`).join(', ')}; `
      + `pools known ${fmt(m.pools.length - more.length)} from live.json and ${fmt(more.length)} more from the archive's pools table; ${fmt(session.stats().unknown)} pool entries left out (their tokens not known); `
      + `price histories in the cache folder: daily ${m.cache?.daily ? 'yes' : 'no'}, hourly ${m.cache?.hourly ? 'yes' : 'no'}`);
    const t0 = clock();
    const r = await session.pass({ src: m, sweep: true, deadline: t0 + 25 * 60e3 });
    say(`sent ${KINDS.map((k) => `${fmt(r.sent[k])} ${k}`).join(', ')} (rows D1 lacked or held at a lower rank); written ${KINDS.map((k) => `${fmt(r.written[k])} ${k}`).join(', ')}`);
    say(`rows read ${fmt(r.read)}; today ${fmt(r.today?.written ?? 0)} of the ${fmt(RAW.daily)} raw rows a day written, ${fmt(r.today?.read ?? 0)} of ${fmt(RAW.readDaily)} read; ${Math.round((clock() - t0) / 1000)} s, ${fmt(r.calls)} calls`);
    if (r.error) { say(`error ${r.error}`); return 1; }
    say(r.sweep?.done ? 'complete: every step of the sweep done' : `stopped by the ${r.cut || 'time'} cap after ${fmt(r.sweep?.next ?? 0)} of ${fmt(r.sweep?.steps ?? 0)} steps: run raw-backfill again${r.cut === 'budget' ? ' after 00:00 UTC (the day\'s raw write budget)' : ''}, it resumes`);
    const counts = (await c.raw(db, `SELECT ${KINDS.map((k) => `(SELECT COUNT(*) FROM ${RAW_TABLES[k].name})`).join(', ')}`)).rows[0] || [];
    say(`D1 holds: ${KINDS.map((k, i) => `${RAW_TABLES[k].name} ${fmt(Number(counts[i]) || 0)}`).join(', ')} rows`);
    return 0;
  }
  if (mode === 'audit' || mode === 'fix') {
    const db = await dbOf(c, say);
    if (!db) return 1;
    let m = null;
    try { m = await load(); } catch (e) { say(`history.json: ${e instanceof D1Error ? e.category : 'unread'} (the SQL rules only)`); }
    const pools = m ? archivePools(m.history, m.live, m.exclude, m.gt) : null;
    const write = mode === 'fix';
    const r = await sanityFix(c, db, { pools, write, now });
    for (const l of sanityLines(r, { write })) say(l);
    return write && r.cut ? 1 : 0;
  }
  say('mode is check, setup, import, import-check, revalue-check, revalue, verify, score-check, audit, fix, raw-backfill, backup, restore-check or restore: no');
  return 1;
}

// --out, --backup, --lock, --db, --confirm, --cache, --day take a value; --offline and --apply are flags; --max-age-d, --ahead a number of days
export function parseArgs(argv) {
  const a = {}, val = (k) => { const i = argv.indexOf(k); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined; };
  for (const [k, f] of [['--out', 'out'], ['--backup', 'backup'], ['--lock', 'lock'], ['--db', 'db'], ['--confirm', 'confirm'], ['--cache', 'cache'], ['--day', 'day']]) if (val(k) !== undefined) a[f] = val(k);
  if (val('--max-age-d') !== undefined) a.maxAgeD = Number(val('--max-age-d'));
  if (val('--ahead') !== undefined) a.ahead = Number(val('--ahead'));
  a.offline = argv.includes('--offline');
  a.apply = argv.includes('--apply');
  return a;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const mode = process.argv[2];
  run(mode, { args: parseArgs(process.argv.slice(3)) }).then((code) => process.exit(code), (e) => {
    const m = String(e?.message);
    const lock = /^(missing|bad|wrong) /.exec(m)?.[1]; // the lock's own words (lib/lock.mjs), never a value
    const own = /^refusing: [^\n]{0,200}$/.test(m) ? m : null; // lib/d1backup.mjs's and the keyring's fixed sentences (counts only)
    console.log(`d1 ${mode}: ${own || `error ${e instanceof D1Error ? e.category : lock ? `lock ${lock}` : 'internal'}`}`);
    process.exit(1);
  });
}
