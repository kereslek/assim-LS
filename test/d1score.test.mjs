// The daily scores in D1 (lib/d1score.mjs, db/schema.sql migration 4; docs/DATA.md "D1 scores: what the page showed"): the rows
// live.json's pools give, one row a pool a UTC day holding that day's last scan, when a pass writes, the budgets, a database before
// the migration, the archive's sealed copy (and copies from before the table), the setup, verify and score-check jobs. The planted
// faults run the same checks against a changed copy of the code and must be caught. A fake D1 REST API over SQLite
// (test/fakes/d1.mjs) and made-up data only (MOCKUP · MADE-UP NUMBERS).
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as score from '../lib/d1score.mjs';
import * as backup from '../lib/d1backup.mjs';
import { DAY, HOUR, LIMITS, SCHEMA_FILE, migrate } from '../lib/d1.mjs';
import { parseArgs, run as runJob } from '../scripts/d1.mjs';
import { ACCT, DBID, ENV, TOKEN, fakeD1 } from './fakes/d1.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const noSql = { skip: !sqlite && 'node:sqlite is not available' };
const { FLAGS, SCORE, SCORE_COLS, SCORE_TABLE, scorePass, scoreRows } = score;

const LIB = new URL('../lib/', import.meta.url), tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lps-d1score-'));
// A copy of a lib module with a fault planted: each [find, put] must apply; its imports point at the real files.
let nMut = 0;
async function planted(file, ...edits) {
  let src = fs.readFileSync(new URL(file, LIB), 'utf8');
  for (const [find, put] of edits) { assert.ok(src.includes(find), `the plant applies: ${find}`); src = src.replace(find, () => put); }
  const to = path.join(tmpDir, `m${++nMut}.mjs`);
  fs.writeFileSync(to, src.replace(/from '\.\/([\w.-]+)'/g, (_, f) => `from '${new URL(f, LIB).href}'`));
  return import(pathToFileURL(to).href);
}
// The check passes on the real code and fails on the planted one.
async function caught(check, real, fault, what) {
  await check(real);
  await assert.rejects(async () => check(fault), (e) => e instanceof assert.AssertionError, `not caught: ${what}`);
}

const D0 = Date.UTC(2026, 11, 5), CODE = 'abc1234';
const P1 = '0x' + 'a1'.repeat(20), P2 = '0x' + 'b2'.repeat(20), P4 = '0x' + 'c3'.repeat(32), PX = '0x' + 'dd'.repeat(20), PT = '0x' + 'ee'.repeat(20);
const T0 = '0x' + '11'.repeat(20), T1 = '0x' + '22'.repeat(20), TX = '0x' + '99'.repeat(20);
const EXCLUDE = [PX, TX.toUpperCase()]; // the owner's leak-sensitive strings (made up): a pool, and a token (any case)
const win = (o = {}) => ({ days: 7, partial: false, feeApr: 0.5123456, net: 0.2, aggApr: 0.1, ...o, gem: { total: 62, tags: [], why: { wn: ['a', 'b'] }, ...(o.gem || {}) } });
const pool = (id, o = {}) => ({ id, chain: 'ethereum', dex: 'uniswap', v: id.length === 66 ? 4 : 3, feeTier: 0.003, lpKeeps: 1, t0: { sym: 'TKA', addr: T0 }, t1: { sym: 'TKB', addr: T1 }, tvlUsd: 1234567.8,
  checks: [{ id: 'a', ok: true }, { id: 'b', ok: false }, { id: 'c', ok: null }, { id: 'd', ok: null }], w: { '24h': win({ days: 1 }), '7d': win(), '30d': win({ days: 12.345, partial: true }) }, ...o });
// five pools: P1 whole; P2 with nulls (an unread TVL, a window with no fees, no 30d window); P4 stale, tagged; PX and PT leak-sensitive
const world = (o = {}) => [pool(P1.toUpperCase().replace('0X', '0x'), o), pool(P2, { chain: 'base', tvlUsd: null, watch: 1, w: { '24h': win({ days: 1 }), '7d': win({ feeApr: null, net: null, aggApr: null, unproven: 3.2, gem: { total: null } }), '30d': null }, ...o }),
  pool(P4, { stale: D0 + 1000, w: { '24h': win({ gem: { total: 40, tags: ['unchecked', 'one-off'] } }), '7d': win({ gem: { tags: ['unconfirmed'] } }), '30d': win() } }), pool(PX), pool(PT, { t1: { sym: 'X', addr: TX } })];
