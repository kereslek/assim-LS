// The D1 archive's sealed copy (lib/d1backup.mjs, scripts/d1.mjs backup / restore-check / restore, scripts/backup.mjs d1-due
// and the rehearsal's check): export → seal → unseal gives the same rows; paging by key reads each row once; the read cap;
// a wrong passphrase stops everything before D1 is read; the copy against the live database row by row, with planted faults;
// the restore writes only what is missing, within the budget, only with the exact confirmation; nothing private is printed.
// A fake D1 REST API over in-memory SQLite (node:sqlite) and made-up data only.
import './gitenv.mjs'; // first: test git never reads the machine's git config (test/gitenv.mjs)
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { LIMITS, SCHEMA_FILE, makeClient, migrate, parseMigrations } from '../lib/d1.mjs';
import {
  BACKUP, D1_DIR, D1_FILE, TABLES, checkArchive, compareLive, estimateRows, exportArchive, keyLit, openArchive, pageSql, restoreArchive,
  rowsOf, sealArchive, valLit,
} from '../lib/d1backup.mjs';
import { deriveKeys, isEnvelope, newLockFile, seal } from '../lib/lock.mjs';
import { migrateKeys } from '../lib/keyring.mjs';
import { run as runJob, parseArgs, restoreConfirm } from '../scripts/d1.mjs';
import { BACKUP_BRANCH, d1Due, makeBackup, pushDaily, rehearse, stampOf, stampTime } from '../scripts/backup.mjs';

let sqlite = null;
try { sqlite = await import('node:sqlite'); } catch { sqlite = null; }
const noSql = { skip: !sqlite && 'node:sqlite is not available' };

const ACCT = '0123456789abcdef0123456789abcdef', TOKEN = 'made-up-token-value-xyz', DBID = '5f0e9d8c-made-up0-uuid-0000-abcdefabcdef';
const PASS = 'made-up passphrase for the archive copy';
const NOW = Date.UTC(2026, 10, 25, 0, 21), STAMP = '2026-11-25T0021Z', nowS = Math.floor(NOW / 1000);
const DAY = 86400e3, HOUR = 3600e3;
const SECRET_SYM = "O'Neil-ÜNÏ-made-up";
const P = (i) => '0x' + (i.toString(16).padStart(2, '0') + 'a7').repeat(20);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lps-d1bk-'));
const quiet = () => { const lines = []; return { say: (s) => lines.push(String(s)), lines }; };

// A fake D1 REST API: databases by uuid, each its own in-memory SQLite. /raw returns arrays; meta.rows_read = rows returned.
function fakeD1({ fail = null } = {}) {
  const dbs = new Map([[DBID, { name: 'assim-ls-archive', db: new sqlite.DatabaseSync(':memory:') }]]);
  const calls = [];
  const res = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method, body: opts.body });
    const u = new URL(url);
    if (fail) { const f = fail(u, opts, calls.length); if (f) return f; }
    if (u.pathname.endsWith('/tokens/verify')) return res(200, { success: true, result: { status: 'active' } });
    if (/\/d1\/database$/.test(u.pathname) && opts.method === 'GET') return res(200, { success: true, result: [...dbs].filter(([, d]) => d.name === u.searchParams.get('name')).map(([uuid, d]) => ({ uuid, name: d.name })) });
    if (/\/d1\/database$/.test(u.pathname) && opts.method === 'POST') { const uuid = crypto.randomUUID(); dbs.set(uuid, { name: JSON.parse(opts.body).name, db: new sqlite.DatabaseSync(':memory:') }); return res(200, { success: true, result: { uuid } }); }
    const m = /\/d1\/database\/([^/]+)\/(query|raw)$/.exec(u.pathname);
    if (!m || !dbs.has(m[1])) return res(404, { success: false, errors: [{ message: 'no route' }] });
    const db = dbs.get(m[1]).db, { sql } = JSON.parse(opts.body);
    try {
      const st = db.prepare(sql);
      if (/^\s*(select|with)/i.test(sql)) {
        if (typeof st.setReturnArrays === 'function') st.setReturnArrays(true);
        const got = st.all(), rows = got.map((r) => (Array.isArray(r) ? r : Object.values(r)));
        const columns = typeof st.columns === 'function' ? st.columns().map((c) => c.name) : got[0] && !Array.isArray(got[0]) ? Object.keys(got[0]) : [];
        const results = m[2] === 'raw' ? { columns, rows } : got;
        return res(200, { success: true, result: [{ success: true, results, meta: { rows_read: rows.length, rows_written: 0 } }] });
      }
      const info = st.run();
      return res(200, { success: true, result: [{ success: true, results: [], meta: { changes: info.changes, rows_written: info.changes } }] });
    } catch (e) {
      return res(400, { success: false, errors: [{ code: 7500, message: `SQLITE_ERROR: ${e.message}` }] });
    }
  };
  const client = () => makeClient({ accountId: ACCT, token: TOKEN, fetchImpl, sleep: async () => {} });
  const main = dbs.get(DBID).db;
  return { dbs, main, calls, fetchImpl, client, sqls: () => calls.filter((x) => x.body).map((x) => JSON.parse(x.body).sql).filter(Boolean) };
}