async function ready({ upTo = null, ...o } = {}) {
  const f = fakeD1(sqlite, o), text = fs.readFileSync(SCHEMA_FILE, 'utf8');
  await migrate(f.client(), DBID, { nowS: D0 / 1000 - 40 * 86400, text: upTo ? text.split(`-- migration: ${upTo + 1}`)[0] : text });
  return f;
}
const passOf = (mod, f, at, o = {}) => mod.scorePass({ env: ENV, live: world(), now: at, code: CODE, exclude: EXCLUDE, fetchImpl: f.fetchImpl, sleep: async () => {}, clock: () => at + 1000, ...o });
const pass = (f, at, o) => passOf(score, f, at, o);
const rowsAll = (f) => f.all(`SELECT p.pool_id, s.* FROM ${SCORE_TABLE} AS s JOIN pools AS p ON p.pool_key = s.pool_key ORDER BY s.day_utc, p.pool_id`).map((r) => ({ ...r }));
const n = (f, sql) => Number(f.one(sql).n);
const inserts = (f) => f.sqls().filter((s) => s.startsWith(`INSERT INTO ${SCORE_TABLE}`)).length;
const PRIVATE = [P1, P2, P4, PX, PT, T0, T1, TX, P1.slice(2, 14), 'TKA', ACCT, TOKEN, DBID, 'SQLITE'];
const clean = (text) => { for (const s of PRIVATE) assert.ok(!String(text).toLowerCase().includes(s.toLowerCase()), `printed: ${s}`); };

test('migration 4: one table, WITHOUT ROWID with no second index, its columns the writer\'s; taken by a database that stopped at 3, once', noSql, async () => {
  const f = await ready({ upTo: 3 });
  assert.equal(n(f, `SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '${SCORE_TABLE}'`), 0);
  assert.deepEqual(await migrate(f.client(), DBID), { applied: 1, version: 4, known: 4 });
  assert.equal((await migrate(f.client(), DBID)).applied, 0);
  assert.deepEqual(f.all(`PRAGMA table_info(${SCORE_TABLE})`).map((c) => c.name), ['pool_key', 'day_utc', ...SCORE_COLS, 'revisions', 'written_at']);
  assert.match(f.one(`SELECT sql AS n FROM sqlite_master WHERE name = '${SCORE_TABLE}'`).n, /WITHOUT ROWID/);
  assert.equal(n(f, `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = '${SCORE_TABLE}'`), 0);
});

test('the rows: the page\'s figures and flags; null stays null; the leak-sensitive pools left out; nothing of the owner\'s', noSql, async () => {
  const rows = scoreRows(world(), { t: D0 + 5 * HOUR, code: CODE, exclude: EXCLUDE });
  assert.deepEqual(rows.map((r) => r.pool_id), [P1, P2, P4]);
  const [a, b, c] = rows;
  assert.deepEqual({ d: a.day_utc, s: a.scan_at, c: a.code, st: a.stale_at, t: a.tvl_usd, f: a.checks_failed, u: a.checks_unrun, w: a.warnings }, { d: '2026-12-05', s: (D0 + 5 * HOUR) / 1000, c: CODE, st: null, t: 1234570, f: 1, u: 2, w: 2 });
  assert.deepEqual([a.gem_7d, a.fee_apr_7d, a.net_apr_7d, a.agg_apr_7d, a.days_7d, a.flags_7d], [62, 0.51235, 0.2, 0.1, 7, 0]);
  assert.deepEqual([a.days_30d, a.flags_30d], [12.35, FLAGS.short]);
  assert.deepEqual([b.tvl_usd, b.gem_7d, b.fee_apr_7d, b.net_apr_7d, b.agg_apr_7d, b.flags_7d], [null, null, null, null, null, FLAGS.unproven]);
  assert.deepEqual([b.gem_30d, b.fee_apr_30d, b.days_30d, b.flags_30d], [null, null, null, null], 'no window: null, its flags too');
  assert.deepEqual([c.stale_at, c.gem_24h, c.flags_24h, c.flags_7d], [D0 / 1000 + 1, 40, FLAGS.unchecked + FLAGS.oneOff, FLAGS.unconfirmed]);
  const gap = (g) => scoreRows([{ ...world().find((p) => p.id.toLowerCase() === P1), w: { '7d': { days: 7, feeApr: 0.2, ...g } } }], { t: D0 + 5 * HOUR, code: CODE })[0].flags_7d;
  assert.deepEqual([gap({ mapGap: 7.8 }), gap({ mapGap: 0.3 }), gap({ feeAprMap: 0.21 }), gap({ feeApr: null, doubt: 4 })], [FLAGS.mapGap, FLAGS.mapGap, 0, FLAGS.doubt], 'the fee APR by the day\'s map 2x or more off');
  assert.ok(!SCORE_COLS.some((x) => /watch|owner|wallet|amount/.test(x)) && !('watch' in b), 'the watch flag is not a column');
  assert.deepEqual(scoreRows(world(), { exclude: EXCLUDE }), [], 'no scan time: no rows');
  const f = await ready();
  await pass(f, D0 + 5 * HOUR);
  const got = rowsAll(f);
  assert.deepEqual(got.map((r) => Object.fromEntries(SCORE_COLS.map((k) => [k, r[k]]))), rows.map((r) => Object.fromEntries(SCORE_COLS.map((k) => [k, r[k]]))), 'D1 holds exactly these');
  assert.ok(!f.sqls().some((s) => s.toLowerCase().includes(PX) || s.toLowerCase().includes(TX) || s.toLowerCase().includes(PT) || /watch/i.test(s)), 'never sent at all');
});

// ---- the checks the planted faults run against -------------------------------------------------------------------------------
// a finished day never changes, and a day's row is its last scan's, whatever order the scans land in
async function finishedDay(mod) {
  const f = await ready(), slow = { everyH: 8 };
  await passOf(mod, f, D0 + 5 * HOUR, slow);
  await passOf(mod, f, D0 + 21 * HOUR, { ...slow, live: world({ tvlUsd: 222 }) });
  const day = () => rowsAll(f).filter((r) => r.day_utc === '2026-12-05'), last = day();
  assert.deepEqual(last.map((r) => [r.scan_at, r.revisions]), Array(3).fill([(D0 + 21 * HOUR) / 1000, 1]));
  assert.equal(last[0].tvl_usd, 222);
  f.db.exec("DELETE FROM meta WHERE k LIKE 'sw:%'"); // the memory of what was written, lost: the guard in D1 stands on its own
  await passOf(mod, f, D0 + 13 * HOUR, { ...slow, live: world({ tvlUsd: 333 }) }); // an earlier scan landing late
  await passOf(mod, f, D0 + DAY + 5 * HOUR, { ...slow, live: world({ tvlUsd: 444 }) }); // the next day
  assert.deepEqual(day(), last);
  assert.equal(n(f, `SELECT COUNT(*) AS n FROM ${SCORE_TABLE}`), 6);
  // a scan of 23:58 whose write lands after midnight is still its own day's
  await passOf(mod, f, D0 + DAY + 24 * HOUR - 2 * 60e3, { ...slow, live: world({ tvlUsd: 555 }), clock: () => D0 + 2 * DAY + 5 * 60e3 });
  assert.deepEqual(rowsAll(f).filter((r) => r.pool_id === P1).map((r) => [r.day_utc, r.tvl_usd]), [['2026-12-05', 222], ['2026-12-06', 555]]);
}
async function nullStaysNull(mod) {
  const f = await ready();
  await passOf(mod, f, D0 + 5 * HOUR, { everyH: 8 });
  await passOf(mod, f, D0 + 13 * HOUR, { everyH: 8, live: world({ tvlUsd: null, w: { '24h': win({ gem: { total: null } }), '7d': null, '30d': win({ net: null }) } }) });
  const [a, b] = rowsAll(f);
  for (const r of [a, b]) assert.deepEqual([r.tvl_usd, r.gem_24h, r.gem_7d, r.net_apr_7d, r.flags_7d, r.net_apr_30d], [null, null, null, null, null, null], 'the later scan read none: a dash, not the morning\'s figure and not 0');
}
async function sensitiveOut(mod) {
  const f = await ready();
  await passOf(mod, f, D0 + 5 * HOUR);
  assert.deepEqual(rowsAll(f).map((r) => r.pool_id), [P1, P2, P4]);
  assert.equal(n(f, 'SELECT COUNT(*) AS n FROM pools'), 3);
}
async function budgets(mod) {
  // the day's own cap: 5 rows, 3 a write: the first goes only if another write still fits before 18:00
  const f = await ready(), slow = { everyH: 1 };
  const w = (at, budget) => passOf(mod, f, at, { ...slow, budget });
  await w(D0 + HOUR, { daily: 100 }); // the pools' rows and the day's first scores
  const spent = n(f, "SELECT n FROM meta WHERE k = 'sw:2026-12-05'");
  const r = await w(D0 + 2 * HOUR, { daily: spent + 5 });
  assert.equal(r.cut, 'budget', 'an early write leaves room for the day\'s last');
  assert.match(r.line, /^d1 scores: not saved for 2026-12-05, the scan of 02:00 UTC \(5 pools in the pass\) · stopped by the budget cap$/);
  assert.equal((await w(D0 + 21 * HOUR, { daily: spent + 5 })).whole, true, 'the evening\'s write takes that room');
  assert.equal((await w(D0 + 22 * HOUR, { daily: spent + 5 })).cut, 'budget');
  assert.ok(n(f, "SELECT n FROM meta WHERE k = 'sw:2026-12-05'") <= spent + 5);
  // the account's day: the archive's and the raw tables' writes count too
  const g = await ready();
  g.db.exec(`INSERT INTO meta (k, v, n) VALUES ('w:2026-12-05', NULL, ${LIMITS.daily - 2})`);
  assert.equal((await passOf(mod, g, D0 + 21 * HOUR)).cut, 'budget');
  assert.equal(n(g, "SELECT n FROM meta WHERE k = 'w:2026-12-05'"), LIMITS.daily - 2);
  assert.equal(inserts(g), 0);
}