// A made-up archive: 6 pools (one symbol with a quote and non-ASCII letters), 20 days and 30 hours each, nulls here and there.
async function filled(f = fakeD1(), { pools = 6, days = 20, hours = 30 } = {}) {
  await migrate(f.client(), DBID, { nowS: nowS - 30 * 86400 });
  const db = f.main, ins = (sql, ...a) => db.prepare(sql).run(...a);
  for (let i = 1; i <= pools; i++) {
    ins('INSERT INTO pools (pool_id, chain, dex, version, fee_tier, token0, token1, symbol0, symbol1, created_at, written_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      P(i), i % 2 ? 'ethereum' : 'base', 'uniswap', 3, 0.003, '0x' + 'ab'.repeat(20), '0x' + 'cd'.repeat(20), i === 2 ? SECRET_SYM : `TK${i}`, 'WETH', i === 3 ? null : 1_700_000_000 + i, nowS - 20 * 86400);
    for (let d = 0; d < days; d++) {
      const day = new Date(NOW - (days - d) * DAY).toISOString().slice(0, 10);
      ins('INSERT INTO pool_day (pool_id, day_utc, fees_usd, fees_src, fees_rank, fees_unconfirmed, volume_usd, volume_src, volume_rank, tvl_usd, tvl_src, tvl_rank, price, lp_fee_rate, revisions, written_at, revised_at, valued) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        P(i), day, d % 7 ? 123456.789 + i * 0.001 + d : null, d % 7 ? 'x' : null, d % 7 ? 2 : 0, d % 7 ? 0 : null, 98765.4321 * i + d, 'g', 1, 5e6 + d / 3, 'b', 1, d % 5 ? 0.000123456 * i : null, 0.003, d % 3 ? 0 : 1, nowS - (days - d) * 86400, d % 3 ? null : nowS - 3600, d % 2);
    }
    for (let h = 0; h < hours; h++) {
      ins('INSERT INTO pool_hour (pool_key, hour, sec, span_s, fees_usd, fees_rank, price, liquidity, parked, revisions, written_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        i, Math.floor(NOW / HOUR) - hours + h, 300 + h, h ? 3600 : null, h ? 1.2345 * h : null, h ? 1 : 0, 1.6 + h / 1e4, 1.2345678e21 + h, 0.25, 0, nowS - (hours - h) * 3600);
    }
  }
  ins("INSERT INTO meta (k, v, n) VALUES ('sweep', '2026-11-24', 2), ('w:2026-11-23', NULL, 4000), ('w:2026-11-24', NULL, 3100)");
  return f;
}
const tableRows = (f, t, db = f.main) => {
  const st = db.prepare(`SELECT * FROM ${t.name} ORDER BY ${t.key.join(', ')}`);
  st.setReturnArrays?.(true);
  return st.all().map((r) => (Array.isArray(r) ? r : Object.values(r)));
};
const clockAt = (t) => () => t;

test('literals: keys and values are exact or refused, never altered', () => {
  assert.equal(keyLit(42), '42');
  assert.equal(keyLit("w:2026-11-24"), "'w:2026-11-24'");
  assert.equal(keyLit("o'k"), "'o''k'");
  for (const bad of [1.5, '', 'x\ny', 'ü', null, 2 ** 60]) assert.throws(() => keyLit(bad), /refusing: a key/, String(bad));
  assert.equal(valLit(null), 'NULL');
  assert.equal(valLit(1.2345678e21), '1.2345678e+21');
  assert.equal(valLit(SECRET_SYM), `'${SECRET_SYM.replace(/'/g, "''")}'`);
  for (const bad of [NaN, Infinity, 'a\u0000b', 'a\ud800b', {}, [1]]) assert.throws(() => valLit(bad), /refusing: a value/);
  assert.equal(pageSql(TABLES[4], null, 9), 'SELECT * FROM pool_hour ORDER BY pool_key, hour LIMIT 9');
  assert.equal(pageSql(TABLES[3], ['0xab', '2026-11-01'], 9), "SELECT * FROM pool_day WHERE (pool_id, day_utc) > ('0xab', '2026-11-01') ORDER BY pool_id, day_utc LIMIT 9");
});

test('export → seal → unseal: every table\'s rows are the database\'s, in key order; pages by key, each row read once', noSql, async () => {
  const f = await filled();
  const { archive, stats } = await exportArchive(f.client(), DBID, { page: 7, clock: clockAt(NOW) });
  let total = 0;
  for (const t of TABLES) {
    const y = archive.tables.find((z) => z.name === t.name);
    assert.deepEqual(rowsOf(y), tableRows(f, t), t.name);
    total += y.n;
  }
  assert.equal(archive.tables.find((t) => t.name === 'pool_hour').n, 180);
  assert.equal(archive.schemaVersion, parseMigrations(fs.readFileSync(SCHEMA_FILE, 'utf8')).at(-1).version); // the newest migration (3: the raw tables, 4: the daily scores; empty here)
  assert.ok(archive.schema.some((s) => s[0] === 'table' && s[1] === 'pool_day' && /WITHOUT ROWID/.test(s[3])), 'the schema is in the copy');
  assert.ok(stats.estimate >= total, 'the estimate is an upper bound');
  // each row read once: the pages read exactly the rows (plus the estimate's and the schema's few)
  const pageReads = f.sqls().filter((s) => /^SELECT \* FROM /.test(s));
  assert.ok(pageReads.every((s) => !/OFFSET/i.test(s)), 'no OFFSET');
  assert.ok(stats.read <= total + 2 * (6 + 3 + 2) + 20, `${stats.read} rows read for ${total} rows`);
  // after the first page, every page is a seek on the primary key (D1 bills rows read): a planted OFFSET page is a scan
  const plan = (sql) => f.main.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((r) => (Array.isArray(r) ? r.at(-1) : r.detail)).join(' | ');
  for (const s of pageReads.filter((x) => / WHERE /.test(x))) assert.match(plan(s), /SEARCH \w+ USING (INTEGER )?PRIMARY KEY/, s);
  assert.match(plan('SELECT * FROM pool_hour ORDER BY pool_key, hour LIMIT 7 OFFSET 140'), /SCAN pool_hour/);
  // sealed: an envelope (only t readable) that opens with the key, its rows and checksums intact; the plaintext is nowhere in it
  const key = crypto.randomBytes(32), env = sealArchive(archive, key), text = JSON.stringify(env);
  assert.ok(isEnvelope(env) && env.t === archive.t && env.z === 1);
  for (const s of [P(1), SECRET_SYM, '123456.7', 'pool_hour', 'schema_migrations']) assert.ok(!text.includes(s), s);
  const back = openArchive(JSON.parse(text), [crypto.randomBytes(32), key]);
  assert.deepEqual(back, archive);
  const chk = checkArchive(back);
  assert.ok(chk.ok, chk.problems.join('; '));
  assert.throws(() => openArchive(env, [crypto.randomBytes(32)]), /does not open with the lock/);
});

test('planted faults: a changed value, a dropped row, a lost table, a flipped byte are each caught', noSql, async () => {
  const f = await filled();
  const { archive } = await exportArchive(f.client(), DBID, { clock: clockAt(NOW) });
  const copy = () => JSON.parse(JSON.stringify(archive));
  const a = copy(); a.tables[4].data[4][3] = 9.99; // one hour's fees
  assert.deepEqual(checkArchive(a).problems, ['pool_hour: checksum']);
  const b = copy(); const day = b.tables[3]; day.data.forEach((col) => col.pop()); day.n--;
  assert.deepEqual(checkArchive(b).problems, ['pool_day: checksum']);
  const c = copy(); c.tables = c.tables.filter((t) => t.name !== 'meta');
  assert.ok(checkArchive(c).problems.includes('meta: missing'));
  const d = copy(); d.tables[2].data[1].push('x');
  assert.ok(checkArchive(d).problems.includes('pools: shape'));
  const key = crypto.randomBytes(32), env = sealArchive(archive, key);
  const ct = Buffer.from(env.ct, 'base64'); ct[ct.length >> 1] ^= 1;
  assert.throws(() => openArchive({ ...env, ct: ct.toString('base64') }, [key]), /does not open/);
});

test('the read cap: an estimate over it reads nothing more; a read that passes it stops', noSql, async () => {
  const f = await filled();
  const e1 = await exportArchive(f.client(), DBID, { readCap: 50, clock: clockAt(NOW) }).catch((e) => e);
  assert.equal(e1.category, 'cap');
  assert.ok(e1.estimate > 50);
  assert.ok(!f.sqls().some((s) => /^SELECT \* FROM/.test(s)), 'no table read after the estimate');
  const est = await estimateRows(f.client(), DBID);
  const e2 = await exportArchive(f.client(), DBID, { readCap: est.rows + 20, page: 5, clock: clockAt(NOW) }).then(() => null, (e) => e);
  assert.equal(e2, null, 'the cap is the estimate plus slack: it fits');
  // a database larger than its estimate (rows the estimate cannot see: days of a pool not in pools) stops at the cap
  for (let d = 0; d < 60; d++) f.main.prepare("INSERT INTO pool_day (pool_id, day_utc, fees_rank, volume_rank, tvl_rank, written_at) VALUES ('0xorphan', ?, 0, 0, 0, 1)").run(new Date(Date.UTC(2026, 0, 1) + d * DAY).toISOString().slice(0, 10));
  const e3 = await exportArchive(f.client(), DBID, { readCap: est.rows + 20, page: 5, clock: clockAt(NOW) }).catch((e) => e);
  assert.equal(e3.category, 'cap');
});

// ---- the script: the copy into a staged folder, the checks, the restore -------------------------------------------------
const LOCK = newLockFile(PASS, 1000);
function stagedFolder({ keys = true } = {}) {
  const root = tmp(), lockDir = path.join(root, 'lock'), folder = path.join(root, 'stage', STAMP);
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'lock.json'), JSON.stringify(LOCK));
  fs.mkdirSync(path.join(folder, 'lock'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'lock', 'lock.json'), JSON.stringify(LOCK));
  fs.writeFileSync(path.join(folder, 'lock.json'), JSON.stringify(LOCK));
  let vault = null;
  if (keys) {
    const d = deriveKeys(PASS, LOCK.salt, LOCK.iter);
    const m = migrateKeys({ pass: d.aes, token: d.token, iter: 1000, t: NOW });
    vault = m.v;
    fs.writeFileSync(path.join(folder, 'keys.json'), JSON.stringify(m.keysFile));
  }
  return { root, lockDir, folder, vault };
}
const ENV = { CF_ACCOUNT_ID: ACCT, CF_API_TOKEN: TOKEN, LOCK_PASSPHRASE: PASS };
const job = (f, mode, args, o = {}) => { const q = quiet(); return runJob(mode, { env: ENV, fetchImpl: f.fetchImpl, say: q.say, now: NOW, clock: clockAt(NOW + 60e3), args, ...o }).then((code) => ({ code, lines: q.lines })); };
// nothing private in printed output: no pool, symbol, token, address, amount, account, token or database id
const PRIVATE = [P(1), P(2).slice(2, 14), SECRET_SYM, 'WETH', '0xabab', 'abababab', '123456', '98765', '1.2345678e', ACCT, TOKEN, DBID, PASS, 'SQLITE'];
const clean = (lines) => { const t = lines.join('\n'); for (const s of PRIVATE) assert.ok(!t.includes(s), `printed: ${s}`); };

test('d1.mjs backup: the copy lands sealed under the folder\'s keys.json (the private key); restore-check passes offline and against D1; counts only', noSql, async () => {
  const f = await filled(), s = stagedFolder();
  const r = await job(f, 'backup', { out: s.folder, lock: s.lockDir });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const file = path.join(s.folder, D1_DIR, D1_FILE), env = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(isEnvelope(env));
  assert.ok(checkArchive(openArchive(env, [s.vault.aes])).ok, 'opens with the vault\'s private key');
  assert.throws(() => openArchive(env, [s.vault.mdek]), /does not open/, 'not the market key guests hold');
  assert.ok(r.lines.some((l) => /pool_hour 180/.test(l)) && r.lines.some((l) => /sealed copy: [\d,]+ KB; opens with the lock and reads back .*: pass/.test(l)), r.lines.join('\n'));
  clean(r.lines);
  // a second copy into the same folder is refused, nothing overwritten
  const before = fs.readFileSync(file, 'utf8');
  assert.equal((await job(f, 'backup', { out: s.folder, lock: s.lockDir })).code, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // offline: no Cloudflare secrets, no D1 call
  const n = f.calls.length;
  const off = await job(f, 'restore-check', { backup: s.folder, lock: s.lockDir, offline: true, maxAgeD: 8 }, { env: { LOCK_PASSPHRASE: PASS } });
  assert.equal(off.code, 0, off.lines.join('\n'));
  assert.equal(f.calls.length, n, 'offline reads nothing from D1');
  assert.ok(off.lines.at(-1).endsWith('PASS'));
  clean(off.lines);
  const old = await job(f, 'restore-check', { backup: s.folder, lock: s.lockDir, offline: true, maxAgeD: 8 }, { env: { LOCK_PASSPHRASE: PASS }, now: NOW + 9 * DAY });
  assert.equal(old.code, 1, 'over 8 days old fails the drill');
  const live = await job(f, 'restore-check', { backup: s.folder, lock: s.lockDir });
  assert.equal(live.code, 0, live.lines.join('\n'));
  assert.ok(live.lines.some((l) => /^pool_hour: copy 180, live 180 rows: 180 the same, .*counts match \(copy = live − new since\): yes; checksum of the rows the same, copy = live: yes: pass$/.test(l)), live.lines.join('\n'));
  clean(live.lines);
  // the legacy lock (no keys.json yet): the lock's own key
  const s2 = stagedFolder({ keys: false });
  assert.equal((await job(f, 'backup', { out: s2.folder, lock: s2.lockDir })).code, 0);
  assert.ok(checkArchive(openArchive(JSON.parse(fs.readFileSync(path.join(s2.folder, D1_DIR, D1_FILE), 'utf8')), [deriveKeys(PASS, LOCK.salt, LOCK.iter).aes])).ok);
});

test('a wrong passphrase stops it: nothing read from D1, nothing written; the CLI prints the lock\'s word only', noSql, async () => {
  const f = await filled(), s = stagedFolder(), n = f.calls.length;
  const bad = { ...ENV, LOCK_PASSPHRASE: 'not the made-up passphrase' };
  await assert.rejects(job(f, 'backup', { out: s.folder, lock: s.lockDir }, { env: bad }), /wrong passphrase/);
  assert.equal(f.calls.length, n, 'no D1 request');
  assert.ok(!fs.existsSync(path.join(s.folder, D1_DIR)), 'nothing written');
  await assert.rejects(job(f, 'backup', { out: s.folder, lock: s.lockDir }, { env: { ...ENV, LOCK_PASSPHRASE: '' } }), /missing passphrase/);
  const cli = spawnSync(process.execPath, [new URL('../scripts/d1.mjs', import.meta.url).pathname, 'backup', '--out', s.folder, '--lock', s.lockDir],
    { encoding: 'utf8', env: { PATH: process.env.PATH, ...bad } });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout.trim(), 'd1 backup: error lock wrong');
  for (const x of [PASS, bad.LOCK_PASSPHRASE, ACCT, TOKEN]) assert.ok(!cli.stdout.includes(x) && !cli.stderr.includes(x));
  // the copy made with the right passphrase does not open with another one either
  assert.equal((await job(f, 'backup', { out: s.folder, lock: s.lockDir })).code, 0);
  await assert.rejects(job(f, 'restore-check', { backup: s.folder, lock: s.lockDir, offline: true }, { env: bad }), /wrong passphrase/);
});

test('restore-check against D1: rows new or revised since pass; a missing, changed or unexplained row fails (planted faults)', noSql, async () => {
  const f = await filled(), s = stagedFolder();
  assert.equal((await job(f, 'backup', { out: s.folder, lock: s.lockDir })).code, 0);
  const check = async () => { const r = await job(f, 'restore-check', { backup: s.folder, lock: s.lockDir }); clean(r.lines); return r; };
  const line = (r, t) => r.lines.find((l) => l.startsWith(`${t}: copy`));
  const ex = (sql, ...a) => f.main.prepare(sql).run(...a);
  // the loop goes on writing after the copy: a new hour, a revised day, a pool's null filled, the day's counter
  ex('INSERT INTO pool_hour (pool_key, hour, sec, fees_rank, revisions, written_at) VALUES (1, ?, 60, 0, 0, ?)', Math.floor(NOW / HOUR) + 1, nowS + 600);
  ex("UPDATE pool_day SET fees_usd = 7, fees_src = 's', fees_rank = 3, revisions = revisions + 1 WHERE pool_id = ? AND day_utc = ?", P(4), new Date(NOW - 3 * DAY).toISOString().slice(0, 10));
  ex('UPDATE pools SET created_at = 1700000003 WHERE pool_key = 3');
  ex("UPDATE meta SET n = n + 50 WHERE k = 'w:2026-11-24'");
  ex("INSERT INTO meta (k, v, n) VALUES ('w:2026-11-25', NULL, 10)");
  let r = await check();
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.match(line(r, 'pool_hour'), /1 new since the copy.*counts match \(copy = live − new since\): yes.*: pass$/);
  assert.match(line(r, 'pool_day'), /1 revised since.*: pass$/);
  assert.match(line(r, 'pools'), /1 filled since.*: pass$/);
  assert.match(line(r, 'meta'), /1 new since the copy, 0 revised since, 0 filled since, 1 bookkeeping moved/);
  // planted: a row lost from D1
  ex('DELETE FROM pool_hour WHERE pool_key = 2 AND hour = (SELECT MIN(hour) FROM pool_hour WHERE pool_key = 2)');
  r = await check();
  assert.equal(r.code, 1);
  assert.match(line(r, 'pool_hour'), /missing from live 1,.*counts match .*: no.*: FAIL$/);
  assert.equal(r.lines.at(-1), `restore check: ${TABLES.length - 1} of ${TABLES.length} tables pass; FAIL`);
  ex('DELETE FROM pool_hour WHERE pool_key = 1 AND hour > ?', Math.floor(NOW / HOUR));
  // planted: a value changed with no revision counted (the archive's rule never does that)
  const f2 = await filled(), s2 = stagedFolder();
  assert.equal((await job(f2, 'backup', { out: s2.folder, lock: s2.lockDir })).code, 0);
  f2.main.prepare('UPDATE pool_hour SET price = 9 WHERE pool_key = 5 AND hour = (SELECT MAX(hour) FROM pool_hour WHERE pool_key = 5)').run();
  let r2 = await job(f2, 'restore-check', { backup: s2.folder, lock: s2.lockDir });
  assert.equal(r2.code, 1);
  assert.match(r2.lines.find((l) => l.startsWith('pool_hour: copy')), /differ 1;.*FAIL$/);
  // planted: an old row in D1 the copy does not hold (written well before the copy started)
  f2.main.prepare('UPDATE pool_hour SET price = ? WHERE pool_key = 5 AND hour = (SELECT MAX(hour) FROM pool_hour WHERE pool_key = 5)').run(1.6 + 29 / 1e4);
  f2.main.prepare('INSERT INTO pool_hour (pool_key, hour, sec, fees_rank, revisions, written_at) VALUES (6, 100, 60, 0, 0, ?)').run(nowS - 86400);
  r2 = await job(f2, 'restore-check', { backup: s2.folder, lock: s2.lockDir });
  assert.equal(r2.code, 1);
  assert.match(r2.lines.find((l) => l.startsWith('pool_hour: copy')), /absent from the copy 1,.*FAIL$/);
  // planted: a copy whose rows were tampered with before sealing again fails offline (its checksum)
  const env = JSON.parse(fs.readFileSync(path.join(s.folder, D1_DIR, D1_FILE), 'utf8'));
  const a = openArchive(env, [s.vault.aes]); a.tables[3].data[2][0] = 1;
  fs.writeFileSync(path.join(s.folder, D1_DIR, D1_FILE), JSON.stringify(sealArchive(a, s.vault.aes)));
  const off = await job(f, 'restore-check', { backup: s.folder, lock: s.lockDir, offline: true });
  assert.equal(off.code, 1);
  assert.ok(off.lines.some((l) => l === 'pool_day: 120 rows; checksum recomputed from the rows: FAIL'), off.lines.join('\n'));
});

test('restore: a dry run writes nothing; writing needs the exact confirmation; only missing rows, within the budget, resumable; the result matches the copy', noSql, async () => {
  const f = await filled(), s = stagedFolder();
  assert.equal((await job(f, 'backup', { out: s.folder, lock: s.lockDir })).code, 0);
  const into = 'assim-ls-archive-restore', want = restoreConfirm(STAMP, into);
  assert.equal(want, `RESTORE D1 ${STAMP} INTO ${into}`);
  // dry run: nothing created, nothing written
  let r = await job(f, 'restore', { backup: s.folder, lock: s.lockDir, db: into });
  assert.equal(r.code, 0);
  assert.equal(f.dbs.size, 1);
  assert.ok(r.lines.some((l) => l.startsWith('dry run: would create assim-ls-archive-restore')));
  // a wrong confirmation, and a name outside assim-ls*: refused
  r = await job(f, 'restore', { backup: s.folder, lock: s.lockDir, db: into, apply: true, confirm: 'RESTORE D1 yes' });
  assert.equal(r.code, 1);
  assert.equal(f.dbs.size, 1);
  assert.equal((await job(f, 'restore', { backup: s.folder, lock: s.lockDir, db: 'other-db', apply: true, confirm: restoreConfirm(STAMP, 'other-db') })).code, 1);
  // the real restore into a new database: created, schema applied, every row written; then the check passes against it
  r = await job(f, 'restore', { backup: s.folder, lock: s.lockDir, db: into, apply: true, confirm: want });
  assert.equal(r.code, 0, r.lines.join('\n'));
  clean(r.lines);
  const [uuid, made] = [...f.dbs].find(([, d]) => d.name === into);
  for (const t of TABLES.filter((x) => x.name !== 'meta' && x.name !== 'schema_migrations')) assert.deepEqual(tableRows(f, t, made.db), tableRows(f, t), t.name);
  const chk = await job(f, 'restore-check', { backup: s.folder, lock: s.lockDir, db: into });
  assert.equal(chk.code, 0, chk.lines.join('\n'));
  // the archive's own copy again: its dry run finds nothing missing
  r = await job(f, 'restore', { backup: s.folder, lock: s.lockDir });
  assert.ok(r.lines.some((l) => /^dry run: would write 0 rows/.test(l)), r.lines.join('\n'));
  // resumable within the budget, straight on the library: a budget cut, then the rest; nothing twice
  const g = await filled(), { archive } = await exportArchive(g.client(), DBID, { clock: clockAt(NOW) });
  g.main.exec('DELETE FROM pool_hour WHERE hour % 2 = 0; DELETE FROM pool_day WHERE day_utc > \'2026-11-15\'');
  const lost = archive.tables.find((t) => t.name === 'pool_hour').n - g.main.prepare('SELECT COUNT(*) AS n FROM pool_hour').get().n;
  const dry = await restoreArchive(g.client(), DBID, archive, { apply: false, now: NOW });
  assert.equal(dry.written, 0);
  assert.equal(dry.tables.find((t) => t.name === 'pool_hour').missing, lost);
  // a statement goes only when it fits what is left: the days (54 rows) fit in 60, the hours (90) wait for the next run
  const one = await restoreArchive(g.client(), DBID, archive, { apply: true, budget: 60, now: NOW, page: 11 });
  assert.equal(one.cut, 'budget');
  assert.deepEqual(one.tables.filter((t) => !t.name.startsWith('raw_')).map((t) => [t.name, t.missing, t.written]), [['pools', 0, 0], ['pool_day', 54, 54], ['pool_hour', 90, 0], ['pool_score_day', 0, 0], ['meta', 0, 0], ['schema_migrations', 0, 0]]);
  assert.ok(one.tables.filter((t) => t.name.startsWith('raw_')).every((t) => t.missing === 0 && t.written === 0)); // the raw tables, empty in this copy
  const two = await restoreArchive(g.client(), DBID, archive, { apply: true, now: NOW });
  assert.equal(two.cut, null);
  for (const t of TABLES.filter((x) => x.name !== 'meta')) assert.deepEqual(tableRows(g, t), rowsOf(archive.tables.find((z) => z.name === t.name)), t.name);
  assert.equal(g.main.prepare("SELECT n FROM meta WHERE k = 'w:2026-11-25'").get().n, one.written + two.written, 'the day\'s write counter knows the restore');
  // planted: a pool the database holds under another key refuses the whole restore; a newer schema too
  g.main.exec("UPDATE pools SET pool_key = 99 WHERE pool_key = 6; DELETE FROM pool_hour WHERE pool_key = 1 AND hour % 3 = 0");
  await assert.rejects(restoreArchive(g.client(), DBID, archive, { apply: true, now: NOW }), /refusing: 1 pool\(s\) have another pool_key/);
  const v = archive.schemaVersion; // a newer schema than the copy's
  g.main.exec(`INSERT INTO schema_migrations (version, applied_at) VALUES (${v + 1}, 1)`);
  await assert.rejects(restoreArchive(g.client(), DBID, archive, { apply: true, now: NOW }), new RegExp(`schema version \\(${v + 1}\\) is not the copy's \\(${v}\\)`));
  assert.ok(uuid);
});

// ---- backup.mjs: when the copy is due; the rehearsal; the copy travels to the branch ---------------------------------------
test('d1Due: weekly, in the day\'s first copy, again the next day if the week has none; always by hand', () => {
  const has = (set) => (s) => set.includes(s);
  const mon = '2026-11-23T0010Z', tue = '2026-11-24T0012Z', wed = '2026-11-25T0021Z', wedLater = '2026-11-25T0221Z', nextMon = '2026-11-30T0015Z';
  assert.deepEqual(d1Due({ stamps: [mon, tue], hasCopy: has([mon]), stamp: wed, by: 'loop' }).due, false, 'the week has one');
  assert.equal(d1Due({ stamps: [mon, tue], hasCopy: has([]), stamp: wed, by: 'loop' }).due, true, 'none this week: the day\'s first makes one');
  assert.equal(d1Due({ stamps: [mon, tue, wed], hasCopy: has([]), stamp: wedLater, by: 'schedule' }).due, false, 'not the day\'s first');
  assert.equal(d1Due({ stamps: [mon, tue, wed], hasCopy: has([mon]), stamp: nextMon, by: 'loop' }).due, true, 'a new ISO week');
  assert.equal(d1Due({ stamps: [mon, tue, wed], hasCopy: has([mon, tue, wed]), stamp: wedLater, by: 'manual' }).due, true, 'by hand: always');
  assert.equal(d1Due({ stamps: [mon], hasCopy: has([mon]), stamp: tue, by: 'loop', every: 'day' }).due, true);
  assert.throws(() => d1Due({ stamps: [], hasCopy: () => false, stamp: 'nope', by: 'loop' }), /bad stamp/);
});

const AES = crypto.randomBytes(32);
function stagedBackup(stamp, d1Env) {
  const root = tmp(), dirs = { data: path.join(root, 'data'), lock: path.join(root, 'lock'), out: path.join(root, 'stage') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const t = stampTime(stamp);
  fs.writeFileSync(path.join(dirs.data, 'live.json'), JSON.stringify(seal({ made: 'up' }, AES, { t: t - 60e3 })));
  fs.writeFileSync(path.join(dirs.data, 'lock.json'), JSON.stringify(LOCK, null, 1));
  fs.writeFileSync(path.join(dirs.lock, 'lock.json'), JSON.stringify(LOCK, null, 1));
  makeBackup({ dataDir: dirs.data, lockDir: dirs.lock, outDir: dirs.out, stamp, prune: false, say: () => {} });
  if (d1Env !== undefined) { fs.mkdirSync(path.join(dirs.out, stamp, D1_DIR)); fs.writeFileSync(path.join(dirs.out, stamp, D1_DIR, D1_FILE), typeof d1Env === 'string' ? d1Env : JSON.stringify(d1Env)); }
  return dirs;
}

test('the rehearsal checks the archive copy when a folder has one (structure only, never decrypted); planted faults fail it', () => {
  const t = stampTime(STAMP);
  for (const [d1Env, ok, why] of [
    [undefined, true, 'no copy: nothing to check'],
    [seal({ made: 'up' }, AES, { t: t + 90e3 }), true, 'an envelope read after the stamp'],
    [seal({ made: 'up' }, AES, { t: t + 3 * HOUR }), false, 'read hours after the stamp'],
    [{ v: 1, kind: 'd1-archive', tables: [] }, false, 'plaintext'],
    ['{"lock":1,', false, 'unparsable'],
  ]) {
    const dirs = stagedBackup(STAMP, d1Env), q = quiet();
    const r = rehearse({ backupsDir: dirs.out, lockDir: dirs.lock, now: t + 5 * 60e3, maxAgeH: 1, say: q.say });
    assert.equal(r.ok, ok, `${why}: ${q.lines.join(' | ')}`);
    assert.equal(r.d1Copy, d1Env !== undefined, why);
    assert.ok(q.lines.filter((l) => /D1/.test(l)).every((l) => !/\.json|d1\//.test(l)), 'the archive copy\'s lines name no file');
  }
});

const G = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir() } }).trim();
test('the day\'s first copy carries the archive copy to the backup branch; d1-due reads the branch', () => {
  const root = tmp(), bare = path.join(root, 'remote.git'), w = path.join(root, 'w'), clone = path.join(root, 'clone');
  G(root, 'init', '-q', '--bare', '-b', 'main', bare);
  G(root, 'init', '-q', '-b', 'backup', w);
  fs.writeFileSync(path.join(w, 'README.md'), 'made-up backups\n');
  const mon = '2026-11-23T0010Z';
  fs.mkdirSync(path.join(w, mon, 'lock'), { recursive: true });
  fs.writeFileSync(path.join(w, mon, 'lock', 'lock.json'), '{"made":"up"}');
  G(w, 'add', '-A'); G(w, 'commit', '-q', '-m', 'made-up'); G(w, 'push', '-q', bare, 'backup');
  G(root, 'clone', '-q', '--depth=1', '--branch', 'backup', 'file://' + bare, clone);
  const due = (stamp, by = 'loop') => JSON.parse(execFileSync(process.execPath, [new URL('../scripts/backup.mjs', import.meta.url).pathname, 'd1-due', '--repo', clone, '--stamp', stamp, '--by', by], { encoding: 'utf8' }).replace(/^d1 copy due: (yes|no) \((.*)\)\n$/, (_, y, w2) => JSON.stringify({ due: y === 'yes', why: w2 })));
  assert.equal(due(STAMP).due, true, 'the week of Monday 23 Nov has no archive copy');
  const env = seal({ made: 'up' }, AES, { t: stampTime(STAMP) + 60e3 });
  const dirs = stagedBackup(STAMP, env);
  assert.equal(pushDaily({ repo: clone, stageDir: dirs.out, stamp: STAMP, say: () => {} }).added, true);
  assert.equal(G(bare, 'cat-file', '-p', `${BACKUP_BRANCH}:${STAMP}/${D1_DIR}/${D1_FILE}`), JSON.stringify(env));
  G(clone, 'fetch', '-q', '--depth=1', 'origin', 'backup'); G(clone, 'reset', '-q', '--hard', 'FETCH_HEAD');
  assert.deepEqual(due(stampOf(stampTime(STAMP) + DAY)), { due: false, why: `this ISO week has an archive copy on the backup branch: ${STAMP}` });
  assert.equal(due(stampOf(stampTime(STAMP) + 2 * HOUR), 'manual').due, true);
});

test('args: flags and values; a missing value is not taken from the next flag', () => {
  assert.deepEqual(parseArgs(['--backup', 'x/2026-11-25T0021Z', '--offline', '--max-age-d', '8']), { backup: 'x/2026-11-25T0021Z', maxAgeD: 8, offline: true, apply: false });
  assert.deepEqual(parseArgs(['--db', 'assim-ls-archive', '--apply', '--confirm', 'RESTORE D1 a INTO b']), { db: 'assim-ls-archive', confirm: 'RESTORE D1 a INTO b', offline: false, apply: true });
  assert.equal(BACKUP.readCap, 1_500_000);
  assert.ok(BACKUP.readCap <= 0.3 * BACKUP.freeReads && LIMITS.daily < 100_000);
});