test('one row a pool a day: the day\'s last scan, whole; a finished day never changes', noSql, () => finishedDay(score));
test('a figure the last scan could not read is null in the row, never the earlier figure, never 0', noSql, () => nullStaysNull(score));
test('the budgets: the day\'s own cap with room kept for the last write, and the account\'s', noSql, () => budgets(score));

test('planted faults: a finished day overwritten, null stored as 0, the morning\'s figure kept over a null, a sensitive pool written, a budget ignored are each caught', noSql, async () => {
  const GUARD = ' WHERE excluded.scan_at > ${SCORE_TABLE}.scan_at';
  await caught(finishedDay, score, await planted('d1score.mjs', [GUARD, '']), 'no guard: an earlier scan landing late overwrites the day');
  await caught(finishedDay, score, await planted('d1score.mjs', ['const scan = Math.floor(t / 1000), day = dayOf(scan * 1000);', "const scan = Math.floor(t / 1000), day = '2026-12-05';"], [' && r.day_utc === dayOf(r.scan_at * 1000)', '']), 'the next day\'s scan written into the finished day');
  await caught(nullStaysNull, score, await planted('d1score.mjs', [': sqlNum(v));', ': sqlNum(v ?? 0));']), 'null stored as 0');
  await caught(nullStaysNull, score, await planted('d1score.mjs', ["(Number.isSafeInteger(v) ? String(v) : 'NULL')", "(Number.isSafeInteger(v) ? String(v) : '0')"]), 'a null score stored as 0');
  await caught(nullStaysNull, score, await planted('d1score.mjs', ['`${c} = excluded.${c}`', '`${c} = COALESCE(excluded.${c}, ${SCORE_TABLE}.${c})`']), 'the morning\'s figure kept over a null');
  await caught(sensitiveOut, score, await planted('d1score.mjs', [', pools, exclude).map(', ', pools, []).map(']), 'a sensitive pool written');
  await caught(budgets, score, await planted('d1score.mjs', ["if (s.rows + room > left) { out.cut = 'budget'; return false; }", '']), 'the budgets ignored');
  await caught(budgets, score, await planted('d1score.mjs', ['early ? mine.length : 0', '0']), 'no room kept for the last write');
});

test('when it writes: every scan at the economy pace; at the full pace at most 6 writes a day, the last within its last 20 minutes', noSql, async () => {
  const f = await ready();
  let writes = 0;
  for (let at = D0 + 60e3; at < D0 + DAY; at += 6 * 60e3) { const r = await pass(f, at); assert.ok(!r.error, r.line); if (r.whole) writes++; else assert.match(r.line, /^d1 scores: held \(2026-12-05 has its scan of \d\d:\d\d UTC\)$/); }
  assert.equal(writes, SCORE.slots.length);
  const last = rowsAll(f)[0];
  assert.ok(last.scan_at * 1000 >= D0 + DAY - 20 * 60e3 && last.revisions === writes - 1);
  assert.equal(n(f, "SELECT n FROM meta WHERE k = 'sw:2026-12-05'"), 3 * writes + 3, 'its count: the score rows, and the three new pools\' own rows');
  assert.equal(n(f, "SELECT n FROM meta WHERE k = 'sw:2026-12-05'"), n(f, "SELECT n FROM meta WHERE k = 'w:2026-12-05'"));
  // the first pass of the next day writes at once
  assert.equal((await pass(f, D0 + DAY + 60e3)).whole, true);
  // the economy pace: each scan, also two by hand in one slot; the same scan again: nothing
  const g = await ready();
  for (const h of [5, 13, 21, 22]) assert.equal((await pass(g, D0 + h * HOUR, { everyH: 8 })).whole, true);
  assert.match((await pass(g, D0 + 22 * HOUR, { everyH: 8 })).line, /held/);
  assert.equal(rowsAll(g)[0].scan_at, (D0 + 22 * HOUR) / 1000);
  assert.deepEqual([score.dueAt(D0 + HOUR, null), score.dueAt(D0 + HOUR, D0 - 60e3), score.dueAt(D0 + 7 * HOUR, D0 + HOUR), score.dueAt(D0 + 5 * HOUR, D0 + HOUR), score.dueAt(D0 + HOUR, D0 + 2 * HOUR, 8)], [true, true, true, false, false]);
});

test('never fails a pass: no secrets, no database, before the migration, a network failure, a cut half way; one public line without a pool, a name or how many were stored', noSql, async () => {
  assert.equal((await scorePass({ env: {}, live: world() })).line, 'd1 scores: skipped');
  const old = await ready({ upTo: 3 }), r3 = await pass(old, D0 + HOUR);
  assert.equal(r3.line, 'd1 scores: waiting for migration 4 (d1 setup); nothing written');
  assert.ok(!old.sqls().some((s) => /^INSERT INTO (pool_score_day|meta|pools)/.test(s)), 'nothing written before the migration');
  await migrate(old.client(), DBID);
  assert.equal((await pass(old, D0 + HOUR)).whole, true, 'the next pass writes once the table is there');
  assert.equal((await pass(fakeD1(sqlite, { dbExists: false }), D0)).line, 'd1 scores: error nodb');
  assert.equal((await pass(await ready(), D0, { fetchImpl: async () => { throw new TypeError(`fetch failed ${TOKEN}`); } })).line, 'd1 scores: error network');
  const f = await ready(), ok = await pass(f, D0 + HOUR);
  assert.equal(ok.line, 'd1 scores: saved for 2026-12-05, the scan of 01:00 UTC (5 pools in the pass)');
  clean(ok.line);
  // the write fails: a category, the day not marked as written, and the next pass writes it
  const g = await ready();
  g.db.exec("INSERT INTO meta (k, v, n) VALUES ('sw:2026-12-05', NULL, 0)");
  const broken = (url, o) => (String(o.body || '').includes(`INSERT INTO ${SCORE_TABLE}`) ? { ok: false, status: 400, json: async () => ({ success: false, errors: [{ message: `SQLITE_ERROR ${P1}` }] }) } : g.fetchImpl(url, o));
  const bad = await pass(g, D0 + HOUR, { fetchImpl: broken });
  assert.equal(bad.line, 'd1 scores: error sql');
  assert.equal(g.one("SELECT v FROM meta WHERE k = 'sw:2026-12-05'").v, null);
  assert.equal(n(g, "SELECT n FROM meta WHERE k = 'sw:2026-12-05'"), 3, 'the three pools\' rows it did write are counted');
  assert.equal((await pass(g, D0 + HOUR + 6 * 60e3)).whole, true);
  // a time cap
  let t = D0 + HOUR;
  assert.match((await pass(await ready(), D0 + HOUR, { clock: () => (t += 6000) })).line, /stopped by the time cap$/);
});

test('the code version: the running checkout\'s commit, 7 characters; null when there is none', () => {
  const v = score.codeVersion();
  assert.ok(v === null || /^[0-9a-f]{7}$/.test(v));
  assert.equal(score.codeVersion(tmpDir), null);
  assert.equal(scoreRows(world(), { t: D0, code: 'x; DROP' })[0].code, null);
});

test('300 pools: one statement under D1\'s limits, 300 rows written', noSql, async () => {
  const live = Array.from({ length: 300 }, (_, i) => pool('0x' + (i + 1).toString(16).padStart(64, '0'), { tvlUsd: 1e6 + i * 1234.5 })), f = await ready();
  await pass(f, D0 + HOUR, { live });
  const r = await pass(f, D0 + 7 * HOUR, { live });
  assert.deepEqual([r.written, r.whole], [300, true]);
  const s = f.sqls().filter((x) => x.startsWith(`INSERT INTO ${SCORE_TABLE}`));
  assert.ok(s.length === 2 && s.every((x) => Buffer.byteLength(x) < LIMITS.stmtBytes));
});

// ---- the archive's sealed copy ---------------------------------------------------------------------------------------------
const copyOf = async (mod, f, at) => mod.exportArchive(f.client(), DBID, { clock: () => at }).catch((e) => assert.fail(`the copy: ${e.message}`));
async function inTheCopy(mod) {
  const f = await ready();
  await pass(f, D0 + 5 * HOUR, { everyH: 8 });
  await pass(f, D0 + DAY + 5 * HOUR, { everyH: 8 });
  const at = D0 + DAY + 6 * HOUR;
  const { archive, stats } = await copyOf(mod, f, at);
  assert.equal(archive.tables.find((t) => t.name === SCORE_TABLE)?.n, 6);
  assert.ok(mod.checkArchive(archive).ok && archive.schemaVersion === 4);
  assert.ok(stats.estimate >= archive.tables.reduce((a, t) => a + t.n, 0), 'the estimate sees its rows');
  // later: that day's row replaced by its last scan, a new day's rows, the counters moved: still the same archive
  await pass(f, D0 + DAY + 21 * HOUR, { everyH: 8 });
  await pass(f, D0 + 2 * DAY + 5 * HOUR, { everyH: 8 });
  const cmp = await mod.compareLive(f.client(), DBID, archive), t = cmp.tables.find((x) => x.name === SCORE_TABLE);
  assert.ok(cmp.ok, JSON.stringify(cmp.tables.filter((x) => !x.ok)));
  assert.deepEqual([t.same, t.revisedSince, t.newSince], [3, 3, 3]);
  // a row changed with no later scan behind it, or gone, is caught
  f.db.exec(`UPDATE ${SCORE_TABLE} SET gem_7d = 99 WHERE day_utc = '2026-12-05' AND pool_key = 1`);
  assert.equal((await mod.compareLive(f.client(), DBID, archive)).tables.find((x) => x.name === SCORE_TABLE).differ, 1);
  // restored: every row back as it was
  f.db.exec(`DELETE FROM ${SCORE_TABLE}`);
  const r = await mod.restoreArchive(f.client(), DBID, archive, { apply: true, now: at });
  assert.equal(r.tables.find((x) => x.name === SCORE_TABLE)?.written, 6);
  assert.deepEqual(rowsAll(f).map((x) => [x.day_utc, x.pool_id, x.fee_apr_7d]), [P1, P2, P4].flatMap((p) => [['2026-12-05', p], ['2026-12-06', p]]).sort().map(([a, p]) => [a, p, p === P2 ? null : 0.51235]));
  // a copy that lost the table is not whole
  const lost = JSON.parse(JSON.stringify(archive)); lost.tables = lost.tables.filter((x) => x.name !== SCORE_TABLE);
  assert.deepEqual(mod.checkArchive(lost).problems, [`${SCORE_TABLE}: missing`]);
}
// a copy made before migration 4: whole, compares cleanly with the database it was made from once that has the table, and restores into it
async function oldCopy(mod) {
  const f = await ready({ upTo: 3 });
  for (const [i, p] of [P1, P2].entries()) f.db.exec(`INSERT INTO pools (pool_key, pool_id, chain, written_at) VALUES (${i + 1}, '${p}', 'ethereum', 1); INSERT INTO pool_day (pool_id, day_utc, fees_usd, fees_src, fees_rank, written_at) VALUES ('${p}', '2026-12-01', 5, 'x', 2, 1)`);
  const { archive } = await copyOf(mod, f, D0);
  assert.ok(archive.schemaVersion === 3 && !archive.tables.some((t) => t.name === SCORE_TABLE));
  assert.deepEqual(mod.checkArchive(archive).problems, []);
  await migrate(f.client(), DBID, { nowS: D0 / 1000 + 60 });
  await pass(f, D0 + HOUR);
  const cmp = await mod.compareLive(f.client(), DBID, archive);
  assert.ok(cmp.ok, JSON.stringify(cmp.tables.filter((t) => !t.ok)));
  assert.equal(cmp.tables.find((t) => t.name === SCORE_TABLE).notInCopy, true);
  f.db.exec('DELETE FROM pool_day');
  const r = await mod.restoreArchive(f.client(), DBID, archive, { apply: true, now: D0 + 2 * HOUR }).catch((e) => assert.fail(`the old copy refused: ${e.message}`));
  assert.equal(r.tables.find((t) => t.name === 'pool_day').written, 2);
  assert.equal(n(f, `SELECT COUNT(*) AS n FROM ${SCORE_TABLE}`), 3, 'the scores since stay');
  // the other way round is still refused: a copy newer than the database, or a database newer than this code
  await assert.rejects(mod.restoreArchive((await ready({ upTo: 2 })).client(), DBID, archive, { apply: true }), /schema version \(2\) is not the copy's \(3\)/);
  f.db.exec('INSERT INTO schema_migrations (version, applied_at) VALUES (5, 1)');
  await assert.rejects(mod.restoreArchive(f.client(), DBID, archive, { apply: true }), /schema version \(5\) is not the copy's \(3\)/);
}
test('the sealed copy carries the table: exported, checked, compared row by row, restored', noSql, () => inTheCopy(backup));
test('a copy from before the table is whole, compares cleanly and restores into the database that has it now', noSql, () => oldCopy(backup));
test('planted faults: the table missing from the copy, an old copy refused by its check or by the restore are each caught', noSql, async () => {
  const ENTRY = "  { name: 'pool_score_day', key: ['pool_key', 'day_utc'], at: 'written_at', since: 4 },\n";
  await caught(inTheCopy, backup, await planted('d1backup.mjs', [ENTRY, '']), 'the table missing from the copy');
  await caught(inTheCopy, backup, await planted('d1backup.mjs', [ENTRY, ''], ["= ['lease']", "= ['lease', 'pool_score_day']"].map((x) => x.replace('= [', '= Object.freeze([').replace(/\]$/, '])'))), 'the table left out as if it were not history');
  await caught(inTheCopy, backup, await planted('d1backup.mjs', ["'pool_hour', 'pool_score_day', 'raw_day_block',", "'pool_hour', 'raw_day_block',"]), 'the table never restored');
  await caught(oldCopy, backup, await planted('d1backup.mjs', [ENTRY, ENTRY.replace(', since: 4', '')]), 'an old copy not whole');
  await caught(oldCopy, backup, await planted('d1backup.mjs', ['have < archive.schemaVersion || (have > archive.schemaVersion && have > known)', 'have !== archive.schemaVersion']), 'an old copy refused by the restore');
});

// ---- the jobs --------------------------------------------------------------------------------------------------------------
test('d1.mjs setup, verify: the table counted, each row in its scan\'s day, the newest live.json\'s scan compared; a planted change fails', noSql, async () => {
  const f = await ready({ upTo: 3 }), lines = [];
  const at = D0 + 21 * HOUR, live = world();
  const job = (mode, o = {}) => { lines.length = 0; return runJob(mode, { env: ENV, fetchImpl: f.fetchImpl, say: (s) => lines.push(s), now: at + HOUR, load: async () => ({ history: {}, live, liveT: at, exclude: EXCLUDE }), ...o }); };
  await job('verify');
  assert.ok(lines.includes('pool_score_day: not there yet (schema version 3; it comes with migration 4: d1 setup)'));
  assert.equal(await job('score-check'), 1);
  assert.equal(await job('setup'), 0);
  assert.ok(lines.includes('tables present: 11 of 11'), lines.join('\n'));
  await pass(f, at, { live });
  await job('verify');
  const has = (re) => assert.ok(lines.some((l) => re.test(l)), lines.join('\n'));
  has(/^pool_score_day: 3 rows over 1 days \(2026-12-05 to 2026-12-05\), 1 code versions, 0 replaced .*: pass$/);
  has(/^pool_score_day against the newest live\.json \(the same scan\): every row the same, column by column: pass$/);
  clean(lines.join('\n'));
  await job('verify', { load: async () => ({ history: {}, live, liveT: at + HOUR, exclude: EXCLUDE }) });
  has(/that scan is not the one stored for its day; not compared$/);
  f.db.exec(`UPDATE ${SCORE_TABLE} SET net_apr_7d = 0 WHERE net_apr_7d IS NULL`); // a null turned into 0
  await job('verify');
  has(/2 rows the same, 1 differ, 0 missing: FAIL$/);
  f.db.exec(`UPDATE ${SCORE_TABLE} SET day_utc = '2026-12-04' WHERE pool_key = 1`);
  await job('verify');
  has(/a scan outside its row's day 1, .*: FAIL$/);
});

test('score-check: the shown APR against the fees ÷ TVL of the days after it; a missing or unconfirmed day left out, never 0; no pool printed', noSql, async () => {
  const f = await ready(), ids = Array.from({ length: 40 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0')), lines = [];
  await pass(f, D0 + 21 * HOUR, { live: ids.map((id, i) => pool(id, { w: { '24h': win(), '7d': win({ gem: { total: 2 * i } }), '30d': null } })) });
  // every pool shown 10% a year (fees ÷ TVL); it then earns (i + 1)/20 of that: 1/20 to 2 times
  const ins = f.db.prepare('INSERT INTO pool_day (pool_id, day_utc, fees_usd, fees_rank, tvl_usd, tvl_rank, fees_unconfirmed, written_at) VALUES (?, ?, ?, 2, ?, 1, ?, 1)');
  ids.forEach((id, i) => { for (let k = 0; k <= 7; k++) { // k 0: the day itself, never counted
    const day = new Date(D0 + k * DAY).toISOString().slice(0, 10), fees = (0.1 / 365) * 1e6 * ((i + 1) / 20);
    if (i === 39 && k > 2) continue; // too few settled days
    ins.run(id, day, k === 0 ? 1e9 : k === 3 ? null : k === 4 ? 1e8 : fees, 1e6, k === 4 ? 1 : 0); // a missing day, and an unconfirmed spike
  } });
  const job = (args) => { lines.length = 0; return runJob('score-check', { env: ENV, fetchImpl: f.fetchImpl, say: (s) => lines.push(s), now: D0 + 9 * DAY + HOUR, args }); };
  assert.equal(await job({}), 0, 'the default day is 9 days ago');
  const text = lines.join('\n');
  assert.match(text, /2026-12-05: 40 pools' rows \(1 code version\); 1 with under 4 of the next 7 days settled in the archive, left out/);
  assert.match(text, /7d APR shown against the next 7 days \(earned ÷ shown, whole-pool fees ÷ TVL\): 39 pools, median 1\.00, p10 0\.20, p90 1\.80, within 25% \d+%; rank correlation of the score with the net then earned 1\.00; by score: 60 or more 9 pools 1\.75, 40 to 59 10 pools 1\.30, under 40 20 pools 0\.55/);
  assert.match(text, /30d APR shown .*: 0 pools, median —/);
  for (const id of ids) assert.ok(!text.includes(id));
  clean(text);
  assert.equal(await job({ day: '2026-12-01' }), 1);
  assert.ok(lines.includes('2026-12-01: no rows saved that day'));
  assert.equal(await job({ day: "2026-12-05' OR 1" }), 1);
  assert.equal(await job({ day: '2026-12-14' }), 1, 'not today or later');
  assert.deepEqual([parseArgs(['--day', '2026-12-05', '--ahead', '14']).day, parseArgs(['--ahead', '14']).ahead], ['2026-12-05', 14]);
  // the one-pool query of docs/DATA.md runs, and gives the same ratio
  const doc = fs.readFileSync(new URL('../docs/DATA.md', import.meta.url), 'utf8'), sql = /```sql\n(SELECT s\.day_utc[\s\S]*?)```/.exec(doc)?.[1];
  assert.ok(sql, 'the query is in the docs');
  const got = f.db.prepare(sql.replace('<pool id, lowercase>', ids[9]).replace(/;\s*$/, '')).get();
  assert.equal(got.settled_days, 5);
  assert.ok(Math.abs(got.earned_vs_shown - 0.5) < 1e-9, String(got.earned_vs_shown));
});

test('the wiring: the scan writes the scores after live.json and the archive\'s rows, only with the lock; the d1 job runs these tests and knows the mode', () => {
  const src = fs.readFileSync(new URL('../scripts/scan.mjs', import.meta.url), 'utf8'), at = (x) => { const i = src.indexOf(x); assert.ok(i >= 0, x); return i; };
  assert.ok(at("store.put('live.json', live)") < at('d1Pass({ history') && at('d1Pass({ history') < at('scorePass({ env: SEALED ? process.env : {}, live: out, now: passT, exclude: config.leakSensitive || [], everyH: EVERY_H })'));
  const yml = fs.readFileSync(new URL('../.github/workflows/d1.yml', import.meta.url), 'utf8');
  assert.match(yml, /node --test [^\n]*test\/d1score\.test\.mjs/);
  assert.match(yml, /options: \[[^\]]*score-check/);
});
